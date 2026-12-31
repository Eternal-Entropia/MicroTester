// Frequency Response Analyzer Controller for MicroTester
// Linear Frequency Scale with accurate knobs, engineering unit parser, symmetric wheel, no gradient/glow, and real-time sweep

document.addEventListener('DOMContentLoaded', () => {
    const L = window.MTLogger;
    if (L) L.log('fr:init', 'FR panel init');

    const FR_CAL_LEGACY_KEY = 'mt_fr_cal_v1';

    // FR calibration is clock-specific: snapped timer frequencies, the FR
    // ceiling (1.4 vs 1.6 MHz) and the >1 MHz ADC path all depend on SYSCLK,
    // so stock (84 MHz) and OC (96 MHz) keep separate calibration slots.
    // ETS adds a second dimension: the ETS (phase-binned) measurement path
    // has different magnitude/phase systematics above the realtime ceiling
    // (aperture sinc, tick-quantised phase), so ETS on/off keep fully
    // separate slots ('stock84' vs 'stock84_ets', etc.) — a Direct loopback
    // calibration done with ETS on covers 15 MHz and is never mixed into
    // the realtime profile, and vice versa. calProfile tracks the slot
    // state.* belongs to; saveCal() always writes there, never to whatever
    // clock/ETS state happens to be current. Toggling ETS in Settings (or
    // a clock change) flushes the current slot and loads the other one,
    // exactly like the clock-change handler below.
    function frCalBaseProfile() {
        const hz = (typeof MT_SYSCLK_HZ === 'number' && MT_SYSCLK_HZ > 0) ? MT_SYSCLK_HZ : 84000000;
        return hz >= 110000000 ? 'oc120' : (hz >= 90000000 ? 'oc96' : 'stock84');
    }
    function frCalProfile() {
        const base = frCalBaseProfile();
        return frEtsEnabled() ? base + '_ets' : base;
    }
    function frCalStorageKey(profile) { return FR_CAL_LEGACY_KEY + '_' + profile; }
    // Initialised once chkEts exists (frEtsEnabled reads it) and refreshed
    // when the persisted ETS setting is restored below.
    let calProfile = '';
    let calBorrowedFrom = ''; // other profile whose real loopback ref was reused
    function frCalClockLabel() {
        const base = (calProfile || '').indexOf('oc120') === 0 ? '120 MHz OC'
            : ((calProfile || '').indexOf('oc96') === 0 ? '96 MHz OC' : '84 MHz stock');
        return base + ((calProfile || '').slice(-4) === '_ets' ? ' + ETS' : '');
    }
    const FR_MODE_DIRECT = 0;
    const FR_MODE_DIODE = 1;
    const FR_MODE_SINE = 2;
    const FR_MODE_DIRECT470 = 3;   // Direct copy, TP1 return via RH 470k instead of RL 680
    const FR_MODE_DIRECT8 = 4;     // Legacy Direct: PA8 meander -> DUT -> PB0 (header pins)
    const FR_MODE_SINE_HS = 5;     // Hi-Speed Sine: same sigma-delta PB5 drive as Sine,
    const FR_MODE_VNA = 6;         // VNA transfer mode: two ADC captures (PA7=Vref, PB0=Vdut)
                                   // return the complex ratio Vdut/Vref; ETS -> 15 MHz
                                   // aliased Goertzel above the realtime ceiling (ETS ≤15 MHz)

    const FR_OUT_PIN = 0;
    const FR_IN_PIN = 7;

    // Runtime FR sweep ceiling: mirrors firmware fr_max_freq_hz() —
    // 1.4 MHz stock, 1.6 MHz at 96 MHz, 2.0 MHz at 120 MHz.
    function frMaxFreqHz() {
        if (typeof MT_FR_DIRECT_LIMIT_HZ === 'number' && MT_FR_DIRECT_LIMIT_HZ > 0) {
            return MT_FR_DIRECT_LIMIT_HZ;
        }
        const adcMax = (typeof MT_ADC_MAX_12B_HZ === 'number' && MT_ADC_MAX_12B_HZ > 0)
            ? MT_ADC_MAX_12B_HZ : 2800000;
        return Math.floor(adcMax / 2);
    }

    // ETS (equivalent-time) HF extension, opt-in via the Settings panel
    // toggle (cfgFrEts): Direct modes measure above the realtime ceiling
    // by phase-binned bursts (firmware fr_measure_ets), and Sine HS measures
    // above it with the same sigma-delta drive via an undersampled (aliased)
    // Goertzel (firmware fr_measure_sine_hs), both up to this requested
    // frequency, with a separate '_ets' calibration profile (above). The
    // same setting extends the component-tester LC/inductor FR sweeps
    // (comp_tester.js reads it from localStorage). Mirrors FR_ETS_MAX_HZ
    // in freq_resp.h. Legacy Sine (FR_MODE_SINE) and Diode keep their
    // existing ceilings.
    const FR_ETS_MAX_HZ = 15000000;
    // Calibration menu mode cards: frontend key -> FR mode, whether ETS
    // extends its ceiling, and the wiring hint shown under the menu.
    const FR_CAL_MODE_META = {
        direct: {
            mode: FR_MODE_DIRECT, etsExtends: true,
            hint: 'Loopback: connect <strong>TP2 (PA6)</strong> directly to <strong>TP1 (PA7)</strong> with a jumper (bypass the DUT). Return path 680Ω.'
        },
        direct470: {
            mode: FR_MODE_DIRECT470, etsExtends: true,
            hint: 'Loopback: connect <strong>TP2 (PA6)</strong> directly to <strong>TP1 (PA7)</strong> with a jumper (bypass the DUT). Return path RH 470k.'
        },
        direct8: {
            mode: FR_MODE_DIRECT8, etsExtends: true,
            hint: 'Loopback: connect <strong>PA8</strong> (meander out) directly to <strong>PB0</strong> (ADC in) with a jumper (bypass the DUT).'
        },
        sine: {
            mode: FR_MODE_SINE, etsExtends: false,
            hint: 'Loopback: connect <strong>PB5 (Σ-Δ DAC)</strong> directly to <strong>PB0 (ADC input)</strong> with a jumper. <strong style="color:#f59e0b;">Do NOT connect the DUT yet.</strong>'
        },
        sinehs: {
            mode: FR_MODE_SINE_HS, etsExtends: true,
            hint: 'Loopback: connect <strong>PB5 (Σ-Δ DAC)</strong> directly to <strong>PB0 (ADC input)</strong> with a jumper. <strong style="color:#f59e0b;">Do NOT connect the DUT yet.</strong>'
        },
        diode: {
            mode: FR_MODE_DIODE, etsExtends: false,
            hint: 'Two steps: (1) disconnect PA8 from the diode detector and measure zero; (2) connect <strong>PA8</strong> to the diode detector input, detector output to <strong>PB0</strong>, and measure the reference.'
        }
    };
    function frEtsEnabled() {
        return !!(chkEts && chkEts.checked);
    }
    function frCeilingHzForMode(m) {
        const nm = normalizeMode(m);
        if (nm === FR_MODE_DIODE) return 42000000;
        if (nm === FR_MODE_SINE) return frMaxFreqHz();
        if (nm === FR_MODE_SINE_HS) return frEtsEnabled() ? FR_ETS_MAX_HZ : frMaxFreqHz();
        return frEtsEnabled() ? FR_ETS_MAX_HZ : frMaxFreqHz();
    }

    // State
    const state = {
        sweeping: false,
        busy: false,
        continuous: false,
        zero: { diode: 0, direct: 0 },
        ref: [],
        dut: [],
        outPin: 0,
        inPin: 7,
        fmin: 20,
        fmax: 1400000,
        n: 256,
        oversample: 128,
        ets: false,
        mode: 'direct',
        vna: false,
        vnaType: 's21',
        vnaRs: 50,
        vnaZ0: 50,
        viewMode: 'gain', // 'gain' (АЧХ), 'phase' (ФЧХ), 'both' (Боде)
        calFmin: 0,
        calFmax: 0,
        calN: 0,
        calMode: ''
    };

    // Cache & pending request state
    let refIndex = null;
    // VNA per-profile calibration (raw complex H = Vdut/Vref at each standard)
    let vnaCal = { thru: [], open: [], short: [], load: [] };
    let refDirty = true;
    let pendingFreq = null;
    let pendingResolve = null;
    let pendingTimer = null;
    let lastCfgKey = '';
    let hoverPoint = null;
    let frPacketBuffer = new Uint8Array(0);

    // Zoom viewport (0, 0 = full configured range)
    let viewLo = 0, viewHi = 0;

    // DOM Elements
    const btnSweep = document.getElementById('btnFrSweep');
    const btnSweepPhase = document.getElementById('btnFrSweepPhase');
    const btnSweepBode = document.getElementById('btnFrSweepBode');
    const btnViewGain = document.getElementById('btnFrViewGain');
    const btnViewPhase = document.getElementById('btnFrViewPhase');
    const btnViewBoth = document.getElementById('btnFrViewBoth');
    const lblPlotTitle = document.getElementById('lblFrPlotTitle');
    const legendGain = document.getElementById('legendFrGain');
    const legendPhase = document.getElementById('legendFrPhase');

    const btnStop = document.getElementById('btnFrStop');
    const btnCalibOpen = document.getElementById('btnFrCalibOpen');
    const btnCalibOpenFr = document.getElementById('btnFrCalibOpenFr');
    const btnCalibReset = document.getElementById('btnFrCalibReset');
    const frCalibStatus = document.getElementById('frCalibStatus');
    const frCalibEtsBadge = document.getElementById('frCalibEtsBadge');
    const frCalibLive = document.getElementById('frCalibLive');
    const frCalibZeroVal = document.getElementById('frCalibZeroVal');
    const frCalibRefVal = document.getElementById('frCalibRefVal');
    const modalFr = document.getElementById('modalFrCalib');
    const modalFrDesc = document.getElementById('frModalStepDesc');
    const modalFrProgress = document.getElementById('frModalProgress');
    const btnFrModalNext = document.getElementById('btnFrModalNext');
    const btnFrModalCancel = document.getElementById('btnFrModalCancel');
    const btnFrModalClose = document.getElementById('btnFrModalClose');
    const frCalMenuPane = document.getElementById('frCalMenuPane');
    const frCalProgressPane = document.getElementById('frCalProgressPane');
    const frCalEtsBar = document.getElementById('frCalEtsBar');
    const frCalEtsState = document.getElementById('frCalEtsState');
    const frCalProfileText = document.getElementById('frCalProfileText');
    const frCalRangeText = document.getElementById('frCalRangeText');
    const frCalMenuHint = document.getElementById('frCalMenuHint');
    const frCalAccuracyHint = document.getElementById('frCalAccuracyHint');
    const chkFrCalEts = document.getElementById('chkFrCalEts');
    const selFrCalPoints = document.getElementById('frCalibPoints');
    const selFrCalOversample = document.getElementById('frCalibOversample');
    const statusEl = document.getElementById('lblFrStatus');
    const rangeEl = document.getElementById('lblFrRange');
    const canvas = document.getElementById('frCanvas');

    const selMode = document.getElementById('cfgFrMode');
    const selOversample = document.getElementById('cfgFrOversample');
    const fldOversample = document.getElementById('fldFrOversample');
    const selPoints = document.getElementById('cfgFrPoints');
    const inpFmin = document.getElementById('cfgFrFmin');
    const inpFmax = document.getElementById('cfgFrFmax');
    const chkShowFc = document.getElementById('cfgFrShowFc');
    const chkContinuous = document.getElementById('cfgFrContinuous');
    const chkEts = document.getElementById('cfgFrEts');
    // VNA toggle + VNA configuration card
    const chkVna = document.getElementById('cfgFrVna');
    const cardFrVna = document.getElementById('cardFrVna');
    const selVnaType = document.getElementById('cfgVnaType');
    const inpVnaRs = document.getElementById('cfgVnaRs');
    const inpVnaZ0 = document.getElementById('cfgVnaZ0');
    const fldVnaRs = document.getElementById('fldVnaRs');
    const btnVnaCalThru = document.getElementById('btnVnaCalThru');
    const btnVnaCalOpen = document.getElementById('btnVnaCalOpen');
    const btnVnaCalShort = document.getElementById('btnVnaCalShort');
    const btnVnaCalLoad = document.getElementById('btnVnaCalLoad');
    const btnVnaCalClear = document.getElementById('btnVnaCalClear');
    const lblVnaCalStatus = document.getElementById('lblVnaCalStatus');
    const lblVnaHint = document.getElementById('lblVnaHint');
    calProfile = frCalProfile(); // chkEts now exists; refreshed again on ETS restore below

    function resetGraphView() {
        viewLo = 0;
        viewHi = 0;
    }

    function graphViewRange() {
        const lo = viewLo > 0 ? Math.max(state.fmin, viewLo) : state.fmin;
        const hi = viewHi > 0 ? Math.min(state.fmax, viewHi) : Math.max(state.fmin, state.fmax);
        return [Math.max(1, lo), Math.max(lo + 1, hi)];
    }

    function normalizeMode(m) {
        if (m === 'vna' || m === FR_MODE_VNA || m === 6 || m === '6') return FR_MODE_VNA;
        if (m === 'sinehs' || m === 'sine_hs' || m === FR_MODE_SINE_HS || m === 5 || m === '5') return FR_MODE_SINE_HS;
        if (m === 'sine' || m === FR_MODE_SINE || m === 2 || m === '2') return FR_MODE_SINE;
        if (m === 'direct470' || m === FR_MODE_DIRECT470 || m === 3 || m === '3') return FR_MODE_DIRECT470;
        if (m === 'direct8' || m === FR_MODE_DIRECT8 || m === 4 || m === '4') return FR_MODE_DIRECT8;
        if (m === 'direct' || m === FR_MODE_DIRECT || m === 0 || m === '0') return FR_MODE_DIRECT;
        return FR_MODE_DIODE;
    }

    // VNA drive generator: in VNA mode the FR Measurement Mode dropdown
    // selects which FR generator drives the fixture (same pins/waveforms as
    // FR). These helpers map that selection to the firmware vnaGen byte,
    // storage slot, label and drive pin.
    function vnaGenMode() {
        const g = normalizeMode(state.mode);
        return (g === FR_MODE_VNA) ? FR_MODE_SINE : g;
    }
    function vnaGenId() {
        const g = vnaGenMode();
        if (g === FR_MODE_SINE_HS) return 'sinehs';
        if (g === FR_MODE_DIRECT) return 'direct';
        if (g === FR_MODE_DIRECT470) return 'direct470';
        if (g === FR_MODE_DIRECT8) return 'direct8';
        if (g === FR_MODE_DIODE) return 'diode';
        return 'sine';
    }
    function vnaGenLabel() {
        const g = vnaGenMode();
        if (g === FR_MODE_SINE_HS) return 'Sine HS (PB5 DAC)';
        if (g === FR_MODE_DIRECT) return 'Direct (TP2/PA6 PWM)';
        if (g === FR_MODE_DIRECT470) return 'Direct470 (TP2/PA6 PWM)';
        if (g === FR_MODE_DIRECT8) return 'Direct8 (PA8 Meander)';
        if (g === FR_MODE_DIODE) return 'Diode (PA8 scalar detector)';
        return 'Sine (PB5 DAC)';
    }
    function vnaDrivePin() {
        const g = vnaGenMode();
        if (g === FR_MODE_SINE || g === FR_MODE_SINE_HS) return 'PB5 (DAC)';
        if (g === FR_MODE_DIRECT || g === FR_MODE_DIRECT470) return 'TP2/PA6 (PWM)';
        return 'PA8 (Meander)';
    }
    // Resolve the physical generator behind a point mode. FR_MODE_VNA maps
    // to the currently selected FR generator so snapping and point building
    // behave exactly like FR for that generator.
    function effectiveSourceMode(mode) {
        const nm = normalizeMode(mode);
        return (nm === FR_MODE_VNA) ? vnaGenMode() : nm;
    }

    function parseFreqString(str, fallback = 20) {
        if (typeof str === 'number') return isFinite(str) ? Math.round(str) : fallback;
        if (!str || typeof str !== 'string') return fallback;
        str = str.trim().toLowerCase().replace(',', '.');
        let mult = 1;
        if (str.endsWith('mhz') || str.endsWith('мгц')) {
            mult = 1000000;
            str = str.slice(0, -3).trim();
        } else if (str.endsWith('m') || str.endsWith('м')) {
            mult = 1000000;
            str = str.slice(0, -1).trim();
        } else if (str.endsWith('khz') || str.endsWith('кгц')) {
            mult = 1000;
            str = str.slice(0, -3).trim();
        } else if (str.endsWith('k') || str.endsWith('к')) {
            mult = 1000;
            str = str.slice(0, -1).trim();
        } else if (str.endsWith('hz') || str.endsWith('гц')) {
            mult = 1;
            str = str.slice(0, -2).trim();
        }
        const val = parseFloat(str);
        if (!isFinite(val) || val <= 0) return fallback;
        return Math.round(val * mult);
    }

    // PA8 meander comes from HardwareTimer::setOverflow(f, HERTZ_FORMAT).
    // STM32duino core (2.10.x) computes with integer math:
    //   period = floor(84e6 / f)
    //   presc  = floor(period / 65536) + 1
    //   ticks  = floor(period / presc)        // ARR = ticks - 1
    //   f_hw   = 84e6 / (ticks * presc)
    // Snap PWM-mode requests to f_hw: then the frequency stored for cal/DUT
    // points is the one PA8 really generates, instead of a round number that
    // the timer cannot produce (e.g. 990 kHz -> 988235 Hz).
    // f_hw is floored to integer Hz (not rounded): the firmware reprograms
    // the timer by rounded ticks, and floor(CLK/f_hw) reproduces the tick
    // count exactly, while a rounded-up value can floor to one tick less
    // in the core's integer math and drive one quantum off.
    function snapPwmFreq(f) {
        if (!isFinite(f) || f <= 0) return f;
        f = Math.min(42000000, Math.max(1, Math.round(f)));
        const period = Math.floor(MT_PCLK2_HZ / f);
        let best = f, bestErr = Infinity;
        // Neighbouring ARR values bracket the request; pick the closer one
        // (floor alone would always jump to the higher frequency).
        for (let p = Math.max(2, period - 1); p <= period + 1; p++) {
            const presc = Math.floor(p / 65536) + 1;
            const ticks = Math.max(1, Math.floor(p / presc));
            const hw = Math.floor(MT_PCLK2_HZ / (ticks * presc));
            const err = Math.abs(hw - f);
            if (err < bestErr) { bestErr = err; best = hw; }
        }
        return Math.max(1, Math.min(42000000, best));
    }

    // Apply the hardware snap only for PWM-driven modes (Direct/Diode); for
    // VNA points resolve the selected FR generator first, so Sine/Sine HS
    // stay on the exact DDS frequency while PWM generators snap like FR.
    function snapForMode(f, mode) {
        const nm = effectiveSourceMode(mode);
        if (nm === FR_MODE_DIRECT || nm === FR_MODE_DIRECT470 || nm === FR_MODE_DIRECT8 || nm === FR_MODE_DIODE) {
            return snapPwmFreq(f);
        }
        return Math.round(f);
    }

    // Distinct frequencies the selected mode can really generate.
    // PWM timer frequencies quantize to PA8 clock/N, so a linear request at
    // high frequency collapses onto fewer hardware values (e.g. 256 requested
    // -> 188 unique). Keep the snapped targets, then split the largest gaps
    // with other real timer frequencies until n distinct points exist (or the
    // requested range simply has no more distinct hardware frequencies).
    function buildHardwarePoints(fmin, fmax, n, mode) {
        fmin = Math.max(1, Math.round(fmin));
        fmax = Math.max(fmin, Math.round(fmax));
        n = Math.max(2, Math.round(n));
        const nm = normalizeMode(mode);
        const src = effectiveSourceMode(mode);
        if (fmax === fmin) return [snapForMode(fmin, nm)];
        if (src === FR_MODE_SINE || src === FR_MODE_SINE_HS) {
            const out = [];
            const seen = new Set();
            for (let i = 0; i < n; i++) {
                const f = Math.round(fmin + (fmax - fmin) * i / (n - 1));
                if (!seen.has(f)) { seen.add(f); out.push(f); }
            }
            return out;
        }

        const out = [];
        const seen = new Set();
        for (let i = 0; i < n; i++) {
            const f = snapPwmFreq(Math.round(fmin + (fmax - fmin) * i / (n - 1)));
            if (!seen.has(f)) { seen.add(f); out.push(f); }
        }
        out.sort((a, b) => a - b);
        if (out.length >= n) return out.slice(0, n);

        // Candidate pool of real PWM frequencies (linear + logarithmic).
        const M = Math.min(12000, Math.max(512, n * 2));
        const pool = new Set();
        const linStep = (fmax - fmin) / (M - 1);
        let t = fmin;
        for (let i = 0; i < M; i++, t += linStep) {
            pool.add(snapPwmFreq(Math.round(t)));
        }
        if (fmax > fmin * 1.01) {
            const mult = Math.pow(fmax / fmin, 1 / (M - 1));
            t = fmin;
            for (let i = 0; i < M; i++, t *= mult) {
                pool.add(snapPwmFreq(Math.round(t)));
            }
        }
        const C = Array.from(pool).sort((a, b) => a - b);

        // Max-heap of gaps between chosen points, largest absolute gap first.
        const heap = [];
        const pushGap = (a, b) => {
            if (b - a <= 1) return;
            heap.push([b - a, a, b]);
            let i = heap.length - 1;
            while (i > 0) {
                const p = (i - 1) >> 1;
                if (heap[p][0] >= heap[i][0]) break;
                const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
                i = p;
            }
        };
        const popGap = () => {
            const top = heap[0];
            const last = heap.pop();
            if (heap.length) {
                heap[0] = last;
                let i = 0;
                for (;;) {
                    const l = i * 2 + 1, r = l + 1;
                    let m = i;
                    if (l < heap.length && heap[l][0] > heap[m][0]) m = l;
                    if (r < heap.length && heap[r][0] > heap[m][0]) m = r;
                    if (m === i) break;
                    const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
                    i = m;
                }
            }
            return top;
        };
        const nearestInside = (a, b) => {
            const mid = (a + b) / 2;
            let lo = 0, hi = C.length;
            while (lo < hi) {
                const m = (lo + hi) >> 1;
                if (C[m] < mid) lo = m + 1; else hi = m;
            }
            let best = null, bestErr = Infinity;
            if (lo - 1 >= 0 && C[lo - 1] > a) {
                best = C[lo - 1];
                bestErr = Math.abs(mid - best);
            }
            if (lo < C.length && C[lo] < b) {
                const err = Math.abs(C[lo] - mid);
                if (err < bestErr) { best = C[lo]; bestErr = err; }
            }
            return best;
        };

        for (let i = 0; i + 1 < out.length; i++) pushGap(out[i], out[i + 1]);
        while (out.length < n && heap.length) {
            const gap = popGap();
            const c = nearestInside(gap[1], gap[2]);
            if (c === null || seen.has(c)) continue;
            seen.add(c);
            out.push(c);
            pushGap(gap[1], c);
            pushGap(c, gap[2]);
        }
        return out.sort((a, b) => a - b);
    }

    function buildUniversalCalPoints(mode, n) {
        const m = normalizeMode(mode);
        const pts = [];

        const maxF = frCeilingHzForMode(m);
        if (n && n >= 4) {
            // Custom uniform grid with n points across the mode's full range,
            // expanded to n distinct real hardware frequencies where possible.
            const range = (m === FR_MODE_DIODE) ? [10, 42000000] : [10, maxF];
            return buildHardwarePoints(range[0], range[1], Math.round(n), m);
        } else if (m === FR_MODE_SINE || m === FR_MODE_SINE_HS) {
            // Exactly 1024 points linear grid across 10 Hz – runtime max
            // (realtime ceiling for Sine; up to 15 MHz for Sine HS with ETS)
            const N = 1024;
            const fmin = 10;
            const fmax = maxF;
            for (let i = 0; i < N; i++) {
                const f = Math.round(fmin + (fmax - fmin) * i / (N - 1));
                pts.push(f);
            }
        } else if (m === FR_MODE_DIRECT || m === FR_MODE_DIRECT470 || m === FR_MODE_DIRECT8) {
            const baseGrid = [
                10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000,
                20000, 50000, 100000, 200000, 300000, 400000, 500000,
                600000, 700000, 800000, 900000, 1000000,
                1100000, 1200000, 1300000, 1400000, 1500000, 1600000,
                // ETS range (only reached when the ETS ceiling > 1.6 MHz);
                // snapped to real timer frequencies below.
                1800000, 2000000, 2500000, 3000000, 3500000, 4000000,
                5000000, 6000000, 7000000, 8000000, 9000000, 10000000,
                11000000, 12000000, 13000000, 14000000, 15000000
            ].filter(f => f <= maxF);
            pts.push(...baseGrid);
        } else {
            const baseGrid = [
                10, 50, 100, 500, 1000, 5000, 10000, 50000, 100000,
                500000, 1000000, 2000000, 5000000, 10000000,
                15000000, 20000000, 25000000, 30000000, 35000000, 40000000, 42000000
            ];
            pts.push(...baseGrid);
        }

        // Snap to real hardware frequencies and drop duplicates: above
        // ~500 kHz several requested grid points collapse onto the same
        // timer frequency and would just be measured again identically.
        return Array.from(new Set(pts.map(f => snapForMode(Math.round(f), m)))).sort((a, b) => a - b);
    }

    function getDefaultRef(mode) {
        const m = normalizeMode(mode);
        const points = buildUniversalCalPoints(m);
        return points.map(f => {
            let val = 1536;
            if (m === FR_MODE_SINE) {
                val = Math.round(1536 / Math.sqrt(1 + Math.pow(f / 1500000, 2)));
            } else if (m === FR_MODE_SINE_HS) {
                // Flat placeholder at the Sine low-frequency loopback level.
                // Like Direct ETS, do NOT model the expected HF roll-off here:
                // until Sine HS loopback is calibrated, an ETS sweep should show
                // the honest chain droop (PB5 π-filter fc ~15.9 MHz, aperture
                // null near CLK/6), not hide it behind a synthetic curve.
                val = 1536;
            } else if (m === FR_MODE_DIRECT || m === FR_MODE_DIRECT470 || m === FR_MODE_DIRECT8) {
                // Flat placeholder also in the ETS range on purpose: until
                // the ETS loopback is calibrated, an ETS sweep must show
                // the honest aperture droop (falling toward the CLK/6 null),
                // not a modelled sinc in the reference that can turn a
                // non-ETS (old) firmware's clamped readings into a fake
                // +40 dB rise. Calibrated ETS points replace this per point.
                val = 2048;
            } else {
                val = 2500;
            }
            return { freq: f >>> 0, mode: m, value: Math.max(1, val) >>> 0, phase: 0.0, isDefault: true };
        });
    }

    function invalidateRefIndex() {
        refDirty = true;
    }

    function ensureDefaultRefs() {
        const modes = [FR_MODE_SINE, FR_MODE_SINE_HS, FR_MODE_DIRECT, FR_MODE_DIRECT470, FR_MODE_DIRECT8, FR_MODE_DIODE];
        for (const m of modes) {
            const hasMode = state.ref.some(p => normalizeMode(p.mode) === m);
            if (!hasMode) {
                const defPoints = getDefaultRef(m);
                state.ref.push(...defPoints);
            }
        }
        invalidateRefIndex();
    }

    // Reuse the real loopback reference when the active slot has only default
    // placeholders. Up to the realtime ceiling the hardware loopback is the
    // same whether ETS is on or off, so the same clock's sibling slot is tried
    // first. After a firmware reflash the board can boot at stock 84 MHz (OC
    // token consumed) or the ETS toggle can be off while the only real
    // calibration lives in another clock/ETS slot; borrowing that reference
    // (within the current realtime ceiling) keeps a shorted probe at ~0 dB
    // instead of the +1.7 dB default-reference offset. The UI flags the
    // borrowed slot so a calibration for the current clock is still prompted.
    function readRealRefs(profile) {
        let raw = null;
        try { raw = localStorage.getItem(frCalStorageKey(profile)); } catch (e) { return null; }
        if (!raw) return null;
        let parsed;
        try { parsed = JSON.parse(raw); } catch (e) { return null; }
        if (!parsed || !Array.isArray(parsed.ref) || parsed.phaseRef !== 2) return null;
        const byMode = {};
        for (const p of parsed.ref) {
            const m = normalizeMode(p.mode);
            const f = p.freq >>> 0;
            if (p.isDefault || !(p.value > 0) || p.value > 3000 || f <= 0 || f > FR_ETS_MAX_HZ || !isFinite(p.phase)) continue;
            (byMode[m] || (byMode[m] = [])).push({ freq: f, value: p.value >>> 0, phase: p.phase });
        }
        return byMode;
    }

    function inheritRealCal() {
        const isEts = (calProfile || '').slice(-4) === '_ets';
        const base = frCalBaseProfile();
        const bases = ['stock84', 'oc96', 'oc120'];
        const candidates = [isEts ? base : base + '_ets']; // same clock / other ETS slot first
        for (const b of bases) {
            if (b === base) continue;
            candidates.push(b + (isEts ? '_ets' : ''));
            candidates.push(b + (isEts ? '' : '_ets'));
        }
        const realCeiling = frMaxFreqHz();
        const sources = new Set();
        let added = 0;
        const modes = [FR_MODE_SINE, FR_MODE_SINE_HS, FR_MODE_DIRECT, FR_MODE_DIRECT470, FR_MODE_DIRECT8, FR_MODE_DIODE];
        for (const m of modes) {
            const cur = state.ref.filter(p => normalizeMode(p.mode) === m);
            if (cur.some(p => !p.isDefault)) continue; // current slot already has real data
            for (const prof of candidates) {
                if (prof === calProfile) continue;
                const byMode = readRealRefs(prof);
                if (!byMode || !byMode[m] || byMode[m].length < 2) continue;
                // Same clock: ETS sibling shares the realtime range as well as
                // its own ETS points. Cross-clock: keep only realtime points,
                // never borrow another clock's ETS aperture correction.
                const limit = (isEts && prof.indexOf(base) === 0) ? FR_ETS_MAX_HZ : realCeiling;
                const src = byMode[m].filter(p => p.freq <= limit);
                if (src.length < 2) continue;
                state.ref = state.ref.filter(p => normalizeMode(p.mode) !== m);
                for (const p of src) state.ref.push({ freq: p.freq, mode: m, value: p.value, phase: p.phase, isDefault: false });
                // Keep default placeholders only above the borrowed range
                // (ETS-only region when a realtime calibration was reused).
                const defs = getDefaultRef(m).filter(p => (p.freq >>> 0) > limit);
                state.ref.push(...defs);
                sources.add(prof);
                added += src.length;
                break;
            }
        }
        if (added) {
            calBorrowedFrom = Array.from(sources).join(', ');
            invalidateRefIndex();
            saveCal();
        }
        return added;
    }

    // Find profiles (other than the active one) that hold any real loopback
    // calibration, so the UI can tell the user where their calibration went.
    function otherCalibratedProfiles() {
        const out = [];
        const bases = ['stock84', 'oc96', 'oc120'];
        for (const b of bases) {
            for (const p of [b, b + '_ets']) {
                if (p === calProfile) continue;
                let raw = null;
                try { raw = localStorage.getItem(frCalStorageKey(p)); } catch (e) { continue; }
                if (!raw) continue;
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed && Array.isArray(parsed.ref) && parsed.phaseRef === 2 &&
                        parsed.ref.some(q => !q.isDefault && q.value > 0 && (q.freq >>> 0) > 0)) {
                        out.push(p);
                    }
                } catch (e) { /* ignore */ }
            }
        }
        return out;
    }

    function loadCal() {
        calBorrowedFrom = '';
        try {
            let saved = localStorage.getItem(frCalStorageKey(calProfile));
            // Migrate pre-split calibration: attribute it to stock only
            // (the page-load default clock), never to OC.
            if (!saved && calProfile === 'stock84') saved = localStorage.getItem(FR_CAL_LEGACY_KEY);
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed.borrowedFrom) calBorrowedFrom = String(parsed.borrowedFrom);
                if (parsed.zero) state.zero = parsed.zero;
                if (Array.isArray(parsed.ref) && parsed.ref.length > 0) {
                    state.ref = parsed.ref.map(p => ({
                        freq: p.freq >>> 0,
                        mode: normalizeMode(p.mode),
                        value: p.value >>> 0,
                        phase: (p.phase !== undefined && isFinite(p.phase)) ? p.phase : 0.0,
                        isDefault: !!p.isDefault
                    }));
                }
                if (Array.isArray(parsed.dut) && parsed.dut.length > 2) {
                    state.dut = parsed.dut.map(p => ({
                        freq: p.freq >>> 0,
                        mode: normalizeMode(p.mode),
                        value: p.value >>> 0,
                        phase: (p.phase !== undefined && isFinite(p.phase)) ? p.phase : 0.0
                    }));
                } else {
                    state.dut = [];
                }
                if (parsed.cal) {
                    state.calFmin = parsed.cal.fmin || 0;
                    state.calFmax = parsed.cal.fmax || 0;
                    state.calN = parsed.cal.n || 0;
                    state.calMode = parsed.cal.mode || '';
                }
            }
        } catch (e) { /* ignore */ }
        ensureDefaultRefs();
        // Regenerate stale synthetic defaults in place: a slot holding only
        // placeholders (e.g. saved by an older host build — the early-ETS
        // sinc-model defaults) must not keep them. Fresh defaults from the
        // current build replace them; any real calibration point (non-
        // default) leaves the slot untouched.
        for (const m of [FR_MODE_SINE, FR_MODE_SINE_HS, FR_MODE_DIRECT, FR_MODE_DIRECT470, FR_MODE_DIRECT8, FR_MODE_DIODE]) {
            const pts = state.ref.filter(p => normalizeMode(p.mode) === m);
            if (pts.length > 0 && pts.every(p => p.isDefault)) {
                state.ref = state.ref.filter(p => normalizeMode(p.mode) !== m);
                state.ref.push(...getDefaultRef(m));
            }
        }
        invalidateRefIndex();
        inheritRealCal();
    }

    function saveCal() {
        try {
            localStorage.setItem(frCalStorageKey(calProfile), JSON.stringify({
                zero: state.zero,
                ref: state.ref,
                dut: state.dut,
                // Phase convention revision: firmware >= sync-latency fix
                // refers AC phase to drive phase 0. Older saved refs lack
                // this field; their gain data is unchanged, phase should be
                // re-measured because the old raw phase included the trigger delay.
                phaseRef: 2,
                borrowedFrom: calBorrowedFrom || undefined,
                cal: {
                    fmin: state.calFmin || 0,
                    fmax: state.calFmax || 0,
                    n: state.calN || 0,
                    mode: state.calMode || ''
                }
            }));
        } catch (e) { /* ignore */ }
    }

    // ------------------------------------------------------------------
    // VNA: complex arithmetic, calibration storage and S-parameter math
    // ------------------------------------------------------------------
    function vnaStorageKey(profile, gen) { return 'mt_vna_cal_v1_' + profile + '_' + gen; }

    function cAdd(a, b) { return { re: a.re + b.re, im: a.im + b.im }; }
    function cSub(a, b) { return { re: a.re - b.re, im: a.im - b.im }; }
    function cMul(a, b) { return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re }; }
    function cDiv(a, b) {
        const d = b.re * b.re + b.im * b.im;
        if (!(d > 0)) return { re: 0, im: 0 };
        return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
    }
    function cAbs(a) { return Math.hypot(a.re, a.im); }
    function cArgDeg(a) { return Math.atan2(a.im, a.re) * 180 / Math.PI; }

    // VSWR from S11 magnitude in dB: |Gamma| = 10^(S11_dB/20),
    // SWR = (1 + |Gamma|) / (1 - |Gamma|). Returns Infinity for |Gamma| >= 1.
    function vnaSwrFromDb(db) {
        if (!isFinite(db)) return NaN;
        const g = Math.pow(10, db / 20);
        if (!isFinite(g)) return NaN;
        if (g >= 1) return Infinity;
        return (1 + g) / (1 - Math.max(0, g));
    }
    function vnaFormatSwr(swr) {
        if (!isFinite(swr)) return '>999';
        if (swr >= 100) return swr.toFixed(0);
        if (swr >= 10) return swr.toFixed(1);
        return swr.toFixed(2);
    }

    function vnaComplexFromResponse(resp) {
        const mag = (resp.value >>> 0) / 1e6;
        const ph = (resp.phase !== undefined && isFinite(resp.phase)) ? resp.phase * Math.PI / 180 : 0;
        return { freq: resp.freq >>> 0, re: mag * Math.cos(ph), im: mag * Math.sin(ph) };
    }

    function vnaSanitizeList(list) {
        if (!Array.isArray(list)) return [];
        const out = [];
        for (const p of list) {
            if (!p || !isFinite(p.freq) || !isFinite(p.re) || !isFinite(p.im)) continue;
            out.push({ freq: p.freq >>> 0, re: +p.re, im: +p.im });
        }
        out.sort((a, b) => a.freq - b.freq);
        return out;
    }

    function loadVnaCal() {
        vnaCal = { thru: [], open: [], short: [], load: [] };
        const gen = vnaGenId();
        try {
            let saved = localStorage.getItem(vnaStorageKey(calProfile, gen));
            // Backward compatibility: pre-generator VNA calibration was
            // always measured with the PB5 sigma-delta Sine drive.
            if (!saved && gen === 'sine') {
                saved = localStorage.getItem('mt_vna_cal_v1_' + calProfile);
            }
            if (saved) {
                const parsed = JSON.parse(saved);
                vnaCal.thru = vnaSanitizeList(parsed.thru);
                vnaCal.open = vnaSanitizeList(parsed.open);
                vnaCal.short = vnaSanitizeList(parsed.short);
                vnaCal.load = vnaSanitizeList(parsed.load);
            }
        } catch (e) { /* ignore */ }
    }

    function saveVnaCal() {
        try {
            localStorage.setItem(vnaStorageKey(calProfile, vnaGenId()), JSON.stringify({
                thru: vnaCal.thru,
                open: vnaCal.open,
                short: vnaCal.short,
                load: vnaCal.load
            }));
        } catch (e) { /* ignore */ }
    }

    function vnaCalReady(kind) {
        return !!(vnaCal && Array.isArray(vnaCal[kind]) && vnaCal[kind].length > 0);
    }

    function vnaSolReady() {
        return vnaCalReady('open') && vnaCalReady('short') && vnaCalReady('load');
    }

    // Linear interpolation of a sorted complex calibration list (Re/Im).
    function vnaInterpComplex(kind, freq) {
        const list = vnaCal && vnaCal[kind];
        if (!list || list.length === 0) return null;
        if (freq <= list[0].freq) return { re: list[0].re, im: list[0].im };
        const last = list[list.length - 1];
        if (freq >= last.freq) return { re: last.re, im: last.im };
        let lo = 0, hi = list.length - 1;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (list[mid].freq <= freq) lo = mid; else hi = mid;
        }
        const a = list[lo], b = list[hi];
        const t = (freq - a.freq) / Math.max(1, b.freq - a.freq);
        return { re: a.re + t * (b.re - a.re), im: a.im + t * (b.im - a.im) };
    }

    function vnaCalStatusText() {
        if (!state.vna) return '';
        if (state.vnaType === 's11') {
            const o = vnaCalReady('open') ? 'OK' : '--';
            const s = vnaCalReady('short') ? 'OK' : '--';
            const l = vnaCalReady('load') ? 'OK' : '--';
            return `SOL: Open ${o}, Short ${s}, Load ${l}` + (vnaSolReady() ? ' (ready)' : ' (raw Gamma)');
        }
        return vnaCalReady('thru')
            ? `THRU: OK (${vnaCal.thru.length} pts)`
            : 'THRU: not calibrated (raw ratio)';
    }

    // S11 raw reflection from H = Vdut/Vref (series Rs, system Z0):
    // Zx = Rs*H/(1-H)  =>  Gamma = ((Rs+Z0)*H - Z0) / ((Rs-Z0)*H + Z0)
    function vnaGammaFromH(H, Rs, Z0) {
        const num = cSub(cMul({ re: Rs + Z0, im: 0 }, H), { re: Z0, im: 0 });
        const den = cAdd(cMul({ re: Rs - Z0, im: 0 }, H), { re: Z0, im: 0 });
        return cDiv(num, den);
    }

    // 1-port SOL correction using measured Open/Short/Load raw Gammas.
    function vnaApplySol(Gm, mO, mS, mL) {
        const e00 = mL;
        const X = cSub(mO, e00);
        const Y = cSub(e00, mS);
        const den11 = cAdd(X, Y);
        if (cAbs(den11) < 1e-15) return Gm;
        const e11 = cDiv(cSub(X, Y), den11);
        const A = cMul(X, cSub({ re: 1, im: 0 }, e11));
        const d = cSub(Gm, e00);
        const cd = cAdd(cMul(e11, d), A);
        if (cAbs(cd) < 1e-15) return Gm;
        return cDiv(d, cd);
    }

    function computeVnaData() {
        const out = [];
        if (!state.dut || state.dut.length === 0) return out;
        const Rs = (state.vnaRs > 0) ? state.vnaRs : 50;
        const Z0 = (state.vnaZ0 > 0) ? state.vnaZ0 : 50;
        const isDiodeGen = (normalizeMode(state.mode) === FR_MODE_DIODE);
        const isS11 = !isDiodeGen && (state.vnaType === 's11');
        const solReady = isS11 && vnaSolReady();
        const thruReady = !isS11 && vnaCalReady('thru');

        for (const d of state.dut) {
            const m = normalizeMode(d.mode);
            if (m !== FR_MODE_VNA) continue;
            const raw = d.value >>> 0;
            // S11: H = 0 is a valid perfect short (Gamma = -1); S21: H = 0
            // means no transmission, so skip it instead of plotting -inf.
            if (raw <= 0 && !isS11) continue;
            const mag = raw / 1e6;
            const phRad = ((d.phase !== undefined && isFinite(d.phase)) ? d.phase : 0) * Math.PI / 180;
            const H = { re: mag * Math.cos(phRad), im: mag * Math.sin(phRad) };
            const f = d.freq >>> 0;
            let S;
            let zr = null, zi = null;

            if (!isS11) {
                // S21: transmission ratio, normalized by THRU calibration.
                S = H;
                if (thruReady) {
                    const T = vnaInterpComplex('thru', f);
                    if (T && cAbs(T) > 1e-12) S = cDiv(H, T);
                }
            } else {
                // S11: reflection coefficient from series-Rs voltage ratio.
                let G = vnaGammaFromH(H, Rs, Z0);
                if (solReady) {
                    // Stored standards are raw H = Vdut/Vref, but the SOL
                    // model works on measured Gammas: convert each standard
                    // with the same Rs/Z0 transform as the DUT point.
                    const hO = vnaInterpComplex('open', f);
                    const hS = vnaInterpComplex('short', f);
                    const hL = vnaInterpComplex('load', f);
                    if (hO && hS && hL) {
                        G = vnaApplySol(G, vnaGammaFromH(hO, Rs, Z0),
                            vnaGammaFromH(hS, Rs, Z0), vnaGammaFromH(hL, Rs, Z0));
                    }
                }
                S = G;
                // Z = Z0 * (1 + Gamma) / (1 - Gamma)
                const one = { re: 1, im: 0 };
                const Z = cMul({ re: Z0, im: 0 }, cDiv(cAdd(one, G), cSub(one, G)));
                zr = Z.re; zi = Z.im;
            }

            const absS = cAbs(S);
            if (!(absS > 0) || !isFinite(absS)) continue;
            const db = 20 * Math.log10(absS);
            const deg = cArgDeg(S);
            out.push({
                freq: f,
                mode: FR_MODE_VNA,
                ref: 0,
                dut: raw,
                db: db,
                rawPhase: deg,
                phase: deg,
                phaseUnwrapped: deg,
                vnaType: isS11 ? 's11' : 's21',
                zr: zr,
                zi: zi
            });
        }

        out.sort((a, b) => a.freq - b.freq);

        // Unwrap phase across frequency, skipping invalid gaps.
        let prev = null, offset = 0.0;
        for (let i = 0; i < out.length; i++) {
            const r = out[i];
            if (prev === null) {
                r.phaseUnwrapped = r.phase;
            } else {
                const cur = r.phase + offset;
                const diff = cur - prev;
                if (diff > 180.0) offset -= 360.0 * Math.round(diff / 360.0);
                else if (diff < -180.0) offset += 360.0 * Math.round(-diff / 360.0);
                r.phaseUnwrapped = r.phase + offset;
            }
            prev = r.phaseUnwrapped;
        }
        return out;
    }

    function setStatus(text, cls) {
        if (statusEl) {
            statusEl.innerText = text;
            statusEl.className = 'status-badge' + (cls ? ' ' + cls : '');
        }
    }

    function fmtHz(h) {
        if (h >= 1000000) return (h / 1000000).toFixed(2).replace(/\.00$/, '') + ' MHz';
        if (h >= 1000) return (h / 1000).toFixed(1).replace(/\.0$/, '') + ' kHz';
        return h + ' Hz';
    }

    function modeName(m) {
        const nm = normalizeMode(m);
        if (nm === FR_MODE_DIRECT8) return 'Direct8';
        if (nm === FR_MODE_DIRECT470) return 'Direct';
        if (nm === FR_MODE_DIRECT) return 'Direct';
        if (nm === FR_MODE_SINE) return 'Sine';
        if (nm === FR_MODE_SINE_HS) return 'Sine HS';
        if (nm === FR_MODE_VNA) return 'VNA';
        return 'Diode';
    }

    function parseConfig() {
        state.outPin = FR_OUT_PIN;
        state.inPin = FR_IN_PIN;
        state.fmin = Math.max(1, parseFreqString(inpFmin?.value, 20));
        state.mode = selMode ? selMode.value : 'sine';
        if (selVnaType) state.vnaType = (selVnaType.value === 's11') ? 's11' : 's21';
        if (inpVnaRs) {
            const rs = parseFloat(inpVnaRs.value);
            state.vnaRs = (isFinite(rs) && rs > 0) ? rs : 50;
        }
        if (inpVnaZ0) {
            const z0 = parseFloat(inpVnaZ0.value);
            state.vnaZ0 = (isFinite(z0) && z0 > 0) ? z0 : 50;
        }

        state.ets = frEtsEnabled();
        const maxAllowed = frActiveCeilingHz();
        let curFmax = parseFreqString(inpFmax?.value, maxAllowed);
        if (curFmax > maxAllowed) curFmax = maxAllowed;
        state.fmax = Math.min(maxAllowed, Math.max(state.fmin, curFmax));

        state.n = Math.max(2, parseInt(selPoints?.value, 10) || 96);
        state.oversample = isNaN(parseInt(selOversample?.value, 10)) ? 16 : parseInt(selOversample?.value, 10);

        if (window.MTLogger) {
            const cfg = state.mode + '|' + state.fmin + '|' + state.fmax + '|' + state.n + '|' + state.oversample;
            if (cfg !== String(lastCfgKey)) {
                lastCfgKey = cfg;
                window.MTLogger.log('fr:config', 'config changed', { mode: state.mode, fmin: state.fmin, fmax: state.fmax, n: state.n, oversample: state.oversample, outPin: state.outPin, inPin: state.inPin });
            }
        }
    }

    function chooseMode(freq) {
        if (state.vna) return FR_MODE_VNA;
        if (state.mode === 'direct8') return FR_MODE_DIRECT8;
        if (state.mode === 'direct470') return FR_MODE_DIRECT470;
        if (state.mode === 'direct') return FR_MODE_DIRECT;
        if (state.mode === 'sine') return FR_MODE_SINE;
        if (state.mode === 'sinehs') return FR_MODE_SINE_HS;
        return FR_MODE_DIODE;
    }

    // Uniform linear request snapped to real hardware frequencies. The helper
    // keeps the full requested point count by adding other real timer
    // frequencies where snapped targets collide at the high end.
    function buildPoints() {
        const fmin = Math.max(1, state.fmin);
        const fmax = Math.max(fmin, state.fmax);
        const n = Math.max(2, state.n);
        if (fmax === fmin || n <= 1) return [snapForMode(fmin, chooseMode(fmin))];
        return buildHardwarePoints(fmin, fmax, n, chooseMode(fmin));
    }

    function stopOtherInstruments() {
        try { if (typeof window.stopVoltmeter === 'function') window.stopVoltmeter(); } catch (e) {}
        try { if (typeof window.stopOsc === 'function') window.stopOsc(); } catch (e) {}
        if (typeof microTester !== 'undefined' && microTester.device) {
            microTester.sendCommand(CMD_SIG_STOP);
            microTester.sendCommand(CMD_SIGMA_DELTA_STOP);
            microTester.sendCommand(CMD_COMP_STOP);
        }
    }

    async function sendFrStart() {
        stopOtherInstruments();
        const limit = MT_FR_DIRECT_LIMIT_HZ;
        const over = (state.oversample !== undefined) ? (state.oversample >>> 0) : 16;
        // Trailing bytes: legacy TP pair defaults (TP2->TP1), then the ETS
        // opt-in flag (payload[9], absent on legacy hosts/firmware).
        const ets = frEtsEnabled() ? 1 : 0;
        // payload[10]: VNA drive generator = the FR mode selected while VNA
        // is on (same generator/waveform/ceiling as FR). Ignored outside VNA.
        const vnaGen = state.vna ? vnaGenMode() : FR_MODE_SINE;
        await microTester.sendCommand(CMD_FR_START, new Uint8Array([
            state.outPin, state.inPin,
            limit & 0xFF, (limit >> 8) & 0xFF, (limit >> 16) & 0xFF, (limit >> 24) & 0xFF,
            over & 0xFF, 1, 0, ets, vnaGen
        ]));
    }

    function requestPoint(freq, mode, timeoutMs) {
        if (pendingResolve) return Promise.reject(new Error('busy'));
        // Direct / Diode use PA8: send a frequency the timer can really make.
        // The firmware echoes the same value in PKT_FR_DATA, so calibration
        // and DUT points are keyed by this hardware frequency automatically.
        const nm = normalizeMode(mode);
        if (freq > 0) {
            freq = snapForMode(freq, nm);
        }
        if (!timeoutMs) {
            const overCount = Math.max(1, (state.oversample !== undefined) ? state.oversample : 16);
            const scale = Math.max(1, overCount / 16);
            if (freq < 10) timeoutMs = Math.round(20000 * scale);
            else if (freq < 30) timeoutMs = Math.round(12000 * scale);
            else if (freq < 100) timeoutMs = Math.round(8000 * scale);
            else if (mode === FR_MODE_SINE || mode === FR_MODE_SINE_HS || mode === FR_MODE_VNA) timeoutMs = Math.round(5000 * scale);
            else timeoutMs = Math.round(4000 * scale);
            // VNA takes two captures per point (Vref and Vdut).
            if (normalizeMode(mode) === FR_MODE_VNA) timeoutMs = Math.round(timeoutMs * 2);
        }
        return new Promise((resolve, reject) => {
            pendingFreq = freq >>> 0;
            pendingResolve = resolve;
            const payload = new Uint8Array(5);
            payload[0] = freq & 0xFF;
            payload[1] = (freq >> 8) & 0xFF;
            payload[2] = (freq >> 16) & 0xFF;
            payload[3] = (freq >> 24) & 0xFF;
            payload[4] = mode;
            microTester.sendCommand(CMD_FR_STEP, payload);
            if (window.MTLogger) window.MTLogger.log('fr:send', 'CMD_FR_STEP', { freq: freq >>> 0, mode, timeoutMs });
            pendingTimer = setTimeout(() => {
                if (pendingResolve) {
                    pendingResolve = null;
                    pendingFreq = null;
                    if (window.MTLogger) window.MTLogger.log('fr:timeout', 'FR point timeout', { freq: freq >>> 0, mode, timeoutMs });
                    reject(new Error('timeout'));
                }
            }, timeoutMs);
        });
    }

    // Live progressive sweep. In continuous mode the previous pass's
    // points are kept and updated in place (matched by freq+mode) instead
    // of being cleared, so the trace never blanks between passes; stale
    // frequencies from a changed grid are pruned only after a fully
    // measured pass.
    async function runSweep(points) {
        const keepPrev = !!state.continuous;
        if (!keepPrev) state.dut = [];
        render();
        if (window.MTLogger) window.MTLogger.log('fr:sweep', 'sweep start', points.length + ' points');
        let measured = 0;

        for (let i = 0; i < points.length; i++) {
            if (!state.busy) break;
            const f = points[i];
            const mode = chooseMode(f);
            setStatus(`Sweep ${i + 1}/${points.length} · ${fmtHz(f)} · ${modeName(mode)}`, 'active');
            try {
                const resp = await requestPoint(f, mode);
                if (!resp) break;
                if (resp.mode === 0xFF) {
                    // Firmware reports capture failure (mode 0xFF, value 0): skip the point instead of plotting a fake -66 dB null.
                    if (window.MTLogger) window.MTLogger.warn('fr:point_fail', 'firmware capture failure, point skipped', { freq: f, mode });
                    continue;
                }
                const pointMode = normalizeMode((resp.mode !== 0xFF && resp.mode !== undefined) ? resp.mode : mode);
                const pt = {
                    freq: resp.freq >>> 0,
                    mode: pointMode,
                    value: resp.value >>> 0,
                    phase: (resp.phase !== undefined && isFinite(resp.phase)) ? resp.phase : 0.0
                };
                const exIdx = keepPrev ? state.dut.findIndex(p => (p.freq >>> 0) === pt.freq && normalizeMode(p.mode) === pt.mode) : -1;
                if (exIdx >= 0) state.dut[exIdx] = pt;
                else state.dut.push(pt);
                measured++;
                render();
            } catch (err) {
                if (window.MTLogger) window.MTLogger.warn('fr:point_err', 'point failed', { f, err: err?.message || err });
                if (!state.busy) break;
            }
        }
        if (keepPrev && measured === points.length && points.length > 0) {
            const keep = new Set(points.map(p => p >>> 0));
            state.dut = state.dut.filter(p => keep.has(p.freq >>> 0));
            state.dut.sort((a, b) => (a.freq >>> 0) - (b.freq >>> 0));
        }
        return state.dut;
    }

    function setButtons() {
        const conn = !!(typeof microTester !== 'undefined' && microTester.device);
        const vna = !!state.vna;
        if (btnSweep) btnSweep.disabled = state.busy;
        if (btnSweepPhase) btnSweepPhase.disabled = state.busy;
        if (btnSweepBode) btnSweepBode.disabled = state.busy;
        if (btnCalibOpen) btnCalibOpen.disabled = state.busy || vna;
        if (btnCalibOpenFr) btnCalibOpenFr.disabled = state.busy || vna;
        if (btnCalibReset) btnCalibReset.style.pointerEvents = (state.busy || vna) ? 'none' : '';
        if (btnVnaCalThru) btnVnaCalThru.disabled = state.busy || !vna;
        if (btnVnaCalOpen) btnVnaCalOpen.disabled = state.busy || !vna;
        if (btnVnaCalShort) btnVnaCalShort.disabled = state.busy || !vna;
        if (btnVnaCalLoad) btnVnaCalLoad.disabled = state.busy || !vna;
        if (btnVnaCalClear) btnVnaCalClear.disabled = state.busy || !vna;
        // In VNA mode the same dropdown selects the FR generator that
        // drives the VNA fixture, so it stays enabled in both modes.
        if (selMode) selMode.disabled = state.busy;
        if (chkVna) chkVna.disabled = state.busy;
        if (btnStop) btnStop.disabled = !state.busy;
    }

    // Update FR <-> VNA panel chrome (VNA config card, labels, legends, hints).
    function updateVnaUi() {
        const on = !!state.vna;
        if (cardFrVna) cardFrVna.style.display = on ? '' : 'none';
        // The mode dropdown stays active in VNA mode: it selects the same
        // generator choice as FR (and its ceiling / snapping / wiring).
        if (selMode) selMode.disabled = state.busy;

        if (btnSweep) {
            btnSweep.textContent = on ? 'VNA Magnitude' : 'Gain Sweep';
            btnSweep.title = on ? 'VNA sweep: magnitude (dB)' : 'Sweep Magnitude';
        }
        if (btnSweepPhase) {
            btnSweepPhase.textContent = on ? 'VNA Phase' : 'Phase Sweep';
            btnSweepPhase.title = on ? 'VNA sweep: phase (deg)' : 'Sweep Phase';
        }
        if (btnSweepBode) {
            btnSweepBode.textContent = on ? 'VNA Bode (Both)' : 'Bode (Both)';
            btnSweepBode.title = on ? 'VNA sweep: magnitude and phase' : 'Sweep Both Gain and Phase (Bode)';
        }
        if (btnViewGain) btnViewGain.textContent = on ? 'Mag' : 'Gain';
        if (btnViewPhase) btnViewPhase.textContent = 'Phase';
        if (btnViewBoth) btnViewBoth.textContent = 'Bode';

        if (on) {
            const gen = vnaGenMode();
            const isDiodeGen = (gen === FR_MODE_DIODE);
            if (selVnaType) {
                const s11opt = selVnaType.querySelector('option[value="s11"]');
                if (s11opt) s11opt.disabled = isDiodeGen;
                if (isDiodeGen && state.vnaType === 's11') {
                    state.vnaType = 's21';
                    selVnaType.value = 's21';
                }
            }
            const isS11 = !isDiodeGen && (state.vnaType === 's11');
            if (fldVnaRs) fldVnaRs.style.display = isS11 ? '' : 'none';
            if (btnVnaCalThru) btnVnaCalThru.style.display = isS11 ? 'none' : '';
            for (const b of [btnVnaCalOpen, btnVnaCalShort, btnVnaCalLoad]) {
                if (b) b.style.display = isS11 ? '' : 'none';
            }
            if (btnVnaCalClear) btnVnaCalClear.style.display = '';
            if (lblVnaHint) {
                const drive = vnaDrivePin();
                if (isDiodeGen) {
                    lblVnaHint.innerHTML = '<strong>Diode generator (scalar):</strong> PA8 meander -&gt; diode detector -&gt; PB0; PA7 is not used. Only S21 magnitude with THRU calibration is meaningful (detector level relative to THRU); phase and S11 need a vector generator such as Sine or Direct.';
                } else if (isS11) {
                    lblVnaHint.innerHTML = `<strong>S11 (series Rs):</strong> ${drive} -&gt; Rs -&gt; DUT node; connect <strong>PA7/TP1 = Vref</strong> at the source side of Rs and <strong>PB0 = Vdut</strong> at the DUT node, DUT to GND. Calibrate with Open, Short and Load (Z0) at the DUT plane; use short leads (DC-block if needed). The dB trace is S11 = 20*log10(|Gamma|); hover it to read <strong>SWR = (1+|Gamma|)/(1-|Gamma|)</strong> alongside Z and phase.`;
                } else {
                    lblVnaHint.innerHTML = `<strong>S21 (THRU):</strong> ${drive} -&gt; DUT input; connect <strong>PA7/TP1 = Vref</strong> at the DUT input and <strong>PB0 = Vdut</strong> at the DUT output (50 Ohm load to GND). Calibrate THRU with the DUT replaced by a wire.`;
                }
            }
            if (lblVnaCalStatus) {
                lblVnaCalStatus.textContent = vnaCalStatusText();
                lblVnaCalStatus.style.color = (isS11 ? vnaSolReady() : vnaCalReady('thru')) ? '#4ade80' : '#f59e0b';
            }
        } else if (lblVnaCalStatus) {
            lblVnaCalStatus.textContent = '';
        }
        if (typeof setViewMode === 'function') setViewMode(state.viewMode);
    }

    function stopSweep() {
        state.busy = false;
        if (typeof microTester !== 'undefined' && microTester.device) {
            microTester.sendCommand(CMD_FR_STOP);
        }
        setStatus('Stopped', 'stopped');
        if (pendingTimer) clearTimeout(pendingTimer);
        if (pendingResolve) {
            const r = pendingResolve;
            pendingResolve = null;
            pendingFreq = null;
            r(null);
        }
        render();
    }

    function ensureRefIndex() {
        if (!refDirty && refIndex) return;
        refIndex = {};
        for (const p of state.ref) {
            const m = normalizeMode(p.mode);
            const z = (m === FR_MODE_DIODE) ? (state.zero.diode || 0) : 0;
            const rawV = (p.value >>> 0);
            const v = (m === FR_MODE_DIODE && !p.isDefault) ? Math.max(1, rawV - z) : rawV;
            if (v <= 0) continue;
            const list = refIndex[m] || (refIndex[m] = []);
            if (p.phase === undefined || p.phase === null || !isFinite(p.phase)) continue; // skip points without phase: interpolating them as 0 deg would bend the reference
            list.push({ f: p.freq >>> 0, lf: p.freq, lv: Math.log(v), phase: p.phase });
        }
        for (const m in refIndex) refIndex[m].sort((a, b) => a.f - b.f);
        refDirty = false;
    }

    function getRefLogAt(freq, mode) {
        ensureRefIndex();
        const m = normalizeMode(mode);
        const list = refIndex && refIndex[m];
        if (!list || list.length === 0) return null;
        const lf = freq;
        const first = list[0], last = list[list.length - 1];
        if (lf <= first.lf) return first.lv;
        if (lf >= last.lf) return last.lv;
        let lo = 0, hi = list.length - 1;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (list[mid].lf < lf) lo = mid; else hi = mid;
        }
        const a = list[lo], b = list[hi];
        const t = (lf - a.lf) / (b.lf - a.lf);
        return a.lv + t * (b.lv - a.lv);
    }

    function getRefPhaseAt(freq, mode) {
        ensureRefIndex();
        const m = normalizeMode(mode);
        const list = refIndex && refIndex[m];
        if (!list || list.length === 0) return 0.0;
        const lf = freq;
        const first = list[0], last = list[list.length - 1];
        if (lf <= first.lf) return first.phase || 0.0;
        if (lf >= last.lf) return last.phase || 0.0;
        let lo = 0, hi = list.length - 1;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (list[mid].lf < lf) lo = mid; else hi = mid;
        }
        const a = list[lo], b = list[hi];
        const t = (lf - a.lf) / (b.lf - a.lf);
        return (a.phase || 0.0) + t * ((b.phase || 0.0) - (a.phase || 0.0));
    }

    function refSpan(mode) {
        ensureRefIndex();
        const m = normalizeMode(mode);
        const list = refIndex && refIndex[m];
        if (!list || list.length === 0) return null;
        return { lo: list[0].f, hi: list[list.length - 1].f };
    }

    function computeDb() {
        if (state.vna) return computeVnaData();
        const DB_LOG10 = 20 / Math.LN10;
        const results = [];
        if (!state.dut || state.dut.length === 0) return results;

        let maxSig = 1;
        for (const d of state.dut) {
            const rawV = (d.value >>> 0);
            if (rawV > maxSig) maxSig = rawV;
        }

        for (const d of state.dut) {
            const m = normalizeMode(d.mode);
            if (m === FR_MODE_VNA) continue;
            const z = (m === FR_MODE_DIODE) ? (state.zero.diode || 0) : 0;
            const rawV = (d.value >>> 0);
            const dutSig = Math.max(1, (m === FR_MODE_DIODE) ? (rawV - z) : rawV);
            const refLog = getRefLogAt(d.freq >>> 0, m);

            let db;
            if (refLog !== null) {
                db = DB_LOG10 * (Math.log(dutSig) - refLog);
            } else {
                db = 20 * Math.log10(dutSig / maxSig);
            }

            // Phase calculation. Zero-signal points (below the noise floor) get
            // NO phase value: injecting a fake 0 deg point would corrupt the
            // unwrap chain exactly where the DUT signal dies out.
            const rawPhase = (d.phase !== undefined && isFinite(d.phase)) ? d.phase : 0.0;
            const refPhase = getRefPhaseAt(d.freq >>> 0, m);
            let relPhase = null;
            if (dutSig > 3) {
                relPhase = rawPhase - refPhase;
                while (relPhase > 180.0) relPhase -= 360.0;
                while (relPhase < -180.0) relPhase += 360.0;
            }

            if (isFinite(db)) {
                results.push({
                    freq: d.freq >>> 0,
                    mode: m,
                    ref: refLog !== null ? Math.round(Math.exp(refLog)) : 0,
                    dut: rawV,
                    db: db,
                    rawPhase: rawPhase,
                    phase: relPhase,
                    phaseUnwrapped: relPhase
                });
            }
        }

        // Unwrap phase across frequency points for a smooth continuous curve.
        // Invalid points (below the noise floor) are skipped: the curve breaks
        // there and the unwrap chain resumes from the last valid point.
        let prev = null;
        let offset = 0.0;
        for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (r.phase === null || !isFinite(r.phase)) { r.phaseUnwrapped = null; continue; }
            if (prev === null) {
                r.phaseUnwrapped = r.phase;
            } else {
                let cur = r.phase + offset;
                let diff = cur - prev;
                if (diff > 180.0) {
                    offset -= 360.0 * Math.round(diff / 360.0);
                } else if (diff < -180.0) {
                    offset += 360.0 * Math.round(-diff / 360.0);
                }
                r.phaseUnwrapped = r.phase + offset;
            }
            prev = r.phaseUnwrapped;
        }

        return results;
    }

    function normCurve(points) {
        if (!points || points.length === 0) return [];
        let maxV = 1;
        for (const p of points) {
            const v = (p.value >>> 0);
            if (v > maxV) maxV = v;
        }
        return points.map(p => ({
            freq: p.freq >>> 0,
            mode: normalizeMode(p.mode),
            ref: 0,
            dut: p.value >>> 0,
            db: 20 * Math.log10(Math.max(1, p.value >>> 0) / maxV),
            phase: (p.phase !== undefined && p.phase !== null && isFinite(p.phase)) ? p.phase : null,
            phaseUnwrapped: (p.phase !== undefined && p.phase !== null && isFinite(p.phase)) ? p.phase : null
        }));
    }

    function currentData() {
        if (!state.dut || state.dut.length === 0) return [];
        const dbData = computeDb();
        if (dbData.length > 0) return dbData;
        return normCurve(state.dut);
    }

    function render() {
        renderRange();
        renderCanvas();
    }

    function renderRange() {
        if (!rangeEl) return;
        parseConfig();
        const overStr = (state.oversample === 0) ? '1x' : `${state.oversample}x`;
        if (state.vna) {
            const isDiodeGen = (vnaGenMode() === FR_MODE_DIODE);
            const vtype = (!isDiodeGen && state.vnaType === 's11') ? 'S11' : 'S21';
            const etsStrV = (state.ets && frCeilingHzForMode(vnaGenMode()) > frMaxFreqHz()) ? ' · ETS' : '';
            rangeEl.innerText = `${vtype} · ${fmtHz(state.fmin)}–${fmtHz(state.fmax)} · ${buildPoints().length} pts · ${overStr}${etsStrV} · ${vnaCalStatusText()}`;
            rangeEl.title = `VNA ${vtype} [${vnaGenLabel()}] · Range: ${fmtHz(state.fmin)} - ${fmtHz(state.fmax)} · ${buildPoints().length} pts (${overStr} oversample)${etsStrV} · Measured: ${state.dut ? state.dut.length : 0} pts · ${vnaCalStatusText()}`;
            return;
        }
        const nm = normalizeMode(state.mode);
        const refPts = state.ref.filter(p => normalizeMode(p.mode) === nm);
        const refIsDefault = refPts.length > 0 && refPts.every(p => p.isDefault);
        const realCeil = frMaxFreqHz();
        const refHiPts = refPts.filter(p => (p.freq >>> 0) > realCeil);
        const refHiDefault = refHiPts.length > 0 && refHiPts.every(p => p.isDefault);
        const parts = [`${fmtHz(state.fmin)}–${fmtHz(state.fmax)}`, `${buildPoints().length} pts`, overStr];
        let titleExtra = '';
        if (state.ets && state.fmax > realCeil) {
            const modeLabel = (nm === FR_MODE_SINE_HS) ? 'Sine HS' : 'Direct';
            if (refIsDefault || refHiDefault) {
                parts.push('ETS: calibrate loopback');
                titleExtra = `ETS is ON, but the reference above ${fmtHz(realCeil)} is still the factory default: calibrate ${modeLabel} loopback with ETS ON.`;
            } else {
                parts.push('ETS');
            }
        }
        if (refIsDefault) {
            const others = otherCalibratedProfiles();
            parts.push(others.length ? `UNCALIBRATED (cal in ${others.join('/')})` : 'UNCALIBRATED');
            titleExtra = `Uncalibrated for ${frCalClockLabel()}: factory default reference active` +
                (others.length ? `; a real calibration exists in ${others.join(', ')}` : '; calibrate loopback');
        } else if (calBorrowedFrom && !(state.ets && refHiDefault)) {
            titleExtra = `Reference borrowed from ${calBorrowedFrom} — recalibrate loopback for ${frCalClockLabel()}`;
        }
        if (state.dut && state.dut.length > 0) {
            const gainPts = state.dut.filter(p => p.value !== undefined).length;
            const phasePts = state.dut.filter(p => p.phase !== undefined && isFinite(p.phase)).length;
            parts.push(`${gainPts}/${phasePts} meas`);
        }
        rangeEl.innerText = parts.join(' · ');
        rangeEl.title = titleExtra || rangeEl.innerText;
    }

    function resizeCanvas() {
        if (!canvas) return;
        const dpr = window.devicePixelRatio || 1;
        const width = canvas.parentElement ? canvas.parentElement.clientWidth : canvas.clientWidth;
        const height = canvas.parentElement ? canvas.parentElement.clientHeight : canvas.clientHeight;
        const w = Math.max(320, (width || 600) * dpr);
        const h = Math.max(200, (height || 300) * dpr);
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    // Linear Frequency Scale Grid & Response Plot Renderer (Clean solid line, no gradient glow)
    function renderCanvas() {
        if (!canvas) return;
        resizeCanvas();
        const ctx = canvas.getContext('2d');
        const W = canvas.parentElement ? canvas.parentElement.clientWidth : (canvas.clientWidth || 600);
        const H = canvas.parentElement ? canvas.parentElement.clientHeight : (canvas.clientHeight || 300);
        
        const isBoth = (state.viewMode === 'both');
        const isPhaseOnly = (state.viewMode === 'phase');
        const isGainOnly = (state.viewMode === 'gain' || !state.viewMode);

        const padL = 52, padR = isBoth ? 52 : 24, padT = 24, padB = 34;
        const plotW = Math.max(10, W - padL - padR);
        const plotH = Math.max(10, H - padT - padB);

        // Dark background
        ctx.clearRect(0, 0, W, H);
        ctx.fillStyle = '#0b132b';
        ctx.fillRect(0, 0, W, H);

        const data = currentData();
        const [fmin, fmax] = graphViewRange();
        const fSpan = Math.max(1, fmax - fmin);

        // Determine Y-axis dB bounds
        let dbVals = [];
        let phaseVals = [];
        for (const p of data) {
            if (isFinite(p.db)) dbVals.push(p.db);
            const pv = (p.phaseUnwrapped !== undefined && isFinite(p.phaseUnwrapped)) ? p.phaseUnwrapped : p.phase;
            if (isFinite(pv)) phaseVals.push(pv);
        }
        let yMinDb = dbVals.length > 0 ? Math.min(...dbVals.concat([0])) : -50;
        let yMaxDb = dbVals.length > 0 ? Math.max(...dbVals.concat([0])) : 6;
        if (!isFinite(yMinDb) || !isFinite(yMaxDb) || yMaxDb - yMinDb < 6) {
            const m = isFinite(yMinDb) ? yMinDb : -6;
            yMinDb = Math.min(m, -3) - 2;
            yMaxDb = Math.max(yMaxDb, 0) + 2;
        }
        yMinDb = Math.floor(yMinDb - 1);
        yMaxDb = Math.ceil(yMaxDb + 1);

        // Determine Phase Y-axis bounds (degrees)
        let yMinPhase = -180;
        let yMaxPhase = 180;
        if (phaseVals.length > 0) {
            let minP = Math.min(...phaseVals);
            let maxP = Math.max(...phaseVals);
            if (minP < -180 || maxP > 180) {
                const span = maxP - minP;
                const step = span > 720 ? 180 : (span > 360 ? 90 : 45);
                yMinPhase = Math.floor((minP - 15) / step) * step;
                yMaxPhase = Math.ceil((maxP + 15) / step) * step;
            }
        }

        // Align 0 dB and 0 deg to the exact same vertical fraction on canvas when both axes are shown
        if (isBoth) {
            const rDb = Math.max(0.05, Math.min(0.95, yMaxDb / (yMaxDb - yMinDb)));
            const rPhase = Math.max(0.05, Math.min(0.95, yMaxPhase / (yMaxPhase - yMinPhase)));
            const r = Math.max(rDb, rPhase);

            if (rDb < r && (1 - r) > 0.001) {
                yMaxDb = Math.ceil((-yMinDb * r) / (1 - r));
            } else if (rDb > r && r > 0.001) {
                yMinDb = Math.floor((-yMaxDb * (1 - r)) / r);
            }

            if (rPhase < r && (1 - r) > 0.001) {
                yMaxPhase = Math.ceil((-yMinPhase * r) / (1 - r));
            } else if (rPhase > r && r > 0.001) {
                yMinPhase = Math.floor((-yMaxPhase * (1 - r)) / r);
            }
        }

        // Coordinate transforms
        const X = (f) => padL + ((f - fmin) / fSpan) * plotW;
        const Y_db = (db) => padT + ((yMaxDb - db) / (yMaxDb - yMinDb)) * plotH;
        const Y_phase = (deg) => padT + ((yMaxPhase - deg) / (yMaxPhase - yMinPhase)) * plotH;

        // ---- 1. Vertical Frequency Grid & Ticks (Linear) ----
        ctx.font = '10px JetBrains Mono, monospace';
        ctx.lineWidth = 1;

        const xStep = niceStep(fSpan);
        const minorStep = xStep / 5;

        // Minor ticks
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.08)';
        const startMinor = Math.ceil(fmin / minorStep) * minorStep;
        for (let f = startMinor; f <= fmax + 1e-9; f += minorStep) {
            const x = X(f);
            if (x < padL || x > padL + plotW) continue;
            ctx.beginPath();
            ctx.moveTo(x, padT);
            ctx.lineTo(x, padT + plotH);
            ctx.stroke();
        }

        // Major lines and labels
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
        ctx.fillStyle = '#94a3b8';
        const startMajor = Math.ceil(fmin / xStep) * xStep;
        for (let f = startMajor; f <= fmax + 1e-9; f += xStep) {
            const x = X(f);
            if (x >= padL - 1 && x <= padL + plotW + 1) {
                ctx.beginPath();
                ctx.moveTo(x, padT);
                ctx.lineTo(x, padT + plotH);
                ctx.stroke();

                const label = fmtHz(f);
                const textW = ctx.measureText(label).width;
                const tx = Math.max(padL, Math.min(padL + plotW - textW, x - textW / 2));
                ctx.fillText(label, tx, padT + plotH + 18);
            }
        }

        // ---- 2. Horizontal Grid Lines & Y-Axes ----
        if (!isPhaseOnly) {
            // Left Axis: Gain in dB
            const yStep = niceStep(yMaxDb - yMinDb);
            for (let v = Math.floor(yMinDb / yStep) * yStep; v <= yMaxDb + 1e-9; v += yStep) {
                const y = Y_db(v);
                if (y < padT || y > padT + plotH) continue;
                ctx.strokeStyle = (Math.abs(v) < 1e-6) ? 'rgba(56, 189, 248, 0.35)' : 'rgba(56, 189, 248, 0.12)';
                ctx.beginPath();
                ctx.moveTo(padL, y);
                ctx.lineTo(padL + plotW, y);
                ctx.stroke();
                ctx.fillStyle = '#38bdf8';
                ctx.fillText(v.toFixed(0) + ' dB', 6, y + 3);
            }

            // Highlight 0 dB Reference line
            const y0 = Y_db(0);
            if (y0 >= padT && y0 <= padT + plotH) {
                ctx.strokeStyle = 'rgba(34, 197, 94, 0.75)';
                ctx.setLineDash([4, 4]);
                ctx.beginPath();
                ctx.moveTo(padL, y0);
                ctx.lineTo(padL + plotW, y0);
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.fillStyle = '#4ade80';
                ctx.fillText(isBoth ? '0 dB / 0°' : '0 dB', padL + plotW - (isBoth ? 60 : 32), y0 - 4);
            }
        }

        if (isPhaseOnly) {
            // Left Axis: Phase in Degrees
            const span = yMaxPhase - yMinPhase;
            const phaseStep = span > 720 ? 180 : (span > 360 ? 90 : 45);
            for (let v = yMinPhase; v <= yMaxPhase + 1e-9; v += phaseStep) {
                const y = Y_phase(v);
                if (y < padT || y > padT + plotH) continue;
                ctx.strokeStyle = (Math.abs(v) < 1e-6) ? 'rgba(251, 191, 36, 0.35)' : 'rgba(251, 191, 36, 0.12)';
                ctx.beginPath();
                ctx.moveTo(padL, y);
                ctx.lineTo(padL + plotW, y);
                ctx.stroke();
                ctx.fillStyle = '#fbbf24';
                ctx.fillText(v.toFixed(0) + '°', 6, y + 3);
            }

            // Highlight 0 deg Reference line
            const yp0 = Y_phase(0);
            if (yp0 >= padT && yp0 <= padT + plotH) {
                ctx.strokeStyle = 'rgba(34, 197, 94, 0.75)';
                ctx.setLineDash([4, 4]);
                ctx.beginPath();
                ctx.moveTo(padL, yp0);
                ctx.lineTo(padL + plotW, yp0);
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.fillStyle = '#4ade80';
                ctx.fillText('0°', padL + plotW - 28, yp0 - 4);
            }
        } else if (isBoth) {
            // Right Axis: Phase in Degrees for Bode Plot
            const span = yMaxPhase - yMinPhase;
            const phaseStep = span > 720 ? 180 : (span > 360 ? 90 : 45);
            for (let v = yMinPhase; v <= yMaxPhase + 1e-9; v += phaseStep) {
                const y = Y_phase(v);
                if (y < padT || y > padT + plotH) continue;
                ctx.fillStyle = '#fbbf24';
                ctx.fillText(v.toFixed(0) + '°', padL + plotW + 8, y + 3);
            }
        }

        // Outer plot frame
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
        ctx.lineWidth = 1;
        ctx.strokeRect(padL, padT, plotW, plotH);

        // ---- 3. Draw Curves ----
        if (data.length >= 2) {
            const sortedData = data.slice().sort((a, b) => a.freq - b.freq);

            // A. Draw Gain Curve (if Gain or Both)
            if (!isPhaseOnly) {
                ctx.strokeStyle = '#38bdf8';
                ctx.lineWidth = 2.0;
                ctx.lineJoin = 'round';
                ctx.lineCap = 'round';
                ctx.beginPath();
                let started = false;
                for (const p of sortedData) {
                    const x = X(p.freq);
                    const y = Y_db(p.db);
                    if (x < padL - 10 || x > padL + plotW + 10) continue;
                    if (!started) {
                        ctx.moveTo(x, y);
                        started = true;
                    } else {
                        ctx.lineTo(x, y);
                    }
                }
                ctx.stroke();

                // Point dots
                if (sortedData.length <= 512) {
                    for (const p of sortedData) {
                        const x = X(p.freq);
                        const y = Y_db(p.db);
                        if (x < padL || x > padL + plotW) continue;
                        ctx.fillStyle = '#38bdf8';
                        ctx.beginPath();
                        ctx.arc(x, y, 3, 0, Math.PI * 2);
                        ctx.fill();
                        ctx.strokeStyle = '#0b132b';
                        ctx.lineWidth = 1;
                        ctx.stroke();
                    }
                }

                // Cutoff frequency detection & line
                if (chkShowFc && chkShowFc.checked && !state.vna) {
                    let maxDb = -Infinity;
                    for (const p of sortedData) {
                        if (p.db > maxDb) maxDb = p.db;
                    }
                    const cutoffDb = maxDb - 3;
                    const yCut = Y_db(cutoffDb);
                    if (yCut >= padT && yCut <= padT + plotH) {
                        ctx.strokeStyle = '#f472b6';
                        ctx.setLineDash([4, 4]);
                        ctx.lineWidth = 1;
                        ctx.beginPath();
                        ctx.moveTo(padL, yCut);
                        ctx.lineTo(padL + plotW, yCut);
                        ctx.stroke();
                        ctx.setLineDash([]);
                        ctx.fillStyle = '#f472b6';
                        ctx.fillText('-3 dB', padL + 6, yCut - 4);
                    }

                    const cutoffFreq = findCutoff(sortedData, maxDb);
                    if (cutoffFreq && cutoffFreq >= fmin && cutoffFreq <= fmax) {
                        const xCut = X(cutoffFreq);
                        ctx.strokeStyle = '#f472b6';
                        ctx.setLineDash([2, 2]);
                        ctx.beginPath();
                        ctx.moveTo(xCut, padT);
                        ctx.lineTo(xCut, padT + plotH);
                        ctx.stroke();
                        ctx.setLineDash([]);

                        ctx.fillStyle = '#f472b6';
                        ctx.font = 'bold 10px JetBrains Mono, monospace';
                        ctx.fillText(`Fc (-3dB) ≈ ${fmtHz(cutoffFreq)}`, xCut + 6, yCut - 6);
                    }
                }
            }

            // B. Draw Phase Curve (if Phase or Both)
            if (!isGainOnly) {
                ctx.strokeStyle = '#fbbf24';
                ctx.lineWidth = 2.0;
                ctx.lineJoin = 'round';
                ctx.lineCap = 'round';
                if (isBoth) ctx.setLineDash([5, 3]);
                ctx.beginPath();
                let startedP = false;
                for (const p of sortedData) {
                    const x = X(p.freq);
                    const phaseVal = (p.phaseUnwrapped !== undefined && isFinite(p.phaseUnwrapped)) ? p.phaseUnwrapped :
                        ((p.phase !== undefined && p.phase !== null && isFinite(p.phase)) ? p.phase : NaN);
                    if (!isFinite(phaseVal)) { startedP = false; continue; } // gap: curve resumes at the next valid point
                    const y = Y_phase(phaseVal);
                    if (x < padL - 10 || x > padL + plotW + 10) continue;
                    if (!startedP) {
                        ctx.moveTo(x, y);
                        startedP = true;
                    } else {
                        ctx.lineTo(x, y);
                    }
                }
                ctx.stroke();
                ctx.setLineDash([]);

                // Point dots for Phase
                if (sortedData.length <= 512) {
                    for (const p of sortedData) {
                        const x = X(p.freq);
                        const phaseVal = (p.phaseUnwrapped !== undefined && isFinite(p.phaseUnwrapped)) ? p.phaseUnwrapped :
                            ((p.phase !== undefined && p.phase !== null && isFinite(p.phase)) ? p.phase : NaN);
                        if (!isFinite(phaseVal)) continue;
                        const y = Y_phase(phaseVal);
                        if (x < padL || x > padL + plotW) continue;
                        ctx.fillStyle = '#fbbf24';
                        ctx.beginPath();
                        ctx.arc(x, y, isBoth ? 2.5 : 3, 0, Math.PI * 2);
                        ctx.fill();
                        ctx.strokeStyle = '#0b132b';
                        ctx.lineWidth = 1;
                        ctx.stroke();
                    }
                }
            }
        } else if (data.length === 0 && !state.busy) {
            // Idle State
            ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
            const boxW = Math.min(440, plotW - 20);
            const boxH = 56;
            const boxX = padL + (plotW - boxW) / 2;
            const boxY = padT + (plotH - boxH) / 2;
            ctx.fillRect(boxX, boxY, boxW, boxH);
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
            ctx.lineWidth = 1;
            ctx.strokeRect(boxX, boxY, boxW, boxH);

            ctx.fillStyle = '#38bdf8';
            ctx.font = 'bold 12px JetBrains Mono, monospace';
            ctx.textAlign = 'center';
            const vnaBase = (state.vnaType === 's11') ? 'VNA S11' : 'VNA S21';
            const titleStr = state.vna
                ? (isPhaseOnly ? `${vnaBase} (Phase)` : (isBoth ? `${vnaBase} (Magnitude & Phase)` : `${vnaBase} (Magnitude)`))
                : (isPhaseOnly ? 'Phase Response' : (isBoth ? 'Bode Plot (Gain & Phase)' : 'Frequency Response'));
            ctx.fillText(`${titleStr} · Planned ${fmtHz(fmin)} → ${fmtHz(fmax)}`, padL + plotW / 2, boxY + 22);

            const genPin = state.vna ? `${vnaDrivePin()} -> fixture (PA7 = Vref)` : ((state.mode === 'sine' || state.mode === 'sinehs') ? 'PB5 (DAC)' : ((state.mode === 'direct' || state.mode === 'direct470') ? 'TP2 (PA6 PWM)' : 'PA8 (PWM Meander)'));
            const sensePin = state.vna ? ((vnaGenMode() === FR_MODE_DIODE) ? 'PB0 = detector (scalar)' : 'PB0 = Vdut') : ((state.mode === 'direct' || state.mode === 'direct470') ? 'TP1 (PA7 ADC)' : 'PB0 (ADC)');
            ctx.fillStyle = '#94a3b8';
            ctx.font = '11px JetBrains Mono, monospace';
            ctx.fillText(`Connect DUT to ${genPin} & ${sensePin} · Click Sweep`, padL + plotW / 2, boxY + 42);
            ctx.textAlign = 'left';
        }

        // ---- 4. Hover Crosshair & Tooltip ----
        if (hoverPoint) {
            const hx = X(hoverPoint.freq);
            const hy = !isPhaseOnly ? Y_db(hoverPoint.db) : Y_phase(hoverPoint.phase);

            ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
            ctx.setLineDash([2, 2]);
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(hx, padT);
            ctx.lineTo(hx, padT + plotH);
            ctx.moveTo(padL, hy);
            ctx.lineTo(padL + plotW, hy);
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(hx, hy, 5, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = !isPhaseOnly ? '#38bdf8' : '#fbbf24';
            ctx.lineWidth = 2;
            ctx.stroke();

            let tipText;
            const col = !isPhaseOnly ? '#38bdf8' : '#fbbf24';
            try {
                const dbNum = Number(hoverPoint.db);
                const pv = (hoverPoint.phaseUnwrapped !== undefined && isFinite(hoverPoint.phaseUnwrapped)) ? hoverPoint.phaseUnwrapped :
                    ((hoverPoint.phase !== undefined && hoverPoint.phase !== null && isFinite(hoverPoint.phase)) ? hoverPoint.phase : NaN);
                const pStr = isFinite(pv) ? `${pv >= 0 ? '+' : ''}${pv.toFixed(1)}°` : '--°';
                const gStr = `${dbNum >= 0 ? '+' : ''}${(isFinite(dbNum) ? dbNum : 0).toFixed(1)} dB`;
                const fStr = fmtHz(Number(hoverPoint.freq) || 0);
                if (state.vna) {
                    const isS11h = (hoverPoint.vnaType === 's11');
                    const label = isS11h ? 'S11' : 'S21';
                    if (!isPhaseOnly) {
                        if (isS11h && isFinite(hoverPoint.zr) && isFinite(hoverPoint.zi)) {
                            const zs = `${hoverPoint.zr.toFixed(1)}${hoverPoint.zi >= 0 ? '+' : '-'}j${Math.abs(hoverPoint.zi).toFixed(1)}`;
                            const swrStr = vnaFormatSwr(vnaSwrFromDb(dbNum));
                            tipText = `${fStr} - ${label} ${gStr} | SWR ${swrStr} | Z ${zs} Ohm` + (isBoth ? ` | Ph ${pStr}` : '');
                        } else if (isS11h) {
                            const swrStr = vnaFormatSwr(vnaSwrFromDb(dbNum));
                            tipText = `${fStr} - ${label} ${gStr} | SWR ${swrStr}` + (isBoth ? ` | Phase ${pStr}` : '');
                        } else {
                            tipText = `${fStr} - ${label} ${gStr}` + (isBoth ? ` | Phase ${pStr}` : '');
                        }
                    } else {
                        tipText = `${fStr} - ${label} Phase: ${pStr}`;
                    }
                } else if (isPhaseOnly) {
                    tipText = `${fStr} · Phase: ${pStr}`;
                } else if (isBoth) {
                    tipText = `${fStr} · Gain: ${gStr} | Phase: ${pStr}`;
                } else {
                    tipText = `${fStr} · ${gStr} (raw ${hoverPoint.dut})`;
                }

                ctx.font = 'bold 11px JetBrains Mono, monospace';
                ctx.textAlign = 'left';
                const tipW = ctx.measureText(tipText).width + 16;
                const tipH = 24;
                let tipX = hx + 10;
                let tipY = hy - 30;
                if (tipX + tipW > padL + plotW) tipX = hx - tipW - 10;
                if (tipY < padT) tipY = hy + 10;

                ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
                ctx.strokeStyle = col;
                ctx.lineWidth = 1;
                ctx.fillRect(tipX, tipY, tipW, tipH);
                ctx.strokeRect(tipX, tipY, tipW, tipH);

                ctx.fillStyle = col;
                ctx.fillText(tipText, tipX + 8, tipY + 16);
            } catch (err) {
                // Same kind of label, including raw, clamped into the canvas.
                const d = Number(hoverPoint.db);
                const dbTxt = isFinite(d) ? `${d.toFixed(1)} dB` : '-- dB';
                const rawTxt = (hoverPoint.dut !== undefined && hoverPoint.dut !== null) ? ` (raw ${hoverPoint.dut})` : '';
                tipText = `${fmtHz(Number(hoverPoint.freq) || 0)} · ${dbTxt}${rawTxt}`;
                ctx.font = 'bold 11px JetBrains Mono, monospace';
                ctx.textAlign = 'left';
                const w = ctx.measureText(tipText).width + 16;
                let x = hx + 10, y = hy - 30;
                if (x + w > W - 4) x = hx - w - 10;
                x = Math.max(2, Math.min(x, W - w - 2));
                y = Math.max(2, Math.min(y, H - 26));
                ctx.fillStyle = 'rgba(15, 23, 42, 0.95)';
                ctx.strokeStyle = col;
                ctx.lineWidth = 1;
                ctx.fillRect(x, y, w, 24);
                ctx.strokeRect(x, y, w, 24);
                ctx.fillStyle = col;
                ctx.fillText(tipText, x + 8, y + 16);
                if (window.console && console.warn) console.warn('fr:tooltip', err);
            }
        }

        if (viewLo > 0 || viewHi > 0) {
            ctx.fillStyle = '#94a3b8';
            ctx.fillText(`Zoom: ${fmtHz(fmin)} – ${fmtHz(fmax)} (double-click to reset)`, padL + 8, H - 8);
        }
    }

    function niceStep(range) {
        if (range <= 0) return 1;
        const raw = range / 7;
        const mag = Math.pow(10, Math.floor(Math.log10(raw)));
        const norm = raw / mag;
        if (norm < 1.5) return mag;
        if (norm < 3.5) return 2 * mag;
        if (norm < 7.5) return 5 * mag;
        return 10 * mag;
    }

    function findCutoff(data, maxDb) {
        if (!data || data.length < 2) return null;
        const target = maxDb - 3;
        const sorted = data.slice().sort((a, b) => a.freq - b.freq);

        for (let i = 1; i < sorted.length; i++) {
            const p0 = sorted[i - 1];
            const p1 = sorted[i];
            if ((p0.db >= target && p1.db <= target) || (p0.db <= target && p1.db >= target)) {
                if (Math.abs(p1.db - p0.db) < 1e-6) return p0.freq;
                const t = (target - p0.db) / (p1.db - p0.db);
                return Math.round(p0.freq + t * (p1.freq - p0.freq));
            }
        }
        return null;
    }

    function frGetMaxTurns() {
        return 6.0; // top turn covers 1 MHz..max (42 MHz Diode, 1.4/1.6 MHz others)
    }

    function frActiveCeilingHz() {
        // VNA mode reuses the FR generator selected in the mode dropdown, so
        // its ceiling follows that generator (Sine = realtime, Sine HS /
        // Direct modes = ETS opt-in 15 MHz, Diode = 42 MHz).
        return frCeilingHzForMode(state.vna ? state.mode : (selMode ? selMode.value : 'direct'));
    }

    function frFreqToTurns(freq) {
        const maxFreq = frActiveCeilingHz();
        freq = Math.max(1, Math.min(maxFreq, freq));
        if (freq <= 100)      return (freq - 1) / 99;
        if (freq <= 1000)     return 1 + (freq - 100) / 900;
        if (freq <= 10000)    return 2 + (freq - 1000) / 9000;
        if (freq <= 100000)   return 3 + (freq - 10000) / 90000;
        if (freq <= 1000000)  return 4 + (freq - 100000) / 900000;
        return 5 + (freq - 1000000) / (maxFreq - 1000000);
    }

    function frTurnsToFreq(turns) {
        const maxTurns = frGetMaxTurns();
        const maxFreq = frActiveCeilingHz();
        turns = Math.max(0, Math.min(maxTurns, turns));
        let f;
        if (turns <= 1)      f = 1 + turns * 99;
        else if (turns <= 2) f = 100 + (turns - 1) * 900;
        else if (turns <= 3) f = 1000 + (turns - 2) * 9000;
        else if (turns <= 4) f = 10000 + (turns - 3) * 90000;
        else if (turns <= 5) f = 100000 + (turns - 4) * 900000;
        else                 f = 1000000 + (turns - 5) * (maxFreq - 1000000);
        return Math.round(f);
    }

    // Quantize to 0.1% resolution (for mouse drag)
    function frQuantizeFine(freq) {
        freq = Math.max(1, freq);
        let step;
        if (freq < 100)           step = 1;
        else if (freq < 1000)     step = 1;
        else if (freq < 10000)    step = 10;
        else if (freq < 100000)   step = 100;
        else if (freq < 1000000)  step = 1000;
        else if (freq < 10000000) step = 10000;
        else                      step = 100000;
        return Math.max(1, Math.round(freq / step) * step);
    }

    // 1% step for mouse wheel
    function frCoarseStep(freq) {
        if (freq <= 100) return 1;
        if (freq <= 1000) return 10;
        if (freq <= 10000) return 100;
        if (freq <= 100000) return 1000;
        if (freq <= 1000000) return 10000;
        if (freq <= 10000000) return 100000;
        return 1000000;
    }

    function frKnobLabel(f) {
        if (f >= 1e6) {
            const s = (f / 1e6).toFixed(3).replace(/\.?0+$/, '');
            return s + '<br><span style="font-size:11px; color: #94a3b8">MHz</span>';
        }
        if (f >= 1e3) {
            const s = (f / 1e3).toFixed(3).replace(/\.?0+$/, '');
            return s + '<br><span style="font-size:11px; color: #94a3b8">kHz</span>';
        }
        return f.toFixed(0) + '<br><span style="font-size:11px; color: #94a3b8">Hz</span>';
    }

    function createFrKnob(knobId, fillId, thumbId, textId, inputId, isMin) {
        const knob = document.getElementById(knobId);
        const fill = document.getElementById(fillId);
        const thumb = document.getElementById(thumbId);
        const textEl = document.getElementById(textId);
        const input = document.getElementById(inputId);
        if (!knob || !fill || !thumb || !textEl || !input) return null;

        let isDragging = false;
        let lastKnobAngle = 0;
        let dragTurns = 0;

        function updateKnobUI(freq) {
            const turns = frFreqToTurns(freq);
            const frac = turns % 1.0;
            const totalDash = 251.33;
            fill.style.strokeDashoffset = totalDash - (frac * totalDash);
            const rad = ((-90 + frac * 360) * Math.PI) / 180;
            if (thumb.setAttribute) {
                thumb.setAttribute('cx', 50 + 40 * Math.cos(rad));
                thumb.setAttribute('cy', 50 + 40 * Math.sin(rad));
            }
            textEl.innerHTML = frKnobLabel(freq);
        }

        function clampValue(v) {
            const maxAllowed = frActiveCeilingHz();
            if (isMin) {
                const other = parseFreqString(inpFmax?.value, maxAllowed);
                return Math.max(1, Math.min(v, other));
            } else {
                const other = parseFreqString(inpFmin?.value, 1);
                return Math.max(other, Math.min(v, maxAllowed));
            }
        }

        function commitValue(v, updateInput = true) {
            const clamped = clampValue(Math.round(v));
            if (updateInput) {
                input.value = clamped;
            }
            dragTurns = frFreqToTurns(clamped);
            updateKnobUI(clamped);
            parseConfig();
            renderRange();
            renderCanvas();
        }

        function handleStart(e) {
            isDragging = true;
            const currentFreq = parseFreqString(input.value, isMin ? 20 : frMaxFreqHz());
            dragTurns = frFreqToTurns(currentFreq);

            const rect = knob.getBoundingClientRect();
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            let x = e.clientX, y = e.clientY;
            if (e.touches && e.touches.length > 0) { x = e.touches[0].clientX; y = e.touches[0].clientY; }
            lastKnobAngle = Math.atan2(y - cy, x - cx) * 180 / Math.PI;

            document.addEventListener('mousemove', handleMove);
            document.addEventListener('touchmove', handleMove, { passive: false });
            document.addEventListener('mouseup', handleStop);
            document.addEventListener('touchend', handleStop);
        }

        function handleMove(e) {
            if (!isDragging) return;
            e.preventDefault();
            const rect = knob.getBoundingClientRect();
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            let x = e.clientX, y = e.clientY;
            if (e.touches && e.touches.length > 0) { x = e.touches[0].clientX; y = e.touches[0].clientY; }

            const currentAngle = Math.atan2(y - cy, x - cx) * 180 / Math.PI;
            let delta = currentAngle - lastKnobAngle;
            if (delta > 180) delta -= 360;
            if (delta < -180) delta += 360;
            lastKnobAngle = currentAngle;

            const maxTurns = frGetMaxTurns();
            dragTurns = Math.max(0, Math.min(maxTurns, dragTurns + delta / 360));
            const newFreq = frQuantizeFine(frTurnsToFreq(dragTurns));
            commitValue(newFreq, true);
        }

        function handleStop() {
            if (!isDragging) return;
            isDragging = false;
            document.removeEventListener('mousemove', handleMove);
            document.removeEventListener('touchmove', handleMove);
            document.removeEventListener('mouseup', handleStop);
            document.removeEventListener('touchend', handleStop);
        }

        function applyWheel(e) {
            e.preventDefault();
            const cur = parseFreqString(input.value, isMin ? 20 : frMaxFreqHz());
            const dir = e.deltaY < 0 ? 1 : -1;
            const count = e.shiftKey ? 5 : 1;
            let next = cur;
            for (let i = 0; i < count; i++) {
                const step = frCoarseStep(next);
                next = Math.max(1, next + dir * step);
                next = Math.round(next / step) * step;
            }
            commitValue(next, true);
        }

        knob.addEventListener('mousedown', handleStart);
        knob.addEventListener('touchstart', handleStart, { passive: true });
        knob.addEventListener('wheel', applyWheel, { passive: false });
        input.addEventListener('wheel', applyWheel, { passive: false });

        // While typing: update preview without forcibly overwriting input text
        input.addEventListener('input', () => {
            const raw = input.value;
            const parsed = parseFreqString(raw, 0);
            if (parsed > 0) {
                updateKnobUI(parsed);
                parseConfig();
                renderRange();
            }
        });

        // On commit (blur, change, Enter): validate and format
        function commitFromInput() {
            const parsed = parseFreqString(input.value, isMin ? state.fmin : state.fmax);
            commitValue(parsed, true);
        }

        input.addEventListener('change', commitFromInput);
        input.addEventListener('blur', commitFromInput);

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                commitFromInput();
                input.blur();
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                const cur = parseFreqString(input.value, isMin ? 20 : frMaxFreqHz());
                const step = frCoarseStep(cur);
                commitValue(cur + (e.shiftKey ? step * 5 : step), true);
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                const cur = parseFreqString(input.value, isMin ? 20 : frMaxFreqHz());
                const step = frCoarseStep(cur);
                commitValue(Math.max(1, cur - (e.shiftKey ? step * 5 : step)), true);
            }
        });

        const initialVal = parseFreqString(input.value, isMin ? 20 : frMaxFreqHz());
        updateKnobUI(initialVal);

        return {
            sync: () => {
                const cur = parseFreqString(input.value, isMin ? 20 : frMaxFreqHz());
                const clamped = clampValue(cur);
                input.value = clamped;
                updateKnobUI(clamped);
            }
        };
    }

    // Canvas interactivity (Linear space)
    if (canvas) {
        const ZOOM_PADL = 52, ZOOM_PADR = 24;
        canvas.style.cursor = 'crosshair';

        canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            const [lo, hi] = graphViewRange();
            const rect = canvas.getBoundingClientRect();
            const plotW = (rect.width || 600) - ZOOM_PADL - ZOOM_PADR;
            const frac = Math.min(1, Math.max(0, (e.clientX - rect.left - ZOOM_PADL) / plotW));
            if (plotW <= 0 || !isFinite(frac)) return;

            const fAt = lo + (hi - lo) * frac;
            const k = Math.pow(2, e.deltaY / 400);

            let nLo = fAt - (fAt - lo) * k;
            let nHi = fAt + (hi - fAt) * k;
            if (nHi - nLo < 1) {
                nLo = fAt - 0.5;
                nHi = fAt + 0.5;
            }

            viewLo = Math.max(state.fmin, Math.round(nLo));
            viewHi = Math.min(state.fmax, Math.round(nHi));
            renderCanvas();
        }, { passive: false });

        canvas.addEventListener('dblclick', (e) => {
            e.preventDefault();
            resetGraphView();
            renderCanvas();
        });

        let dragActive = false, dragStartX = 0, dragStartLo = 0, dragStartHi = 0;
        canvas.addEventListener('mousedown', (e) => {
            dragActive = true;
            dragStartX = e.clientX;
            const [lo, hi] = graphViewRange();
            dragStartLo = lo;
            dragStartHi = hi;
            canvas.style.cursor = 'grabbing';
            e.preventDefault();
        });

        window.addEventListener('mousemove', (e) => {
            const rect = canvas.getBoundingClientRect();
            const plotW = (rect.width || 600) - ZOOM_PADL - ZOOM_PADR;

            if (dragActive) {
                if (plotW <= 0) return;
                const span = dragStartHi - dragStartLo;
                const dx = ((e.clientX - dragStartX) / plotW) * span;
                viewLo = Math.max(state.fmin, Math.round(dragStartLo - dx));
                viewHi = Math.min(state.fmax, Math.round(dragStartHi - dx));
                renderCanvas();
                return;
            }

            if (e.clientX >= rect.left + ZOOM_PADL && e.clientX <= rect.right - ZOOM_PADR &&
                e.clientY >= rect.top && e.clientY <= rect.bottom) {
                const mouseX = e.clientX - rect.left;
                const mouseY = e.clientY - rect.top;
                const data = currentData();
                const [fmin, fmax] = graphViewRange();
                const fSpan = Math.max(1, fmax - fmin);

                if (data.length > 0) {
                    let closest = null;
                    let minDistance = Infinity;
                    for (const p of data) {
                        const px = ZOOM_PADL + ((p.freq - fmin) / fSpan) * plotW;
                        const dist = Math.abs(px - mouseX);
                        if (dist < minDistance) {
                            minDistance = dist;
                            closest = p;
                        }
                    }
                    if (closest && minDistance < 50) {
                        hoverPoint = { ...closest, mouseX, mouseY };
                        renderCanvas();
                        return;
                    }
                }
            }
            if (hoverPoint) {
                hoverPoint = null;
                renderCanvas();
            }
        });

        window.addEventListener('mouseup', () => {
            if (!dragActive) return;
            dragActive = false;
            canvas.style.cursor = 'crosshair';
        });
    }

    const frKnobFmin = createFrKnob('knobFrFmin', 'knobFrFminFill', 'knobFrFminThumb', 'knobFrFminText', 'cfgFrFmin', true);
    const frKnobFmax = createFrKnob('knobFrFmax', 'knobFrFmaxFill', 'knobFrFmaxThumb', 'knobFrFmaxText', 'cfgFrFmax', false);

    if (selMode) {
        selMode.addEventListener('change', () => {
            // In VNA mode this dropdown selects the generator: flush the
            // previous generator's VNA calibration slot, reload the new one
            // and drop the trace (a different drive invalidates H data).
            const wasVna = state.vna && !state.busy;
            if (wasVna) saveVnaCal();
            parseConfig();
            if (wasVna) {
                loadVnaCal();
                state.dut = [];
                resetGraphView();
                updateVnaUi();
                updateFrBadge();
                setStatus(`VNA generator: ${vnaGenLabel()} - ${vnaCalStatusText()}`, '');
            }
            if (frKnobFmin) frKnobFmin.sync();
            if (frKnobFmax) frKnobFmax.sync();
            render();
        });
    }

    if (selPoints) {
        const onPointsUpdate = () => {
            parseConfig();
            render();
        };
        selPoints.addEventListener('input', onPointsUpdate);
        selPoints.addEventListener('change', onPointsUpdate);
    }

    if (selOversample) {
        selOversample.addEventListener('change', () => {
            parseConfig();
            render();
        });
    }

    if (chkShowFc) {
        chkShowFc.addEventListener('change', render);
    }

    // Continuous-sweep checkbox (FR Configuration): when checked, the
    // Gain/Phase/Bode sweep buttons loop passes until Stop/disconnect;
    // unchecking mid-run ends after the current pass. Persisted.
    if (chkContinuous) {
        try { chkContinuous.checked = localStorage.getItem('microtester_fr_continuous') === 'true'; } catch (e) { /* ignore */ }
        chkContinuous.addEventListener('change', () => {
            try { localStorage.setItem('microtester_fr_continuous', chkContinuous.checked ? 'true' : 'false'); } catch (e) { /* ignore */ }
        });
    }

    // ETS HF toggle (Settings panel, Frequency Response section): extends
    // the Direct sweep and Sine HS ceilings to 15 MHz requested (Direct via
    // firmware phase-binned ETS, Sine HS via aliased Goertzel), and selects
    // the separate '_ets' calibration profile. Persisted like Continuous.
    // Toggling flushes the current calibration slot under its own key and
    // loads the other slot (same dance as a clock change); a mid-sweep
    // toggle only takes effect from the next sweep/profile load. Turning
    // ETS on does NOT recalibrate by itself: the loopback calibration must
    // be re-run with ETS on so the reference covers the ETS range.
    if (chkEts) {
        try { chkEts.checked = localStorage.getItem('microtester_fr_ets') === 'true'; } catch (e) { /* ignore */ }
        calProfile = frCalProfile(); // slot now matches the restored ETS state
        if (chkEts.checked) {
            if (frKnobFmin) frKnobFmin.sync();
            if (frKnobFmax) frKnobFmax.sync();
        }
        chkEts.addEventListener('change', () => {
            try { localStorage.setItem('microtester_fr_ets', chkEts.checked ? 'true' : 'false'); } catch (e) { /* ignore */ }
            const newProfile = frCalProfile();
            if (newProfile !== calProfile && !state.busy && !state.sweeping) {
                saveCal(); // flush the profile the visible state belongs to
                saveVnaCal();
                calProfile = newProfile;
                state.zero = { diode: 0, direct: 0 };
                state.ref = [];
                state.dut = [];
                state.calFmin = 0; state.calFmax = 0; state.calN = 0; state.calMode = '';
                loadCal();
                loadVnaCal();
            }
            parseConfig();
            if (frKnobFmin) frKnobFmin.sync();
            if (frKnobFmax) frKnobFmax.sync();
            updateFrBadge();
            updateVnaUi();
            if (chkEts.checked) {
                setStatus(`ETS HF on (Direct & Sine HS ≤15 MHz, cal: ${frCalClockLabel()}) — recalibrate loopback with ETS on`, 'active');
            } else {
                setStatus('ETS HF off', '');
            }
            render();
        });
    }

    // VNA toggle (FR <-> VNA) and VNA config persistence. Restored before the
    // initial parseConfig/render at the bottom so the panel opens in the last
    // used mode.
    if (chkVna) {
        try { chkVna.checked = localStorage.getItem('microtester_fr_vna') === 'true'; } catch (e) { /* ignore */ }
        state.vna = !!chkVna.checked;
        chkVna.addEventListener('change', () => {
            if (state.busy) { chkVna.checked = state.vna; return; }
            state.vna = !!chkVna.checked;
            try { localStorage.setItem('microtester_fr_vna', state.vna ? 'true' : 'false'); } catch (e) { /* ignore */ }
            state.dut = [];
            resetGraphView();
            parseConfig();
            if (state.vna) loadVnaCal();
            if (frKnobFmin) frKnobFmin.sync();
            if (frKnobFmax) frKnobFmax.sync();
            updateVnaUi();
            setButtons();
            updateFrBadge();
            render();
            if (state.vna) {
                const isS11 = (state.vnaType === 's11');
                setStatus(`VNA ${isS11 ? 'S11' : 'S21'} mode - ${vnaCalStatusText()}`, '');
            } else {
                setStatus('Frequency Response mode', '');
            }
        });
    }
    if (selVnaType) {
        try {
            const t = localStorage.getItem('microtester_vna_type');
            if (t === 's11' || t === 's21') selVnaType.value = t;
        } catch (e) { /* ignore */ }
        state.vnaType = (selVnaType.value === 's11') ? 's11' : 's21';
        selVnaType.addEventListener('change', () => {
            state.vnaType = (selVnaType.value === 's11') ? 's11' : 's21';
            if (state.vna && vnaGenMode() === FR_MODE_DIODE) {
                state.vnaType = 's21';
                selVnaType.value = 's21';
            }
            try { localStorage.setItem('microtester_vna_type', state.vnaType); } catch (e) { /* ignore */ }
            parseConfig();
            updateVnaUi();
            render();
        });
    }
    if (inpVnaRs) {
        try {
            const rs = parseFloat(localStorage.getItem('microtester_vna_rs'));
            if (isFinite(rs) && rs > 0) inpVnaRs.value = String(rs);
        } catch (e) { /* ignore */ }
    }
    if (inpVnaZ0) {
        try {
            const z0 = parseFloat(localStorage.getItem('microtester_vna_z0'));
            if (isFinite(z0) && z0 > 0) inpVnaZ0.value = String(z0);
        } catch (e) { /* ignore */ }
    }
    const onVnaParamInput = () => {
        parseConfig();
        try {
            localStorage.setItem('microtester_vna_rs', String(state.vnaRs));
            localStorage.setItem('microtester_vna_z0', String(state.vnaZ0));
        } catch (e) { /* ignore */ }
        render();
    };
    if (inpVnaRs) {
        inpVnaRs.addEventListener('input', onVnaParamInput);
        inpVnaRs.addEventListener('change', onVnaParamInput);
    }
    if (inpVnaZ0) {
        inpVnaZ0.addEventListener('input', onVnaParamInput);
        inpVnaZ0.addEventListener('change', onVnaParamInput);
    }
    if (btnVnaCalThru) btnVnaCalThru.addEventListener('click', () => runVnaCalibration('thru'));
    if (btnVnaCalOpen) btnVnaCalOpen.addEventListener('click', () => runVnaCalibration('open'));
    if (btnVnaCalShort) btnVnaCalShort.addEventListener('click', () => runVnaCalibration('short'));
    if (btnVnaCalLoad) btnVnaCalLoad.addEventListener('click', () => runVnaCalibration('load'));
    if (btnVnaCalClear) {
        btnVnaCalClear.addEventListener('click', () => {
            if (state.busy) return;
            vnaCal = { thru: [], open: [], short: [], load: [] };
            saveVnaCal();
            updateVnaUi();
            render();
            setStatus(`VNA calibration cleared (${frCalClockLabel()})`, '');
        });
    }

    // Quick presets wiring
    document.querySelectorAll('.fr-preset-btn').forEach((b) => {
        b.addEventListener('click', () => {
            if (b.dataset.mode && selMode && !state.vna) {
                selMode.value = b.dataset.mode;
            }
            if (b.dataset.fmin && inpFmin) {
                inpFmin.value = b.dataset.fmin;
            }
            if (b.dataset.fmax && inpFmax) {
                const presetMode = state.vna ? 'vna' : (b.dataset.mode || (selMode ? selMode.value : 'direct'));
                inpFmax.value = (b.dataset.fmax === 'max') ? String(frCeilingHzForMode(presetMode)) : b.dataset.fmax;
            }
            parseConfig();
            if (frKnobFmin) frKnobFmin.sync();
            if (frKnobFmax) frKnobFmax.sync();
            resetGraphView();
            render();
        });
    });

    function updateFrBadge() {
        if (frCalibZeroVal) {
            frCalibZeroVal.innerText = (state.zero.diode > 0) ? state.zero.diode : '0';
        }
        if (frCalibRefVal) {
            const cntGain = { [FR_MODE_DIRECT]: 0, [FR_MODE_DIRECT470]: 0, [FR_MODE_DIRECT8]: 0, [FR_MODE_DIODE]: 0, [FR_MODE_SINE]: 0, [FR_MODE_SINE_HS]: 0 };
            const cntPhase = { [FR_MODE_DIRECT]: 0, [FR_MODE_DIRECT470]: 0, [FR_MODE_DIRECT8]: 0, [FR_MODE_DIODE]: 0, [FR_MODE_SINE]: 0, [FR_MODE_SINE_HS]: 0 };
            const isDef = { [FR_MODE_DIRECT]: true, [FR_MODE_DIRECT470]: true, [FR_MODE_DIRECT8]: true, [FR_MODE_DIODE]: true, [FR_MODE_SINE]: true, [FR_MODE_SINE_HS]: true };
            for (const p of state.ref) {
                const m = normalizeMode(p.mode);
                if (p.value !== undefined) cntGain[m] = (cntGain[m] || 0) + 1;
                if (p.phase !== undefined && isFinite(p.phase)) cntPhase[m] = (cntPhase[m] || 0) + 1;
                if (!p.isDefault) isDef[m] = false;
            }
            frCalibRefVal.innerText = `Sine: Gain ${cntGain[FR_MODE_SINE]} / Phase ${cntPhase[FR_MODE_SINE]} pts (${isDef[FR_MODE_SINE] ? 'Def' : 'Cal'})`
                + ` | Sine HS: Gain ${cntGain[FR_MODE_SINE_HS]} / Phase ${cntPhase[FR_MODE_SINE_HS]} pts (${isDef[FR_MODE_SINE_HS] ? 'Def' : 'Cal'})`
                + ` | Direct: Gain ${cntGain[FR_MODE_DIRECT]} / Phase ${cntPhase[FR_MODE_DIRECT]} pts (${isDef[FR_MODE_DIRECT] ? 'Def' : 'Cal'})`
                + ` | Direct470: Gain ${cntGain[FR_MODE_DIRECT470]} / Phase ${cntPhase[FR_MODE_DIRECT470]} pts (${isDef[FR_MODE_DIRECT470] ? 'Def' : 'Cal'})`
                + ` | Direct8: Gain ${cntGain[FR_MODE_DIRECT8]} / Phase ${cntPhase[FR_MODE_DIRECT8]} pts (${isDef[FR_MODE_DIRECT8] ? 'Def' : 'Cal'})`
                + ` | Diode: Gain ${cntGain[FR_MODE_DIODE]} pts (${isDef[FR_MODE_DIODE] ? 'Def' : 'Cal'})`;
        }
        if (frCalibStatus) {
            const curM = chooseMode(state.fmin);
            const ready = refReadyFor(curM);
            const curIsDef = state.ref.filter(p => normalizeMode(p.mode) === curM).every(p => p.isDefault);
            frCalibStatus.title = (ready ? (curIsDef ? 'Universal default reference active' : 'Universal calibration stored') : 'FR calibration not done')
                + ' · cal profile: ' + frCalClockLabel();
            frCalibStatus.style.background = ready ? (curIsDef ? 'rgba(56, 189, 248, 0.15)' : 'rgba(34, 197, 94, 0.12)') : 'rgba(239, 68, 68, 0.15)';
            frCalibStatus.style.border = ready ? (curIsDef ? '1px solid rgba(56, 189, 248, 0.3)' : '1px solid rgba(34, 197, 94, 0.4)') : '1px solid rgba(239, 68, 68, 0.3)';
        }
        if (frCalibEtsBadge) {
            const ets = frEtsEnabled();
            frCalibEtsBadge.innerText = ets ? 'ETS ON' : 'ETS OFF';
            frCalibEtsBadge.style.background = ets ? 'rgba(34, 197, 94, 0.15)' : 'rgba(245, 158, 11, 0.15)';
            frCalibEtsBadge.style.color = ets ? '#4ade80' : '#fbbf24';
            frCalibEtsBadge.style.border = ets ? '1px solid rgba(34, 197, 94, 0.4)' : '1px solid rgba(245, 158, 11, 0.35)';
            frCalibEtsBadge.title = ets
                ? `ETS HF ON — Direct / Sine HS calibrate up to ${fmtHz(FR_ETS_MAX_HZ)}`
                : `ETS HF OFF — realtime ceiling ${fmtHz(frMaxFreqHz())}`;
        }
        if (modalFr && modalFr.classList.contains('active') && frCalMenuPane && frCalMenuPane.style.display !== 'none') {
            refreshFrCalMenu();
        }
    }

    function refReadyFor(mode) {
        ensureRefIndex();
        const m = normalizeMode(mode);
        const list = refIndex && refIndex[m];
        return !!(list && list.length >= 2);
    }

    function frCalSelectedModeKey() {
        const el = document.querySelector('#frCalModeGrid input[name="frCalMode"]:checked');
        return (el && FR_CAL_MODE_META[el.value]) ? el.value : 'direct';
    }
    function frCalSelectedTarget() {
        const el = document.querySelector('input[name="frCalTarget"]:checked');
        return el ? el.value : 'both';
    }
    function frCalibPointsFor() {
        const n = selFrCalPoints ? parseInt(selFrCalPoints.value, 10) : 0;
        return (n && n >= 4) ? n : 0;
    }
    const FR_CAL_OPTS_KEY = 'microtester_fr_cal_opts';
    function saveFrCalMenuPrefs() {
        try {
            localStorage.setItem(FR_CAL_OPTS_KEY, JSON.stringify({
                mode: frCalSelectedModeKey(),
                target: frCalSelectedTarget(),
                points: selFrCalPoints ? selFrCalPoints.value : '1024',
                oversample: selFrCalOversample ? selFrCalOversample.value : '16'
            }));
        } catch (e) { /* ignore */ }
    }
    function restoreFrCalMenuPrefs() {
        let opts = null;
        try { opts = JSON.parse(localStorage.getItem(FR_CAL_OPTS_KEY) || 'null'); } catch (e) { /* ignore */ }
        if (!opts || typeof opts !== 'object') return;
        if (opts.mode && FR_CAL_MODE_META[opts.mode]) {
            const r = document.querySelector(`#frCalModeGrid input[name="frCalMode"][value="${opts.mode}"]`);
            if (r) r.checked = true;
        }
        if (opts.target === 'both' || opts.target === 'gain' || opts.target === 'phase') {
            const r = document.querySelector(`input[name="frCalTarget"][value="${opts.target}"]`);
            if (r) r.checked = true;
        }
        if (selFrCalPoints && opts.points && selFrCalPoints.querySelector(`option[value="${opts.points}"]`)) {
            selFrCalPoints.value = String(opts.points);
        }
        if (selFrCalOversample && opts.oversample && selFrCalOversample.querySelector(`option[value="${opts.oversample}"]`)) {
            selFrCalOversample.value = String(opts.oversample);
        }
    }
    function refreshFrCalMenu() {
        if (!frCalMenuPane) return;
        const ets = frEtsEnabled();
        if (chkFrCalEts && chkFrCalEts.checked !== ets) chkFrCalEts.checked = ets;
        if (frCalEtsBar) frCalEtsBar.classList.toggle('off', !ets);
        if (frCalEtsState) {
            frCalEtsState.innerText = ets ? 'ON' : 'OFF';
            frCalEtsState.style.color = ets ? '#4ade80' : '#fbbf24';
        }
        if (frCalProfileText) frCalProfileText.innerText = frCalProfile();
        const realCeil = frMaxFreqHz();
        if (frCalRangeText) {
            frCalRangeText.innerText = ets
                ? `ETS active: Direct / Sine HS up to ${fmtHz(FR_ETS_MAX_HZ)} · realtime ceiling ${fmtHz(realCeil)}`
                : `ETS off: realtime ceiling ${fmtHz(realCeil)} · turn ETS on to extend Direct / Sine HS to ${fmtHz(FR_ETS_MAX_HZ)}`;
        }
        document.querySelectorAll('#frCalModeGrid input[name="frCalMode"]').forEach((inp) => {
            const key = inp.value;
            const meta = FR_CAL_MODE_META[key];
            if (!meta) return;
            const card = inp.closest('.fr-cal-card');
            if (card) card.classList.toggle('selected', inp.checked);
            const rangeEl = document.querySelector(`[data-cal-range="${key}"]`);
            if (rangeEl) {
                const ceil = frCeilingHzForMode(meta.mode);
                let label = `${fmtHz(10)} – ${fmtHz(ceil)}`;
                if (meta.etsExtends && ets && ceil > realCeil) label += ' · ETS';
                rangeEl.innerText = label;
            }
        });
        const key = frCalSelectedModeKey();
        const meta = FR_CAL_MODE_META[key];
        const m = meta.mode;
        const isDiode = (m === FR_MODE_DIODE);
        if (isDiode) {
            // Diode detector calibration is magnitude-only (zero + reference).
            const gain = document.querySelector('input[name="frCalTarget"][value="gain"]');
            if (gain) gain.checked = true;
        }
        document.querySelectorAll('input[name="frCalTarget"]').forEach((r) => {
            r.disabled = isDiode && r.value !== 'gain';
            const pill = r.closest('.fr-cal-pill');
            if (pill) pill.classList.toggle('selected', r.checked);
        });
        if (frCalMenuHint) {
            let html = meta.hint;
            if (meta.etsExtends) {
                html += ets
                    ? `<br><span style="color:#4ade80;">ETS is ON — sweep covers up to ${fmtHz(FR_ETS_MAX_HZ)} in the separate "${frCalProfile()}" profile.</span>`
                    : `<br><span style="color:#fbbf24;">ETS is OFF — sweep stops at the realtime ceiling ${fmtHz(realCeil)}. Turn ETS on to calibrate up to ${fmtHz(FR_ETS_MAX_HZ)}.</span>`;
            } else if (ets) {
                html += '<br><span style="color:#94a3b8;">ETS does not extend this mode\'s range.</span>';
            }
            frCalMenuHint.innerHTML = html;
        }
        if (frCalAccuracyHint) {
            const pts = frCalibPointsFor() || 1024;
            const ov = selFrCalOversample ? parseInt(selFrCalOversample.value, 10) : 16;
            const ovTxt = (ov > 0) ? `${ov}× oversampling` : 'no oversampling (1×)';
            const ceil = frCeilingHzForMode(m);
            const slow = (m === FR_MODE_SINE || m === FR_MODE_SINE_HS) ? ' Sine is the slowest mode; 128–512 pts is often enough for a quick check.' : '';
            frCalAccuracyHint.innerText = `${pts} points · ${ovTxt} · ${fmtHz(10)} – ${fmtHz(ceil)}. More points = denser reference curve but longer calibration.${slow}`;
        }
    }
    function openFrCalMenu() {
        if (!modalFr) return;
        if (state.busy || state.sweeping) {
            setStatus('Stop the current sweep before calibrating', 'active');
            return;
        }
        restoreFrCalMenuPrefs();
        if (frCalMenuPane) frCalMenuPane.style.display = '';
        if (frCalProgressPane) frCalProgressPane.style.display = 'none';
        const modalTitle = document.getElementById('frModalTitle');
        if (modalTitle) modalTitle.innerText = 'Frequency Response Calibration';
        const closeMenu = () => modalFr.classList.remove('active');
        if (btnFrModalCancel) btnFrModalCancel.onclick = closeMenu;
        if (btnFrModalClose) btnFrModalClose.onclick = closeMenu;
        if (btnFrModalNext) {
            btnFrModalNext.style.display = 'inline-block';
            btnFrModalNext.innerText = 'Start calibration ▶';
            btnFrModalNext.disabled = false;
            btnFrModalNext.onclick = () => {
                saveFrCalMenuPrefs();
                const key = frCalSelectedModeKey();
                const mode = FR_CAL_MODE_META[key] ? FR_CAL_MODE_META[key].mode : FR_MODE_DIRECT;
                runAutoCalibration(key);
            };
        }
        refreshFrCalMenu();
        modalFr.classList.add('active');
    }

    async function runAutoCalibration(forceMode, pointsOverride) {
        if (typeof microTester === 'undefined' || !microTester.device) {
            const connectOk = await (microTester ? microTester.connect() : false);
            if (!connectOk || !microTester.device) {
                alert('Please connect the MicroTester USB device first via "Connect USB" at the top right.');
                return;
            }
        }
        if (state.busy) return;

        state.busy = true;
        setButtons();

        if (forceMode && selMode && selMode.value !== forceMode) {
            selMode.value = forceMode;
            selMode.dispatchEvent(new Event('change'));
        }
        parseConfig();
        const calModeNum = normalizeMode(forceMode || chooseMode(state.fmin));
        state.calFmin = 10;
        state.calFmax = frCeilingHzForMode(calModeNum);
        const customPoints = (pointsOverride && pointsOverride >= 4) ? pointsOverride : frCalibPointsFor(calModeNum);
        state.calN = (customPoints > 0) ? customPoints : (((calModeNum === FR_MODE_SINE || calModeNum === FR_MODE_SINE_HS)) ? 1024 : ((calModeNum === FR_MODE_DIODE) ? 53 : 40));
        state.calMode = (calModeNum === FR_MODE_SINE) ? 'sine' : ((calModeNum === FR_MODE_SINE_HS) ? 'sinehs' : ((calModeNum === FR_MODE_DIRECT8) ? 'direct8' : ((calModeNum === FR_MODE_DIRECT470) ? 'direct470' : ((calModeNum === FR_MODE_DIRECT) ? 'direct' : 'diode'))));

        const modal = document.getElementById('modalFrCalib');
        const modalTitle = document.getElementById('frModalTitle');
        const stepDesc = document.getElementById('frModalStepDesc');
        const progContainer = document.getElementById('frModalProgressContainer');
        const statusText = document.getElementById('frModalStatusText');
        const progressBar = document.getElementById('frModalProgressBar');
        const resultsEl = document.getElementById('frModalResults');
        const btnNext = document.getElementById('btnFrModalNext');
        const btnCancel = document.getElementById('btnFrModalCancel');
        const btnClose = document.getElementById('btnFrModalClose');

        if (!modal) {
            state.busy = false;
            setButtons();
            return;
        }

        const isDiode = (calModeNum === FR_MODE_DIODE);
        let currentStep = isDiode ? 1 : 2; // For Sine and Direct: jump straight to reference sweep step
        const pointLLs = buildUniversalCalPoints(calModeNum, customPoints);
        const calRangeLL = `${fmtHz(pointLLs[0])} – ${fmtHz(pointLLs[pointLLs.length - 1])}`;

        if (modalTitle) {
            const extra = ` (${pointLLs.length} pts · ${calRangeLL})`;
            modalTitle.innerText = `FR Calibration — ${modeName(calModeNum)}${extra}`;
        }

        const getStepDesc = (step) => {
            if (calModeNum === FR_MODE_SINE) {
                return `Connect <strong>DAC OUT (PB5) directly to PB0 (ADC input)</strong> with a jumper wire.<br><strong style="color:#f59e0b;">Do NOT connect the DUT yet</strong> (leave open to GND).<br><span style="color:#94a3b8; font-size:12px;">Universal reference calibration (${pointLLs.length} points · ${calRangeLL}) will be measured using the Sigma-Delta DAC (PB5) and Goertzel detector (PB0). Zero offset is not required.</span>`;
            } else if (calModeNum === FR_MODE_SINE_HS) {
                return `Connect <strong>DAC OUT (PB5) directly to PB0 (ADC input)</strong> with a jumper wire.<br><strong style="color:#f59e0b;">Do NOT connect the DUT yet</strong> (leave open to GND).<br><span style="color:#94a3b8; font-size:12px;">Universal Sine HS reference calibration (${pointLLs.length} points · ${calRangeLL}) will be measured using the Sigma-Delta DAC (PB5) and Goertzel detector (PB0)${frEtsEnabled() ? '; ETS is ON, so points above the realtime ceiling use the aliased path up to 15 MHz.' : '; ETS is OFF, so the range stays at the realtime ceiling (enable ETS in Settings and recalibrate for up to 15 MHz).'} Zero offset is not required.</span>`;
            } else if (calModeNum === FR_MODE_DIRECT8) {
                return `Connect <strong>PA8 (Square Wave Meander Out) directly to PB0 (ADC input)</strong> with a jumper wire (bypass DUT to GND side).<br><span style="color:#94a3b8; font-size:12px;">Universal reference calibration (${pointLLs.length} points · ${calRangeLL}) will be measured using PA8 meander generator and PB0 Goertzel detector.</span>`;
            } else if (calModeNum === FR_MODE_DIRECT || calModeNum === FR_MODE_DIRECT470) {
                return `Connect <strong>TP2 (PA6 Square Wave Meander Out) directly to TP1 (PA7 ADC input)</strong> with a jumper wire (bypass DUT).<br><span style="color:#94a3b8; font-size:12px;">Universal reference calibration (${pointLLs.length} points · ${calRangeLL}) will be measured using TP2 meander generator and TP1 Goertzel detector.</span>`;
            } else {
                if (step === 1) {
                    return `Step 1 of 2: Please disconnect <strong>PA8</strong> from the diode detector probe (leave open circuit / no signal) to measure the diode detector zero DC offset.<br><span style="color:#94a3b8; font-size:12px;">This measures the zero-signal DC baseline of your detector.</span>`;
                } else {
                    return `Step 2 of 2: Connect <strong>PA8 (Square Wave Meander Out)</strong> directly to the <strong>Diode Detector input</strong> (bypass DUT), with Diode Detector output connected to <strong>PB0</strong>.<br><span style="color:#94a3b8; font-size:12px;">Universal reference calibration (${pointLLs.length} points · ${calRangeLL}) will be measured.</span>`;
                }
            }
        };

        const resetModalState = () => {
            currentStep = isDiode ? 1 : 2;
            if (frCalMenuPane) frCalMenuPane.style.display = 'none';
            if (frCalProgressPane) frCalProgressPane.style.display = '';
            if (stepDesc) {
                stepDesc.style.display = 'block';
                stepDesc.innerHTML = getStepDesc(currentStep);
            }
            if (progContainer) progContainer.style.display = 'none';
            if (resultsEl) resultsEl.style.display = 'none';
            if (btnNext) {
                btnNext.style.display = 'inline-block';
                btnNext.innerText = 'Continue ▶';
                btnNext.disabled = false;
            }
            if (btnCancel) btnCancel.disabled = false;
            if (btnClose) btnClose.disabled = false;
            if (progressBar) progressBar.style.width = '0%';
        };

        const closeModalWizard = () => {
            modal.classList.remove('active');
            state.busy = false;
            setButtons();
            if (statusEl) {
                statusEl.innerText = 'IDLE';
                statusEl.className = 'status-badge stopped';
            }
            updateFrBadge();
        };

        resetModalState();
        modal.classList.add('active');

        const handleCancel = () => {
            stopSweep();
            closeModalWizard();
        };

        if (btnCancel) btnCancel.onclick = handleCancel;
        if (btnClose) btnClose.onclick = handleCancel;

        if (btnNext) {
            btnNext.onclick = async () => {
                if (currentStep === 1) {
                    // Only Diode mode enters Step 1 (Zero measurement)
                    btnNext.disabled = true;
                    if (btnCancel) btnCancel.disabled = true;
                    if (progContainer) progContainer.style.display = 'block';
                    if (statusText) statusText.innerText = '1/2: Measuring Diode Zero Baseline (open-circuit)...';
                    if (progressBar) progressBar.style.width = '20%';

                    try {
                        await sendFrStart();
                        const zeroResp = await requestPoint(0, FR_MODE_DIODE, 4000);
                        state.zero.diode = zeroResp ? (zeroResp.value >>> 0) : 0;
                        state.zero.direct = 0;
                        if (window.MTLogger) window.MTLogger.log('fr:calib', 'zero OK', { zero: state.zero.diode });
                        updateFrBadge();
                        saveCal();

                        currentStep = 2;
                        if (progContainer) progContainer.style.display = 'none';
                        if (stepDesc) {
                            stepDesc.innerHTML = getStepDesc(2);
                        }
                        btnNext.disabled = false;
                        if (btnCancel) btnCancel.disabled = false;
                    } catch (e) {
                        alert('Zero calibration failed: ' + (e && e.message ? e.message : e));
                        closeModalWizard();
                    }
                } else if (currentStep === 2) {
                    // Reference Sweep for Sine, Direct, or Diode
                    btnNext.disabled = true;
                    if (btnCancel) btnCancel.disabled = true;
                    const selCalOver = selFrCalOversample || document.getElementById('frCalibOversample');
                    if (selCalOver) {
                        const ov = parseInt(selCalOver.value, 10);
                        state.oversample = isNaN(ov) ? 16 : Math.max(0, ov);
                        if (selOversample) selOversample.value = String(state.oversample);
                    }
                    if (progContainer) progContainer.style.display = 'block';

                    try {
                        await sendFrStart();
                        const fresh = [];
                        const total = pointLLs.length;

                        for (let i = 0; i < total; i++) {
                            if (!state.busy) break;
                            const f = pointLLs[i];
                            const pct = Math.round(((i + 1) / total) * 100);
                            const stepPrefix = isDiode ? '2/2: ' : '';
                            if (statusText) statusText.innerText = `${stepPrefix}Reference sweep ${i + 1}/${total} · ${fmtHz(f)} (${pct}%)`;
                            if (progressBar) progressBar.style.width = pct + '%';
                            setStatus(`Calibrating ${i + 1}/${total} · ${fmtHz(f)}`, 'active');

                            const resp = await requestPoint(f, calModeNum);
                            if (!resp) throw new Error('Cancelled or no response');
                            if (resp.mode === 0xFF) throw new Error('Capture failed at ' + fmtHz(f) + ' — calibration aborted, previous calibration kept');
                            fresh.push({
                                freq: resp.freq >>> 0,
                                mode: calModeNum,
                                value: resp.value >>> 0,
                                phase: (resp.phase !== undefined && isFinite(resp.phase)) ? resp.phase : 0.0,
                                isDefault: false
                            });
                        }

                        if (fresh.length < 2) throw new Error('Calibration incomplete');

                        const calTarget = frCalSelectedTarget();

                        if (calTarget === 'both') {
                            state.ref = state.ref.filter(p => normalizeMode(p.mode) !== calModeNum).concat(fresh);
                        } else {
                            const existingList = state.ref.filter(p => normalizeMode(p.mode) === calModeNum);
                            const existingMap = new Map();
                            for (const r of existingList) existingMap.set(r.freq, r);
                            const merged = [];
                            for (const p of fresh) {
                                const ex = existingMap.get(p.freq);
                                if (calTarget === 'gain') {
                                    merged.push({
                                        freq: p.freq,
                                        mode: calModeNum,
                                        value: p.value,
                                        phase: (ex && ex.phase !== undefined) ? ex.phase : p.phase,
                                        isDefault: false
                                    });
                                } else if (calTarget === 'phase') {
                                    merged.push({
                                        freq: p.freq,
                                        mode: calModeNum,
                                        value: (ex && ex.value !== undefined) ? ex.value : p.value,
                                        phase: p.phase,
                                        isDefault: false
                                    });
                                }
                            }
                            state.ref = state.ref.filter(p => normalizeMode(p.mode) !== calModeNum).concat(merged);
                        }

                        invalidateRefIndex();
                        calBorrowedFrom = '';
                        state.dut = [];
                        saveCal();
                        updateFrBadge();

                        currentStep = 3;
                        if (progContainer) progContainer.style.display = 'none';
                        if (stepDesc) stepDesc.style.display = 'none';

                        if (resultsEl) {
                            const targetLabel = (calTarget === 'gain') ? 'Gain Only' : ((calTarget === 'phase') ? 'Phase Only' : 'Gain & Phase (Both)');
                            let detailsHtml = '';
                            if (calModeNum === FR_MODE_SINE) {
                                detailsHtml = `
                                    <div style="color: #4ade80; font-weight: bold; margin-bottom: 8px;">Universal Sine FR/PR Calibration Complete!</div>
                                    <div>• Mode: <strong>Sine (10 Hz – 1.00 MHz)</strong></div>
                                    <div>• Calibrated Target: <strong>${targetLabel}</strong></div>
                                    <div>• Generator Output: <strong>PB5 (Sigma-Delta DAC)</strong></div>
                                    <div>• Input: <strong>PB0 (ADC Goertzel Lock-in)</strong></div>
                                    <div>• Reference Baselines: <strong>Gain 0.0 dB / Phase 0.0°</strong></div>
                                    <div>• Calibrated Points: <strong>Gain: ${fresh.length} pts, Phase: ${fresh.length} pts</strong></div>
                                    <div style="margin-top: 8px; color: #38bdf8; font-size: 11px;">Calibration stored. Connect your DUT between PB5 and PB0 and click "Gain Sweep", "Phase Sweep", or "Bode (Both)"!</div>
                                `;
                            } else if (calModeNum === FR_MODE_SINE_HS) {
                                detailsHtml = `
                                    <div style="color: #4ade80; font-weight: bold; margin-bottom: 8px;">Universal Sine HS FR/PR Calibration Complete!</div>
                                    <div>• Mode: <strong>Sine HS (${calRangeLL})</strong></div>
                                    <div>• Calibrated Target: <strong>${targetLabel}</strong></div>
                                    <div>• Generator Output: <strong>PB5 (Sigma-Delta DAC)</strong></div>
                                    <div>• Input: <strong>PB0 (ADC Goertzel${frEtsEnabled() ? ', aliased above realtime' : ''})</strong></div>
                                    <div>• Reference Baselines: <strong>Gain 0.0 dB / Phase 0.0°</strong></div>
                                    <div>• Calibrated Points: <strong>Gain: ${fresh.length} pts, Phase: ${fresh.length} pts</strong></div>
                                    <div>• Profile: <strong>${frCalClockLabel()}</strong></div>
                                    <div style="margin-top: 8px; color: #38bdf8; font-size: 11px;">Calibration stored. Connect your DUT between PB5 and PB0 and click "Gain Sweep", "Phase Sweep", or "Bode (Both)"!</div>
                                `;
                            } else if (calModeNum === FR_MODE_DIRECT8) {
                                detailsHtml = `
                                    <div style="color: #4ade80; font-weight: bold; margin-bottom: 8px;">Universal Direct8 FR/PR Calibration Complete!</div>
                                    <div>• Mode: <strong>Direct8 Meander PA8→PB0 (10 Hz – 1.00 MHz)</strong></div>
                                    <div>• Calibrated Target: <strong>${targetLabel}</strong></div>
                                    <div>• Generator Output: <strong>PA8 (TIM1_CH1 Meander 50%)</strong></div>
                                    <div>• Input: <strong>PB0 (ADC Goertzel)</strong></div>
                                    <div>• Reference Baselines: <strong>Gain 0.0 dB / Phase 0.0°</strong></div>
                                    <div>• Calibrated Points: <strong>Gain: ${fresh.length} pts, Phase: ${fresh.length} pts</strong></div>
                                    <div style="margin-top: 8px; color: #38bdf8; font-size: 11px;">Calibration stored. Connect your DUT between PA8 and PB0 (other end to GND) and click "Gain Sweep", "Phase Sweep", or "Bode (Both)"!</div>
                                `;
                            } else if (calModeNum === FR_MODE_DIRECT || calModeNum === FR_MODE_DIRECT470) {
                                detailsHtml = `
                                    <div style="color: #4ade80; font-weight: bold; margin-bottom: 8px;">Universal Direct FR/PR Calibration Complete!</div>
                                    <div>• Mode: <strong>${calModeNum === FR_MODE_DIRECT470 ? 'Direct470 Meander' : 'Direct Meander'} (10 Hz – 1.00 MHz)</strong></div>
                                    <div>• Calibrated Target: <strong>${targetLabel}</strong></div>
                                    <div>• Generator Output: <strong>TP2 (PA6, TIM3_CH1 Meander 50%)</strong></div>
                                    <div>• Input: <strong>TP1 (PA7 ADC Goertzel, via ${calModeNum === FR_MODE_DIRECT470 ? 'RH 470k' : '680Ω'} return)</strong></div>
                                    <div>• Reference Baselines: <strong>Gain 0.0 dB / Phase 0.0°</strong></div>
                                    <div>• Calibrated Points: <strong>Gain: ${fresh.length} pts, Phase: ${fresh.length} pts</strong></div>
                                    <div style="margin-top: 8px; color: #38bdf8; font-size: 11px;">Calibration stored. Connect your DUT between TP2 (drive) and TP1 (sense, 680Ω to GND) and click "Gain Sweep", "Phase Sweep", or "Bode (Both)"!</div>
                                `;
                            } else {
                                detailsHtml = `
                                    <div style="color: #4ade80; font-weight: bold; margin-bottom: 8px;">Universal Diode FR Calibration Complete!</div>
                                    <div>• Mode: <strong>Diode (10 Hz – 42.00 MHz)</strong></div>
                                    <div>• Generator Output: <strong>PA8 (TIM1_CH1 Meander 50%)</strong></div>
                                    <div>• Input: <strong>PB0 (ADC via Diode Detector)</strong></div>
                                    <div>• Diode Zero Baseline: <strong>${state.zero.diode} counts</strong></div>
                                    <div>• Calibrated Reference Points: <strong>${fresh.length} points</strong></div>
                                    <div style="margin-top: 8px; color: #38bdf8; font-size: 11px;">Universal calibration stored. Connect your DUT between PA8 and Diode Detector and press "Start Sweep"!</div>
                                `;
                            }
                            resultsEl.innerHTML = detailsHtml;
                            resultsEl.style.display = 'block';
                        }

                        btnNext.innerText = 'Done';
                        btnNext.disabled = false;
                        setStatus('Calibration done. Ready to sweep.', '');
                        render();
                    } catch (e) {
                        alert('Reference calibration failed: ' + (e && e.message ? e.message : e));
                        closeModalWizard();
                    }
                } else if (currentStep === 3) {
                    closeModalWizard();
                }
            };
        }
    }

    // VNA calibration sweep: measures the raw complex ratio H = Vdut/Vref
    // across the current grid for one standard (THRU for S21; OPEN/SHORT/LOAD
    // for S11 SOL) and stores it in the clock/ETS-specific VNA profile.
    async function runVnaCalibration(kind) {
        if (!state.vna) return;
        if (typeof microTester === 'undefined' || !microTester.device) {
            const connectOk = await (microTester ? microTester.connect() : false);
            if (!connectOk || !microTester.device) {
                alert('Please connect the MicroTester USB device first via "Connect USB" at the top right.');
                return;
            }
        }
        if (state.busy) return;
        const valid = ['thru', 'open', 'short', 'load'];
        if (!valid.includes(kind)) return;
        const labels = { thru: 'THRU', open: 'OPEN', short: 'SHORT', load: 'LOAD' };
        parseConfig();
        state.busy = true;
        setButtons();
        try {
            await sendFrStart();
            const points = buildPoints();
            const data = [];
            for (let i = 0; i < points.length; i++) {
                if (!state.busy) throw new Error('Cancelled');
                const f = points[i];
                setStatus(`VNA cal ${labels[kind]} ${i + 1}/${points.length} - ${fmtHz(f)}`, 'active');
                const resp = await requestPoint(f, FR_MODE_VNA);
                if (!resp) throw new Error('Cancelled or no response');
                if (resp.mode === 0xFF) throw new Error('Capture failed at ' + fmtHz(f));
                // SHORT legitimately gives Vdut ~ 0 (H ~ 0); all other
                // standards must show signal on both PA7 and PB0.
                if ((resp.value >>> 0) === 0 && kind !== 'short') {
                    throw new Error('No signal at ' + fmtHz(f) + ' - check PA7/PB0 wiring');
                }
                data.push(vnaComplexFromResponse(resp));
            }
            if (data.length < 1) throw new Error('Calibration incomplete');
            data.sort((a, b) => a.freq - b.freq);
            vnaCal[kind] = data;
            saveVnaCal();
            setStatus(`VNA ${labels[kind]} calibration done (${data.length} pts, ${frCalClockLabel()})`, '');
        } catch (e) {
            alert('VNA calibration failed: ' + (e && e.message ? e.message : e));
            setStatus('VNA calibration failed', 'stopped');
        } finally {
            state.busy = false;
            setButtons();
            updateVnaUi();
            render();
        }
    }

    async function startSweep() {
        if (typeof microTester === 'undefined' || !microTester.device) {
            if (typeof microTester !== 'undefined') {
                const ok = await microTester.connect();
                if (!ok || !microTester.device) {
                    alert('Please connect the MicroTester USB device via "Connect USB" at the top right.');
                    return;
                }
            } else {
                alert('WebUSB not available.');
                return;
            }
        }
        if (state.busy) return;
        parseConfig();
        const mode = chooseMode(state.fmin);

        state.busy = true;
        state.continuous = !!(chkContinuous && chkContinuous.checked);
        setButtons();
        resetGraphView();

        try {
            await sendFrStart();
            let pass = 0;
            do {
                pass++;
                const points = buildPoints();
                if (state.continuous) {
                    setStatus(`Continuous · pass ${pass} · ${points.length} pts · ${modeName(mode)}`, 'active');
                }
                await runSweep(points);
                if (!state.busy) break; // stopped mid-pass (Stop button / disconnect)
                if (state.continuous && state.dut.length === 0) break; // dead device: don't hammer it in a tight loop
            } while (state.busy && state.continuous && (!chkContinuous || chkContinuous.checked));
            saveCal();
            updateFrBadge();
            resetGraphView();

            if (state.continuous && !state.busy) {
                setStatus(`Continuous stopped after ${pass} pass(es)`, 'stopped');
            } else {
                const span = refSpan(mode);
                if (!span) {
                    setStatus('Sweep OK (Normalized)', '');
                } else {
                    setStatus('Sweep OK', '');
                }
            }
            render();
        } catch (e) {
            setStatus('Sweep failed: ' + (e && e.message ? e.message : e), 'stopped');
        } finally {
            state.busy = false;
            state.continuous = false;
            setButtons();
            render();
        }
    }

    function setViewMode(mode) {
        state.viewMode = mode;
        if (btnViewGain) btnViewGain.classList.toggle('active', mode === 'gain');
        if (btnViewPhase) btnViewPhase.classList.toggle('active', mode === 'phase');
        if (btnViewBoth) btnViewBoth.classList.toggle('active', mode === 'both');

        if (legendGain) legendGain.style.display = (mode === 'phase') ? 'none' : 'inline-flex';
        if (legendPhase) legendPhase.style.display = (mode === 'gain') ? 'none' : 'inline-flex';

        const vnaLabel = (state.vnaType === 's11') ? 'S11' : 'S21';
        if (legendGain) {
            legendGain.textContent = state.vna ? `${vnaLabel} (dB)` : 'Gain (dB)';
        }
        if (lblPlotTitle) {
            if (state.vna) {
                const base = 'VNA ' + vnaLabel;
                if (mode === 'gain') lblPlotTitle.innerText = base + ' (Magnitude)';
                else if (mode === 'phase') lblPlotTitle.innerText = base + ' (Phase)';
                else lblPlotTitle.innerText = base + ' (Magnitude & Phase)';
            } else if (mode === 'gain') lblPlotTitle.innerText = 'Frequency Response (Gain)';
            else if (mode === 'phase') lblPlotTitle.innerText = 'Phase Response (Phase Shift)';
            else lblPlotTitle.innerText = 'Bode Plot (Gain & Phase)';
        }

        renderCanvas();
    }

    if (btnSweep) {
        btnSweep.addEventListener('click', () => {
            setViewMode('gain');
            startSweep();
        });
    }

    if (btnSweepPhase) {
        btnSweepPhase.addEventListener('click', () => {
            parseConfig();
            if (!state.vna && state.mode === 'diode') {
                if (selMode) {
                    selMode.value = 'sine';
                    selMode.dispatchEvent(new Event('change'));
                }
            }
            setViewMode('phase');
            startSweep();
        });
    }

    if (btnSweepBode) {
        btnSweepBode.addEventListener('click', () => {
            parseConfig();
            if (!state.vna && state.mode === 'diode') {
                if (selMode) {
                    selMode.value = 'sine';
                    selMode.dispatchEvent(new Event('change'));
                }
            }
            setViewMode('both');
            startSweep();
        });
    }

    if (btnViewGain) btnViewGain.addEventListener('click', () => setViewMode('gain'));
    if (btnViewPhase) btnViewPhase.addEventListener('click', () => setViewMode('phase'));
    if (btnViewBoth) btnViewBoth.addEventListener('click', () => setViewMode('both'));

    if (btnStop) btnStop.addEventListener('click', stopSweep);
    if (btnCalibOpen) btnCalibOpen.addEventListener('click', openFrCalMenu);
    if (btnCalibOpenFr) btnCalibOpenFr.addEventListener('click', openFrCalMenu);

    // FR calibration menu controls: update selection classes, prefs and hints.
    document.querySelectorAll('input[name="frCalTarget"]').forEach((r) => {
        r.addEventListener('change', () => {
            saveFrCalMenuPrefs();
            refreshFrCalMenu();
        });
    });
    document.querySelectorAll('#frCalModeGrid input[name="frCalMode"]').forEach((r) => {
        r.addEventListener('change', () => {
            saveFrCalMenuPrefs();
            refreshFrCalMenu();
        });
    });
    if (selFrCalPoints) {
        selFrCalPoints.addEventListener('change', () => {
            saveFrCalMenuPrefs();
            refreshFrCalMenu();
        });
    }
    if (selFrCalOversample) {
        selFrCalOversample.addEventListener('change', () => {
            saveFrCalMenuPrefs();
            refreshFrCalMenu();
        });
    }
    if (chkFrCalEts) {
        chkFrCalEts.addEventListener('change', () => {
            if (chkEts) {
                if (chkEts.checked !== chkFrCalEts.checked) {
                    chkEts.checked = chkFrCalEts.checked;
                    chkEts.dispatchEvent(new Event('change'));
                }
            } else {
                try { localStorage.setItem('microtester_fr_ets', chkFrCalEts.checked ? 'true' : 'false'); } catch (e) { /* ignore */ }
            }
            refreshFrCalMenu();
        });
    }
    if (btnCalibReset) {
        btnCalibReset.addEventListener('click', () => {
            state.zero = { diode: 0, direct: 0 };
            state.ref = [];
            state.dut = [];
            ensureDefaultRefs();
            saveCal();
            updateFrBadge();
            resetGraphView();
            render();
            setStatus('FR calibration reset to factory defaults (' + frCalClockLabel() + ')', '');
        });
    }

    // USB Data listener with streaming buffer
    if (typeof microTester !== 'undefined') {
        try {
            microTester.addDataListener((data) => {
                if (!data || data.length === 0) return;

                const newBuf = new Uint8Array(frPacketBuffer.length + data.length);
                newBuf.set(frPacketBuffer);
                newBuf.set(data, frPacketBuffer.length);
                frPacketBuffer = newBuf;

                while (frPacketBuffer.length >= 16) {
                    const pktType = frPacketBuffer[0];
                    const payloadLen = frPacketBuffer[1];
                    const payloadLenHi = frPacketBuffer[2];

                    if (pktType === PKT_FR_DATA && (payloadLen === 13 || payloadLen === 15) && payloadLenHi === 0) {
                        const pktTotalLen = payloadLen + 3;
                        if (frPacketBuffer.length < pktTotalLen) break;

                        const freq = (frPacketBuffer[3] | (frPacketBuffer[4] << 8) | (frPacketBuffer[5] << 16) | (frPacketBuffer[6] << 24)) >>> 0;
                        const mode = frPacketBuffer[7];
                        const value = (frPacketBuffer[8] | (frPacketBuffer[9] << 8) | (frPacketBuffer[10] << 16) | (frPacketBuffer[11] << 24)) >>> 0;
                        const n = (frPacketBuffer[12] | (frPacketBuffer[13] << 8)) >>> 0;
                        const rate = (frPacketBuffer[14] | (frPacketBuffer[15] << 8)) >>> 0;

                        let phase = 0.0;
                        if (payloadLen >= 15) {
                            let rawPhase = (frPacketBuffer[16] | (frPacketBuffer[17] << 8));
                            // Sign extend 16-bit to signed integer
                            rawPhase = (rawPhase << 16) >> 16;
                            phase = rawPhase / 100.0; // convert centi-degrees to degrees
                        }

                        frPacketBuffer = frPacketBuffer.slice(pktTotalLen);

                        if (!pendingResolve) continue;
                        if (pendingFreq !== null && pendingFreq !== freq) continue;

                        if (pendingTimer) clearTimeout(pendingTimer);
                        const resolve = pendingResolve;
                        pendingResolve = null;
                        pendingFreq = null;
                        const resp = { freq, mode, value, phase, n, rate };
                        if (window.MTLogger) window.MTLogger.log('fr:point', 'FR data', resp);
                        resolve(resp);
                    } else {
                        frPacketBuffer = frPacketBuffer.slice(1);
                    }
                }
            });
        } catch (e) { /* ignore */ }
    }

    window.addEventListener('resize', render);

    const frPanel = document.getElementById('panel-freqresp');
    if (frPanel && window.MutationObserver) {
        new MutationObserver(() => {
            setTimeout(render, 10);
        }).observe(frPanel, { attributes: true, attributeFilter: ['class'] });
    }

    // Global exports
    window.renderFrCanvas = render;
    window.stopFr = stopSweep;

    // USB unplug: abort the sweep state so the panel doesn't hang waiting
    if (typeof microTester !== 'undefined' && microTester.addDisconnectListener) {
        microTester.addDisconnectListener(() => { if (state.busy) stopSweep(); });
    }

    // Debug log panel
    const logView = document.getElementById('frLogView');
    const btnLogDownload = document.getElementById('btnFrLogDownload');
    const btnLogClear = document.getElementById('btnFrLogClear');
    if (logView && window.MTLogger && typeof window.MTLogger.get === 'function') {
        setInterval(() => {
            const entries = window.MTLogger.get();
            const tail = entries.slice(-60).map(e =>
                new Date(e.t).toISOString().substr(11, 8) + ' [' + e.cat + '] ' + e.msg +
                (e.data !== undefined ? ' ' + JSON.stringify(e.data) : '')
            ).join('\n');
            logView.textContent = tail || '(log empty)';
        }, 1000);
    } else if (logView) {
        logView.textContent = '(logger not loaded)';
    }
    if (btnLogDownload) {
        btnLogDownload.addEventListener('click', () => {
            if (window.MTLogger) {
                if (window.MTLogger.copy()) {
                    btnLogDownload.textContent = '✓ Copied';
                    setTimeout(() => { btnLogDownload.textContent = '📋 Copy log'; }, 1500);
                }
            }
        });
    }
    if (btnLogClear) {
        btnLogClear.addEventListener('click', () => {
            if (window.MTLogger) {
                window.MTLogger.clear();
                if (logView) logView.textContent = '(log cleared)';
            }
        });
    }

    // Debug Log visibility toggle (Settings panel)
    const frDebugLogCard = document.getElementById('frDebugLogCard');
    const cfgShowDebugLog = document.getElementById('cfgShowDebugLog');
    if (frDebugLogCard && cfgShowDebugLog) {
        const syncDebugLogCard = () => {
            const enabled = cfgShowDebugLog.checked;
            localStorage.setItem('microtester_show_debug_log', enabled ? 'true' : 'false');
            frDebugLogCard.style.display = enabled ? '' : 'none';
            const compDebugLogCard = document.getElementById('compDebugLogCard');
            if (compDebugLogCard) {
                compDebugLogCard.style.display = enabled ? 'block' : 'none';
            }
        };
        cfgShowDebugLog.checked = localStorage.getItem('microtester_show_debug_log') === 'true';
        syncDebugLogCard();
        cfgShowDebugLog.addEventListener('change', syncDebugLogCard);
    }

    // Board clock updates after OC state arrives (1.4 MHz stock / 1.6 MHz @96 / 2.0 MHz @120):
    // refresh the Sweep Stop ceiling and knob scale without reloading.
    let lastFrCeilingHz = null;
    window.addEventListener('mt-clock-changed', () => {
        const newProfile = frCalProfile();
        if (newProfile !== calProfile && !state.busy && !state.sweeping) {
            // Clock actually changed (stock <-> OC): flush the current
            // profile's calibration under its own key, then load the other
            // clock's slot (its real calibration, or fresh defaults).
            // shortcut: a clock switch mid-sweep is ignored here; OC toggle
            // resets the board, so this cannot be hit in practice.
            saveCal();
            saveVnaCal();
            calProfile = newProfile;
            state.zero = { diode: 0, direct: 0 };
            state.ref = [];
            state.dut = [];
            state.calFmin = 0; state.calFmax = 0; state.calN = 0; state.calMode = '';
            loadCal();
            loadVnaCal();
        } else if (newProfile === calProfile) {
            // Same clock (e.g. reconnect): upgrade synthetic default curves
            // to the current grid ceiling. Real calibrated curves are kept.
            const modes = [FR_MODE_SINE, FR_MODE_SINE_HS, FR_MODE_DIRECT, FR_MODE_DIRECT470, FR_MODE_DIRECT8, FR_MODE_DIODE];
            for (const m of modes) {
                const pts = state.ref.filter(p => normalizeMode(p.mode) === m);
                if (pts.length > 0 && pts.every(p => p.isDefault)) {
                    state.ref = state.ref.filter(p => normalizeMode(p.mode) !== m);
                    state.ref.push(...getDefaultRef(m));
                }
            }
            invalidateRefIndex();
        }
        if (inpFmax) {
            const cap = frCeilingHzForMode(state.mode);
            const cur = parseFreqString(inpFmax.value, cap);
            // Follow the ceiling only while the field sits at the previous
            // default max (1.4 -> 1.6 MHz when OC connects); custom values stay.
            if (cur > cap) inpFmax.value = String(cap);
            else if (lastFrCeilingHz !== null && cur === lastFrCeilingHz && cur !== cap) inpFmax.value = String(cap);
            inpFmax.title = `Max ${(cap / 1000000).toFixed(1)} MHz (${Math.round((typeof MT_SYSCLK_HZ === 'number' ? MT_SYSCLK_HZ : 84000000) / 1000000)} MHz board)`;
        }
        lastFrCeilingHz = frCeilingHzForMode(state.mode);
        parseConfig();
        if (frKnobFmin) frKnobFmin.sync();
        if (frKnobFmax) frKnobFmax.sync();
        updateFrBadge();
        updateVnaUi();
        render();
    });

    // Initialize calibration and render
    if (!calProfile) calProfile = frCalProfile();
    loadCal();
    loadVnaCal();
    updateFrBadge();
    parseConfig();
    updateVnaUi();
    render();

    setInterval(() => {
        setButtons();
    }, 500);

    if (window.MTLogger) window.MTLogger.log('fr:init', 'FR panel ready');
});