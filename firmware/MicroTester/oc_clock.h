#ifndef OC_CLOCK_H
#define OC_CLOCK_H

#include <stdbool.h>
#include <stdint.h>

// Optional 96/120 MHz overclock (experimental, beyond the STM32F401
// datasheet maximum of 84 MHz; 120 MHz is a double overclock and may
// not run on every chip). Boot mode is stored in the RTC backup
// register:
//   OC_BOOT_STOCK      - every power-on boots at stock 84 MHz (default)
//   OC_BOOT_ONCE96/120 - next boot runs at that level, token consumed
//                        at that boot; following power-ons are stock
//   OC_BOOT_ALWAYS96/120 - every power-on boots at that level until
//                        cleared (host "auto-start" checkbox)
// The host arms ONCE*/ALWAYS* via CMD_OC_SET(1[,auto[,lvl120]])
// followed by a reset. CMD_OC_SET(0) clears to STOCK and resets the
// board back to stock 84 MHz. CMD_OC_SET(2,auto[,lvl120]) changes only the
// stored preference, no reset.
// Backup registers live in the VBAT domain and may survive a USB
// unplug on boards tying VBAT to 3.3 V; consume-once makes that
// irrelevant for ONCE*, and ALWAYS* is meant to persist anyway.
#define OC_BOOT_STOCK     0
#define OC_BOOT_ONCE96    1
#define OC_BOOT_ALWAYS96  2
#define OC_BOOT_ONCE120   3
#define OC_BOOT_ALWAYS120 4

void oc_set_boot_mode(int mode);
int oc_boot_mode(void);

// Runtime bus/timer clock in Hz. In all boot configurations used
// here (stock 84 MHz, OC 96/120 MHz) SYSCLK == TIM2CLK == PCLK2, so
// this is simply SystemCoreClock with the stock define as fallback.
uint32_t oc_busclk_hz(void);

#endif // OC_CLOCK_H
