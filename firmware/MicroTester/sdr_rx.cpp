// SDR Receiver (Phase 0) for MicroTester / STM32F401.
// See sdr_rx.h for the architecture description.
#include "board_config.h"
#if MT_HAS_SDR
#include "sdr_rx.h"
#include "protocol.h"
#include "shared_mem.h"
#include "adc_sampler.h"
#include "pwm_gen.h"
#include "sigma_delta_dac.h"
#include "comp_tester.h"
#include "freq_resp.h"
#include "sine_lut.h"
#include "Adafruit_TinyUSB.h"
#include <math.h>
#include <string.h>

// ------------------------------------------------------------------ memory
// SDR is exclusive with the oscilloscope/DAC modes, so it overlays the shared
// 52 KB pool (same union trick adc_sampler / sigma_delta_dac use).
#define SDR_FFT_N        1024
#define SDR_WF_BINS      (SDR_FFT_N / 2)
// Capture ring depth. Default keeps the full 30 KB ring; when the external
// Polyakov mixer LO runs, the first 12 KB of the shared pool hold the
// sigma-delta DAC ring (CMD_SIGMA_DELTA_SINE, 12288 bytes) so the capture
// ring shrinks to fit above it and never aliases the LO table.
#define SDR_CAP_BYTES_FULL 30720
#define SDR_CAP_BYTES_MIX  18432
#define SDR_LO_RING_BYTES  12288
#define SDR_AUD_RING     4096
#define SDR_AUD_CHUNK    240
#define SDR_LUT_N        1024

// adcBits=8: DMA bytes; adcBits=12: DMA halfwords over the same pool ->
// half the sample depth (12 ms @ 1 Msps, plenty for FFT + DDC chunks).
// Audio samples are ALWAYS 240 per packet; payload bytes double in 12-bit.
// Note: s_aud_wr/s_aud_rd positions count SAMPLES, byte offset = pos << shift.
typedef struct {
    float    fft_re[SDR_FFT_N];             // FFT work + input windowing
    float    fft_im[SDR_FFT_N];
    float    win[SDR_FFT_N];                // Hann window
    float    tw_c[SDR_FFT_N / 2];           // twiddle cos
    float    tw_s[SDR_FFT_N / 2];           // twiddle sin
    int8_t   nco_lut[SDR_LUT_N];            // cosine LO table (q8)
    uint8_t  aud_ring[SDR_AUD_RING];        // decimated audio output ring (int8 or int16 LE)
    // USB packet assembly buffers: [PKT hdr(3)][seq][meta][samples/bins] built
    // in place, so each packet goes out with ONE robust_write instead of two.
    uint8_t  wf_buf[3 + 2 + SDR_WF_BINS];       // [hdr][seq][meta][bins]
    uint8_t  aud_pkt[3 + 2 + SDR_AUD_CHUNK * 2]; // [hdr][seq][meta][samples] (room for int16 mode)
} SdrWork;

// The capture ring lives right after SdrWork: in default mode SDR starts at
// pool offset 0 (30 KB ring); in mixer mode SDR starts at SDR_LO_RING_BYTES
// and gets the 18 KB ring that fits above the sigma-delta LO table.
typedef char sdr_size_check[(sizeof(SdrWork) + SDR_CAP_BYTES_FULL <= SHARED_MEM_POOL_SIZE) ? 1 : -1];
typedef char sdr_mix_layout_check[(SDR_LO_RING_BYTES + sizeof(SdrWork) + SDR_CAP_BYTES_MIX <= SHARED_MEM_POOL_SIZE) ? 1 : -1];
static uint32_t s_mem_off = 0;
#define SDR ((SdrWork*)(g_sharedMem.raw + s_mem_off))
static inline uint8_t* sdr_cap_ptr(void) { return g_sharedMem.raw + s_mem_off + sizeof(SdrWork); }

// ------------------------------------------------------------------ state
static bool     s_running = false;
static uint32_t s_fs_hz = 1000000;    // effective ADC fs
static uint32_t s_tim_period = 84;    // TIM2 ticks per sample
static uint16_t s_wf_fps = 10;
static uint8_t  s_pin_idx = 0;

static uint32_t s_listen_hz = 0;
static uint16_t s_if0_hz = SDR_IF0_DEFAULT_HZ;
static uint8_t  s_parity = 0;         // 0 = direct fold, 1 = mirrored

static uint8_t  s_adc_bits = 8;       // 8 or 12: ADC resolution + DMA width + audio format
static uint32_t s_cap_samp = SDR_CAP_BYTES_FULL;   // capture ring depth in SAMPLES
static uint32_t s_samp_shift = 0;     // 0 (8-bit) or 1 (12-bit); byte-pos = sample << shift

// Spectrum analyzer: complex DDC (I/Q, no image fold) + selectable CIC R.
// s_aud_bps = bytes per stored sample-unit (1 sample-unit = 1 I/Q pair in
// complex mode), s_aud_cap = ring depth in sample-units (always a power of 2:
// 2048/1, 2048/2, 2048/4). Amplitude scale is R-independent (CIC gain R^3 is
// divided out per chain), so dB readings are comparable across R.
static uint8_t  s_cplx = 0;           // complex I/Q DDC mode (analyzer)
static uint8_t  s_rcode = 0;          // CIC R code: R = 32 >> rcode (0..3)
static uint32_t s_cic_shift = 15;     // per-chain output shift (log2(R^3))
static uint32_t s_aud_bps = 1;        // bytes per sample-unit in aud_ring
static uint32_t s_aud_cap = SDR_AUD_RING;     // ring depth in sample-units
static uint32_t s_snap_cap = 1024;    // snapshot units = 2048 payload bytes, independent of ring size

// NOT volatile on purpose: phase and increment are only touched from the same
// main-loop context (sdr_rx_tune() runs from the USB command handler, the DDC
// below runs from sdr_rx_loop()). Register-caching them across the whole DDC
// chunk saves one load + one store per sample against the 1.5 Msps ceiling.
static uint32_t s_nco_phase = 0;
static int32_t  s_nco_inc = 0;

static int32_t s_cic_i0, s_cic_i1, s_cic_i2;
static int32_t s_cic_d1, s_cic_d2, s_cic_d3;
static uint8_t s_cic_cnt = 0;
static int32_t s_dclp = 0;   // slow-tracking input DC estimate (kills ADC off x LO tone)

// Complex mode: second (Q) CIC chain. The I chain reuses s_cic_* above.
static int32_t s_cic_q0, s_cic_q1, s_cic_q2;
static int32_t s_cic_qd1, s_cic_qd2, s_cic_qd3;

// Snapshot handshake (complex mode): 0 = idle, 1 = armed (drain the ring on
// the next loop pass), 2 = capturing until the ring holds a full snapshot.
static uint8_t  s_snap_state = 0;

static uint16_t s_aud_wr = 0, s_aud_rd = 0;
static uint8_t  s_aud_seq = 0, s_wf_seq = 0;
static uint32_t s_last_pos = 0;
static uint32_t s_wf_due_ms = 0;

static bool     s_tables_ok = false;
static uint32_t s_tables_off = 0xFFFFFFFFu;

// Exposed by MicroTester.ino
extern Adafruit_USBD_WebUSB usb_web;
bool robust_write(const uint8_t* data, uint16_t len);

// ------------------------------------------------------------------ pin map
static int sdr_map_pin(uint8_t configPin) {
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

static uint8_t sdr_adc_ch(int pin) {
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

// ------------------------------------------------------------------ setup
static void sdr_build_tables(void) {
    const float PI2 = 6.283185307179586f;
    for (uint16_t i = 0; i < SDR_FFT_N; i++) {
        SDR->win[i] = 0.5f - 0.5f * sine_lut_cos(PI2 * (float)i / (float)(SDR_FFT_N - 1));
    }
    for (uint16_t k = 0; k < SDR_FFT_N / 2; k++) {
        SDR->tw_c[k] = sine_lut_cos(PI2 * (float)k / (float)SDR_FFT_N);
        SDR->tw_s[k] = sine_lut_sin(PI2 * (float)k / (float)SDR_FFT_N);
    }
    for (uint16_t i = 0; i < SDR_LUT_N; i++) {
        // Cosine LO table derived from the shared quarter-wave sine LUT:
        // cos(p) = sin(p+90deg) = sine_lut_at(idx + SINE_LUT_QUARTER), which
        // rebuilds the rest of the circle by symmetry. The source grid is
        // SINE_LUT_N points (32x finer than SDR_LUT_N), so the 1024-point
        // NCO grid samples it exactly -- no interpolation error.
        const uint32_t b = ((uint32_t)i * SINE_LUT_N) / SDR_LUT_N + SINE_LUT_QUARTER;
        const int32_t v  = sine_lut_at(b);
        const int32_t q  = ((v * 127) + 16384) >> 15;   // Q15 -> +-127
        SDR->nco_lut[i] = (int8_t)q;
    }
    s_tables_ok = true;
}

static inline uint32_t sdr_pos(void) {
    // NDTR counts DMA transfers: bytes (8-bit) or halfwords (12-bit)
    uint32_t p = s_cap_samp - DMA2_Stream0->NDTR;
    if (p >= s_cap_samp) p = 0;
    return p;
}

void sdr_rx_start(uint16_t fsKHz, uint8_t wfFps, uint8_t pinIdx, uint8_t adcBits,
                  uint8_t modeBits) {
    // modeBits bit3 (external Polyakov mixer LO) is ignored: the SDR mixer and
    // its on-device sigma-delta sine LO are removed, so the capture ring always
    // uses the full pool layout starting at offset 0.
    // const bool mixLo = (modeBits & 0x08u) != 0;
    // s_mem_off = mixLo ? SDR_LO_RING_BYTES : 0u;
    // const uint32_t capBytes = mixLo ? SDR_CAP_BYTES_MIX : SDR_CAP_BYTES_FULL;
    s_mem_off = 0u;
    const uint32_t capBytes = SDR_CAP_BYTES_FULL;
    if (!s_tables_ok || s_tables_off != s_mem_off) {
        sdr_build_tables();
        s_tables_off = s_mem_off;
    }
    if (fsKHz < 200) fsKHz = SDR_FS_DEFAULT_KHZ;
    if (fsKHz > 1500) fsKHz = 1500;
    if (wfFps < 2) wfFps = 2;
    if (wfFps > 30) wfFps = 30;
    if (pinIdx > 8) pinIdx = 0;
    if (adcBits != 12) adcBits = 8;

    s_pin_idx = pinIdx;
    s_wf_fps = wfFps;
    s_adc_bits = adcBits;
    s_samp_shift = (adcBits == 12) ? 1 : 0;
    s_cap_samp = capBytes >> s_samp_shift;               // same pool, half depth in 12-bit

    // Analyzer mode: bit0 = complex DDC, bits1-2 = CIC R code (R = 32 >> code).
    s_cplx = (modeBits & 0x01) ? 1u : 0u;
    s_rcode = (modeBits >> 1) & 3u;
    s_cic_shift = 15u - 3u * s_rcode;                    // CIC gain R^3, R = 32>>rcode
    s_aud_bps = (s_cplx ? 2u : 1u) << s_samp_shift;      // 1, 2, 2, or 4 bytes per unit
    s_aud_cap = SDR_AUD_RING / s_aud_bps;
    s_snap_cap = 2048u / s_aud_bps;                      // 1024 int8 pairs / 512 int16 pairs

    s_tim_period = oc_busclk_hz() / ((uint32_t)fsKHz * 1000UL);
    if (s_tim_period < 2) s_tim_period = 2;
    s_fs_hz = oc_busclk_hz() / s_tim_period; // TIM2CLK == SYSCLK in both configs

    // Reset DSP state
    s_nco_phase = 0;
    s_nco_inc = 0;
    s_cic_i0 = s_cic_i1 = s_cic_i2 = 0;
    s_cic_d1 = s_cic_d2 = s_cic_d3 = 0;
    s_cic_q0 = s_cic_q1 = s_cic_q2 = 0;
    s_cic_qd1 = s_cic_qd2 = s_cic_qd3 = 0;
    s_cic_cnt = 0;
    s_dclp = 0;
    s_snap_state = 0;
    s_aud_wr = 0; s_aud_rd = 0;
    s_aud_seq = 0; s_wf_seq = 0;
    s_parity = 0;
    s_listen_hz = 0;
    s_if0_hz = SDR_IF0_DEFAULT_HZ;

    // Make sure nothing else owns TIM2/DMA/pins
    adc_sampler_stop();
    pwm_gen_stop();
    sigma_delta_dac_stop();
    comp_tester_stop();
    fr_stop();

    int pin = sdr_map_pin(s_pin_idx);
    pinMode(pin, INPUT_ANALOG);
    analogRead(pin); // Wake up ADC and GPIO via HAL
    uint8_t ch = sdr_adc_ch(pin);

    // SDR is a passive RX: all bias lines Hi-Z, no pulls on ADC pins
    GPIOB->MODER &= ~((3UL << (6 * 2)) | (3UL << (7 * 2)) | (3UL << (8 * 2)) | (3UL << (9 * 2)));
    GPIOA->PUPDR &= ~((3UL << (1 * 2)) | (3UL << (2 * 2)) | (3UL << (3 * 2)) | (3UL << (4 * 2)));

    RCC->APB2ENR |= RCC_APB2ENR_ADC1EN;
    RCC->AHB1ENR |= RCC_AHB1ENR_DMA2EN;
    RCC->APB1ENR |= RCC_APB1ENR_TIM2EN;

    // DMA2 Stream0 Ch0 -> circular capture (bytes @8-bit, halfwords @12-bit)
    DMA2_Stream0->CR = 0;
    while (DMA2_Stream0->CR & DMA_SxCR_EN);
    DMA2->LIFCR = 0x3F;
    DMA2_Stream0->PAR = (uint32_t)&ADC1->DR;
    DMA2_Stream0->M0AR = (uint32_t)sdr_cap_ptr();
    DMA2_Stream0->NDTR = s_cap_samp;             // transfers = samples
    {
        uint32_t sz = (s_adc_bits == 12) ? 1u : 0u;   // 0 = byte, 1 = halfword
        DMA2_Stream0->CR = (0 << 25) |
                           (sz << 13) |  // MSIZE
                           (sz << 11) |  // PSIZE
                           DMA_SxCR_MINC |
                           DMA_SxCR_CIRC |
                           (0 << 6);
    }
    DMA2_Stream0->CR |= DMA_SxCR_EN;

    // ADC1 resolution + single channel + TIM2-trigger
    ADC->CCR &= ~(3 << 16);          // ADCCLK = PCLK2/2 = 42 MHz
    ADC1->CR2 = 0;
    ADC1->CR1 = ADC_CR1_SCAN | ((s_adc_bits == 12) ? (0 << 24) : (2 << 24)); // RES: 12- or 8-bit
    ADC1->SQR1 = 0;
    ADC1->SQR2 = 0;
    ADC1->SQR3 = ch;
    ADC1->SMPR2 &= ~(7 << (3 * ch));
    // Sampling time must fit the TIM2 period (conversion = SMP + 12 cyc in
    // 12-bit mode / SMP + 7 in 8-bit @42 MHz). Worst case 12-bit:
    // SMP 15 -> 27 cyc = 643 ns (fits any fs <= 1.55 Msps).
    if (s_fs_hz > 1550000)      ADC1->SMPR2 |= (0 << (3 * ch)); // 3 cycles
    else if (s_fs_hz >= 400000) ADC1->SMPR2 |= (1 << (3 * ch)); // 15 cycles
    else                        ADC1->SMPR2 |= (4 << (3 * ch)); // 84 cycles
    ADC1->CR2 = (1 << 28) | (0x06 << 24) | ADC_CR2_DMA | ADC_CR2_DDS | ADC_CR2_ADON;

    // TIM2 update -> TRGO
    TIM2->CR1 = 0;
    TIM2->PSC = 0;
    TIM2->ARR = s_tim_period - 1;
    TIM2->CNT = 0;
    TIM2->EGR = TIM_EGR_UG;
    TIM2->CR2 = TIM_CR2_MMS_1;
    TIM2->CR1 |= TIM_CR1_CEN;

    s_last_pos = sdr_pos();
    s_wf_due_ms = millis() + 300;
    s_running = true;
}

void sdr_rx_stop(void) {
    if (!s_running) return;
    s_running = false;
    TIM2->CR1 &= ~TIM_CR1_CEN;
    ADC1->CR2 = 0;
    ADC1->CR1 = 0;
    DMA2_Stream0->CR &= ~DMA_SxCR_EN;
    uint32_t timeout = 10000;
    while ((DMA2_Stream0->CR & DMA_SxCR_EN) && --timeout);
}

// --------------------------------------------------------------- tune
// Fold listen RF into [0, fs/2) and set the NCO so the channel appears at
// +IF0 (dc offset & 1/f noise stay away from the audio band). Parity of the
// half-zone (mirror orientation) is reported to the host in packet meta bit0.
void sdr_rx_tune(uint32_t fListenHz, uint16_t if0Hz) {
    if (!s_running) {
        s_listen_hz = fListenHz;
        s_if0_hz = if0Hz;
        return;
    }
    s_listen_hz = fListenHz;
    s_if0_hz = if0Hz;
    uint32_t half = s_fs_hz / 2;
    uint32_t z = fListenHz / half;
    s_parity = (uint8_t)(z & 1);
    int32_t nu;
    if (s_parity) nu = (int32_t)((z + 1) * half) - (int32_t)fListenHz; // mirrored
    else          nu = (int32_t)(fListenHz - z * half);                // direct
    int32_t f_nco = nu - (int32_t)if0Hz;
    s_nco_inc = (int32_t)(((int64_t)f_nco << 32) / (int64_t)s_fs_hz);
    // NOTE: s_nco_phase is intentionally NOT reset -> glitch-free retune.
}

// --------------------------------------------------------------- FFT
// In-place iterative radix-2 DIT with precomputed twiddles.
static void sdr_fft(void) {
    float* re = SDR->fft_re;
    float* im = SDR->fft_im;

    for (uint16_t i = 1, j = 0; i < SDR_FFT_N; i++) {
        uint16_t bit = SDR_FFT_N >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            float t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
        }
    }

    for (uint16_t len = 2; len <= SDR_FFT_N; len <<= 1) {
        uint16_t half = len >> 1;
        uint16_t step = SDR_FFT_N / len;
        for (uint16_t i = 0; i < SDR_FFT_N; i += len) {
            for (uint16_t j = 0; j < half; j++) {
                float C = SDR->tw_c[(uint32_t)j * step];
                float S = SDR->tw_s[(uint32_t)j * step];
                uint16_t a = i + j;
                uint16_t b = a + half;
                float xr = re[b], xi = im[b];
                float tr = xr * C + xi * S;
                float ti = xi * C - xr * S;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
            }
        }
    }
}

// --------------------------------------------------------------- waterfall
// Capture config (DMA width, ADC RES) lives in sdr_rx_start; WF bins are
// always 8-bit-scaled, so the browser grid needs no mode-dependent offsets.
static void sdr_send_wf(uint32_t pos) {
    // Capture depth is not a power of two, so wrap by the real modulo.
    uint32_t idx = (pos + s_cap_samp - SDR_FFT_N) % s_cap_samp;
    const uint8_t* cap8 = sdr_cap_ptr();
    const uint16_t* cap16 = (const uint16_t*)sdr_cap_ptr();
    uint32_t shift = s_samp_shift;
    float* re = SDR->fft_re;
    float* im = SDR->fft_im;

    for (uint16_t i = 0; i < SDR_FFT_N; i++) {
        int32_t v;
        if (shift == 0) {
            v = (int16_t)cap8[idx] - 128;   // -128..127
        } else {
            v = (int16_t)cap16[idx] - 2048; // -2048..2047
            v >>= 4;               // 12-bit counts -> 8-bit scale (floor div)
        }
        if (++idx == s_cap_samp) idx = 0;
        re[i] = (float)v * SDR->win[i];
        im[i] = 0.0f;
    }
    sdr_fft();

    uint8_t* wf = SDR->wf_buf;
    wf[0] = PKT_SDR_WF;
    wf[1] = (2 + SDR_WF_BINS) & 0xFF;
    wf[2] = ((2 + SDR_WF_BINS) >> 8) & 0xFF;
    wf[3] = s_wf_seq++;
    wf[4] = s_parity | ((s_adc_bits == 12) ? 0x02 : 0x00);
    // 12-bit: real noise floor sits ~24 dB lower than the 8-bit one and
    // would map to byte 0 (black waterfall) -> lift the display range so
    // the floor keeps its usual row; true weak signals then appear below it.
    const float db_off = (s_adc_bits == 12) ? 24.0f : 0.0f;
    for (uint16_t k = 0; k < SDR_WF_BINS; k++) {
        float m2 = re[k] * re[k] + im[k] * im[k];
        float db = 10.0f * log10f(m2 + 1.0e-9f);
        int v = (int)((db + db_off) * 2.8f);
        if (v < 0) v = 0;
        if (v > 255) v = 255;
        wf[5 + k] = (uint8_t)v;
    }
    // Bins 0..2 carry the ADC DC offset (always hot, white column at x=0);
    // Hann spreads that energy over ~4 bins -> substitute a quiet neighbor.
    wf[5] = wf[9];
    wf[6] = wf[9];
    wf[7] = wf[9];

    if (!usb_web.connected()) return;
    if (!robust_write(wf, 3 + 2 + SDR_WF_BINS)) return;
    usb_web.flush();
}

// --------------------------------------------------------------- DDC + CIC
// Per-sample DSP core: DC blocker + NCO mix + CIC integrator/comb. Inlined
// into specialized loops below so the 8-bit/12-bit fetch (shift branch,
// int16 conversion) is resolved once per ddc_range() call instead of once per
// sample, and the output clamp limits become call-constant registers instead
// of a mode branch inside the decimation path.

// Store one decimated output sample-unit (1 sample in real mode, 1 I/Q pair
// in complex mode) into the audio ring.
static inline void sdr_aud_store(int32_t vi, int32_t vq, int32_t out_max, int32_t out_min) {
    if (vi > out_max) vi = out_max;
    else if (vi < out_min) vi = out_min;
    if (vq > out_max) vq = out_max;
    else if (vq < out_min) vq = out_min;

    // Drop oldest audio if the ring is full (loop stalled)
    while ((uint16_t)(s_aud_wr - s_aud_rd) >= s_aud_cap) s_aud_rd++;
    // Positions are sample-unit counts; the byte offset is a multiple of
    // s_aud_bps and the ring size is divisible by it, so a unit never
    // straddles the ring wrap.
    uint32_t off = (s_aud_wr & (s_aud_cap - 1)) * s_aud_bps;
    switch (s_aud_bps) {
        case 1:
            SDR->aud_ring[off] = (uint8_t)((int8_t)vi);
            break;
        case 2:
            if (s_cplx) {                       // interleaved int8 I/Q pair
                SDR->aud_ring[off]     = (uint8_t)((int8_t)vi);
                SDR->aud_ring[off + 1] = (uint8_t)((int8_t)vq);
            } else {                            // int16 LE, -2048..2047
                uint16_t u = (uint16_t)vi;
                SDR->aud_ring[off]     = (uint8_t)(u & 0xFF);
                SDR->aud_ring[off + 1] = (uint8_t)(u >> 8);
            }
            break;
        default: {                              // 4: int16 LE I/Q pair
            uint16_t ui = (uint16_t)vi;
            uint16_t uq = (uint16_t)vq;
            SDR->aud_ring[off]     = (uint8_t)(ui & 0xFF);
            SDR->aud_ring[off + 1] = (uint8_t)(ui >> 8);
            SDR->aud_ring[off + 2] = (uint8_t)(uq & 0xFF);
            SDR->aud_ring[off + 3] = (uint8_t)(uq >> 8);
            break;
        }
    }
    s_aud_wr++;
}

static inline void sdr_ddc_sample_real(int16_t xc, int32_t out_max, int32_t out_min) {
    // 1-pole DC blocker, tau ~2k samples (fc ~75 Hz @ 1 MP): far below the
    // wanted alias band (>= IF0 - bw/2), removes the DC x NCO product.
    s_dclp += (xc - s_dclp) >> 11;
    const int16_t xcd = (int16_t)(xc - s_dclp);
    const int8_t c = SDR->nco_lut[(s_nco_phase >> 22) & (SDR_LUT_N - 1)];
    s_nco_phase += (uint32_t)s_nco_inc;

    const int32_t mix = ((int32_t)xcd * (int32_t)c) >> 7;
    // Hogenauer CIC N=3: ALL integrators run at the input rate and the combs
    // tap consecutive decimated ticks. Integrating i1/i2 only every R-th
    // sample collapses the chain to a single moving average (N=1), which
    // with the R^3 output shift killed the audio level by 1/R^2.
    s_cic_i0 += mix;
    s_cic_i1 += s_cic_i0;
    s_cic_i2 += s_cic_i1;
    if (++s_cic_cnt >= (uint8_t)(32u >> s_rcode)) {
        s_cic_cnt = 0;
        int32_t c1 = s_cic_i2 - s_cic_d1; s_cic_d1 = s_cic_i2;
        int32_t c2 = c1 - s_cic_d2;       s_cic_d2 = c1;
        int32_t c3 = c2 - s_cic_d3;       s_cic_d3 = c2;
        int32_t v = c3 >> s_cic_shift;    // CIC gain R^N divided out
        sdr_aud_store(v, 0, out_max, out_min);
    }
}

// Complex DDC: the same NCO feeds BOTH chains. The Q chain multiplies with
// -sin(p), which is the cosine LUT read one quarter turn ahead
// (cos(p + 90deg) = -sin(p)), so y = I + jQ = x * e^{-jp} is a true
// down-conversion: no image folding, full +-fs_out/2 span per tune.
static inline void sdr_ddc_sample_cplx(int16_t xc, int32_t out_max, int32_t out_min) {
    s_dclp += (xc - s_dclp) >> 11;
    const int16_t xcd = (int16_t)(xc - s_dclp);
    const uint32_t idx = (s_nco_phase >> 22) & (SDR_LUT_N - 1);
    const int8_t c = SDR->nco_lut[idx];
    const int8_t sneg = SDR->nco_lut[(idx + (SDR_LUT_N / 4)) & (SDR_LUT_N - 1)];
    s_nco_phase += (uint32_t)s_nco_inc;

    const int32_t mi = ((int32_t)xcd * (int32_t)c) >> 7;
    const int32_t mq = ((int32_t)xcd * (int32_t)sneg) >> 7;
    // Same Hogenauer rule as the real chain: both CIC chains integrate at fs.
    s_cic_i0 += mi;
    s_cic_q0 += mq;
    s_cic_i1 += s_cic_i0;
    s_cic_q1 += s_cic_q0;
    s_cic_i2 += s_cic_i1;
    s_cic_q2 += s_cic_q1;
    if (++s_cic_cnt >= (uint8_t)(32u >> s_rcode)) {
        s_cic_cnt = 0;
        int32_t c1 = s_cic_i2 - s_cic_d1; s_cic_d1 = s_cic_i2;
        int32_t c2 = c1 - s_cic_d2;       s_cic_d2 = c1;
        int32_t c3 = c2 - s_cic_d3;       s_cic_d3 = c2;
        int32_t d1 = s_cic_q2 - s_cic_qd1; s_cic_qd1 = s_cic_q2;
        int32_t d2 = d1 - s_cic_qd2;       s_cic_qd2 = d1;
        int32_t d3 = d2 - s_cic_qd3;       s_cic_qd3 = d2;
        sdr_aud_store(c3 >> s_cic_shift, d3 >> s_cic_shift, out_max, out_min);
    }
}

static void sdr_ddc_range(uint32_t start, uint32_t count) {
    const uint8_t* cap8 = sdr_cap_ptr();
    const uint16_t* cap16 = (const uint16_t*)sdr_cap_ptr();
    // count <= starve < s_cap_samp, so the range wraps at most once.
    uint32_t idx = start;
    if (s_cplx) {
        if (s_samp_shift == 0) {
            for (uint32_t i = 0; i < count; i++) {
                sdr_ddc_sample_cplx((int16_t)((int16_t)cap8[idx] - 128), 127, -128);
                if (++idx == s_cap_samp) idx = 0;
            }
        } else {
            for (uint32_t i = 0; i < count; i++) {
                sdr_ddc_sample_cplx((int16_t)((int16_t)cap16[idx] - 2048), 2047, -2048);
                if (++idx == s_cap_samp) idx = 0;
            }
        }
        return;
    }
    if (s_samp_shift == 0) {
        for (uint32_t i = 0; i < count; i++) {
            sdr_ddc_sample_real((int16_t)((int16_t)cap8[idx] - 128), 127, -128);
            if (++idx == s_cap_samp) idx = 0;
        }
    } else {
        for (uint32_t i = 0; i < count; i++) {
            sdr_ddc_sample_real((int16_t)((int16_t)cap16[idx] - 2048), 2047, -2048);
            if (++idx == s_cap_samp) idx = 0;
        }
    }
}

// --------------------------------------------------------------- audio TX
// Real-mode demod stream only; in complex (analyzer) mode the channel data
// leaves the MCU as PKT_SDR_DDC snapshots instead.
// 12-bit ADC samples are packed into int8 on the wire (>>4): the measured F401
// budget at fs=1 MHz was ddc 580 + usb 315 + wf 125 = 1019 ms/s, so halving
// the audio bytes removes ~150 ms/s without changing fs or the 500-kHz grid.
// meta bit1 = 12-bit source, bit2 = int8-packed (host expands <<4).
static void sdr_send_audio(void) {
    if (s_cplx) return;
    uint32_t ring_samp = s_aud_cap;                       // ring depth in samples
    const bool packed12 = (s_adc_bits == 12);
    uint32_t chunk_bytes = SDR_AUD_CHUNK;                 // always 240 bytes on the wire
    uint8_t* pkt = SDR->aud_pkt;
    const uint8_t* ring = SDR->aud_ring;
    for (uint8_t n = 0; n < 3; n++) {
        if (!usb_web.connected()) return;
        uint16_t avail = (uint16_t)(s_aud_wr - s_aud_rd);
        if (avail < SDR_AUD_CHUNK) return;

        // Header goes straight into the packet buffer -> single USB write
        // per packet (payload = [seq][meta][samples], 2 + chunk_bytes bytes).
        pkt[0] = PKT_SDR_AUDIO;
        pkt[1] = (2 + chunk_bytes) & 0xFF;
        pkt[2] = ((2 + chunk_bytes) >> 8) & 0xFF;
        pkt[3] = s_aud_seq++;
        pkt[4] = (uint8_t)(s_parity | (packed12 ? 0x06 : 0x00));
        // byte offset on the ring; always even in 16-bit mode -> no torn sample
        uint32_t rb = (uint32_t)(s_aud_rd & (ring_samp - 1)) * s_aud_bps;
        if (packed12) {
            // Pack each int16 LE sample to int8 with a 4-bit right shift.
            const uint32_t rm = SDR_AUD_RING - 1;
            for (uint16_t i = 0; i < SDR_AUD_CHUNK; i++) {
                uint32_t off = (rb + 2u * i) & rm;
                int16_t v = (int16_t)(ring[off] | (ring[(off + 1) & rm] << 8));
                pkt[5 + i] = (uint8_t)(v >> 4);
            }
        } else if (rb + chunk_bytes <= SDR_AUD_RING) {
            memcpy(&pkt[5], &ring[rb], chunk_bytes);
        } else {
            uint32_t part = SDR_AUD_RING - rb;
            memcpy(&pkt[5], &ring[rb], part);
            memcpy(&pkt[5 + part], &ring[0], chunk_bytes - part);
        }
        s_aud_rd += SDR_AUD_CHUNK;

        if (!robust_write(pkt, 5 + chunk_bytes)) return;
        usb_web.flush();
    }
}

// --------------------------------------------------------------- DDC snapshot
// Same idea as the ino's drain_usb_tx(): push the short tail of a packet out
// as its own USB packet before anything else is queued, so the next packet
// starts a clean transfer. Bounded, keeps the TinyUSB task alive.
static void sdr_drain_tx(void) {
    uint32_t t0 = millis();
    while ((millis() - t0) < 25) {
        usb_web.flush();
        #if defined(ARDUINO_ARCH_STM32)
        TinyUSB_Device_Task();
        if (tud_vendor_write_available() >= CFG_TUD_VENDOR_TX_BUFSIZE) return; // FIFO drained
        #else
        return;
        #endif
    }
}

// One-shot snapshot of the DDC channel ring (complex mode only, armed by
// sdr_rx_snap()). The AUDIO ring is 4096 bytes for smooth streaming; a
// snapshot still takes only its last 2048 bytes: 1024 int8 I/Q pairs (or 512
// int16 pairs). Sent as [PKT_SDR_DDC][len16][seq][meta][data] with the data
// written straight from the ring in two segments across the wrap (no staging
// buffer; the host reassembles by [type][len16]).
static void sdr_send_ddc_snap(void) {
    if (!usb_web.connected()) return;
    uint8_t hdr[5];
    uint16_t plen = (uint16_t)(2 + s_snap_cap * s_aud_bps);  // seq + meta + data
    hdr[0] = PKT_SDR_DDC;
    hdr[1] = plen & 0xFF;
    hdr[2] = (plen >> 8) & 0xFF;
    hdr[3] = s_aud_seq++;
    hdr[4] = (uint8_t)(s_parity | (s_cplx ? 0x04 : 0x00) |
                       ((s_adc_bits == 12) ? 0x02 : 0x00) | (s_rcode << 3));
    if (!robust_write(hdr, 5)) return;

    uint32_t bytes = 2048u;                                // fixed snapshot payload
    uint32_t rb = (uint32_t)(s_aud_rd & (s_aud_cap - 1)) * s_aud_bps;
    if (rb + bytes <= SDR_AUD_RING) {
        robust_write(&SDR->aud_ring[rb], (uint16_t)bytes);
    } else {
        uint32_t part = SDR_AUD_RING - rb;
        robust_write(&SDR->aud_ring[rb], (uint16_t)part);
        robust_write(&SDR->aud_ring[0], (uint16_t)(bytes - part));
    }
    s_aud_rd += s_snap_cap;                 // drain: room for the next snapshot
    usb_web.flush();
    sdr_drain_tx();
}

void sdr_rx_snap(void) {
    if (s_running && s_cplx && s_snap_state == 0) s_snap_state = 1;
}

// --------------------------------------------------------------- main loop
void sdr_rx_loop(void) {
    if (!s_running) return;
    if (!usb_web.connected()) return;

    // Snapshot handshake: 1 -> drop stale ring content, then refill with
    // fresh post-tune data and send one PKT_SDR_DDC when full. The DDC keeps
    // being fed below while capturing (the completion check runs at the very
    // end of this function), otherwise the ring would never fill.
    if (s_snap_state == 1) {
        s_aud_rd = s_aud_wr;
        s_snap_state = 2;
    }

    uint32_t pos = sdr_pos();
    uint32_t avail = (pos + s_cap_samp - s_last_pos) % s_cap_samp;

    // Keep up with the ADC rate: process ALL new samples each pass (with a
    // starvation cap), and amortize the blocking USB writes by sending up to
    // three packets per pass. Smaller per-pass chunks made the DDC fall
    // behind at 1 Msps -> the audio rate sagged and the worklet re-buffered.
    if (avail < 1024 && s_snap_state == 0) {
        sdr_send_audio();
        return;
    }
    const uint32_t starve = 16384 >> s_samp_shift;
    if (avail > starve) {
        s_last_pos = (pos + s_cap_samp - starve) % s_cap_samp;
        avail = starve;
    }

    if ((int32_t)(millis() - s_wf_due_ms) >= 0) {
        sdr_send_wf(pos);                      // newest 1024 samples -> 512 bins
        s_wf_due_ms = millis() + (1000UL / s_wf_fps);
    }

    sdr_ddc_range(s_last_pos, avail);          // NCO + CIC -> audio ring
    s_last_pos = pos;
    sdr_send_audio();

    if (s_snap_state == 2 && (uint16_t)(s_aud_wr - s_aud_rd) >= s_snap_cap) {
        s_snap_state = 0;
        sdr_send_ddc_snap();
    }
}

#else // !MT_HAS_SDR (STM32F103 initial port)

#include "sdr_rx.h"
void sdr_rx_start(uint16_t fsKHz, uint8_t wfFps, uint8_t pinIdx, uint8_t adcBits, uint8_t modeBits) {
    (void)fsKHz; (void)wfFps; (void)pinIdx; (void)adcBits; (void)modeBits;
}
void sdr_rx_stop(void) {}
void sdr_rx_tune(uint32_t fListenHz, uint16_t if0Hz) { (void)fListenHz; (void)if0Hz; }
void sdr_rx_loop(void) {}
void sdr_rx_snap(void) {}

#endif // MT_HAS_SDR
