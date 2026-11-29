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
#define COMP_LC_RESONANT 32  // LC resonant tank (mode 2), see LC_FLAG_* below

// BJT/MOSFET/Capacitor subtypes (in flags)
#define FLAG_NPN         0x01
#define FLAG_PNP         0x02
#define FLAG_NCH         0x04
#define FLAG_PCH         0x08
#define FLAG_ENHANCEMENT 0x10
#define FLAG_POLARIZED   0x20

// LC resonant tank subtypes (in flags, only valid when type == COMP_LC_RESONANT).
// The flags namespace is per type, so these reuse the same bit positions.
#define LC_FLAG_SIGMA_VALID 0x01  // ring damping (sigma) measured: host solves L/C from sigma + Rdc + f0
#define LC_FLAG_ALIAS    0x02  // ring faster than fs/2: value1..3 are folded (alias) estimates, host resolves
#define LC_FLAG_WEAK     0x04  // ring peak under ~300 ADC counts: treat f0/L/C as low confidence
#define LC_FLAG_CLIPPED  0x08  // ring reached the pin ESD clamp region (>~870 counts above centre); such humps are excluded from the sigma fit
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
    uint32_t value3;     // Tertiary (caps): tan(delta)*10000 @ 120 Hz. Also: test freq, Cg, ICEO(uA) for BJT
    uint16_t flags;      // Subtype flags (see FLAG_* above)
    uint16_t vloss_x10;  // Vloss in 0.1% units (e.g. 14 = 1.4% voltage self-discharge in Hi-Z)
};

void comp_tester_init();
void comp_tester_start(uint8_t mode = 0, uint16_t oversample = 128);  // Start one test cycle (oversample: 128..1024)
void comp_tester_stop();
void comp_tester_loop();   // Call in main loop
bool comp_tester_is_done();
CompResult comp_tester_get_result();
void comp_tester_set_cal(uint16_t vdda_mv, const uint16_t rl[3], const uint32_t rh[3], uint16_t esr_zero_x100 = 0);
// Multi-frequency ESR table (120 Hz / 1 kHz / 10 kHz / 100 kHz).
// Payload: [n(1)] + n x [freqHz u32][esr_x100 u16][td_x10000 u16][flags u16] (flags bit0=valid, bit1=experimental)
bool comp_tester_get_esr_table_packet(uint8_t* out, uint8_t outSize, uint8_t* outLen);

// LC resonant tank (mode 2) ring waveform, sent as PKT_COMP_LC_WAVE before the
// result. Payload: [fsWaveKHz u32][f0rawHz u32][sig_x1000 u32][flags u16]
//                  [rdc_x100 u32][n u16][n x sample u16]
//   fsWaveKHz  - sample rate of the ring capture below (kS/s)
//   f0rawHz    - best raw ring estimate at fsWaveKHz (may be a folded/alias
//                frequency when LC_FLAG_ALIAS is set; the host resolves it
//                from the three rate estimates in CompResult value1..3)
//   sig_x1000  - envelope decay rate sigma in 1/s * 1000 (0 = unknown, up to
//                1e6). L = Rdc/(2*sigma), Q = pi*f0/sigma and C = 1/(w^2*L)
//                are all computable on the host without knowing f0 in
//                advance, so an aliased f0 never poisons the auto-solve.
//   rdc_x100   - DC resistance of the tank pair in 0.01 ohm units
// One-shot: consumes the capture (like the ESR table). *samples points into
// the internal capture buffer (n entries, little-endian u16) so the host can
// stream it without a staging copy.
bool comp_tester_get_lc_wave(uint32_t* fsWaveKHz, uint32_t* f0rawHz, uint32_t* sig_x1000,
                             uint16_t* flags, uint32_t* rdc_x100, uint16_t* n,
                             const uint16_t** samples);



#endif
