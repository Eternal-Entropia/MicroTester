#include "Adafruit_TinyUSB.h"
#include "protocol.h"
#include "oc_clock.h"
#include "adc_sampler.h"
#include "pwm_gen.h"
#include "sigma_delta_dac.h"
#include "modulator.h"
#include "comp_tester.h"
#include "freq_resp.h"
#include "sdr_rx.h"
#include "board_config.h"

bool oscMode = false; // true = oscilloscope, false = voltmeter
static bool ocToggleOn = false; // host OC toggle state for THIS session (RAM only)
static bool ocAutoStart = false; // auto-start OC at every power-on (persisted via boot mode)
static bool oc120On = false;     // running at the 120 MHz level (session)

// WebUSB object
Adafruit_USBD_WebUSB usb_web;

// PKT_OC_STATE: mode bits: bit0 = OC toggle this session, bit1 =
// auto-start at power-on, bit2 = 120 MHz level (boot-mode level if
// armed, else the running level); hz = running clock.
// Switching off clears the boot mode and resets to stock 84 MHz.
static void send_oc_state(void) {
  uint32_t hz = SystemCoreClock;
  uint8_t packet[8];
  packet[0] = PKT_OC_STATE;
  packet[1] = 5; // payload len low
  packet[2] = 0; // payload len high
  const int bm = oc_boot_mode();
  const bool lvl120 = oc120On || bm == OC_BOOT_ONCE120 || bm == OC_BOOT_ALWAYS120;
  packet[3] = (ocToggleOn ? 1 : 0) | (ocAutoStart ? 2 : 0) | (lvl120 ? 4 : 0);
  packet[4] = hz & 0xFF;
  packet[5] = (hz >> 8) & 0xFF;
  packet[6] = (hz >> 16) & 0xFF;
  packet[7] = (hz >> 24) & 0xFF;
  usb_web.write(packet, sizeof(packet));
  usb_web.flush();
}

// Forward declaration
void line_state_callback(bool connected);

bool robust_write(const uint8_t* data, uint16_t len) {
    uint16_t written = 0;
    uint32_t start = millis();
    while (written < len && usb_web.connected()) {
        int res = usb_web.write(data + written, len - written);
        if (res > 0) {
            written += res;
            start = millis(); // Reset timeout on progress
        }
        if (written < len) {
            usb_web.flush();
            #if defined(ARDUINO_ARCH_STM32)
            TinyUSB_Device_Task();
            #endif
            if (millis() - start > 100) return false; // 100ms timeout to prevent hard freeze
        }
    }
    return written == len;
}

// Push whatever is still sitting in the WebUSB TX FIFO out as its own SHORT
// USB packet before the next packet is queued. The stream auto-flushes only
// when the 64-byte FIFO fills, so a small tail can sit in the FIFO while the
// previous full-size packet is still in flight; the explicit flush() then
// silently fails and the tail later leaves TOGETHER with whatever is written
// next. The host parses packets from the start of every transferIn dispatch,
// so a merged packet lands mid-stream and is dropped by every listener.
// That froze the LC test: the ~2 KB ring waveform ends exactly on a full
// 64-byte packet boundary, its 23-byte tail merged with the following result
// packet, and PKT_COMP_RESULT never arrived at a dispatch start. Waiting here
// (typically < 1 ms) until the FIFO drains guarantees the next packet starts
// a clean USB transfer that ends on its own short packet.
static void drain_usb_tx(void) {
    uint32_t t0 = millis();
    while ((millis() - t0) < 25) {
        usb_web.flush();
        #if defined(ARDUINO_ARCH_STM32)
        TinyUSB_Device_Task();
        if (tud_vendor_write_available() >= CFG_TUD_VENDOR_TX_BUFSIZE) return; // FIFO fully drained
        #else
        return;
        #endif
    }
}

void set_board_led(bool on) {
#if defined(ARDUINO_ARCH_STM32) && MT_MCU_F103
  // BluePill PC13 LED, active low.
  pinMode(PC13, OUTPUT);
  digitalWrite(PC13, on ? LOW : HIGH);
#elif defined(ARDUINO_ARCH_STM32)
  RCC->AHB1ENR |= RCC_AHB1ENR_GPIOCEN;
  GPIOC->MODER = (GPIOC->MODER & ~(3U << (13 * 2))) | (1U << (13 * 2)); // Output mode
  GPIOC->OTYPER &= ~(1U << 13); // Push-pull
  GPIOC->OSPEEDR = (GPIOC->OSPEEDR & ~(3U << (13 * 2))) | (2U << (13 * 2)); // High speed
  if (on) {
    GPIOC->BSRR = (1U << (13 + 16)); // Set pin low (PC13 Active Low -> LED ON)
  } else {
    GPIOC->BSRR = (1U << 13);        // Set pin high (PC13 Active Low -> LED OFF)
  }
#elif defined(LED_BUILTIN)
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, on ? LOW : HIGH);
#endif
}

#if defined(ARDUINO_ARCH_STM32)
extern "C" {
  void tud_umount_cb(void) {
    line_state_callback(false);
  }
  void tud_suspend_cb(bool remote_wakeup_en) {
    (void)remote_wakeup_en;
    line_state_callback(false);
  }
}
#endif

void setup() {
#if defined(ARDUINO_ARCH_STM32)
  TinyUSB_Device_Init(0);
#endif
  TinyUSBDevice.setID(0xCAFE, 0x4321);
  TinyUSBDevice.setManufacturerDescriptor("MicroTester Team");
  // Product name follows the RUNNING clock (the boot token was already
  // consumed by SystemClock_Config), and the session toggle state is
  // initialised from it: ON only for a boot that just entered OC.
  ocToggleOn = (oc_busclk_hz() >= 90000000UL);
  oc120On = (oc_busclk_hz() >= 110000000UL);
  ocAutoStart = (oc_boot_mode() == OC_BOOT_ALWAYS96 || oc_boot_mode() == OC_BOOT_ALWAYS120);
  TinyUSBDevice.setProductDescriptor(oc120On ? "Microtester Board F401 120Mhz" : (ocToggleOn ? "Microtester Board F401 96Mhz" : "Microtester Board F401"));

  // NOTE: the app never prints to the CDC port - all I/O goes through the
  // usb_web vendor interface. MSC / HID / MIDI are switched off in
  // mt_tusb_config.h; the CDC class itself stays compiled in because the
  // Adafruit TinyUSB library declares TinyUSB_Device_Init() /
  // TinyUSB_Device_Task() through the CDC class header (pulling in
  // Adafruit_TinyUSB_API.h instead clashes with Adafruit_TinyUSB.h over the
  // linkage of the same function).
  // To restore a debug console: re-add SerialTinyUSB.begin(115200) here and
  // TinyUSB_Device_FlushCDC() in loop().

  // Initialize LED (off until USB connected)
  set_board_led(false);

  // Configure WebUSB
  usb_web.setLineStateCallback(line_state_callback);
  usb_web.begin();

  adc_sampler_init();
  pwm_gen_init();
  sigma_delta_dac_init();
  modulator_init();
  comp_tester_init();
  fr_init();
}

// ---- USB command handlers (table-dispatched from loop()) ----
// Each handler receives the raw payload; packet building and the
// instrument-stop sequences stay verbatim from the old if-else chain.
static void h_volt_start(const uint8_t* payload, uint8_t len) {
  AdcConfig cfg = {};
  cfg.pin = payload[0];
  cfg.oversample = payload[1];
  cfg.isOscilloscope = false;
  cfg.enableBias = (len >= 3) ? (payload[2] != 0) : false;
  // Optional: [rateHz_b0..3 (len>=7)] [chunk_lo, chunk_hi (len>=9)]
  // Defaults preserve legacy behavior: 10 kHz, 64 samples/packet.
  cfg.voltRateHz = 10000;
  cfg.voltChunk = 64;
  if (len >= 7) {
    cfg.voltRateHz = (uint32_t)payload[3] |
                     ((uint32_t)payload[4] << 8) |
                     ((uint32_t)payload[5] << 16) |
                     ((uint32_t)payload[6] << 24);
  }
  if (len >= 9) {
    cfg.voltChunk = (uint16_t)payload[7] | ((uint16_t)payload[8] << 8);
  }
  modulator_stop_if_adc_source();
  oscMode = false;
  adc_sampler_start(cfg);
}

static void h_volt_stop(const uint8_t* payload, uint8_t len) {
  adc_sampler_stop();
  oscMode = false;
}

static void h_volt_set_bias(const uint8_t* payload, uint8_t len) {
  adc_sampler_set_bias(payload[0] != 0);
}

static void h_get_vref(const uint8_t* payload, uint8_t len) {
  modulator_stop_if_adc_source();
  adc_sampler_stop();
  uint32_t sum = adc_sampler_measure_vrefint_sum4096();
  
  uint8_t packet[7];
  packet[0] = PKT_VREF_DATA;
  packet[1] = 4; // len low
  packet[2] = 0; // len hi
  packet[3] = sum & 0xFF;
  packet[4] = (sum >> 8) & 0xFF;
  packet[5] = (sum >> 16) & 0xFF;
  packet[6] = (sum >> 24) & 0xFF;
  usb_web.write(packet, 7);
  usb_web.flush();
}

static void h_osc_start(const uint8_t* payload, uint8_t len) {
  AdcConfig cfg = {};
  cfg.pinMask = payload[0];               // New: bitmask of active channels
  cfg.oversample = payload[1];
  cfg.rateKHz = (uint32_t)payload[2] | ((uint32_t)payload[3] << 8);
  cfg.trigEdge = payload[4];
  cfg.trigLevel = (uint16_t)payload[5] | ((uint16_t)payload[6] << 8);
  cfg.trigMode = payload[7];
  cfg.reqSamples = (uint16_t)payload[8] | ((uint16_t)payload[9] << 8);
  cfg.isOscilloscope = true;
  cfg.enableBias = (len >= 11) ? (payload[10] != 0) : true;
  cfg.bitness12 = (len >= 12) ? (payload[11] != 0) : false;
  cfg.sessionId = (len >= 13) ? payload[12] : 0;
  // Optional frame size: buckets = min/max pairs per frame, 0 = default 800
  cfg.oscBuckets = (len >= 16) ? (uint16_t)(payload[14] | (payload[15] << 8)) : 0;
  // Trigger channel (for single mode, same as pin; for multi, first set bit)
  uint8_t pin = 0;
  for (uint8_t i = 0; i < 4; i++) {
    if (cfg.pinMask & (1 << i)) { pin = i; break; }
  }
  cfg.pin = (len >= 14) ? payload[13] : pin;

  modulator_stop_if_adc_source();
  // The SDR receiver and the oscilloscope share ADC1/DMA2_Stream0/TIM2 and
  // the 52 KB RAM pool - they can never run together.
  sdr_rx_stop();
  oscMode = true;
  adc_sampler_stop();
  adc_sampler_start(cfg);
}

static void h_osc_stop(const uint8_t* payload, uint8_t len) {
  adc_sampler_stop();
  oscMode = false;
}

static void h_sig_start(const uint8_t* payload, uint8_t len) {
  PwmConfig cfg;
  cfg.pinIndex = payload[0];
  cfg.waveform = payload[1];
  cfg.frequency = (uint32_t)payload[2] | 
                  ((uint32_t)payload[3] << 8) | 
                  ((uint32_t)payload[4] << 16) | 
                  ((uint32_t)payload[5] << 24);
  cfg.dutyCycle = payload[6];
  // Optional fine duty (0.01 % units, 0..10000) in bytes 7..8; old hosts
  // that send 7 bytes keep working through the percent byte above.
  uint16_t dutyQ = (uint16_t)payload[6] * 100u;
  if (len >= 9) {
    dutyQ = (uint16_t)payload[7] | ((uint16_t)payload[8] << 8);
    if (dutyQ > 10000u) dutyQ = 10000u;
  }
  modulator_stop_if_classd();
  pwm_gen_start_q(cfg, dutyQ);
}

static void h_sig_stop(const uint8_t* payload, uint8_t len) {
  pwm_gen_stop();
}

static void h_sigma_delta_start(const uint8_t* payload, uint8_t len) {
  uint8_t pin = payload[0];
  uint8_t prescalerExp = payload[1];
  uint16_t bufLen = (uint16_t)payload[2] | ((uint16_t)payload[3] << 8);

  modulator_stop();  // same SPI1/DMA2-Stream3 + shared-pool slot
  sigma_delta_dac_prepare(pin, bufLen, prescalerExp);

  const uint8_t* bitstream = (len > 4) ? &payload[4] : NULL;
  uint16_t initialLen = (len > 4) ? (len - 4) : 0;
  if (initialLen > 0) {
    sigma_delta_dac_write_chunk(0, bitstream, initialLen);
  }
  
  if (initialLen >= bufLen) {
    sigma_delta_dac_play();
    uint8_t readyPkt[3] = { PKT_SIGMA_DELTA_READY, 0, 0 };
    usb_web.write(readyPkt, 3);
    usb_web.flush();
  }
}

static void h_sigma_delta_data(const uint8_t* payload, uint8_t len) {
  uint16_t offset = (uint16_t)payload[0] | ((uint16_t)payload[1] << 8);
  const uint8_t* data = (len > 2) ? &payload[2] : NULL;
  uint16_t chunkLen = (len > 2) ? (len - 2) : 0;
  if (chunkLen > 0) {
    sigma_delta_dac_write_chunk(offset, data, chunkLen);
  }
  
  if (offset + chunkLen >= sigma_delta_dac_get_buf_len()) {
    sigma_delta_dac_play();
    uint8_t readyPkt[3] = { PKT_SIGMA_DELTA_READY, 0, 0 };
    usb_web.write(readyPkt, 3);
    usb_web.flush();
  }
}

static void h_sigma_delta_stop(const uint8_t* payload, uint8_t len) {
  sigma_delta_dac_stop();
}

// SDR mixer on-device sine LO disabled (CMD_SIGMA_DELTA_SINE):
// the handler and its command-table entry are commented out below.
// VNA / FR Sine keeps using sigma_delta_dac_prepare_sine_sync().
// static void h_sigma_delta_sine(const uint8_t* payload, uint8_t len) {
//   // Exact sigma-delta sine (SDR mixer LO): replaces the PWM square of
//   // CMD_SIG_START on the mixer -- any requested frequency is realized
//   // within 0.005 Hz, no timer staircase. The bitstream is generated
//   // on-device (seeded warm-up), so the command takes ~20 ms for a 12 KB
//   // ring before playback starts.
//   pwm_gen_stop();       // never two LOs at once
//   modulator_stop();     // same SPI1/DMA2-Stream3 + shared-pool slot
//   sigma_delta_dac_stop();
//   uint32_t sineHz = (uint32_t)payload[1] |
//                     ((uint32_t)payload[2] << 8) |
//                     ((uint32_t)payload[3] << 16) |
//                     ((uint32_t)payload[4] << 24);
//   sigma_delta_dac_play_sine(payload[0], sineHz, 12288);
//   // reply with the really programmed frequency (still the same command
//   // framing the USB CDC carries as plain bytes: [type][len(2)][payload])
//   const uint32_t af = sigma_delta_dac_get_actual_freq();
//   const uint8_t sinePkt[7] = { PKT_SIGMA_DELTA_FREQ, 4, 0,
//                               (uint8_t)(af & 0xFF), (uint8_t)((af >> 8) & 0xFF),
//                               (uint8_t)((af >> 16) & 0xFF), (uint8_t)((af >> 24) & 0xFF) };
//   usb_web.write(sinePkt, 7);
//   usb_web.flush();
// }

static void h_comp_test(const uint8_t* payload, uint8_t len) {
  modulator_stop();
  adc_sampler_stop();
  // The FR analyser drives its sine onto PA7 - that is probe 1's ADC pin,
  // so a running sweep has to go before the component test starts.
  fr_stop();
  oscMode = false;
  uint8_t mode = 0;
  if (len >= 1) mode = payload[0];
  // Optional oversampling payload: [mode, ovLo, ovHi] (128..1024, backward compatible)
  uint16_t compOversample = 128;
  if (len >= 3) compOversample = (uint16_t)payload[1] | ((uint16_t)payload[2] << 8);
  // Optional component-type target byte (payload[3], old hosts omit it -> Auto)
  uint8_t compTarget = COMP_TARGET_AUTO;
  if (len >= 4) compTarget = payload[3];
  comp_tester_start(mode, compOversample, compTarget);
}

static void h_comp_stop(const uint8_t* payload, uint8_t len) {
  comp_tester_stop();
}

static void h_comp_set_cal(const uint8_t* payload, uint8_t len) {
  uint16_t vdda_mv = (uint16_t)payload[0] | ((uint16_t)payload[1] << 8);
  uint16_t rl[3];
  rl[0] = (uint16_t)payload[2] | ((uint16_t)payload[3] << 8);
  rl[1] = (uint16_t)payload[4] | ((uint16_t)payload[5] << 8);
  rl[2] = (uint16_t)payload[6] | ((uint16_t)payload[7] << 8);
  uint32_t rh[3];
  rh[0] = (uint32_t)payload[8] | ((uint32_t)payload[9] << 8) | ((uint32_t)payload[10] << 16) | ((uint32_t)payload[11] << 24);
  rh[1] = (uint32_t)payload[12] | ((uint32_t)payload[13] << 8) | ((uint32_t)payload[14] << 16) | ((uint32_t)payload[15] << 24);
  rh[2] = (uint32_t)payload[16] | ((uint32_t)payload[17] << 8) | ((uint32_t)payload[18] << 16) | ((uint32_t)payload[19] << 24);
  // Optional ESR zero calibration (loop switch+lead resistance, 0.01 ohm units)
  uint16_t esr_zero_x100 = 0;
  if (len >= 22) {
    esr_zero_x100 = (uint16_t)payload[20] | ((uint16_t)payload[21] << 8);
  }
  comp_tester_set_cal(vdda_mv, rl, rh, esr_zero_x100);
}

static void h_fr_start(const uint8_t* payload, uint8_t len) {
  adc_sampler_stop();
  pwm_gen_stop();
  sigma_delta_dac_stop();
  comp_tester_stop();
  modulator_stop();
  oscMode = false;
  uint32_t limitHz = (len >= 6) ? ((uint32_t)payload[2] |
                      ((uint32_t)payload[3] << 8) |
                      ((uint32_t)payload[4] << 16) |
                      ((uint32_t)payload[5] << 24)) : fr_max_freq_hz();
  uint8_t oversample = (len >= 7) ? payload[6] : 16;
  // Optional TP-direct probe pair (len>=9): [tpOutProbe][tpInProbe].
  // Absent/short payloads keep the legacy TP2 -> TP1 defaults.
  uint8_t tpOut = (len >= 9) ? payload[7] : 1;
  uint8_t tpIn = (len >= 9) ? payload[8] : 0;
  // Optional ETS opt-in (len>=10): payload[9] != 0 enables the
  // phase-binned ETS path for Direct modes up to FR_ETS_MAX_HZ.
  // Absent on legacy hosts / component-tester LC sweeps -> ETS off.
  uint8_t ets = (len >= 10) ? payload[9] : 0;
  // Optional VNA generator selector (len>=11): payload[10] is the FR
  // mode whose drive generator VNA mode should reuse (default Sine).
  uint8_t vnaGen = (len >= 11) ? payload[10] : FR_MODE_SINE;
  fr_start(payload[0], payload[1], limitHz, oversample, tpOut, tpIn, ets, vnaGen);
}

static void h_comp_lc_scan(const uint8_t* payload, uint8_t len) {
  // LC pair scan: find the probe pair with active (DC) resistance
  // (tank coil DCR) so the host can run the FR Direct sweep between
  // whichever probes the tank is actually wired across.
  modulator_stop_if_adc_source();
  adc_sampler_stop();
  pwm_gen_stop();
  sigma_delta_dac_stop();
  fr_stop();
  comp_tester_stop();
  modulator_stop();
  oscMode = false;
  uint8_t drive = 1, sense = 0;
  uint32_t rdcX100 = 0xFFFFFFFFUL;
  uint32_t pairR[3] = {0xFFFFFFFFUL, 0xFFFFFFFFUL, 0xFFFFFFFFUL};
  bool found = comp_tester_find_lc_pair(&drive, &sense, &rdcX100, pairR);
  uint8_t packet[22];
  packet[0] = PKT_COMP_LC_PAIR;
  packet[1] = 19; // payload len
  packet[2] = 0;
  packet[3] = found ? 1 : 0;
  packet[4] = drive;
  packet[5] = sense;
  packet[6] = rdcX100 & 0xFF;
  packet[7] = (rdcX100 >> 8) & 0xFF;
  packet[8] = (rdcX100 >> 16) & 0xFF;
  packet[9] = (rdcX100 >> 24) & 0xFF;
  for (int i = 0; i < 3; i++) {
    packet[10 + i * 4] = pairR[i] & 0xFF;
    packet[11 + i * 4] = (pairR[i] >> 8) & 0xFF;
    packet[12 + i * 4] = (pairR[i] >> 16) & 0xFF;
    packet[13 + i * 4] = (pairR[i] >> 24) & 0xFF;
  }
  usb_web.write(packet, sizeof(packet));
  usb_web.flush();
}

static void h_fr_step(const uint8_t* payload, uint8_t len) {
  uint32_t freq = (uint32_t)payload[0] |
                  ((uint32_t)payload[1] << 8) |
                  ((uint32_t)payload[2] << 16) |
                  ((uint32_t)payload[3] << 24);
  uint8_t mode = payload[4]; // outer guard is len >= 5, so payload[4] is always valid
  uint32_t value = 0;
  int16_t phase_cdeg = 0;
  bool ok = fr_measure_point(freq, mode, &value, &phase_cdeg);

  uint8_t packet[18];
  packet[0] = PKT_FR_DATA;
  packet[1] = 15; // 15 payload bytes
  packet[2] = 0;
  packet[3] = freq & 0xFF;
  packet[4] = (freq >> 8) & 0xFF;
  packet[5] = (freq >> 16) & 0xFF;
  packet[6] = (freq >> 24) & 0xFF;
  packet[7] = ok ? mode : 0xFF;
  packet[8] = value & 0xFF;
  packet[9] = (value >> 8) & 0xFF;
  packet[10] = (value >> 16) & 0xFF;
  packet[11] = (value >> 24) & 0xFF;
  packet[12] = fr_last_n & 0xFF;
  packet[13] = (fr_last_n >> 8) & 0xFF;
  packet[14] = fr_last_rate_khz & 0xFF;
  packet[15] = (fr_last_rate_khz >> 8) & 0xFF;
  packet[16] = phase_cdeg & 0xFF;
  packet[17] = (phase_cdeg >> 8) & 0xFF;
  usb_web.write(packet, 18);
  usb_web.flush();
}

static void h_fr_stop(const uint8_t* payload, uint8_t len) {
  fr_stop();
}

static void h_oc_get(const uint8_t* payload, uint8_t len) {
  send_oc_state();
}

static void h_oc_set(const uint8_t* payload, uint8_t len) {
  if (payload[0] == 1) {
    // Enable now: arm ONCE or ALWAYS at the requested level
    // (96 when lvl120 byte absent/0, 120 when 1), then reset.
    bool autoStart = (len >= 2 && payload[1] != 0);
    bool lvl120 = (len >= 3 && payload[2] != 0);
    ocToggleOn = true;
    ocAutoStart = autoStart;
    oc120On = lvl120;
    oc_set_boot_mode(autoStart ? (lvl120 ? OC_BOOT_ALWAYS120 : OC_BOOT_ALWAYS96)
                               : (lvl120 ? OC_BOOT_ONCE120 : OC_BOOT_ONCE96));
    usb_web.flush();
    delay(20);
    NVIC_SystemReset();
  } else if (payload[0] == 2) {
    // Preference only: no reset, no clock change. Takes effect at
    // the next power-on/reset.
    ocAutoStart = (len >= 2 && payload[1] != 0);
    bool lvl120 = (len >= 3) ? (payload[2] != 0) : oc120On;
    oc_set_boot_mode(ocAutoStart ? (lvl120 ? OC_BOOT_ALWAYS120 : OC_BOOT_ALWAYS96)
                                 : OC_BOOT_STOCK);
    send_oc_state();
  } else {
    // Disable: clear to STOCK and reset, so the board comes back at
    // 84 MHz immediately.
    ocToggleOn = false;
    ocAutoStart = false;
    oc_set_boot_mode(OC_BOOT_STOCK);
    usb_web.flush();
    delay(20);
    NVIC_SystemReset();
  }
}

static void h_sdr_start(const uint8_t* payload, uint8_t len) {
  // SDR: stops every other streaming mode (same TIM2/DMA2/ADC1 resources)
  adc_sampler_stop();
  pwm_gen_stop();
  sigma_delta_dac_stop();
  comp_tester_stop();
  fr_stop();
  modulator_stop();
  oscMode = false;
  uint16_t fsKHz = (len >= 2) ? ((uint16_t)payload[0] | ((uint16_t)payload[1] << 8)) : 1000;
  uint8_t wfFps = (len >= 3) ? payload[2] : 10;
  uint8_t pinIdx = (len >= 4) ? payload[3] : 0;
  uint8_t adcBits = (len >= 5) ? payload[4] : 8;
  // mode (optional): bit0 = complex DDC (spectrum analyzer), bits1-2 = CIC R code
  uint8_t modeBits = (len >= 6) ? payload[5] : 0;
  sdr_rx_start(fsKHz, wfFps, pinIdx, adcBits, modeBits);
}

static void h_sdr_stop(const uint8_t* payload, uint8_t len) {
  sdr_rx_stop();
}

static void h_sdr_snap(const uint8_t* payload, uint8_t len) {
  sdr_rx_snap();
}

static void h_sdr_tune(const uint8_t* payload, uint8_t len) {
  uint32_t fListen = (uint32_t)payload[0] |
                     ((uint32_t)payload[1] << 8) |
                     ((uint32_t)payload[2] << 16) |
                     ((uint32_t)payload[3] << 24);
  // Low-IF offset in Hz (default 8000; 0 = zero-IF direct conversion)
  uint16_t if0Hz = (len >= 6) ? ((uint16_t)payload[4] | ((uint16_t)payload[5] << 8)) : 8000;
  sdr_rx_tune(fListen, if0Hz);
}

static void h_mod_config(const uint8_t* payload, uint8_t len) {
  ModConfig mc;
  mc.mode = payload[0];
  mc.sideband = payload[1];
  mc.source = payload[2];
  mc.outPin = payload[3];
  mc.adcPin = payload[4];
  mc.prescalerExp = payload[5];
  mc.normalizeOn = payload[6];
  mc.biasOn = payload[7];
  mc.carrierInc = (uint32_t)payload[8] |
                  ((uint32_t)payload[9] << 8) |
                  ((uint32_t)payload[10] << 16) |
                  ((uint32_t)payload[11] << 24);
  mc.modInc = (uint32_t)payload[12] |
              ((uint32_t)payload[13] << 8) |
              ((uint32_t)payload[14] << 16) |
              ((uint32_t)payload[15] << 24);
  mc.depthQ15 = (uint16_t)payload[16] | ((uint16_t)payload[17] << 8);
  mc.devInc = (uint32_t)payload[18] |
              ((uint32_t)payload[19] << 8) |
              ((uint32_t)payload[20] << 16) |
              ((uint32_t)payload[21] << 24);
  mc.ssbLevelQ15 = (uint16_t)payload[22] | ((uint16_t)payload[23] << 8);
  mc.gainQ8 = (uint16_t)payload[24] | ((uint16_t)payload[25] << 8);
  mc.offsetQ7 = (int8_t)payload[26];
  mc.normTargetPct = payload[27];
  mc.classDCarrierHz = (uint32_t)payload[28] |
                       ((uint32_t)payload[29] << 8) |
                       ((uint32_t)payload[30] << 16) |
                       ((uint32_t)payload[31] << 24);
  modulator_apply(&mc);
}

static void h_mod_audio_data(const uint8_t* payload, uint8_t len) {
  // Browser-encoded int8 PCM at MOD_FS - feed the MOD_SRC_USB ring.
  modulator_audio_write(payload, len);
}

static void h_mod_start(const uint8_t* payload, uint8_t len) {
  // Same exclusivity model as SDR/FR: shared SPI/DMA/TIM resources.
  pwm_gen_stop();
  sigma_delta_dac_stop();
  comp_tester_stop();
  fr_stop();
  sdr_rx_stop();
  if (modulator_source_is_adc() || modulator_source_is_usb()) {
    adc_sampler_stop();
    oscMode = false;
  }
  modulator_start();
}

static void h_mod_stop(const uint8_t* payload, uint8_t len) {
  modulator_stop();
}

// Sorted by opcode for a linear/binary search; minLen is the old
// per-branch `len >= N` guard, now checked centrally in dispatchCmd().
struct CmdEntry { uint8_t cmd; uint8_t minLen; void (*fn)(const uint8_t*, uint8_t); };
static const CmdEntry kCmdTable[] = {
  {0x10, 2, &h_volt_start}, // CMD_VOLT_START
  {0x11, 0, &h_volt_stop}, // CMD_VOLT_STOP
  {0x12, 10, &h_osc_start}, // CMD_OSC_START
  {0x13, 0, &h_osc_stop}, // CMD_OSC_STOP
  {0x14, 1, &h_volt_set_bias}, // CMD_VOLT_SET_BIAS
  {0x20, 0, &h_get_vref}, // CMD_GET_VREF
  {0x30, 7, &h_sig_start}, // CMD_SIG_START
  {0x31, 0, &h_sig_stop}, // CMD_SIG_STOP
  {0x32, 4, &h_sigma_delta_start}, // CMD_SIGMA_DELTA_START
  {0x33, 0, &h_sigma_delta_stop}, // CMD_SIGMA_DELTA_STOP
  {0x34, 2, &h_sigma_delta_data}, // CMD_SIGMA_DELTA_DATA
  // {0x36, 5, &h_sigma_delta_sine}, // CMD_SIGMA_DELTA_SINE (SDR LO disabled; VNA uses FR path)
  {0x50, 0, &h_comp_test}, // CMD_COMP_TEST
  {0x51, 0, &h_comp_stop}, // CMD_COMP_STOP
  {0x52, 20, &h_comp_set_cal}, // CMD_COMP_SET_CAL
  {0x53, 0, &h_comp_lc_scan}, // CMD_COMP_LC_SCAN
  {0x60, 2, &h_fr_start}, // CMD_FR_START
  {0x61, 5, &h_fr_step}, // CMD_FR_STEP
  {0x62, 0, &h_fr_stop}, // CMD_FR_STOP
  {0x70, 1, &h_sdr_start}, // CMD_SDR_START
  {0x71, 0, &h_sdr_stop}, // CMD_SDR_STOP
  {0x72, 4, &h_sdr_tune}, // CMD_SDR_TUNE
  {0x73, 0, &h_sdr_snap}, // CMD_SDR_SNAP
  {0x80, 0, &h_mod_start}, // CMD_MOD_START
  {0x81, 0, &h_mod_stop}, // CMD_MOD_STOP
  {0x82, 32, &h_mod_config}, // CMD_MOD_CONFIG
  {0x83, 1, &h_mod_audio_data}, // CMD_MOD_AUDIO_DATA
  {0x90, 1, &h_oc_set}, // CMD_OC_SET
  {0x91, 0, &h_oc_get}, // CMD_OC_GET
};

static void dispatchCmd(uint8_t cmd, const uint8_t* payload, uint8_t len) {
  for (const CmdEntry& e : kCmdTable) {
    if (e.cmd != cmd) continue;
    if (len >= e.minLen) e.fn(payload, len);
    return;
  }
}

void loop() {
#if defined(ARDUINO_ARCH_STM32)
  TinyUSB_Device_Task();
#endif

  // Track USB connection state transitions independently
  static bool wasConnected = false;
  bool isConn = usb_web.connected();
  if (wasConnected && !isConn) {
    line_state_callback(false);
  } else if (!wasConnected && isConn) {
    line_state_callback(true);
  }
  wasConnected = isConn;

  // 1. Check for incoming WebUSB commands
  if (usb_web.available() >= 2) {
    uint8_t cmd = usb_web.read();
    uint8_t len = usb_web.read();

    // Large enough for a full CMD_MOD_AUDIO_DATA block (uint8 length <= 255).
    uint8_t payload[256];
    uint8_t bytesRead = 0;
    uint32_t t0 = millis();
    while (bytesRead < len && (millis() - t0 < 50)) {
      if (usb_web.available()) {
        payload[bytesRead++] = usb_web.read();
      }
    }
    if (bytesRead < len) {
      return;
    }

    dispatchCmd(cmd, payload, len);
  }

  // 2. Run Sampler Loops
  comp_tester_loop();

  // 2.5 SDR receiver streaming (no-op when inactive)
  sdr_rx_loop();

  // 3.5 Check if ADC sampler has data available
  if (oscMode) {
    uint8_t* framePtr;
    uint16_t frameLen;
    if (adc_osc_process_frame(&framePtr, &frameLen)) {
      if (usb_web.connected()) {
        // Frame payload layout: [sessionId][chMask][data...]
        // chMask lets host know which channels are present (0 when single-chan ETS).
        uint8_t chMask = adc_sampler_get_channel_mask();
        uint16_t totalLen = frameLen + 2;
        uint8_t header[3];
        header[0] = PKT_OSCILLOSCOPE_DATA;
        header[1] = totalLen & 0xFF;
        header[2] = (totalLen >> 8) & 0xFF;
        uint8_t meta[2];
        meta[0] = adc_sampler_get_session_id();
        meta[1] = chMask;

        if (robust_write(header, 3) && robust_write(meta, 2) && robust_write(framePtr, frameLen)) {
          usb_web.flush();
        }
      }
    }
  } else if (!(modulator_is_running() && modulator_source_is_adc())) {
    uint8_t* streamPtr;
    int streamCount = adc_sampler_get_available(&streamPtr);
    if (streamCount > 0) {
      if (usb_web.connected()) {
        uint16_t payloadSize = streamCount; 
        uint8_t header[3];
        header[0] = PKT_VOLTMETER_DATA;
        header[1] = payloadSize & 0xFF;
        header[2] = (payloadSize >> 8) & 0xFF;

        if (robust_write(header, 3) && robust_write(streamPtr, payloadSize)) {
          usb_web.flush();
        }
      }
      adc_sampler_consume(streamCount);
    }
  }


  // 5. Check if Component Tester is done
  if (comp_tester_is_done()) {
    if (usb_web.connected()) {
      // ESR table first so the host caches it before the result is displayed
      uint8_t tablePkt[48];
      uint8_t tableLen = 0;
      if (comp_tester_get_esr_table_packet(tablePkt + 3, sizeof(tablePkt) - 3, &tableLen)) {
        tablePkt[0] = PKT_COMP_ESR_TABLE;
        tablePkt[1] = tableLen;
        tablePkt[2] = 0;
        usb_web.write(tablePkt, 3 + tableLen);
        usb_web.flush();
        drain_usb_tx(); // never let the result share a USB frame with the table tail
      }
      CompResult result = comp_tester_get_result();
      uint8_t packet[32];
      packet[0] = PKT_COMP_RESULT;
      packet[1] = sizeof(CompResult);
      packet[2] = 0;
      memcpy(&packet[3], &result, sizeof(CompResult));
      usb_web.write(packet, 3 + sizeof(CompResult));
      usb_web.flush();
    } else {
      comp_tester_get_result(); // clear flag
    }
  }
}

void line_state_callback(bool connected) {
  // Always stop all generators on connect AND disconnect for a clean state
  adc_sampler_stop();
  pwm_gen_stop();
  sigma_delta_dac_stop();
  modulator_stop();
  comp_tester_stop();
  fr_stop();
  sdr_rx_stop();
  oscMode = false;

  if (connected) {
    set_board_led(true); // USB connected -> LED ON
  } else {
    set_board_led(false); // USB disconnected -> LED OFF
  }
}

