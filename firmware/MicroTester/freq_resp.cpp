#include "board_config.h"
#if MT_HAS_FR
#include "freq_resp.h"
#include "protocol.h"
#include "adc_sampler.h"
#include "oc_clock.h"
#include "pwm_gen.h"
#include "sigma_delta_dac.h"
#include "comp_tester.h"
#include "sine_lut.h"

#include <math.h>

// Frequency-response measurement, unified 12-bit design.
//
//   DC path (diode detector, zero reference): oversampled mean of the
//   sense pin at a fixed 40 kSPS, grid phase spread between bursts.
//
//   AC path (sine / direct): coherent burst capture, always at the
//   maximum 12-bit rate clk/30 SPS (2.8/3.2/4.0 MSPS at 84/96/120 MHz)
//   wherever a whole-period window fits the 1024-sample buffer. Only
//   below clk/(30*168) Hz is the rate scaled down so at least 6 periods
//   plus 2 settle periods fit. Hann-windowed Goertzel at the exact bin,
//   single capture above 1 MHz (browser-configured repeats below).
//   Sweeps are capped at 1.4 MHz on stock, 1.6 MHz at 96 MHz and
//   2.0 MHz at 120 MHz; there is no reduced-resolution or aliased
//   high-range path (the top point itself is measured in the second
//   Nyquist zone, see fr_measure_ac).
//
//   ETS extension (host opt-in, up to 15 MHz requested): Direct modes above
//   the realtime ceiling use equivalent-time sampling -- bursts are
//   phase-binned by SYSCLK tick modulo the drive period (in ticks) and the
//   fundamental is taken by a one-period DFT of the binned waveform (see
//   fr_measure_ets). Phase binning separates the square-wave harmonics
//   orthogonally at any sample rate, unlike a plain aliased Goertzel whose
//   harmonic images can fold onto the fundamental. Sine HS (FR_MODE_SINE_HS)
//   keeps the Sine sigma-delta drive and measures above the realtime ceiling
//   with an undersampled (aliased) Goertzel on a tick-exact sample grid
//   chosen so the DAC image and 3rd harmonic fold clear of the fundamental
//   (see fr_measure_sine_hs); legacy Sine is unchanged.
//
// All captures are 12-bit DMA bursts (adc_sampler_capture_*). A capture
// that does not complete in time is reported as failure and skipped;
// a point with no successful capture fails instead of returning stale
// or fabricated data.

#define FR_BUF_SIZE 1024
#define FR_PI 3.14159265f
#define FR_MAX_REPEATS 32UL
#define FR_CAPTURE_BUDGET_US 120000UL // max total capture time per point
// Fixed ADC pipeline delay from the TIM2 update trigger to the instant the
// sample-and-hold actually captures the input: trigger sync (~2 ADCCLK) plus
// the 3-cycle sampling window, ADCCLK = SYSCLK/2 -> ~5 ADCCLK = 10 SYSCLK
// ticks, plus the TIM2 TRGO -> ADC routing/sync margin. Together with the
// DWT-measured drive-sync -> TIM2-enable interval this lets raw phase be
// referred to drive phase 0, so an uncalibrated direct loopback reads ~0 deg
// instead of a delay line. 13 (not 10): loopback-trimmed -- with 10 the
// uncalibrated loopback rose ~+10 deg/MHz at 84 MHz, and a further
// ~+8 deg/MHz remained at 12.3 on a 120 MHz board (ticks are SYSCLK cycles
// at every clock level, ADCCLK = SYSCLK/2; the DWT stamps sit after their
// register writes on both sides and mostly cancel -- moving them before
// the writes overcorrected by ~20 cycles).
// Re-trimmed to 10.5 from a 120 MHz TP-Direct loopback Bode screenshot:
// phase read -15.0 deg at 1.97 MHz (-7.6 deg/MHz; increasing ticks rotates
// phase further negative, 1 tick = 360/120 = 3 deg/MHz at 120 MHz), so
// 13 - 7.6/3 = 10.5 flattens that top end. The PA8 path (different sync
// stamp) may now slope the other way; host loopback calibration absorbs
// either residual when a real reference is stored.
// Platform constant from board_config.h: F401 = 10.5 SYSCLK ticks
// (ADCCLK = SYSCLK/2), F103 = estimate in its own SYSCLK ticks.
#define FR_ADC_TRIGGER_TICKS MT_FR_ADC_TRIGGER_TICKS

static uint16_t fr_buf[FR_BUF_SIZE];

static bool fr_active = false;
static uint8_t fr_out_pin = 0;
static uint8_t fr_in_pin = 7;
static uint8_t fr_tp_out = 1; // TP-direct drive probe (legacy: TP2)
static uint8_t fr_tp_in = 0;  // TP-direct sense probe (legacy: TP1)
static uint8_t fr_oversampling = FR_OVERSAMPLING;
static uint8_t fr_ets_enabled = 0; // host opt-in: ETS (phase-binned) above the realtime ceiling
// VNA disabled (temporarily commented out): the FR_MODE_VNA case and the
// drive-generator selector below are dormant; fr_start ignores vnaGen.

volatile uint16_t fr_last_n = 0;
volatile uint16_t fr_last_rate_khz = 0;

void fr_init() {
    fr_active = false;
    fr_oversampling = FR_OVERSAMPLING;
    fr_ets_enabled = 0;
    // fr_vna_gen = FR_MODE_SINE; // VNA disabled
}

void fr_start(uint8_t outPinIdx, uint8_t inPinIdx, uint32_t directLimitHz, uint8_t oversampling,
              uint8_t tpOutProbe, uint8_t tpInProbe, uint8_t etsEnabled, uint8_t vnaGen) {
    (void)directLimitHz; // legacy host cap: the firmware ceiling always applies
    fr_out_pin = outPinIdx;
    fr_in_pin = inPinIdx;
    // TP-direct probe pair (Direct/Direct470/LC). Invalid selections fall
    // back to the legacy TP2 -> TP1 pair; TP3 (PA5/TIM2) is sense-only
    // because TIM2 is the ADC sampler trigger (software-PWM drive would
    // cap the sweep at ~500 kHz), so a TP3 drive request swaps roles.
    if (tpOutProbe > 2 || tpInProbe > 2 || tpOutProbe == tpInProbe) {
        tpOutProbe = 1;
        tpInProbe = 0;
    }
    if (tpOutProbe == 2) {
        tpOutProbe = tpInProbe;
        tpInProbe = 2;
    }
    fr_tp_out = tpOutProbe;
    fr_tp_in = tpInProbe;
    fr_oversampling = (oversampling == 0) ? 1 : ((oversampling > 128) ? 128 : oversampling);
    fr_ets_enabled = etsEnabled ? 1 : 0;
    // VNA disabled: drive-generator selector ignored (byte kept in the
    // protocol so re-enabling is a firmware-only uncomment).
    (void)vnaGen;
    // VNA drive selector (dormant): accept only real FR generator modes;
    // unknown values (legacy hosts that omit the byte) fall back to Sine.
    // if (vnaGen != FR_MODE_SINE && vnaGen != FR_MODE_SINE_HS &&
    //     vnaGen != FR_MODE_DIRECT && vnaGen != FR_MODE_DIRECT470 &&
    //     vnaGen != FR_MODE_DIRECT8 && vnaGen != FR_MODE_DIODE) {
    //     vnaGen = FR_MODE_SINE;
    // }
    // fr_vna_gen = vnaGen;
    fr_active = true;
    pwm_gen_stop();
    adc_sampler_stop();
#if defined(ARDUINO_ARCH_STM32)
    // DWT cycle counter timestamps drive sync and TIM2 enable in fr_capture_once.
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
    DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
#endif
}

void fr_stop() {
    pwm_gen_stop();
#if defined(ARDUINO_ARCH_STM32)
    pwm_out_stop(); // TP direct drive (probe ADC pin), if running
    for (uint8_t p = 0; p < 3; p++) {
        pinMode(comp_probe_rl_pin(p), INPUT);
        pinMode(comp_probe_rh_pin(p), INPUT);
    }
#endif
    fr_active = false;
}

uint32_t fr_max_freq_hz(void) {
    // 12-bit only, Fs up to the zero-margin ADCCLK/15 ceiling
    // (ADCCLK = clk/2, 15 conversion cycles -> clk/30 samples/s):
    //   stock 84 MHz: 2.8 MSPS -> 1.4 MHz sweep ceiling (top point measured
    //                 at 7/8 rate in the second Nyquist zone, not at exact Fs/2)
    //   OC   96 MHz: 3.2 MSPS -> 1.6 MHz
    //   OC  120 MHz: 4.0 MSPS -> 2.0 MHz
#if MT_MCU_F103
    // ADCCLK = PCLK2/6 = 12 MHz; 12-bit conversion takes 14 ADCCLK
    // = 84 SYSCLK ticks at 72 MHz.
    return oc_busclk_hz() / (2UL * MT_ADC_FS_DIV);
#else
    const uint32_t clk = oc_busclk_hz();
    if (clk >= 115000000UL) return 2000000UL;
    if (clk >= 90000000UL) return 1600000UL;
    return 1400000UL;
#endif
}

// Per-mode sweep ceiling actually enforced in fr_measure_point: the ETS
// ceiling (FR_ETS_MAX_HZ) applies to the Direct modes only when the host
// opted in; Sine and all non-ETS sweeps keep the realtime ceiling, so the
// component-tester LC paths (fr_start without the ETS byte) never see it.
uint8_t fr_ets_is_enabled(void) {
    return fr_ets_enabled;
}

static uint32_t fr_ceiling_hz(uint8_t mode) {
    if ((mode == FR_MODE_DIRECT || mode == FR_MODE_DIRECT470 || mode == FR_MODE_DIRECT8 ||
         mode == FR_MODE_SINE_HS) &&
        fr_ets_enabled) {
        return FR_ETS_MAX_HZ;
    }
    return fr_max_freq_hz();
}

static uint32_t fr_gcd_u32(uint32_t a, uint32_t b) {
    while (b) {
        const uint32_t t = a % b;
        a = b;
        b = t;
    }
    return a;
}

// ---------------------------------------------------------------------------
// Capture planning
// ---------------------------------------------------------------------------

struct FrPlan {
    uint32_t rateKHz;   // requested TIM2 rate (exactFs derives from ARR)
    uint32_t arr;       // TIM2 ARR-1 for that rate
    float exactFs;      // actual sample rate SYSCLK/(ARR+1)
    uint32_t nTotal;    // samples captured per burst (incl. settle)
    uint32_t settle;    // leading samples skipped before Goertzel
    float omega;        // Goertzel bin, rad/sample
};

static FrPlan fr_plan_window(uint32_t freqHz, uint32_t rateKHz) {
    FrPlan p;
    if (rateKHz < 1) rateKHz = 1;
    p.rateKHz = rateKHz;
    p.arr = (oc_busclk_hz() / (rateKHz * 1000UL)) - 1;
    p.exactFs = (float)oc_busclk_hz() / (float)(p.arr + 1);

    // Coherent window: a whole number of signal periods. ~20 ms budget,
    // at least 6 periods; above 1 MHz use the full buffer instead of
    // the 24-period cap (which would leave only ~48 samples).
    uint32_t perCycle = (uint32_t)((p.exactFs + (float)freqHz * 0.5f) / (float)freqHz);
    if (perCycle < 2) perCycle = 2;
    if (perCycle > FR_BUF_SIZE) perCycle = FR_BUF_SIZE;
    uint32_t cycles = (uint32_t)(p.exactFs / 50.0f) / perCycle;
    if (cycles < 6) cycles = 6;
    if (freqHz > 1000000UL) {
        const uint32_t fullCycles = FR_BUF_SIZE / perCycle;
        cycles = (fullCycles > 6) ? fullCycles : 6;
    } else if (cycles > 24) {
        cycles = 24;
    }
    p.nTotal = perCycle * cycles;
    if (p.nTotal > FR_BUF_SIZE) {
        cycles = FR_BUF_SIZE / perCycle;
        if (cycles < 4) cycles = 4;
        p.nTotal = perCycle * cycles;
        if (p.nTotal > FR_BUF_SIZE) p.nTotal = FR_BUF_SIZE;
    }
    // cycles >= 6 always here, so 2 settle periods always fit.
    p.settle = 2 * perCycle;
    p.omega = 2.0f * FR_PI * (float)freqHz / p.exactFs;
    return p;
}

// Repeat count for oversampling: host setting, hard-capped, and limited
// so the total capture time per point stays within the budget.
static uint32_t fr_repeat_count(uint32_t captureUs) {
    if (captureUs < 1) captureUs = 1;
    uint32_t byTime = FR_CAPTURE_BUDGET_US / captureUs;
    if (byTime < 1) byTime = 1;
    if (byTime > FR_MAX_REPEATS) byTime = FR_MAX_REPEATS;
    uint32_t repeats = fr_oversampling;
    if (repeats > byTime) repeats = byTime;
    if (repeats < 1) repeats = 1;
    return repeats;
}

// ---------------------------------------------------------------------------
// Goertzel (Hann-windowed, DC-removed). Returns sine peak amplitude in
// ADC counts; *out_phase_rad receives the phase at capture sample 0
// (signal modelled as A*sin(omega*t + phi), phi in radians).
// ---------------------------------------------------------------------------

// High-accuracy float sin/cos without libm. The shared Q15 sine_lut is fine
// for waveform generation and phase sums, but its ~1 LSB (3e-5) quantization
// of cos(omega) is a pole-frequency error for the Goertzel recurrence: over
// the 400..1000-sample windows it shows up as ~1 dB ripple below 250 kHz and
// a +0.7 dB step at 1 MHz where the window jumps to the full buffer. A
// range-reduced minimax polynomial keeps ~1e-7 accuracy in a few hundred
// bytes of code, so FR stays free of libm sinf/cosf.
static void fr_sincos_hp(float x, float* sOut, float* cOut) {
    const float INV_HALF_PI = 0.63661977236758134308f;
    // pi/2 split so q * (HI + LO) stays accurate in float for |x| <= 2*pi.
    const float HALF_PI_HI = 1.57079625129699707031f;
    const float HALF_PI_LO = 7.54978941586159635335e-8f;
    const float qf = x * INV_HALF_PI;
    const int32_t q = (int32_t)(qf + ((qf >= 0.0f) ? 0.5f : -0.5f));
    const float r = (x - (float)q * HALF_PI_HI) - (float)q * HALF_PI_LO; // |r| <= pi/4
    const float r2 = r * r;
    const float s = r * (1.0f + r2 * (-1.66666667e-1f + r2 * (8.33333333e-3f +
                    r2 * (-1.98412698e-4f + r2 * 2.75573192e-6f))));
    const float c = 1.0f + r2 * (-0.5f + r2 * (4.16666667e-2f + r2 * (-1.38888889e-3f +
                    r2 * (2.48015873e-5f + r2 * -2.75573192e-7f))));
    switch (q & 3) {
        case 0: *sOut = s;  *cOut = c;  break;
        case 1: *sOut = c;  *cOut = -s; break;
        case 2: *sOut = -s; *cOut = -c; break;
        default: *sOut = -c; *cOut = s; break;
    }
}

static float fr_cos_hp(float x) {
    float s, c;
    fr_sincos_hp(x, &s, &c);
    return c;
}

static uint32_t fr_goertzel_calc(const uint16_t* buf, uint32_t n, float omega,
                                 uint32_t sample_offset, float* out_phase_rad = NULL) {
    float sinW, cosW;
    fr_sincos_hp(omega, &sinW, &cosW);
    float c = 2.0f * cosW;

    float mean = 0.0f;
    for (uint32_t i = 0; i < n; i++) mean += (float)buf[i];
    mean /= (float)n;

    // Hann window via Chebyshev recurrence: one cos for the step,
    // no per-sample cos. a_i = cos(i*step),
    // a_{i+1} = 2*cos(step)*a_i - a_{i-1}; a_{-1} = cos(step) (even).
    const float invN = 1.0f / (float)n;
    const float stepCos = fr_cos_hp(2.0f * FR_PI * invN);
    float cosPrev = stepCos;
    float cosCurr = 1.0f;
    float s1 = 0.0f, s2 = 0.0f, s0 = 0.0f;
    for (uint32_t i = 0; i < n; i++) {
        const float w = 0.5f * (1.0f - cosCurr);
        const float cosNext = 2.0f * stepCos * cosCurr - cosPrev;
        cosPrev = cosCurr;
        cosCurr = cosNext;
        const float xw = ((float)buf[i] - mean) * w;
        s0 = xw + c * s1 - s2;
        s2 = s1;
        s1 = s0;
    }

    float re = -s1 * sinW;
    float im = s1 * cosW - s2;
    float power = s1 * s1 + s2 * s2 - c * s1 * s2;
    if (power < 0.0f) power = 0.0f;

    if (out_phase_rad != NULL) {
        // Undo the settle offset and the in-window rotation so the phase
        // refers to capture sample 0 (perCycle rounding makes the window
        // a fraction of a period off, hence the full rotation term).
        float t0_phase = atan2f(im, re) - ((float)(sample_offset + n) * omega);
        while (t0_phase > FR_PI) t0_phase -= 2.0f * FR_PI;
        while (t0_phase < -FR_PI) t0_phase += 2.0f * FR_PI;
        *out_phase_rad = t0_phase;
    }

    return (uint32_t)(4.0f * sqrtf(power) / (float)n);
}

// ---------------------------------------------------------------------------
// Single captures
// ---------------------------------------------------------------------------

// One AC burst at the planned rate. syncKind: 0 = burst as-is (sine mode
// self-syncs inside capture_go), 1/2 = restart the drive timer at zero
// right before the grid starts (phase-locked). On success returns the
// Goertzel magnitude and the phase referred to drive phase 0 (the timer
// sync / DAC start instant), so a direct loopback reads ~0 deg even
// without a stored reference calibration.
static bool fr_capture_once(const FrPlan& p, uint8_t sensePin, uint8_t syncKind,
                            uint32_t phaseShift, uint32_t* outMag, float* outPhaseRad) {
    bool captured;
    if (syncKind == 0) {
        captured = adc_sampler_capture_burst(sensePin, fr_buf, (uint16_t)p.nTotal, p.rateKHz, phaseShift);
    } else {
        adc_sampler_capture_arm(sensePin, fr_buf, (uint16_t)p.nTotal, p.rateKHz, phaseShift);
        __disable_irq();
        pwm_out_sync_zero(); // drive restarts at phase 0
        adc_sampler_capture_go();
        __enable_irq();
        captured = adc_sampler_capture_wait();
    }
    if (!captured) return false;

    // Ticks from the drive phase-0 event to TIM2 being enabled. The drive
    // event is the sigma-delta start / TIM1 re-sync inside capture_go() for
    // sine and PA8 modes, or pwm_out_sync_zero() (TIM3 on TP direct) before go.
    uint32_t syncTicks = 0;
    {
        const uint32_t goCyc = adc_sampler_go_cycle();
        uint32_t sCyc = adc_sampler_drive_sync_cycle();
        if (syncKind != 0 && (syncKind == 2 || sCyc == 0)) sCyc = pwm_gen_last_sync_cycle();
        if (sCyc != 0) syncTicks = goCyc - sCyc;
    }

    const uint32_t nSteady = p.nTotal - p.settle;
    uint32_t mag = fr_goertzel_calc(&fr_buf[p.settle], nSteady, p.omega, p.settle, outPhaseRad);
    // Goertzel phase is at capture sample 0, which sits syncTicks + one
    // sample grid (arr+1-phaseShift ticks) + ADC pipeline ticks after drive
    // phase 0. Remove that whole rotation and the per-repeat preload offset.
    const float t0Ticks = (float)syncTicks + (float)(p.arr + 1) + FR_ADC_TRIGGER_TICKS;
    *outPhaseRad += p.omega * ((float)phaseShift - t0Ticks) / (float)(p.arr + 1);
    while (*outPhaseRad > FR_PI) *outPhaseRad -= 2.0f * FR_PI;
    while (*outPhaseRad < -FR_PI) *outPhaseRad += 2.0f * FR_PI;
    *outMag = mag;
    return true;
}

// ---------------------------------------------------------------------------
// ETS measurement (Direct modes, above the realtime ceiling, opt-in).
//
// The drive period in SYSCLK ticks is Nd = round(CLK/f) -- exactly the tick
// count pwm_set_overflow_ticks programs, so the actual drive frequency is
// CLK/Nd and every sample lands on an integer tick relative to drive
// phase 0. Bursts at a sample period of Ns ticks (chosen coprime to Nd, so
// one burst visits every phase residue) are accumulated into Nd phase bins;
// a one-period DFT of the binned waveform yields the fundamental peak
// amplitude and its sin-model phase at drive zero, in the same units and
// convention as fr_capture_once/Goertzel. Bins are tick residues, so the
// pipeline/sync tick offset only rotates the bin ring (phase), never the
// magnitude; the residual (<1 tick, FR_ADC_TRIGGER_TICKS trim) is absorbed
// by the host loopback phase calibration like the realtime path.
// Known limits: with very few ticks per period the binned DFT aliases the
// highest square harmonics onto the fundamental (Nd=8: ~4-7% error), and
// the fixed 3-ADCCLK sampling aperture puts a sinc null at CLK/6 Hz
// (14/16/20 MHz) -- near it the fundamental collapses and the point reads
// ~0 counts, which the host calibration cannot rescue. Both are properties
// of the analog front end, not of the sampling scheme.
// ---------------------------------------------------------------------------

#define FR_ETS_MAX_BINS 128
#define FR_ETS_SKIP 8 // leading samples per burst excluded (sync/ADC margin)

static bool fr_measure_ets(uint32_t freqHz, uint8_t sensePin, uint8_t syncKind,
                           uint32_t* outMag, int16_t* outPhaseCdeg) {
    const uint32_t clk = oc_busclk_hz();
    if (freqHz < 1) return false;
    const uint32_t Nd = (clk + freqHz / 2UL) / freqHz; // drive period, SYSCLK ticks
    if (Nd < 4 || Nd > FR_ETS_MAX_BINS) return false;

    // Sample period (ticks) coprime to Nd: consecutive samples then step
    // through every drive-phase residue. >= MT_ADC_FS_DIV ticks keeps one
    // 12-bit conversion inside one sample period (30 on F401, 84 on F103).
    uint32_t Ns = 0;
    for (uint32_t cand = MT_ADC_FS_DIV; cand <= 300UL; cand++) {
        if (fr_gcd_u32(cand, Nd) == 1) { Ns = cand; break; }
    }
    if (Ns == 0) return false;

    const float exactFs = (float)clk / (float)Ns;
    const uint32_t captureUs = (uint32_t)((float)FR_BUF_SIZE * 1000000.0f / exactFs);
    uint32_t repeats = fr_repeat_count(captureUs);
    if (repeats > 16UL) repeats = 16UL;
    if (repeats < 4UL) repeats = 4UL;

    static uint32_t binSum[FR_ETS_MAX_BINS];
    static uint32_t binCount[FR_ETS_MAX_BINS];
    for (uint32_t k = 0; k < Nd; k++) {
        binSum[k] = 0;
        binCount[k] = 0;
    }

    const uint32_t stepMod = Ns % Nd;
    uint32_t done = 0;
    for (uint32_t r = 0; r < repeats; r++) {
        const uint32_t phaseShift = (Ns > 0) ? (r * Ns) / repeats : 0;
        adc_sampler_capture_arm_ticks(sensePin, fr_buf, FR_BUF_SIZE, Ns, phaseShift);
        __disable_irq();
        pwm_out_sync_zero(); // drive restarts at phase 0 (same as fr_capture_once syncKind!=0)
        adc_sampler_capture_go();
        __enable_irq();
        if (!adc_sampler_capture_wait()) continue;

        uint32_t syncTicks = 0;
        {
            const uint32_t goCyc = adc_sampler_go_cycle();
            uint32_t sCyc = adc_sampler_drive_sync_cycle();
            if (syncKind != 0 && (syncKind == 2 || sCyc == 0)) sCyc = pwm_gen_last_sync_cycle();
            if (sCyc != 0) syncTicks = goCyc - sCyc;
        }
        // Effective tick of capture sample 0 relative to drive phase 0:
        // syncTicks + one sample grid (Ns - phaseShift) + ADC pipeline,
        // mirroring fr_capture_once's t0Ticks.
        const int64_t offset =
            (int64_t)syncTicks + (int64_t)Ns - (int64_t)phaseShift +
            (int64_t)(FR_ADC_TRIGGER_TICKS + 0.5f);
        uint32_t bin = (uint32_t)(((offset % (int64_t)Nd) + (int64_t)Nd) % (int64_t)Nd);
        for (uint32_t i = 0; i < FR_BUF_SIZE; i++) {
            if (i >= FR_ETS_SKIP) {
                binSum[bin] += fr_buf[i];
                binCount[bin]++;
            }
            bin += stepMod;
            if (bin >= Nd) bin -= Nd;
        }
        done++;
    }
    if (done == 0) return false;
    for (uint32_t k = 0; k < Nd; k++) {
        if (binCount[k] == 0) return false; // phase hole: no honest DFT
    }

    float mean = 0.0f;
    for (uint32_t k = 0; k < Nd; k++) mean += (float)binSum[k] / (float)binCount[k];
    mean /= (float)Nd;

    // One-period DFT at bin 1: y[k] ~= mean + alpha*cos(th) + beta*sin(th),
    // th = 2*pi*k/Nd. Peak amplitude A = hypot(alpha,beta); in the sin model
    // A*sin(th+phi) has beta = A*cos(phi), alpha = A*sin(phi).
    float sre = 0.0f, sim = 0.0f;
    for (uint32_t k = 0; k < Nd; k++) {
        const float d = (float)binSum[k] / (float)binCount[k] - mean;
        const float th = 2.0f * FR_PI * (float)k / (float)Nd;
        sre += d * sine_lut_cos(th);
        sim += d * sine_lut_sin(th);
    }
    const float alpha = 2.0f * sre / (float)Nd;
    const float beta = 2.0f * sim / (float)Nd;
    const float magF = sqrtf(alpha * alpha + beta * beta);

    if (outMag) *outMag = (uint32_t)(magF + 0.5f);
    if (outPhaseCdeg) {
        if (magF <= 3.0f) {
            *outPhaseCdeg = 0;
        } else {
            const float deg = atan2f(alpha, beta) * (180.0f / FR_PI);
            int32_t cdeg = (int32_t)roundf(deg * 100.0f);
            if (cdeg > 18000) cdeg = 18000;
            if (cdeg < -18000) cdeg = -18000;
            *outPhaseCdeg = (int16_t)cdeg;
        }
    }
    fr_last_n = (uint16_t)(FR_BUF_SIZE - FR_ETS_SKIP);
    fr_last_rate_khz = (uint16_t)(exactFs / 1000.0f);
    return true;
}

// ---------------------------------------------------------------------------
// Hi-Speed Sine measurement (FR_MODE_SINE_HS, ETS opt-in, above the
// realtime ceiling only; at/below it the caller uses the untouched
// realtime fr_measure_ac path, exactly like FR_MODE_SINE).
//
// Drive is the same sigma-delta sine as Sine mode (prepare_sine_sync,
// 2nd-order modulator, PB5), whose frequency is exact at any value up to
// the bitstream Nyquist (bitrate/2 = clk/4: 21/24/30 MHz) -- no timer
// staircase. The response cannot be sampled in realtime above clk/60, so
// bursts are undersampled: the sample period Ns (ticks) is searched so
// the fundamental folds to a comfortable alias band (0.15-0.42 Fs) with
// the DAC image (bitrate-f) and the 3rd harmonic folded clear of it.
// Goertzel runs at the unnormalised omega = 2*pi*f/Fs (equivalent to the
// signed alias frequency modulo 2*pi); the existing phase-rotation
// correction (syncTicks + Ns + pipeline, per-repeat phaseShift) then
// refers the phase to DAC start exactly as in fr_capture_once. Verified
// by simulation against image+harmonic interference tones.
// ---------------------------------------------------------------------------

// Folded alias frequency of x at sample rate clk/cand, in units of
// 1/cand Hz (i.e. the returned value divided by cand is the alias in Hz,
// and clk itself is Fs in the same units). Exact integer arithmetic:
// fold = min(x mod Fs, Fs - x mod Fs).
static uint32_t fr_fold_num(uint64_t x, uint32_t cand, uint32_t clk) {
    const uint32_t r = (uint32_t)((x * (uint64_t)cand) % (uint64_t)clk);
    const uint32_t alt = clk - r; // r in [0,clk) -> alt in (0,clk]
    return (r < alt) ? r : alt;
}

static bool fr_measure_sine_hs(uint32_t freqHz, uint8_t sensePin,
                               uint32_t* outMag, int16_t* outPhaseCdeg) {
    const uint32_t clk = oc_busclk_hz();
    const uint32_t bitrate = clk / 2UL; // sigma-delta bitrate at exp=0 (f >= 1 MHz here)
    if (freqHz < 1 || freqHz >= bitrate / 2UL) return false;

    uint32_t Ns = 0;
    float exactFs = 0.0f;
    for (uint32_t cand = MT_ADC_FS_DIV; cand <= 300UL; cand++) {
        // Band tests in fold_num units (Fs == clk in these units):
        // keep the fundamental alias within [0.15, 0.42] Fs and the DAC
        // image / 3rd harmonic at least 0.06 Fs away from it.
        const uint32_t al = fr_fold_num(freqHz, cand, clk);
        if ((uint64_t)al * 100ULL < 15ULL * (uint64_t)clk ||
            (uint64_t)al * 100ULL > 42ULL * (uint64_t)clk) continue;
        const uint32_t ali = fr_fold_num(bitrate - freqHz, cand, clk);
        if ((uint64_t)((al > ali) ? (al - ali) : (ali - al)) * 100ULL < 6ULL * (uint64_t)clk) continue;
        const uint32_t al3 = fr_fold_num(3ULL * (uint64_t)freqHz, cand, clk);
        if ((uint64_t)((al > al3) ? (al - al3) : (al3 - al)) * 100ULL < 6ULL * (uint64_t)clk) continue;
        Ns = cand;
        exactFs = (float)clk / (float)cand;
        break;
    }
    if (Ns == 0) return false;

    const float omega = 2.0f * FR_PI * (float)freqHz / exactFs; // unnormalised (alias-equivalent)
    uint32_t skip = (uint32_t)(2.0 * exactFs / (float)freqHz) + 1UL;
    if (skip < 8UL) skip = 8UL;
    if (skip > 256UL) skip = 256UL;
    const uint32_t nSteady = FR_BUF_SIZE - skip;

    const uint32_t captureUs = (uint32_t)((float)FR_BUF_SIZE * 1000000.0f / exactFs);
    uint32_t repeats = fr_repeat_count(captureUs);
    if (repeats > 16UL) repeats = 16UL;

    float sumRe = 0.0f, sumIm = 0.0f;
    uint32_t done = 0;
    for (uint32_t r = 0; r < repeats; r++) {
        const uint32_t phaseShift = (r * Ns) / repeats;
        adc_sampler_capture_arm_ticks(sensePin, fr_buf, FR_BUF_SIZE, Ns, phaseShift);
        adc_sampler_capture_go(); // re-syncs the sigma-delta DAC (syncKind 0 path)
        if (!adc_sampler_capture_wait()) continue;

        uint32_t syncTicks = 0;
        {
            const uint32_t goCyc = adc_sampler_go_cycle();
            const uint32_t sCyc = adc_sampler_drive_sync_cycle();
            if (sCyc != 0) syncTicks = goCyc - sCyc;
        }
        uint32_t mag = 0;
        float phi = 0.0f;
        mag = fr_goertzel_calc(&fr_buf[skip], nSteady, omega, skip, &phi);
        const float t0Ticks = (float)syncTicks + (float)Ns + FR_ADC_TRIGGER_TICKS;
        phi += omega * ((float)phaseShift - t0Ticks) / (float)Ns;
        while (phi > FR_PI) phi -= 2.0f * FR_PI;
        while (phi < -FR_PI) phi += 2.0f * FR_PI;
        sumRe += (float)mag * sine_lut_cos(phi);
        sumIm += (float)mag * sine_lut_sin(phi);
        done++;
    }
    if (done == 0) return false;

    const uint32_t mag = (uint32_t)(sqrtf(sumRe * sumRe + sumIm * sumIm) / (float)done);
    if (outMag) *outMag = mag;
    if (outPhaseCdeg) {
        if (mag <= 3) {
            *outPhaseCdeg = 0;
        } else {
            float deg = atan2f(sumIm, sumRe) * (180.0f / FR_PI);
            int32_t cdeg = (int32_t)roundf(deg * 100.0f);
            if (cdeg > 18000) cdeg = 18000;
            if (cdeg < -18000) cdeg = -18000;
            *outPhaseCdeg = (int16_t)cdeg;
        }
    }
    fr_last_n = (uint16_t)nSteady;
    fr_last_rate_khz = (uint16_t)(exactFs / 1000.0f);
    return true;
}

// AC measurement: phasor-averaged repeats (browser-configured, capped by
// the capture-time budget; above 1 MHz the full-buffer window is short, so
// repeats are capped at 8 there instead of the former single shot).
static bool fr_measure_ac(uint32_t freqHz, uint8_t sensePin, uint8_t syncKind,
                          uint32_t* outMag, int16_t* outPhaseCdeg) {
    // ETS path (Direct modes only reach here with syncKind 1/2; Sine uses
    // syncKind 0 and is clamped to the realtime ceiling by the caller).
    if (fr_ets_enabled && syncKind != 0 && freqHz > fr_max_freq_hz()) {
        return fr_measure_ets(freqHz, sensePin, syncKind, outMag, outPhaseCdeg);
    }
    const uint32_t fsMaxKHz = oc_busclk_hz() / (MT_ADC_FS_DIV * 1000UL); // zero-margin 12-bit: clk/MT_ADC_FS_DIV SPS
    // Same sample rate for every point the 1024-sample buffer can hold:
    // need perCycle*cycles <= 1024 with cycles >= 6; 168 leaves room for
    // the integer ARR rounding raising the actual rate by a tick.
    // Below that only (very low frequencies) scale the rate with f.
    uint32_t baseRateKHz = fsMaxKHz;
    const uint32_t perCycleBudget = (FR_BUF_SIZE / 6) - 2; // 168
    if (freqHz < 1000UL || (freqHz / 1000UL) * perCycleBudget < fsMaxKHz) {
        baseRateKHz = (uint32_t)(((uint64_t)freqHz * perCycleBudget) / 1000ULL);
        if (baseRateKHz < 1) baseRateKHz = 1;
        if (baseRateKHz > fsMaxKHz) baseRateKHz = fsMaxKHz;
    }
    // Top of the sweep sits right on Fs/2 (1.6 MHz @96, 2.0 MHz @120).
    // At exact Nyquist a real sampler has only one quadrature component:
    // the last point's phase collapses to +/-90 deg, the Goertzel 4/n
    // normalization double-counts it and every odd drive harmonic folds
    // onto Fs/2. Just below Nyquist the image is still within a few bins.
    // For that thin top band use 7/8 of the max rate, putting the point in
    // the second Nyquist zone (alias well inside the band), where both
    // amplitude and phase are recovered normally.
    const uint32_t nyquistHz = (fsMaxKHz * 1000UL) / 2UL;
    if (freqHz >= (nyquistHz / 200UL) * 199UL) {
        baseRateKHz = (fsMaxKHz * 7UL) / 8UL;
        if (baseRateKHz < 1) baseRateKHz = 1;
    }

    const FrPlan p = fr_plan_window(freqHz, baseRateKHz);
    const uint32_t captureUs = (uint32_t)((float)p.nTotal * 1000000.0f / p.exactFs);
    // Above 1 MHz the window is the full buffer (short capture), so a few
    // phasor-averaged repeats fit the time budget easily and kill the
    // single-shot phase noise seen there; cap them at 8 to bound point time.
    uint32_t repeats = fr_repeat_count(captureUs);
    if (freqHz > 1000000UL && repeats > 8UL) repeats = 8UL;

    float sumRe = 0.0f, sumIm = 0.0f;
    uint32_t done = 0;
    for (uint32_t r = 0; r < repeats; r++) {
        const uint32_t phaseShift = (r * (p.arr + 1)) / repeats;
        uint32_t mag = 0;
        float phi = 0.0f;
        if (!fr_capture_once(p, sensePin, syncKind, phaseShift, &mag, &phi)) continue;
        sumRe += (float)mag * sine_lut_cos(phi);
        sumIm += (float)mag * sine_lut_sin(phi);
        done++;
    }
    if (done == 0) return false;

    const uint32_t mag = (uint32_t)(sqrtf(sumRe * sumRe + sumIm * sumIm) / (float)done);
    if (outMag) *outMag = mag;
    if (outPhaseCdeg) {
        if (mag <= 3) {
            *outPhaseCdeg = 0; // below noise floor: no meaningful phase
        } else {
            float deg = atan2f(sumIm, sumRe) * (180.0f / FR_PI);
            int32_t cdeg = (int32_t)roundf(deg * 100.0f);
            if (cdeg > 18000) cdeg = 18000;
            if (cdeg < -18000) cdeg = -18000;
            *outPhaseCdeg = (int16_t)cdeg;
        }
    }
    fr_last_n = (uint16_t)(p.nTotal - p.settle);
    fr_last_rate_khz = (uint16_t)baseRateKHz;
    return true;
}
// DC measurement (diode detector / zero reference): oversampled mean at
// a fixed 40 kSPS, grid phase spread between bursts, raw sums divided
// once at the end (per-burst division would truncate and bias).
static bool fr_measure_dc(uint32_t* out) {
    const uint32_t rateKHz = 40;
    const uint32_t gridTicks = oc_busclk_hz() / (rateKHz * 1000UL);
    const uint32_t captureUs = (FR_BUF_SIZE * 1000000UL) / (rateKHz * 1000UL);
    const uint32_t repeats = fr_repeat_count(captureUs);
    const uint32_t stepTicks = gridTicks / repeats;

    uint64_t totalSum = 0;
    uint32_t done = 0;
    for (uint32_t r = 0; r < repeats; r++) {
        const uint32_t phase = (uint32_t)(((uint64_t)r * stepTicks) % gridTicks);
        if (!adc_sampler_capture_burst(fr_in_pin, fr_buf, FR_BUF_SIZE, rateKHz, phase)) continue;
        uint64_t sum = 0;
        for (uint32_t i = 0; i < FR_BUF_SIZE; i++) sum += fr_buf[i];
        totalSum += sum;
        done++;
    }
    if (done == 0) return false;
    *out = (uint32_t)(totalSum / ((uint64_t)done * FR_BUF_SIZE));
    fr_last_n = FR_BUF_SIZE;
    fr_last_rate_khz = (uint16_t)rateKHz;
    return true;
}

// ---------------------------------------------------------------------------
// Drive helpers
// ---------------------------------------------------------------------------

#if defined(ARDUINO_ARCH_STM32)
// Direct modes drive through the component-tester probes: the drive
// probe's ADC pin puts out the meander, the sense probe is sensed across
// its RL 680 to GND, or RH 470k to GND for Direct470. Any probe pair works
// (fr_tp_out/fr_tp_in, TP3 normalised to sense in fr_start); every other
// probe leg is Hi-Z so bridges through probe resistors cannot form.
// vnaNoReturn: PA7/TP1 is the Vref node in VNA wiring, so its RL/RH
// return leg must stay Hi-Z instead of being tied to GND.
static bool fr_tp_start(uint32_t freqHz, bool rhReturn, bool vnaNoReturn = false) {
    for (uint8_t p = 0; p < 3; p++) {
        pinMode(comp_probe_rl_pin(p), INPUT);
        pinMode(comp_probe_rh_pin(p), INPUT);
        // Never pinMode the drive probe's ADC pin here: pwm_out_start()
        // reuses the running HW timer on repeat points without re-running
        // setMode(), so forcing INPUT would silently disconnect the timer
        // output from the pin and every point after the first reads 0.
        if (p != fr_tp_out) pinMode(comp_probe_adc_pin(p), INPUT);
    }
    if (!vnaNoReturn) {
        if (rhReturn) {
            pinMode(comp_probe_rh_pin(fr_tp_in), OUTPUT);
            digitalWrite(comp_probe_rh_pin(fr_tp_in), LOW);
        } else {
            pinMode(comp_probe_rl_pin(fr_tp_in), OUTPUT);
            digitalWrite(comp_probe_rl_pin(fr_tp_in), LOW);
        }
    }
    return pwm_out_start(comp_probe_adc_pin(fr_tp_out), freqHz, 50);
}

#endif

static void fr_pa8_start(uint32_t freqHz) {
    PwmConfig cfg;
    cfg.pinIndex = fr_out_pin;
    cfg.waveform = 0; // square
    cfg.frequency = freqHz;
    cfg.dutyCycle = 50;
    pwm_gen_start(cfg);
    delay(2);
}

static bool fr_measure_pa8(uint32_t freqHz, uint8_t syncKind, uint32_t* outMag, int16_t* outPhaseCdeg) {
    fr_pa8_start(freqHz);
    return fr_measure_ac(freqHz, fr_in_pin, syncKind, outMag, outPhaseCdeg);
}

// PA8 square drive + diode-detector DC measurement (FR Diode and the
// scalar Diode-generator VNA path share this).
static bool fr_measure_diode_dc(uint32_t freqHz, uint32_t* outDc) {
    PwmConfig cfg;
    cfg.pinIndex = fr_out_pin;
    cfg.waveform = 0; // square drive for the detector
    cfg.frequency = freqHz;
    cfg.dutyCycle = 50;
    pwm_gen_start(cfg);
    delay(3);
    return fr_measure_dc(outDc);
}

// Sigma-delta sine prepare + actual-frequency clamp (Sine/Sine HS/VNA).
static uint32_t fr_sine_prepare(uint32_t freqHz, uint32_t ceilHz) {
    sigma_delta_dac_prepare_sine_sync(fr_out_pin, freqHz);
    uint32_t actualFreq = sigma_delta_dac_get_actual_freq();
    if (actualFreq < 1) actualFreq = freqHz;
    if (actualFreq > ceilHz) actualFreq = ceilHz;
    return actualFreq;
}

// ---------------------------------------------------------------------------
// Point dispatch
// ---------------------------------------------------------------------------

bool fr_measure_point(uint32_t freqHz, uint8_t mode, uint32_t* outMag, int16_t* outPhaseCdeg) {
    if (!fr_active) return false;
    if (outPhaseCdeg) *outPhaseCdeg = 0;

    if (freqHz == 0) {
        pwm_gen_stop();
        delay(2);
        return fr_measure_dc(outMag);
    }
    // Sense index for header-pin modes (TP modes override below).
    // Non-diode modes are clamped to their FR ceiling (ETS ceiling for
    // Direct modes and Sine HS when opted in, realtime ceiling otherwise);
    // the diode channel measures the detector DC level and is not
    // ceiling-limited. In VNA mode the ceiling follows the FR generator
    // selected for the VNA drive (fr_vna_gen).
    uint8_t ceilMode = mode; // VNA disabled: (mode == FR_MODE_VNA) ? fr_vna_gen : mode
    if (ceilMode != FR_MODE_DIODE && freqHz > fr_ceiling_hz(ceilMode)) freqHz = fr_ceiling_hz(ceilMode);

    switch (mode) {
        case FR_MODE_SINE:
        case FR_MODE_SINE_HS: {
            // Hi-Speed Sine: identical drive/sync to FR_MODE_SINE; only the
            // measurement above the realtime ceiling differs (undersampled
            // Goertzel in fr_measure_sine_hs). At/below the ceiling (and
            // whenever ETS is off) this is exactly the Sine path.
            const uint32_t ceilHz = (mode == FR_MODE_SINE_HS) ? fr_ceiling_hz(FR_MODE_SINE_HS) : fr_max_freq_hz();
            uint32_t actualFreq = fr_sine_prepare(freqHz, ceilHz);
            bool ok;
            if (mode == FR_MODE_SINE_HS && fr_ets_enabled && actualFreq > fr_max_freq_hz()) {
                ok = fr_measure_sine_hs(actualFreq, fr_in_pin, outMag, outPhaseCdeg);
            } else {
                ok = fr_measure_ac(actualFreq, fr_in_pin, 0, outMag, outPhaseCdeg);
            }
            sigma_delta_dac_stop();
            return ok;
        }
        /* VNA DISABLED (temporarily commented out): mode 6 now falls
           through to default:false. Uncomment to re-enable.
        case FR_MODE_VNA: {
            // Two-channel VNA point. The drive generator follows the FR
            // mode selected on the host (fr_vna_gen): Sine / Sine HS use
            // the PB5 sigma-delta DAC, Direct / Direct470 drive TP2 (PA6)
            // through the probes (no RL/RH return on the Vref node),
            // Direct8 drives PA8 meander, and Diode is a scalar-envelope
            // fallback (DC at PB0, phase 0, no reference channel).
            // Vector generators measure Vref at PA7 (sampler index 6) and
            // Vdut at fr_in_pin (PB0 by default) and return their complex
            // ratio: value = |Vdut/Vref| * 1e6, phase = arg(Vdut/Vref) in
            // centi-degrees.
            const uint8_t refPin = 6;         // PA7 / TP1
            const uint8_t dutPin = fr_in_pin; // PB0 by default
            const uint8_t gen = fr_vna_gen;

            uint32_t magRef = 0, magDut = 0;
            int16_t phRef = 0, phDut = 0;
            bool ok = false;

            if (gen == FR_MODE_DIODE) {
                // No reference channel in the scalar diode path: use full
                // scale as the fixed denominator (magRef = 4095 below) so
                // the common scaling yields Vdut_dc/4095 * 1e6 and the host
                // THRU calibration can normalize magnitudes. Phase stays 0.
                ok = fr_measure_diode_dc(freqHz, &magDut);
                if (!ok) return false;
                magRef = 4095;
            } else if (gen == FR_MODE_SINE || gen == FR_MODE_SINE_HS) {
                uint32_t actualFreq = fr_sine_prepare(freqHz, fr_ceiling_hz(gen));
                if (gen == FR_MODE_SINE_HS && fr_ets_enabled && actualFreq > fr_max_freq_hz()) {
                    ok = fr_measure_sine_hs(actualFreq, refPin, &magRef, &phRef);
                    if (ok) ok = fr_measure_sine_hs(actualFreq, dutPin, &magDut, &phDut);
                } else {
                    ok = fr_measure_ac(actualFreq, refPin, 0, &magRef, &phRef);
                    if (ok) ok = fr_measure_ac(actualFreq, dutPin, 0, &magDut, &phDut);
                }
                sigma_delta_dac_stop();
            } else if (gen == FR_MODE_DIRECT || gen == FR_MODE_DIRECT470) {
                bool drove = false;
#if defined(ARDUINO_ARCH_STM32)
                if (fr_tp_start(freqHz, false, true)) {
                    delay(2);
                    ok = fr_measure_ac(freqHz, refPin, 2, &magRef, &phRef);
                    if (ok) ok = fr_measure_ac(freqHz, dutPin, 2, &magDut, &phDut);
                    drove = true;
                }
#endif
                if (!drove) {
                    // TP drive timer unavailable: fall back to PA8 meander.
                    fr_pa8_start(freqHz);
                    ok = fr_measure_ac(freqHz, refPin, 1, &magRef, &phRef);
                    if (ok) ok = fr_measure_ac(freqHz, dutPin, 1, &magDut, &phDut);
                }
            } else { // FR_MODE_DIRECT8
                fr_pa8_start(freqHz);
                ok = fr_measure_ac(freqHz, refPin, 1, &magRef, &phRef);
                if (ok) ok = fr_measure_ac(freqHz, dutPin, 1, &magDut, &phDut);
            }
            if (!ok || magRef <= 3) return false;

            // Integer ratio: value = |Vdut/Vref| * 1e6, rounded, saturated.
            uint64_t scaled = ((uint64_t)magDut * 1000000ULL + (uint64_t)(magRef / 2)) / (uint64_t)magRef;
            if (scaled > 4294967295ULL) scaled = 4294967295ULL;
            if (outMag) *outMag = (uint32_t)scaled;

            int32_t dp = (int32_t)phDut - (int32_t)phRef;
            while (dp > 18000) dp -= 36000;
            while (dp < -18000) dp += 36000;
            if (outPhaseCdeg) *outPhaseCdeg = (int16_t)dp;
            return true;
        }
        */
        case FR_MODE_DIRECT:
        case FR_MODE_DIRECT470: {
#if defined(ARDUINO_ARCH_STM32)
            if (fr_tp_start(freqHz, mode == FR_MODE_DIRECT470)) {
                delay(2);
                return fr_measure_ac(freqHz, comp_probe_sampler_idx(fr_tp_in), 2, outMag, outPhaseCdeg);
            }
            // TP drive timer unavailable: fall through to the PA8 path.
#endif
            return fr_measure_pa8(freqHz, 1, outMag, outPhaseCdeg);
        }
        case FR_MODE_DIRECT8:
            return fr_measure_pa8(freqHz, 1, outMag, outPhaseCdeg);
        case FR_MODE_DIODE:
            return fr_measure_diode_dc(freqHz, outMag);
        default:
            return false;
    }
}

#else // !MT_HAS_FR (STM32F103 initial port: FR timing not calibrated yet)

#include "freq_resp.h"
volatile uint16_t fr_last_n = 0;
volatile uint16_t fr_last_rate_khz = 0;
uint32_t fr_max_freq_hz(void) { return 0; }
void fr_init() {}
void fr_start(uint8_t outPinIdx, uint8_t inPinIdx, uint32_t directLimitHz, uint8_t oversampling,
              uint8_t tpOutProbe, uint8_t tpInProbe, uint8_t etsEnabled, uint8_t vnaGen) {
    (void)outPinIdx; (void)inPinIdx; (void)directLimitHz; (void)oversampling;
    (void)tpOutProbe; (void)tpInProbe; (void)etsEnabled; (void)vnaGen;
}
void fr_stop() {}
uint8_t fr_ets_is_enabled(void) { return 0; }
bool fr_measure_point(uint32_t freqHz, uint8_t mode, uint32_t* out_mag, int16_t* out_phase_cdeg) {
    (void)freqHz; (void)mode;
    if (out_mag) *out_mag = 0;
    if (out_phase_cdeg) *out_phase_cdeg = 0;
    return false;
}

#endif // MT_HAS_FR
