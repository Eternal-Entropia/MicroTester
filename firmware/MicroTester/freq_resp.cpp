#include "freq_resp.h"
#include "protocol.h"
#include "adc_sampler.h"
#include "pwm_gen.h"
#include "sigma_delta_dac.h"
#if defined(ARDUINO_ARCH_STM32)
#include "HardwareTimer.h"
#endif

#include <math.h>

#define FR_BUF_SIZE 1024
static uint16_t fr_buf[FR_BUF_SIZE];

#define FR_PI 3.14159265f

static bool fr_active = false;
static uint8_t fr_out_pin = 0;
static uint8_t fr_in_pin  = 7;
static uint32_t fr_direct_limit = FR_DIRECT_LIMIT_HZ;
static uint8_t fr_oversampling = FR_OVERSAMPLING;

volatile uint16_t fr_last_n = 0;
volatile uint16_t fr_last_rate_khz = 0;

void fr_init() {
    fr_active = false;
    fr_oversampling = FR_OVERSAMPLING;
}

void fr_start(uint8_t outPinIdx, uint8_t inPinIdx, uint32_t directLimitHz, uint8_t oversampling) {
    fr_out_pin = outPinIdx;
    fr_in_pin  = inPinIdx;
    fr_direct_limit = (directLimitHz > 0) ? directLimitHz : FR_DIRECT_LIMIT_HZ;
    fr_oversampling = (oversampling == 0) ? 1 : ((oversampling > 128) ? 128 : oversampling);
    fr_active  = true;
    pwm_gen_stop();
    adc_sampler_stop();
}

#if defined(ARDUINO_ARCH_STM32)
// Direct-mode drives through the probes, all via the unified pwm_out
// driver (pwm_gen.cpp): TP2 direct (PA6), TP1 via RH 470k (PB1) or
// RL 680 (PB10 SW). Return resistors are set up here; the PWM itself
// (HW timer or TIM4 software toggle) lives in pwm_out_*.
static bool fr_direct_tp_start(uint32_t freqHz, bool rhReturn = false) {
    // TP1 grounded end: return via RL 680 ohm (PB10 LOW) for Direct, or via
    // RH 470k (PB1 LOW) for Direct470. TP2 switches hi-Z (PA6 = PWM out).
    if (rhReturn) {
        pinMode(PB10, INPUT);
        pinMode(PB1, OUTPUT);
        digitalWrite(PB1, LOW);
    } else {
        pinMode(PB1, INPUT);
        pinMode(PB10, OUTPUT);
        digitalWrite(PB10, LOW);
    }
    pinMode(PB12, INPUT);
    pinMode(PB13, INPUT);
    return pwm_out_start(PA6, freqHz, 50);
}

static void fr_direct_tp_stop() {
    pwm_out_stop();
    pinMode(PB10, INPUT);
    pinMode(PB1, INPUT);
}
#endif

void fr_stop() {
    pwm_gen_stop();
#if defined(ARDUINO_ARCH_STM32)
    fr_direct_tp_stop();
#endif
    fr_active = false;
}

static bool fr_measure_dc(uint32_t* out) {
    const uint32_t rateKHz = 40;
    uint8_t overCount = (fr_oversampling == 0) ? 1 : fr_oversampling;
    uint64_t totalSum = 0;
    // Sampling-grid phase per burst. capture_burst() starts TIM2 with a
    // preloaded CNT, so the ADC grid can be shifted by a fraction of one
    // sample period. With every burst at CNT=0 the grid always lands at the
    // same offset from the drive edges, so the residual fractional-period
    // error repeats identically and averaging cannot cancel it. Spreading
    // the bursts over one grid period decorrelates that error.
    const uint32_t gridTicks = MT_TIM2CLK_HZ / (rateKHz * 1000UL); // one sample period
    const uint32_t stepTicks = gridTicks / overCount;
    for (uint32_t k = 0; k < overCount; k++) {
        const uint32_t phase = (uint32_t)(((uint64_t)k * stepTicks) % gridTicks);
        adc_sampler_capture_burst(fr_in_pin, fr_buf, FR_BUF_SIZE, rateKHz, phase);
        uint64_t sum = 0;
        for (uint32_t i = 0; i < FR_BUF_SIZE; i++) sum += fr_buf[i];
        // Accumulate the RAW sums and divide once at the end: dividing per
        // burst truncated every mean to an integer and biased the average.
        totalSum += sum;
    }
    *out = (uint32_t)(totalSum / ((uint64_t)overCount * FR_BUF_SIZE));
    fr_last_n = FR_BUF_SIZE;
    fr_last_rate_khz = rateKHz;
    return true;
}

static uint32_t fr_goertzel_calc(const uint16_t* buf, uint32_t n, float omega, uint32_t sample_offset, float* out_phase_rad = NULL) {
    float c = 2.0f * cosf(omega);

    // Remove DC: the Σ-Δ bias sits at ~1.65 V (ADC ~2048). If left in, it leaks into
    // the bin at low frequencies and corrupts the ratio (ref vs DUT have different DC).
    float mean = 0.0f;
    for (uint32_t i = 0; i < n; i++) mean += (float)buf[i];
    mean /= (float)n;

    // Hann window: immune to fractional-period boundary error.
    const float invN = 1.0f / (float)n;
    float s1 = 0.0f, s2 = 0.0f, s0 = 0.0f;
    for (uint32_t i = 0; i < n; i++) {
        const float w = 0.5f * (1.0f - cosf(2.0f * FR_PI * (float)i * invN));
        const float xw = ((float)buf[i] - mean) * w;
        s0 = xw + c * s1 - s2;
        s2 = s1;
        s1 = s0;
    }

    // Complex DFT component for sine wave: x(t) = A * sin(omega*t + phi)
    // At phi = 0: Re > 0, Im = 0. At phi = +90 deg: Re = 0, Im > 0.
    float re = -s1 * sinf(omega);
    float im = s1 * cosf(omega) - s2;
    float power = s1 * s1 + s2 * s2 - c * s1 * s2;
    if (power < 0.0f) power = 0.0f;

    if (out_phase_rad != NULL) {
        // Window-relative phase angle. For x(t) = A*sin(omega*t + phi) the
        // Goertzel pair evaluates to: win_phase = phi(win_start) + omega*N_window,
        // i.e. the vector carries one extra rotation for the WHOLE window length.
        float win_phase = atan2f(im, re);
        // Rotate back to t=0 of the capture: undo the settle offset AND the
        // in-window rotation. For exactly whole-period windows omega*N_window
        // vanishes mod 2*pi, but perCycle is the ROUNDED Fs/f (timer ARR
        // quantization), so windows are usually a fraction of a period off and
        // the missing term used to leave a systematic phase bias of up to
        // tens of degrees at the high end of the sweep.
        float t0_phase = win_phase - ((float)(sample_offset + n) * omega);
        while (t0_phase > FR_PI) t0_phase -= 2.0f * FR_PI;
        while (t0_phase < -FR_PI) t0_phase += 2.0f * FR_PI;
        *out_phase_rad = t0_phase;
    }

    // Return the sine peak amplitude in ADC counts: A = 4*sqrt(power)/N (Hann).
    return (uint32_t)(4.0f * sqrtf(power) / (float)n);
}

// syncKind: 0 = no phase lock (sine mode locks via the sigma-delta sync
// inside capture_go), 1 = pwm_gen timer (PA8), 2 = TP direct timer.
// Without the sync the drive-vs-capture phase is random per point and
// the reported phase is garbage (visible on a shorted-probe cal sweep).
static bool fr_measure_direct(uint32_t freqHz, uint32_t* out_mag, int16_t* out_phase_cdeg, uint8_t syncKind = 0) {
    uint32_t rateKHz = (freqHz * 16UL) / 1000UL;
    if (rateKHz < 1) rateKHz = 1;
    if (rateKHz > 2400) rateKHz = 2400;   // 2800k: conversion time == trigger period -> dropped samples

    // Exact TIM2 sampling rate Fs = 84 MHz / (ARR + 1)
    uint32_t arr = (MT_TIM2CLK_HZ / (rateKHz * 1000UL)) - 1;
    float exactFs = (float)MT_TIM2CLK_HZ / (float)(arr + 1);

    // Coherent window: always a whole number of sine periods. At low frequencies the
    // ~20 ms budget would collapse the window below one full period (breaking Goertzel),
    // so enforce a minimum of 4 full periods; never fall back to a partial-cycle window.
    uint32_t perCycle = (uint32_t)((exactFs + (float)freqHz * 0.5f) / (float)freqHz);
    if (perCycle < 2) perCycle = 2;
    if (perCycle > FR_BUF_SIZE) perCycle = FR_BUF_SIZE;

    uint32_t cycles = (uint32_t)(exactFs / 50.0f) / perCycle; // ~20 ms budget in periods
    if (cycles < 6) cycles = 6;
    if (cycles > 24) cycles = 24;

    uint32_t n_total = perCycle * cycles;
    if (n_total > FR_BUF_SIZE) {
        cycles = FR_BUF_SIZE / perCycle;
        if (cycles < 4) cycles = 4;
        n_total = perCycle * cycles;
        if (n_total > FR_BUF_SIZE) n_total = FR_BUF_SIZE;
    }

    uint32_t settle_cycles = (cycles >= 6) ? 2 : 1;
    uint32_t settle_samples = settle_cycles * perCycle;
    uint32_t n_steady = (n_total > settle_samples) ? (n_total - settle_samples) : n_total;

    float omega = 2.0f * FR_PI * (float)freqHz / exactFs;

    // Single coherent, continuous hardware capture over full cycles.
    // Phase-locked modes zero the drive timer right before TIM2 go()
    // (interrupts off so the offset is a few fixed cycles, absorbed by
    // the per-frequency reference calibration).
    if (syncKind == 0) {
        adc_sampler_capture_burst(fr_in_pin, fr_buf, (uint16_t)n_total, rateKHz, 0);
    } else {
        adc_sampler_capture_arm(fr_in_pin, fr_buf, (uint16_t)n_total, rateKHz, 0);
        __disable_irq();
        pwm_out_sync_zero();   // any drive kind (HW or SW) restarts at phase 0
        adc_sampler_capture_go();
        __enable_irq();
        adc_sampler_capture_wait();
    }

    float p_rad = 0.0f;
    uint32_t mag = fr_goertzel_calc(&fr_buf[settle_samples], n_steady, omega, settle_samples, &p_rad);

    if (out_mag) *out_mag = mag;

    if (out_phase_cdeg) {
        if (mag <= 3) {
            // Below noise floor (no signal / short to GND): clamp to 0.00 deg
            *out_phase_cdeg = 0;
        } else {
            float deg = p_rad * (180.0f / FR_PI);
            int32_t cdeg = (int32_t)roundf(deg * 100.0f);
            if (cdeg > 18000) cdeg = 18000;
            if (cdeg < -18000) cdeg = -18000;
            *out_phase_cdeg = (int16_t)cdeg;
        }
    }

    fr_last_n = (uint16_t)n_steady;
    fr_last_rate_khz = (uint16_t)rateKHz;
    return true;
}

bool fr_measure_point(uint32_t freqHz, uint8_t mode, uint32_t* out_mag, int16_t* out_phase_cdeg) {
    if (!fr_active) return false;

    if (out_phase_cdeg) *out_phase_cdeg = 0;

    if (freqHz == 0) {
        pwm_gen_stop();
        delay(2);
        return fr_measure_dc(out_mag);
    }
    if (freqHz < 1) freqHz = 1;
    if (freqHz > MT_SYSCLK_HZ / 2) freqHz = MT_SYSCLK_HZ / 2;

    // Sine mode: sigma-delta DAC on PB5 (pin idx 0) / PA7 (idx 1), Goertzel on ADC
    if (mode == FR_MODE_SINE) {
        if (freqHz > FR_SINE_MAX_HZ) freqHz = FR_SINE_MAX_HZ;
        sigma_delta_dac_prepare_sine_sync(fr_out_pin, freqHz);
        uint32_t actualFreq = sigma_delta_dac_get_actual_freq();
        if (actualFreq < 1) actualFreq = freqHz;
        bool ok = fr_measure_direct(actualFreq, out_mag, out_phase_cdeg);
        sigma_delta_dac_stop();
        return ok;
    }

    // Direct mode goes through the component-tester probes: TP1 end
    // grounded via its 680 ohm RL switch, TP2 (PA6) meander drive,
    // TP1 (PA7, sampler index 6) Goertzel sense across the return RL.
    // Falls back to the PA8/PB0 header path if the TP2 timer pin
    // cannot be driven.
    if (mode == FR_MODE_DIRECT || mode == FR_MODE_DIRECT470) {
#if defined(ARDUINO_ARCH_STM32)
        uint8_t savedIn = fr_in_pin;
        fr_in_pin = 6;   // TP1 = PA7 sense
        if (freqHz <= fr_direct_limit && fr_direct_tp_start(freqHz, mode == FR_MODE_DIRECT470)) {
            delay(2);
            bool ok = fr_measure_direct(freqHz, out_mag, out_phase_cdeg, 2);
            fr_in_pin = savedIn;
            return ok;
        }
        if (freqHz > fr_direct_limit) {
            fr_direct_tp_stop();
            delay(2);
            bool ok = fr_measure_dc(out_mag);
            fr_in_pin = savedIn;
            return ok;
        }
        fr_in_pin = savedIn;   // TP2 timer unavailable: PA8/PB0 path below
#endif
    }

    PwmConfig cfg;
    cfg.pinIndex = fr_out_pin;
    cfg.waveform = 0;
    cfg.frequency = freqHz;
    cfg.dutyCycle = 50;
    pwm_gen_start(cfg);

    if ((mode == FR_MODE_DIRECT || mode == FR_MODE_DIRECT8) && freqHz <= fr_direct_limit) {
        delay(2);
        return fr_measure_direct(freqHz, out_mag, out_phase_cdeg, 1);
    }

    delay(3);
    return fr_measure_dc(out_mag);
}