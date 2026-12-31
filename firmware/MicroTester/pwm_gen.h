#ifndef PWM_GEN_H
#define PWM_GEN_H

#include <Arduino.h>

struct PwmConfig {
    uint8_t pinIndex;     // Pin index (0: PA8, 1: PA9, 2: PA10, 3: PB0, 4: PB1, 5: PB6, 6: PB7, 7: PB8, 8: PA0, 9: PB3, 10: PB9)
    uint8_t waveform;     // 0: Square (Meander 50%), 1: PWM (variable duty), 2: DC (Constant HIGH)
    uint32_t frequency;   // Frequency in Hz (1..MT_SYSCLK_HZ/2)
    uint8_t dutyCycle;    // Duty cycle in percent (0..100)
};

void pwm_gen_init();
void pwm_gen_start(PwmConfig cfg);
// Fine-duty variant: dutyPct100 = 0..10000 (0.01 % units), ignored for the
// fixed-50 % square waveform (waveform 0).
void pwm_gen_start_q(PwmConfig cfg, uint16_t dutyPct100);
void pwm_gen_stop();
// Unified PWM output on any Arduino pin (HW timer where free, TIM4
// software toggle where the pin's timer is TIM2 or missing).
bool pwm_out_start(uint32_t pin, uint32_t freqHz, uint8_t dutyPct);
// Same as pwm_out_start but duty in 0.01 % units (0..10000): the compare
// register has up to 16 bits of resolution, so percent steps wasted most of
// the attainable duty precision.
bool pwm_out_start_q(uint32_t pin, uint32_t freqHz, uint16_t dutyPct100);
void pwm_out_stop(void);
void pwm_out_sync_zero(void);
// DWT cycle stamp of the last pwm_out_sync_zero() timer update event, used
// by the FR analyzer to refer measured phase back to drive phase 0.
uint32_t pwm_gen_last_sync_cycle(void);
#endif // PWM_GEN_H
