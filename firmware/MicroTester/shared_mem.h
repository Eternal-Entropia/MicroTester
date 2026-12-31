#ifndef SHARED_MEM_H
#define SHARED_MEM_H

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include "board_config.h"

#if MT_MCU_F103
// STM32F103C8 has 20 KB SRAM. Use 14 KB as the shared pool and keep ~3 KB
// free for stack + heap (HardwareTimer allocations etc.). Non-pool static
// data is ~3 KB, so total .data/.bss ends up around 81-85% of SRAM.
//
// All 14 KB is assigned to buffers depending on enabled features:
//  - Oscilloscope only: DMA 8 KB + frame 6 KB = 14 KB.
//      8 KB DMA = 2048 dual-ADC samples (single channel) or 4096 halfwords
//      (multi-channel). 6 KB frame fits 800 buckets single-channel and up to
//      768/512/384 buckets for 2/3/4 channels at 12-bit.
//  - Generator enabled: standalone generator gets the whole 14 KB; in dual
//      mode (osc + generator) the 4 KB generator ring + 6 KB DMA + 4 KB frame
//      still fill the same 14 KB pool.
//  - Voltmeter packed buffer (2 KB) is aliased with the frame buffer.
#define SHARED_MEM_POOL_SIZE      14336

#if MT_HAS_SIGMA_DELTA || MT_HAS_MODULATOR
// Signal generator enabled: larger dual-mode ring (4 KB) + osc buffers.
#define SD_DAC_MAX_BUF_SIZE       14336
#define SD_DAC_DUAL_MAX_BUF_SIZE  4096
#define DMA_BUF_DUAL_BYTES        6144
#define MAX_FRAME_SIZE            4096
#else
// Sigma-delta generator disabled: no separate generator slot is wasted;
// that RAM is given to the oscilloscope DMA ring instead.
#define DMA_BUF_DUAL_BYTES        8192
#define MAX_FRAME_SIZE            6144
#endif

// 2048 bytes = 1024 packed 12-bit samples (aliased with the 6 KB frame).
#define PACK_BUF_SIZE             2048
#else
// 52 KB pool. The remaining ~4 KB of SRAM stays reserved for the stack;
// the deepest call chain in the firmware is well below 1 KB.
#define SHARED_MEM_POOL_SIZE      53248

// Full DAC standalone mode (when Oscilloscope is NOT running)
#define SD_DAC_MAX_BUF_SIZE       53248

// Dual mode (when DAC and Oscilloscope are running simultaneously)
#define SD_DAC_DUAL_MAX_BUF_SIZE  16384
#define DMA_BUF_DUAL_BYTES        24576
#define MAX_FRAME_SIZE            12288
#define PACK_BUF_SIZE             4096
#endif

// Shared memory layout (aligned to 4 bytes)
union SharedMemoryPool {
#if !MT_MCU_F103 || MT_HAS_SIGMA_DELTA || MT_HAS_MODULATOR
    // 1. Standalone generator mode (Full pool)
    uint8_t dac_standalone[SD_DAC_MAX_BUF_SIZE];
#endif

    // 2. Oscilloscope / voltmeter mode (and generator dual mode if enabled)
    struct {
#if !MT_MCU_F103 || MT_HAS_SIGMA_DELTA || MT_HAS_MODULATOR
        uint8_t  dac_buf[SD_DAC_DUAL_MAX_BUF_SIZE];
#endif
        uint16_t adc_dma_buf16[DMA_BUF_DUAL_BYTES / sizeof(uint16_t)];
        union {
            uint8_t osc_frame_buf[MAX_FRAME_SIZE];
            uint8_t adc_packed_buf[PACK_BUF_SIZE];
        } osc_usb;
    } dual;

    uint8_t raw[SHARED_MEM_POOL_SIZE];
};

// Single 4-byte aligned pool, defined here so this header is the only
// place that describes the shared memory. `weak` lets the linker keep ONE
// instance although the header is included by several translation units.
union SharedMemoryPool g_sharedMem __attribute__((weak, aligned(4)));

#endif // SHARED_MEM_H
