#ifndef FREQ_RESP_H
#define FREQ_RESP_H

#include <Arduino.h>

#define FR_MODE_DIRECT 0
#define FR_MODE_DIODE  1
#define FR_MODE_SINE   2
#define FR_MODE_DIRECT470 3   // Direct copy, but TP1 return via RH 470k instead of RL 680
#define FR_MODE_DIRECT8 4     // Legacy Direct: PA8 meander out -> DUT -> PB0 sense (header pins)
#define FR_MODE_SINE_HS 5     // Hi-Speed Sine: same sigma-delta drive/sync as FR_MODE_SINE, but
                              // above the realtime ceiling (ETS opt-in, to FR_ETS_MAX_HZ) the
                              // response is measured by undersampled (aliased) Goertzel.
                              // FR_MODE_SINE behaviour/ceiling is unchanged.
#define FR_MODE_VNA     6     // VNA transfer mode: two-channel complex ratio Vdut/Vref
                              // (Vref = PA7/TP1 sampler index 6, Vdut = fr_in_pin, default PB0).
                              // value = |Vdut/Vref| * 1e6 (fixed-point ratio), phase = arg(Vdut/Vref)
                              // in centi-degrees. The drive generator follows the FR mode passed
                              // as vnaGen to fr_start (Sine, Sine HS, Direct, Direct470, Direct8,
                              // or scalar Diode); ceiling follows that generator's FR ceiling.

// Runtime FR ceiling (Hz): 1.4 MHz stock (84 MHz), 1.6 MHz at 96 MHz,
// 2.0 MHz at 120 MHz (12-bit capture at clk/30 SPS; see fr_max_freq_hz()).
uint32_t fr_max_freq_hz(void);
// ETS ceiling (Hz) when the host enabled ETS in fr_start: the Direct modes
// use equivalent-time (phase-binned) sampling of the meander, and Sine HS
// (FR_MODE_SINE_HS) keeps the Sine sigma-delta drive but measures above the
// realtime ceiling with an undersampled (aliased) Goertzel. Requested up to
// 15 MHz (the snapped timer frequency may land on a nearby CLK/N value).
// Legacy Sine, Diode and non-ETS paths keep fr_max_freq_hz() ceilings, so
// legacy hosts and the LC tester (fr_start without the ETS byte) are
// unaffected.
#define FR_ETS_MAX_HZ 15000000UL
#define FR_OVERSAMPLING    16   // Default 16x captures averaged

void fr_init();
// directLimitHz is legacy host input; the firmware always enforces the
// runtime fr_max_freq_hz() ceiling (old hosts send the former 1 MHz cap).
// tpOutProbe/tpInProbe (0..2 = TP1..TP3) select the probe pair for the
// Direct/Direct470 TP path; defaults keep the legacy TP2 -> TP1 wiring.
// TP3 as drive is normalised to sense (see fr_start).
void fr_start(uint8_t outPinIdx, uint8_t inPinIdx, uint32_t directLimitHz = 0, uint8_t oversampling = 16,
              uint8_t tpOutProbe = 1, uint8_t tpInProbe = 0, uint8_t etsEnabled = 0,
              uint8_t vnaGen = FR_MODE_SINE);
void fr_stop();
// Current ETS opt-in state (set via fr_start's etsEnabled, e.g. by the
// host Settings toggle through CMD_FR_START). Component-tester FR paths
// that start their own sweep preserve it instead of resetting to off.
uint8_t fr_ets_is_enabled(void);
bool fr_measure_point(uint32_t freqHz, uint8_t mode, uint32_t* out_mag, int16_t* out_phase_cdeg = NULL);

// Diagnostics: window length (samples) and sample rate (kHz) of the last direct
// measurement, reported to the host so the coherence of the capture can be verified.
extern volatile uint16_t fr_last_n;
extern volatile uint16_t fr_last_rate_khz;

#endif // FREQ_RESP_H