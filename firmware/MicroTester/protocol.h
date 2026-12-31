#ifndef PROTOCOL_H
#define PROTOCOL_H

#include <stdint.h>
#include "board_config.h"
#include "oc_clock.h" // oc_busclk_hz() runtime clock (stock 84 MHz / OC 96 MHz)

// Single source of truth for MCU core/bus clocks. MUST match the board
// variant clock configuration: F401 runs SYSCLK 84 MHz from HSI PLL
// (PLLM8/PLLN168/PLLP4), AHB=SYSCLK, APB1=/2 (TIM2CLK = PCLK1*2), APB2=/1,
// USB PLLQ=7 (48 MHz); F103C8 runs 72 MHz from HSE PLL x9, AHB=SYSCLK,
// APB1=/2, APB2=/1, ADCCLK = PCLK2/6 = 12 MHz, USB PLL/1.5 = 48 MHz.
// Mirror values live in web/js/usb_protocol.js (MT_*_HZ) -- keep in sync.
#if MT_MCU_F103
#define MT_SYSCLK_HZ    72000000UL   // CORE clock
#define MT_PCLK1_HZ     36000000UL   // APB1 bus clock
#define MT_PCLK2_HZ     72000000UL   // APB2 bus clock
#define MT_TIM2CLK_HZ   72000000UL   // TIM2..4 on APB1: PCLK1 x2
#define MT_ADC_CLK_HZ   12000000UL   // ADC clock: PCLK2 / 6
#else
#define MT_SYSCLK_HZ    84000000UL   // CORE clock
#define MT_PCLK1_HZ     42000000UL   // APB1 bus clock
#define MT_PCLK2_HZ     84000000UL   // APB2 bus clock
#define MT_TIM2CLK_HZ   84000000UL   // TIM2..11 on APB1: PCLK1 x2
#define MT_ADC_CLK_HZ   42000000UL   // ADC clock: PCLK2 / 2
#endif

// Host to Device Commands
#define CMD_VOLT_START    0x10  // Payload: [pin(1)] [oversample(1)] [bias(1, opt)] [rateHz_b0..3(4, opt, def 10000)] [chunk_lo(1, opt, def 64)] [chunk_hi(1, opt)]
#define CMD_VOLT_STOP     0x11
#define CMD_VOLT_SET_BIAS 0x14

#define CMD_GET_VREF      0x20  // Request VREFINT measurement
#define PKT_VREF_DATA     0x20  // Reply with VREFINT measurement (uint16_t)

#define CMD_OSC_START     0x12  // Payload: [pin(1)] [oversample(1)] [rateKHz_lo(1)] [rateKHz_hi(1)] [trigEdge(1)] [trigLevel_lo(1)] [trigLevel_hi(1)] [trigMode(1)] [reqSamples(2)] [bias(1)] [bitness12(1)] [sessionId(1)]
#define CMD_OSC_STOP      0x13
#define CMD_SIG_START          0x30  // Payload: [pin(1)] [waveform(1)] [freq_b0..3(4)] [duty(1)]
#define CMD_SIG_STOP           0x31
#define CMD_SIGMA_DELTA_START  0x32  // Payload: [pin(1)] [prescalerExp(1)] [bufSize_lo(1)] [bufSize_hi(1)] [data...]
#define CMD_SIGMA_DELTA_STOP   0x33  // Stop Sigma-Delta DAC output
#define CMD_SIGMA_DELTA_DATA   0x34  // Payload: [offset_lo(1)] [offset_hi(1)] [data...]
#define CMD_SIGMA_DELTA_SINE   0x36  // Payload: [pin(1, lane is hardwired to PB5)] [freqHz_b0..3(4)]
                                      // Exact 1st-order sigma-delta sine on the SPI1 lane (SDR mixer LO). Reply: PKT_SIGMA_DELTA_FREQ
#define CMD_COMP_TEST     0x50  // Start component auto-test (no payload)
#define CMD_COMP_STOP     0x51  // Cancel test
#define CMD_COMP_SET_CAL  0x52  // Set hardware calibration: [vdda_mV(2)] [RL0..2(6)] [RH0..2(12)] [esrZero_x100(2, optional, backward compat)]
                                 // The VDDA sent here is authoritative: the firmware must not
                                 // overwrite it with a VREFINT auto-measurement.

#define CMD_COMP_LC_SCAN  0x53  // LC pair scan: measure DC (active) resistance between every probe pair, reply PKT_COMP_LC_PAIR
#define CMD_FR_START      0x60  // Frequency response analyzer: [outPin(1)] [inPin(1)] [directLimitHz_b0..3(4)] [oversample(1,opt)] [tpOutProbe(1,opt)] [tpInProbe(1,opt)] [etsEnabled(1,opt)] [vnaGen(1,opt: FR mode whose drive VNA reuses)]
                                // tpOut/tpInProbe (Direct/Direct470 only, 0..2 = TP1..TP3, absent = legacy TP2->TP1):
                                // drive/sense probe of the TP direct path; TP3 is normalised to sense-only
                                // etsEnabled (absent = 0): Direct modes use phase-binned ETS above the realtime
                                // ceiling, up to FR_ETS_MAX_HZ (15 MHz requested); legacy hosts unaffected
#define CMD_FR_STEP       0x61  // Measure one point: [freq_b0..3(4)] [mode(1)]  mode: 0=Direct, 1=Diode, 2=Sine, 3=Direct470, 4=Direct8, 5=SineHS, 6=VNA (value=|Vdut/Vref|*1e6, phase=arg(Vdut/Vref) cdeg; Vref=PA7, Vdut=PB0; drive generator = vnaGen from CMD_FR_START; ceiling follows that FR mode)
#define CMD_FR_STOP       0x62  // Stop FR analyzer (PWM off, pins Hi-Z)

// SDR receiver (Phase 0): under-sampling capture + on-MCU DDC (see sdr_rx.h)
#define CMD_SDR_START     0x70  // [fsKHz_lo(1)][fsKHz_hi(1)][wfFps(1)][pinIdx(1)][adcBits(1)][mode(1, optional): bit0=complex DDC, bits1-2=CIC R, bit3=reserve 12 KB LO ring for external mixer]
#define CMD_SDR_STOP      0x71
#define CMD_SDR_TUNE      0x72  // [freqListen_b0..3(4)][if0Hz_lo(1)][if0Hz_hi(1, optional)]
#define CMD_SDR_SNAP      0x73  // No payload: on the next loop pass the DDC ring is drained, refilled
                                // and sent once as PKT_SDR_DDC (complex mode only)

// Overclock control (see oc_clock.cpp): the board always boots at stock
// 84 MHz; 96 MHz is entered at boot only after CMD_OC_SET(1) + reset,
// and cleared by CMD_OC_SET(0) + reset or a full power loss.
#define CMD_OC_SET      0x90  // Payload: [enable(1)] set boot flag, then reset
#define CMD_OC_GET      0x91  // No payload: reply PKT_OC_STATE

// Modulator: live AM / FM / SSB / Class-D generator (see modulator.h)
#define CMD_MOD_START     0x80
#define CMD_MOD_STOP      0x81
#define CMD_MOD_CONFIG    0x82  // Payload (32 bytes): [mode(1)][sideband(1)][source(1)][outPin(1)][adcPin(1)]
                                // [prescalerExp(1)][normalizeOn(1)][biasOn(1)]
                                // [carrierInc_b0..3(4)][modInc_b0..3(4)][depthQ15_lo(2)]
                                // [devInc_b0..3(4)][ssbLevelQ15(2)][gainQ8_lo(2)][offsetQ7(1)]
                                // [normTargetPct(1)][classDCarrierHz_b0..3(4)]

#define CMD_MOD_AUDIO_DATA 0x83  // [int8 PCM samples ...] at MOD_FS (32 kHz); streamed
                                 // from the browser into the MOD_SRC_USB envelope source

// Device to Host Packets
#define PKT_VOLTMETER_DATA     0x10
#define PKT_OSCILLOSCOPE_DATA  0x12
#define PKT_SIGMA_DELTA_READY  0x35  // Reply when Sigma-Delta DAC bitstream is loaded and playback started
#define PKT_SIGMA_DELTA_FREQ   0x36  // Reply to CMD_SIGMA_DELTA_SINE: [actualFreq_b0..3(4)] really programmed
#define PKT_COMP_LC_PAIR       0x52  // LC pair scan reply: [found(1)][driveProbe(1)][senseProbe(1)][rdc_x100(4)] [r01_x100(4)][r02_x100(4)][r12_x100(4)] (0xFFFFFFFF = no active R)
#define PKT_COMP_RESULT        0x50  // Component test result (CompResult, 20 bytes, see comp_tester.h)
#define PKT_COMP_ESR_TABLE     0x51  // ESR table: [n(1)] + n x [freqHz(4)] [esr_x100(2)] [td_x10000(2)] [flags(2)]
#define PKT_FR_DATA            0x60  // FR point reply: [freq_b0..3(4)] [mode(1)] [value_b0..3(4)]

#define PKT_OC_STATE           0x90  // [mode(1, 0=84MHz stock, 1=96MHz OC)][sysclkHz(4 LE)]

#define PKT_SDR_WF             0x70  // [seq(1)][meta(1)][512 log-mag bins]; bin k = k*fs/1024 Hz; meta bit0 = zone parity
#define PKT_SDR_AUDIO          0x71  // [seq(1)][meta(1)][int8 samples at fs/32 (31.25 kS/s @ 1 MSps)]
#define PKT_SDR_DDC            0x73  // [seq(1)][meta(1)][ring-depth worth of DDC channel samples]
                                     // complex mode: interleaved int8 or int16-LE I/Q pairs
                                     // meta: bit0 parity, bit1 = 16-bit comps, bit2 = complex, bits3-4 = CIC R code

// Command structure from Host (Variable length payload)
// [CMD (1 byte)] [PayloadLength (1 byte)] [Payload...]

#endif // PROTOCOL_H
