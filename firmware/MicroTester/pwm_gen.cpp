#include "board_config.h"
#if MT_HAS_PWM
#include "pwm_gen.h"
#include "protocol.h"

#if defined(ARDUINO_ARCH_STM32)
#include "HardwareTimer.h"
static HardwareTimer *MyTim = NULL;        // HW PWM timer (any free timer)
static HardwareTimer *swTim = NULL;        // SW PWM timer (TIM4 toggle ISR)
static uint32_t outPin = 0;
static uint32_t outChannel = 0;
static bool outIsSw = false;
static GPIO_TypeDef *swPort = NULL;
static uint32_t swSetMask = 0, swResetMask = 0;
static volatile uint32_t swPhase = 0;
static uint32_t swSteps = 100;
static uint8_t swDuty = 50;

static volatile uint32_t lastSyncCycle = 0;

static void pwm_sw_isr(void) {
    swPhase++;
    if (swPhase >= swSteps) swPhase = 0;
    bool hi = swPhase < (swSteps * swDuty / 100);
    if (swPort) swPort->BSRR = hi ? swSetMask : swResetMask;
}

static void pwm_out_stop_timers(void) {
    if (MyTim != NULL) {
        MyTim->pause();
        delete MyTim;
        MyTim = NULL;
    }
    if (swTim != NULL) {
        swTim->pause();
        delete swTim;
        swTim = NULL;
    }
    outIsSw = false;
}
#endif

static bool isRunning = false;
static PwmConfig currentConfig;

// Hardware PWM Pin Mapping for STM32 and Arduino
// STM32: PA8 (TIM1_CH1), PA9 (TIM1_CH2), PA10 (TIM1_CH3), PB0 (TIM3_CH3), PB1 (TIM3_CH4), PB6 (TIM4_CH1), PB7 (TIM4_CH2), PB8 (TIM4_CH3), PA0 (TIM2_CH1), PB3 (TIM2_CH2), PB9 (TIM4_CH4)
static const uint32_t PIN_MAP[] = { PA8, PA9, PA10, PB0, PB1, PB6, PB7, PB8, PA0, PB3, PB9, PB10 };
// index 11 = TP1 via RL 680 (PB10, software PWM via TIM4 when HW timer is TIM2)
static const uint8_t PIN_MAP_SIZE = sizeof(PIN_MAP) / sizeof(PIN_MAP[0]);

void pwm_gen_init() {
    isRunning = false;
}

#if defined(ARDUINO_ARCH_STM32)
// Program the timer by rounded ticks instead of setOverflow(HERTZ_FORMAT),
// which floors the period: whenever timerClk/freq rounds up, the floor
// lands one tick off the quantised frequency the host snapped to, and
// the drive runs one quantum away from the measured bin. Timer clock
// equals SYSCLK for TIM1/TIM3 in every boot config used here. The
// prescaler split mirrors the core (period/65536+1) so 16-bit timers
// still reach low frequencies (period ticks alone would overflow ARR).
static void pwm_set_overflow_ticks(HardwareTimer* tim, uint32_t freqHz) {
    uint32_t totalTicks = (oc_busclk_hz() + freqHz / 2) / freqHz;
    if (totalTicks < 2) totalTicks = 2;
    uint32_t prescaler = (totalTicks / 0x10000UL) + 1;
    tim->setPrescaleFactor(prescaler);
    tim->setOverflow(totalTicks / prescaler, TICK_FORMAT);
}

// Unified PWM output on any pin: hardware timer PWM when the pin's timer
// is free (not TIM2, which the ADC sampler owns as trigger), otherwise a
// TIM4 software toggle (phase-counter ISR, rate capped ~200 kHz).
// Re-starting on the same pin just reprograms frequency/duty.
bool pwm_out_start_q(uint32_t pin, uint32_t freqHz, uint16_t dutyPct100) {
    if (freqHz == 0) return false;
    if (dutyPct100 > 10000u) dutyPct100 = 10000u;
    uint8_t dutyPct = (uint8_t)((dutyPct100 + 50u) / 100u);
    TIM_TypeDef *inst = (TIM_TypeDef *)pinmap_peripheral(digitalPinToPinName(pin), PinMap_PWM);
    bool hwOk = (inst != NULL && inst != TIM2);
    if (hwOk && !outIsSw && MyTim != NULL && outPin == pin) {
        pwm_set_overflow_ticks(MyTim, freqHz);
        uint32_t arr = MyTim->getOverflow();
        MyTim->setCaptureCompare(outChannel, (uint32_t)(((uint64_t)(arr + 1) * dutyPct100) / 10000u), TICK_COMPARE_FORMAT);
        return true;
    }
    if (!hwOk && outIsSw && swTim != NULL && outPin == pin && freqHz <= 500000UL) {
        swDuty = dutyPct;
        swSteps = 100;
        while (swSteps > 4 && (uint64_t)freqHz * swSteps > 200000ULL) swSteps /= 2;
        swPhase = 0;
        swTim->setOverflow(freqHz * swSteps, HERTZ_FORMAT);
        if (swPort) swPort->BSRR = (swDuty > 0) ? swSetMask : swResetMask;
        return true;
    }
    pwm_out_stop_timers();
    outPin = pin;
    uint32_t pinNum = STM_PIN(digitalPinToPinName(pin));
    GPIO_TypeDef *port = get_GPIO_Port(STM_PORT(digitalPinToPinName(pin)));
    if (hwOk) {
        outIsSw = false;
        outChannel = STM_PIN_CHANNEL(pinmap_function(digitalPinToPinName(pin), PinMap_PWM));
#if !MT_MCU_F103
        // F1 GPIO speed is part of CRL/CRH and already set by pinMode/AF config.
        if (port) port->OSPEEDR |= (3UL << (pinNum * 2));   // Very High Speed for crisp MHz edges
#endif
        MyTim = new HardwareTimer(inst);
        MyTim->setMode(outChannel, TIMER_OUTPUT_COMPARE_PWM1, pin);
        pwm_set_overflow_ticks(MyTim, freqHz);
        uint32_t arr = MyTim->getOverflow();
        MyTim->setCaptureCompare(outChannel, (uint32_t)(((uint64_t)(arr + 1) * dutyPct100) / 10000u), TICK_COMPARE_FORMAT);
        MyTim->resume();
        return true;
    }
    // Software fallback (TIM2-owned or no-PWM pin): TIM4 toggle ISR.
    if (freqHz > 500000UL) return false;   // ISR toggle impractical above ~500 kHz
    outIsSw = true;
    swPort = port;
    swSetMask = 1UL << pinNum;
    swResetMask = 1UL << (pinNum + 16);
    swDuty = dutyPct;
    swSteps = 100;
    while (swSteps > 4 && (uint64_t)freqHz * swSteps > 200000ULL) swSteps /= 2;
    swPhase = 0;
    pinMode(pin, OUTPUT);
#if !MT_MCU_F103
    if (port) port->OSPEEDR |= (3UL << (pinNum * 2));
#endif
    if (swTim == NULL) {
        swTim = new HardwareTimer(TIM4);
        swTim->attachInterrupt(pwm_sw_isr);
    }
    swTim->setOverflow(freqHz * swSteps, HERTZ_FORMAT);
    if (port) port->BSRR = (swDuty > 0) ? swSetMask : swResetMask;
    swTim->resume();
    return true;
}

bool pwm_out_start(uint32_t pin, uint32_t freqHz, uint8_t dutyPct) {
    if (dutyPct > 100) dutyPct = 100;
    return pwm_out_start_q(pin, freqHz, (uint16_t)dutyPct * 100u);
}
#endif

void pwm_out_stop(void) {
#if defined(ARDUINO_ARCH_STM32)
    pwm_out_stop_timers();
    if (outPin != 0) pinMode(outPin, INPUT);
    outPin = 0;
#endif
}

void pwm_out_sync_zero(void) {
#if defined(ARDUINO_ARCH_STM32)
    // NOTE: stamp stays AFTER the writes on purpose. Moving it before
    // refresh() made syncTicks ~20 cycles too large (call overhead before
    // the EGR write has no counterpart on the TIM2 CEN side, a direct
    // register store) and the loopback phase slope flipped to -60 deg/MHz.
    // The after-write stamps on both sides mostly cancel; the small
    // residual (~2 ticks) is absorbed by FR_ADC_TRIGGER_TICKS.
    if (MyTim != NULL) {
        MyTim->setCount(0);
        MyTim->refresh();
        lastSyncCycle = DWT->CYCCNT; // phase 0 of the drive waveform
    } else if (swTim != NULL) {
        swPhase = 0;
        if (swPort) swPort->BSRR = (swDuty > 0) ? swSetMask : swResetMask;
        swTim->setCount(0);
        swTim->refresh();
        lastSyncCycle = DWT->CYCCNT;
    }
#endif
}

uint32_t pwm_gen_last_sync_cycle(void) {
#if defined(ARDUINO_ARCH_STM32)
    return lastSyncCycle;
#else
    return 0;
#endif
}

void pwm_gen_start(PwmConfig cfg) {
    pwm_gen_start_q(cfg, (uint16_t)cfg.dutyCycle * 100u);
}

void pwm_gen_start_q(PwmConfig cfg, uint16_t dutyPct100) {
    if (cfg.pinIndex >= PIN_MAP_SIZE) cfg.pinIndex = 0;
    if (cfg.frequency == 0) cfg.frequency = 1000;
    if (cfg.frequency > oc_busclk_hz() / 2) cfg.frequency = oc_busclk_hz() / 2; // Max SYSCLK/2 (runtime clock)
    if (cfg.dutyCycle > 100) cfg.dutyCycle = 100;

    uint32_t pin = PIN_MAP[cfg.pinIndex];
    if (cfg.waveform == 2) dutyPct100 = 10000u;          // DC: constant HIGH
    if (cfg.waveform == 0) dutyPct100 = 5000u;           // square: fixed 50 %
    if (dutyPct100 > 10000u) dutyPct100 = 10000u;

    if (cfg.waveform == 2) {
        // DC Waveform: Constant HIGH output (3.3V) on any pin
        pwm_gen_stop();
        pinMode(pin, OUTPUT);
        digitalWrite(pin, HIGH);
        currentConfig = cfg;
        isRunning = true;
        return;
    }

#if defined(ARDUINO_ARCH_STM32)
    // Fast-path for dynamic frequency/duty updates on the HW path
    if (isRunning && !outIsSw && currentConfig.pinIndex == cfg.pinIndex && currentConfig.waveform == cfg.waveform && MyTim != NULL) {
        if (currentConfig.frequency != cfg.frequency) {
            pwm_set_overflow_ticks(MyTim, cfg.frequency);
        }
        uint32_t arr = MyTim->getOverflow();
        uint32_t compare = (cfg.waveform == 0) ? ((arr + 1) / 2)
                         : (uint32_t)(((uint64_t)(arr + 1) * dutyPct100) / 10000u);
        MyTim->setCaptureCompare(outChannel, compare, TICK_COMPARE_FORMAT);
        currentConfig = cfg;
        return;
    }
    pwm_gen_stop();
    if (!pwm_out_start_q(pin, cfg.frequency, dutyPct100)) {
        currentConfig = cfg;
        isRunning = false;
        return;
    }
    currentConfig = cfg;
    isRunning = true;
#else
    pwm_gen_stop();
    pinMode(pin, OUTPUT);
    if (cfg.waveform == 0) {
        tone(pin, cfg.frequency);
    } else {
        analogWrite(pin, (uint32_t)((dutyPct100 + 50u) / 100u) * 255 / 100);
    }
    currentConfig = cfg;
    isRunning = true;
#endif
}

void pwm_gen_stop() {
#if defined(ARDUINO_ARCH_STM32)
    pwm_out_stop_timers();
#endif

    if (isRunning && currentConfig.pinIndex < PIN_MAP_SIZE) {
        uint32_t pin = PIN_MAP[currentConfig.pinIndex];
        noTone(pin);
        pinMode(pin, OUTPUT);
        digitalWrite(pin, LOW);
    }

    isRunning = false;
}

#else // !MT_HAS_PWM

#include "pwm_gen.h"
void pwm_gen_init() {}
void pwm_gen_start(PwmConfig cfg) { (void)cfg; }
void pwm_gen_start_q(PwmConfig cfg, uint16_t dutyPct100) { (void)cfg; (void)dutyPct100; }
void pwm_gen_stop() {}
bool pwm_out_start(uint32_t pin, uint32_t freqHz, uint8_t dutyPct) { (void)pin; (void)freqHz; (void)dutyPct; return false; }
bool pwm_out_start_q(uint32_t pin, uint32_t freqHz, uint16_t dutyPct100) { (void)pin; (void)freqHz; (void)dutyPct100; return false; }
void pwm_out_stop() {}
void pwm_out_sync_zero() {}
uint32_t pwm_gen_last_sync_cycle() { return 0; }

#endif // MT_HAS_PWM
