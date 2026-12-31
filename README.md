<p align="center">
  <a href="https://eternal-entropia.github.io/MicroTester/web/start.html"><img src="/web/img/logo.svg" alt="MicroTester Logo" width="320"></a><br>
  <strong>MCU-based Instrument Suite</strong>
</p>

Turn your microcontroller into a multi-channel oscilloscope, voltmeter, signal generator, and component tester using Chromium based browser 

---

## Features & Capabilities

MicroTester transforms low-cost microcontrollers into a powerful desktop laboratory:

- **Oscilloscope**: Multi-channel waveform visualization with Equivalent Time Sampling (ETS), up to 3.8 MHz Real-Time mode (experimental), trigger controls, and timebase scaling.
- **Voltmeter**: Multi-channel voltage measurement with ADC oversampling for enhanced precision and ±30V auto-polarity detection.
- **Signal Generator**: Programmable PWM and sine,sawtooth, fm,am,ssb, class-D(pwm) modulation signal generation.
- **Frequency Response**: Measure filters and resonant circuits.
- **SDR receiver**: Work up to 30Mhz. Demodulate: am. fm. ssb signals
- **Component Tester**: Automatic pinout detection and parameter measurement for:
  - **Resistors**: 0.1 Ω .. 10 MΩ
  - **Capacitors**: 1 pF .. 10,000 µF + ESR (Equivalent Series Resistance)
  - **Diodes & LEDs**: Forward Voltage ($V_f$) & Pinout (Anode/Cathode)
  - **BJT Transistors**: $h_{FE} / \beta$, $V_{be}$, and Pinout (B, C, E)
  - **MOSFETs (N-Ch / P-Ch)**: $V_{th}$, Gate Capacitance ($C_g$), $R_{ds(on)}$, Pinout (G, D, S), and Body Diode $V_f$
  - **Inductors & Coils**: • Inductance (L): 200 µH .. 1000 H • DC Resistance (Rdc), Q Factor & Reactance (XL)

---

## Supported Microcontrollers

| MCU Model | Board | Specs | Status |
| :--- | :--- | :--- | :--- |
| **STM32F401** | Black Pill | 84MHz • 12-bit ADC | **Available Now** |
| **STM32F103** | Blue Pill | 72MHz • 12-bit ADC | Coming Soon |
| **RP2040** | Raspberry Pi Pico | 133MHz • 12-bit ADC | Coming Soon |
| **ESP32-S3** | Heltec v3 | 240MHz • 12-bit ADC | Coming Soon |

## Getting Started

1. **Launch Web UI**: Open [site](https://eternal-entropia.github.io/MicroTester/web/start.html) or `web/start.html` in your browser.
2. **Flash Firmware**: upload the firmware in browser to your MCU.
3. **Connect**: Connect your MCU via WebUSB and start measuring!

## Release History

beta v1:beta support f401:voltmeter with oversampling, oscil with ETS, transisntor tester(R,C,diode, BJT), PWM generator

beta v2:added multi channel oscil. and fix +-30 volt auto polarity. added 3.8mhz realtime mode for oscil (unstable). minor fix for web ui.

beta v2.1: fix pinout for component tester

beta v3: Added new calibration. fix bugs. added bugs. now component tester measures mosfet
ETS work on aliasing signals.

beta v4: added Signal generator. update design. added 3.3v voltage range for oscil and voltmeter

beta v5: added PWA and icon. added inductors in component tester. minor fix

Release v1: added Freq. responce. fix auto bias on oscilloscope. added settings and more minor fix

Release v1.1: added link in hydra fw port. ui minor fix

Release v1.2:fix capasitors. added custom oversampling in callibration.more minor fix

Release v1.3:added phase sweep(experimental). fix inductors test

Release v1.4: minor fix for capacitor

Release v1.5: added SDR (undersampling or external Polyakov mixer).  added modulator generator. more minor fixes. new function maybe unstable 

Release v1.7: LC measurement via FR sweep (Direct/Direct470/Direct8, zoom pass), unified PWM output, FR phase sync fix, clock constants (MT_*_HZ), settings reset button, pF-mode recalibration

Release v1.6: added AmMeter. Continuity Test. FFT spectrum on oscil and sdr. fix bugs

Release v1.7: LC measurement via FR sweep, FR phase sync fix

Release v1.8: Added: Overclocking F401, ETS in FR, Calculator

Lib usage in project:

usbdfu: https://github.com/devanlai/webdfu

Usage PolyForm Noncommercial License 1.0.0
