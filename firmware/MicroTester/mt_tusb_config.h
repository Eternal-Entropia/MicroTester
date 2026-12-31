/*
 * MicroTester - TinyUSB device configuration.
 *
 * This file REPLACES the one shipped by the Adafruit TinyUSB library
 * (src/tusb_config.h -> arduino/ports/stm32/tusb_config_stm32.h). It is
 * selected through -DCFG_TUSB_CONFIG_FILE=mt_tusb_config.h in build_opt.h.
 * The file name is deliberately distinct from the library's "tusb_config.h"
 * so that it cannot shadow it in the include path.
 *
 * Why a local config?
 *   The library's STM32 config hardcodes CFG_TUD_CDC / MSC / HID / MIDI and
 *   the vendor endpoint buffer sizes WITHOUT #ifndef guards, so every
 *   -DCFG_TUD_xxx=0 passed on the command line was silently overridden (the
 *   compiler only emitted a "redefined" warning). The intent of the project
 *   - no CDC / MSC / HID / MIDI, WebUSB vendor class only - was therefore
 *   never actually applied to the binary.
 *
 * What MicroTester uses:
 *   - vendor class (WebUSB): VID 0xCAFE / PID 0x4321, set in the sketch.
 *   - MSC / HID / MIDI are disabled: the app never uses them.
 *   - CDC stays enabled even though the app never prints to it: the library
 *     declares TinyUSB_Device_Init() / TinyUSB_Device_Task() in the CDC class
 *     header (arduino/Adafruit_USBD_CDC.h). Pulling in the alternative
 *     declaration (arduino/Adafruit_TinyUSB_API.h) next to Adafruit_TinyUSB.h
 *     is a hard error - the two headers declare the same function with
 *     different linkage. Keeping CDC on is therefore the only way to get the
 *     task function without touching the library.
 *
 * NOTE on the vendor endpoint buffers: RX is 512 bytes so the modulator can
 * receive a whole CMD_MOD_AUDIO_DATA block (<= 255 bytes of int8 PCM) in one
 * OUT transfer; with the old 64-byte FIFO we would need ~550 tiny transfers
 * per second just to keep a 32 kHz mono stream fed. TX is also 512 bytes:
 * the SDR audio packet is ~245 bytes and WF ~517; with a 64-byte FIFO
 * usb_web.write() yielded/flushed 4-8 times per packet (measured 180-220 ms/s
 * of CPU). 512 bytes takes the whole packet in one call and TinyUSB drains
 * it in the background; cost is only +896 bytes RAM.
 *
 * NOTE on build_opt.h: that file is turned into a GCC response file, so it
 * must contain nothing but flags - a comment line there is passed to the
 * compiler as bogus input files. Keep the documentation here instead.
 */

#ifndef TUSB_CONFIG_MICROTESTER_H_
#define TUSB_CONFIG_MICROTESTER_H_

#ifdef __cplusplus
extern "C" {
#endif

// ------------------------------------------------------------------
// COMMON CONFIGURATION
// ------------------------------------------------------------------
// MCU / OS
// STM32F103C8 (BluePill): 512-byte USB PMA. EP0 + BTABLE need 192 bytes,
// leaving 320 bytes for the two vendor endpoints => 128 + 128 bytes (PMA
// block granularity is 32 bytes above 62 bytes). CDC is disabled on F1
// (Adafruit_TinyUSB_API.h is pulled in by the patched local library, so
// TinyUSB_Device_Init/Task are still declared).
#if defined(STM32F103xB)
#define CFG_TUSB_MCU OPT_MCU_STM32F1
#define CFG_TUD_CDC 0
#define CFG_TUD_VENDOR_RX_BUFSIZE 128
#define CFG_TUD_VENDOR_TX_BUFSIZE 128
#else
#define CFG_TUSB_MCU OPT_MCU_STM32F4
#define CFG_TUD_CDC 1
#define CFG_TUD_VENDOR_RX_BUFSIZE 512
#define CFG_TUD_VENDOR_TX_BUFSIZE 512
#endif
#define CFG_TUSB_OS  OPT_OS_NONE

// Debug
#ifndef CFG_TUSB_DEBUG
#define CFG_TUSB_DEBUG 0
#endif

#define CFG_TUSB_MEM_SECTION
#define CFG_TUSB_MEM_ALIGN __attribute__((aligned(4)))

// ------------------------------------------------------------------
// DEVICE CONFIGURATION
// ------------------------------------------------------------------
#define CFG_TUD_ENABLED 1
#define CFG_TUD_MAX_SPEED OPT_MODE_FULL_SPEED
#define CFG_TUD_ENDPOINT0_SIZE 64

// Classes: vendor (WebUSB) only (CDC is enabled on F4 in the block above).
#define CFG_TUD_MSC 0
#define CFG_TUD_HID 0
#define CFG_TUD_MIDI 0
#define CFG_TUD_VENDOR 1

// Serial redirect - must stay as the library's STM32 port has it, otherwise
// Adafruit_USBD_CDC.h declares its SerialTinyUSB object as the core's Serial.
#if CFG_TUD_CDC
#define Serial SerialTinyUSB
#endif

// ------------------------------------------------------------------
// HOST CONFIGURATION
// ------------------------------------------------------------------
#define CFG_TUH_ENABLED 0 // not used

#ifdef __cplusplus
}
#endif

#endif // TUSB_CONFIG_MICROTESTER_H_
