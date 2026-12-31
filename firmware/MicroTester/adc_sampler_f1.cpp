// STM32F103 ADC sampler implementation.
//
// Differences from the F401 layer (adc_sampler_f4.cpp):
//  - Two ADCs (ADC1 master + ADC2 slave) in regular simultaneous mode.
//    The 32-bit ADC1->DR read (via DMA1 channel 1) carries ADC1 in the low
//    halfword and ADC2 in the high halfword.
//  - Single channel / voltmeter: both ADCs sample the SAME channel, the pair
//    is averaged in software -> 2x samples per trigger, lower noise.
//  - 2 or 4 oscilloscope channels: ADC1 scans even slots of the active list,
//    ADC2 scans odd slots, so the packed 32-bit words land in memory as
//    [ch0, ch1, ch2, ch3] matching the existing interleaved frame layout.
//  - 3 channels (odd): single-ADC scan fallback on ADC1 (16-bit DMA).
//  - 12-bit only; 8-bit requests return the top 8 bits (no ETS on F103).
//  - TIM2 CC2 (channel 2 compare match) triggers the ADCs; TIM2 TRGO is not
//    an ADC regular trigger source on F1. TIM2 is 16-bit, so low sample
//    rates are reached with a prescaler split.
//  - Burst capture writes dual pairs into the shared DMA staging buffer and
//    averages them into the caller's 16-bit buffer in adc_sampler_capture_wait().
//
// Hardware layout (F103C8, 72 MHz):
//  - ADCCLK = PCLK2 / 6 = 12 MHz (RCC->CFGR ADCPRE). One 12-bit conversion
//    with the shortest 1.5-cycle sample time takes 14 ADCCLK = 84 SYSCLK
//    ticks -> max 857 kSPS.
//  - DMA1 channel 1 is hard-wired to ADC1.
#include "board_config.h"

#if MT_MCU_F103

#include "adc_sampler.h"
#include "protocol.h"
#include "shared_mem.h"
#include "sigma_delta_dac.h"
#include "sdr_rx.h"

#define DMA_WORD_CAP   (DMA_BUF_DUAL_BYTES / 4u)                 // 1024 32-bit dual words
#define adcDmaWords    ((volatile uint32_t*)g_sharedMem.dual.adc_dma_buf16)
#define adcDmaBuf16    (g_sharedMem.dual.adc_dma_buf16)
#define adcPackedBuf   (g_sharedMem.dual.osc_usb.adc_packed_buf)
#define oscFrameBuf    (g_sharedMem.dual.osc_usb.osc_frame_buf)

#define ADC_TIMER_EXTSEL_T2_CC2 (ADC_CR2_EXTSEL_0 | ADC_CR2_EXTSEL_1) // 011 = TIM2_CC2
#define ADC_PRESC_SET() \
    do { RCC->CFGR = (RCC->CFGR & ~RCC_CFGR_ADCPRE) | RCC_CFGR_ADCPRE_DIV6; } while (0)

// Multi-channel scan state
static uint8_t multiChList[4];   // Ordered list of active channels (0..3)
static uint8_t multiChCount = 0;
static bool    isMultiCh  = false;

static volatile bool isRunning = false;
static AdcConfig currentConfig;
static uint32_t lastDmaIndex = 0; // logical samples (voltmeter)

// True when ADC1+ADC2 dual simultaneous DMA (32-bit words) is in use.
// False only for the odd 3-channel single-ADC scan fallback.
static bool     s_dualDma = true;
static uint32_t s_dmaSlots = DMA_WORD_CAP; // CNDTR reload value (words in dual, halfwords in single-ADC scan)

// Burst capture state
static uint16_t  s_burstRequested = 0;
static uint16_t  s_burstWords = 0;
static uint16_t* s_burstOutBuf = NULL;
static uint32_t  s_burstTicks = 0;   // timer ticks per sample (incl. prescaler)
static volatile uint32_t s_goCycle = 0;
static volatile uint32_t s_driveSyncCycle = 0;

// Osc state
static enum {
    STATE_ARMED,
    STATE_WAIT_POST_TRIGGER,
    STATE_READY
} oscState = STATE_ARMED;

static uint32_t oscTriggerIndex = 0;
static uint32_t oscSearchIndex = 0;
static uint32_t oscLastSearchTime = 0;

static int mapPin(uint8_t configPin) {
    switch (configPin) {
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
    switch (pin) {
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
    analogReadResolution(12);
}

// ---------------------------------------------------------------------------
// GPIO helpers (F1: CRL/CRH nibbles instead of F4 MODER/PUPDR)
// ---------------------------------------------------------------------------
static inline void gpio_set_nibble(GPIO_TypeDef* port, uint8_t pin, uint8_t cfg) {
    volatile uint32_t* cr = (pin < 8) ? &port->CRL : &port->CRH;
    uint32_t shift = (uint32_t)(pin & 7u) * 4u;
    *cr = (*cr & ~(0xFUL << shift)) | ((uint32_t)cfg << shift);
}

static inline void clear_all_biases() {
    RCC->APB2ENR |= RCC_APB2ENR_IOPAEN | RCC_APB2ENR_IOPBEN;
    // PB6..PB9 -> floating input (CNF=01, MODE=00 -> 0x4)
    gpio_set_nibble(GPIOB, 6, 0x4);
    gpio_set_nibble(GPIOB, 7, 0x4);
    gpio_set_nibble(GPIOB, 8, 0x4);
    gpio_set_nibble(GPIOB, 9, 0x4);
    // PA1..PA4 -> floating input (no pull-ups/downs on F1 analog pins)
    gpio_set_nibble(GPIOA, 1, 0x4);
    gpio_set_nibble(GPIOA, 2, 0x4);
    gpio_set_nibble(GPIOA, 3, 0x4);
    gpio_set_nibble(GPIOA, 4, 0x4);
}

static inline void set_channel_bias(uint8_t pinIndex, bool enable) {
    if (pinIndex > 3) return;
    uint8_t pbPin = 9 - pinIndex; // 0->PB9, 1->PB8, 2->PB7, 3->PB6
    RCC->APB2ENR |= RCC_APB2ENR_IOPBEN;
    if (enable) {
        gpio_set_nibble(GPIOB, pbPin, 0x3); // output push-pull, 50 MHz
        GPIOB->BSRR = (1UL << pbPin);       // HIGH (+3.3V)
    } else {
        gpio_set_nibble(GPIOB, pbPin, 0x4); // floating input (Hi-Z)
    }
}

// ---------------------------------------------------------------------------
// ADC / DMA / TIM2 low-level helpers
// ---------------------------------------------------------------------------
// F1 sample times: 1.5, 7.5, 13.5, 28.5, 41.5, 55.5, 71.5, 239.5 ADCCLK
// (stored x2 to stay integer). Conversion phase = 12.5 ADCCLK (25 half-cycles).
static uint8_t adc_best_smp_code(uint32_t rateHz, uint8_t convPerTrigger) {
    static const uint16_t smpX2[8] = { 3, 15, 27, 57, 83, 111, 143, 479 };
    if (convPerTrigger < 1) convPerTrigger = 1;
    const uint32_t adcClk = oc_busclk_hz() / 6u;
    const uint32_t budgetX2 = (uint32_t)(((uint64_t)adcClk * 2u) /
                                         ((uint64_t)(rateHz ? rateHz : 1u) * convPerTrigger));
    uint8_t best = 0;
    for (uint8_t i = 0; i < 8; i++) {
        if ((uint32_t)smpX2[i] + 25u <= budgetX2 && (uint32_t)smpX2[i] <= budgetX2 / 2u) {
            best = i;
        }
    }
    return best;
}

static void adc_write_seq(ADC_TypeDef* adc, const uint8_t* chs, uint8_t n) {
    uint32_t sqr1 = 0, sqr2 = 0, sqr3 = 0;
    for (uint8_t i = 0; i < n; i++) {
        uint32_t ch = chs[i];
        if (i < 6)       sqr3 |= ch << (5u * i);
        else if (i < 12) sqr2 |= ch << (5u * (i - 6u));
        else             sqr1 |= ch << (5u * (i - 12u));
    }
    sqr1 |= ((uint32_t)(n - 1u)) << 20; // L[3:0] = conversions - 1
    adc->SQR1 = sqr1;
    adc->SQR2 = sqr2;
    adc->SQR3 = sqr3;
}

static void adc_apply_smpr2(uint32_t smpr2) {
    ADC1->SMPR2 = smpr2;
    ADC2->SMPR2 = smpr2;
}

// Program TIM2 for the ADC trigger: channel 2 compare match (PWM mode 1,
// CCR2 = 1) is the ADC regular external trigger. Leaves the counter stopped
// with CNT preloaded to phaseShift.
static void tim2_config_ticks(uint32_t totalTicks, uint32_t phaseShift) {
    if (totalTicks < 2) totalTicks = 2;
    uint32_t psc = (totalTicks + 65535UL) / 65536UL;
    if (psc < 1) psc = 1;
    if (psc > 65536UL) psc = 65536UL;
    uint32_t period = (totalTicks + psc - 1UL) / psc;
    if (period < 2) period = 2;
    if (period > 65536UL) period = 65536UL;

    TIM2->CR1 = 0;
    TIM2->PSC = (uint16_t)(psc - 1UL);
    TIM2->ARR = (uint16_t)(period - 1UL);
    TIM2->CCR2 = 1;
    // CC2S = 00 (output), OC2M = 110 (PWM mode 1), OC2PE = 0
    TIM2->CCMR1 = (TIM2->CCMR1 & ~(0x7B00UL)) | (6UL << 12);
    TIM2->CCER = (TIM2->CCER & ~TIM_CCER_CC2P) | TIM_CCER_CC2E;
    TIM2->EGR = TIM_EGR_UG; // reload PSC/ARR, resets CNT
    // phaseShift is in SYSCLK ticks, while CNT counts prescaled ticks.
    TIM2->CNT = (uint16_t)((phaseShift / psc) % period);
}

// F1 ADC needs an explicit calibration after power-up for accurate readings.
// The ADC must already be powered (ADON set) and idle.
static inline void adc_calibrate(ADC_TypeDef* adc) {
    adc->CR2 |= ADC_CR2_RSTCAL;
    uint32_t timeout = 100000;
    while ((adc->CR2 & ADC_CR2_RSTCAL) && --timeout);
    adc->CR2 |= ADC_CR2_CAL;
    timeout = 100000;
    while ((adc->CR2 & ADC_CR2_CAL) && --timeout);
}

// Software-trigger setup for F1 (EXTSEL = SWSTART, EXTTRIG enabled).
#define ADC_CR2_SWSTART_CFG (ADC_CR2_EXTSEL_0 | ADC_CR2_EXTSEL_1 | ADC_CR2_EXTSEL_2 | ADC_CR2_EXTTRIG)

// Stop DMA/ADC/TIM2 and leave both ADCs in a clean independent 12-bit state
// (analogRead / the component tester drive ADC1 directly afterwards).
static void adc_hw_cleanup(bool clearConfigRegs) {
    if (RCC->APB1ENR & RCC_APB1ENR_TIM2EN) {
        TIM2->CR1 &= ~TIM_CR1_CEN;
    }
    if (RCC->AHBENR & RCC_AHBENR_DMA1EN) {
        DMA1_Channel1->CCR &= ~DMA_CCR_EN;
        uint32_t timeout = 10000;
        while ((DMA1_Channel1->CCR & DMA_CCR_EN) && --timeout);
        DMA1->IFCR = DMA_IFCR_CGIF1;
    }
    if (RCC->APB2ENR & RCC_APB2ENR_ADC1EN) {
        ADC1->CR2 = 0;
        ADC2->CR2 = 0;
        ADC1->CR1 = 0; // clears DUALMOD and SCAN
        ADC2->CR1 = 0;
        ADC1->SR = 0;
        ADC2->SR = 0;
        if (clearConfigRegs) {
            ADC1->SQR1 = 0; ADC1->SQR2 = 0; ADC1->SQR3 = 0;
            ADC2->SQR1 = 0; ADC2->SQR2 = 0; ADC2->SQR3 = 0;
        }
    }
    __DSB();
}

static uint32_t logical_buf_elems() {
    if (!isMultiCh) return s_dualDma ? s_dmaSlots : (s_dmaSlots * 2u);
    return s_dualDma ? (s_dmaSlots * 2u) : s_dmaSlots;
}

static uint32_t current_logical_index() {
    uint32_t slots = s_dmaSlots;
    uint32_t elapsed = slots - (uint32_t)(DMA1_Channel1->CNDTR & 0xFFFFu);
    if (elapsed >= slots) elapsed = 0;
    if (isMultiCh && s_dualDma) elapsed *= 2u;
    return elapsed;
}

// Read one logical sample in the requested bitness (8-bit = top 8 bits of
// the 12-bit conversion; F103 has no 8-bit hardware mode).
static inline uint16_t f1_sample_at(uint32_t idx, bool bitness12) {
    uint16_t v;
    if (!isMultiCh) {
        // Dual same-channel: average the ADC1/ADC2 pair.
        uint32_t w = adcDmaWords[idx];
        v = (uint16_t)(((w & 0xFFFFu) + (w >> 16) + 1u) >> 1);
    } else {
        // 2/4-ch dual: packed halfwords; 3-ch fallback: plain 16-bit DMA.
        v = adcDmaBuf16[idx];
    }
    return bitness12 ? v : (uint16_t)(v >> 4);
}

static uint32_t setup_and_start_adc(bool dual, const uint8_t* chs1, uint8_t n1,
                                    const uint8_t* chs2, uint8_t n2,
                                    uint8_t smpCode, bool circular, uint32_t slotCount) {
    // Clocks + ADC clock prescaler (/6 => 12 MHz from 72 MHz PCLK2)
    RCC->APB2ENR |= RCC_APB2ENR_ADC1EN | RCC_APB2ENR_ADC2EN;
    RCC->AHBENR  |= RCC_AHBENR_DMA1EN;
    RCC->APB1ENR |= RCC_APB1ENR_TIM2EN;
    ADC_PRESC_SET();

    adc_hw_cleanup(true);

    // DMA1 channel 1 (hard-wired to ADC1)
    DMA1_Channel1->CPAR  = (uint32_t)&ADC1->DR;
    DMA1_Channel1->CMAR  = dual ? (uint32_t)adcDmaWords : (uint32_t)adcDmaBuf16;
    DMA1_Channel1->CNDTR = (uint16_t)slotCount;
    uint32_t ccr = DMA_CCR_MINC | DMA_CCR_PL_1;
    if (circular) ccr |= DMA_CCR_CIRC;
    if (dual)     ccr |= DMA_CCR_PSIZE_1 | DMA_CCR_MSIZE_1; // 32-bit dual word
    else          ccr |= DMA_CCR_PSIZE_0 | DMA_CCR_MSIZE_0; // 16-bit
    DMA1_Channel1->CCR = ccr;
    DMA1->IFCR = DMA_IFCR_CGIF1;

    // Sample times for every channel used by either ADC
    uint32_t smpr2 = ADC1->SMPR2;
    for (uint8_t i = 0; i < n1; i++) {
        smpr2 &= ~(7UL << (3u * chs1[i]));
        smpr2 |= ((uint32_t)smpCode << (3u * chs1[i]));
    }
    if (dual) {
        for (uint8_t i = 0; i < n2; i++) {
            smpr2 &= ~(7UL << (3u * chs2[i]));
            smpr2 |= ((uint32_t)smpCode << (3u * chs2[i]));
        }
    }
    adc_apply_smpr2(smpr2);

    adc_write_seq(ADC1, chs1, n1);
    if (dual) adc_write_seq(ADC2, chs2, n2);

    // Power up both ADCs (tSTAB) and calibrate while idle
    ADC1->CR2 = ADC_CR2_ADON;
    if (dual) ADC2->CR2 = ADC_CR2_ADON;
    delayMicroseconds(3);
    adc_calibrate(ADC1);
    if (dual) adc_calibrate(ADC2);

    if (dual) {
        // Master: regular simultaneous mode, SCAN, TIM2_CC2 external trigger,
        // DMA on ADC1 only.
        ADC1->CR1 = (6UL << 16) | ADC_CR1_SCAN; // DUALMOD = 0110
        ADC2->CR1 = ADC_CR1_SCAN;
        // Slave regular group trigger must be SWSTART (EXTSEL=111); the slave
        // is actually started by the master's trigger in dual mode.
        ADC2->CR2 = ADC_CR2_EXTSEL_0 | ADC_CR2_EXTSEL_1 | ADC_CR2_EXTSEL_2 | ADC_CR2_ADON;
        ADC1->CR2 = ADC_TIMER_EXTSEL_T2_CC2 | ADC_CR2_EXTTRIG | ADC_CR2_DMA | ADC_CR2_ADON;
    } else {
        ADC1->CR1 = ADC_CR1_SCAN;
        ADC1->CR2 = ADC_TIMER_EXTSEL_T2_CC2 | ADC_CR2_EXTTRIG | ADC_CR2_DMA | ADC_CR2_ADON;
    }

    DMA1_Channel1->CCR |= DMA_CCR_EN;
    return slotCount;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
void adc_sampler_start(AdcConfig config) {
    sdr_rx_stop();
    if (config.isOscilloscope) {
        sigma_delta_dac_on_osc_start(); // stub on F103
    }
    currentConfig = config;

    // Build multi-channel list from pinMask (oscilloscope only).
    multiChCount = 0;
    isMultiCh = false;
    if (config.isOscilloscope) {
        uint8_t mask = config.pinMask;
        if (mask == 0) mask = 1 << config.pin;
        for (uint8_t i = 0; i < 4; i++) {
            if (mask & (1 << i)) multiChList[multiChCount++] = i;
        }
        if (multiChCount > 1) isMultiCh = true;
    }

    // Active input pins -> analog input; wake ADC/GPIO via HAL.
    if (isMultiCh) {
        for (uint8_t i = 0; i < multiChCount; i++) {
            int p = mapPin(multiChList[i]);
            pinMode(p, INPUT_ANALOG);
        }
        analogRead(mapPin(multiChList[0]));
    } else {
        int p = mapPin(currentConfig.pin);
        pinMode(p, INPUT_ANALOG);
        analogRead(p);
    }

    // Bias outputs PB6..PB9
    clear_all_biases();
    if (isMultiCh) {
        for (uint8_t i = 0; i < multiChCount; i++) {
            set_channel_bias(multiChList[i], currentConfig.enableBias);
        }
    } else if (currentConfig.pin <= 3) {
        set_channel_bias(currentConfig.pin, currentConfig.enableBias);
    }

    // Sample rate
    const uint32_t timerClock = oc_busclk_hz();
    uint32_t rateHz;
    if (currentConfig.isOscilloscope) {
        rateHz = currentConfig.rateKHz * 1000UL;
        if (rateHz < 100) rateHz = 100;
    } else {
        rateHz = currentConfig.voltRateHz;
        if (rateHz < 1000) rateHz = 10000;
        currentConfig.voltRateHz = rateHz;
        // Chunk: max samples per USB packet, default 64 (must fit adcPackedBuf).
        if (currentConfig.voltChunk < 32 || currentConfig.voltChunk > (PACK_BUF_SIZE / 2)) {
            currentConfig.voltChunk = 64;
        }
    }

    // Dual-ADC selection and conversions per trigger.
    bool dual;
    uint8_t convPerTrigger;
    if (isMultiCh) {
        if (multiChCount == 2 || multiChCount == 4) {
            dual = true;
            convPerTrigger = multiChCount / 2; // one conversion per ADC per trigger (2ch:1, 4ch:2)
        } else {
            dual = false; // 3 channels: single-ADC scan fallback
            convPerTrigger = multiChCount;
        }
    } else {
        dual = true; // single channel / voltmeter: both ADCs on same channel
        convPerTrigger = 1;
    }

    const uint32_t adcClk = timerClock / 6u;
    const uint32_t maxRate = adcClk / (14u * convPerTrigger);
    if (rateHz > maxRate) rateHz = maxRate;
    if (!currentConfig.isOscilloscope) currentConfig.voltRateHz = rateHz;

    const uint8_t smpCode = adc_best_smp_code(rateHz, convPerTrigger);
    uint32_t totalTicks = timerClock / rateHz;
    if (totalTicks < 2) totalTicks = 2;

    // Channel sequences for the two ADCs.
    uint8_t chs1[4], chs2[4];
    uint8_t n1 = 0, n2 = 0;
    if (dual) {
        if (isMultiCh) {
            const uint8_t pairs = multiChCount / 2;
            for (uint8_t k = 0; k < pairs; k++) {
                chs1[k] = getAdcChannel(mapPin(multiChList[2 * k]));
                chs2[k] = getAdcChannel(mapPin(multiChList[2 * k + 1]));
            }
            n1 = n2 = pairs;
        } else {
            uint8_t ch = getAdcChannel(mapPin(currentConfig.pin));
            chs1[0] = ch;
            chs2[0] = ch;
            n1 = n2 = 1;
        }
    } else {
        for (uint8_t i = 0; i < multiChCount; i++) {
            chs1[i] = getAdcChannel(mapPin(multiChList[i]));
        }
        n1 = multiChCount;
    }

    s_dualDma = dual;
    s_dmaSlots = dual ? DMA_WORD_CAP : (DMA_BUF_DUAL_BYTES / 2u);

    setup_and_start_adc(dual, chs1, n1, chs2, n2, smpCode, true, s_dmaSlots);

    tim2_config_ticks(totalTicks, 0);
    TIM2->CR1 = TIM_CR1_CEN;

    isRunning = true;
    lastDmaIndex = 0;
    if (currentConfig.isOscilloscope) {
        oscState = STATE_ARMED;
        oscSearchIndex = 0;
        oscLastSearchTime = millis();
    }
}

uint8_t adc_sampler_get_session_id() {
    return currentConfig.sessionId;
}

// ---------------------------------------------------------------------------
// Burst capture (dual same-channel, averaged into the caller's buffer)
// ---------------------------------------------------------------------------
static void adc_sampler_capture_arm_impl(uint8_t pinIndex, uint16_t* outBuf, uint16_t count,
                                         uint32_t totalTicks, uint32_t phaseShift) {
    sdr_rx_stop();
    adc_sampler_stop();

    s_burstRequested = count;
    s_burstWords = (count > DMA_WORD_CAP) ? (uint16_t)DMA_WORD_CAP : count;
    s_burstOutBuf = outBuf;

    int pin = mapPin(pinIndex);
    pinMode(pin, INPUT_ANALOG);
    analogRead(pin);
    uint8_t channel = getAdcChannel(pin);

    // Dual same-channel single conversion needs >= 14 ADCCLK = 84 SYSCLK ticks
    // (ADCCLK = PCLK2/6, PCLK2 = SYSCLK on F103).
    const uint32_t minTicks = 84u;
    if (totalTicks < minTicks) totalTicks = minTicks;
    s_burstTicks = totalTicks;

    const uint32_t rateHz = oc_busclk_hz() / totalTicks;
    const uint8_t smpCode = adc_best_smp_code(rateHz, 1);

    uint8_t chs[1] = { channel };
    setup_and_start_adc(true, chs, 1, chs, 1, smpCode, false, s_burstWords);

    // TIM2 stays STOPPED: adc_sampler_capture_go() starts the grid.
    tim2_config_ticks(totalTicks, phaseShift);
}

void adc_sampler_capture_arm(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t rateKHz, uint32_t phaseShift) {
    if (rateKHz < 1) rateKHz = 1;
    uint32_t totalTicks = oc_busclk_hz() / (rateKHz * 1000UL);
    adc_sampler_capture_arm_impl(pinIndex, outBuf, count, totalTicks, phaseShift);
}

void adc_sampler_capture_arm_ticks(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t sampleTicks, uint32_t phaseShift) {
    if (sampleTicks < 2) sampleTicks = 2;
    adc_sampler_capture_arm_impl(pinIndex, outBuf, count, sampleTicks, phaseShift);
}

void adc_sampler_capture_go() {
    uint32_t syncCyc = 0;
    if (sigma_delta_dac_is_sync_ready()) {
        sigma_delta_dac_trigger_sync(); // stub on F103
        syncCyc = DWT->CYCCNT;
    } else if ((RCC->APB2ENR & RCC_APB2ENR_TIM1EN) && (TIM1->CR1 & TIM_CR1_CEN)) {
        TIM1->CNT = 0;
        TIM1->EGR = TIM_EGR_UG;
        syncCyc = DWT->CYCCNT;
    }
    TIM2->CR1 |= TIM_CR1_CEN;
    s_driveSyncCycle = syncCyc;
    s_goCycle = DWT->CYCCNT;
}

uint32_t adc_sampler_go_cycle(void) { return s_goCycle; }
uint32_t adc_sampler_drive_sync_cycle(void) { return s_driveSyncCycle; }

bool adc_sampler_capture_wait() {
    // Window length from the exact timer tick period (incl. prescaler).
    uint32_t windowUs = (uint32_t)(((uint64_t)s_burstRequested * s_burstTicks * 1000000ULL) /
                                   (uint64_t)oc_busclk_hz());
    uint32_t deadline = micros() + windowUs + 5000UL; // +5 ms hang guard
    while (!(DMA1->ISR & DMA_ISR_TCIF1) && (int32_t)(micros() - deadline) < 0);

    const bool complete = (DMA1->ISR & DMA_ISR_TCIF1) != 0;
    adc_hw_cleanup(true);

    if (complete && s_burstOutBuf != NULL) {
        // Average the ADC1/ADC2 pairs into the caller's 16-bit buffer.
        for (uint16_t i = 0; i < s_burstWords; i++) {
            uint32_t w = adcDmaWords[i];
            s_burstOutBuf[i] = (uint16_t)(((w & 0xFFFFu) + (w >> 16) + 1u) >> 1);
        }
    }
    s_burstOutBuf = NULL;
    // More samples were requested than the staging buffer can hold.
    return complete && (s_burstRequested <= s_burstWords);
}

bool adc_sampler_capture_burst(uint8_t pinIndex, uint16_t* outBuf, uint16_t count, uint32_t rateKHz, uint32_t phaseShift) {
    adc_sampler_capture_arm(pinIndex, outBuf, count, rateKHz, phaseShift);
    adc_sampler_capture_go();
    return adc_sampler_capture_wait();
}

uint8_t adc_sampler_get_channel_mask() {
    if (!isMultiCh) return 0;
    uint8_t m = 0;
    for (uint8_t i = 0; i < multiChCount; i++) m |= (1 << multiChList[i]);
    return m;
}

void adc_sampler_set_bias(bool enable) {
    currentConfig.enableBias = enable;
    if (currentConfig.pin <= 3) {
        set_channel_bias(currentConfig.pin, enable);
    }
}

void adc_sampler_stop() {
    sigma_delta_dac_on_osc_stop(); // stub on F103
    isRunning = false;
    clear_all_biases();
    adc_hw_cleanup(true);
}

// ---------------------------------------------------------------------------
// Oscilloscope frame processing
// ---------------------------------------------------------------------------
bool adc_osc_process_frame(uint8_t** outPtr, uint16_t* outLen) {
    if (!isRunning || !currentConfig.isOscilloscope) return false;

    const bool b12 = currentConfig.bitness12;
    const uint32_t elemsPerFrame = isMultiCh ? multiChCount : 1u;
    uint32_t bufSize = logical_buf_elems();
    bufSize -= bufSize % elemsPerFrame; // keep scan frames atomic
    if (bufSize < elemsPerFrame * 2u) return false;

    uint32_t currentDmaIndex = current_logical_index();
    if (currentDmaIndex >= bufSize) currentDmaIndex = 0;
    if (isMultiCh) currentDmaIndex = (currentDmaIndex / elemsPerFrame) * elemsPerFrame;

    if (oscState == STATE_ARMED) {
        if (isMultiCh) oscSearchIndex = (oscSearchIndex / elemsPerFrame) * elemsPerFrame;

        // Prevent backlog loop starvation: jump ahead if too far behind.
        uint32_t backlog = (currentDmaIndex >= oscSearchIndex) ?
                           (currentDmaIndex - oscSearchIndex) :
                           (bufSize - oscSearchIndex + currentDmaIndex);
        uint32_t jumpBacklog = 256 * elemsPerFrame;
        if (backlog > jumpBacklog) {
            uint32_t half = jumpBacklog / 2;
            oscSearchIndex = (currentDmaIndex >= half) ? (currentDmaIndex - half) : (bufSize - half + currentDmaIndex);
            if (isMultiCh) oscSearchIndex = (oscSearchIndex / elemsPerFrame) * elemsPerFrame;
        }

        bool triggered = false;
        const uint16_t lvl = currentConfig.trigLevel;
        const bool rising = (currentConfig.trigEdge == 1);

        while (oscSearchIndex != currentDmaIndex) {
            uint32_t prevIndex;
            uint32_t sampleIdx;
            if (isMultiCh) {
                uint32_t aligned = (oscSearchIndex / elemsPerFrame) * elemsPerFrame;
                sampleIdx = aligned; // trigger on first channel of multiChList
                prevIndex = (aligned == 0) ? (bufSize - elemsPerFrame) : (aligned - elemsPerFrame);
            } else {
                sampleIdx = oscSearchIndex;
                prevIndex = (oscSearchIndex == 0) ? (bufSize - 1) : (oscSearchIndex - 1);
            }
            uint16_t val = f1_sample_at(sampleIdx, b12);
            uint16_t prevVal = f1_sample_at(prevIndex, b12);
            if (rising) {
                if (prevVal < lvl && val >= lvl) triggered = true;
            } else {
                if (prevVal > lvl && val <= lvl) triggered = true;
            }
            if (triggered) {
                oscTriggerIndex = sampleIdx;
                oscState = STATE_WAIT_POST_TRIGGER;
                break;
            }
            if (isMultiCh) {
                oscSearchIndex = (sampleIdx + elemsPerFrame) % bufSize;
            } else {
                oscSearchIndex = (oscSearchIndex + 1) % bufSize;
            }
        }

        // Auto trigger timeout (50 ms)
        if (currentConfig.trigMode == 0 && !triggered && (millis() - oscLastSearchTime > 50)) {
            oscTriggerIndex = currentDmaIndex;
            if (isMultiCh) oscTriggerIndex = (oscTriggerIndex / elemsPerFrame) * elemsPerFrame;
            oscState = STATE_WAIT_POST_TRIGGER;
        }
    }

    if (oscState == STATE_WAIT_POST_TRIGGER) {
        uint32_t req = currentConfig.reqSamples;
        uint32_t buckets = currentConfig.oscBuckets ? currentConfig.oscBuckets : 800;
        if (buckets < 16) buckets = 16;
        if (buckets > 2048) buckets = 2048;

        // Safety clamp: frame must fit oscFrameBuf; raw request must fit the
        // logical DMA buffer window (F103 buffer is much smaller than F401's).
        const uint32_t bytesPerUnit = b12 ? 2u : 1u;
        {
            uint32_t maxDecimatedUnits = (MAX_FRAME_SIZE / bytesPerUnit) / elemsPerFrame;
            if (2u * buckets > maxDecimatedUnits) buckets = maxDecimatedUnits / 2u;
            if (buckets < 1) buckets = 1;
            uint32_t maxReq = (MAX_FRAME_SIZE / bytesPerUnit) / elemsPerFrame;
            uint32_t maxBufReq = bufSize / elemsPerFrame;
            if (req > maxBufReq) req = maxBufReq;
            if (req > maxReq) req = maxReq;
            if (req < 1) req = 1;
        }
        const uint32_t reqRawElems = req * elemsPerFrame;

        // Single-shot keeps a short baseline before the trigger; auto/normal
        // keep the classic centred window.
        const bool singleShot = (currentConfig.trigMode == 2);
        const uint32_t preRaw = singleShot ? (reqRawElems / 4) : (reqRawElems / 2);
        const uint32_t needRaw = singleShot ? (reqRawElems - preRaw) : (reqRawElems / 2);

        uint32_t dist = (currentDmaIndex >= oscTriggerIndex) ?
                        (currentDmaIndex - oscTriggerIndex) :
                        (bufSize - oscTriggerIndex + currentDmaIndex);

        if (dist >= needRaw) {
            uint32_t startIdx = (oscTriggerIndex >= preRaw) ?
                                (oscTriggerIndex - preRaw) :
                                (bufSize - (preRaw - oscTriggerIndex));
            startIdx = (startIdx / elemsPerFrame) * elemsPerFrame;

            const uint8_t over = currentConfig.oversample;
            uint32_t outUnits = 0;
            uint16_t* outBuf16 = (uint16_t*)oscFrameBuf;
            uint8_t*  outBuf8  = oscFrameBuf;

            for (uint8_t ci = 0; ci < elemsPerFrame; ci++) {
                uint32_t chUnits = 0;
                if (req > buckets) {
                    uint32_t step = req / buckets;
                    if (step < 1) step = 1;
                    if (over > 0) {
                        for (uint32_t i = 0; i < buckets; i++) {
                            uint32_t baseRaw = (startIdx + (uint32_t)(i * step) * elemsPerFrame + ci) % bufSize;
                            uint32_t sum = 0;
                            uint32_t count = (step > 64) ? 64 : step;
                            for (uint32_t k = 0; k < count; k++) {
                                uint32_t e = (baseRaw + k * elemsPerFrame) % bufSize;
                                sum += f1_sample_at(e, b12);
                            }
                            uint16_t avgV = (uint16_t)(sum / count);
                            if (b12) { outBuf16[outUnits + i * 2] = avgV; outBuf16[outUnits + i * 2 + 1] = avgV; }
                            else     { outBuf8[outUnits + i * 2]  = (uint8_t)avgV; outBuf8[outUnits + i * 2 + 1] = (uint8_t)avgV; }
                        }
                    } else {
                        for (uint32_t i = 0; i < buckets; i++) {
                            uint32_t e = (startIdx + (uint32_t)(i * step) * elemsPerFrame + ci) % bufSize;
                            uint16_t minV = f1_sample_at(e, b12);
                            uint16_t maxV = minV;
                            for (uint32_t k = 1; k < step; k++) {
                                e += elemsPerFrame;
                                if (e >= bufSize) e -= bufSize;
                                uint16_t v = f1_sample_at(e, b12);
                                if (v < minV) minV = v;
                                if (v > maxV) maxV = v;
                            }
                            if (b12) {
                                outBuf16[outUnits + i * 2]     = minV;
                                outBuf16[outUnits + i * 2 + 1] = maxV;
                            } else {
                                outBuf8[outUnits + i * 2]     = (uint8_t)minV;
                                outBuf8[outUnits + i * 2 + 1] = (uint8_t)maxV;
                            }
                        }
                    }
                    chUnits = 2 * buckets;
                } else {
                    if (over > 0) {
                        uint32_t winSize = 1u << (over * 2);
                        for (uint32_t i = 0; i < req; i++) {
                            uint32_t sum = 0;
                            for (uint32_t k = 0; k < winSize; k++) {
                                uint32_t e = (startIdx + (i + k) * elemsPerFrame + ci) % bufSize;
                                sum += f1_sample_at(e, b12);
                            }
                            uint16_t avgV = (uint16_t)(sum / winSize);
                            if (b12) outBuf16[outUnits + i] = avgV;
                            else     outBuf8[outUnits + i] = (uint8_t)avgV;
                        }
                    } else {
                        for (uint32_t i = 0; i < req; i++) {
                            uint32_t e = (startIdx + i * elemsPerFrame + ci) % bufSize;
                            uint16_t v = f1_sample_at(e, b12);
                            if (b12) outBuf16[outUnits + i] = v;
                            else     outBuf8[outUnits + i] = (uint8_t)v;
                        }
                    }
                    chUnits = req;
                }
                outUnits += chUnits;
            }

            *outPtr = oscFrameBuf;
            *outLen = (uint16_t)(outUnits * bytesPerUnit);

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
    return false;
}

// ---------------------------------------------------------------------------
// Voltmeter streaming (single-channel dual-ADC pair averaged)
// ---------------------------------------------------------------------------
int adc_sampler_get_available(uint8_t** outPtr) {
    if (!isRunning || currentConfig.isOscilloscope) return 0;

    const uint32_t cap = DMA_WORD_CAP; // word index units == logical samples
    uint32_t currentWords = cap - (uint32_t)(DMA1_Channel1->CNDTR & 0xFFFFu);
    if (currentWords >= cap) currentWords = 0;

    int available = (int)currentWords - (int)lastDmaIndex;
    if (available < 0) available += (int)cap;

    int contiguous = (int)cap - (int)lastDmaIndex;
    if (available > contiguous) available = contiguous;

    uint16_t chunk = currentConfig.voltChunk;
    if (chunk < 32 || chunk > (PACK_BUF_SIZE / 2)) chunk = 64;
    if (available > chunk) available = chunk;

    uint16_t thresh = chunk / 2;
    if (thresh < 16) thresh = 16;
    if (thresh > 512) thresh = 512;
    if (available >= thresh || (available > 0 && available == contiguous)) {
        available = available & ~1; // must be even
        if (available == 0) return 0;
        for (int i = 0; i < available; i++) {
            uint32_t w = adcDmaWords[lastDmaIndex + i];
            uint16_t val = (uint16_t)(((w & 0xFFFFu) + (w >> 16) + 1u) >> 1);
            adcPackedBuf[i * 2] = val & 0xFF;
            adcPackedBuf[i * 2 + 1] = (val >> 8) & 0xFF;
        }
        available *= 2; // return byte count
        *outPtr = adcPackedBuf;
        return available;
    }
    return 0;
}

void adc_sampler_consume(int count) {
    if (count > 0 && !currentConfig.isOscilloscope) {
        count /= 2;
        lastDmaIndex = (lastDmaIndex + (uint32_t)count) % DMA_WORD_CAP;
    }
}

// ---------------------------------------------------------------------------
// Vrefint (ADC1 channel 17, TSVREFE is ADC1->CR2 bit 23 on F1)
// ---------------------------------------------------------------------------
uint32_t adc_sampler_measure_vrefint_sum4096() {
    RCC->APB2ENR |= RCC_APB2ENR_ADC1EN;
    ADC_PRESC_SET();

    ADC1->CR2 = 0;
    ADC1->CR1 = 0;
    ADC1->SQR1 = 0;
    ADC1->SQR2 = 0;
    ADC1->SQR3 = 17;          // VREFINT channel
    ADC1->SMPR1 |= (7UL << 21); // channel 17 max sample time (239.5 cycles)
    ADC1->SR = 0;
    ADC1->CR2 = ADC_CR2_TSVREFE | ADC_CR2_ADON;
    delay(2);
    adc_calibrate(ADC1);
    // Software trigger must be selected as the regular trigger source on F1.
    ADC1->CR2 |= ADC_CR2_SWSTART_CFG;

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
    ADC1->CR1 = 0;
    ADC1->SQR1 = 0;
    ADC1->SQR2 = 0;
    ADC1->SQR3 = 0;
    return sum;
}

uint16_t adc_sampler_measure_vrefint() {
    return (uint16_t)(adc_sampler_measure_vrefint_sum4096() / 4096u);
}

#endif // MT_MCU_F103
