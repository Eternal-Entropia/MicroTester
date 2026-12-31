#ifndef BOARD_CONFIG_H
#define BOARD_CONFIG_H

// ---------------------------------------------------------------------------
// Board / MCU selection and feature flags.
//
// The same sketch sources are built for STM32F401 (84/96/120 MHz, 64 KB RAM)
// and STM32F103C8 (72 MHz, 20 KB RAM, 64 KB flash). MCU-specific differences
// live in this header and in the separate hardware layers (adc_sampler_f1.cpp
// / adc_sampler_f4.cpp, shared_mem.h), everything else stays shared.
//
// Every MT_HAS_* flag can be overridden from the build command line
// (-DMT_HAS_FR=1 etc.) so features can be enabled on the F103 one at a time.
// ---------------------------------------------------------------------------

#if defined(STM32F103xB)
#define MT_MCU_F103 1
#else
#define MT_MCU_F103 0
#endif

// Feature set: F401 has everything; the F103 port starts with the ADC sampler,
// the component tester and PWM, and stubs the F401-only RF/DSP modules.
#ifndef MT_HAS_ADC_SAMPLER
#define MT_HAS_ADC_SAMPLER 1
#endif
#ifndef MT_HAS_COMP
#define MT_HAS_COMP 1
#endif
#ifndef MT_HAS_PWM
#define MT_HAS_PWM 1
#endif
#ifndef MT_HAS_SDR
#define MT_HAS_SDR (!MT_MCU_F103)
#endif
#ifndef MT_HAS_MODULATOR
#define MT_HAS_MODULATOR (!MT_MCU_F103)
#endif
#ifndef MT_HAS_SIGMA_DELTA
#define MT_HAS_SIGMA_DELTA (!MT_MCU_F103)
#endif
#ifndef MT_HAS_OC
#define MT_HAS_OC (!MT_MCU_F103)
#endif
#ifndef MT_HAS_FR
#define MT_HAS_FR (!MT_MCU_F103)
#endif

// ---------------------------------------------------------------------------
// ADC sample-rate platform constants (used by freq_resp.cpp).
// ---------------------------------------------------------------------------
#if MT_MCU_F103
// ADCCLK = PCLK2 / 6 = 12 MHz; one 12-bit conversion takes 12.5 + 1.5 cycles
// = 14 ADCCLK = 84 SYSCLK ticks -> maximum 12-bit rate = clk / 84.
#define MT_ADC_FS_DIV 84
#define MT_FR_ADC_TRIGGER_TICKS 21.0f // uncalibrated estimate, see freq_resp.cpp
#else
// ADCCLK = PCLK2 / 2 = SYSCLK / 2; 12-bit = 12 + 3 cycles = 15 ADCCLK
// = 30 SYSCLK ticks -> maximum 12-bit rate = clk / 30.
#define MT_ADC_FS_DIV 30
#define MT_FR_ADC_TRIGGER_TICKS 10.5f
#endif

#endif // BOARD_CONFIG_H
