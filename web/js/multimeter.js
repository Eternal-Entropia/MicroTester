// Multimeter Logic & Signal Processing for MicroTester
// Two independent selectors:
//   mode     'dc' | 'ac'  - DC value or AC RMS
//   function 'v'  | 'a'   - voltage or current through a shunt
// Protocol constants (CMD_VOLT_START, CMD_VOLT_STOP, PKT_VOLTMETER_DATA) defined in usb_protocol.js

// Device config state — global so app.js can set mode
window.voltConfig = {
    running: false,
    // NOTE: the per-channel zero offset lives in window.Calibration.zeroOffsets[]
    // and is already applied inside Calibration.calculateVolts(). The old
    // 'microtester_volt_zero_offset' localStorage key was read here but never
    // written, so this field was always 0 - and adding it on top of
    // calculateVolts() would have applied the correction twice.
    gainRatio: 11.0,      // Vin = Vadc * 11.0 (100k / 10k Divider, PB9 Hi-Z)
    dividerOff: 11.0,     // ratio when the bias pin is Hi-Z
    dividerOn: 21.0,      // ratio when the bias pin is driven
    vzOn: 0,             // ADC-pin zero with bias on (V); only for range overrides
    rangeOverride: false, // true for the ±300V range: use the selected ratio
                          // instead of the 11x/21x calibration slots

    vRef: 3.3,
    adcRes: 4096,       // 12-bit ADC
    mode: 'dc',         // 'dc' | 'ac'  (DC value or AC RMS)
    function: 'v',      // 'v' (voltage) | 'a' (current through a shunt)
    biasEnabled: false,  // PB9 bias state (Hi-Z)
    lastRawVin: 0.0,    // Uncalibrated Vin for zero offset calibration
    channel: 0,         // Currently selected channel
    rateHz: 10000,       // ADC sampling rate in Hz (firmware default 10 kHz)
    acChunk: 64,         // Max samples per USB packet (firmware default 64)

    // --- Ammeter ---
    shuntOhms: 1.0,       // Selected shunt resistance (ohm)
    savedRangeIndex: null, // Index of the voltage range to restore when leaving the current mode

    // --- Diode / continuity test ---
    diodeTestActive: false, // true while the diode test drives the bias itself
    savedOversample: null,  // the user's oversampling, restored after the test
    buzzer: true            // continuity beep
};

// Alias for convenience
let voltConfig = window.voltConfig;

// Shunt presets for the ammeter (ohm). The current is I = V_shunt / R_shunt,
// the shunt voltage is measured 1:1 at the ADC pin.
const SHUNT_PRESETS = [0.1, 0.5, 1, 3.3, 5, 10, 50, 100, 500, 1000];
const SHUNT_STORAGE_KEY = 'microtester_shunt';

function shuntMatchesPreset(ohms) {
    return SHUNT_PRESETS.some(p => Math.abs(p - ohms) < 1e-9);
}

// Selected shunt resistance in ohm.
// This lives at file scope on purpose: the signal processing below
// (processVoltmeterData) needs it, and that function is outside the
// DOMContentLoaded handler - a helper declared inside the handler would not
// be reachable from there (ReferenceError -> the readout would stay empty).
function readShuntOhms() {
    const sel = document.getElementById('cfgVoltShunt');
    const custom = document.getElementById('cfgVoltShuntCustom');
    let r = voltConfig.shuntOhms;
    if (sel && sel.value === 'custom') {
        const v = parseFloat(custom ? custom.value : NaN);
        if (isFinite(v) && v > 0) r = v;
    } else if (sel) {
        const v = parseFloat(sel.value);
        if (isFinite(v) && v > 0) r = v;
    }
    if (!isFinite(r) || r <= 0) r = 1.0;
    voltConfig.shuntOhms = r;
    return r;
}

// Restore the last used shunt
try {
    const saved = parseFloat(localStorage.getItem(SHUNT_STORAGE_KEY));
    if (isFinite(saved) && saved > 0) voltConfig.shuntOhms = saved;
} catch (e) { /* storage unavailable - keep the default */ }

// UI Elements
const uiVoltValue = document.getElementById('voltValue');
const uiVoltRawAdc = document.getElementById('voltRawAdc');
const uiVoltAdcMv = document.getElementById('voltAdcMv');

// Initialization
document.addEventListener('DOMContentLoaded', () => {

    const btnStartStop = document.getElementById('btnStartStop');
    const btnZeroCalib = document.getElementById('btnZeroCalib');
    const zeroOffsetBadge = document.getElementById('zeroOffsetBadge');
    const zeroOffsetVal = document.getElementById('zeroOffsetVal');
    const btnResetZero = document.getElementById('btnResetZero');

    const btnVoltCalibTab = document.getElementById('btnVoltCalibTab');
    const voltZeroBadgeTab = document.getElementById('voltZeroBadgeTab');
    const voltZeroValTab = document.getElementById('voltZeroValTab');
    const btnVoltResetTab = document.getElementById('btnVoltResetTab');

    function updateZeroBadge() {
        if (!window.Calibration) return;
        const offset = voltConfig.biasEnabled
            ? (window.Calibration.biasOffsets[voltConfig.channel] || 0.0)
            : (window.Calibration.zeroOffsets[voltConfig.channel] || 0.0);
        const hasOffset = Math.abs(offset) > 0.0001;
        const txt = (offset >= 0 ? '+' : '') + offset.toFixed(3) + ' V';

        if (zeroOffsetBadge && zeroOffsetVal) {
            if (hasOffset) {
                zeroOffsetVal.innerText = txt;
                zeroOffsetBadge.style.display = 'inline-flex';
            } else {
                zeroOffsetBadge.style.display = 'none';
            }
        }
        if (voltZeroBadgeTab && voltZeroValTab) {
            if (hasOffset) {
                voltZeroValTab.innerText = txt;
                voltZeroBadgeTab.style.display = 'inline-flex';
            } else {
                voltZeroBadgeTab.style.display = 'none';
            }
        }
    }

    const doCalibZero = () => {
        if (!window.Calibration) return;
        window.Calibration.calibrateZero(voltConfig.biasEnabled, voltConfig.channel, voltConfig.lastRawVin);
        updateZeroBadge();
    };

    const doResetZero = (e) => {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        if (!window.Calibration) return;
        window.Calibration.resetZero(voltConfig.biasEnabled, voltConfig.channel);
        updateZeroBadge();
    };

    if (btnZeroCalib) btnZeroCalib.addEventListener('click', doCalibZero);
    if (btnVoltCalibTab) btnVoltCalibTab.addEventListener('click', doCalibZero);
    if (btnResetZero) btnResetZero.addEventListener('click', doResetZero);
    if (btnVoltResetTab) btnVoltResetTab.addEventListener('click', doResetZero);

    // Call updateZeroBadge occasionally to sync with shared Calibration
    setInterval(updateZeroBadge, 1000);
    updateZeroBadge();

    // Start button stays clickable: no device -> opens the USB picker and
    // switches straight into the mode (same UX as the FR sweep).
    // --- Voltage Range Preset ---
    const cfgVoltRange = document.getElementById('cfgVoltRange');
    function applySelectedRange() {
        if (!cfgVoltRange) return;
        // Resolve the active option by index, but fall back to a value match:
        // the two are kept in sync explicitly below, yet a select whose value
        // was set programmatically must never read a stale option.
        let sel = cfgVoltRange.options[cfgVoltRange.selectedIndex];
        if (!sel || (cfgVoltRange.value && sel.value !== cfgVoltRange.value)) {
            sel = cfgVoltRange.options.find(o => o.value === cfgVoltRange.value) || sel;
        }
        if (!sel) return;
        const gainRatio = parseFloat(sel.getAttribute('data-divider')) || 1.0;
        const dividerOn = parseFloat(sel.getAttribute('data-divider-on')) || gainRatio;
        const vzOn = parseFloat(sel.getAttribute('data-vz-on')) || 0;
        const baseOffset = parseFloat(sel.getAttribute('data-baseoffset')) || 0.0;
        const biasEnabled = sel.getAttribute('data-bias') === 'true';
        const autoPolarity = sel.getAttribute('data-autopolarity') === 'true';
        const rangeOverride = sel.getAttribute('data-rangeoverride') === 'true';
        const maxV = sel.getAttribute('data-label') || sel.value;

        // Update info labels
        const voltMaxInput = document.getElementById('voltMaxInput');
        const voltDivRatio = document.getElementById('voltDivRatio');
        const voltDivRatioInfo = document.getElementById('voltDivRatioInfo');
        if (voltMaxInput) voltMaxInput.innerText = maxV + 'V';
        if (voltDivRatio) voltDivRatio.innerText = gainRatio.toFixed(1) + 'x';
        if (voltDivRatioInfo) voltDivRatioInfo.innerText = gainRatio.toFixed(1) + 'x';

        // Apply configuration
        voltConfig.divider = gainRatio;
        voltConfig.gainRatio = gainRatio;
        voltConfig.dividerOff = gainRatio;
        voltConfig.dividerOn = dividerOn;
        voltConfig.vzOn = vzOn;
        voltConfig.rangeOverride = rangeOverride;
        voltConfig.biasEnabled = biasEnabled;
        voltConfig.autoPolarity = autoPolarity;

        // The diode test keeps the bias switched ON, so the calibration must
        // match that state - otherwise the readout would jump between two
        // completely different scales.
        if (voltConfig.function === 'd') {
            voltConfig.gainRatio = 21.0;
            voltConfig.biasEnabled = true;
            voltConfig.rangeOverride = false; // diode always uses the 11x/21x calibration
        }
    }

    if (cfgVoltRange) {
        cfgVoltRange.addEventListener('change', () => {
            applySelectedRange();
            reapplyIfRunning();
        });
        applySelectedRange(); // Set initial range configuration
    }

    // --- Ammeter: shunt selection ---
    const cfgVoltShunt = document.getElementById('cfgVoltShunt');
    const cfgVoltShuntCustom = document.getElementById('cfgVoltShuntCustom');

    function applyShuntToUi() {
        const r = voltConfig.shuntOhms;
        if (cfgVoltShunt) {
            // An explicit "custom" choice must survive: only snap back to a
            // preset when the user has not picked the custom entry.
            if (cfgVoltShunt.value !== 'custom') {
                cfgVoltShunt.value = shuntMatchesPreset(r) ? String(r) : 'custom';
            }
        }
        if (cfgVoltShuntCustom) {
            cfgVoltShuntCustom.value = r;
        }
        const customField = document.getElementById('cfgVoltShuntCustomField');
        if (customField) {
            customField.style.display = (cfgVoltShunt && cfgVoltShunt.value === 'custom') ? '' : 'none';
        }
    }

    function storeShunt() {
        const r = readShuntOhms();
        voltConfig.shuntOhms = r;
        try {
            localStorage.setItem(SHUNT_STORAGE_KEY, String(r));
        } catch (e) { /* storage unavailable - selection stays session-only */ }
    }

    if (cfgVoltShunt) {
        cfgVoltShunt.addEventListener('change', () => {
            if (cfgVoltShunt.value === 'custom') {
                // Reveal the custom entry. The value is taken over as soon as
                // the user enters one - storing it here would immediately snap
                // the selection back to the matching preset.
                const customField = document.getElementById('cfgVoltShuntCustomField');
                if (customField) customField.style.display = '';
                if (cfgVoltShuntCustom) {
                    cfgVoltShuntCustom.focus();
                    cfgVoltShuntCustom.select();
                }
                return;
            }
            storeShunt();
            applyShuntToUi();
        });
    }
    if (cfgVoltShuntCustom) {
        cfgVoltShuntCustom.addEventListener('change', () => {
            storeShunt();
            applyShuntToUi();
        });
        // Live feedback while typing (the value is persisted on 'change').
        cfgVoltShuntCustom.addEventListener('input', () => {
            const v = parseFloat(cfgVoltShuntCustom.value);
            if (isFinite(v) && v > 0) voltConfig.shuntOhms = v;
        });
    }
    applyShuntToUi();

    // --- Diode / continuity test ---
    // Simple and single phase: the bias of the selected channel is switched ON
    // and stays on, the probe voltage is read with the 21x calibration and the
    // verdict follows from that voltage (plus the test current through the
    // probe's 1 MOhm).
    const cfgVoltBuzzer = document.getElementById('cfgVoltBuzzer');
    if (cfgVoltBuzzer) {
        cfgVoltBuzzer.checked = voltConfig.buzzer !== false;
        cfgVoltBuzzer.addEventListener('change', () => {
            voltConfig.buzzer = cfgVoltBuzzer.checked;
        });
    }

    // --- Mode handling: DC/AC (what is averaged) and V/A/D (the function) ---
    // app.js only flips the toggles; everything that depends on the state
    // (cards, shunt fields, input range) is handled here.
    function applyMode() {
        const mode = voltConfig.mode;        // 'dc' | 'ac'
        const fn = voltConfig.function;      // 'v' | 'a' | 'd'
        const isAmp = (fn === 'a');
        const isDio = (fn === 'd');
        const isAc = (mode === 'ac') && !isDio;

        // The AC card shows the voltage metrics - in the current mode the
        // current card carries the corresponding values instead.
        const acCard = document.getElementById('voltAcMetricsCard');
        if (acCard) acCard.style.display = (isAc && !isAmp) ? 'block' : 'none';

        const curCard = document.getElementById('voltCurrentCard');
        if (curCard) curCard.style.display = isAmp ? 'block' : 'none';

        const dioCard = document.getElementById('voltDiodeCard');
        if (dioCard) dioCard.style.display = isDio ? 'block' : 'none';

        const shuntField = document.getElementById('cfgVoltShuntField');
        if (shuntField) shuntField.style.display = isAmp ? '' : 'none';
        if (!isAmp) {
            const customField = document.getElementById('cfgVoltShuntCustomField');
            if (customField) customField.style.display = 'none';
        } else {
            applyShuntToUi();
        }

        const buzzerField = document.getElementById('cfgVoltBuzzerField');
        if (buzzerField) buzzerField.style.display = isDio ? '' : 'none';

        // The diode test drives the bias itself - the auto-polarity must not
        // fight it (and must be off before the next frame arrives).
        const wasDio = voltConfig.diodeTestActive;
        voltConfig.diodeTestActive = isDio;
        if (isDio && !wasDio) {
            // switch the bias on once and leave it on
            if (microTester.device) microTester.sendCommand(CMD_VOLT_SET_BIAS, new Uint8Array([1]));
        } else if (!isDio && wasDio) {
            // back to the normal (Hi-Z) state for the voltage modes
            if (microTester.device) microTester.sendCommand(CMD_VOLT_SET_BIAS, new Uint8Array([0]));
        }
        diodeBeepStop();

        // The continuity test has to react fast, so it averages only 4^4
        // samples (256 -> 26 ms at 10 kHz) instead of the 410 ms of the
        // default +6 bits. The user's own setting is restored on the way back.
        const cfgOversample = document.getElementById('cfgVoltOversampling');
        if (cfgOversample) {
            if (isDio && !wasDio) {
                voltConfig.savedOversample = cfgOversample.value;
                cfgOversample.value = '4';
            } else if (!isDio && wasDio && voltConfig.savedOversample !== null) {
                cfgOversample.value = voltConfig.savedOversample;
                voltConfig.savedOversample = null;
            }
        }
        // The continuity test forces its own oversampling -> the window hint
        // under the ADC rate has to follow.
        updateRateHint();

        // The diode test uses both bias states, so the DC/AC toggle and the
        // input range do not apply to it.
        const modeToggle = document.getElementById('modeToggle');
        if (modeToggle) {
            modeToggle.style.opacity = isDio ? '0.35' : '1';
            modeToggle.style.pointerEvents = isDio ? 'none' : '';
        }

        // The ADC rate applies to every mode (it sets the sample rate of the
        // whole stream and therefore the speed of the software oversampling
        // window); only the packet chunk stays AC-only.
        const chunkField = document.getElementById('cfgVoltAcChunkField');
        if (chunkField) chunkField.style.display = isAc ? '' : 'none';

        // The current is measured across the shunt at 1:1, so the input range
        // is forced to "Direct Input (1:1)" and locked. The previous selection
        // is restored when the user goes back to the voltage function.
        if (cfgVoltRange) {
            if (isAmp) {
                if (voltConfig.savedRangeIndex === null) {
                    // Store the index, not the value: both +/-30 V options
                    // share the same value.
                    voltConfig.savedRangeIndex = cfgVoltRange.selectedIndex;
                }
                const directIdx = Array.from(cfgVoltRange.options)
                    .findIndex(o => o.getAttribute('data-divider') === '1.0');
                if (directIdx >= 0) {
                    cfgVoltRange.selectedIndex = directIdx;
                    cfgVoltRange.value = cfgVoltRange.options[directIdx].value;
                }
                cfgVoltRange.disabled = true;
            } else if (isDio) {
                // The diode test uses both bias states with their own ratios
                // (21x with the bias up, 11x with it Hi-Z) - the selected
                // voltage range does not apply to it.
                cfgVoltRange.disabled = true;
            } else {
                if (voltConfig.savedRangeIndex !== null) {
                    const prev = cfgVoltRange.options[voltConfig.savedRangeIndex];
                    if (prev) {
                        cfgVoltRange.selectedIndex = voltConfig.savedRangeIndex;
                        cfgVoltRange.value = prev.value;
                    }
                    voltConfig.savedRangeIndex = null;
                }
                cfgVoltRange.disabled = false;
            }
            applySelectedRange();
        }

        // The diode test keeps the bias on: the readout must use the matching
        // 21x/bias-on calibration, otherwise it would jump between two scales.
        if (isDio) {
            voltConfig.gainRatio = 21.0;
            voltConfig.biasEnabled = true;
            voltConfig.rangeOverride = false;
        }

        // The range (and with it the bias state) changed -> push it to the device
        reapplyIfRunning();
    }

    window.onMultiModeChanged = applyMode;

    // --- Helper: build CMD_VOLT_START payload (backward compatible) ---
    // Layout: [pin, oversample, bias, rateHz_b0..3, chunk_lo, chunk_hi]
    // Firmware defaults (short payload): 10 kHz, 64 samples/packet.
    function readAcSettings() {
        const rateEl = document.getElementById('cfgVoltRate');
        const chunkEl = document.getElementById('cfgVoltAcChunk');
        let rate = rateEl ? (parseInt(rateEl.value) || 10000) : 10000;
        let chunk = chunkEl ? (parseInt(chunkEl.value) || 64) : 64;
        if (rate < 1000) rate = 1000;
        if (rate > 2400000) rate = 2400000;
        if (chunk < 32) chunk = 32;
        if (chunk > 1024) chunk = 1024;
        voltConfig.rateHz = rate;
        voltConfig.acChunk = chunk;
        return { rate, chunk };
    }

    // The software oversampling averages 4^N samples, so the ADC rate decides
    // how long one averaged reading takes (N / Fs). That is the trade-off
    // between the speed of the readout and its noise - show it under the
    // rate select so the choice is visible.
    function updateRateHint() {
        const el = document.getElementById('voltRateHint');
        if (!el) return;
        const rateEl = document.getElementById('cfgVoltRate');
        const osEl = document.getElementById('cfgVoltOversampling');
        const rate = rateEl ? (parseInt(rateEl.value) || 10000) : 10000;
        const osRaw = osEl ? parseInt(osEl.value) : NaN;
        const bits = isNaN(osRaw) ? 6 : osRaw;
        const n = 1 << (bits * 2);
        const ms = (n / rate) * 1000;
        let win;
        if (ms >= 1000) win = (ms / 1000).toFixed(2) + ' s';
        else if (ms >= 1) win = ms.toFixed(ms < 10 ? 1 : 0) + ' ms';
        else win = (ms * 1000).toFixed(0) + ' us';
        const rateTxt = rate >= 1000000
            ? (rate / 1000000).toFixed(rate % 1000000 ? 1 : 0) + ' MHz'
            : (rate / 1000) + ' kHz';
        el.innerText = 'window ' + n + ' samples ≈ ' + win + ' @ ' + rateTxt;
    }

    function buildVoltStartPayload(pin, oversample, biasMode) {
        const { rate, chunk } = readAcSettings();
        const payload = new Uint8Array(9);
        payload[0] = pin & 0xFF;
        payload[1] = oversample & 0xFF;
        payload[2] = biasMode ? 1 : 0;
        payload[3] = rate & 0xFF;
        payload[4] = (rate >> 8) & 0xFF;
        payload[5] = (rate >> 16) & 0xFF;
        payload[6] = (rate >> 24) & 0xFF;
        payload[7] = chunk & 0xFF;
        payload[8] = (chunk >> 8) & 0xFF;
        return payload;
    }

    // --- Helper: re-send voltmeter start command with current settings ---
    function reapplyIfRunning() {
        const oversample = parseInt(document.getElementById('cfgVoltOversampling').value) || 0;
        const osLabel = document.getElementById('voltOversampling');
        const effBitsLabel = document.getElementById('voltEffBits');
        if (osLabel) osLabel.innerText = '+' + oversample + ' bits';
        if (effBitsLabel) effBitsLabel.innerText = (12 + oversample).toString();

        if (!voltConfig.running || !microTester.device) return;

        const pin = parseInt(document.getElementById('cfgVoltChannel').value) || 0;
        voltConfig.channel = pin;
        applySelectedRange();

        const biasMode = voltConfig.biasEnabled ? 1 : 0;
        microTester.sendCommand(CMD_VOLT_STOP);
        microTester.sendCommand(CMD_VOLT_START, buildVoltStartPayload(pin, oversample, biasMode));
        // Drop pre-switch samples: old-Fs and new-Fs must not mix in one RMS window
        historyIdx = 0;
        historyCount = 0;
    }

    // --- Live-apply: Channel & Oversampling & Sample Rate ---
    const cfgVoltChannel = document.getElementById('cfgVoltChannel');
    if (cfgVoltChannel) {
        cfgVoltChannel.addEventListener('change', () => {
            voltConfig.channel = parseInt(cfgVoltChannel.value) || 0;
            reapplyIfRunning();
        });
        voltConfig.channel = parseInt(cfgVoltChannel.value) || 0;
    }
    const cfgVoltOversampling = document.getElementById('cfgVoltOversampling');
    if (cfgVoltOversampling) {
        cfgVoltOversampling.addEventListener('change', () => {
            updateRateHint();
            reapplyIfRunning();
        });
    }
    const cfgVoltSampleRate = document.getElementById('cfgVoltSampleRate');
    if (cfgVoltSampleRate) {
        cfgVoltSampleRate.addEventListener('change', reapplyIfRunning);
    }
    const cfgVoltRate = document.getElementById('cfgVoltRate');
    if (cfgVoltRate) {
        cfgVoltRate.addEventListener('change', () => {
            updateRateHint();
            reapplyIfRunning();
        });
    }
    const cfgVoltAcChunk = document.getElementById('cfgVoltAcChunk');
    if (cfgVoltAcChunk) {
        cfgVoltAcChunk.addEventListener('change', reapplyIfRunning);
    }
    // Sync cached AC settings with UI defaults on load
    readAcSettings();
    updateRateHint();

    // --- Start / Stop ---
    if (btnStartStop) {
        btnStartStop.addEventListener('click', async () => {
            if (!microTester.device) {
                const ok = await microTester.connect();
                if (!ok || !microTester.device) return alert("Connect USB first!");
            }
            if (window.Calibration && window.Calibration._calibrationBusy) return alert("Calibration is currently in progress. Please wait until finished.");

            if (voltConfig.running) {
                stopVoltmeter();
            } else {
                // Start — read settings
                const pin = parseInt(document.getElementById('cfgVoltChannel').value) || 0;
                voltConfig.channel = pin;
                const oversample = parseInt(document.getElementById('cfgVoltOversampling').value);

                applySelectedRange();
                const biasMode = voltConfig.biasEnabled ? 1 : 0;

                voltConfig.running = true;
                btnStartStop.innerHTML = '■ Stop';
                btnStartStop.classList.remove('btn-success');
                btnStartStop.classList.add('btn-danger');
                updateVoltIndicator();

                microTester.sendCommand(CMD_VOLT_START, buildVoltStartPayload(pin, oversample, biasMode));
                historyIdx = 0;
                historyCount = 0;
            }
        });
    }

    function stopVoltmeter() {
        diodeBeepStop();
        if (!voltConfig.running) return;
        voltConfig.running = false;
        microTester.sendCommand(CMD_VOLT_STOP);
        const btnStartStop = document.getElementById('btnStartStop');
        if (btnStartStop) {
            btnStartStop.innerHTML = '▶ Start';
            btnStartStop.classList.remove('btn-danger');
            btnStartStop.classList.add('btn-success');
        }
        updateVoltIndicator();
    }
    window.stopVoltmeter = stopVoltmeter;

    // USB unplug: stop the run and clear the green indicator dot
    if (typeof microTester !== 'undefined' && microTester.addDisconnectListener) {
        microTester.addDisconnectListener(() => stopVoltmeter());
    }

    function updateVoltIndicator() {
        const voltIndicator = document.getElementById('voltIndicator');
        if (voltIndicator) {
            if (voltConfig.running) {
                voltIndicator.classList.add('active');
            } else {
                voltIndicator.classList.remove('active');
            }
        }
    }

    // --- USB Data Receiver ---
    let packetBuffer = new Uint8Array(0);

    function onVoltData(data) {
        if (!voltConfig.running) return;

        // Append to buffer
        const newBuffer = new Uint8Array(packetBuffer.length + data.length);
        newBuffer.set(packetBuffer);
        newBuffer.set(data, packetBuffer.length);
        packetBuffer = newBuffer;

        // Parse packets
        while (packetBuffer.length >= 3) {
            const pktType = packetBuffer[0];
            
            // Valid packets: 0x10 (Volt), 0x12 (Osc), 0x40 (Logic), 0x50 (Comp)
            if (pktType !== 0x10 && pktType !== 0x12 && pktType !== 0x40 && pktType !== 0x50) {
                packetBuffer = packetBuffer.slice(1);
                continue;
            }

            const length = (packetBuffer[2] << 8) | packetBuffer[1];

            if (length > 8192) {
                packetBuffer = packetBuffer.slice(1);
                continue;
            }

            if (packetBuffer.length >= length + 3) {
                const payload = packetBuffer.slice(3, length + 3);

                if (pktType === 0x10) { // PKT_VOLTMETER_DATA
                    try {
                        processVoltmeterData(payload);
                    } catch (e) {
                        console.error("Error processing voltmeter data:", e);
                    }
                }

                packetBuffer = packetBuffer.slice(length + 3);
            } else {
                break;
            }
        }
    }

    microTester.addDataListener(onVoltData);

    // Sync the panel with the active mode (app.js owns the toggle, but it
    // runs before this file, so the initial state is applied here).
    applyMode(voltConfig.mode);
});

// Signal Processing

// Diode / continuity test limits:
//   the probe floats at ~1.65 V when nothing is connected -> no reading
//   below 0.15 V the probes are shorted
const DIODE_NO_READING_V = 1.6;
const DIODE_SHORT_V = 0.15;

let diodeAudio = null;
let diodeOsc = null;

// The continuity tone runs as long as the condition holds (a DMM beeps
// continuously while the probes are shorted) and stops with it.
function diodeBeepStart() {
    try {
        if (!diodeAudio) {
            const Ctor = window.AudioContext || window.webkitAudioContext;
            if (!Ctor) return;
            diodeAudio = new Ctor();
        }
        if (diodeAudio.state === 'suspended') diodeAudio.resume();
        if (diodeOsc) return;                 // already running
        const osc = diodeAudio.createOscillator();
        const gain = diodeAudio.createGain();
        osc.type = 'square';
        osc.frequency.value = 2000;
        gain.gain.value = 0.0001;
        osc.connect(gain).connect(diodeAudio.destination);
        const t = diodeAudio.currentTime;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.08, t + 0.01);
        osc.start(t);
        diodeOsc = osc;
    } catch (e) { /* audio is optional */ }
}

function diodeBeepStop() {
    try {
        if (diodeOsc) {
            diodeOsc.stop();
            diodeOsc.disconnect();
            diodeOsc = null;
        }
    } catch (e) { /* audio is optional */ }
}


// Global Sample History for Software Oversampling
const MAX_HISTORY = 65536;
const sampleHistory = new Uint16Array(MAX_HISTORY);
let historyIdx = 0;
let historyCount = 0;

function processVoltmeterData(payload) {
    const samples = new Uint16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2);
    if (samples.length === 0) return;

    // 1. Push all new samples into the global circular history
    for (let i = 0; i < samples.length; i++) {
        sampleHistory[historyIdx] = samples[i];
        historyIdx = (historyIdx + 1) % MAX_HISTORY;
        if (historyCount < MAX_HISTORY) historyCount++;
    }

    // Throttle UI updates based on target sample rate
    const targetRate = parseInt(document.getElementById('cfgVoltSampleRate').value) || 8;
    const now = performance.now();
    if (now - (voltConfig.lastUiUpdate || 0) < 1000 / targetRate) return;
    voltConfig.lastUiUpdate = now;

    // 2. Determine measurement windows.
    // DC window = oversampling average (0 = off => latest single raw sample).
    // AC window = same as DC, except when oversampling is off: then one USB
    // chunk (AC Chunk setting) so RMS/Vpp/freq stay functional with minimal
    // smearing. RMS over a single sample is identically 0, hence the split.
    const _osRaw = parseInt(document.getElementById('cfgVoltOversampling').value);
    const oversampleSetting = isNaN(_osRaw) ? 6 : _osRaw;
    let chunkWin = voltConfig.acChunk || 64;
    if (chunkWin < 8) chunkWin = 8;
    if (chunkWin > 4096) chunkWin = 4096;
    let dcSamples = 1;
    if (oversampleSetting > 0) {
        dcSamples = 1 << (oversampleSetting * 2);
    }
    if (dcSamples > historyCount) {
        dcSamples = historyCount; // Wait until we have enough data
    }
    if (dcSamples === 0) return;
    let acSamples = dcSamples;
    if (oversampleSetting === 0) {
        acSamples = Math.min(historyCount, chunkWin);
        if (acSamples < 2) return; // need at least 2 samples for AC stats
    }

    // For the ±300 V range the ratio comes from the selected option, not from
    // the 11x/21x calibration slots shared with the oscilloscope.
    function rangeDividerFor(bias) {
        return voltConfig.rangeOverride ? (bias ? voltConfig.dividerOn : voltConfig.dividerOff) : null;
    }
    // Uncalibrated ranges still need the correct bias-point voltage; with a
    // calibration present its biasOffsets[] takes precedence.
    function biasVzOverride() {
        if (!voltConfig.rangeOverride || !voltConfig.biasEnabled || !voltConfig.vzOn) return null;
        const cal = window.Calibration;
        const calibrated = cal && cal.biasOffsets && cal.biasOffsets[voltConfig.channel];
        return (calibrated > 0) ? null : voltConfig.vzOn;
    }

    // Helper to convert raw ADC reading to Vin input voltage
    function rawToVin(raw) {
        let vin = raw;
        if (window.Calibration) {
            vin = window.Calibration.calculateVolts(voltConfig.biasEnabled, voltConfig.channel, raw, 12,
                voltConfig.gainRatio, 0, biasVzOverride(), rangeDividerFor(voltConfig.biasEnabled));
        } else {
            vin = raw; // Fallback
        }
        if (Math.abs(vin) < 0.05) vin = 0.0;
        return vin;
    }

    // Shunt voltage for the ammeter: measured 1:1 at the ADC pin (no external
    // divider), with the per-channel zero offset applied. The stored zero
    // offset is expressed in ADC-pin volts, so it is divider independent and
    // valid for the direct input as well.
    function rawToShuntVolts(raw) {
        const cal = window.Calibration;
        if (!cal) {
            return (raw / voltConfig.adcRes) * voltConfig.vRef;
        }
        const zero = (cal.zeroOffsets && cal.zeroOffsets[voltConfig.channel]) || 0;
        return cal.calculateVolts(false, voltConfig.channel, raw, 12, 1.0, 0, zero);
    }

    // In the current mode the "probe" value is the shunt voltage, everything
    // else works on the probe voltage.
    const ampMode = (voltConfig.function === 'a');
    const toProbe = ampMode ? rawToShuntVolts : rawToVin;

    // Formatters
    function formatVolt(v) {
        if (isNaN(v)) return '-.--- V';
        if (Math.abs(v) < 1e-9) v = 0;      // kill the "-0.0"
        if (Math.abs(v) >= 1) return v.toFixed(3) + ' V';
        return (v * 1000).toFixed(1) + ' mV';
    }

    // Current with an automatic unit (A / mA / uA / nA)
    function formatCurrent(a) {
        if (isNaN(a) || !isFinite(a)) return { v: '-.---', u: 'A' };
        const abs = Math.abs(a);
        if (abs === 0) return { v: '0.000', u: 'A' };
        if (abs >= 1) return { v: a.toFixed(3), u: 'A' };
        if (abs >= 1e-3) return { v: (a * 1e3).toFixed(3), u: 'mA' };
        if (abs >= 1e-6) return { v: (a * 1e6).toFixed(3), u: 'µA' };
        return { v: (a * 1e9).toFixed(3), u: 'nA' };
    }

    // Shunt resistance with a compact unit
    function formatShunt(r) {
        if (!isFinite(r)) return '-';
        if (r >= 1000) return (r / 1000) + ' kΩ';
        return r + ' Ω';
    }

    function formatFreq(f) {
        if (isNaN(f) || f <= 0) return '-- Hz';
        if (f >= 1000) return (f / 1000).toFixed(2) + ' kHz';
        return f.toFixed(1) + ' Hz';
    }

    // 3. Compute stats: min/max/mean over the AC window (stable for auto-polarity
    // and AC metrics even when DC readout is raw). DC value = AC mean, except
    // when oversampling is off => latest single raw sample.
    let sumAc = 0;
    let minRaw = 65535;
    let maxRaw = 0;

    let readIdx = (historyIdx - acSamples + MAX_HISTORY) % MAX_HISTORY;
    for (let i = 0; i < acSamples; i++) {
        const val = sampleHistory[readIdx];
        sumAc += val;
        if (val < minRaw) minRaw = val;
        if (val > maxRaw) maxRaw = val;
        readIdx = (readIdx + 1) % MAX_HISTORY;
    }

    const acAvgRaw = sumAc / acSamples;
    const latestRaw = sampleHistory[(historyIdx - 1 + MAX_HISTORY) % MAX_HISTORY];
    const dcRaw = (oversampleSetting > 0) ? acAvgRaw : latestRaw;
    const avgRaw = dcRaw; // legacy alias: single-sample consumers use DC value

    // Browser-Side Auto-Polarity via WebUSB CMD_VOLT_SET_BIAS (0x14)
    // Implementation copied from the old "old mt" voltmeter (the oscilloscope
    // keeps its own auto-bias logic untouched). The diode test drives the bias
    // itself, so the auto-switch must stand down here.
    if (voltConfig.autoPolarity && !voltConfig.diodeTestActive) {
        // If bias is OFF, only turn ON if maxRaw is very low (clamped to 0V/negative, NO positive noise).
        // Floating probes will pick up positive noise (maxRaw > 5) and won't trigger this.
        if (!voltConfig.biasEnabled && maxRaw <= 2) {
            voltConfig.biasEnabled = true;
            voltConfig.gainRatio = voltConfig.dividerOn;
            if (microTester.device) microTester.sendCommand(CMD_VOLT_SET_BIAS, new Uint8Array([1]));
        }
        // If bias is ON, 0V is ~1950. Floating is ~2048.
        // Turn OFF if AC-window mean >= 2000 (meaning it's floating or positive).
        else if (voltConfig.biasEnabled && acAvgRaw >= 2000) {
            voltConfig.biasEnabled = false;
            voltConfig.gainRatio = voltConfig.dividerOff;
            if (microTester.device) microTester.sendCommand(CMD_VOLT_SET_BIAS, new Uint8Array([0]));
        }
    }

    // Calculate uncalibrated voltage for zero-offset calibration
    if (window.Calibration) {
        let uncal = window.Calibration.calculateVolts(voltConfig.biasEnabled, -1, avgRaw, 12,
            voltConfig.gainRatio, 0, null, rangeDividerFor(voltConfig.biasEnabled));
        if (Math.abs(uncal) < 0.05) uncal = 0.0;
        voltConfig.lastRawVin = uncal;
    }

    const vDc = toProbe(dcRaw);
    const acRef = toProbe(acAvgRaw); // AC deviation reference (== vDc unless oversampling is off)
    const vMax = toProbe(maxRaw);
    const vMin = toProbe(minRaw);
    const vPP = Math.max(0, vMax - vMin);

    // AC RMS (deviation from AC-window mean) & True RMS & Mean Crossings
    let sqSumAc = 0;
    let sqSumTrue = 0;
    let crossings = 0;
    readIdx = (historyIdx - acSamples + MAX_HISTORY) % MAX_HISTORY;
    let prevVal = sampleHistory[readIdx];

    for (let i = 0; i < acSamples; i++) {
        const rawVal = sampleHistory[readIdx];
        const vin = toProbe(rawVal);
        
        sqSumAc += Math.pow(vin - acRef, 2);
        sqSumTrue += Math.pow(vin, 2);

        if (i > 0 && prevVal < acAvgRaw && rawVal >= acAvgRaw) {
            crossings++;
        }
        prevVal = rawVal;
        readIdx = (readIdx + 1) % MAX_HISTORY;
    }

    const acRmsVolts = Math.sqrt(sqSumAc / acSamples);
    const trueRmsVolts = Math.sqrt(sqSumTrue / acSamples);

    // Crest Factor: Vpeak / VacRms (peaks relative to AC mean)
    const vPeak = Math.max(Math.abs(vMax - acRef), Math.abs(vMin - acRef));
    const crestFactor = acRmsVolts > 0.005 ? (vPeak / acRmsVolts) : 0;

    // Frequency estimate using the actual ADC rate (default 10 kHz = 10000 SPS).
    // Nyquist limit is Fs/2; higher Fs extends measurable AC bandwidth.
    const adcRateHz = voltConfig.rateHz || 10000;
    const timeSpanSec = acSamples / adcRateHz;
    const acFreq = (vPP > 0.05 && crossings > 0 && timeSpanSec > 0) ? (crossings / timeSpanSec) : 0;

    // Show actual hardware rate + Nyquist in the status bar.
    // Above ~200-400 kHz USB FS can't stream every sample: best-effort,
    // amplitude stats stay roughly valid (random subsample), freq is approximate.
    const elSps = document.getElementById('voltSampleRate');
    if (elSps) {
        const nyq = adcRateHz / 2;
        const fmtHz = (hz) => hz >= 1000000 ? ((hz / 1000000).toFixed(2) + 'M') : (hz >= 1000 ? ((hz / 1000).toFixed(hz % 1000 ? 1 : 0) + 'k') : String(hz));
        elSps.innerText = fmtHz(adcRateHz) + 'sps / Nyq ' + fmtHz(nyq) + 'Hz' + (adcRateHz > 400000 ? ' (best-effort)' : '');
    }

    let displayVoltage;
    let displayText = null;   // set when the readout is not a plain number
    const uiVoltUnit = document.getElementById('voltUnit');

    if (!ampMode && voltConfig.function === 'd') {
        // --- Diode / continuity test (the bias stays switched on) ---
        const vDda = (window.Calibration && window.Calibration.vDda) || voltConfig.vRef;
        const node = (avgRaw / voltConfig.adcRes) * vDda;   // the ADC node
        const current = Math.abs((node - vDc) / 1e6);       // through the probe's 1 MOhm
        const noReading = vDc > DIODE_NO_READING_V;   // the probe just floats
        const shorted = Math.abs(vDc) < DIODE_SHORT_V;

        if (noReading) {
            displayText = '---';
        } else {
            displayVoltage = vDc;
        }
        if (uiVoltUnit) uiVoltUnit.innerText = 'V';

        // the card
        const setTxt = (id, txt) => {
            const el = document.getElementById(id);
            if (el) el.innerText = txt;
        };
        setTxt('dioV1', noReading ? '--- V' : formatVolt(vDc));
        setTxt('dioNode', formatVolt(node));
        setTxt('dioContinuity', noReading ? 'NO' : 'YES');
        const fc = formatCurrent(current);
        setTxt('dioCurrent', fc.v + ' ' + fc.u);
        let verdict;
        if (shorted) {
            verdict = 'SHORT - the probes are shorted (0 V).';
        } else if (noReading) {
            verdict = 'Nothing is connected - the probe floats at 1.65 V.';
        } else {
            verdict = 'Conductive - the part conducts. Forward drop = ' + formatVolt(vDc) + '.';
        }
        setTxt('dioHint', verdict);

        // The tone runs while the probes are shorted and stops as soon as they
        // are not - like the buzzer of a real multimeter.
        if (shorted && voltConfig.buzzer) diodeBeepStart();
        else diodeBeepStop();
    } else if (!ampMode) {
        // --- Voltage ---
        if (voltConfig.mode === 'dc') {
            displayVoltage = vDc;
            if (uiVoltUnit) uiVoltUnit.innerText = 'V (DC)';
        } else {
            displayVoltage = acRmsVolts;
            if (uiVoltUnit) uiVoltUnit.innerText = 'V (RMS)';
        }
    } else {
        // --- Ammeter: the probe measures the shunt voltage, I = V / R ---
        const R = readShuntOhms();
        const iDc = vDc / R;
        const iRms = acRmsVolts / R;
        const shown = (voltConfig.mode === 'dc') ? iDc : iRms;
        const fc = formatCurrent(shown);
        displayVoltage = parseFloat(fc.v);
        if (uiVoltUnit) uiVoltUnit.innerText = fc.u + (voltConfig.mode === 'dc' ? '' : ' (RMS)');

        // Reference values for the selected shunt
        const vDda = (window.Calibration && window.Calibration.vDda) || voltConfig.vRef;
        const lsbVolts = vDda / voltConfig.adcRes;
        // The averaging window is 4^oversample samples, which adds 'oversample'
        // bits (the same model the "Effective Bits" field uses).
        const avgGain = (oversampleSetting > 0) ? (1 << oversampleSetting) : 1;
        const resAmps = (lsbVolts / avgGain) / R;
        const fsAmps = vDda / R;
        const zeroPin = (window.Calibration && window.Calibration.zeroOffsets &&
            window.Calibration.zeroOffsets[voltConfig.channel]) || 0;
        const zeroAmps = zeroPin / R;
        const winSec = dcSamples / (voltConfig.rateHz || 10000);

        const setTxt = (id, txt) => {
            const el = document.getElementById(id);
            if (el) el.innerText = txt;
        };
        setTxt('curShunt', formatShunt(R));
        setTxt('curShuntV', formatVolt(vDc));
        setTxt('curDc', formatCurrent(iDc).v + ' ' + formatCurrent(iDc).u);
        setTxt('curRms', formatCurrent(iRms).v + ' ' + formatCurrent(iRms).u);
        setTxt('curFullScale', formatCurrent(fsAmps).v + ' ' + formatCurrent(fsAmps).u);
        setTxt('curResolution', formatCurrent(resAmps).v + ' ' + formatCurrent(resAmps).u);
        setTxt('curZeroOffset', (zeroAmps >= 0 ? '+' : '-') +
            formatCurrent(Math.abs(zeroAmps)).v + ' ' + formatCurrent(Math.abs(zeroAmps)).u);
        setTxt('curAveraging', dcSamples + ' samples / ' +
            (winSec >= 1 ? winSec.toFixed(2) + ' s' : (winSec * 1000).toFixed(0) + ' ms'));
    }

    // Update main display & raw info
    if (uiVoltValue) uiVoltValue.innerText = (displayText !== null) ? displayText : displayVoltage.toFixed(3);
    if (uiVoltRawAdc) uiVoltRawAdc.innerText = Math.round(avgRaw);
    if (uiVoltAdcMv) {
        const rawToAdcVolts = (raw) => (raw / voltConfig.adcRes) * voltConfig.vRef;
        let adcMv = rawToAdcVolts(avgRaw) * 1000;
        uiVoltAdcMv.innerText = Math.round(adcMv) + ' mV';
    }

    // Update AC Indicators Panel visibility & values
    // (in the current mode the current card shows the matching values)
    const elAcCard = document.getElementById('voltAcMetricsCard');
    if (elAcCard) {
        elAcCard.style.display = (voltConfig.mode === 'ac' && !ampMode) ? 'block' : 'none';
    }

    if (voltConfig.mode === 'ac' && !ampMode) {
        const elVoltAcRms = document.getElementById('voltAcRms');
        const elVoltVpp = document.getElementById('voltVpp');
        const elVoltVmax = document.getElementById('voltVmax');
        const elVoltVmin = document.getElementById('voltVmin');
        const elVoltVdc = document.getElementById('voltVdc');
        const elVoltTrueRms = document.getElementById('voltTrueRms');
        const elVoltCrestFactor = document.getElementById('voltCrestFactor');
        const elVoltAcFreq = document.getElementById('voltAcFreq');

        if (elVoltAcRms) elVoltAcRms.innerText = formatVolt(acRmsVolts);
        if (elVoltVpp) elVoltVpp.innerText = formatVolt(vPP);
        if (elVoltVmax) elVoltVmax.innerText = formatVolt(vMax);
        if (elVoltVmin) elVoltVmin.innerText = formatVolt(vMin);
        if (elVoltVdc) elVoltVdc.innerText = formatVolt(vDc);
        if (elVoltTrueRms) elVoltTrueRms.innerText = formatVolt(trueRmsVolts);
        if (elVoltCrestFactor) elVoltCrestFactor.innerText = crestFactor > 0 ? crestFactor.toFixed(2) : '--';
        if (elVoltAcFreq) elVoltAcFreq.innerText = formatFreq(acFreq);
    }
}
