// Component Tester Controller for MicroTester

// LC FR sweep point count (20..5000, default 400) persisted from Settings
function getLcFrPoints() {
    const v = parseInt(localStorage.getItem('microtester_lc_fr_points'), 10);
    if (isNaN(v)) return 400;
    return Math.min(5000, Math.max(20, v));
}

// Inductance detection threshold on the FR magnitude (dB drop from the first
// sweep point). Persisted from Settings; allowed values per product spec.
const L_IND_DROP_DB_OPTIONS = [0.1, 0.3, 0.5, 1, 1.5, 3];
function getLIndDropDb() {
    const v = parseFloat(localStorage.getItem('microtester_l_ind_drop_db'));
    if (isNaN(v) || L_IND_DROP_DB_OPTIONS.indexOf(v) === -1) return 0.5;
    return v;
}

// FR ETS extension (Settings panel toggle, shared with the FR analyzer
// via localStorage): when ON, the LC tank sweep and the inductor FR sweep
// run to 15 MHz through the firmware phase-binned ETS path (ETS byte in
// CMD_FR_START) instead of the realtime ceiling, and the inductor fit
// reads the separate ETS FR calibration profile ('<clock>_ets'). Mirrors
// FR_ETS_MAX_HZ in freq_resp.h.
function compEtsEnabled() {
    try { return localStorage.getItem('microtester_fr_ets') === 'true'; } catch (e) { return false; }
}
function compFrLimitHz() {
    return compEtsEnabled() ? 15000000 : MT_FR_DIRECT_LIMIT_HZ;
}
// Highest frequency the ETS path measures sanely: CLK/8 (drive period
// >= 8 SYSCLK ticks). Above it the fixed 3-ADCCLK aperture dives toward
// its sinc null at CLK/6 (14/16/20 MHz) and the binned DFT aliases the
// square harmonics onto the fundamental — raw magnitudes collapse and
// recover, which looks exactly like a resonance dip to the LC/inductor
// detectors. No-op at/below the realtime ceiling (CLK/60-ish).
function compEtsSafeHiHz(limitHz) {
    const clk = (typeof MT_SYSCLK_HZ === 'number' && MT_SYSCLK_HZ > 0) ? MT_SYSCLK_HZ : 84000000;
    return Math.min(limitHz, Math.floor(clk / 8));
}

// Oversampling (128..1024) persisted from the Settings panel
function getCompOversample() {
    const v = parseInt(localStorage.getItem('microtester_comp_oversample'), 10);
    if (isNaN(v) || v < 128 || v > 1024) return 128;
    return v;
}

// Xc calculation frequency (Hz), persisted from the Settings panel (PC-side only)
function getCompXcFreq() {
    const v = parseInt(localStorage.getItem('microtester_comp_xc_freq'), 10);
    if (isNaN(v) || v < 1 || v > 1000000) return 120;
    return v;
}

// Resistor color-band rounding (Settings panel, PC-side only).
// Snaps the measured value to a standard E-series ONLY for the color-band
// picture calculation; the displayed measurement is never altered.
const RESISTOR_BAND_ROUNDINGS = ['off', 'E12', 'E24', 'E48', 'E96'];
function getResistorBandRounding() {
    const v = localStorage.getItem('microtester_resistor_band_rounding');
    if (RESISTOR_BAND_ROUNDINGS.indexOf(v) === -1) return 'E12';
    return v;
}

// Standard E-series mantissas (1.0 .. 9.99 per decade)
const E_SERIES_TABLES = {
    E12: [1.0, 1.2, 1.5, 1.8, 2.2, 2.7, 3.3, 3.9, 4.7, 5.6, 6.8, 8.2],
    E24: [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1],
    E48: [1.00, 1.05, 1.10, 1.15, 1.21, 1.27, 1.33, 1.40, 1.47, 1.54, 1.62, 1.69, 1.78, 1.87, 1.96, 2.05, 2.15, 2.26, 2.37, 2.49, 2.61, 2.74, 2.87, 3.01, 3.16, 3.32, 3.48, 3.65, 3.83, 4.02, 4.22, 4.42, 4.64, 4.87, 5.11, 5.36, 5.62, 5.90, 6.19, 6.49, 6.81, 7.15, 7.50, 7.87, 8.25, 8.66, 9.09, 9.53],
    E96: [1.00, 1.02, 1.05, 1.07, 1.10, 1.13, 1.15, 1.18, 1.21, 1.24, 1.27, 1.30, 1.33, 1.37, 1.40, 1.43, 1.47, 1.50, 1.54, 1.58, 1.62, 1.65, 1.69, 1.74, 1.78, 1.82, 1.87, 1.91, 1.96, 2.00, 2.05, 2.10, 2.15, 2.21, 2.26, 2.32, 2.37, 2.43, 2.49, 2.55, 2.61, 2.67, 2.74, 2.80, 2.87, 2.94, 3.01, 3.09, 3.16, 3.24, 3.32, 3.40, 3.48, 3.57, 3.65, 3.74, 3.83, 3.92, 4.02, 4.12, 4.22, 4.32, 4.42, 4.53, 4.64, 4.75, 4.87, 4.99, 5.11, 5.23, 5.36, 5.49, 5.62, 5.76, 5.90, 6.04, 6.19, 6.34, 6.49, 6.65, 6.81, 6.98, 7.15, 7.32, 7.50, 7.68, 7.87, 8.06, 8.25, 8.45, 8.66, 8.87, 9.09, 9.31, 9.53, 9.76]
};

// Nearest E-series value for val_ohm (in ohms). Returns val_ohm unchanged when
// rounding is off/unknown or the value is not positive.
function snapResistanceToESeries(val_ohm, series) {
    const table = E_SERIES_TABLES[series];
    if (!table || !val_ohm || val_ohm <= 0) return val_ohm;
    const exp = Math.floor(Math.log10(val_ohm));
    const mant = val_ohm / Math.pow(10, exp); // [1, 10)
    let best = table[0];
    let bestDiff = Math.abs(mant - table[0]);
    for (let i = 1; i < table.length; i++) {
        const d = Math.abs(mant - table[i]);
        if (d < bestDiff) { bestDiff = d; best = table[i]; }
    }
    // Mantissa near 10 belongs to the next decade (1.0 x 10^(exp+1))
    if (Math.abs(mant - 10) < bestDiff) return Math.pow(10, exp + 1);
    return best * Math.pow(10, exp);
}

// Payload: [mode, oversampleLo, oversampleHi, target]
// (firmware falls back to 128 on short payloads and Auto target when the
// 4th byte is missing, so old firmware/host pairs stay compatible).
const COMP_TEST_TARGET_IDS = {
    auto: 0, resistor: 1, capacitor: 2, inductor: 3, diode: 4, bjt: 5, mosfet: 6
};
function buildCompTestPayload(mode, target) {
    const ov = getCompOversample();
    const t = COMP_TEST_TARGET_IDS[target] || 0;
    return new Uint8Array([mode, ov & 0xFF, (ov >> 8) & 0xFF, t]);
}

// Component-type filter selected next to "Test Component".
const COMP_TEST_TYPES = ['auto', 'resistor', 'capacitor', 'inductor', 'diode', 'bjt', 'mosfet'];
const COMP_TEST_LABELS = {
    auto: 'Auto', resistor: 'Resistor', capacitor: 'Capacitor', inductor: 'Inductor',
    diode: 'Diode', bjt: 'BJT', mosfet: 'MOSFET'
};
const COMP_TEST_ALLOWED = {
    resistor: [10], capacitor: [11], inductor: [12],
    diode: [20], bjt: [21], mosfet: [22]
};
function getCompTestType() {
    let v = 'auto';
    try { v = localStorage.getItem('microtester_comp_test_type') || 'auto'; } catch (e) { /* ignore */ }
    return COMP_TEST_TYPES.indexOf(v) !== -1 ? v : 'auto';
}

document.addEventListener('DOMContentLoaded', () => {
    const btnTest = document.getElementById('btnCompTest');
    const btnStop = document.getElementById('btnCompStop');
    const selCompTestType = document.getElementById('compTestType');
    let compTestFilter = 'auto';
    if (selCompTestType) {
        selCompTestType.value = getCompTestType();
        compTestFilter = selCompTestType.value;
        selCompTestType.addEventListener('change', () => {
            compTestFilter = COMP_TEST_TYPES.indexOf(selCompTestType.value) !== -1 ? selCompTestType.value : 'auto';
            selCompTestType.value = compTestFilter;
            try { localStorage.setItem('microtester_comp_test_type', compTestFilter); } catch (e) { /* ignore */ }
        });
    }
    const btnSmallCap = document.getElementById('btnSmallCap');
    const btnLcMode = document.getElementById('btnLcMode');
    const btnLcSweep = document.getElementById('btnLcSweep');
    const lcKnownSel = document.getElementById('lcKnownSel');
    const lcKnownVal = document.getElementById('lcKnownVal');
    const lcKnownUnit = document.getElementById('lcKnownUnit');
    const statusEl = document.getElementById('compStatus');
    const resultArea = document.getElementById('compResultArea');
    const resultIcon = document.getElementById('compResultIcon');
    const resultType = document.getElementById('compResultType');
    const resultValue = document.getElementById('compResultValue');
    const resultSecondary = document.getElementById('compResultSecondary');
    const resultPinout = document.getElementById('compResultPinout');
    const compProbeMap = document.getElementById('compProbeMap');

    let testing = false;
    let compTestTimeoutTimer = null;
    let lastCompResult = null; // last parsed result, for live re-render on picture-only setting changes

    // Start buttons stay clickable: no device -> open the USB picker, then
    // run the test immediately (same UX as the FR sweep). During a test they
    // are re-disabled by the handlers themselves.
    function updateCompIndicator(active) {
        const compIndicator = document.getElementById('compIndicator');
        if (compIndicator) {
            if (active) compIndicator.classList.add('active');
            else compIndicator.classList.remove('active');
        }
    }

    function stopActiveInstruments() {
        if (typeof window.stopVoltmeter === 'function') window.stopVoltmeter();
        if (typeof window.stopOsc === 'function') window.stopOsc();
    }

    // --- Oversampling setting (Settings panel) ---
    const cfgCompOversample = document.getElementById('cfgCompOversample');
    if (cfgCompOversample) {
        const savedOv = localStorage.getItem('microtester_comp_oversample');
        if (savedOv) cfgCompOversample.value = savedOv;
        cfgCompOversample.addEventListener('change', () => {
            let v = parseInt(cfgCompOversample.value, 10);
            if (isNaN(v) || v < 128 || v > 1024) v = 128;
            cfgCompOversample.value = String(v);
            localStorage.setItem('microtester_comp_oversample', String(v));
        });
    }

    // --- LC FR sweep points setting (Settings panel) ---
    const cfgLcFrPoints = document.getElementById('cfgLcFrPoints');
    if (cfgLcFrPoints) {
        cfgLcFrPoints.value = String(getLcFrPoints());
        cfgLcFrPoints.addEventListener('change', () => {
            let v = parseInt(cfgLcFrPoints.value, 10);
            if (isNaN(v)) v = 400;
            v = Math.min(5000, Math.max(20, v));
            cfgLcFrPoints.value = String(v);
            localStorage.setItem('microtester_lc_fr_points', String(v));
        });
    }

    // --- Inductance detection drop threshold (Settings panel) ---
    const cfgLIndDropDb = document.getElementById('cfgLIndDropDb');
    if (cfgLIndDropDb) {
        cfgLIndDropDb.value = String(getLIndDropDb());
        cfgLIndDropDb.addEventListener('change', () => {
            let v = parseFloat(cfgLIndDropDb.value);
            if (L_IND_DROP_DB_OPTIONS.indexOf(v) === -1) v = 0.5;
            cfgLIndDropDb.value = String(v);
            localStorage.setItem('microtester_l_ind_drop_db', String(v));
        });
    }

    // --- Xc calculation frequency (Settings panel, PC-side only) ---
    const cfgCompFreq = document.getElementById('cfgCompFreq');
    if (cfgCompFreq) {
        const savedFreq = localStorage.getItem('microtester_comp_xc_freq');
        if (savedFreq) cfgCompFreq.value = savedFreq;
        const applyFreqInput = () => {
            let v = parseInt(cfgCompFreq.value, 10);
            if (isNaN(v)) v = 120;
            if (v < 1) v = 1;
            if (v > 1000000) v = 1000000;
            cfgCompFreq.value = String(v);
            localStorage.setItem('microtester_comp_xc_freq', String(v));
        };
        cfgCompFreq.addEventListener('change', applyFreqInput);
        // Also apply on Enter without blurring
        cfgCompFreq.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') applyFreqInput();
        });
    }

    // --- Resistor color-band rounding (Settings panel, picture only) ---
    const cfgResistorBandRounding = document.getElementById('cfgResistorBandRounding');
    if (cfgResistorBandRounding) {
        const savedRounding = localStorage.getItem('microtester_resistor_band_rounding');
        if (savedRounding && RESISTOR_BAND_ROUNDINGS.indexOf(savedRounding) !== -1) {
            cfgResistorBandRounding.value = savedRounding;
        } else {
            cfgResistorBandRounding.value = getResistorBandRounding(); // default E12
        }
        cfgResistorBandRounding.addEventListener('change', () => {
            let v = cfgResistorBandRounding.value;
            if (RESISTOR_BAND_ROUNDINGS.indexOf(v) === -1) v = 'off';
            cfgResistorBandRounding.value = v;
            localStorage.setItem('microtester_resistor_band_rounding', v);
            // Live-refresh the already displayed resistor picture (no re-measure)
            if (lastCompResult && lastCompResult.type === 10) {
                displayResult(lastCompResult);
            }
        });
    }

    // --- Component Tester Debug Log System (Browser-Side) ---
    const cfgShowDebugLog = document.getElementById('cfgShowDebugLog');
    const compDebugLogCard = document.getElementById('compDebugLogCard');
    const compDebugLogContent = document.getElementById('compDebugLogContent');
    const compDebugLogCount = document.getElementById('compDebugLogCount');
    const btnCompDebugClear = document.getElementById('btnCompDebugClear');
    const btnCompDebugCopy = document.getElementById('btnCompDebugCopy');

    let compDebugEventCount = 0;

    function isDebugLogEnabled() {
        if (cfgShowDebugLog) return cfgShowDebugLog.checked;
        return localStorage.getItem('microtester_show_debug_log') === 'true';
    }

    function syncDebugLogs(enabled) {
        localStorage.setItem('microtester_show_debug_log', enabled ? 'true' : 'false');
        if (cfgShowDebugLog && cfgShowDebugLog.checked !== enabled) {
            cfgShowDebugLog.checked = enabled;
        }
        if (compDebugLogCard) {
            compDebugLogCard.style.display = enabled ? 'block' : 'none';
        }
        const frDebugLogCard = document.getElementById('frDebugLogCard');
        if (frDebugLogCard) {
            frDebugLogCard.style.display = enabled ? '' : 'none';
        }
    }

    function compLog(msg, level = 'info', rawBytes = null) {
        if (!isDebugLogEnabled()) return;

        compDebugEventCount++;
        if (compDebugLogCount) compDebugLogCount.innerText = `${compDebugEventCount} events`;

        const now = new Date();
        const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`;

        let color = '#cbd5e1'; // default
        if (level === 'tx') color = '#facc15';       // Yellow for TX
        else if (level === 'rx') color = '#4ade80';  // Green for RX
        else if (level === 'warn') color = '#fb923c';// Orange for Warn
        else if (level === 'err') color = '#f87171';  // Red for Error
        else if (level === 'calc') color = '#38bdf8'; // Cyan for Calculations

        let hexDump = '';
        if (rawBytes && rawBytes.length) {
            const hexArray = Array.from(rawBytes).map(b => '0x' + b.toString(16).padStart(2, '0').toUpperCase());
            hexDump = `<div style="color: #94a3b8; font-size: 10.5px; margin-left: 12px; margin-top: 2px;">HEX [${rawBytes.length}B]: ${hexArray.join(' ')}</div>`;
        }

        const logLine = document.createElement('div');
        logLine.style.marginBottom = '4px';
        logLine.innerHTML = `<span style="color: #64748b;">[${timeStr}]</span> <span style="color: ${color}; font-weight: 500;">${msg}</span>${hexDump}`;

        if (compDebugLogContent) {
            compDebugLogContent.appendChild(logLine);
            while (compDebugLogContent.children.length > 250) {
                compDebugLogContent.removeChild(compDebugLogContent.firstChild);
            }
            compDebugLogContent.scrollTop = compDebugLogContent.scrollHeight;
        }

        console.log(`[CompTester ${timeStr}] ${msg}`, rawBytes || '');
    }

    if (cfgShowDebugLog) {
        const initialEnabled = localStorage.getItem('microtester_show_debug_log') === 'true';
        cfgShowDebugLog.checked = initialEnabled;
        syncDebugLogs(initialEnabled);

        cfgShowDebugLog.addEventListener('change', () => {
            const enabled = cfgShowDebugLog.checked;
            syncDebugLogs(enabled);
            if (enabled) compLog('[SYS] Debug logs enabled', 'info');
        });
    } else {
        syncDebugLogs(localStorage.getItem('microtester_show_debug_log') === 'true');
    }

    if (btnCompDebugClear) {
        btnCompDebugClear.addEventListener('click', () => {
            if (compDebugLogContent) {
                compDebugLogContent.innerHTML = '<div style="color: #64748b; font-style: italic;">Log cleared.</div>';
            }
            compDebugEventCount = 0;
            if (compDebugLogCount) compDebugLogCount.innerText = '0 events';
        });
    }

    if (btnCompDebugCopy) {
        btnCompDebugCopy.addEventListener('click', () => {
            if (compDebugLogContent) {
                const text = compDebugLogContent.innerText;
                navigator.clipboard.writeText(text).then(() => {
                    const prevText = btnCompDebugCopy.innerText;
                    btnCompDebugCopy.innerText = 'Copied!';
                    setTimeout(() => { btnCompDebugCopy.innerText = prevText; }, 1500);
                });
            }
        });
    }

    // Start test (Normal)
    if (btnTest) {
        btnTest.addEventListener('click', async () => {
            if (!microTester.device) {
                const ok = await microTester.connect();
                if (!ok || !microTester.device) return alert('Connect USB first!');
            }
            stopActiveInstruments();
            if (typeof window.Calibration !== 'undefined' && typeof window.Calibration.sendCompCalToFirmware === 'function') {
                window.Calibration.sendCompCalToFirmware();
            }
            if (compTestTimeoutTimer) { clearTimeout(compTestTimeoutTimer); compTestTimeoutTimer = null; }
            testing = true;
            lastEsrTable = null;
            compRx = null;
            updateCompIndicator(true);
            statusEl.innerText = 'Testing...';
            statusEl.className = 'comp-status testing';
            resultArea.style.display = 'none';
            btnTest.disabled = true;
            if (btnSmallCap) btnSmallCap.disabled = true;
            if (btnLcMode) btnLcMode.disabled = true;
            if (btnLcSweep) btnLcSweep.disabled = true;
            compTestFilter = getCompTestType();
            const filterLabel = COMP_TEST_LABELS[compTestFilter] || 'Auto';
            const payload = buildCompTestPayload(0, compTestFilter);
            compLog(`[TX] CMD_COMP_TEST: mode=0 (Auto-Test, target=${filterLabel}), oversample=${getCompOversample()}x`, 'tx', payload);
            microTester.sendCommand(CMD_COMP_TEST, payload); // Mode = 0 (auto test, firmware narrowed to selected target)
            // Timeout after 60 seconds (allows large capacitor charging & higher oversampling)
            compTestTimeoutTimer = setTimeout(() => {
                if (testing) {
                    testing = false;
                    compTestTimeoutTimer = null;
                    updateCompIndicator(false);
                    compLog('[TIMEOUT] Microcontroller did not return a response within 60s', 'err');
                    statusEl.innerText = 'Timeout — no response';
                    statusEl.className = 'comp-status error';
                    btnTest.disabled = false;
                    if (btnSmallCap) btnSmallCap.disabled = false;
                    if (btnLcMode) btnLcMode.disabled = false;
                    if (btnLcSweep) btnLcSweep.disabled = false;
                }
            }, 60000);
        });
    }

    // Start test (Small Cap Mode)
    if (btnSmallCap) {
        btnSmallCap.addEventListener('click', async () => {
            if (!microTester.device) {
                const ok = await microTester.connect();
                if (!ok || !microTester.device) return alert('Connect USB first!');
            }
            stopActiveInstruments();
            compTestFilter = 'auto';   // pF mode always shows its own result
            if (compTestTimeoutTimer) { clearTimeout(compTestTimeoutTimer); compTestTimeoutTimer = null; }
            testing = true;
            lastEsrTable = null;
            compRx = null;
            updateCompIndicator(true);
            statusEl.innerText = 'Testing Small Cap...';
            statusEl.className = 'comp-status testing';
            resultArea.style.display = 'none';
            btnTest.disabled = true;
            btnSmallCap.disabled = true;
            if (btnLcMode) btnLcMode.disabled = true;
            if (btnLcSweep) btnLcSweep.disabled = true;
            const payload = buildCompTestPayload(1);
            compLog(`[TX] CMD_COMP_TEST: mode=1 (Small Cap / pF Mode), oversample=${getCompOversample()}x`, 'tx', payload);
            microTester.sendCommand(CMD_COMP_TEST, payload); // Mode = 1 (small cap)
            compTestTimeoutTimer = setTimeout(() => {
                if (testing) {
                    testing = false;
                    compTestTimeoutTimer = null;
                    updateCompIndicator(false);
                    compLog('[TIMEOUT] Small cap test timed out after 60s', 'err');
                    statusEl.innerText = 'Timeout — no response';
                    statusEl.className = 'comp-status error';
                    btnTest.disabled = false;
                    if (btnSmallCap) btnSmallCap.disabled = false;
                    if (btnLcMode) btnLcMode.disabled = false;
                    if (btnLcSweep) btnLcSweep.disabled = false;
                }
            }, 60000);
        });
    }

    // --- LC Mode known-element selector (Known C / Known L) ---
    if (lcKnownSel) {
        const savedSel = localStorage.getItem('microtester_lc_known_sel');
        if (savedSel === 'c' || savedSel === 'l') lcKnownSel.value = savedSel;
        const savedVal = localStorage.getItem('microtester_lc_known_val');
        if (savedVal && lcKnownVal) lcKnownVal.value = savedVal;
        const syncLcKnown = () => {
            const sel = lcKnownSel.value;
            localStorage.setItem('microtester_lc_known_sel', sel);
            const show = (sel === 'c' || sel === 'l');
            if (lcKnownVal) {
                lcKnownVal.style.display = show ? '' : 'none';
                lcKnownVal.placeholder = (sel === 'c') ? '470 (pF)' : '100 (uH)';
            }
            if (lcKnownUnit) {
                lcKnownUnit.style.display = show ? '' : 'none';
                lcKnownUnit.textContent = (sel === 'c') ? 'pF' : 'µH';
            }
        };
        lcKnownSel.addEventListener('change', () => {
            syncLcKnown();
            if (lcKnownVal) {
                let v = parseFloat(lcKnownVal.value);
                if (!isNaN(v)) localStorage.setItem('microtester_lc_known_val', String(v));
            }
            // Live-refresh an already displayed LC result (no re-measure)
            if (lastCompResult && lastCompResult.type === 32) displayResult(lastCompResult);
        });
        if (lcKnownVal) {
            lcKnownVal.addEventListener('change', () => {
                let v = parseFloat(lcKnownVal.value);
                if (!isNaN(v) && v > 0) localStorage.setItem('microtester_lc_known_val', String(v));
                if (lastCompResult && lastCompResult.type === 32) displayResult(lastCompResult);
            });
        }
        syncLcKnown();
    }

    function getLcKnown() {
        const sel = (lcKnownSel) ? lcKnownSel.value : 'c';
        let v = (lcKnownVal) ? parseFloat(lcKnownVal.value) : NaN;
        if (isNaN(v) || v <= 0) v = 0;
        return { mode: sel, value: v };
    }

    // Byte-stream reassembler for component-tester packets (PKT_COMP_RESULT
    // / PKT_COMP_ESR_TABLE), same idea as the oscilloscope's: accumulate
    // chunks and parse [type][len16] packets wherever they sit in the
    // stream (a small packet can share one 64-byte USB frame with the
    // previous packet, so packets are NOT dispatch-aligned).
    let compRx = null;

    microTester.addDataListener((data) => {
        if (!data || !data.length) return;
        let buf = data;
        if (compRx) {
            const merged = new Uint8Array(compRx.length + data.length);
            merged.set(compRx);
            merged.set(data, compRx.length);
            buf = merged;
            compRx = null;
        }
        let off = 0;
        while (buf.length - off >= 3) {
            const t = buf[off];
            if (t !== PKT_COMP_RESULT && t !== PKT_COMP_ESR_TABLE) break; // not ours
            const pktLen = buf[off + 1] | (buf[off + 2] << 8);
            if (pktLen > 4096) break;                       // corrupt header: drop the rest
            const end = off + 3 + pktLen;
            if (buf.length < end) { compRx = buf.slice(off); break; }  // wait for the rest
            const payload = buf.slice(off + 3, end);
            if (t === PKT_COMP_RESULT) compHandleResult(payload);
            else compHandleEsr(payload);
            off = end;
        }
    });

    // --- LC measurement via FR sweep (direct, any probe pair) ----------
    // The tank may be wired across ANY two probes (TP1/TP2/TP3). Before
    // the sweep, CMD_COMP_LC_SCAN measures the DC (active) resistance of
    // every pair on the device: a parallel tank shows its coil DCR on
    // exactly the pair it spans, and that pair becomes the FR drive/sense
    // pair (legacy TP2->TP1 when no pair shows active resistance, e.g. a
    // series tank open at DC). We then sweep CMD_FR_STEP direct points
    // and find the resonance as the magnitude DIP, then solve L/C from
    // f0 + the known element. Magnitudes are normalised by the FR Direct
    // loopback calibration (getLFrRef/lFrRefAt, same as the inductor FR
    // sweep) before dip finding/display: raw counts droop hard towards the
    // ETS top (aperture sinc towards CLK/6), which fakes/masks dips and
    // skews baseline/BW/Q — worst on the 15 MHz ETS range.
    let lcFrRunning = false;
    let lcFrPending = null;   // {freq, resolve, timer}
    let lcFrBuf = new Uint8Array(0);
    microTester.addDataListener((data) => {
        if (!lcFrPending || !data || !data.length) return;
        const merged = new Uint8Array(lcFrBuf.length + data.length);
        merged.set(lcFrBuf);
        merged.set(data, lcFrBuf.length);
        lcFrBuf = merged;
        while (lcFrBuf.length >= 18) {
            if (lcFrBuf[0] !== PKT_FR_DATA || lcFrBuf[1] !== 15 || lcFrBuf[2] !== 0) { lcFrBuf = lcFrBuf.slice(1); continue; }
            const freq = (lcFrBuf[3] | (lcFrBuf[4] << 8) | (lcFrBuf[5] << 16) | (lcFrBuf[6] << 24)) >>> 0;
            const mode = lcFrBuf[7];   // echoed mode, or 0xFF when the firmware capture failed (value then 0)
            const value = (lcFrBuf[8] | (lcFrBuf[9] << 8) | (lcFrBuf[10] << 16) | (lcFrBuf[11] << 24)) >>> 0;
            let phaseCdeg = lcFrBuf[16] | (lcFrBuf[17] << 8);   // int16 LE, centidegrees vs drive phase 0
            if (phaseCdeg > 32767) phaseCdeg -= 65536;
            lcFrBuf = lcFrBuf.slice(18);
            if (lcFrPending && lcFrPending.freq === freq) {
                const p = lcFrPending;
                lcFrPending = null;
                clearTimeout(p.timer);
                p.resolve({ freq: freq, value: value, ok: mode !== 0xFF, phase: phaseCdeg / 100 });
            }
        }
    });

    // LC pair scan (CMD_COMP_LC_SCAN -> PKT_COMP_LC_PAIR): asks the device
    // which probe pair carries active DC resistance. Byte-stream listener
    // like the FR one above (packets are not dispatch-aligned).
    let lcScanPending = null;   // {resolve, timer}
    let lcScanBuf = new Uint8Array(0);
    microTester.addDataListener((data) => {
        if (!lcScanPending || !data || !data.length) return;
        const merged = new Uint8Array(lcScanBuf.length + data.length);
        merged.set(lcScanBuf);
        merged.set(data, lcScanBuf.length);
        lcScanBuf = merged;
        while (lcScanBuf.length >= 22) {
            if (lcScanBuf[0] !== PKT_COMP_LC_PAIR || lcScanBuf[1] !== 19 || lcScanBuf[2] !== 0) { lcScanBuf = lcScanBuf.slice(1); continue; }
            const u32 = (o) => (lcScanBuf[o] | (lcScanBuf[o + 1] << 8) | (lcScanBuf[o + 2] << 16) | (lcScanBuf[o + 3] << 24)) >>> 0;
            const r100 = (v) => (v === 0xFFFFFFFF) ? null : v / 100;   // ohms, null = no active R
            const scan = {
                found: lcScanBuf[3] !== 0,
                drive: lcScanBuf[4], sense: lcScanBuf[5],
                rdc: r100(u32(6)),
                pairs: [r100(u32(10)), r100(u32(14)), r100(u32(18))]   // TP1-TP2, TP1-TP3, TP2-TP3
            };
            lcScanBuf = lcScanBuf.slice(22);
            if (lcScanPending) {
                const p = lcScanPending;
                lcScanPending = null;
                clearTimeout(p.timer);
                p.resolve(scan);
            }
        }
    });

    function requestLcPair() {
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (lcScanPending) { lcScanPending = null; resolve(null); }
            }, 6000);
            lcScanPending = { resolve: resolve, timer: timer };
            microTester.sendCommand(CMD_COMP_LC_SCAN);
        });
    }

    // Snap a requested frequency to one the TP-drive (TIM3) PWM can really make.
    // The firmware programs the timer by rounded ticks (SYSCLK / N), while
    // the Goertzel bin uses the requested frequency verbatim. Near 1 MHz the
    // timer quantum is ~12-17 kHz, so an unsnapped request sits up to half a
    // quantum away from the measured bin and the magnitude collapses to ~0
    // (the sawtooth teeth and the double hump on the LC response curve).
    // Mirrors snapPwmFreq() in freqresp.js; floored, so the firmware tick
    // rounding reproduces exactly the same tick count.
    function lcSnapPwmFreq(f) {
        const clk = (typeof MT_PCLK2_HZ === 'number' && MT_PCLK2_HZ > 0) ? MT_PCLK2_HZ : 84000000;
        if (!isFinite(f) || f <= 0) return f;
        f = Math.min(42000000, Math.max(1, Math.round(f)));
        const period = Math.floor(clk / f);
        let best = f, bestErr = Infinity;
        for (let p = Math.max(2, period - 1); p <= period + 1; p++) {
            const presc = Math.floor(p / 65536) + 1;
            const ticks = Math.max(1, Math.floor(p / presc));
            const hw = Math.floor(clk / (ticks * presc));
            const err = Math.abs(hw - f);
            if (err < bestErr) { bestErr = err; best = hw; }
        }
        return Math.max(1, Math.min(42000000, best));
    }

    function requestLcFrPoint(freq) {
        freq = lcSnapPwmFreq(freq);
        return new Promise((resolve) => {
            const payload = new Uint8Array(5);
            payload[0] = freq & 0xFF; payload[1] = (freq >> 8) & 0xFF;
            payload[2] = (freq >> 16) & 0xFF; payload[3] = (freq >> 24) & 0xFF;
            payload[4] = 0;   // FR_MODE_DIRECT
            const timer = setTimeout(() => {
                if (lcFrPending && lcFrPending.freq === freq) { lcFrPending = null; resolve(null); }
            }, 4000);
            lcFrPending = { freq: freq, resolve: resolve, timer: timer };
            microTester.sendCommand(CMD_FR_STEP, payload);
        });
    }

    function endLcFrTest() {
        lcFrRunning = false;
        testing = false;
        if (compTestTimeoutTimer) { clearTimeout(compTestTimeoutTimer); compTestTimeoutTimer = null; }
        updateCompIndicator(false);
        btnTest.disabled = false;
        if (btnSmallCap) btnSmallCap.disabled = false;
        if (btnLcMode) btnLcMode.disabled = false;
        if (btnLcSweep) btnLcSweep.disabled = false;
    }

    // Calibrated return resistor (RL of the SENSE probe, nominal 680 ohm)
    // that the tank current flows through in FR Direct mode. Falls back to
    // nominal 680 when calibration is unavailable/out of range (same guard
    // as the calibration loader).
    function getLcReturnR(senseProbe) {
        const cal = (typeof window !== 'undefined') ? window.Calibration : null;
        const idx = (senseProbe >= 0 && senseProbe <= 2) ? senseProbe : 0;
        const v = (cal && cal.compRL) ? parseFloat(cal.compRL[idx]) : NaN;
        return (isFinite(v) && v >= 300 && v <= 1000) ? v : 680;
    }

    // Calibrated RH leg of a probe (nominal 470k ohm), same fallback guard
    // as the calibration loader. Used for operating-point currents through
    // the RH legs (e.g. diode Vf measured via 470k).
    function getCompRh(probe) {
        const cal = (typeof window !== 'undefined') ? window.Calibration : null;
        const idx = (probe >= 0 && probe <= 2) ? probe : 0;
        const v = (cal && cal.compRH) ? parseFloat(cal.compRH[idx]) : NaN;
        return (isFinite(v) && v >= 100000 && v <= 1000000) ? v : 470000;
    }

    // Find the resonance dip in sweep points [{f, mag}]. Shallow tanks
    // (heavy loading / small L/C ratio) can dip only a fraction of a percent
    // on the FR curve; the detector must see that small parabola without
    // mistaking noise, a single capture glitch, or the smooth HF roll-off
    // for a resonance. Algorithm:
    //  - noise floor from the median second difference of the sweep;
    //  - stage 1 scans local minima and compares each against shoulder bands
    //    on BOTH sides (R..2R points away), so a monotonic slope/roll-off has
    //    no two-sided prominence; the depth threshold adapts to the noise;
    //  - a local log-f parabola is least-squares fitted around each candidate
    //    (resonance dips are parabolic on a log frequency axis); a candidate
    //    must be concave-up, centred, and deeper than its fit residual;
    //  - stage 2 (zoom) re-tests the bottom against stage-1's shoulder
    //    baseline and requires the depression to persist over at least two
    //    samples (single-point glitches vanish; real resonances repeat), then
    //    refines f0 by the depth-weighted centroid and BW by half depth.
    function lcFindDip(pts, baselineOverride) {
        const res = { f0: 0, dipMag: 0, qLoaded: 0, bw: 0, baseline: 0, ratio: 0 };
        const isZoom = baselineOverride > 0;
        if (!pts || pts.length < (isZoom ? 3 : 5)) return res;
        const n = pts.length;
        const mags = pts.map(p => p.mag);
        const med = (arr) => {
            if (!arr.length) return 0;
            const s = arr.slice().sort((a, b) => a - b);
            return s[s.length >> 1];
        };
        // Noise sigma from median |second difference| / sqrt(6). Robust to
        // the dip itself (median over the whole sweep), so a smooth curve
        // gives a tiny floor while noisy captures raise the threshold.
        let noiseSigma = 0;
        {
            const d2 = [];
            for (let i = 1; i < n - 1; i++) d2.push(Math.abs(mags[i + 1] - 2 * mags[i] + mags[i - 1]));
            if (d2.length) {
                d2.sort((a, b) => a - b);
                noiseSigma = d2[d2.length >> 1] / (0.6745 * Math.sqrt(6));
            }
        }
        const medMag = Math.max(med(mags), 1e-6);
        if (!isFinite(noiseSigma) || noiseSigma < 0) noiseSigma = 0;
        const relNoise = noiseSigma / medMag;
        // Smallest accepted depth: 0.3% on a clean sweep, or 2.5x measured
        // noise when the sweep is jittery (keeps noise from reading as dip).
        const thr = Math.max(0.003, 2.5 * relNoise);
        const promMin = Math.max(0.0015, 0.5 * thr);

        // Least-squares parabola y = a*dx^2 + b*dx + c over nearby points,
        // dx = ln(f) - ln(f_center). Returns null if underdetermined.
        const fitParabola = (center, radius) => {
            const i0 = Math.max(0, center - radius), i1 = Math.min(n - 1, center + radius);
            const xc = Math.log(pts[center].f);
            let S0 = 0, S1 = 0, S2 = 0, S3 = 0, S4 = 0, T0 = 0, T1 = 0, T2 = 0;
            const xs = [], ys = [];
            for (let j = i0; j <= i1; j++) {
                const f = pts[j].f;
                if (!(f > 0) || !isFinite(f)) continue;
                const x = Math.log(f) - xc, y = mags[j];
                if (!isFinite(y)) continue;
                xs.push(x); ys.push(y);
                const x2 = x * x;
                S0++; S1 += x; S2 += x2; S3 += x2 * x; S4 += x2 * x2;
                T0 += y; T1 += x * y; T2 += x2 * y;
            }
            if (xs.length < 4) return null;
            // Solve 3x3 normal equations by Gaussian elimination.
            const M = [[S0, S1, S2, T0], [S1, S2, S3, T1], [S2, S3, S4, T2]];
            for (let c = 0; c < 3; c++) {
                let p = c;
                for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
                if (Math.abs(M[p][c]) < 1e-18) return null;
                if (p !== c) { const t = M[p]; M[p] = M[c]; M[c] = t; }
                const piv = M[c][c];
                for (let k = c; k < 4; k++) M[c][k] /= piv;
                for (let r = 0; r < 3; r++) {
                    if (r === c) continue;
                    const q = M[r][c];
                    if (!q) continue;
                    for (let k = c; k < 4; k++) M[r][k] -= q * M[c][k];
                }
            }
            const c0 = M[0][3], b = M[1][3], a = M[2][3];
            let sse = 0;
            for (let k = 0; k < xs.length; k++) {
                const e = ys[k] - (a * xs[k] * xs[k] + b * xs[k] + c0);
                sse += e * e;
            }
            const rms = Math.sqrt(sse / Math.max(1, xs.length - 3));
            const step = (xs.length > 1) ? (xs[xs.length - 1] - xs[0]) / (xs.length - 1) : 1;
            const xspan = (xs.length > 1) ? Math.max(Math.abs(xs[xs.length - 1]), Math.abs(xs[0])) : 0;
            return { a, b, c: c0, rms, step, xspan };
        };

        let idx = -1, baseline = 0;
        if (isZoom) {
            // Zoom window is centred on stage-1's dip, so its own median is
            // not the off-resonance baseline -- use stage-1's shoulders.
            baseline = baselineOverride;
            for (let i = 1; i < n - 1; i++) {
                if (idx < 0 || mags[i] < mags[idx]) idx = i;
            }
            if (idx <= 0 || !(baseline > 0) || !(mags[idx] > 0)) return res;
            const v = mags[idx];
            if (mags[idx - 1] <= v && mags[idx + 1] <= v) return res; // not a local bottom
            const depth = (baseline - v) / baseline;
            if (depth < thr) return res;
            // Persistence: a real resonance has a rounded bottom, so at
            // least two samples sit below half depth; one lonely sample is
            // treated as a capture glitch (unless the resolution left <5 pts).
            const vHalf = (baseline + v) / 2;
            let iL = idx, iR = idx;
            while (iL > 0 && mags[iL - 1] < vHalf) iL--;
            while (iR < n - 1 && mags[iR + 1] < vHalf) iR++;
            if (n >= 5 && (iR - iL + 1) < 2) return res;
            // Parabolic shape check around the minimum (log-f axis). Fit
            // over the below-half-depth valley rather than 5 points on the
            // zoom's very dense grid, where the curvature is buried in noise.
            const span = iR - iL + 1;
            const rad = Math.max(2, Math.round(span / 2));
            const pf = fitParabola(idx, rad);
            if (pf) {
                if (!(pf.a > 0)) return res;
                const xv = -pf.b / (2 * pf.a);
                if (Math.abs(xv) > 1.25 * Math.max(pf.xspan, 1e-12)) return res;
                const yv = pf.c - pf.b * pf.b / (4 * pf.a);
                const fitDepth = (baseline - yv) / baseline;
                if (fitDepth < thr * 0.7) return res;
                if (fitDepth < 1.2 * pf.rms) return res;
            }
        } else {
            // Shoulder bands: R points wide, starting R points away from the
            // candidate. R ~ 4% of the sweep (16 pts for 400) is outside a
            // narrow tank dip yet local enough to follow tilt. Near a sweep
            // edge shrink R so a dip close to the band top still has both
            // shoulders.
            const Rbase = Math.max(3, Math.min(40, Math.round(n * 0.04)));
            let bestScore = 0, bestBase = 0;
            for (let i = 1; i < n - 1; i++) {
                const v = mags[i];
                if (v > mags[i - 1] || v > mags[i + 1]) continue;
                if (v >= mags[i - 1] && v >= mags[i + 1]) continue; // flat plateau
                const R = Math.min(Rbase, Math.floor(Math.min(i, n - 1 - i) / 2));
                if (R < 2) continue;
                const lEnd = i - R, lStart = Math.max(0, i - 2 * R);
                const rStart = i + R, rEnd = Math.min(n, i + 2 * R);
                if (lEnd - lStart < 2 || rEnd - rStart < 2) continue;
                const baseL = med(mags.slice(lStart, lEnd));
                const baseR = med(mags.slice(rStart, rEnd));
                if (!(baseL > 0 && baseR > 0)) continue;
                const baseAt = Math.sqrt(baseL * baseR);
                const depth = (baseAt - v) / baseAt;
                if (depth < thr) continue;
                if ((baseL - v) / baseL < promMin) continue;
                if ((baseR - v) / baseR < promMin) continue;
                // Log-f parabola fit: smooth rounded valley, not a one-sided
                // step or a jagged outlier. Fit radius follows the valley's
                // half-depth width, so broad shallow dips are judged by their
                // curvature instead of four nearly flat bottom samples.
                const vHalf0 = (baseAt + v) / 2;
                let sL = i, sR = i;
                while (sL > 0 && mags[sL - 1] < vHalf0) sL--;
                while (sR < n - 1 && mags[sR + 1] < vHalf0) sR++;
                const fitRad = Math.max(2, Math.min(12, Math.ceil((sR - sL + 1) / 2)));
                const pf = fitParabola(i, fitRad);
                if (!pf || !(pf.a > 0)) continue;
                const xv = -pf.b / (2 * pf.a);
                if (Math.abs(xv) > 1.25 * Math.max(pf.xspan, 1e-12)) continue;
                const yv = pf.c - pf.b * pf.b / (4 * pf.a);
                const fitDepth = (baseAt - yv) / baseAt;
                if (fitDepth < thr * 0.8) continue;
                if (fitDepth < 1.2 * pf.rms) continue;
                if (depth > bestScore) { bestScore = depth; idx = i; bestBase = baseAt; }
            }
            if (idx < 0) return res;
            baseline = bestBase;
        }
        res.baseline = baseline;
        res.dipMag = mags[idx];
        res.f0 = pts[idx].f;
        // Half-depth crossings first (log-f interp): the resonance centre
        // is their geometric midpoint -- far more robust than a parabola
        // through three noisy points on the flat dip bottom (the zoom
        // window is only BW*1.2 wide, so its bottom is wide and flat).
        const vHalf = (baseline + res.dipMag) / 2;
        const crossLogF = (i0, i1) => {
            const y0 = pts[i0].mag, y1 = pts[i1].mag;
            if (y1 === y0) return Math.log(pts[i1].f);
            const t = (vHalf - y0) / (y1 - y0);
            return Math.log(pts[i0].f) + t * (Math.log(pts[i1].f) - Math.log(pts[i0].f));
        };
        let fLo = 0, fHi = 0;
        for (let i = idx; i > 0; i--) {
            if (pts[i - 1].mag >= vHalf) { fLo = Math.exp(crossLogF(i, i - 1)); break; }
        }
        for (let i = idx; i < n - 1; i++) {
            if (pts[i + 1].mag >= vHalf) { fHi = Math.exp(crossLogF(i, i + 1)); break; }
        }
        // Centre = depth-weighted centroid (log f) over the contiguous
        // below-half-depth region around the minimum: averages the whole
        // flat bottom instead of trusting two crossing points on a sloped
        // baseline (and still works when a crossing falls outside a
        // narrow zoom window on one side).
        let iL = idx, iR = idx;
        while (iL > 0 && pts[iL - 1].mag < vHalf) iL--;
        while (iR < n - 1 && pts[iR + 1].mag < vHalf) iR++;
        let wSum = 0, xSum = 0;
        for (let i = iL; i <= iR; i++) {
            const w = vHalf - pts[i].mag;
            if (w <= 0) continue;
            wSum += w;
            xSum += w * Math.log(pts[i].f);
        }
        if (wSum > 0) res.f0 = Math.round(Math.exp(xSum / wSum));
        if (fLo > 0 && fHi > fLo) {
            res.bw = fHi - fLo;
        } else if (fLo > 0 && res.f0 > fLo) {
            res.bw = 2 * (res.f0 - fLo);
        } else if (fHi > 0 && fHi > res.f0) {
            res.bw = 2 * (fHi - res.f0);
        }
        if (res.bw > 0) res.qLoaded = res.f0 / res.bw;
        if (res.baseline > 0 && res.dipMag > 0) res.ratio = res.dipMag / res.baseline;
        return res;
    }

    async function runLcFrSweep() {
        const limit = compEtsSafeHiHz(compFrLimitHz());   // sweep hi: realtime ceiling, or min(15 MHz, CLK/8) with ETS on (Settings)
        const ref = getLFrRef();   // FR Direct loopback cal for mag normalisation (same ref as L-FR)
        // 1) Find which probe pair has the tank: DC-resistance scan of all
        //    pairs. No active R anywhere (nothing wired, or a series tank
        //    open at DC) -> legacy TP2 -> TP1 pair, as before.
        let lcDrive = 1, lcSense = 0, lcRdc = null;
        const scan = await requestLcPair();
        if (!testing) return;   // cancelled while scanning
        const probeNames = ['TP1', 'TP2', 'TP3'];
        const fmtR = (r) => (r === null || r === undefined) ? 'open' : (r >= 100 ? r.toFixed(1) : r.toFixed(2)) + ' Ω';
        if (scan) {
            compLog(`[LC-SCAN] DC R TP1-TP2=${fmtR(scan.pairs[0])} TP1-TP3=${fmtR(scan.pairs[1])} TP2-TP3=${fmtR(scan.pairs[2])}`, 'calc');
        }
        if (scan && scan.found && scan.drive >= 0 && scan.drive <= 2 && scan.sense >= 0 && scan.sense <= 2 && scan.drive !== scan.sense) {
            lcDrive = scan.drive; lcSense = scan.sense; lcRdc = scan.rdc;
            compLog(`[LC-SCAN] tank pair ${probeNames[lcDrive]} -> ${probeNames[lcSense]} (Rdc ${fmtR(lcRdc)})`, 'calc');
        } else {
            compLog('[LC-SCAN] no pair with active DC resistance — falling back to legacy TP2 -> TP1', 'warn');
        }
        await microTester.sendCommand(CMD_FR_START, new Uint8Array([
            0, 7,
            limit & 0xFF, (limit >> 8) & 0xFF, (limit >> 16) & 0xFF, (limit >> 24) & 0xFF,
            16, lcDrive, lcSense, compEtsEnabled() ? 1 : 0
        ]));
        const nPts = getLcFrPoints();
        const sweepRange = async (lo, hi) => {
            const out = [];
            const step = Math.pow(hi / lo, 1 / Math.max(1, nPts - 1));
            let lastF = 0;
            for (let f = lo; f <= hi && testing; f *= step) {
                const rf = lcSnapPwmFreq(Math.round(f));
                if (rf === lastF) continue;   // same hardware frequency as the previous grid point
                lastF = rf;
                let r = await requestLcFrPoint(rf);
                if (testing && (!r || !r.ok)) r = await requestLcFrPoint(rf);   // one retry on a failed capture
                // Drop noise-floor points (raw ~0 around the CLK/6 aperture
                // null): their ratio to refMag is meaningless and would fake
                // a dip (same guard as L-FR). Otherwise store the normalised
                // magnitude (mag/refMag, ~1 off resonance with a real cal);
                // raw counts kept for reference/logging only.
                if (r && r.ok && r.value >= 60) {
                    const href = lFrRefAt(ref, r.freq);
                    out.push({ f: r.freq, mag: r.value / (href.mag || 2613), rawMag: r.value });
                }
            }
            return out;
        };
        compLog(`[LC-FR] sweep 200..${limit} Hz TP${lcDrive + 1}->TP${lcSense + 1}, ref=${ref.real ? 'FR Direct cal (' + ref.profile + (ref.profile !== ref.wantProfile ? ', fallback' : '') + ')' : 'THEORETICAL (no Direct cal in ' + ref.wantProfile + ' — calibrate FR Direct loopback with ETS ' + (ref.ets ? 'ON' : 'OFF') + ')'}`, 'calc');
        const pts = await sweepRange(200, limit);
        let dip = lcFindDip(pts);
        let zoomPts = null;
        const makeResult = (d, zp) => ({
            type: 32, pinA: lcDrive, pinB: lcSense, pinC: 3 - (lcDrive + lcSense),
            value1: d.f0, value2: 0, value3: 0, flags: 0, vloss: 0,
            _lcRdc: lcRdc,
            _lcsweep: { points: pts, f0: d.f0, peak: d.dipMag },
            _lcsweepZoom: zp ? { points: zp, f0: d.f0, peak: d.dipMag } : null,
            _lcq: d.ratio > 0 ? { qLoaded: d.qLoaded, bw: d.bw, ratio: d.ratio, baseline: d.baseline, dipMag: d.dipMag } : null
        });
        // Show the first (coarse) result right away for clear dips, then
        // refine with zoom. Shallow candidates wait for zoom confirmation so
        // a single-point glitch never flashes a fake f0 in the result card.
        if (testing && dip.f0 > 0) {
            compLog(`[LC-FR] stage1 ${pts.length} points, dip f0=${dip.f0} Hz (min ${dip.dipMag.toFixed(3)}, BW ${Math.round(dip.bw)} Hz, Qload ${dip.qLoaded ? dip.qLoaded.toFixed(1) : '-'}, ratio ${dip.ratio ? dip.ratio.toFixed(3) : '-'})`, 'calc');
            if (dip.ratio > 0 && dip.ratio <= 0.75) {
                lastCompResult = makeResult(dip, null);
                displayResult(lastCompResult);
            }
        }
        // Second pass: same point count over BW*1.2 around the dip for a
        // much denser sampling of the resonance region. Never zoom narrower
        // than ~4 coarse grid steps: with hardware frequency snapping a tiny
        // window can contain only 1-2 real frequencies, which cannot confirm
        // a rounded bottom or reject a single-point capture glitch.
        if (testing && dip.f0 > 0 && dip.bw > 0) {
            const gridStep = dip.f0 * Math.log(limit / 200) / Math.max(1, nPts - 1);
            const halfW = Math.min(dip.f0 * 0.15, Math.max(0.6 * dip.bw, 2 * gridStep));
            const zlo = Math.max(20, dip.f0 - halfW);
            const zhi = Math.min(limit, dip.f0 + halfW);
            if (zhi > zlo) {
                const zp = await sweepRange(zlo, zhi);
                if (testing) {
                    const zd = lcFindDip(zp, dip.baseline);
                    if (zd.f0 > 0) {
                        compLog(`[LC-FR] zoom ${zp.length} pts ${Math.round(zlo)}..${Math.round(zhi)} Hz -> f0=${zd.f0} Hz (BW ${Math.round(zd.bw)} Hz)`, 'calc');
                        dip = zd;
                        zoomPts = zp;
                    } else if (zp.length >= 5 || !(dip.ratio > 0 && dip.ratio <= 0.5)) {
                        // A real resonance reproduces in the dense zoom
                        // sweep; a lone glitch does not. Drop the stage-1
                        // candidate instead of reporting a false tank.
                        compLog(`[LC-FR] zoom ${zp.length} pts ${Math.round(zlo)}..${Math.round(zhi)} Hz found no repeatable dip — rejecting candidate f0=${dip.f0} Hz`, 'warn');
                        dip = { f0: 0, dipMag: 0, qLoaded: 0, bw: 0, baseline: 0, ratio: 0 };
                        zoomPts = null;
                    }
                }
            }
        }
        microTester.sendCommand(CMD_FR_STOP);
        lcFrRunning = false;
        if (!testing) return;   // cancelled via compStop
        compLog(`[LC-FR] final f0=${dip.f0} Hz (min ${dip.dipMag.toFixed(3)}, BW ${Math.round(dip.bw)} Hz, Qload ${dip.qLoaded ? dip.qLoaded.toFixed(1) : '-'}, ratio ${dip.ratio ? dip.ratio.toFixed(3) : '-'})`, 'calc');
        lastCompResult = makeResult(dip, zoomPts);
        endLcFrTest();
        displayResult(lastCompResult);
    }

    // --- Inductance via FR sweep (АЧХ/ФЧХ), auto after inductor detect ---
    // Same divider as LC/ESR-FR: drive -> L -> sense probe with known RL
    // return. Model Z(f) = R + j*w*L, H = RL/(RL+Z); joint fit of (L, R,
    // complex alpha, tau) absorbs refMag/refPhase scale errors. L0/Rdc0
    // from the firmware result centre the sweep and the R grid.
    function getLFrRef() {
        const hz = (typeof MT_SYSCLK_HZ === 'number' && MT_SYSCLK_HZ > 0) ? MT_SYSCLK_HZ : 84000000;
        const ets = compEtsEnabled();
        const baseProfile = hz >= 110000000 ? 'oc120' : (hz >= 90000000 ? 'oc96' : 'stock84');
        const wantProfile = ets ? baseProfile + '_ets' : baseProfile;
        // Prefer the profile matching the current ETS setting, but fall
        // back to the other ETS-state slot of the same clock: points at or
        // below the realtime ceiling are measured identically in both
        // (firmware ETS only kicks in above it), so a loopback calibration
        // made with ETS off still normalises the low part of an ETS sweep
        // (and vice versa) instead of silently degrading to the flat
        // theoretical reference. Only the matching profile covers the
        // ETS-only range above the realtime ceiling.
        const profiles = ets ? [wantProfile, baseProfile] : [wantProfile, baseProfile + '_ets'];
        let pts = [];
        let usedProfile = null;
        for (const profile of profiles) {
            let raw = null;
            try { raw = localStorage.getItem('mt_fr_cal_v1_' + profile); } catch (e) { /* ignore */ }
            if (!raw && profile === 'stock84') { try { raw = localStorage.getItem('mt_fr_cal_v1'); } catch (e) { /* ignore */ } }
            if (!raw) continue;
            // Realtime loopback sits near ~2600 counts; ETS loopback droops
            // at HF (aperture/driver rolloff), so accept lower magnitudes
            // in the ETS slot (points near the CLK/6 null still fall out).
            const magMin = profile.slice(-4) === '_ets' ? 200 : 1500;
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed.ref) && parsed.phaseRef === 2) {
                    pts = parsed.ref
                        .filter(p => ((p.mode | 0) === 0) && !p.isDefault && p.value > 0 && isFinite(p.phase))
                        .map(p => ({ f: p.freq >>> 0, mag: p.value >>> 0, phase: p.phase }))
                        .filter(p => p.f > 0 && p.mag >= magMin && p.mag <= 3000)
                        .sort((a, b) => a.f - b.f);
                }
            } catch (e) { /* ignore */ }
            if (pts.length >= 2) { usedProfile = profile; break; }
            pts = [];
        }
        return { pts: pts, real: pts.length >= 2, profile: usedProfile, wantProfile: wantProfile, ets: ets };
    }

    function lFrRefAt(ref, f) {
        if (!ref || !ref.pts.length) return { mag: 2613, phase: 0 };
        const pts = ref.pts;
        if (f <= pts[0].f) return { mag: pts[0].mag, phase: pts[0].phase };
        const last = pts[pts.length - 1];
        if (f >= last.f) return { mag: last.mag, phase: last.phase };
        let lo = 0, hi = pts.length - 1;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].f < f) lo = mid; else hi = mid; }
        const a = pts[lo], b = pts[hi];
        const t = (Math.log(f) - Math.log(a.f)) / (Math.log(b.f) - Math.log(a.f));
        return {
            mag: Math.exp(Math.log(a.mag) + t * (Math.log(b.mag) - Math.log(a.mag))),
            phase: a.phase + t * (b.phase - a.phase)
        };
    }

    // АЧХ only (magnitude): |H| vs log frequency. Cyan = points fitting the
    // magnitude model (residual < 3%), grey = rejected. Dashed amber: |H|=1
    // line and f0f where wL = RL (fitted L). Block wrapper so the details
    // table/text below always starts on its own full-width line.
    function buildLFrSweepSvg(lfr) {
        const pts = lfr && lfr.pts;
        if (!pts || pts.length < 2) return '';
        const W = 340, padL = 8, padR = 8;
        const topY = 6, topH = 86;
        const H = topY + topH + 14;
        const fMin = pts[0].f, fMax = Math.max(pts[pts.length - 1].f, fMin * 1.01);
        const lfMin = Math.log10(fMin), lfSpan = Math.max(0.01, Math.log10(fMax) - lfMin);
        const X = (f) => padL + (Math.log10(Math.max(fMin, f)) - lfMin) / lfSpan * (W - padL - padR);
        const yBot = topY + topH;
        const yMag = (h) => yBot - Math.min(1.05, Math.max(0, h)) / 1.05 * topH;
        let d = '';
        pts.forEach((p, i) => { d += (i === 0 ? 'M' : 'L') + X(p.f).toFixed(1) + ',' + yMag(p.hMag).toFixed(1) + ' '; });
        let dots = '';
        for (const p of pts) {
            dots += `<circle cx="${X(p.f).toFixed(1)}" cy="${yMag(p.hMag).toFixed(1)}" r="1.8" fill="${p.valid ? '#38bdf8' : '#475569'}"/>`;
        }
        let f0Line = '';
        if (lfr.f0fit >= fMin && lfr.f0fit <= fMax) {
            const x = X(lfr.f0fit).toFixed(1);
            f0Line = `<line x1="${x}" y1="${topY}" x2="${x}" y2="${yBot}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="3,2"/>`;
        }
        const textCol = (lfr.dropDb !== undefined && lfr.dropDb >= lfr.dropThDb) ? '#22c55e' : '#f87171';
        // Vertical marker: frequency where the curve reaches the selected dB
        // drop threshold (interpolated in log-frequency between points).
        let thrLine = '';
        if (lfr.dropDb !== undefined && pts[0].hMag > 0) {
            const hThr = pts[0].hMag * Math.pow(10, -lfr.dropThDb / 20);
            let xCross = null;
            for (let i = 1; i < pts.length; i++) {
                if (pts[i].hMag <= hThr) {
                    const a = pts[i - 1], b = pts[i];
                    const da = a.hMag - hThr, db = b.hMag - hThr;
                    const t = (da - db) !== 0 ? Math.max(0, Math.min(1, da / (da - db))) : 1;
                    const lf = Math.log10(a.f) + t * (Math.log10(b.f) - Math.log10(a.f));
                    xCross = padL + (lf - lfMin) / lfSpan * (W - padL - padR);
                    break;
                }
            }
            if (xCross !== null) {
                const x = xCross.toFixed(1);
                const anchor = xCross > W - padR - 34 ? 'end' : 'start';
                const tx = anchor === 'end' ? (xCross - 3).toFixed(1) : (xCross + 3).toFixed(1);
                thrLine = `<line x1="${x}" y1="${topY}" x2="${x}" y2="${yBot}" stroke="${textCol}" stroke-width="1" stroke-dasharray="2,2"/>` +
                    `<text x="${tx}" y="${H - 3}" fill="${textCol}" font-size="8" text-anchor="${anchor}">-${lfr.dropThDb} dB</text>`;
            }
        }
        const mid = pts[Math.floor(pts.length / 2)];
        const axisCol = '#334155';
        return `<div style="display:block">` +
            `<svg viewBox="0 0 ${W} ${H}" class="comp-schematic" style="max-width:340px">` +
            `<rect x="${padL}" y="${topY}" width="${W - padL - padR}" height="${topH}" fill="none" stroke="${axisCol}"/>` +
            `<line x1="${padL}" y1="${yMag(1)}" x2="${W - padR}" y2="${yMag(1)}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="3,2"/>` +
            f0Line + thrLine +
            `<path d="${d}" fill="none" stroke="#38bdf8" stroke-width="1"/>` +
            dots +
            `<text x="${padL}" y="${H - 3}" fill="#64748b" font-size="8">${lcFmtFreq(fMin)}</text>` +
            `<text x="${W - padR}" y="${H - 3}" fill="#64748b" font-size="8" text-anchor="end">${lcFmtFreq(fMax)}</text>` +
            `</svg></div>`;
    }

    async function runLFrSweep(r, opts) {
        const checkShort = !!(opts && opts.checkShort);
        const checkResistor = !!(opts && opts.checkResistor);
        const probeOnly = checkShort || checkResistor;
        // Resistor/short check mode: no L estimate yet — centre the sweep on
        // 100 uH and seed R from the measured DC resistance; the FR fit then
        // decides resistor/short vs inductor.
        const L0 = probeOnly ? 100e-6 : r.value1 * 1e-9;   // firmware L in nH -> H
        if (!(L0 > 0)) { r._lFrPending = false; return; }
        let roff = 0;
        if (typeof window.Calibration !== 'undefined' && window.Calibration.compOffsetR) roff = window.Calibration.compOffsetR;
        const Rdc0 = probeOnly ? Math.max(0.01, r.value1 / 100) : Math.max(0, (r.value2 || 0) - roff) / 100;
        let drv = [1, 0, 2].find(p => p === r.pinA || p === r.pinB);
        let sen = (drv === r.pinA) ? r.pinB : r.pinA;
        if (drv === sen || drv === undefined || sen === undefined) { r._lFrPending = false; return; }
        const RL = getLcReturnR(sen);
        const f0 = RL / (2 * Math.PI * L0);   // wL = RL centre frequency
        const limit = compFrLimitHz();   // realtime ceiling, or 15 MHz with ETS on (Settings)
        const ref = getLFrRef();
        // АЧХ всегда до максимально возможной частоты FR (потолок по клоку;
        // с ETS — 15 МГц); низ — от 10 Гц или f0/50, что выше. Если f0 далеко
        // за потолком (крошечная L), фит вырожден — свип пропускаем.
        // Решение принимается только по первому спаду кривой (точки после
        // первого минимума |H| в фит/детект не идут, см. fitPtsAll ниже),
        // поэтому свип можно гонять полным диапазоном: хвост выше SRF /
        // артефактов тракта на результат не влияет.
        const lo = Math.max(10, f0 / 50);
        const hi = limit;
        if (!(hi > lo * 10) || f0 > hi * 3) { r._lFrPending = false; displayResult(r); return; }
        compLog(`[L-FR] sweep ${Math.round(lo)}..${Math.round(hi)} Hz TP${drv + 1}->TP${sen + 1}, RL=${RL} Ω, L0=${(L0 * 1e6).toFixed(1)}uH, ref=${ref.real ? 'FR Direct cal (' + ref.profile + (ref.profile !== ref.wantProfile ? ', fallback' : '') + ')' : 'THEORETICAL (no Direct cal in ' + ref.wantProfile + ' — calibrate FR Direct loopback with ETS ' + (ref.ets ? 'ON' : 'OFF') + ')'}`, 'calc');
        testing = true;
        lcFrRunning = true;
        updateCompIndicator(true);
        statusEl.innerText = 'Measuring L (FR sweep)...';
        statusEl.className = 'comp-status testing';
        btnTest.disabled = true;
        if (btnSmallCap) btnSmallCap.disabled = true;
        if (btnLcMode) btnLcMode.disabled = true;
        if (btnLcSweep) btnLcSweep.disabled = true;
        let lAbort = false;
        const nPts = getLcFrPoints();   // same points setting as the LC meter
        const lTimer = setTimeout(() => {
            lAbort = true;
            compLog('[L-FR] sweep timeout, using collected points', 'err');
            if (lcFrPending) { clearTimeout(lcFrPending.timer); const p = lcFrPending; lcFrPending = null; p.resolve(null); }
        }, Math.min(600000, Math.max(90000, nPts * 400)));
        await microTester.sendCommand(CMD_FR_START, new Uint8Array([
            0, 7,
            limit & 0xFF, (limit >> 8) & 0xFF, (limit >> 16) & 0xFF, (limit >> 24) & 0xFF,
            16, drv, sen, compEtsEnabled() ? 1 : 0
        ]));
        const pts = [];
        const step = Math.pow(hi / lo, 1 / Math.max(1, nPts - 1));   // LC-meter points setting
        let lastF = 0;
        for (let f = lo; f <= hi && testing && !lAbort; f *= step) {
            const rf = lcSnapPwmFreq(Math.round(f));
            if (rf === lastF) continue;
            lastF = rf;
            // Firmware already phasor-averages repeats inside fr_measure_ac,
            // so a single host request per point is enough (was 3x slower).
            let sumMag = 0, sumPhase = 0, done = 0, freq = rf;
            for (let k = 0; k < 1 && testing && !lAbort; k++) {
                let res = await requestLcFrPoint(rf);
                if (!lAbort && testing && (!res || !res.ok)) res = await requestLcFrPoint(rf);
                if (res && res.ok) {
                    sumMag += res.value;   // FR only: arithmetic mean of magnitudes
                    if (isFinite(res.phase)) sumPhase += res.phase;
                    done++;
                    freq = res.freq;
                }
            }
            if (done > 0) {
                pts.push({ f: freq, mag: sumMag / done, phase: sumPhase / done });
            }
        }
        clearTimeout(lTimer);
        microTester.sendCommand(CMD_FR_STOP);
        lcFrRunning = false;
        if (!testing) return;   // cancelled via compStop
        // Drop noise-floor points (raw mag ~0 around the CLK/6 aperture
        // null): their ratio to refMag is meaningless, and a single such
        // dip would fake a huge droop -> false inductance.
        for (let i = pts.length - 1; i >= 0; i--) {
            if (!(pts[i].mag >= 60)) pts.splice(i, 1);
        }
        const wrapDeg = (d) => ((d + 180) % 360 + 360) % 360 - 180;
        for (const p of pts) {
            const href = lFrRefAt(ref, p.f);
            p.hMag = p.mag / href.mag;
            p.refMag = href.mag;
            // Phase vs the loopback reference (degrees; theoretical ref = 0,
            // firmware already refers loopback phase to ~0 deg). A series
            // inductor lags: hPhase < 0 and grows with f.
            p.hPhase = wrapDeg((isFinite(p.phase) ? p.phase : 0) - (isFinite(href.phase) ? href.phase : 0));
            p.valid = false;
        }
        // Phase is used only when the firmware actually reports it (an
        // all-zero phase column means old firmware / dead sync: fall back
        // to the magnitude-only fit below).
        const usePhase = pts.length >= 8 && pts.some(p => Math.abs(p.hPhase) > 0.01);
        for (const p of pts) {
            const pr = p.hPhase * Math.PI / 180;
            p.yRe = p.hMag * Math.cos(pr);
            p.yIm = p.hMag * Math.sin(pr);
        }
        // Median phase lag over the last few sweep points (degrees).
        let phaseLagTop = 0;
        if (pts.length) {
            const lags = pts.slice(-Math.min(5, pts.length)).map(p => -p.hPhase).sort((a, b) => a - b);
            phaseLagTop = lags[Math.floor(lags.length / 2)];
        }
        // With a real loopback phase calibration the residual delay slope
        // is removed by the reference; without one a residual of ~1 SYSCLK
        // tick already fakes several degrees at the sweep top, so demand a
        // larger lag before treating phase as inductance evidence.
        const phaseLagTh = ref.real ? 3 : 8;
        let phaseEvidence = usePhase && phaseLagTop >= phaseLagTh;
        // Judge only by the FIRST droop: fit/detect use points up to the
        // first significant |H| minimum (droop >= ~3 dB, then a confirmed
        // recovery — two consecutive rises or +25% above the minimum).
        // Everything after it (self-resonance recovery, ETS/chain artefacts
        // near CLK/6, second droops) is display-only. If |H| falls all the
        // way to the sweep top, the first droop is the whole curve.
        let fitPtsAll = pts;
        {
            const h0 = pts.length ? pts[0].hMag : 0;
            let curMin = Infinity, curMinIdx = -1, rises = 0;
            for (let i = 0; i < pts.length; i++) {
                const h = pts[i].hMag;
                if (!(h > 0)) continue;
                if (h < curMin) { curMin = h; curMinIdx = i; rises = 0; }
                else if (curMinIdx >= 0 && h0 > 0 && curMin <= 0.7 * h0 && h > curMin) {
                    rises++;
                    if (rises >= 2 || h > 1.25 * curMin) break;
                }
            }
            if (curMinIdx >= 0 && curMinIdx < pts.length - 1 && h0 > 0 && curMin <= 0.7 * h0 && rises > 0) {
                fitPtsAll = pts.slice(0, curMinIdx + 1);
                compLog(`[L-FR] first droop ends at ${Math.round(pts[curMinIdx].f)} Hz (|H|min=${curMin.toFixed(3)}); judging by first droop only (${fitPtsAll.length}/${pts.length} pts)`, 'calc');
            }
        }
        const dropThDb = getLIndDropDb();
        // ETS: analyse only the truncated AFC — points up to the frequency
        // where |H| first falls by the user-selected Inductance Detect Drop
        // (the same crossing the SVG threshold marker draws). The full swept
        // curve stays in pts (r._lFr.pts) for display; only fit/detect/
        // fallbacks below restrict to fitPtsAll. This keeps the deep ETS tail
        // (self-resonance recovery, aperture/driver rolloff far above the
        // corner) out of the fit. No crossing (flat part) -> nothing to cut,
        // the first-droop set is analysed as-is.
        let etsCutF = null, etsCutIdx = -1;
        if (compEtsEnabled() && fitPtsAll.length >= 2 && fitPtsAll[0].hMag > 0) {
            const hThr = fitPtsAll[0].hMag * Math.pow(10, -dropThDb / 20);
            for (let i = 1; i < fitPtsAll.length; i++) {
                if (fitPtsAll[i].hMag <= hThr) {
                    const a = fitPtsAll[i - 1], b = fitPtsAll[i];
                    const da = a.hMag - hThr, db = b.hMag - hThr;
                    const t = (da - db) !== 0 ? Math.max(0, Math.min(1, da / (da - db))) : 1;
                    etsCutF = Math.exp(Math.log(a.f) + t * (Math.log(b.f) - Math.log(a.f)));
                    etsCutIdx = i;
                    break;
                }
            }
            if (etsCutIdx >= 1) {
                fitPtsAll = fitPtsAll.slice(0, etsCutIdx + 1);
                // Phase evidence must come from the analysed (truncated) part.
                const lags = fitPtsAll.slice(-Math.min(5, fitPtsAll.length)).map(p => -p.hPhase).sort((x, y) => x - y);
                phaseLagTop = lags[Math.floor(lags.length / 2)];
                phaseEvidence = usePhase && phaseLagTop >= phaseLagTh;
                compLog(`[L-FR] ETS analysis truncated at ${Math.round(etsCutF)} Hz (-${dropThDb} dB crossing, ${fitPtsAll.length}/${pts.length} pts analysed; full AFC shown)`, 'calc');
            } else {
                etsCutF = null;
                etsCutIdx = -1;
            }
        }
        // АЧХ droop from the first sweep point to the minimum of the analysed
        // set (positive dB when the curve falls; a short stays flat near 0 dB).
        const minHMag = fitPtsAll.reduce((m, p) => (p.hMag > 0 && p.hMag < m) ? p.hMag : m, Infinity);
        const dropDb = (fitPtsAll.length >= 2 && fitPtsAll[0].hMag > 0 && isFinite(minHMag))
            ? 20 * Math.log10(fitPtsAll[0].hMag / minHMag) : 0;
        if (pts.length) {
            const mid = pts[Math.floor(pts.length / 2)];
            compLog(`[L-FR] |H| first=${pts[0].hMag.toFixed(3)} mid=${mid.hMag.toFixed(3)} last=${pts[pts.length - 1].hMag.toFixed(3)} (mag/refMag; refMag first=${Math.round(pts[0].refMag)} mid=${Math.round(mid.refMag)} last=${Math.round(pts[pts.length - 1].refMag)}; mag mid=${Math.round(mid.mag)})`, 'calc');
        }
        // Complex (magnitude + phase) fit when phase is reported, else
        // magnitude-only: H(f) = alpha * Zload/(R + jwL + Zload) with
        // Zload = RL || 1/(jwC). The sense-node capacitance C (ADC pin +
        // trace + leads, tens of pF) is NOT in the loopback calibration (its
        // source is low-Z, so the pole vanishes there), but with a real
        // inductor it interacts with L: below the L*C resonance it flattens
        // the magnitude droop (the corner wL ~= RL only fixes L once the
        // sweep actually crosses it). For small coils (tens of uH) the
        // realtime sweep top (<=2 MHz) stays well below that corner, the
        // droop is a fraction of a dB, and a magnitude-only fit / the
        // Cp-free droop fallback read tens of percent low (e.g. a true
        // 33 uH with ~25 pF fixture shows ~0.5 dB of droop and falls back
        // to ~19 uH). The phase lag at the sweep top is tens of degrees in
        // the same situation and, jointly with the magnitude, separates L
        // from C. Closed-form complex alpha per (L,R,C); grid over L
        // (around L0) x R x C + refine.
        let lH = null, fitAlpha = null, fitR = null, fitRms = null, fitOk = false;
        if (fitPtsAll.length >= 8) {
            const modelMag0 = (f, L, R, Cp) => {
                const w = 2 * Math.PI * f;
                const a = 1 / RL, b = w * (Cp || 0);
                const den = a * a + b * b;
                const zr = a / den, zi = -b / den;
                const tr = R + zr, ti = w * L + zi;
                return Math.sqrt(zr * zr + zi * zi) / Math.sqrt(tr * tr + ti * ti);
            };
            const modelC0 = (f, L, R, Cp) => {
                const w = 2 * Math.PI * f;
                const a = 1 / RL, b = w * (Cp || 0);
                const den = a * a + b * b;
                const zr = a / den, zi = -b / den;
                const tr = R + zr, ti = w * L + zi;
                const dd = tr * tr + ti * ti;
                return { re: (zr * tr + zi * ti) / dd, im: (zi * tr - zr * ti) / dd };
            };
            const cCands = [0, 10e-12, 20e-12, 35e-12, 55e-12, 85e-12, 120e-12, 170e-12];
            const rssFor = (usePts, L, R, Cp) => {
                if (usePhase) {
                    let numRe = 0, numIm = 0, den = 0;
                    const models = new Array(usePts.length);
                    for (let i = 0; i < usePts.length; i++) {
                        const m0 = modelC0(usePts[i].f, L, R, Cp);
                        models[i] = m0;
                        den += m0.re * m0.re + m0.im * m0.im;
                        numRe += usePts[i].yRe * m0.re + usePts[i].yIm * m0.im;
                        numIm += usePts[i].yIm * m0.re - usePts[i].yRe * m0.im;
                    }
                    if (!(den > 0)) return null;
                    const aRe = numRe / den, aIm = numIm / den;
                    const aMag = Math.hypot(aRe, aIm);
                    if (!(aMag > 0)) return null;
                    let rss = 0;
                    for (let i = 0; i < usePts.length; i++) {
                        const pr = aRe * models[i].re - aIm * models[i].im;
                        const pi = aRe * models[i].im + aIm * models[i].re;
                        const dr = usePts[i].yRe - pr, di = usePts[i].yIm - pi;
                        rss += dr * dr + di * di;
                    }
                    return { rss: rss, a: aMag, aRe: aRe, aIm: aIm };
                }
                let num = 0, den = 0;
                const models = new Array(usePts.length);
                for (let i = 0; i < usePts.length; i++) {
                    const m0 = modelMag0(usePts[i].f, L, R, Cp);
                    models[i] = m0;
                    den += m0 * m0;
                    num += usePts[i].hMag * m0;
                }
                if (!(den > 0)) return null;
                const a = num / den;
                if (!(a > 0)) return null;
                let rss = 0;
                for (let i = 0; i < usePts.length; i++) {
                    const d = usePts[i].hMag - a * models[i];
                    rss += d * d;
                }
                return { rss: rss, a: a, aRe: a, aIm: 0 };
            };
            const rCands = Rdc0 > 0 ? [0.25, 0.4, 0.6, 0.8, 1.0, 1.3, 1.7, 2.2, 3.0, 4.0].map(f => Math.max(0.01, Rdc0 * f))
                                   : [0.1, 0.3, 1, 3, 10, 30, 100, 300];
            const fitGrid = (usePts, centerL, gLo, gHi, gN) => {
                let cur = null;
                const consider = (L, R, Cp) => {
                    if (!(L > 0) || !(R >= 0)) return;
                    const q = rssFor(usePts, L, R, Cp || 0);
                    if (q && (!cur || q.rss < cur.rss)) cur = { rss: q.rss, L: L, R: R, Cp: Cp || 0, a: q.a, aRe: q.aRe, aIm: q.aIm, n: usePts.length };
                };
                for (const Cp of cCands) {
                    for (let i = 0; i <= gN; i++) {
                        const L = centerL * Math.pow(10, gLo + i * ((gHi - gLo) / gN));
                        for (const R of rCands) consider(L, R, Cp);
                    }
                }
                for (const Cp of cCands) {
                    consider(L0, Rdc0, Cp);
                    consider(centerL, Rdc0, Cp);
                }
                if (!cur) return null;
                for (const [lf, rf] of [[0.25, 0.3], [0.08, 0.1]]) {
                    const bL = cur.L, bR = cur.R, bC = cur.Cp;
                    for (const k of [-2, -1, 0, 1, 2]) {
                        consider(bL * (1 + lf * k), bR, bC);
                        consider(bL, bR > 0 ? bR * (1 + rf * k) : rf * k * 0.05, bC);
                    }
                }
                // Neighbouring fixture-capacitance steps (and their midpoints)
                // around the optimum: the coarse C grid alone biases L when
                // the true fixture C falls between steps.
                const ci = cCands.indexOf(cur.Cp);
                if (ci >= 0) {
                    for (const cc of [cCands[ci - 1], cCands[ci + 1]]) {
                        if (cc !== undefined) consider(cur.L, cur.R, cc);
                    }
                    const mid = (x, y) => (x !== undefined && y !== undefined) ? 0.5 * (x + y) : undefined;
                    for (const cc of [mid(cCands[ci - 1], cur.Cp), mid(cur.Cp, cCands[ci + 1])]) {
                        if (cc !== undefined) consider(cur.L, cur.R, cc);
                    }
                }
                return cur;
            };
            // Resistor/short check: no L hint, so cover 10 nH .. 100 mH;
            // normal path: around the firmware L estimate (+/- 1.3 decades).
            const gridLo = probeOnly ? -4 : -1.3, gridHi = probeOnly ? 3 : 1.3;
            const gridN = probeOnly ? 180 : 120;
            let best = fitGrid(fitPtsAll, L0, gridLo, gridHi, gridN);
            // Second pass limited to ~10x the pass-1 corner: well above the
            // corner the fixture parasitics (sense-node capacitance against
            // the rising |Z_L|, ETS/driver rolloff not captured by the
            // loopback cal) add a second-order droop that a first-order RL
            // fit misattributes to L. Near/below 10x corner those terms are
            // still small, so the refined L tracks the part, not the fixture.
            if (best) {
                const f0fit1 = RL / (2 * Math.PI * best.L);
                const capF = Math.max(lo * 20, 10 * f0fit1);
                const pts2 = fitPtsAll.filter(p => p.f <= capF);
                if (pts2.length >= 8 && pts2.length < fitPtsAll.length) {
                    const best2 = fitGrid(pts2, best.L, -1, 1, 120);
                    if (best2) {
                        compLog(`[L-FR] fit pass2 (f<=${Math.round(capF)}Hz, ${pts2.length} pts) L=${(best2.L * 1e6).toFixed(2)}uH R=${best2.R.toFixed(2)}Ω Cp=${(best2.Cp * 1e12).toFixed(0)}pF (pass1 L=${(best.L * 1e6).toFixed(2)}uH Cp=${(best.Cp * 1e12).toFixed(0)}pF)`, 'calc');
                        best = best2;
                    }
                }
            }
            if (best) {
                fitRms = Math.sqrt(best.rss / (best.n || pts.length));
                fitAlpha = { mag: best.a, phaseDeg: Math.atan2(best.aIm || 0, best.aRe || 0) * 180 / Math.PI };
                compLog(`[L-FR] fit (${usePhase ? 'mag+phase' : 'mag only'}) L=${(best.L * 1e6).toFixed(2)}uH R=${best.R.toFixed(2)}Ω Cp=${(best.Cp * 1e12).toFixed(0)}pF alpha=${fitAlpha.mag.toFixed(3)} phaseLagTop=${phaseLagTop.toFixed(1)}deg rms=${fitRms.toFixed(4)}`, 'calc');
                const indEvidence = dropDb >= dropThDb || phaseEvidence;
                if (fitRms < (usePhase ? 0.05 : 0.03) && indEvidence) {
                    const f0fit = RL / (2 * Math.PI * best.L);
                    // Magnitude-only: the corner must lie inside the swept
                    // band, otherwise the fit is degenerate (a flat curve
                    // fits an arbitrarily large L with alpha absorbing the
                    // scale) and the droop fallback below handles it. With
                    // phase the lag at the sweep top still fixes L when the
                    // corner is a few times above the band, so allow more —
                    // but not unboundedly more, where lag and fixture delay
                    // become indistinguishable.
                    if (f0fit >= lo * 0.5 && f0fit <= hi * (usePhase ? 5 : 2)) { lH = best.L; fitR = best.R; fitOk = true; }
                    for (const p of pts) {
                        if (usePhase) {
                            const m0 = modelC0(p.f, best.L, best.R, best.Cp);
                            const pr = best.aRe * m0.re - best.aIm * m0.im;
                            const pi = best.aRe * m0.im + best.aIm * m0.re;
                            p.valid = Math.hypot(p.yRe - pr, p.yIm - pi) < 0.05;
                        } else {
                            p.valid = Math.abs(p.hMag - best.a * modelMag0(p.f, best.L, best.R, best.Cp)) < 0.03;
                        }
                    }
                }
            }
        }
        // 1 uH is the measurement floor: below that the droop is far below
        // reliable FR accuracy. A real droop is still treated as inductive
        // and L is clamped to the 1 uH floor (never shown in nH).
        if (lH !== null && lH < 1e-6) {
            compLog(`[L-FR] L=${(lH * 1e9).toFixed(1)}nH below 1uH floor — clamped to 1uH`, 'calc');
            lH = 1e-6;
        }
        if (probeOnly) {
            // Phase fallback when the fit was rejected but the phase lag is
            // unambiguous: L = (RL+Rdc)*tan(-phi)/(2*pi*f) per point (Cp-free,
            // so still biased when the fixture C is large, but the lag is
            // tens of degrees where the magnitude droop is a fraction of a
            // dB — far more robust than the droop estimate below). Median
            // over the upper band, requiring most points to agree.
            if (lH === null && phaseEvidence && fitPtsAll.length >= 8) {
                const RserP = RL + Math.max(Rdc0, 0.01);
                const cands = [];
                for (const p of fitPtsAll) {
                    const lag = -p.hPhase;
                    if (p.f >= hi * 0.05 && lag >= 3 && lag <= 60 && p.f > 0) {
                        cands.push(RserP * Math.tan(lag * Math.PI / 180) / (2 * Math.PI * p.f));
                    }
                }
                if (cands.length >= 3) {
                    cands.sort((a, b) => a - b);
                    const med = cands[Math.floor(cands.length / 2)];
                    const agree = cands.filter(v => Math.abs(v / med - 1) <= 0.35).length;
                    if (med > 0 && agree >= Math.ceil(cands.length * 0.6)) {
                        lH = med;
                        if (fitR === null) fitR = Math.max(Rdc0, 0.01);
                        compLog(`[L-FR] phase estimate: L=${(lH * 1e6).toFixed(2)}uH from median of ${cands.length} pts (lagTop=${phaseLagTop.toFixed(1)}deg, RL+R=${RserP.toFixed(1)}Ω)`, 'calc');
                    }
                }
            }
            // Fallback when the curve is too flat for a stable fit (small L,
            // corner above the sweep): estimate L from the droop itself at the
            // top frequency. NOTE: this assumes zero sense-node capacitance;
            // a real fixture C flattens the droop below the L*C resonance
            // and biases this estimate low, which is why phase/fit above
            // take precedence.
            if (lH === null && dropDb >= dropThDb && fitPtsAll.length >= 2) {
                // The droop is relative to the RL+Rdc divider, not Rdc alone:
                // |H| = RL / sqrt((RL+R)^2 + (wL)^2), so
                // X = (RL+R) * sqrt(10^(drop/10) - 1), L = X / (2*pi*f).
                let minP = fitPtsAll[0];
                for (const p of fitPtsAll) if (p.hMag > 0 && p.hMag < minP.hMag) minP = p;
                const Rser = RL + Math.max(fitR || 0, r.value1 / 100, 0.01);
                const Xdrop = Rser * Math.sqrt(Math.max(0, Math.pow(10, dropDb / 10) - 1));
                if (minP.f > 0 && Xdrop > 0) {
                    lH = Xdrop / (2 * Math.PI * minP.f);
                    if (fitR === null) fitR = Math.max(r.value1 / 100, 0.01);
                    compLog(`[L-FR] drop estimate: L=${(lH * 1e6).toFixed(2)}uH from ${dropDb.toFixed(2)}dB @ ${Math.round(minP.f)}Hz (RL+R=${Rser.toFixed(1)}Ω)`, 'calc');
                }
            }
            if (lH !== null && lH < 1e-6) lH = 1e-6;
            if (lH !== null && (dropDb >= dropThDb || phaseEvidence)) {
                const oldR100 = r.value1;
                r.type = 12;
                r.value1 = Math.round(lH * 1e9);
                r.value2 = oldR100;
                r.value3 = 0;
                compLog(`[L-FR] ${checkShort ? 'SHORT' : 'RESISTOR'} reclassified as inductor: L=${(lH * 1e6).toFixed(2)}uH (drop=${dropDb.toFixed(2)}dB, lagTop=${phaseLagTop.toFixed(1)}deg)`, 'calc');
            } else if (checkShort) {
                compLog('[L-FR] SHORT confirmed by FR: no inductance', 'calc');
            } else {
                compLog(`[L-FR] RESISTOR confirmed by FR: no inductance (drop=${dropDb.toFixed(2)}dB < ${dropThDb}dB)`, 'calc');
            }
        }
        // ETS truncation: points past the analysis cutoff stay plotted (full
        // AFC for display) but are never marked valid/analysed.
        if (etsCutIdx >= 0) {
            for (let i = etsCutIdx + 1; i < pts.length; i++) pts[i].valid = false;
        }
        r._lFr = { lH: lH, fitR: fitR, fitOk: fitOk, alpha: fitAlpha, rms: fitRms, pts: pts, f0fit: (lH ? RL / (2 * Math.PI * lH) : f0), dropDb: dropDb, dropThDb: dropThDb, etsCutF: etsCutF, refReal: ref.real, refProfile: ref.profile };
        // Inductor result but FR shows no droop / no valid L fit ("empty
        // graph", typical for very small or non-inductive parts): it is a
        // resistor, not an inductor. R comes from the measured Rdc.
        if (!probeOnly && lH === null && pts.length >= 2 && r.type === 12 && r.value2 > 0) {
            const oldR100 = r.value2;
            r.type = 10;          // COMP_RESISTOR
            r.value1 = oldR100;   // resistance in centi-ohms, same unit as resistor value1
            r.value2 = 0;
            r.value3 = 0;
            r._frResistor = true; // show as Resistor even below 1 Ω
            compLog(`[L-FR] reclassified as resistor: FR flat (drop=${dropDb.toFixed(2)}dB, threshold ${dropThDb}dB), R=${(oldR100 / 100).toFixed(2)}Ω`, 'calc');
        }
        r._lFrPending = false;
        const nValid = pts.filter(p => p.valid).length;
        compLog(`[L-FR] ${pts.length} pts, ${nValid} valid, L=${lH === null ? '—' : (lH * 1e6).toFixed(2) + ' uH'} (ref ${ref.real ? 'cal ' + ref.profile : 'theoretical'})`, 'calc');
        endLcFrTest();
        displayResult(r);
    }

    // Start test (LC via FR sweep)
    if (btnLcMode) {
        btnLcMode.addEventListener('click', async () => {
            if (!microTester.device) {
                const ok = await microTester.connect();
                if (!ok || !microTester.device) return alert('Connect USB first!');
            }
            stopActiveInstruments();
            if (typeof window.Calibration !== 'undefined' && typeof window.Calibration.sendCompCalToFirmware === 'function') {
                window.Calibration.sendCompCalToFirmware();
            }
            compTestFilter = 'auto';   // LC mode always shows its own result
            if (compTestTimeoutTimer) { clearTimeout(compTestTimeoutTimer); compTestTimeoutTimer = null; }
            testing = true;
            lastEsrTable = null;
            compRx = null;
            updateCompIndicator(true);
            statusEl.innerText = 'LC: scanning probe pairs (DC resistance)...';
            statusEl.className = 'comp-status testing';
            resultArea.style.display = 'none';
            btnTest.disabled = true;
            if (btnSmallCap) btnSmallCap.disabled = true;
            btnLcMode.disabled = true;
            if (btnLcSweep) btnLcSweep.disabled = true;
            const known = getLcKnown();
            compLog(`[TX] CMD_COMP_LC_SCAN + CMD_FR_START direct, auto probe pair (LC via FR, known ${known.mode === 'c' ? 'C=' + known.value + 'pF' : 'L=' + known.value + 'uH'})`, 'tx');
            lcFrRunning = true;
            runLcFrSweep();
            const lcTimeoutMs = Math.max(60000, getLcFrPoints() * 400);   // coarse + zoom sweeps
            compTestTimeoutTimer = setTimeout(() => {
                if (testing) {
                    compLog(`[TIMEOUT] LC FR sweep timed out after ${Math.round(lcTimeoutMs / 1000)}s`, 'err');
                    statusEl.innerText = 'Timeout — no response';
                    statusEl.className = 'comp-status error';
                    microTester.sendCommand(CMD_FR_STOP);
                    if (lcFrPending) { clearTimeout(lcFrPending.timer); const p = lcFrPending; lcFrPending = null; p.resolve(null); }
                    if (lcScanPending) { clearTimeout(lcScanPending.timer); const p = lcScanPending; lcScanPending = null; p.resolve(null); }
                    endLcFrTest();
                }
            }, lcTimeoutMs);
        });
    }

    // Cancel test
    function compStop(statusText) {
        if (lcFrRunning) {
            lcFrRunning = false;
            microTester.sendCommand(CMD_FR_STOP);
            if (lcFrPending) { clearTimeout(lcFrPending.timer); const p = lcFrPending; lcFrPending = null; p.resolve(null); }
        }
        if (lcScanPending) { clearTimeout(lcScanPending.timer); const p = lcScanPending; lcScanPending = null; p.resolve(null); }
        if (compTestTimeoutTimer) { clearTimeout(compTestTimeoutTimer); compTestTimeoutTimer = null; }
        microTester.sendCommand(CMD_COMP_STOP);
        testing = false;
        lastEsrTable = null;
        compRx = null;
        updateCompIndicator(false);
        statusEl.innerText = statusText || 'Cancelled';
        statusEl.className = 'comp-status idle';
        btnTest.disabled = false;
        if (btnSmallCap) btnSmallCap.disabled = false;
        if (btnLcMode) btnLcMode.disabled = false;
        if (btnLcSweep) btnLcSweep.disabled = false;
    }

    if (btnStop) {
        btnStop.addEventListener('click', () => {
            compLog('[TX] CMD_COMP_STOP (User Cancelled)', 'warn');
            compStop('Cancelled');
        });
    }

    // USB unplug: cancel the run and clear the green indicator dot
    if (typeof microTester !== 'undefined' && microTester.addDisconnectListener) {
        microTester.addDisconnectListener(() => { if (testing) compStop('Disconnected'); });
    }

    // ESR table cache (PKT_COMP_ESR_TABLE arrives before PKT_COMP_RESULT).
    // Ungated by `testing` on purpose: firmware always sends TABLE first.
    let lastEsrTable = null;
    let lastEsrTableTime = 0;

    // Packet handlers. The single reassembler below dispatches every
    // complete comp packet to one of these, wherever it sits in the byte
    // stream (a small packet can share one 64-byte USB frame with the
    // previous full-size packet, so packets are NOT dispatch-aligned).
    function compHandleEsr(payload) {
        if (payload.length < 1) return;
        const n = payload[0];
        if (n < 1 || n > 4) return;
        const rows = [];
        for (let i = 0; i < n; i++) {
            const o = 1 + i * 10;
            if (o + 10 > payload.length) break;
            const dv = new DataView(payload.buffer, payload.byteOffset + o, 10);
            rows.push({
                freq: dv.getUint32(0, true),
                esr: dv.getUint16(4, true),
                td: dv.getUint16(6, true),
                flags: dv.getUint16(8, true)
            });
        }
        if (rows.length) {
            lastEsrTable = rows;
            lastEsrTableTime = Date.now();
            compLog(`[RX] PKT_COMP_ESR_TABLE (${rows.length} rows)`, 'rx', payload);
        }
    }

    function getFreshEsrTable() {
        if (!lastEsrTable || !lastEsrTable.length) return null;
        if (Date.now() - lastEsrTableTime > 8000) { lastEsrTable = null; return null; }
        return lastEsrTable;
    }

    function fmtEsrFreq(f) {
        if (f >= 1000000) return (f / 1000000) + ' MHz';
        if (f >= 1000) return (f / 1000) + ' kHz';
        return f + ' Hz';
    }

    function buildEsrTableHtml(rows, cVal, esrTrim, vloss) {
        const cF = cVal * 1e-12;
        let html = '';
        if (vloss !== undefined) html += `<div class="esr-vloss">Vloss: ${(vloss / 10).toFixed(1)}%</div>`;
        html += '<div class="esr-wrap">';
        html += '<table class="esr-table">' +
            '<thead><tr>' +
            '<th>f</th>' +
            '<th>ESR</th>' +
            '<th>tan δ</th>' +
            '<th>Q</th>' +
            '<th>Xc</th>' +
            '</tr></thead><tbody>';
        for (const row of rows) {
            const valid = (row.flags & 1) !== 0;
            const refMark = (row.freq === 1000) ? ' (ref)' : '';
            const fStr = fmtEsrFreq(row.freq) + refMark;
            if (!valid) {
                html += `<tr><td class="esr-freq">${fStr}</td>` +
                    `<td colspan="4" class="esr-na">—</td></tr>`;
                continue;
            }
            // Manual trim is subtracted from every row (loop resistance is frequency-independent)
            const esrShownRow = row.esr - (esrTrim || 0);
            const esrOhm = esrShownRow / 100;
            const tdRow = (esrOhm > 0 && cF > 0) ? (2.0 * Math.PI * row.freq * cF * esrOhm) : 0;
            const qRow = tdRow > 0 ? (1 / tdRow) : Infinity;
            const xcRow = cF > 0 ? (1.0 / (2.0 * Math.PI * row.freq * cF)) : 0;
            html += `<tr><td class="esr-freq">${fStr}</td>` +
                `<td>${(esrShownRow / 100).toFixed(2)} Ω</td>` +
                `<td>${tdRow.toFixed(3)}</td>` +
                `<td>${qRow >= 100 ? '≥100' : qRow.toFixed(1)}</td>` +
                `<td>${formatResistance(xcRow * 100)}</td></tr>`;
        }
        html += '</tbody></table>';
        if (rows.some(r => r.freq === 1000 && (r.flags & 1) !== 0)) {
            html += '<div class="esr-note">1 kHz is the reference</div>';
        }
        html += '</div>';
        return html;
    }

    // Result handler (dispatched by the reassembler above).
    function compHandleResult(payload) {
        if (!testing) return;
        if (payload.length < 16) return;

        if (compTestTimeoutTimer) { clearTimeout(compTestTimeoutTimer); compTestTimeoutTimer = null; }

        compLog(`[RX] PKT_COMP_RESULT (${payload.length} bytes payload)`, 'rx', payload);

        const result = parseCompResult(payload);
        const typeNames = {
            0: 'COMP_NONE', 10: 'COMP_RESISTOR', 11: 'COMP_CAPACITOR', 12: 'COMP_INDUCTOR',
            20: 'COMP_DIODE', 21: 'COMP_BJT', 22: 'COMP_MOSFET',
            30: 'COMP_SHORT', 31: 'COMP_OPEN', 32: 'COMP_LC_RESONANT'
        };
        const vlossText = result.vloss ? `, vloss=${(result.vloss / 10).toFixed(1)}%` : '';
        compLog(`[PARSED] type=${result.type} (${typeNames[result.type] || 'Unknown'}), probes=[TP${result.pinA + 1}, TP${result.pinB + 1}, TP${result.pinC + 1}], val1=${result.value1}, val2=${result.value2}, val3=${result.value3}, flags=0x${result.flags.toString(16)}${vlossText}`, 'calc');

        testing = false;
        updateCompIndicator(false);
        btnTest.disabled = false;
        if (btnSmallCap) btnSmallCap.disabled = false;
        if (btnLcMode) btnLcMode.disabled = false;
        if (btnLcSweep) btnLcSweep.disabled = false;

        lastCompResult = result;
        // Inductors: L also comes from an FR sweep on the measured pair
        // (АЧХ/ФЧХ fit with the known RL return). Show firmware L first,
        // then fill the FR value/graph in.
        const wantLFr = result.type === 12 && result.value1 > 0 &&
            result.pinA >= 0 && result.pinA <= 2 && result.pinB >= 0 && result.pinB <= 2 && result.pinA !== result.pinB;
        // Short-looking result (e.g. 0.3 Ω): FR check decides short vs coil.
        const roff0 = (typeof window.Calibration !== 'undefined' && window.Calibration.compOffsetR) ? window.Calibration.compOffsetR : 0;
        const pairOk = result.pinA >= 0 && result.pinA <= 2 && result.pinB >= 0 && result.pinB <= 2 && result.pinA !== result.pinB;
        // Skip the FR inductance sweep when the selected component type
        // cannot be a resistor/short/inductor anyway.
        const inductiveAllowed = compTestFilter === 'auto' || compTestFilter === 'resistor' || compTestFilter === 'inductor';
        const wantShortCheck = inductiveAllowed && pairOk && result.value1 < 500 && (result.type === 30 ||
            (result.type === 10 && result.value2 === 0 && (result.value1 - roff0) < 100));
        // Single resistor: shown as Resistor at once, then the FR sweep checks
        // whether it is actually an inductor.
        const wantResistorCheck = inductiveAllowed && pairOk && result.type === 10 && result.value2 === 0 && result.value1 > 0 && !wantShortCheck;
        if (wantLFr || wantShortCheck || wantResistorCheck) result._lFrPending = true;
        displayResult(result);
        if (wantLFr) runLFrSweep(result);
        if (wantShortCheck) runLFrSweep(result, { checkShort: true });
        if (wantResistorCheck) runLFrSweep(result, { checkResistor: true });
    }

    function parseCompResult(buf) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        return {
            type: dv.getUint8(0),
            pinA: dv.getUint8(1),
            pinB: dv.getUint8(2),
            pinC: dv.getUint8(3),
            value1: dv.getUint32(4, true),
            value2: dv.getUint32(8, true),
            value3: (dv.byteLength >= 16) ? dv.getUint32(12, true) : 0,
            flags: (dv.byteLength >= 18) ? dv.getUint16(16, true) : 0,
            vloss: (dv.byteLength >= 20) ? dv.getUint16(18, true) : 0
        };
    }

    function formatResistance(ohms100) {
        // value1 is in ohms * 100
        const ohms = ohms100 / 100;
        if (ohms >= 1000000) return (ohms / 1000000).toFixed(2) + ' MΩ';
        if (ohms >= 1000) return (ohms / 1000).toFixed(2) + ' kΩ';
        return ohms.toFixed(1) + ' Ω';
    }

    // Up to 4 digits after the decimal point, trailing zeros trimmed.
    function fmt4(v) {
        let s = v.toFixed(4);
        if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
        return s;
    }

    function formatCapacitance(pF) {
        if (pF >= 1000000) return fmt4(pF / 1000000) + ' µF';
        if (pF >= 1000) return fmt4(pF / 1000) + ' nF';
        return fmt4(pF) + ' pF';
    }

    function formatInductance(uH) {
        if (uH >= 1000000) return fmt4(uH / 1000000) + ' H';
        if (uH >= 1000) return fmt4(uH / 1000) + ' mH';
        if (uH >= 1) return fmt4(uH) + ' µH';
        return fmt4(uH * 1000) + ' nH';
    }

    // --- LC resonant mode helpers -----------------------------------------
    function lcFmtFreq(hz) {
        if (hz >= 1000000) return (hz / 1000000).toFixed(3).replace(/\.?0+$/, '') + ' MHz';
        if (hz >= 1000) return (hz / 1000).toFixed(2).replace(/\.?0+$/, '') + ' kHz';
        return Math.round(hz) + ' Hz';
    }

    // Resolve the true f0 from the (possibly aliased) ring estimates.
    // ests in Hz at fsList in kS/s ([2800, 2400, 2000]); 0 = rate not taken.
    // Direct agreement of the rates wins. Otherwise the ring outran fs/2 and
    // every rate saw the FOLDED frequency |f0 - k*fs|: generate the candidate
    // set f0 = k*fs1 ± est1 (up to 12 MHz) and score each candidate against
    // the fold distance of every other rate; the best match wins.
    function lcResolveF0(ests, fsList) {
        const f1Hz = ests[0];
        if (!f1Hz) return { f0: 0, note: 'no estimate' };
        const others = [];
        for (let j = 1; j < fsList.length; j++) {
            if (ests[j] > 0) others.push({ fs: fsList[j], fK: ests[j] / 1000 });
        }
        if (others.length === 0) return { f0: f1Hz, note: '' };
        let agree = true, sum = f1Hz, cnt = 1;
        for (const o of others) {
            const d = Math.abs(o.fK * 1000 - f1Hz);
            if (d * 100 / Math.max(f1Hz, o.fK * 1000) > 4) { agree = false; break; }
            sum += o.fK * 1000;
            cnt++;
        }
        if (agree) return { f0: Math.round(sum / cnt), note: '' };

        const f1k = f1Hz / 1000;
        const FMAX = 12000; // kHz
        let best = null;
        for (let k = 0; k * fsList[0] <= FMAX + fsList[0]; k++) {
            for (const s of [1, -1]) {
                const cand = k * fsList[0] + s * f1k; // kHz
                if (cand <= 0 || cand > FMAX) continue;
                let err = 0, n = 0;
                for (const o of others) {
                    const rr = cand % o.fs;
                    const d = Math.min(rr, o.fs - rr); // fold distance at that rate
                    err += Math.abs(d - o.fK) / o.fK;
                    n++;
                }
                err /= n;
                if (!best || err < best.err - 1e-9) best = { cand, err };
            }
        }
        if (best && best.err < 0.15) {
            return { f0: Math.round(best.cand * 1000), note: 'HF: true f0 resolved from 3 sample rates (alias method)' };
        }
        return { f0: f1Hz, note: 'HF: alias unresolved — folded estimate shown' };
    }

    // LC sweep curve: fundamental amplitude vs drive frequency (linear x),
    // from the FR sweep points. Peak marker at f0.
    function buildLcSweepSvg(sweep, f0Hz) {
        const pts = sweep.points;
        if (!pts || pts.length < 2) return '';
        const W = 320, H = 96, PAD = 6;
        const fMin = pts[0].f;
        const fMax = Math.max(pts[pts.length - 1].f, fMin * 1.01);
        let magMax = 1;
        for (const p of pts) if (p.mag > magMax) magMax = p.mag;
        const X = (f) => PAD + (f - fMin) / (fMax - fMin) * (W - 2 * PAD);
        const Y = (m) => H - PAD - (m / magMax) * (H - 2 * PAD - 10);
        let d = '';
        pts.forEach((p, i) => { d += (i === 0 ? 'M' : 'L') + X(p.f).toFixed(1) + ',' + Y(p.mag).toFixed(1) + ' '; });
        let peakLine = '';
        if (f0Hz > 0 && f0Hz >= pts[0].f && f0Hz <= pts[pts.length - 1].f) {
            const x = X(f0Hz);
            peakLine = `<line x1="${x.toFixed(1)}" y1="${PAD}" x2="${x.toFixed(1)}" y2="${(H - PAD).toFixed(1)}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="3,2"/>`;
        }
        return `<div style="margin-top: 6px;">
            <svg viewBox="0 0 ${W} ${H}" style="width: 100%; max-width: 460px; height: auto; background: rgba(15,23,42,0.6); border: 1px solid #334155; border-radius: 6px;">
                <path d="${d}" fill="none" stroke="#38bdf8" stroke-width="1.5"/>
                ${peakLine}
                <text x="${W - 4}" y="${H - 5}" fill="#64748b" font-size="9" text-anchor="end">sweep ${pts[0].f} Hz…${pts[pts.length - 1].f} Hz${sweep.peak > 0 ? ` · dip ×${sweep.peak.toFixed(3)}` : ''}</text>
            </svg></div>`;
    }

    // Parallel tank schematic: coil and capacitor in parallel between the two
    // probe nodes.
    function buildTankDiagram(pinA, pinB, f0Str, lStr, cStr) {
        const probeNames = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];
        return `<svg viewBox="0 0 220 110" class="comp-schematic">
            <!-- left terminal + split -->
            <circle cx="14" cy="55" r="4" fill="#38bdf8"/>
            <line x1="14" y1="55" x2="40" y2="55" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <line x1="40" y1="30" x2="40" y2="80" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <line x1="40" y1="30" x2="60" y2="30" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="40" y1="80" x2="80" y2="80" stroke="#38bdf8" stroke-width="2.5"/>
            <!-- coil branch (top) -->
            <path d="M60 30 C60 12, 80 12, 80 30 C80 12, 100 12, 100 30 C100 12, 120 12, 120 30 C120 12, 140 12, 140 30" fill="none" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="30" x2="180" y2="30" stroke="#38bdf8" stroke-width="2.5"/>
            <!-- capacitor branch (bottom) -->
            <line x1="80" y1="80" x2="100" y2="80" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="100" y1="68" x2="100" y2="92" stroke="#38bdf8" stroke-width="3"/>
            <line x1="120" y1="68" x2="120" y2="92" stroke="#38bdf8" stroke-width="3"/>
            <line x1="120" y1="80" x2="180" y2="80" stroke="#38bdf8" stroke-width="2.5"/>
            <!-- right terminal + join -->
            <line x1="180" y1="30" x2="180" y2="80" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <line x1="180" y1="55" x2="206" y2="55" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <circle cx="206" cy="55" r="4" fill="#38bdf8"/>
            <text x="5" y="14" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="start">${probeNames[pinA]}</text>
            <text x="215" y="14" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="end">${probeNames[pinB]}</text>
            <text x="110" y="57" fill="#38bdf8" font-size="12" font-weight="bold" text-anchor="middle">${f0Str}</text>
            <text x="100" y="8" fill="#38bdf8" font-size="10" text-anchor="middle">${lStr}</text>
            <text x="110" y="105" fill="#38bdf8" font-size="10" text-anchor="middle">${cStr}</text>
        </svg>`;
    }

    function displayResult(r) {
        resultArea.style.display = 'block';
        let icon = '', typeName = '', value = '', secondary = '', pinout = '', probeMap = '';
        const probeLabels = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];

        // Component-type filter chosen next to "Test Component": a mismatch is
        // shown as "No <type> Detected" with the actually detected family.
        // COMP_NONE is a mismatch too when a target was selected (narrowed
        // firmware returns it when the selected family is not present).
        // COMP_OPEN is informative and always shown as is.
        if (compTestFilter !== 'auto' && !r._lFrPending && r.type !== 31) {
            const allowed = COMP_TEST_ALLOWED[compTestFilter];
            if (allowed && allowed.indexOf(r.type) === -1) {
                const actualNames = {
                    0: 'No matching component', 10: 'Resistor', 11: 'Capacitor', 12: 'Inductor',
                    20: 'Diode', 21: 'BJT', 22: 'MOSFET', 30: 'Short Circuit', 32: 'LC Resonant'
                };
                const want = COMP_TEST_LABELS[compTestFilter] || compTestFilter;
                const actual = actualNames[r.type] || `type ${r.type}`;
                r = Object.assign({}, r, { type: 39, _mismatch: { want: want, actual: actual } });
            }
        }

        switch (r.type) {
            case 0:  // COMP_NONE
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16" stroke-width="3"/></svg>`;
                typeName = 'No Component Detected';
                value = '—';
                statusEl.innerText = 'No component found';
                statusEl.className = 'comp-status warning';
                break;
            case 10: // COMP_RESISTOR
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#38bdf8" stroke-width="2"><path d="M2 12h4l2-5 4 10 4-10 2 5h4"/></svg>`;
                let rOffset = 0;
                if (typeof window.Calibration !== 'undefined' && window.Calibration.compOffsetR) {
                    rOffset = window.Calibration.compOffsetR;
                }

                // Firmware already computed exact resistance with calibrated RL/RH from MCU RAM
                const r1 = Math.max(0, r.value1 - rOffset);

                // Below 1 ohm (on top of the lead resistance) it is not a
                // resistor but a short - the probes are shorted or the part is
                // a piece of wire. The RAW value is shown there, so the user
                // sees the resistance of the short itself (e.g. 3.6 ohm of
                // probe leads).
                if (r1 < 100 && !r._frResistor) {
                    icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#f59e0b" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>`;
                    typeName = 'Short Circuit';
                    value = formatResistance(r.value1);
                    if (r._lFrPending) secondary = 'Testing for inductance (FR)…';
                    else if (r._lFr && r._lFr.pts && r._lFr.pts.length >= 2) secondary = buildLFrSweepSvg(r._lFr) + '<div>FR: short confirmed — no inductance</div>';
                    statusEl.innerText = 'Short detected';
                    statusEl.className = 'comp-status warning';
                } else if (r.value2 > 0) {
                    const r2 = Math.max(0, r.value2 - rOffset);

                    typeName = 'Dual Resistors';
                    value = `R1 = ${formatResistance(r1)}`;
                    secondary = `R2 = ${formatResistance(r2)}`;
                    probeMap = `R1: ${probeLabels[r.pinA]} ⟷ ${probeLabels[r.pinB]}  |  R2: ${probeLabels[r.pinB]} ⟷ ${probeLabels[r.pinC]}`;
                } else {
                    typeName = 'Resistor';
                    value = formatResistance(r1);
                    probeMap = `${probeLabels[r.pinA]} ⟷ ${probeLabels[r.pinB]}`;
                    if (r._lFrPending) secondary = 'Testing for inductance (FR)…';
                    else if (r._lFr && r._lFr.pts && r._lFr.pts.length >= 2) secondary = buildLFrSweepSvg(r._lFr) + '<div>FR: no inductance — resistor</div>';
                }
                if (r1 >= 100 || r._frResistor) {
                    statusEl.innerText = 'Component identified';
                    statusEl.className = 'comp-status success';
                }
                break;
            case 11: // COMP_CAPACITOR
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#38bdf8" stroke-width="2"><line x1="3" y1="12" x2="10" y2="12"/><line x1="10" y1="5" x2="10" y2="19" stroke-width="3"/><line x1="14" y1="5" x2="14" y2="19" stroke-width="3"/><line x1="14" y1="12" x2="21" y2="12"/></svg>`;
                const isPolarized = (r.flags & 0x20) !== 0;
                typeName = isPolarized ? 'Electrolytic Capacitor' : 'Capacitor';

                // Loss factor tan(delta) @ 1 kHz
                const td = (r.value3 > 0) ? (r.value3 / 10000.0) : 0;

                // Compensate dielectric absorption / loss overestimation from DC charging using Vloss
                let cVal = r.value1;
                if (r.vloss > 0 && r.value1 >= 1000000) {
                    const vlossFraction = (r.vloss / 10.0) / 100.0; // r.vloss in 0.1% units (e.g. 26 -> 0.026)
                    const lossDeduction = Math.min(0.35, vlossFraction);
                    cVal = Math.round(r.value1 * (1.0 - lossDeduction));
                }

                value = formatCapacitance(cVal);

                // Secondary (value2): ESR*100; Tertiary (value3): tan(delta)*10000 @ 1 kHz; vloss: Vloss in 0.1%
                // Manual trim is subtracted from the finished ESR value (positive trim lowers shown ESR)
                const esrTrim = (typeof window.Calibration !== 'undefined' && window.Calibration.compESRManualTrim) ? window.Calibration.compESRManualTrim : 0;
                const esrShown = (r.value2 || 0) - esrTrim;
                const esrTable = (cVal >= 10000) ? getFreshEsrTable() : null;
                if (esrTable) {
                    // Multi-frequency table from new firmware: each tan on its own frequency
                    secondary = buildEsrTableHtml(esrTable, cVal, esrTrim, r.vloss);
                    compLog(`[TABLE] ESR table applied (${esrTable.length} rows, trim=${(esrTrim / 100).toFixed(2)} Ω)`, 'calc');
                    lastEsrTable = null; // consume once
                } else {
                    let capDetails = [];
                    if (r.value2 !== undefined && cVal >= 1000000) {
                        capDetails.push(`ESR @ 1 kHz: ${(esrShown / 100).toFixed(2)} Ω`);
                    }
                    if (r.vloss !== undefined) {
                        capDetails.push(`Vloss: ${(r.vloss / 10).toFixed(1)}%`);
                    }
                    if (td > 0) {
                        const q = td > 0 ? (1 / td) : Infinity;
                        capDetails.push(`tan δ: ${td.toFixed(3)} (Q ≈ ${q >= 100 ? '≥100' : q.toFixed(1)}) @ 1 kHz`);
                    } else if (cVal >= 1000000 && r.value2 !== undefined) {
                        capDetails.push(`tan δ: 0.000 (Q ≈ ≥100) @ 1 kHz`);
                    }
                    if (cVal > 0) {
                        const cFarad = cVal * 1e-12;
                        const xcOhm = 1.0 / (2.0 * Math.PI * 1000.0 * cFarad);
                        capDetails.push(`Xc: ${formatResistance(xcOhm * 100)} @ 1 kHz`);
                    }
                    secondary = capDetails.join('  |  ');
                }

                if (isPolarized) {
                    probeMap = `+ ${probeLabels[r.pinA]}  — ${probeLabels[r.pinB]}`;
                } else {
                    probeMap = `${probeLabels[r.pinA]} ⟷ ${probeLabels[r.pinB]}`;
                }
                statusEl.innerText = 'Component identified';
                statusEl.className = 'comp-status success';
                break;
            case 12: // COMP_INDUCTOR
                icon = `<svg viewBox="0 0 56 32" width="56" height="32" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"><path d="M 3 20 L 11 20 C 11 8, 20 8, 20 20 C 20 8, 29 8, 29 20 C 29 8, 38 8, 38 20 C 38 8, 47 8, 47 20 L 53 20"/></svg>`;
                typeName = 'Inductor';

                // r.value1 is transmitted in nH (nano-Henries) to preserve decimal precision (1 uH = 1000 nH)
                let L_nH = r.value1;
                let L_uH = L_nH / 1000.0;
                // АЧХ fit value is authoritative when accepted (firmware
                // time-domain method is disabled; its FR check only centres)
                if (r._lFr && r._lFr.lH) L_uH = r._lFr.lH * 1e6;
                value = formatInductance(L_uH);

                let rOffset2 = 0;
                if (typeof window.Calibration !== 'undefined' && window.Calibration.compOffsetR) {
                    rOffset2 = window.Calibration.compOffsetR;
                }

                // Firmware already computed Rdc with calibrated RL from MCU RAM
                let rawRdcVal2 = Math.max(0, r.value2 - rOffset2);
                let Rdc2 = rawRdcVal2 / 100.0;

                let freqHz = r.value3 || 100000;
                let L_henry = L_uH / 1000000.0;

                // Reactive resistance on PC: XL = 2*PI*f*L, f from Settings
                const xlFreq = getCompXcFreq();
                const XLs = 2.0 * Math.PI * xlFreq * L_henry;
                let xlStr = `X_L: ${formatResistance(XLs * 100)} @ ${xlFreq} Hz`;

                // Estimated Self-Resonant Frequency (SRF / f_res) with realistic parasitic Cp model
                // High-L multi-layer chokes (>10 mH) have Cp ~ 250..350 pF; small RF coils have Cp ~ 5..15 pF
                let cp_farad = 15.0e-12;
                if (L_henry >= 0.010) { // >= 10 mH
                    cp_farad = 300.0e-12;
                } else if (L_henry >= 0.001) { // 1 mH .. 10 mH
                    cp_farad = 100.0e-12;
                } else if (L_henry >= 0.0001) { // 100 uH .. 1 mH
                    cp_farad = 35.0e-12;
                } else {
                    cp_farad = 15.0e-12;
                }
                let fRes = 1.0 / (2.0 * Math.PI * Math.sqrt(L_henry * cp_farad));
                let fResStr = (fRes >= 1000000) ? (fRes / 1000000).toFixed(2) + ' MHz' : (fRes >= 1000) ? (fRes / 1000).toFixed(1) + ' kHz' : fRes.toFixed(0) + ' Hz';

                let rDcStr = (Rdc2 < 0.05) ? '< 0.05 Ω' : `${Rdc2.toFixed(2)} Ω`;
                let fKHz = xlFreq / 1000.0;
                let rac = Math.max(0.01, Rdc2 * (1.0 + 0.15 * Math.sqrt(fKHz)));
                let Q = XLs / rac;
                let qHz = xlFreq;
                let rLossStr = '';
                let qStr;
                // Q from the FR fit when the corner was inside the sweep
                // (fitted R is the real series loss, not just DC resistance).
                if (r._lFr && r._lFr.fitOk && r._lFr.fitR > 0 && r._lFr.f0fit > 0) {
                    qHz = r._lFr.f0fit;
                    Q = 2.0 * Math.PI * qHz * L_henry / r._lFr.fitR;
                    rLossStr = `R_loss: ${r._lFr.fitR.toFixed(2)} Ω  |  `;
                    // Exact FR-derived Q (no "≥100" cap): show the real number.
                    qStr = (Q >= 100) ? Q.toFixed(0) : (Q < 0.1 ? '<0.1' : Q.toFixed(1));
                } else {
                    qStr = (Q >= 100) ? '≥100' : (Q < 0.1 ? '<0.1' : Q.toFixed(1));
                }
                const qFreqStr = (qHz >= 1000000) ? (qHz / 1000000).toFixed(2) + ' MHz' : (qHz >= 1000) ? (qHz / 1000).toFixed(1) + ' kHz' : qHz.toFixed(0) + ' Hz';

                secondary = `R_dc: ${rDcStr}  |  ${rLossStr}${xlStr}  |  Q ≈ ${qStr} @ ${qFreqStr}  |  f_res ≈ ${fResStr}`;
                if (r._lFrPending) {
                    secondary += '  |  Testing for inductance (FR)…';
                } else if (r._lFr) {
                    secondary = buildLFrSweepSvg(r._lFr) + '<div>' + secondary + '</div>';
                    // The FR fit divides by the loopback reference. Without a
                    // real Direct loopback calibration the reference is a flat
                    // 2613-count placeholder: the chain's own HF droop is then
                    // attributed to the coil and L reads high (e.g. ~90 uH for
                    // a 50 uH part near the 2 MHz realtime ceiling).
                    if (!r._lFr.refReal) {
                        secondary += '<div style="color:#f59e0b;font-size:11px;margin-top:2px;">' +
                            '⚠ FR Direct loopback is not calibrated for this clock/ETS profile — L is biased high near the sweep ceiling. ' +
                            'Calibrate FR Direct (TP2 → TP1 loopback), then retest.' +
                            (compEtsEnabled() ? '' : ' Enable ETS and recalibrate to sweep above 2 MHz.') +
                            '</div>';
                    }
                }
                probeMap = `${probeLabels[r.pinA]} ⟷ ${probeLabels[r.pinB]}`;
                statusEl.innerText = 'Component identified';
                statusEl.className = 'comp-status success';
                break;
            case 20: // COMP_DIODE
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#38bdf8" stroke-width="2"><line x1="2" y1="12" x2="8" y2="12"/><polygon points="8,6 8,18 16,12" fill="rgba(56,189,248,0.2)"/><line x1="16" y1="6" x2="16" y2="18" stroke-width="3"/><line x1="16" y1="12" x2="22" y2="12"/></svg>`;
                value = `Vf = ${r.value1} mV`;

                let dType = 'LED';
                if (r.value1 < 450) dType = 'Schottky';
                else if (r.value1 < 900) dType = 'Silicon';
                else if (r.value1 < 1500) dType = 'Silicon / Germanium';

                // Heading names the part: an LED-classified diode is shown
                // as LED, other junctions stay Diode (subtype in Type:).
                typeName = (dType === 'LED') ? 'LED' : 'Diode';

                // Vf (value1) is measured in the RL scan: both legs are the
                // calibrated RL 680s in series, so If = (VCC-Vf)/(RL_A+RL_K).
                const rlSum = getLcReturnR(r.pinA) + getLcReturnR(r.pinB);
                let current_mA = ((3300 - r.value1) / rlSum).toFixed(2);
                secondary = `Type: ${dType}  |  If ≈ ${current_mA} mA`;
                // Operating point via the RH 470k legs: firmware reports the
                // Vf measured in the same scan permutation with RH legs in
                // value3 (mV); current through both calibrated RH legs.
                // Absent/zero (older firmware) -> segment omitted, not estimated.
                const vfRh = r.value3 || 0;
                if (vfRh > 0 && vfRh < 3300) {
                    const rhSum = getCompRh(r.pinA) + getCompRh(r.pinB);
                    const ifRh_uA = (3300 - vfRh) / rhSum * 1000;
                    secondary += `  |  470k: Vf = ${vfRh} mV @ ${ifRh_uA.toFixed(2)} µA`;
                }
                if (r.value2 > 0) {
                    secondary += `  |  C = ${formatCapacitance(r.value2)}`;
                }

                probeMap = `A: ${probeLabels[r.pinA]}  K: ${probeLabels[r.pinB]}`;
                statusEl.innerText = 'Component identified';
                statusEl.className = 'comp-status success';
                break;
            case 21: // COMP_BJT
                const isNPN = r.flags & 0x01;
                // ICEO (uA): the current firmware carries it in value3. Older
                // firmware packed it into the upper bits of `flags`, where it
                // collided with FLAG_ENHANCEMENT / FLAG_POLARIZED - fall back
                // to that layout when it is unmistakably present.
                const iceo = (r.value3 > 0) ? r.value3
                            : ((r.flags & 0xFFF0) !== 0 ? (r.flags >> 4) : 0);
                const vbe = r.value2 & 0xFFFF;
                const cob = r.value2 >>> 16;
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#38bdf8" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="3" y1="12" x2="9" y2="12"/><line x1="9" y1="7" x2="9" y2="17" stroke-width="3"/><line x1="9" y1="9" x2="16" y2="5"/><line x1="9" y1="15" x2="16" y2="19"/></svg>`;
                typeName = `BJT (${isNPN ? 'NPN' : 'PNP'})`;
                value = `hFE = ${r.value1}`;
                let iceoStr = (iceo === 0) ? '< 1 μA' : ((iceo >= 1000) ? (iceo / 1000).toFixed(2) + ' mA' : iceo + ' μA');
                secondary = `Vbe = ${vbe} mV  |  Iceo = ${iceoStr}`;
                if (cob > 0) {
                    let fT_str = "";
                    const fT_MHz = 1500 / cob;
                    if (fT_MHz < 1) {
                        fT_str = Math.round(fT_MHz * 1000) + " kHz";
                    } else {
                        fT_str = Math.round(fT_MHz) + " MHz";
                    }
                    secondary += `\nCcb = ${formatCapacitance(cob)} (fT ≈ ${fT_str})`;
                }
                probeMap = `B: ${probeLabels[r.pinA]}  C: ${probeLabels[r.pinB]}  E: ${probeLabels[r.pinC]}`;
                statusEl.innerText = 'Component identified';
                statusEl.className = 'comp-status success';
                break;
            case 22: // COMP_MOSFET
                {
                    const isPch = (r.flags & 0x08) !== 0;
                    const isNch = !isPch;
                    const chName = isPch ? 'P-Channel' : 'N-Channel';
                    const modeName = (r.flags & 0x20) ? 'Depletion' : 'Enhancement';

                    if (isPch) {
                        icon = `<svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="3" y1="12" x2="8" y2="12"/><line x1="8" y1="7" x2="8" y2="17"/><line x1="10" y1="7" x2="10" y2="9"/><line x1="10" y1="11" x2="10" y2="13"/><line x1="10" y1="15" x2="10" y2="17"/><line x1="10" y1="7" x2="16" y2="7"/><line x1="16" y1="7" x2="16" y2="4"/><line x1="10" y1="17" x2="16" y2="17"/><line x1="16" y1="17" x2="16" y2="20"/><line x1="10" y1="12" x2="16" y2="12"/><polygon points="14,12 11,10 11,14" fill="#38bdf8"/></svg>`;
                    } else {
                        icon = `<svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="3" y1="12" x2="8" y2="12"/><line x1="8" y1="7" x2="8" y2="17"/><line x1="10" y1="7" x2="10" y2="9"/><line x1="10" y1="11" x2="10" y2="13"/><line x1="10" y1="15" x2="10" y2="17"/><line x1="10" y1="7" x2="16" y2="7"/><line x1="16" y1="7" x2="16" y2="4"/><line x1="10" y1="17" x2="16" y2="17"/><line x1="16" y1="17" x2="16" y2="20"/><line x1="10" y1="12" x2="16" y2="12"/><polygon points="10,12 13,10 13,14" fill="#38bdf8"/></svg>`;
                    }

                    typeName = `MOSFET (${chName} ${modeName})`;

                    const vthV = (r.value1 / 1000).toFixed(2);
                    value = `Vth = ${vthV} V`;

                    const rdsMohm = r.value2;
                    if (rdsMohm === 0xFFFF || rdsMohm >= 60000) {
                        secondary = `Rds(on) = > 60 Ω (Standard 10V Gate MOSFET, Vgs=3.3V ≤ Vth)`;
                    } else if (rdsMohm > 0 && rdsMohm < 300) {
                        secondary = `Rds(on) = < 0.5 Ω (@ Vgs=3.3V)`;
                    } else if (rdsMohm >= 1000) {
                        secondary = `Rds(on) = ${(rdsMohm / 1000).toFixed(2)} Ω (@ Vgs=3.3V)`;
                    } else if (rdsMohm > 0) {
                        secondary = `Rds(on) = ${rdsMohm} mΩ (@ Vgs=3.3V)`;
                    } else {
                        secondary = `Rds(on) = < 0.1 Ω (@ Vgs=3.3V)`;
                    }
                    if (r.value3 > 0) {
                        secondary += `  |  Cg = ${formatCapacitance(r.value3)}`;
                    }

                    probeMap = `G: ${probeLabels[r.pinA]}  D: ${probeLabels[r.pinB]}  S: ${probeLabels[r.pinC]}`;
                    statusEl.innerText = 'Component identified';
                    statusEl.className = 'comp-status success';
                }
                break;
            case 30: // SHORT
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#f59e0b" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>`;
                typeName = 'Short Circuit';
                {
                    // The RAW measured value is shown here: it is the resistance
                    // of the short itself, probe leads included (e.g. 3.6 Ω).
                    value = (r.value1 > 0) ? formatResistance(r.value1) : '< 0.1 Ω';
                }
                probeMap = `${probeLabels[r.pinA]} ⟷ ${probeLabels[r.pinB]}`;
                if (r._lFrPending) secondary = 'Testing for inductance (FR)…';
                else if (r._lFr) secondary = buildLFrSweepSvg(r._lFr) + '<div>FR: short confirmed — no inductance</div>';
                statusEl.innerText = 'Short detected';
                statusEl.className = 'comp-status warning';
                break;
            case 31: // OPEN
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#f59e0b" stroke-width="2"><line x1="4" y1="12" x2="9" y2="12"/><line x1="15" y1="12" x2="20" y2="12"/><circle cx="12" cy="12" r="2"/></svg>`;
                typeName = 'Open Circuit';
                value = '> 10 MΩ';
                statusEl.innerText = 'Open circuit';
                statusEl.className = 'comp-status warning';
                break;
            case 32: { // COMP_LC_RESONANT
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#38bdf8" stroke-width="2"><path d="M3 7c1.5 0 1.5 3 3 3s1.5-3 3-3 1.5 3 3 3 1.5-3 3-3 1.5 3 3 3 1.5-3 3-3" transform="translate(0,3)"/><line x1="9" y1="16" x2="9" y2="20"/><line x1="15" y1="16" x2="15" y2="20"/><line x1="7" y1="18" x2="17" y2="18"/></svg>`;
                typeName = 'LC Resonant Tank';

                const wave = null;   // LC now comes from the FR sweep, no wave packet
                const known = getLcKnown();
                const fsWave = (wave && wave.fsKHz) ? wave.fsKHz : 2800;

                // f0: slow captures are sub-Nyquist by construction; fast
                // captures may fold when the ring outruns fs/2 (LC_FLAG_ALIAS).
                let f0 = 0, f0note = '';
                if (fsWave !== 2800 && (r.flags & 0x02)) {
                    // Slow-path alias: firmware confirmed at fs-fs/8 and
                    // fs-fs/4 (integer math must match on both sides).
                    const res = lcResolveF0([r.value1, r.value2, r.value3],
                        [fsWave, fsWave - Math.floor(fsWave / 8), fsWave - Math.floor(fsWave / 4)]);
                    f0 = res.f0;
                    f0note = res.note;
                } else if (fsWave !== 2800) {
                    f0 = r.value1;
                } else {
                    const res = lcResolveF0([r.value1, r.value2, r.value3], [2800, 2400, 2000]);
                    f0 = res.f0;
                    f0note = res.note;
                }
                value = (f0 > 0) ? `f₀ = ${lcFmtFreq(f0)}` : 'no ring';

                // Solve the unknown element(s)
                const omega = 2 * Math.PI * f0;
                const sig = wave ? wave.sig_x1000 / 1000 : 0;
                const rdc = wave ? wave.rdc_x100 / 100 : ((r._lcRdc > 0) ? r._lcRdc : 0);
                let lH = null, cF = null, solveNote = '';
                if (f0 > 0 && known.mode === 'c' && known.value > 0) {
                    cF = known.value * 1e-12;
                    lH = 1 / (omega * omega * cF);
                } else if (f0 > 0 && known.mode === 'l' && known.value > 0) {
                    lH = known.value * 1e-6;
                    cF = 1 / (omega * omega * lH);
                }

                const parts = [];
                r._lc = { f0: f0, lH: lH, cF: cF };  // for the schematic below
                if (lH !== null && isFinite(lH) && lH > 0) {
                    parts.push(`L = ${formatInductance(lH * 1e6)}${known.mode === 'c' ? ' (from C)' : ''}`);
                }
                if (cF !== null && isFinite(cF) && cF > 0) {
                    let cStr = formatCapacitance(cF * 1e12);
                    if (known.mode === 'l' && cF < 500e-12) {
                        const cStray = Math.max(0, cF - 25e-12);
                        cStr += ` <span style="color:#94a3b8;">(incl. ~25 pF probe stray → ~${formatCapacitance(cStray * 1e12)})</span>`;
                    }
                    parts.push(`C = ${cStr}${known.mode === 'l' ? ' (from L)' : ''}`);
                }
                if (r._lcq && r._lcq.ratio > 0 && r._lcq.ratio < 1 && f0 > 0) {
                    // Dip DEPTH gives the tank's parallel resistance
                    // directly: off resonance the tank is ~a short and
                    // the sense voltage is the unloaded baseline; at
                    // resonance the tank is Rp and the sense voltage
                    // drops to RL/(RL+Rp) of it. RL is the calibrated
                    // return of the sense probe (nominal 680 ohm):
                    //   Rp = RL * (Vbase/Vmin - 1),  Q_tank = Rp/Z0.
                    // Unlike the width method this does not saturate
                    // when Rp >> RL.
                    const rp = getLcReturnR(r.pinB) * (1 / r._lcq.ratio - 1);
                    if (isFinite(rp) && rp > 0) {
                        parts.push(`Rp ≈ ${formatResistance(rp * 100)}`);
                        if (lH !== null && cF !== null && lH > 0 && cF > 0) {
                            const qt = rp / Math.sqrt(lH / cF);
                            const qStr = (qt >= 1000) ? '≥1000' : (qt < 0.1 ? '<0.1' : qt.toFixed(1));
                            parts.push(`Q ≈ ${qStr}`);
                        }
                    }
                } else if (r._lcq && r._lcq.qLoaded > 0 && f0 > 0) {
                    // Fallback only (no depth ratio): loaded Q from width.
                    const ql = r._lcq.qLoaded;
                    const qlStr = (ql >= 100) ? '≥100' : (ql < 0.1 ? '<0.1' : ql.toFixed(1));
                    parts.push(`Q ≈ ${qlStr} loaded (BW ${lcFmtFreq(r._lcq.bw)})`);
                } else if (sig > 0 && f0 > 0) {
                    const q = Math.PI * f0 / sig;
                    parts.push(`Q ≈ ${(q >= 100) ? '≥100' : (q < 0.1 ? '<0.1' : q.toFixed(1))}`);
                }
                if (rdc > 0) parts.push(`R_dc = ${rdc >= 100 ? rdc.toFixed(1) : rdc.toFixed(2)} Ω`);
                if (lH !== null && cF !== null && lH > 0 && cF > 0) {
                    parts.push(`Z₀ ≈ ${formatResistance(Math.sqrt(lH / cF) * 100)}`);
                }
                if (f0 > 0 && lH === null) {
                    parts.push(`<span style="color:#fbbf24;">enter a Known C or L to solve the element</span>`);
                }
                const badges = [];
                if (r.flags & 0x01) badges.push('damping measured');
                if (r.flags & 0x02) badges.push('HF alias');
                if (r.flags & 0x04) badges.push('weak ring');
                if (r.flags & 0x08) badges.push('ring hits clamp');
                if (badges.length) parts.push(`<span style="color:#94a3b8;">${badges.join(' · ')}</span>`);
                if (f0note) parts.push(`<span style="color:#94a3b8;">${f0note}</span>`);
                if (solveNote) parts.push(`<span style="color:#94a3b8;">${solveNote}</span>`);
                if (fsWave !== 2800) parts.push(`<span style="color:#94a3b8;">slow ring @ ${fsWave} kS/s</span>`);
                secondary = parts.join('  |  ');
                const sweep = r._lcsweep || null;
                if (sweep) {
                    r._lcsweep = sweep;
                    secondary += buildLcSweepSvg(sweep, f0);
                }
                if (r._lcsweepZoom) {
                    secondary += buildLcSweepSvg(r._lcsweepZoom, f0);
                }

                probeMap = `${probeLabels[r.pinA]} ⟷ ${probeLabels[r.pinB]} (L‖C)`;
                statusEl.innerText = 'LC tank measured';
                statusEl.className = 'comp-status success';
                break;
            }
            case 39: // selected component-type filter mismatch
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#f59e0b" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="8" y1="8" x2="16" y2="16"/><line x1="16" y1="8" x2="8" y2="16"/></svg>`;
                typeName = `No ${r._mismatch.want} Detected`;
                value = '—';
                secondary = `Detected: ${r._mismatch.actual} (selected: ${r._mismatch.want})`;
                if (r.pinA >= 0 && r.pinA <= 2 && r.pinB >= 0 && r.pinB <= 2 && r.pinA !== r.pinB) {
                    probeMap = `${probeLabels[r.pinA]} ⟷ ${probeLabels[r.pinB]}`;
                }
                statusEl.innerText = `${r._mismatch.want} not found`;
                statusEl.className = 'comp-status warning';
                break;
            default:
                icon = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="#ef4444" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`;
                typeName = `Unknown (type ${r.type})`;
                value = '-';
                statusEl.innerText = 'Unknown component';
                statusEl.className = 'comp-status error';
        }

        compLog(`[DISPLAY] ${typeName}: ${value} ${secondary ? '(' + secondary.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() + ')' : ''} [${probeMap}]`, 'calc');

        if (resultIcon) resultIcon.innerHTML = icon;
        if (resultType) resultType.innerText = typeName;
        if (resultValue) resultValue.innerText = value;
        if (resultSecondary) resultSecondary.innerHTML = secondary;
        if (compProbeMap) compProbeMap.innerText = probeMap;

        // Build pinout diagram for all detected components
        if (resultPinout) {
            if (r.type === 10) { // Resistor
                resultPinout.innerHTML = buildResistorDiagram(r);
                resultPinout.style.display = 'block';
            } else if (r.type === 11) { // Capacitor
                const isPol = (r.flags & 0x20) !== 0;
                let cVal = r.value1;
                if (r.vloss > 0 && r.value1 >= 1000000) {
                    const vlossFraction = (r.vloss / 10.0) / 100.0;
                    const lossDeduction = Math.min(0.35, vlossFraction);
                    cVal = Math.round(r.value1 * (1.0 - lossDeduction));
                }
                resultPinout.innerHTML = buildCapacitorDiagram(r.pinA, r.pinB, cVal, isPol);
                resultPinout.style.display = 'block';
            } else if (r.type === 12) { // Inductor
                resultPinout.innerHTML = buildInductorDiagram(r.pinA, r.pinB, (r._lFr && r._lFr.lH) ? r._lFr.lH * 1e6 : r.value1 / 1000.0);
                resultPinout.style.display = 'block';
            } else if (r.type === 20) { // Diode
                resultPinout.innerHTML = buildDiodeDiagram(r.pinA, r.pinB);
                resultPinout.style.display = 'block';
            } else if (r.type === 21) { // BJT
                const isNPN = r.flags & 0x01;
                resultPinout.innerHTML = buildBJTDiagram(isNPN, r.pinA, r.pinB, r.pinC);
                resultPinout.style.display = 'block';
            } else if (r.type === 22) { // MOSFET
                const isPch = (r.flags & 0x08) !== 0;
                const isEnhancement = (r.flags & 0x10) !== 0;
                resultPinout.innerHTML = buildMOSFETDiagram(isPch, isEnhancement, r.pinA, r.pinB, r.pinC);
                resultPinout.style.display = 'block';
            } else if (r.type === 32) { // LC resonant tank
                const lc = r._lc || { f0: 0, lH: null, cF: null };
                resultPinout.innerHTML = buildTankDiagram(
                    r.pinA, r.pinB,
                    lc.f0 ? 'f₀ ' + lcFmtFreq(lc.f0) : 'tank',
                    lc.lH && isFinite(lc.lH) && lc.lH > 0 ? formatInductance(lc.lH * 1e6) : 'L',
                    lc.cF && isFinite(lc.cF) && lc.cF > 0 ? formatCapacitance(lc.cF * 1e12) : 'C'
                );
                resultPinout.style.display = 'block';
            } else {
                resultPinout.style.display = 'none';
            }
        }
    }

    // Calculate standard 4-band EIA/IEC resistor color code
    function getResistorColorBands(val_ohm) {
        if (!val_ohm || val_ohm <= 0) return null;

        const DIGIT_COLORS = [
            { name: 'Black', hex: '#1e293b', border: '#475569' },  // 0
            { name: 'Brown', hex: '#854d0e', border: '#a16207' },  // 1
            { name: 'Red', hex: '#ef4444', border: '#f87171' },    // 2
            { name: 'Orange', hex: '#f97316', border: '#fb923c' }, // 3
            { name: 'Yellow', hex: '#eab308', border: '#facc15' }, // 4
            { name: 'Green', hex: '#22c55e', border: '#4ade80' },  // 5
            { name: 'Blue', hex: '#3b82f6', border: '#60a5fa' },   // 6
            { name: 'Violet', hex: '#a855f7', border: '#c084fc' }, // 7
            { name: 'Gray', hex: '#64748b', border: '#94a3b8' },   // 8
            { name: 'White', hex: '#f8fafc', border: '#cbd5e1' }   // 9
        ];

        const MULT_COLORS = {
            '-2': { name: 'Silver', hex: '#cbd5e1', border: '#e2e8f0' },
            '-1': { name: 'Gold', hex: '#eab308', border: '#fde047' },
            '0': DIGIT_COLORS[0],
            '1': DIGIT_COLORS[1],
            '2': DIGIT_COLORS[2],
            '3': DIGIT_COLORS[3],
            '4': DIGIT_COLORS[4],
            '5': DIGIT_COLORS[5],
            '6': DIGIT_COLORS[6],
            '7': DIGIT_COLORS[7],
            '8': DIGIT_COLORS[8],
            '9': DIGIT_COLORS[9]
        };

        const TOLERANCE_BAND = { name: 'Gold', hex: '#eab308', border: '#fde047' };

        let exp = Math.floor(Math.log10(val_ohm));
        let norm = val_ohm / Math.pow(10, exp);
        let sig2 = Math.round(norm * 10);
        let multExp = exp - 1;
        if (sig2 >= 100) {
            sig2 = Math.round(sig2 / 10);
            multExp += 1;
        }
        if (sig2 < 10) sig2 = 10;

        let d1 = Math.floor(sig2 / 10);
        let d2 = sig2 % 10;

        let b1 = DIGIT_COLORS[d1] || DIGIT_COLORS[1];
        let b2 = DIGIT_COLORS[d2] || DIGIT_COLORS[0];
        let b3 = MULT_COLORS[multExp.toString()] || MULT_COLORS['0'];
        let b4 = TOLERANCE_BAND;

        return [b1, b2, b3, b4];
    }

    // Build SVG schematic diagrams
    // Suffix for the band legend when rounding is active, e.g. " (≈ 1 kΩ E24)".
    // The big value text always shows the exact measured resistance.
    function bandRoundingSuffix(measured_ohm, snapped_ohm, rounding) {
        if (!rounding || rounding === 'off') return '';
        if (!measured_ohm || !snapped_ohm || measured_ohm <= 0) return '';
        if (Math.abs(snapped_ohm - measured_ohm) / measured_ohm < 1e-9) return '';
        return ' (≈ ' + formatResistance(snapped_ohm * 100) + ' ' + rounding + ')';
    }

    function buildResistorDiagram(r) {
        const probes = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];
        let rOffset = 0;
        if (typeof window.Calibration !== 'undefined' && window.Calibration.compOffsetR) {
            rOffset = window.Calibration.compOffsetR;
        }
        const rounding = getResistorBandRounding();
        const r1measured_ohm = Math.max(0, r.value1 - rOffset) / 100.0;
        const r1_ohm = snapResistanceToESeries(r1measured_ohm, rounding);
        const bands1 = getResistorColorBands(r1_ohm) || [
            { name: 'Brown', hex: '#854d0e', border: '#a16207' },
            { name: 'Black', hex: '#1e293b', border: '#475569' },
            { name: 'Red', hex: '#ef4444', border: '#f87171' },
            { name: 'Gold', hex: '#eab308', border: '#fde047' }
        ];

        if (r.value2 > 0) {
            const r2measured_ohm = Math.max(0, r.value2 - rOffset) / 100.0;
            const r2_ohm = snapResistanceToESeries(r2measured_ohm, rounding);
            const bands2 = getResistorColorBands(r2_ohm) || bands1;
            const legend1 = bands1.map(b => b.name).join(' • ') + bandRoundingSuffix(r1measured_ohm, r1_ohm, rounding);
            const legend2 = bands2.map(b => b.name).join(' • ') + bandRoundingSuffix(r2measured_ohm, r2_ohm, rounding);

            // Dual Resistor schematic (3 probes) with realistic color bands
            return `<svg viewBox="0 0 280 115" class="comp-schematic">
                <!-- Leads -->
                <line x1="15" y1="48" x2="38" y2="48" stroke="#94a3b8" stroke-width="2.5" stroke-linecap="round"/>
                <line x1="118" y1="48" x2="162" y2="48" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
                <line x1="242" y1="48" x2="265" y2="48" stroke="#94a3b8" stroke-width="2.5" stroke-linecap="round"/>
                
                <!-- R1 Body (Beige ceramic) -->
                <rect x="38" y="34" width="80" height="28" fill="#e2d5c3" stroke="#a89f91" stroke-width="1.5" rx="4"/>
                <rect x="36" y="32" width="8" height="32" fill="#d6c7b2" stroke="#a89f91" stroke-width="1" rx="2"/>
                <rect x="112" y="32" width="8" height="32" fill="#d6c7b2" stroke="#a89f91" stroke-width="1" rx="2"/>
                <!-- R1 Bands -->
                <rect x="52" y="33" width="6" height="30" fill="${bands1[0].hex}" stroke="${bands1[0].border}" rx="1"/>
                <rect x="66" y="34" width="6" height="28" fill="${bands1[1].hex}" stroke="${bands1[1].border}" rx="1"/>
                <rect x="80" y="34" width="6" height="28" fill="${bands1[2].hex}" stroke="${bands1[2].border}" rx="1"/>
                <rect x="96" y="33" width="6" height="30" fill="${bands1[3].hex}" stroke="${bands1[3].border}" rx="1"/>

                <!-- R2 Body (Beige ceramic) -->
                <rect x="162" y="34" width="80" height="28" fill="#e2d5c3" stroke="#a89f91" stroke-width="1.5" rx="4"/>
                <rect x="160" y="32" width="8" height="32" fill="#d6c7b2" stroke="#a89f91" stroke-width="1" rx="2"/>
                <rect x="236" y="32" width="8" height="32" fill="#d6c7b2" stroke="#a89f91" stroke-width="1" rx="2"/>
                <!-- R2 Bands -->
                <rect x="176" y="33" width="6" height="30" fill="${bands2[0].hex}" stroke="${bands2[0].border}" rx="1"/>
                <rect x="190" y="34" width="6" height="28" fill="${bands2[1].hex}" stroke="${bands2[1].border}" rx="1"/>
                <rect x="204" y="34" width="6" height="28" fill="${bands2[2].hex}" stroke="${bands2[2].border}" rx="1"/>
                <rect x="220" y="33" width="6" height="30" fill="${bands2[3].hex}" stroke="${bands2[3].border}" rx="1"/>

                <!-- Probe labels -->
                <text x="5" y="20" fill="#f8fafc" font-size="10" font-weight="bold" text-anchor="start">${probes[r.pinA]}</text>
                <text x="140" y="20" fill="#38bdf8" font-size="10" font-weight="bold" text-anchor="middle">${probes[r.pinB]}</text>
                <text x="275" y="20" fill="#f8fafc" font-size="10" font-weight="bold" text-anchor="end">${probes[r.pinC]}</text>

                <!-- Values & Color codes -->
                <text x="78" y="78" fill="#f59e0b" font-size="11" font-weight="bold" text-anchor="middle">R1: ${formatResistance(r.value1)}</text>
                <text x="78" y="96" fill="#94a3b8" font-size="8.5" font-weight="600" text-anchor="middle">${legend1}</text>
                
                <text x="202" y="78" fill="#10b981" font-size="11" font-weight="bold" text-anchor="middle">R2: ${formatResistance(r.value2)}</text>
                <text x="202" y="96" fill="#94a3b8" font-size="8.5" font-weight="600" text-anchor="middle">${legend2}</text>
            </svg>`;
        } else {
            // Single Resistor schematic with dynamic color bands
            return `<svg viewBox="0 0 240 105" class="comp-schematic">
                <!-- Metal leads -->
                <line x1="15" y1="45" x2="65" y2="45" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/>
                <line x1="175" y1="45" x2="225" y2="45" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/>

                <!-- Resistor Body (Beige ceramic with end caps) -->
                <rect x="65" y="28" width="110" height="34" fill="#e2d5c3" stroke="#a89f91" stroke-width="1.5" rx="6"/>
                <rect x="62" y="25" width="12" height="40" fill="#d6c7b2" stroke="#a89f91" stroke-width="1.2" rx="3"/>
                <rect x="166" y="25" width="12" height="40" fill="#d6c7b2" stroke="#a89f91" stroke-width="1.2" rx="3"/>

                <!-- Dynamic Color bands -->
                <rect x="83" y="27" width="8" height="36" fill="${bands1[0].hex}" stroke="${bands1[0].border}" rx="1"/>
                <rect x="103" y="28" width="8" height="34" fill="${bands1[1].hex}" stroke="${bands1[1].border}" rx="1"/>
                <rect x="123" y="28" width="8" height="34" fill="${bands1[2].hex}" stroke="${bands1[2].border}" rx="1"/>
                <rect x="148" y="27" width="8" height="36" fill="${bands1[3].hex}" stroke="${bands1[3].border}" rx="1"/>

                <!-- Pin labels -->
                <text x="15" y="18" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="start">${probes[r.pinA]}</text>
                <text x="225" y="18" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="end">${probes[r.pinB]}</text>
                
                <!-- Value and Color names legend -->
                <text x="120" y="80" fill="#38bdf8" font-size="12" font-weight="bold" text-anchor="middle">${formatResistance(r.value1)}</text>
                <text x="120" y="96" fill="#94a3b8" font-size="9.5" font-weight="600" text-anchor="middle">${bands1.map(b => b.name).join(' • ') + bandRoundingSuffix(r1measured_ohm, r1_ohm, rounding)}</text>
            </svg>`;
        }
    }

    function buildCapacitorDiagram(pinA, pinB, pF, isPol = false) {
        const probes = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];
        const leftPin = Math.min(pinA, pinB);
        const rightPin = Math.max(pinA, pinB);

        let polaritySign = '';
        if (isPol) {
            if (pinA === leftPin) {
                polaritySign = '<text x="82" y="32" fill="#22c55e" font-size="14" font-weight="bold">+</text>';
            } else {
                polaritySign = '<text x="131" y="32" fill="#22c55e" font-size="14" font-weight="bold">+</text>';
            }
        }

        return `<svg viewBox="0 0 220 90" class="comp-schematic">
            <!-- Left lead -->
            <line x1="20" y1="45" x2="95" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <!-- Plate 1 -->
            <line x1="95" y1="20" x2="95" y2="70" stroke="#38bdf8" stroke-width="3.5" stroke-linecap="round"/>
            <!-- Plate 2 -->
            <line x1="125" y1="20" x2="125" y2="70" stroke="#38bdf8" stroke-width="3.5" stroke-linecap="round"/>
            <!-- Right lead -->
            <line x1="125" y1="45" x2="200" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <!-- Polarity indicator -->
            ${polaritySign}
            <!-- Pin labels -->
            <text x="5" y="20" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="start">${probes[leftPin]}</text>
            <text x="215" y="20" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="end">${probes[rightPin]}</text>
            <text x="110" y="80" fill="#38bdf8" font-size="12" font-weight="bold" text-anchor="middle">${formatCapacitance(pF)}</text>
        </svg>`;
    }

    function buildInductorDiagram(pinA, pinB, uH) {
        const probes = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];
        return `<svg viewBox="0 0 220 90" class="comp-schematic">
            <line x1="20" y1="45" x2="50" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <path d="M50 45 C50 22, 70 22, 70 45 C70 22, 90 22, 90 45 C90 22, 110 22, 110 45 C110 22, 130 22, 130 45 C130 22, 150 22, 150 45 C150 22, 170 22, 170 45" fill="none" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="170" y1="45" x2="200" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
            <circle cx="20" cy="45" r="4" fill="#38bdf8"/>
            <circle cx="200" cy="45" r="4" fill="#38bdf8"/>
            <!-- Pin labels -->
            <text x="5" y="20" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="start">${probes[pinA]}</text>
            <text x="215" y="20" fill="#f8fafc" font-size="11" font-weight="bold" text-anchor="end">${probes[pinB]}</text>
            <text x="110" y="80" fill="#38bdf8" font-size="12" font-weight="bold" text-anchor="middle">L = ${formatInductance(uH)}</text>
        </svg>`;
    }

    function buildDiodeDiagram(pinA, pinK) {
        const probes = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];
        // Determine probe ordering (left = min index, right = max index)
        const pointsRight = pinA < pinK;

        const leftPin = Math.min(pinA, pinK);
        const rightPin = Math.max(pinA, pinK);

        const leftIsAnode = (leftPin === pinA);
        const leftLabel = (leftIsAnode ? 'A: ' : 'K: ') + probes[leftPin];
        const rightLabel = (leftIsAnode ? 'K: ' : 'A: ') + probes[rightPin];

        const leftColor = leftIsAnode ? '#22c55e' : '#ef4444';
        const rightColor = leftIsAnode ? '#ef4444' : '#22c55e';

        if (pointsRight) {
            // Anode on Left, Cathode on Right -> Arrow points RIGHT ▶
            return `<svg viewBox="0 0 220 90" class="comp-schematic">
                <line x1="20" y1="45" x2="75" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
                <polygon points="75,25 75,65 125,45" fill="rgba(56, 189, 248, 0.2)" stroke="#38bdf8" stroke-width="2.5"/>
                <line x1="125" y1="25" x2="125" y2="65" stroke="#ef4444" stroke-width="3.5" stroke-linecap="round"/>
                <line x1="125" y1="45" x2="200" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
                <text x="20" y="20" fill="${leftColor}" font-size="11" font-weight="bold" text-anchor="middle">${leftLabel}</text>
                <text x="200" y="20" fill="${rightColor}" font-size="11" font-weight="bold" text-anchor="middle">${rightLabel}</text>
                <text x="110" y="80" fill="#94a3b8" font-size="11" font-weight="600" text-anchor="middle">Diode (A → K)</text>
            </svg>`;
        } else {
            // Anode on Right, Cathode on Left -> Arrow points LEFT ◀
            return `<svg viewBox="0 0 220 90" class="comp-schematic">
                <line x1="20" y1="45" x2="95" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
                <line x1="95" y1="25" x2="95" y2="65" stroke="#ef4444" stroke-width="3.5" stroke-linecap="round"/>
                <polygon points="145,25 145,65 95,45" fill="rgba(56, 189, 248, 0.2)" stroke="#38bdf8" stroke-width="2.5"/>
                <line x1="145" y1="45" x2="200" y2="45" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
                <text x="20" y="20" fill="${leftColor}" font-size="11" font-weight="bold" text-anchor="middle">${leftLabel}</text>
                <text x="200" y="20" fill="${rightColor}" font-size="11" font-weight="bold" text-anchor="middle">${rightLabel}</text>
                <text x="110" y="80" fill="#94a3b8" font-size="11" font-weight="600" text-anchor="middle">Diode (K ← A)</text>
            </svg>`;
        }
    }

    function buildBJTDiagram(isNPN, pinB, pinC, pinE) {
        const probes = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];
        return `<svg viewBox="0 0 220 180" class="comp-schematic">
            <!-- Circle boundary -->
            <circle cx="110" cy="80" r="55" fill="rgba(56, 189, 248, 0.05)" stroke="rgba(56, 189, 248, 0.3)" stroke-width="1.5" stroke-dasharray="4,3"/>
            <!-- Base lead & bar -->
            <line x1="20" y1="80" x2="80" y2="80" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="80" y1="45" x2="80" y2="115" stroke="#38bdf8" stroke-width="4" stroke-linecap="round"/>
            <!-- Collector lead -->
            <line x1="80" y1="58" x2="140" y2="30" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="30" x2="200" y2="30" stroke="#38bdf8" stroke-width="2.5"/>
            <!-- Emitter lead -->
            <line x1="80" y1="102" x2="140" y2="130" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="130" x2="200" y2="130" stroke="#38bdf8" stroke-width="2.5"/>
            <!-- Arrow -->
            ${isNPN
                ? '<polygon points="122,122 140,130 128,112" fill="#38bdf8"/>'
                : '<polygon points="98,108 80,102 92,118" fill="#38bdf8"/>'}
            <!-- Pin labels -->
            <text x="20" y="65" fill="#38bdf8" font-size="11" font-weight="bold">Base (B)</text>
            <text x="20" y="98" fill="#94a3b8" font-size="10">${probes[pinB]}</text>

            <text x="200" y="20" fill="#38bdf8" font-size="11" font-weight="bold" text-anchor="end">Collector (C)</text>
            <text x="200" y="45" fill="#94a3b8" font-size="10" text-anchor="end">${probes[pinC]}</text>

            <text x="200" y="122" fill="#38bdf8" font-size="11" font-weight="bold" text-anchor="end">Emitter (E)</text>
            <text x="200" y="144" fill="#94a3b8" font-size="10" text-anchor="end">${probes[pinE]}</text>

            <text x="110" y="172" fill="#f59e0b" font-size="13" font-weight="bold" text-anchor="middle">${isNPN ? 'BJT NPN' : 'BJT PNP'}</text>
        </svg>`;
    }

    function buildMOSFETDiagram(isPch, isEnhancement, pinG, pinD, pinS) {
        const probes = ['TP1 (PA7)', 'TP2 (PA6)', 'TP3 (PA5)'];
        const chStr = isPch ? 'P-CH' : 'N-CH';
        const modeStr = isEnhancement ? 'ENH' : 'DEP';

        return `<svg viewBox="0 0 220 180" class="comp-schematic">
            <!-- Circle boundary -->
            <circle cx="110" cy="80" r="55" fill="rgba(56, 189, 248, 0.05)" stroke="rgba(56, 189, 248, 0.3)" stroke-width="1.5" stroke-dasharray="4,3"/>
            
            <!-- Gate lead & Insulated Bar -->
            <line x1="20" y1="80" x2="72" y2="80" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="72" y1="45" x2="72" y2="115" stroke="#38bdf8" stroke-width="4" stroke-linecap="round"/>
            
            <!-- Channel Bars (segmented for Enhancement) -->
            ${isEnhancement
                ? '<line x1="80" y1="48" x2="80" y2="64" stroke="#38bdf8" stroke-width="3.5" stroke-linecap="round"/><line x1="80" y1="72" x2="80" y2="88" stroke="#38bdf8" stroke-width="3.5" stroke-linecap="round"/><line x1="80" y1="96" x2="80" y2="112" stroke="#38bdf8" stroke-width="3.5" stroke-linecap="round"/>'
                : '<line x1="80" y1="48" x2="80" y2="112" stroke="#38bdf8" stroke-width="3.5" stroke-linecap="round"/>'
            }
            
            <!-- Drain lead -->
            <line x1="80" y1="56" x2="140" y2="56" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="56" x2="140" y2="30" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="30" x2="200" y2="30" stroke="#38bdf8" stroke-width="2.5"/>
            
            <!-- Source lead & Substrate tie -->
            <line x1="80" y1="104" x2="140" y2="104" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="104" x2="140" y2="130" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="130" x2="200" y2="130" stroke="#38bdf8" stroke-width="2.5"/>
            
            <!-- Substrate / Bulk center line -->
            <line x1="80" y1="80" x2="140" y2="80" stroke="#38bdf8" stroke-width="2.5"/>
            <line x1="140" y1="80" x2="140" y2="104" stroke="#38bdf8" stroke-width="2.5"/>
            
            <!-- Substrate Arrow (N-Ch points IN towards channel, P-Ch points OUT) -->
            ${!isPch
                ? '<polygon points="86,80 102,73 102,87" fill="#38bdf8"/>'
                : '<polygon points="106,80 90,73 90,87" fill="#38bdf8"/>'}
            
            <!-- Pin labels -->
            <text x="20" y="65" fill="#38bdf8" font-size="11" font-weight="bold">Gate (G)</text>
            <text x="20" y="98" fill="#94a3b8" font-size="10">${probes[pinG]}</text>

            <text x="200" y="20" fill="#38bdf8" font-size="11" font-weight="bold" text-anchor="end">Drain (D)</text>
            <text x="200" y="45" fill="#94a3b8" font-size="10" text-anchor="end">${probes[pinD]}</text>

            <text x="200" y="122" fill="#38bdf8" font-size="11" font-weight="bold" text-anchor="end">Source (S)</text>
            <text x="200" y="144" fill="#94a3b8" font-size="10" text-anchor="end">${probes[pinS]}</text>

            <!-- Bottom title in gold -->
            <text x="110" y="172" fill="#f59e0b" font-size="13" font-weight="bold" text-anchor="middle">MOSFET ${chStr} ${modeStr}</text>
        </svg>`;
    }
});
