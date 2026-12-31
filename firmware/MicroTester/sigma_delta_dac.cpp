#include "board_config.h"
#if MT_HAS_SIGMA_DELTA
#include "sigma_delta_dac.h"
#include "protocol.h"
#include <Arduino.h>
#include <math.h>
#include "sine_lut.h"

#define sd_dac_buffer (g_sharedMem.dac_standalone)

static uint16_t sd_dac_buf_len = 0;
static bool sd_dac_running = false;
static bool s_isOscRunning = false;
static uint8_t sd_dac_prescaler = 0; // SPI BR field: 0 = /2 (42 MHz), 1 = /4 (21 MHz), ... 7 = /256 (328.125 kHz)

uint16_t sigma_delta_dac_get_max_buf_size() {
    return s_isOscRunning ? SD_DAC_DUAL_MAX_BUF_SIZE : SD_DAC_MAX_BUF_SIZE;
}

static uint32_t sd_dac_actual_freq_hz = 0;

uint16_t sigma_delta_dac_get_buf_len() {
    return sd_dac_buf_len;
}

uint32_t sigma_delta_dac_get_actual_freq() {
    return sd_dac_actual_freq_hz;
}

void sigma_delta_dac_prepare(uint8_t pin, uint16_t length, uint8_t prescalerExp) {
    (void)pin;
    sigma_delta_dac_stop();
    uint16_t maxAllowed = sigma_delta_dac_get_max_buf_size();
    if (length == 0 || length > maxAllowed) return;
    
    // Clear buffer to 0 (0V) instead of 0xAA (1.65V) to avoid DC offset before start
    memset(sd_dac_buffer, 0x00, length);
    
    sd_dac_buf_len = length;
    sd_dac_prescaler = (prescalerExp > 7) ? 7 : prescalerExp;
}

void sigma_delta_dac_init() {
    sd_dac_running = false;
    s_isOscRunning = false;
    sd_dac_buf_len = 0;
    memset(sd_dac_buffer, 0xAA, SD_DAC_MAX_BUF_SIZE);
}

void sigma_delta_dac_write_chunk(uint16_t offset, const uint8_t* data, uint16_t len) {
    if (!data || len == 0) return;
    uint16_t maxAllowed = sigma_delta_dac_get_max_buf_size();
    if (offset + len > maxAllowed) {
        len = (offset < maxAllowed) ? (maxAllowed - offset) : 0;
    }
    if (len > 0) {
        memcpy(&sd_dac_buffer[offset], data, len);
    }
}

static bool sd_dac_sync_ready = false;

static void sigma_delta_dac_prepare_hardware() {
#if defined(ARDUINO_ARCH_STM32) && defined(SPI1)
    // 1. Enable Clocks
    RCC->APB2ENR |= RCC_APB2ENR_SPI1EN;
    RCC->AHB1ENR |= RCC_AHB1ENR_GPIOAEN | RCC_AHB1ENR_GPIOBEN | RCC_AHB1ENR_DMA2EN;

    // 2. Configure PB5 Pin (AF5 - SPI1_MOSI @ 42 MHz)
    GPIOB->MODER   = (GPIOB->MODER   & ~(3U << (5 * 2))) | (2U << (5 * 2)); // AF Mode
    GPIOB->OSPEEDR = (GPIOB->OSPEEDR & ~(3U << (5 * 2))) | (3U << (5 * 2)); // Very High Speed
    GPIOB->AFR[0]  = (GPIOB->AFR[0]  & ~(15U << (5 * 4))) | (5U << (5 * 4)); // AF5 (SPI1_MOSI)
    
    // Always configure PA5 as SPI1_SCK (AF5) to keep the internal state machine happy
    GPIOA->MODER   = (GPIOA->MODER   & ~(3U << (5 * 2))) | (2U << (5 * 2)); // AF Mode
    GPIOA->OSPEEDR = (GPIOA->OSPEEDR & ~(3U << (5 * 2))) | (3U << (5 * 2)); // Very High Speed
    GPIOA->AFR[0]  = (GPIOA->AFR[0]  & ~(15U << (5 * 4))) | (5U << (5 * 4)); // AF5 (SPI1_SCK)

    // 3. Disable DMA & SPI before configuring to prevent hangs
    DMA2_Stream3->CR &= ~DMA_SxCR_EN;
    while (DMA2_Stream3->CR & DMA_SxCR_EN) {}
    SPI1->CR1 &= ~SPI_CR1_SPE;

    // 4. Configure SPI1 (Master, 8-bit, MSB first, prescaler from prepare)
    // CPOL=0, CPHA=0, DFF=0 (8-bit)
    SPI1->CR1 = SPI_CR1_MSTR | SPI_CR1_SSI | SPI_CR1_SSM | (sd_dac_prescaler << SPI_CR1_BR_Pos); 
    
    // CRITICAL: Configure SPI1 for Half-Duplex Transmit Only (1-line bidirectional, output enabled).
    // This physically disables the receiver, meaning the OVR flag will NEVER occur.
    SPI1->CR1 |= SPI_CR1_BIDIMODE | SPI_CR1_BIDIOE;
    
    // Enable SPI TX DMA request
    SPI1->CR2 = SPI_CR2_TXDMAEN;

    // 5. Configure DMA2 Stream 3 Channel 3 for SPI1 TX Circular DMA
    DMA2_Stream3->PAR  = (uint32_t)&(SPI1->DR);
    DMA2_Stream3->M0AR = (uint32_t)sd_dac_buffer;
    DMA2_Stream3->NDTR = sd_dac_buf_len;
    
    // DMA Configuration:
    // CHSEL = 3 (Channel 3 for SPI1_TX)
    // PL = 3 (Very High Priority)
    // MSIZE = 0 (8-bit), PSIZE = 0 (8-bit)
    // MINC = 1 (Memory Increment), PINC = 0 (Periph No Increment)
    // CIRC = 1 (Circular mode)
    // DIR = 1 (Memory-to-Peripheral)
    DMA2_Stream3->CR = (3U << DMA_SxCR_CHSEL_Pos) | 
                       (3U << DMA_SxCR_PL_Pos) | 
                       DMA_SxCR_MINC | 
                       DMA_SxCR_CIRC | 
                       (1U << DMA_SxCR_DIR_Pos);

    // CRITICAL: Clear all status flags for DMA2 Stream 3 before enabling!
    DMA2->LIFCR = DMA_LIFCR_CTCIF3 | DMA_LIFCR_CHTIF3 | DMA_LIFCR_CTEIF3 | DMA_LIFCR_CDMEIF3 | DMA_LIFCR_CFEIF3;
    
    // Clear any pending SPI errors by reading SR and DR
    (void)SPI1->SR;
    (void)SPI1->DR;
#endif
}

void sigma_delta_dac_play() {
    uint16_t maxAllowed = sigma_delta_dac_get_max_buf_size();
    if (sd_dac_buf_len == 0 || sd_dac_buf_len > maxAllowed) return;

    sigma_delta_dac_prepare_hardware();

#if defined(ARDUINO_ARCH_STM32) && defined(SPI1)
    // Enable DMA Stream & SPI Peripheral
    DMA2_Stream3->CR |= DMA_SxCR_EN;
    SPI1->CR1 |= SPI_CR1_SPE;
#endif

    sd_dac_running = true;
    sd_dac_sync_ready = false;
}

#define SD_SINE_AMPL 0.75f

// Shared sine in float +-1.0 (from the flash Q15 table)
static inline float sd_sine_f(uint32_t idx) {
    return (float)sine_lut_at(idx) * (1.0f / 32768.0f);
}

static uint32_t sd_gcd32(uint32_t a, uint32_t b) {
    while (b) { const uint32_t t = a % b; a = b; b = t; }
    return a;
}

static uint32_t sd_lcm32(uint32_t a, uint32_t b) {
    return a / sd_gcd32(a, b) * b;
}

// Generate a full-buffer sine bitstream for freqHz with a 32-bit phase
// accumulator: inc = round(2^32 * f / bitclk), i.e. the generated frequency is
// bitrate * inc / 2^32 == freqHz within 0.005 Hz at every bitrate. The old
// byte-grid period quantization (error ~ f^2/bitrate, MHz-scale above 3 MHz)
// is gone. The modulator order is a parameter: 1 for the SDR mixer LO,
// 2 for FR Sine; the warm-up double pass is kept for both.
static void sigma_delta_dac_generate_sine_table(uint8_t pin, uint32_t freqHz, uint16_t maxRingBytes, uint8_t order) {
    (void)pin;
    if (freqHz < 1) freqHz = 1;
    const uint32_t maxBuf = sigma_delta_dac_get_max_buf_size();
    uint32_t maxBits = (uint32_t)maxBuf * 8u;
    // Optional short ring (fast re-parks, SDR mixer LO): the ring holds whole
    // super-periods only, so the waveform is R identical copies of the same
    // super-period either way -- spectral content does not depend on the
    // ring length at all, every multiple of the super-period wraps seamlessly.
    if (maxRingBytes && (uint32_t)maxRingBytes < maxBuf) {
        maxBits = (uint32_t)maxRingBytes * 8u;
    }

    // 1. Pick SPI prescaler: highest bitrate with (bitrate / freq) <= buffer bits
    uint32_t exp = 7;
    for (uint32_t e = 0; e <= 7; e++) {
        uint32_t br = oc_busclk_hz() >> (e + 1); // PCLK2 == SYSCLK in both configs
        if (br / freqHz <= maxBits) { exp = e; break; }
    }
    const uint32_t bitrate = oc_busclk_hz() >> (exp + 1);
    if (freqHz > bitrate / 2) freqHz = bitrate / 2;   // Nyquist guard

    // 32-bit phase step: 1 cycle = 2^32 units, top bits (SINE_LUT_SHIFT)
    // index the shared sine table.
    // Generated frequency = bitrate * inc / 2^32 == freqHz within 0.005 Hz.
    const uint32_t inc = (uint32_t)(((uint64_t)freqHz << 32) / bitrate);

    // 2. Exact rational super-period: f = bitrate * N / D (reduced), phase walk
    //    over D states; a buffer of lcm(D,8)*repeats bits holds integer periods,
    //    so the DMA ring loops without a waveform discontinuity.
    const uint32_t g = sd_gcd32(freqHz, bitrate);
    uint32_t N = freqHz / g;
    uint32_t D = bitrate / g;
    uint32_t step = sd_lcm32(D, 8);                  // byte-aligned and D-multiple
    if (step > maxBits) {
        // Sine period longer than the buffer (f below the exact grid floor ~110
        // Hz .. ~1 kHz): pick the closest N'/D' with byte-aligned denominator
        // D' = 8*m fitting the buffer. The seam stays exact and the frequency
        // error is <= bitrate/(16*m) < 0.06 Hz.
        uint32_t bestM = maxBits / 8, bestN = 1;
        uint64_t bestErr = 0xFFFFFFFFFFFFFFFFull;
        for (uint32_t m = maxBits / 8; m >= 1; m--) {
            const uint32_t Dp = 8u * m;
            const uint32_t Np = (uint32_t)(((uint64_t)freqHz * Dp + bitrate / 2) / bitrate);
            if (Np < 1 || 2u * Np > Dp) continue;    // keep 1 Hz floor + Nyquist
            const uint64_t a = (uint64_t)Np * bitrate;
            const uint64_t b = (uint64_t)freqHz * Dp;
            const uint64_t err = (a > b) ? (a - b) : (b - a);
            if (err < bestErr) { bestErr = err; bestN = Np; bestM = m; }
        }
        N = bestN;
        D = 8u * bestM;
        step = D;                                    // 8 | D -> lcm == D
    }
    const uint32_t repeats = maxBits / step;
    const uint32_t totalBits = step * repeats;       // N*totalBits/D is integer
    const uint32_t bytes = totalBits >> 3;

    sd_dac_buf_len = (uint16_t)bytes;
    sd_dac_prescaler = (uint8_t)exp;
    // Honest reported frequency: bitrate * N / D (== freqHz on the exact path)
    sd_dac_actual_freq_hz = (uint32_t)(((uint64_t)bitrate * N + D / 2) / D);

    memset(sd_dac_buffer, 0, bytes);

    // 3. Sigma-delta modulator (order 1 or 2). Pass 0 settles the integrator
    //    state; pass 1 records the buffer seeded with that settled state, so
    //    the ring replays without re-warming (no transient burst at every wrap).
    float i1 = 0.0f, i2 = 0.0f, yp = 0.0f;
    for (uint32_t pass = 0; pass < 2; pass++) {
        uint32_t acc = 0;
        if (pass == 0) { i1 = 0.0f; i2 = 0.0f; yp = 0.0f; }   // cold start once
        // pass 1 continues from the pass-0 end state
        for (uint32_t i = 0; i < totalBits; i++) {
            const float x = SD_SINE_AMPL * sd_sine_f(acc >> SINE_LUT_SHIFT);
            acc += inc;
            i1 += x - yp;
            bool bit;
            if (order <= 1) {
                bit = (i1 >= 0.0f);
            } else {
                i2 += i1 - yp;
                bit = (i2 >= 0.0f);
            }
            yp = bit ? 1.0f : -1.0f;
            if (pass == 1) {
                if (bit) sd_dac_buffer[i >> 3] |= (uint8_t)(1u << (7 - (i & 7)));
            }
        }
    }

    sigma_delta_dac_prepare_hardware();
}

// Play a sine wave generated by a 1st-order sigma-delta modulator directly on-device
// (SDR mixer LO path; FR Sine uses prepare_sine_sync with order 2).
// maxRingBytes: 0 = the longest possible ring (max buffer), otherwise cap the
// ring (whole super-periods are kept, so the seam and the spectrum are exact
// and unchanged -- see sigma_delta_dac_generate_sine_table).
// SDR LO disabled: the on-device 1st-order sine for the external mixer is
// commented out. VNA / FR Sine keeps using prepare_sine_sync (order 2) below.
// void sigma_delta_dac_play_sine(uint8_t pin, uint32_t freqHz, uint16_t maxRingBytes) {
//     sigma_delta_dac_generate_sine_table(pin, freqHz, maxRingBytes, 1);
//     sigma_delta_dac_play();
// }

// Pre-load sine wave and DMA registers for synchronous hardware phase-lock trigger with ADC
void sigma_delta_dac_prepare_sine_sync(uint8_t pin, uint32_t freqHz) {
    sigma_delta_dac_stop();
    sigma_delta_dac_generate_sine_table(pin, freqHz, 0, 2);
    sd_dac_sync_ready = true;
}

bool sigma_delta_dac_is_sync_ready() {
    return sd_dac_sync_ready;
}

void sigma_delta_dac_trigger_sync() {
#if defined(ARDUINO_ARCH_STM32) && defined(SPI1)
    DMA2_Stream3->CR |= DMA_SxCR_EN;
    SPI1->CR1 |= SPI_CR1_SPE;
#endif
    sd_dac_running = true;
    sd_dac_sync_ready = false;
}

void sigma_delta_dac_stop() {
    sd_dac_sync_ready = false;
    if (!sd_dac_running) return;

#if defined(ARDUINO_ARCH_STM32) && defined(SPI1)
    if (DMA2_Stream3->CR & DMA_SxCR_EN) {
        DMA2_Stream3->CR &= ~DMA_SxCR_EN;
        while (DMA2_Stream3->CR & DMA_SxCR_EN) {}
    }
    
    // Disable SPI and its DMA requests
    SPI1->CR2 &= ~SPI_CR2_TXDMAEN;
    SPI1->CR1 &= ~SPI_CR1_SPE;
#endif
    sd_dac_running = false;
}

// When Oscilloscope starts, clamp DAC buffer to 16 KB to avoid RAM collision with ADC
void sigma_delta_dac_on_osc_start() {
    s_isOscRunning = true;
    if (sd_dac_running && sd_dac_buf_len > SD_DAC_DUAL_MAX_BUF_SIZE) {
        sd_dac_buf_len = SD_DAC_DUAL_MAX_BUF_SIZE;
#if defined(ARDUINO_ARCH_STM32) && defined(SPI1)
        DMA2_Stream3->CR &= ~DMA_SxCR_EN;
        while (DMA2_Stream3->CR & DMA_SxCR_EN) {}
        DMA2_Stream3->NDTR = sd_dac_buf_len;
        DMA2->LIFCR = DMA_LIFCR_CTCIF3 | DMA_LIFCR_CHTIF3 | DMA_LIFCR_CTEIF3 | DMA_LIFCR_CDMEIF3 | DMA_LIFCR_CFEIF3;
        DMA2_Stream3->CR |= DMA_SxCR_EN;
#endif
    }
}

// When Oscilloscope stops, allow future DAC playback to use full 52 KB
void sigma_delta_dac_on_osc_stop() {
    s_isOscRunning = false;
}

#else // !MT_HAS_SIGMA_DELTA (STM32F103 initial port: SPI1/DMA2 not implemented)

#include "sigma_delta_dac.h"
void sigma_delta_dac_init() {}
void sigma_delta_dac_prepare(uint8_t pin, uint16_t length, uint8_t prescalerExp) { (void)pin; (void)length; (void)prescalerExp; }
void sigma_delta_dac_play() {}
uint16_t sigma_delta_dac_get_buf_len() { return 0; }
uint16_t sigma_delta_dac_get_max_buf_size() { return 0; }
void sigma_delta_dac_write_chunk(uint16_t offset, const uint8_t* data, uint16_t len) { (void)offset; (void)data; (void)len; }
// void sigma_delta_dac_play_sine(uint8_t pin, uint32_t freqHz, uint16_t maxRingBytes) { (void)pin; (void)freqHz; (void)maxRingBytes; }
void sigma_delta_dac_prepare_sine_sync(uint8_t pin, uint32_t freqHz) { (void)pin; (void)freqHz; }
bool sigma_delta_dac_is_sync_ready() { return false; }
void sigma_delta_dac_trigger_sync() {}
uint32_t sigma_delta_dac_get_actual_freq() { return 0; }
void sigma_delta_dac_stop() {}
void sigma_delta_dac_on_osc_start() {}
void sigma_delta_dac_on_osc_stop() {}

#endif // MT_HAS_SIGMA_DELTA
