#include "oc_clock.h"
#include "board_config.h"
#include "protocol.h"

#if defined(ARDUINO_ARCH_STM32) && MT_MCU_F103
#include <Arduino.h>

// STM32F103C8: fixed 72 MHz HSE PLL from the BluePill variant clock config.
// No overclocking: there is no RTC backup-domain boot token path here.
int oc_boot_mode(void) { return OC_BOOT_STOCK; }
void oc_set_boot_mode(int mode) { (void)mode; }
uint32_t oc_busclk_hz(void) {
    uint32_t hz = SystemCoreClock;
    return (hz >= 1000000UL) ? hz : (uint32_t)MT_SYSCLK_HZ;
}

#elif defined(ARDUINO_ARCH_STM32)
#include <Arduino.h>
#include <stm32f4xx_hal.h>

#define OC_BOOT_ONCE96_MAGIC 0x0C1680A5UL
#define OC_BOOT_ALWAYS96_MAGIC 0x0C96A0A5UL
#define OC_BOOT_ONCE120_MAGIC 0x0C120A01UL
#define OC_BOOT_ALWAYS120_MAGIC 0x0C120A02UL

static void oc_bkp_access(void) {
    __HAL_RCC_PWR_CLK_ENABLE();
    HAL_PWR_EnableBkUpAccess(); // DBP=1: backup-domain registers accessible
}

int oc_boot_mode(void) {
    oc_bkp_access();
    switch (RTC->BKP0R) {
        case OC_BOOT_ALWAYS96_MAGIC: return OC_BOOT_ALWAYS96;
        case OC_BOOT_ONCE120_MAGIC: return OC_BOOT_ONCE120;
        case OC_BOOT_ALWAYS120_MAGIC: return OC_BOOT_ALWAYS120;
        case OC_BOOT_ONCE96_MAGIC: return OC_BOOT_ONCE96;
        default: return OC_BOOT_STOCK;
    }
}

void oc_set_boot_mode(int mode) {
    oc_bkp_access();
    switch (mode) {
        case OC_BOOT_ALWAYS96: RTC->BKP0R = OC_BOOT_ALWAYS96_MAGIC; break;
        case OC_BOOT_ONCE120: RTC->BKP0R = OC_BOOT_ONCE120_MAGIC; break;
        case OC_BOOT_ALWAYS120: RTC->BKP0R = OC_BOOT_ALWAYS120_MAGIC; break;
        case OC_BOOT_ONCE96: RTC->BKP0R = OC_BOOT_ONCE96_MAGIC; break;
        default: RTC->BKP0R = 0UL; break;
    }
    (void)RTC->BKP0R; // read back so the write has landed before reset
}

uint32_t oc_busclk_hz(void) {
    uint32_t hz = SystemCoreClock;
    return (hz >= 10000000UL) ? hz : (uint32_t)MT_SYSCLK_HZ;
}

// Stock-boot safety: this override replaces the variant's WEAK
// SystemClock_Config() ONLY for the generic F401R boards the project
// targets. With the flag clear it replicates the variant's stock
// 84 MHz configuration exactly (HSI PLLM8/PLLN168/PLLP4, PLLQ7=48 MHz
// USB, APB1=/2, APB2=/1, FLASH_LATENCY_2, voltage SCALE2).
//
// With a boot mode armed (explicit host command + reset), two levels:
//  96 MHz: PLLN=192 -> 384 MHz VCO, PLLP=/4, PLLQ=/8 (USB 48 MHz).
// 120 MHz (experimental, double beyond-spec OC): PLLN=120 -> 240 MHz
// VCO (inside the 100-432 MHz range), PLLP=/2 -> SYSCLK 120 MHz,
// PLLQ=/5 keeps USB at 48 MHz, FLASH_LATENCY_4.
// Dividers stay APB1=/2 and APB2=/1 in all cases, so PCLK1=SYSCLK/2,
// PCLK2=SYSCLK, and both timer clocks equal SYSCLK; every MT_* bus
// clock scales with SYSCLK, which oc_busclk_hz() reports at runtime
// (all host-side limits derive from it). Voltage SCALE1 set BEFORE
// the frequency increase. If a level fails to configure, the mode is
// cleared and the board resets to stock (auto-recovery).
#if defined(ARDUINO_GENERIC_F401RBTX) || defined(ARDUINO_GENERIC_F401RCTX) || \
    defined(ARDUINO_GENERIC_F401RDTX) || defined(ARDUINO_GENERIC_F401RETX)
extern "C" void SystemClock_Config(void) {
    const int bootMode = oc_boot_mode();
    const bool oc = bootMode != OC_BOOT_STOCK;
    const bool oc120 = (bootMode == OC_BOOT_ONCE120 || bootMode == OC_BOOT_ALWAYS120);
    // ONCE* is consumed by this boot (next power-on is stock again);
    // ALWAYS* stays armed so every following power-on boots at the
    // selected level (96 or 120 MHz).
    if (bootMode == OC_BOOT_ONCE96 || bootMode == OC_BOOT_ONCE120) oc_set_boot_mode(OC_BOOT_STOCK);

    RCC_OscInitTypeDef RCC_OscInitStruct = {};
    RCC_ClkInitTypeDef RCC_ClkInitStruct = {};

    __HAL_RCC_PWR_CLK_ENABLE();
    __HAL_PWR_VOLTAGESCALING_CONFIG(oc ? PWR_REGULATOR_VOLTAGE_SCALE1
                                       : PWR_REGULATOR_VOLTAGE_SCALE2);

    RCC_OscInitStruct.OscillatorType = RCC_OSCILLATORTYPE_HSI;
    RCC_OscInitStruct.HSIState = RCC_HSI_ON;
    RCC_OscInitStruct.HSICalibrationValue = RCC_HSICALIBRATION_DEFAULT;
    RCC_OscInitStruct.PLL.PLLState = RCC_PLL_ON;
    RCC_OscInitStruct.PLL.PLLSource = RCC_PLLSOURCE_HSI;
    RCC_OscInitStruct.PLL.PLLM = 8;
    RCC_OscInitStruct.PLL.PLLN = oc120 ? 120 : (oc ? 192 : 168);
    RCC_OscInitStruct.PLL.PLLP = oc120 ? RCC_PLLP_DIV2 : RCC_PLLP_DIV4;
    RCC_OscInitStruct.PLL.PLLQ = oc120 ? 5 : (oc ? 8 : 7);
    if (HAL_RCC_OscConfig(&RCC_OscInitStruct) != HAL_OK) {
        if (oc) { oc_set_boot_mode(OC_BOOT_STOCK); NVIC_SystemReset(); }
        while (1) { } // stock config failure: halt (board does not reach 96 MHz path)
    }

    RCC_ClkInitStruct.ClockType = RCC_CLOCKTYPE_HCLK | RCC_CLOCKTYPE_SYSCLK
                                  | RCC_CLOCKTYPE_PCLK1 | RCC_CLOCKTYPE_PCLK2;
    RCC_ClkInitStruct.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
    RCC_ClkInitStruct.AHBCLKDivider = RCC_SYSCLK_DIV1;
    RCC_ClkInitStruct.APB1CLKDivider = RCC_HCLK_DIV2;
    RCC_ClkInitStruct.APB2CLKDivider = RCC_HCLK_DIV1;

    if (HAL_RCC_ClockConfig(&RCC_ClkInitStruct,
                            oc120 ? FLASH_LATENCY_4 : (oc ? FLASH_LATENCY_3 : FLASH_LATENCY_2)) != HAL_OK) {
        if (oc) { oc_set_boot_mode(OC_BOOT_STOCK); NVIC_SystemReset(); } // auto-recover to stock 84
        while (1) { }
    }
}
#endif // ARDUINO_GENERIC_F401R*TX

#else // !ARDUINO_ARCH_STM32
#include "protocol.h"
uint32_t oc_busclk_hz(void) { return (uint32_t)MT_SYSCLK_HZ; }
int oc_boot_mode(void) { return OC_BOOT_STOCK; }
void oc_set_boot_mode(int mode) { (void)mode; }
#endif // ARDUINO_ARCH_STM32
