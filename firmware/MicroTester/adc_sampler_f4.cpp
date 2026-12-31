// STM32F401 ADC sampler implementation (original F401 code, untouched).
// The STM32F103 dual-ADC implementation lives in adc_sampler_f1.cpp.
#include "board_config.h"

#if !MT_MCU_F103 && MT_HAS_ADC_SAMPLER

#include "adc_sampler.h"
#include "protocol.h"
#include "shared_mem.h"
#include "sigma_delta_dac.h"
#include "sdr_rx.h"

// 24000 bytes shared DMA buffer (part of 52 KB pool). 
// For Voltmeter: 12000 uint16_t. For Oscilloscope: 24000 uint8_t or 12000 uint16_t.
#define DMA_BUF_BYTES DMA_BUF_DUAL_BYTES
#define adcDmaBuf16   (g_sharedMem.dual.adc_dma_buf16)
#define adcDmaBuf8    ((uint8_t*)g_sharedMem.dual.adc_dma_buf16)
#define adcPackedBuf  (g_sharedMem.dual.osc_usb.adc_packed_buf)
#define oscFrameBuf   (g_sharedMem.dual.osc_usb.osc_frame_buf)

// Multi-channel scan state
static uint8_t multiChList[4];   // Ordered list of active channels (0..3)
static uint8_t multiChCount = 0;
static bool    isMultiCh  = false;

static volatile bool isRunning = false;
static AdcConfig currentConfig;
static uint32_t lastDmaIndex = 0;

// State shared between adc_sampler_capture_arm/go/wait (split burst capture)
static uint16_t s_burstCount = 0;
static uint32_t s_burstRateKHz = 0;
// DWT cycle stamps from capture_go(): when TIM2 was actually started and
// which drive timer (if any) was re-synced inside go().
static volatile uint32_t s_goCycle = 0;
static volatile uint32_t s_driveSyncCycle = 0;

// Osc State
static enum {
    STATE_ARMED,
    STATE_WAIT_POST_TRIGGER,
    STATE_READY
} oscState = STATE_ARMED;

static uint32_t oscTriggerIndex = 0;
static uint32_t oscSearchIndex = 0;
static uint32_t oscLastSearchTime = 0;

// ETS State
static bool isEtsMode = false;
static uint32_t etsCyclesPerStep = 1;

#if defined(ARDUINO_ARCH_STM32)
static inline void ets_dwt_init() {
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
    DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
}

static inline uint16_t ets_fast_analogRead_raw() {
    ADC1->CR2 |= ADC_CR2_SWSTART;
    uint32_t timeout = 10000;
    while (!(ADC1->SR & ADC_SR_EOC) && --timeout);
    return (uint16_t)ADC1->DR;
}
#endif

static int mapPin(uint8_t configPin) {
    switch(configPin) {
        case 0: return PA1;
        case 1: return PA2;
        case 2: return PA3;
        case 3: return PA4;
        case 4: return PA5;
        case 5: return PA6;
        case 6: return PA7;
        case 7: return PB0;
        case 8: return PB1;
        default: return PA1;
    }
}

static uint8_t getAdcChannel(int pin) {
    switch(pin) {
        case PA0: return 0;
        case PA1: return 1;
        case PA2: return 2;
        case PA3: return 3;
        case PA4: return 4;
        case PA5: return 5;
        case PA6: return 6;
        case PA7: return 7;
        case PB0: return 8;
        case PB1: return 9;
        default: return 4;
    }
}

void adc_sampler_init() {
    #if defined(ARDUINO_ARCH_STM32)
    analogReadResolution(12);
    #endif
}

#if defined(ARDUINO_ARCH_STM32)
static inline void clear_all_biases() {
    // Set PB6, PB7, PB8, PB9 to Input (Hi-Z)
    GPIOB->MODER &= ~((3UL << (6 * 2)) | (3UL << (7 * 2)) | (3UL << (8 * 2)) | (3UL << (9 * 2)));
    // Clear Pull-Ups/Pull-Downs on PA1, PA2, PA3, PA4 (00 = No Pull)
    GPIOA->PUPDR &= ~((3UL << (1 * 2)) | (3UL << (2 * 2)) | (3UL << (3 * 2)) | (3UL << (4 * 2)));
}

static inline void set_channel_bias(uint8_t pinIndex, bool enable) {
    if (pinIndex > 3) return;
    uint8_t pbPin = 9 - pinIndex; // 0->9, 1->8, 2->7, 3->6
    if (enable) {
        GPIOB->MODER &= ~(3UL << (pbPin * 2));
        GPIOB->MODER |=  (1UL << (pbPin * 2)); // 01 = Output
        GPIOB->BSRR   =  (1UL << pbPin);       // Set HIGH (+3.3V)
    } else {
        GPIOB->MODER &= ~(3UL << (pbPin * 2)); // 00 = Input (Hi-Z)
    }
}
#endif

// Longest ADC sampling window (SMPR2 code 0..7 -> 3..480 ADCCLK cycles) that
// still lets one conversion finish inside the requested sample period, while
// keeping the aperture under half of that period (so the track/hold
// bandwidth stays above the Nyquist rate: <0.5 dB droop at Fs/2). Longer sampling averages the
// input over a wider window: much less noise, better 12-bit accuracy and far
// less sensitivity to source impedance. At the top rates the budget is only
// 3 cycles and the old fast setting is kept unchanged.
static uint8_t adc_best_smp_code(uint32_t rateHz, bool bitness12) {
    static const uint16_t smpCycles[8] = { 3, 15, 28, 56, 84, 112, 144, 480 };
    const uint32_t conv = bitness12 ? 12u : 8u;   // F4 conversion phase, ADCCLK
    const uint32_t budget = (oc_busclk_hz() / 2u) / (rateHz ? rateHz : 1u);
    uint8_t best = 0;
    for (uint8_t i = 0; i < 8; i++) {
        if ((uint32_t)smpCycles[i] + conv <= budget &&
            (uint32_t)smpCycles[i] <= budget / 2u) {
            best = i;
        }
    }
    return best;
}

void adc_sampler_start(AdcConfig config) {
    // EXCLUSIVITY: the SDR receiver owns the very same hardware (ADC1 +
    // DMA2_Stream0 + TIM2 TRGO) and overlays the same 52 KB shared memory
    // pool (its capture ring sits on top of the DMA/frame buffers). The two
    // modes therefore can never run together - starting the sampler stops
    // the SDR (and sdr_rx_start() stops the sampler the other way round).
    sdr_rx_stop();

    if (config.isOscilloscope) {
        sigma_delta_dac_on_osc_start();
    }
    currentConfig = config;

    // Build multi-channel list from pinMask. If pinMask is 0, fall back to single pin in config.pin
    multiChCount = 0;
    isMultiCh = false;
    if (config.isOscilloscope) {
        uint8_t mask = config.pinMask;
        if (mask == 0) mask = 1 << config.pin; // Single-channel fallback
        for (uint8_t i = 0; i < 4; i++) {
            if (mask & (1 << i)) {
                multiChList[multiChCount++] = i;
            }
        }
        if (multiChCount > 1) isMultiCh = true;
    }

    int pin = mapPin(currentConfig.pin);
    pinMode(pin, INPUT_ANALOG);
    analogRead(pin); // Wake up ADC and GPIO via HAL

    #if defined(ARDUINO_ARCH_STM32)
    clear_all_biases();
    // Apply bias to ALL active channels in multi-mode, single channel otherwise
    if (isMultiCh) {
        for (uint8_t i = 0; i < multiChCount; i++) {
            set_channel_bias(multiChList[i], currentConfig.enableBias);
        }
    } else if (currentConfig.pin <= 3) {
        set_channel_bias(currentConfig.pin, currentConfig.enableBias);
    }
    #endif
    
    #if defined(ARDUINO_ARCH_STM32)
    // 1. Enable Clocks
    RCC->APB2ENR |= RCC_APB2ENR_ADC1EN;
    RCC->AHB1ENR |= RCC_AHB1ENR_DMA2EN;

    // 2. Configure DMA2 Stream 0 Channel 0 for ADC1
    DMA2_Stream0->CR = 0; 
    while(DMA2_Stream0->CR & DMA_SxCR_EN);
    
    DMA2->LIFCR = 0x3F; 

    DMA2_Stream0->PAR = (uint32_t)&ADC1->DR;
    DMA2_Stream0->M0AR = (uint32_t)adcDmaBuf16;
    
    if (currentConfig.isOscilloscope) {
        // In multi-channel mode DMA NDTR must be a multiple of channel count
        // so each scan cycle occupies a complete "frame" of samples and wrap-around
        // never splits a frame.
        uint32_t stride = (multiChCount > 0) ? multiChCount : 1;
        if (currentConfig.bitness12) {
            uint32_t n = (DMA_BUF_BYTES / 2) / stride * stride;
            DMA2_Stream0->NDTR = n;
            DMA2_Stream0->CR = (0 << 25) |
                               (1 << 13) | // MSIZE=16bit
                               (1 << 11) | // PSIZE=16bit
                               DMA_SxCR_MINC |
                               DMA_SxCR_CIRC |
                               (0 << 6);
        } else {
            uint32_t n = (DMA_BUF_BYTES / stride) * stride;
            DMA2_Stream0->NDTR = n;
            DMA2_Stream0->CR = (0 << 25) |
                               (0 << 13) | // MSIZE=8bit
                               (0 << 11) | // PSIZE=8bit
                               DMA_SxCR_MINC |
                               DMA_SxCR_CIRC |
                               (0 << 6);
        }
    } else {
        DMA2_Stream0->NDTR = DMA_BUF_BYTES / 2;
        DMA2_Stream0->CR = (0 << 25) |       
                           (1 << 13) | // MSIZE=16bit      
                           (1 << 11) | // PSIZE=16bit      
                           DMA_SxCR_MINC |   
                           DMA_SxCR_CIRC |   
                           (0 << 6); 
    }
                       
    DMA2_Stream0->CR |= DMA_SxCR_EN;

    // 3. Set ADC Clock Prescaler to DIV2 (42 MHz ADCCLK) for max performance
    ADC->CCR &= ~(3 << 16); 

    // 4. Configure Timer 2 for precise hardware triggering
    RCC->APB1ENR |= RCC_APB1ENR_TIM2EN;
    TIM2->CR1 = 0;
    
    uint32_t timerClock = oc_busclk_hz(); // TIM2CLK == SYSCLK in both stock and OC96 configs
    uint32_t rateHz;
    if (currentConfig.isOscilloscope) {
        rateHz = currentConfig.rateKHz * 1000;
    } else {
        // Voltmeter: host-configurable rate, default 10 kHz (backward compatible).
        // Up to 2.4 MHz (12-bit HW limit 2.8 MHz). Above ~200-400 kHz USB FS
        // cannot stream every sample: best-effort, newest data wins, gaps possible.
        rateHz = currentConfig.voltRateHz;
        if (rateHz < 1000) rateHz = 10000;
        if (rateHz > 2400000) rateHz = 2400000;
        currentConfig.voltRateHz = rateHz;
        // Chunk: max samples per USB packet, default 64.
        if (currentConfig.voltChunk < 32 || currentConfig.voltChunk > 1024) {
            currentConfig.voltChunk = 64;
        }
    }
    
    uint32_t adcClkHz = oc_busclk_hz() / 2; // ADCCLK = PCLK2/2 (PCLK2 == SYSCLK here)
    uint32_t maxRate = currentConfig.bitness12 ? (adcClkHz / 15) : (adcClkHz / 11); // SMP3+conv cycles: 12b=15, 8b=11
    if (rateHz > maxRate) rateHz = maxRate;
    
    uint32_t period;
    if (currentConfig.isOscilloscope && isMultiCh) {
        period = (timerClock * multiChCount) / rateHz;
    } else {
        period = timerClock / rateHz;
    }
    if (period < 2) period = 2; // Min limit
    
    TIM2->PSC = 0;
    TIM2->ARR = period - 1;
    TIM2->CNT = 0;             // Reset counter to 0 to prevent 32-bit overflow delay when ARR decreases
    TIM2->EGR = TIM_EGR_UG;    // Force update event to reload registers
    TIM2->CR2 = TIM_CR2_MMS_1; // Update event as TRGO
    
    // 5. Configure ADC1
    ADC1->CR2 = 0;

    // ETS only supported for single channel (accurate timing control is impossible in scan mode).
    // ETS rates are an explicit set, NOT ">= 5000": at 120 MHz the 8-bit
    // realtime ceiling is 5454 kHz and must stay a DMA realtime rate.
    isEtsMode = (currentConfig.isOscilloscope && !currentConfig.bitness12 && !isMultiCh &&
                 (currentConfig.rateKHz == 5000 || currentConfig.rateKHz == 10000 || currentConfig.rateKHz == 20000));

    if (isEtsMode) {
        uint8_t channel = getAdcChannel(pin);
        ets_dwt_init();
        DMA2_Stream0->CR &= ~DMA_SxCR_EN;
        TIM2->CR1 &= ~TIM_CR1_CEN;

        ADC1->CR1 = ADC_CR1_SCAN | (2 << 24); // 8-bit
        ADC1->SMPR2 &= ~(7 << (3 * channel)); // Fast 3-cycle sampling time
        ADC1->SQR3 = channel;                 // Set channel ONCE
        ADC1->CR2 = ADC_CR2_ADON;             // Software trigger only

        uint32_t cpuFreq = oc_busclk_hz(); // runtime clock (84 stock / 96 OC)

        uint32_t periodNs = 1000000UL / currentConfig.rateKHz;
        if (periodNs < 1) periodNs = 1;

        etsCyclesPerStep = (uint32_t)(((float)periodNs * (float)cpuFreq) / 1000000000.0f);
        if (etsCyclesPerStep == 0) etsCyclesPerStep = 1;
    } else if (isMultiCh) {
        // Apparatus-sync multi-channel scan mode
        // ADC SQR1: L = multiChCount-1 (bits[23:20])
        // Channels are ALL the same bitness as configured; scan in order of multiChList
        ADC1->CR1 = ADC_CR1_SCAN | (currentConfig.bitness12 ? 0 : (2 << 24));

        // Adaptive sample time: pick the longest window this rate can afford
        // (was 3 cycles for every rate -> noisy, high source-impedance error).
        const uint8_t smpCode = adc_best_smp_code(rateHz, currentConfig.bitness12);
        uint32_t smpr2 = ADC1->SMPR2;
        for (uint8_t i = 0; i < multiChCount; i++) {
            uint8_t ch = getAdcChannel(mapPin(multiChList[i]));
            smpr2 &= ~(7UL << (3 * ch));
            smpr2 |= ((uint32_t)smpCode << (3 * ch));
        }
        ADC1->SMPR2 = smpr2;

        // Regular channel sequence: SQR3 (1st..6th), SQR2 (7th..12th), SQR1 (13th..16th + L)
        uint32_t sqr1 = 0, sqr2 = 0, sqr3 = 0;
        for (uint8_t i = 0; i < multiChCount; i++) {
            uint8_t ch = getAdcChannel(mapPin(multiChList[i]));
            if (i < 6)       sqr3 |= (uint32_t)ch << (5 * i);
            else if (i < 12) sqr2 |= (uint32_t)ch << (5 * (i - 6));
            else             sqr1 |= (uint32_t)ch << (5 * (i - 12));
        }
        sqr1 |= ((uint32_t)(multiChCount - 1)) << 20; // L[3:0] = number of conversions - 1

        ADC1->SQR1 = sqr1;
        ADC1->SQR2 = sqr2;
        ADC1->SQR3 = sqr3;

        ADC1->CR2 = (1 << 28) | (0x06 << 24) | ADC_CR2_DMA | ADC_CR2_DDS | ADC_CR2_ADON; // Ext trigger TIM2
        TIM2->CR1 |= TIM_CR1_CEN;
    } else {
        uint8_t channel = getAdcChannel(pin);
        ADC1->SQR1 = 0; // CRITICAL: reset scan length L=0 (1 conversion) after multi-mode
        ADC1->SQR2 = 0;
        ADC1->SQR3 = channel;
        const uint8_t smpCode = adc_best_smp_code(rateHz, currentConfig.bitness12);
        ADC1->SMPR2 &= ~(7UL << (3 * channel));
        ADC1->SMPR2 |= ((uint32_t)smpCode << (3 * channel));
        if (currentConfig.isOscilloscope) {
            if (currentConfig.bitness12) {
                ADC1->CR1 = ADC_CR1_SCAN;
            } else {
                ADC1->CR1 = ADC_CR1_SCAN | (2 << 24);
            }
            ADC1->CR2 = (1 << 28) | (0x06 << 24) | ADC_CR2_DMA | ADC_CR2_DDS | ADC_CR2_ADON; // Ext trigger TIM2
        } else {
            // 12-bit voltmeter, same adaptive aperture rule.
            ADC1->CR1 = ADC_CR1_SCAN;
            ADC1->CR2 = (1 << 28) | (0x06 << 24) | ADC_CR2_DMA | ADC_CR2_DDS | ADC_CR2_ADON; // Ext trigger TIM2
        }
        TIM2->CR1 |= TIM_CR1_CEN;
    }
    #endif

    isRunning = true;
    lastDmaIndex = 0;
    
    if (currentConfig.isOscilloscope) {
        oscState = STATE_ARMED;
        oscSearchIndex = 0;
        oscLastSearchTime = millis();
    } else {
        isEtsMode = false;
    }
}

uint8_t adc_sampler_get_session_id() {
    return currentConfig.sessionId;
}

static void adc_sampler_capture_arm_impl(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t arr, uint32_t phaseShift, uint32_t rateKHzForTimeout) {
    #if defined(ARDUINO_ARCH_STM32)
    // Same exclusivity as in adc_sampler_start(): a burst reconfigures
    // ADC1/DMA2_Stream0/TIM2, so the SDR must not be running.
    sdr_rx_stop();
    adc_sampler_stop();
    
    int pin = mapPin(pinIndex);
    pinMode(pin, INPUT_ANALOG);
    analogRead(pin);
    uint8_t channel = getAdcChannel(pin);
    
    RCC->APB2ENR |= RCC_APB2ENR_ADC1EN;
    RCC->AHB1ENR |= RCC_AHB1ENR_DMA2EN;
    RCC->APB1ENR |= RCC_APB1ENR_TIM2EN;
    
    TIM2->CR1 = 0;
    TIM2->PSC = 0;
    TIM2->ARR = arr;
    // Start the sampling grid at a per-burst phase: the first sample is taken on
    // the first TIM2 update (wrap), i.e. (arr + 1 - CNT) ticks after CEN. With a
    // different CNT preload per burst the sine/sample-grid phase decorrelates and
    // the averaging of repeated captures cancels fractional-period artifacts
    // instead of repeating the same alignment error (all bursts at CNT=0).
    TIM2->EGR = TIM_EGR_UG;   // reload ARR first (UG reinitializes CNT to 0)
    TIM2->CR2 = (2 << 4); // TRGO on Update
    
    DMA2_Stream0->CR &= ~DMA_SxCR_EN;
    while (DMA2_Stream0->CR & DMA_SxCR_EN);
    
    DMA2->LIFCR = 0x3F; // clear ALL stream-0/1 flags (incl. DMEIF0)
    DMA2_Stream0->PAR = (uint32_t)&(ADC1->DR);
    DMA2_Stream0->M0AR = (uint32_t)outBuf;
    DMA2_Stream0->NDTR = count;
    DMA2_Stream0->CR = (0 << 25) | DMA_SxCR_PL_1 | DMA_SxCR_MSIZE_0 | DMA_SxCR_PSIZE_0 | DMA_SxCR_MINC;
    
    // Burst captures are always 12-bit (the former FR 10-bit >2.4 MSPS
    // path is removed; the FR ceiling is the 12-bit 2.4 MSPS Nyquist
    // at every clock level).
    // SAMPLER: ADCCLK = PCLK2 / 2 = SYSCLK / 2 (42 MHz stock, 48 MHz OC)
    ADC->CCR &= ~(3UL << 16);
    ADC1->CR1 = ADC_CR1_SCAN;
    ADC1->SQR1 = 0;
    ADC1->SQR2 = 0;
    ADC1->SQR3 = channel;
    ADC1->SMPR2 &= ~(7 << (3 * channel));
    
    // One sampling time everywhere (3 ADCCLK cycles): a rate-dependent
    // sample time switches the input charging window and puts a step in
    // the measured amplitude when the rate crosses a threshold. 3 cycles
    // fits every rate up to the clk/30 ceiling.
    
    ADC1->CR2 = (1 << 28) | (0x06 << 24) | ADC_CR2_DMA | ADC_CR2_DDS | ADC_CR2_ADON;
    
    DMA2_Stream0->CR |= DMA_SxCR_EN;

    // TIM2 stays STOPPED here: adc_sampler_capture_go() starts the grid, so a
    // split-path caller can place its own excitation between arm() and go().
    s_burstCount = count;
    s_burstRateKHz = rateKHzForTimeout;
    TIM2->CNT = phaseShift % (arr + 1); // phase offset survives until CEN
    #endif
}

void adc_sampler_capture_arm(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t rateKHz, uint32_t phaseShift) {
    if (rateKHz < 1) rateKHz = 1;
    const uint32_t arr = (oc_busclk_hz() / (rateKHz * 1000UL)) - 1;
    adc_sampler_capture_arm_impl(pinIndex, outBuf, count, arr, phaseShift, rateKHz);
}

void adc_sampler_capture_arm_ticks(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t sampleTicks, uint32_t phaseShift) {
    if (sampleTicks < 2) sampleTicks = 2;
    uint32_t rateKHz = oc_busclk_hz() / (sampleTicks * 1000UL);
    if (rateKHz < 1) rateKHz = 1;
    adc_sampler_capture_arm_impl(pinIndex, outBuf, count, sampleTicks - 1, phaseShift, rateKHz);
}

void adc_sampler_capture_go() {
    #if defined(ARDUINO_ARCH_STM32)
    // Hardware Phase-Lock Synchronizer:
    // If Sigma-Delta DAC is pre-loaded for sync, start it at t=0 simultaneously
    // with TIM2. Kept right before CEN so the contiguous capture_burst() keeps
    // its exact original behaviour and a split-path caller stays phase-true.
    // Stamps stay AFTER the writes (see pwm_out_sync_zero): before-write
    // stamps are asymmetric (library-call lateness on the drive side vs a
    // direct CEN store here) and bias syncTicks by ~20 cycles.
    uint32_t syncCyc = 0;
    if (sigma_delta_dac_is_sync_ready()) {
        sigma_delta_dac_trigger_sync();
        syncCyc = DWT->CYCCNT;
    } else if ((RCC->APB2ENR & RCC_APB2ENR_TIM1EN) && (TIM1->CR1 & TIM_CR1_CEN)) {
        TIM1->CNT = 0;
        TIM1->EGR = TIM_EGR_UG;
        syncCyc = DWT->CYCCNT;
    }
    TIM2->CR1 |= TIM_CR1_CEN;
    s_driveSyncCycle = syncCyc;
    s_goCycle = DWT->CYCCNT;
    #endif
}

uint32_t adc_sampler_go_cycle(void) { return s_goCycle; }
uint32_t adc_sampler_drive_sync_cycle(void) { return s_driveSyncCycle; }

bool adc_sampler_capture_wait() {
    #if defined(ARDUINO_ARCH_STM32)
    // Wait for the full capture. The window can outlast a fixed loop count by far:
    // at low sample rates (e.g. 100 Hz -> 1.6 kHz, 64 samples) the DMA takes ~40 ms,
    // so a 50000-iteration spin (~3-5 ms) bailed out early and leave most of the
    // output buffer stale, corrupting the measurement. Time the wait by window length.
    uint32_t windowUs = ((uint32_t)s_burstCount * 1000000UL) / (s_burstRateKHz * 1000UL);
    uint32_t deadline = micros() + windowUs + 5000UL; // +5 ms hang guard
    while (!(DMA2->LISR & DMA_LISR_TCIF0) && (int32_t)(micros() - deadline) < 0);

    const bool complete = (DMA2->LISR & DMA_LISR_TCIF0) != 0;
    TIM2->CR1 &= ~TIM_CR1_CEN;
    DMA2_Stream0->CR &= ~DMA_SxCR_EN;
    while (DMA2_Stream0->CR & DMA_SxCR_EN);
    ADC1->CR2 = 0; // Disable ADC DMA bit so normal analogRead works cleanly
    __DSB();
    ADC1->CR1 = ADC_CR1_SCAN; // plain scan for analogRead()/other ADC users
    return complete;
    #else
    return false;
    #endif
}

bool adc_sampler_capture_burst(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t rateKHz, uint32_t phaseShift) {
    adc_sampler_capture_arm(pinIndex, outBuf, count, rateKHz, phaseShift);
    adc_sampler_capture_go();
    return adc_sampler_capture_wait();
}

uint8_t adc_sampler_get_channel_mask() {
    if (!isMultiCh) return 0;  // Single-channel (and ETS) frames don't carry mask
    uint8_t m = 0;
    for (uint8_t i = 0; i < multiChCount; i++) m |= (1 << multiChList[i]);
    return m;
}

void adc_sampler_set_bias(bool enable) {
    currentConfig.enableBias = enable;
    if (currentConfig.pin <= 3) {
        #if defined(ARDUINO_ARCH_STM32)
        set_channel_bias(currentConfig.pin, enable);
        #endif
    }
}

void adc_sampler_stop() {
    sigma_delta_dac_on_osc_stop();
    isRunning = false;
    isEtsMode = false;
    #if defined(ARDUINO_ARCH_STM32)
    clear_all_biases();

    TIM2->CR1 &= ~TIM_CR1_CEN;
    ADC1->CR2 = 0;
    DMA2_Stream0->CR &= ~DMA_SxCR_EN;
    uint32_t timeout = 10000;
    while ((DMA2_Stream0->CR & DMA_SxCR_EN) && --timeout);
    #endif
}

bool adc_osc_process_frame(uint8_t** outPtr, uint16_t* outLen) {
    if (!isRunning || !currentConfig.isOscilloscope) return false;
    
    #if defined(ARDUINO_ARCH_STM32)
    if (isEtsMode) {
        int pin = mapPin(currentConfig.pin);
        uint8_t channel = getAdcChannel(pin);
        uint16_t req = currentConfig.reqSamples;
        if (req > 1600) req = 1600;

        ADC1->SQR3 = channel;
        uint16_t trigLevel = currentConfig.trigLevel;
        bool rising = (currentConfig.trigEdge == 1);
        bool autoTrig = (currentConfig.trigMode == 0);

        // FIX: Find ONE stable trigger point for the entire frame
        uint32_t startWait = micros();
        uint16_t prevVal = ets_fast_analogRead_raw();
        bool triggered = false;
        uint32_t baseTrigCycles = 0;

        while (micros() - startWait < 500) {
            uint16_t currVal = ets_fast_analogRead_raw();
            if (rising) {
                if (prevVal < trigLevel && currVal >= trigLevel) {
                    baseTrigCycles = DWT->CYCCNT;
                    triggered = true;
                    break;
                }
            } else {
                if (prevVal > trigLevel && currVal <= trigLevel) {
                    baseTrigCycles = DWT->CYCCNT;
                    triggered = true;
                    break;
                }
            }
            prevVal = currVal;
        }

        if (!triggered) {
            if (autoTrig) {
                baseTrigCycles = DWT->CYCCNT;
            } else {
                if (currentConfig.trigMode == 2) oscState = STATE_READY;
                return false;
            }
        }

        // FIX: Sample relative to the SINGLE trigger point
        // This creates correct sequential ETS: sample i is taken at time i*dt after trigger
        for (uint16_t i = 0; i < req; i++) {
            uint32_t target = baseTrigCycles + i * etsCyclesPerStep;
            // Handle 32-bit wrap-around correctly
            while ((int32_t)(DWT->CYCCNT - target) < 0);
            
            // Read sample immediately at precise time
            uint16_t val = ets_fast_analogRead_raw();
            oscFrameBuf[i] = (uint8_t)val;
        }

        *outPtr = oscFrameBuf;
        *outLen = req;

        if (currentConfig.trigMode == 2) {
            oscState = STATE_READY;
        } else {
            oscState = STATE_ARMED;
        }
        return true;
    }
    uint32_t bufElemsPerFrame = isMultiCh ? multiChCount : 1;
    if (bufElemsPerFrame < 1) bufElemsPerFrame = 1;
    uint32_t bufSize = (currentConfig.bitness12 ? (DMA_BUF_BYTES / 2) : DMA_BUF_BYTES);
    // Round bufSize down to a multiple of frame size so each scan frame is atomic
    bufSize -= bufSize % bufElemsPerFrame;

    uint32_t currentDmaIndex = bufSize - DMA2_Stream0->NDTR;
    if (currentDmaIndex >= bufSize) currentDmaIndex = 0;
    // Align read pointer to frame boundary in multi mode (DMA can stop mid-frame)
    if (isMultiCh) currentDmaIndex = (currentDmaIndex / bufElemsPerFrame) * bufElemsPerFrame;

    if (oscState == STATE_ARMED) {
        // Align search index to frame boundary (multi-mode) — otherwise it never equals currentDmaIndex
        if (isMultiCh) oscSearchIndex = (oscSearchIndex / bufElemsPerFrame) * bufElemsPerFrame;

        // Prevent backlog loop starvation: jump ahead if too far behind
        uint32_t backlog = (currentDmaIndex >= oscSearchIndex) ?
                           (currentDmaIndex - oscSearchIndex) :
                           (bufSize - oscSearchIndex + currentDmaIndex);
        uint32_t jumpBacklog = 512 * bufElemsPerFrame;
        if (backlog > jumpBacklog) {
            oscSearchIndex = (currentDmaIndex >= jumpBacklog / 2) ? (currentDmaIndex - jumpBacklog / 2) : (bufSize - jumpBacklog / 2 + currentDmaIndex);
            if (isMultiCh) oscSearchIndex = (oscSearchIndex / bufElemsPerFrame) * bufElemsPerFrame;
        }

        // Trigger search: in multi-mode, search ONLY on first channel of list (index stride = multiChCount)
        bool triggered = false;
        uint16_t lvl = currentConfig.trigLevel;
        uint8_t trigChannelSubIdx = 0;  // trigger on first channel of multiChList

        while (oscSearchIndex != currentDmaIndex) {
            uint32_t prevIndex;
            if (isMultiCh) {
                // Multi: each "sample" is multiChCount elements; search with stride
                uint32_t aligned = (oscSearchIndex / bufElemsPerFrame) * bufElemsPerFrame;
                uint32_t sampleIdx = aligned + trigChannelSubIdx;
                prevIndex = (aligned == 0) ? (bufSize - bufElemsPerFrame + trigChannelSubIdx) : (aligned - bufElemsPerFrame + trigChannelSubIdx);
                uint16_t val, prevVal;
                if (currentConfig.bitness12) {
                    val     = adcDmaBuf16[sampleIdx];
                    prevVal = adcDmaBuf16[prevIndex];
                } else {
                    val     = adcDmaBuf8[sampleIdx];
                    prevVal = adcDmaBuf8[prevIndex];
                }
                if (currentConfig.trigEdge == 1) {
                    if (prevVal < lvl && val >= lvl) triggered = true;
                } else {
                    if (prevVal > lvl && val <= lvl) triggered = true;
                }
                if (triggered) {
                    oscTriggerIndex = aligned;
                    oscState = STATE_WAIT_POST_TRIGGER;
                    break;
                }
                oscSearchIndex = (aligned + bufElemsPerFrame) % bufSize;
            } else {
                prevIndex = (oscSearchIndex == 0) ? (bufSize - 1) : (oscSearchIndex - 1);
                uint16_t val, prevVal;
                if (currentConfig.bitness12) {
                    val     = adcDmaBuf16[oscSearchIndex];
                    prevVal = adcDmaBuf16[prevIndex];
                } else {
                    val     = adcDmaBuf8[oscSearchIndex];
                    prevVal = adcDmaBuf8[prevIndex];
                }
                if (currentConfig.trigEdge == 1) {
                    if (prevVal < lvl && val >= lvl) triggered = true;
                } else {
                    if (prevVal > lvl && val <= lvl) triggered = true;
                }
                if (triggered) {
                    oscTriggerIndex = oscSearchIndex;
                    oscState = STATE_WAIT_POST_TRIGGER;
                    break;
                }
                oscSearchIndex = (oscSearchIndex + 1) % bufSize;
            }
        }

        // Auto trigger timeout (50ms)
        if (currentConfig.trigMode == 0 && !triggered && (millis() - oscLastSearchTime > 50)) {
            oscTriggerIndex = currentDmaIndex;
            // Align to frame boundary in multi mode
            if (isMultiCh) oscTriggerIndex = (oscTriggerIndex / bufElemsPerFrame) * bufElemsPerFrame;
            oscState = STATE_WAIT_POST_TRIGGER;
        }
    }

    if (oscState == STATE_WAIT_POST_TRIGGER) {
        uint32_t req = currentConfig.reqSamples;
        // Bucket count = the number of min/max pairs in a decimated frame.
        // The host can lower it to trade the frame size (USB traffic, browser
        // work) against the number of points drawn; 0 = the default 800.
        // Up to 2048 buckets (4096 frame points) are allowed so the browser
        // spectrum analyzer can run a real 2048-point FFT; the MAX_FRAME_SIZE
        // clamp below still trims multi-channel frames that would not fit.
        uint32_t buckets = currentConfig.oscBuckets ? currentConfig.oscBuckets : 800;
        if (buckets < 16) buckets = 16;
        if (buckets > 2048) buckets = 2048;
        // Safety clamp: total output must fit oscFrameBuf (MAX_FRAME_SIZE bytes).
        // Frame units = uint16 in 12-bit, uint8 in 8-bit.
        {
            uint32_t bytesPerUnit = currentConfig.bitness12 ? 2 : 1;
            uint32_t maxDecimatedUnits = (MAX_FRAME_SIZE / bytesPerUnit) / bufElemsPerFrame;
            if (2 * buckets > maxDecimatedUnits) buckets = maxDecimatedUnits / 2;
            if (buckets < 1) buckets = 1;
            uint32_t maxReq = (MAX_FRAME_SIZE / bytesPerUnit) / bufElemsPerFrame;
            if (req > maxReq) req = maxReq;
        }
        // In multi mode req = samples PER CHANNEL; total raw elements needed = req * multiChCount
        uint32_t reqRawElems = req * bufElemsPerFrame;

        // Single trigger: keep a short baseline BEFORE the signal appears so
        // the left part of the frame shows the idle level, then the trigger
        // point (first edge) and the rest of the signal. Auto/Normal keep the
        // classic centred window (half before, half after the trigger).
        const bool singleShot = (currentConfig.trigMode == 2);
        const uint32_t preRaw = singleShot ? (reqRawElems / 4) : (reqRawElems / 2);
        const uint32_t needRaw = singleShot ? (reqRawElems - preRaw) : (reqRawElems / 2);

        // Wait until enough samples after the trigger
        uint32_t dist = (currentDmaIndex >= oscTriggerIndex) ?
                        (currentDmaIndex - oscTriggerIndex) :
                        (bufSize - oscTriggerIndex + currentDmaIndex);

        if (dist >= needRaw) {
            uint32_t startIdx = (oscTriggerIndex >= preRaw) ?
                                (oscTriggerIndex - preRaw) :
                                (bufSize - (preRaw - oscTriggerIndex));
            // Align startIdx to frame boundary
            startIdx = (startIdx / bufElemsPerFrame) * bufElemsPerFrame;

            uint8_t over = currentConfig.oversample;

            // Demultiplex: for each channel, extract stride-subsequence and process.
            // Writes per-channel data in UNITS (uint16 if 12-bit, uint8 if 8-bit) starting at outUnits.
            uint32_t outUnits = 0;  // offset in units (not bytes)
            uint16_t* outBuf16 = (uint16_t*)oscFrameBuf;
            uint8_t*  outBuf8  = oscFrameBuf;

            for (uint8_t ci = 0; ci < bufElemsPerFrame; ci++) {
                uint32_t chUnits = 0;  // units written for this channel
                if (req > buckets) {
                    uint32_t step = req / buckets;
                    if (step < 1) step = 1;
                    if (over > 0) {
                        for (uint32_t i = 0; i < buckets; i++) {
                            uint32_t baseRaw = (startIdx + (uint32_t)(i * step) * bufElemsPerFrame + ci) % bufSize;
                            uint32_t sum = 0;
                            uint32_t count = (step > 64) ? 64 : step;
                            for (uint32_t k = 0; k < count; k++) {
                                uint32_t e = (baseRaw + k * bufElemsPerFrame) % bufSize;
                                sum += currentConfig.bitness12 ? adcDmaBuf16[e] : adcDmaBuf8[e];
                            }
                            uint16_t avgV = (uint16_t)(sum / count);
                            if (currentConfig.bitness12) { outBuf16[outUnits + i * 2] = avgV; outBuf16[outUnits + i * 2 + 1] = avgV; }
                            else { outBuf8[outUnits + i * 2] = (uint8_t)avgV; outBuf8[outUnits + i * 2 + 1] = (uint8_t)avgV; }
                        }
                    } else {
                        for (uint32_t i = 0; i < buckets; i++) {
                            uint32_t e = (startIdx + (uint32_t)(i * step) * bufElemsPerFrame + ci) % bufSize;
                            uint16_t minV, maxV;
                            if (currentConfig.bitness12) {
                                minV = adcDmaBuf16[e];
                                maxV = minV;
                                for (uint32_t k = 1; k < step; k++) {
                                    e += bufElemsPerFrame;
                                    if (e >= bufSize) e -= bufSize;
                                    uint16_t v = adcDmaBuf16[e];
                                    if (v < minV) minV = v;
                                    if (v > maxV) maxV = v;
                                }
                                outBuf16[outUnits + i * 2]     = minV;
                                outBuf16[outUnits + i * 2 + 1] = maxV;
                            } else {
                                minV = adcDmaBuf8[e];
                                maxV = minV;
                                for (uint32_t k = 1; k < step; k++) {
                                    e += bufElemsPerFrame;
                                    if (e >= bufSize) e -= bufSize;
                                    uint16_t v = adcDmaBuf8[e];
                                    if (v < minV) minV = v;
                                    if (v > maxV) maxV = v;
                                }
                                outBuf8[outUnits + i * 2]     = (uint8_t)minV;
                                outBuf8[outUnits + i * 2 + 1] = (uint8_t)maxV;
                            }
                        }
                    }
                    chUnits = 2 * buckets; // min/max pairs
                } else {
                    if (over > 0) {
                        uint32_t winSize = 1 << (over * 2);
                        for (uint32_t i = 0; i < req; i++) {
                            uint32_t sum = 0;
                            for (uint32_t k = 0; k < winSize; k++) {
                                uint32_t e = (startIdx + (i + k) * bufElemsPerFrame + ci) % bufSize;
                                sum += currentConfig.bitness12 ? adcDmaBuf16[e] : adcDmaBuf8[e];
                            }
                            if (currentConfig.bitness12) outBuf16[outUnits + i] = (uint16_t)(sum / winSize);
                            else                          outBuf8[outUnits + i] = (uint8_t)(sum / winSize);
                        }
                    } else {
                        for (uint32_t i = 0; i < req; i++) {
                            uint32_t e = (startIdx + i * bufElemsPerFrame + ci) % bufSize;
                            if (currentConfig.bitness12) outBuf16[outUnits + i] = adcDmaBuf16[e];
                            else                          outBuf8[outUnits + i] = adcDmaBuf8[e];
                        }
                    }
                    chUnits = req;
                }
                outUnits += chUnits;
            }

            *outPtr = oscFrameBuf;
            uint32_t bytesPerUnit = currentConfig.bitness12 ? 2 : 1;
            *outLen = (uint16_t)(outUnits * bytesPerUnit);

            // Re-arm logic
            if (currentConfig.trigMode == 2) {
                oscState = STATE_READY;
            } else {
                oscState = STATE_ARMED;
                oscSearchIndex = currentDmaIndex;
                oscLastSearchTime = millis();
            }
            return true;
        }
    }
    #endif
    return false;
}

int adc_sampler_get_available(uint8_t** outPtr) {
    if (!isRunning || currentConfig.isOscilloscope) return 0;
    
    #if defined(ARDUINO_ARCH_STM32)
    uint16_t currentDmaIndex = (DMA_BUF_BYTES / 2) - DMA2_Stream0->NDTR;
    if (currentDmaIndex == (DMA_BUF_BYTES / 2)) currentDmaIndex = 0;

    int available = currentDmaIndex - lastDmaIndex;
    if (available < 0) available += (DMA_BUF_BYTES / 2);
    
    int contiguous = (DMA_BUF_BYTES / 2) - lastDmaIndex;
    if (available > contiguous) {
        available = contiguous;
    }

    uint16_t chunk = currentConfig.voltChunk;
    if (chunk < 32 || chunk > 1024) chunk = 64;
    if (available > chunk) {
        available = chunk; // Host-configurable max samples per chunk (default 64)
    }

    uint16_t thresh = chunk / 2;
    if (thresh < 16) thresh = 16;
    if (thresh > 512) thresh = 512;
    if (available >= thresh || (available > 0 && available == contiguous)) {
        available = available & ~1; // Must be even
        if (available == 0) return 0;
        for (int i = 0; i < available; i++) {
            uint16_t val = adcDmaBuf16[lastDmaIndex + i];
            adcPackedBuf[i*2] = val & 0xFF;
            adcPackedBuf[i*2 + 1] = (val >> 8) & 0xFF;
        }
        available *= 2; // Return byte count
        *outPtr = adcPackedBuf;
        return available;
    }
    #endif
    return 0;
}

void adc_sampler_consume(int count) {
    if (count > 0 && !currentConfig.isOscilloscope) {
        count /= 2;
        lastDmaIndex = (lastDmaIndex + count) % (DMA_BUF_BYTES / 2);
    }
}

uint32_t adc_sampler_measure_vrefint_sum4096() {
#if defined(ARDUINO_ARCH_STM32)
    if ((RCC->APB2ENR & RCC_APB2ENR_ADC1EN) == 0) RCC->APB2ENR |= RCC_APB2ENR_ADC1EN;
    ADC1->CR2 = 0; // Stop ADC before modifying CR1
    ADC1->SR = 0;  // Clear OVR and EOC flags to unfreeze DR
    ADC1->CR1 = 0; // Set 12-bit mode
    
    ADC->CCR |= (1 << 23); // TSVREFE
    ADC1->SQR3 = 17; // VREFINT channel
    ADC1->SMPR1 |= (7 << 21); // Max sample time (480 cycles)
    ADC1->CR2 |= ADC_CR2_ADON;
    delay(2);
    
    // First conversion is dummy
    ADC1->CR2 |= ADC_CR2_SWSTART;
    uint32_t timeout = 10000;
    while (!(ADC1->SR & ADC_SR_EOC) && --timeout);
    (void)ADC1->DR;
    
    uint32_t sum = 0;
    for (int i = 0; i < 4096; i++) {
        ADC1->CR2 |= ADC_CR2_SWSTART;
        timeout = 10000;
        while (!(ADC1->SR & ADC_SR_EOC) && --timeout);
        sum += ADC1->DR;
    }
    ADC1->CR2 = 0;
    ADC->CCR &= ~(1 << 23);
    return sum;
#else
    return 1500 * 4096;
#endif
}

uint16_t adc_sampler_measure_vrefint() {
    return adc_sampler_measure_vrefint_sum4096() / 4096;
}

#elif !MT_MCU_F103 && !MT_HAS_ADC_SAMPLER

#include "adc_sampler.h"
void adc_sampler_init() {}
void adc_sampler_start(AdcConfig config) { (void)config; }
void adc_sampler_stop() {}
void adc_sampler_set_bias(bool enable) { (void)enable; }
uint8_t adc_sampler_get_session_id() { return 0; }
uint8_t adc_sampler_get_channel_mask() { return 0; }
uint16_t adc_sampler_measure_vrefint() { return 0; }
uint32_t adc_sampler_measure_vrefint_sum4096() { return 0; }
bool adc_osc_process_frame(uint8_t** outPtr, uint16_t* outLen) { (void)outPtr; (void)outLen; return false; }
int adc_sampler_get_available(uint8_t** outPtr) { (void)outPtr; return 0; }
void adc_sampler_consume(int count) { (void)count; }
bool adc_sampler_capture_burst(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t rateKHz, uint32_t phaseShift) {
    (void)pinIndex; (void)outBuf; (void)count; (void)rateKHz; (void)phaseShift; return false;
}
void adc_sampler_capture_arm(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t rateKHz, uint32_t phaseShift) {
    (void)pinIndex; (void)outBuf; (void)count; (void)rateKHz; (void)phaseShift;
}
void adc_sampler_capture_arm_ticks(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t sampleTicks, uint32_t phaseShift) {
    (void)pinIndex; (void)outBuf; (void)count; (void)sampleTicks; (void)phaseShift;
}
void adc_sampler_capture_go() {}
bool adc_sampler_capture_wait() { return false; }
uint32_t adc_sampler_go_cycle() { return 0; }
uint32_t adc_sampler_drive_sync_cycle() { return 0; }

#endif
