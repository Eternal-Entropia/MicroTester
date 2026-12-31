#ifndef COMP_TESTER_H
#define COMP_TESTER_H

#include <Arduino.h>

// Component types
#define COMP_NONE        0
#define COMP_RESISTOR    10
#define COMP_CAPACITOR   11
#define COMP_INDUCTOR    12
#define COMP_DIODE       20
#define COMP_BJT         21
#define COMP_MOSFET      22
#define COMP_SHORT       30
#define COMP_OPEN        31
#define COMP_LC_RESONANT 32  // LC tank result synthesized on the host from an FR sweep

// Optional target byte in CMD_COMP_TEST payload (payload[3], backward
// compatible: old hosts omit it and get AUTO). Non-AUTO runs the firmware
// "narrowed branch" for that family only; SHORT/OPEN checks always stay.
#define COMP_TARGET_AUTO      0
#define COMP_TARGET_RESISTOR  1
#define COMP_TARGET_CAPACITOR 2
#define COMP_TARGET_INDUCTOR  3
#define COMP_TARGET_DIODE     4
#define COMP_TARGET_BJT       5
#define COMP_TARGET_MOSFET    6

// BJT/MOSFET/Capacitor subtypes (in flags)
#define FLAG_NPN         0x01
#define FLAG_PNP         0x02
#define FLAG_NCH         0x04
#define FLAG_PCH         0x08
#define FLAG_ENHANCEMENT 0x10
#define FLAG_POLARIZED   0x20

// NOTE: the subtype flags share one namespace per result type. Nothing may be
// packed into the spare bits of `flags` any more - the BJT ICEO used to live
// in bits 4..15 and collided with FLAG_ENHANCEMENT / FLAG_POLARIZED. It is
// carried in value3 now.

// Test result packet structure (binary, 20 bytes)
struct CompResult {
    uint8_t type;        // COMP_xxx
    uint8_t pinA;        // Probe assignment A (0-2)
    uint8_t pinB;        // Probe assignment B (0-2)
    uint8_t pinC;        // Probe assignment C (0-2)
    uint32_t value1;     // Primary value: R (ohm*100), C (pF), Vf (mV), hFE
    uint32_t value2;     // Secondary (caps): ESR*100. Also: Rdc*100, Vbe(mV), Vth(mV)
    uint32_t value3;     // Tertiary (caps): tan(delta)*10000 @ 120 Hz. Also: test freq, Cg, ICEO(uA) for BJT, Vf(mV) via RH 470k legs for Diode
    uint16_t flags;      // Subtype flags (see FLAG_* above)
    uint16_t vloss_x10;  // Vloss in 0.1% units (e.g. 14 = 1.4% voltage self-discharge in Hi-Z)
};

void comp_tester_init();
void comp_tester_start(uint8_t mode = 0, uint16_t oversample = 128, uint8_t target = COMP_TARGET_AUTO);  // Start one test cycle (oversample: 128..1024, target: COMP_TARGET_*)
void comp_tester_stop();
void comp_tester_loop();   // Call in main loop
bool comp_tester_is_done();
CompResult comp_tester_get_result();
void comp_tester_set_cal(uint16_t vdda_mv, const uint16_t rl[3], const uint32_t rh[3], uint16_t esr_zero_x100 = 0);
// Multi-frequency ESR table (120 Hz / 1 kHz / 10 kHz / 100 kHz).
// Payload: [n(1)] + n x [freqHz u32][esr_x100 u16][td_x10000 u16][flags u16] (flags bit0=valid, bit1=experimental)
bool comp_tester_get_esr_table_packet(uint8_t* out, uint8_t outSize, uint8_t* outLen);

// Probe pin accessors (probe index 0..2), shared with the FR analyzer's
// TP-direct path so the probe table lives in exactly one place.
uint8_t comp_probe_adc_pin(uint8_t probe);      // Arduino pin of the probe ADC node (PA7/PA6/PA5)
uint8_t comp_probe_rl_pin(uint8_t probe);       // RL drive pin (680 ohm leg)
uint8_t comp_probe_rh_pin(uint8_t probe);       // RH drive pin (470k leg)
uint8_t comp_probe_sampler_idx(uint8_t probe);  // adc_sampler_capture_* pin index (6/5/4)

// LC pair scan: measure the DC (active) resistance between every probe pair
// (RL divider, both directions, capacitive-decay rejected). A parallel LC
// tank shows its coil DCR on exactly the pair it is wired across, so the
// pair with finite, bidirectional, stable resistance is the tank pair.
// On success *outDrive/*outSense hold the FR-TP drive/sense probes
// (normalised: TP3/PA5 is TIM2 = ADC trigger timer, so it is always the
// sense probe when paired; pair TP1-TP2 keeps the legacy TP2->TP1) and
// *outRdcX100 the measured DCR in 0.01 ohm. outPairR100 (may be NULL)
// receives every pair's Rdc x100 in (0,1),(0,2),(1,2) order, 0xFFFFFFFF
// where no active resistance was found. Returns false when no pair shows
// active resistance (nothing wired, or a series tank open at DC).
bool comp_tester_find_lc_pair(uint8_t* outDrive, uint8_t* outSense, uint32_t* outRdcX100, uint32_t outPairR100[3]);

#endif
