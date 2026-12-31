#ifndef SDR_RX_H
#define SDR_RX_H

#include <stdint.h>
#include <stdbool.h>

// SDR Receiver (Phase 0): under-sampled direct HF capture + on-MCU DDC.
//
// Architecture:
//  - ADC1 @ fs (default 1 Msps, 8-bit) streamed via TIM2-triggered DMA into a
//    30 KB circular buffer. Waterfall = on-MCU Hann(1024) + float32 FFT,
//    512 log-magnitude bins at wfFps (~5 kB/s). Span = fs/2 (500 kHz @ 1 Msps).
//  - Demod channel: digital NCO (cos LUT, 32-bit phase accumulator) + CIC
//    decimator R=32 N=3 -> real stream at fs/32 (31.25 kS/s @ 1 Msps),
//    240-sample packets (~28 kB/s). Listen RF -> alias fold -> NCO at
//    (alias - IF0) puts the channel on a low-IF; the browser builds the
//    analytic signal (Hilbert / one-sided spectrum) for USB/LSB/CW and AM.
//  - Spectrum analyzer mode (modeBits bit0): the DDC runs in COMPLEX form
//    (I/Q both mixed, two CIC chains) so there is no image folding, the
//    output covers +-fs_out/2 around the tuned RF and the browser FFTs it.
//    CIC R is selectable via modeBits bits1-2 (R = 32 >> code: 32/16/8/4);
//    output rate = fs/R, R=4 @ 1 Msps -> 250 kS/s complex. In this mode the
//    real-audio stream is suppressed and the channel data leaves the MCU as
//    single-shot snapshots (CMD_SDR_SNAP -> PKT_SDR_DDC), driven by the
//    browser sweep. Amplitude scale is independent of R (gain R^3 divided
//    out), so dB readings are comparable across R settings.
//  - TUNE is glitch-free: NCO phase accumulator is never reset, only the
//    increment changes.
//  - Zone parity (mirror orientation of the alias fold) is reported in the
//    meta byte (bit0) of every WF/AUDIO/DDC packet: 0 = direct, 1 = mirrored.
//
// Packet formats (payload length after the 3-byte header):
//  PKT_SDR_WF    0x70: [seq][meta][512 log-mag bins], bin k = k*fs/1024 Hz
//                (bins are 8-bit-scale in both ADC modes -> display unchanged)
//  PKT_SDR_AUDIO 0x71: adcBits=8:  [seq][meta][240 int8 samples @ fs/32]
//                      adcBits=12: [seq][meta][480 bytes = 240 int16 LE samples
//                                  @ fs/32, +-2047 range]
//                meta bit0 = Nyquist zone parity; bit1 = 1 -> 12-bit ADC mode (int16 audio)
//  PKT_SDR_DDC   0x73: [seq][meta][ring-depth worth of DDC channel samples]
//                complex mode: interleaved I/Q pairs, int8 (adcBits 8) or
//                int16 LE (adcBits 12); one "sample" = one I/Q pair, ring
//                depth = 1024 pairs (int8) / 512 pairs (int12->int16).
//                Real mode: plain samples like PKT_SDR_AUDIO (snap only).
//                Order is I then Q, both clipped to the same range as the
//                real stream. Q mixes with -sin (true down-conversion), so
//                output frequency g maps to RF = fListen + sign*(g - IF0)
//                with sign = +1 (parity 0) / -1 (parity 1).
//                meta: bit0 = parity, bit1 = 16-bit comps, bit2 = complex,
//                bits3-4 = CIC R code (R = 32 >> code).

#define SDR_FS_DEFAULT_KHZ   1000
#define SDR_IF0_DEFAULT_HZ   8000

// Start: [fsKHz_lo(1)][fsKHz_hi(1)][wfFps(1)][pinIdx(1)][adcBits(1)][mode(1)]
//        (defaults 1000/10/0=PA1/8; adcBits 8 or 12)
//        mode (optional, 0 when absent): bit0 = complex I/Q DDC (analyzer),
//        bits1-2 = CIC R code (0=R32 default, 1=R16, 2=R8, 3=R4)
//        bit3 = external Polyakov mixer LO runs in this session: the first
//               12 KB of the pool are reserved for the sigma-delta DAC ring
//               (CMD_SIGMA_DELTA_SINE) and the capture ring uses the 18 KB
//               tail above it, so the LO table and ADC DMA never alias.
void sdr_rx_start(uint16_t fsKHz, uint8_t wfFps, uint8_t pinIdx, uint8_t adcBits,
                  uint8_t modeBits);
void sdr_rx_stop(void);
// Tune: [freqHz_b0..3] (RF listening frequency), if0Hz = low-IF offset (0 = zero-IF)
void sdr_rx_tune(uint32_t fListenHz, uint16_t if0Hz);
// Call from main loop; streams PKT_SDR_WF / PKT_SDR_AUDIO
void sdr_rx_loop(void);
// Arm one DDC snapshot (complex mode): the next loop pass drains the channel
// ring, refills it with fresh post-tune data and sends PKT_SDR_DDC once.
void sdr_rx_snap(void);

#endif // SDR_RX_H
