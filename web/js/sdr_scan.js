// SDR sweep spectrum analyzer - the scan backend lives in the browser.
//
// Sweep principle: for every step the browser tunes the SDR (CMD_SDR_TUNE),
// waits a short settle time and requests one complex DDC snapshot
// (CMD_SDR_SNAP). The firmware answers with PKT_SDR_DDC: the CIC channel ring
// (1024 interleaved int8 I/Q pairs by default) captured entirely AFTER the
// tune, so each snapshot is frequency-clean. The browser applies a Hann
// window, runs the radix-2 FFT itself and paints the bins on the RF axis:
//
//   output freq g_k = (k < N/2 ? k : k - N) * fs_out / N     (fs_out = fs / R)
//   RF_k = f_step + sign * (g_k - IF0),  sign = parity ? -1 : +1
//
// (parity = meta bit0: direct vs mirrored alias fold; the channel sits at
// +IF0 = 8 kHz in both cases, so the offset math stays linear within a step.)
//
// Only bins with |g - IF0| <= fs_out/4 are used and the step advance is
// fs_out/2: the windows tile the band edge to edge, and the +-fs_out/4 limit
// keeps the CIC N=3 edge droop below ~1.3 dB. The remaining droop is
// compensated analytically per bin (|H|^2 of the CIC response, see
// cicPowerGain), so no per-step scallop comb is visible at the seams.
//
// Amplitude scale: the firmware divides the CIC gain R^3 out per chain, so a
// full-scale (127) coherent tone lands at 20*log10(127 * N / 4) ~ +90.2
// "raw" dB regardless of R; the display normalizes that to 0 dBFS.
//
// While active the module owns the SDR exclusively (CMD_SDR_STOP first):
// the radio receiver in the SDR tab stops streaming until restarted there.

(function () {
    'use strict';

    // ------------------------------------------------------------ constants
    const N = 1024;                 // complex FFT length (int8 I/Q snapshot)
    const IF0 = 8000;               // low-IF the firmware parks the channel at
    const WF_PL = 2 + 512;          // PKT_SDR_WF payload (skipped by the framer)
    const AUD_PL8 = 2 + 240, AUD_PL12 = 2 + 480;
    const SETTLE_MS = 3;            // the snap drains the ring post-tune, so this is only USB slack
    const SNAP_TIMEOUT_MS = 250;    // fail fast: a missing reply shows up immediately in the status
    const DB_FULL = 20 * Math.log10(127 * N / 4);   // full-scale coherent tone, dB

    // ------------------------------------------------------------ state
    const S = {
        running: false,             // owns the SDR hardware
        sweeping: false,            // sweep loop active
        fsKHz: 1000,                // requested ADC rate
        fsHz: 1000000,              // real ADC rate after the TIM2 rounding
        rcode: 3,                   // CIC R code: R = 32 >> rcode (3 -> R=4)
        stepFrac: 0.25,             // half-window = stepFrac*fs_out; 0.25 = +-fs/4 step fs/2
        pinIdx: 0,
        fStart: 100000,             // RF sweep limits, Hz
        fStop: 30000000,
        avgN: 1,                    // EMA factor across sweeps
        peakHold: false,
        refDb: 0,                   // top of the vertical scale (dBFS)
        rangeDb: 100,               // vertical span in dB
        markerHz: null,
        // horizontal frequency viewport (0/0 = whole sweep range S.fStart..S.fStop)
        viewLo: 0, viewHi: 0,
        // derived per start
        R: 4, fsOutHz: 250000, binHz: 244.141, stepHz: 125000,
        steps: [], trace: null, avgTrace: null, peakTrace: null,
        sweepN: 0, skipped: 0, snapRecv: 0, consecutiveTimeouts: 0,
    };

    let canvas = null, ctx = null;
    let dpr = 1, cw = 0, chh = 0, lastW = -1, lastH = -1, lastDpr = -1;
    let paintDirty = false, rafId = 0;
    const MARGIN = { l: 46, r: 10, t: 8, b: 20 };

    // ------------------------------------------------------------ utils
    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    function fmtHz(hz) {
        if (!isFinite(hz)) return '--';
        if (Math.abs(hz) >= 1e6) return (hz / 1e6).toFixed(hz >= 10e6 ? 2 : 3) + ' MHz';
        if (Math.abs(hz) >= 1e3) return (hz / 1e3).toFixed(1) + ' kHz';
        return hz.toFixed(0) + ' Hz';
    }

    /** The real ADC rate: the firmware sets ARR = floor(84 MHz / fsHz) - 1. */
    function actualFsHz(fsKHz) {
        const period = Math.max(2, Math.floor(MT_TIM2CLK_HZ / (fsKHz * 1000)));
        return MT_TIM2CLK_HZ / period;
    }

    // CIC (N=3, decimation R) power gain at channel-output frequency g:
    // H1 = sin(pi*g*R/fs) / (R*sin(pi*g/fs)), |H|^2 = H1^6.
    // g == 0 -> limit 1. Used to flatten the passband droop per bin.
    function cicPowerGain(g, fs, R) {
        g = Math.abs(g);
        if (g < 1) return 1;
        const s1 = Math.sin(Math.PI * g / fs);
        if (s1 < 1e-12) return 1;
        const h1 = Math.sin(Math.PI * g * R / fs) / (R * s1);
        const a = Math.abs(h1);
        return a * a * a * a * a * a;
    }

    // ------------------------------------------------------------ FFT
    // In-place iterative radix-2 DIT with precomputed tables.
    const fft = (() => {
        let re = null, im = null, win = null;
        const bitrev = new Uint16Array(N);
        for (let i = 1, j = 0; i < N; i++) {
            let bit = N >> 1;
            for (; j & bit; bit >>= 1) j ^= bit;
            j ^= bit;
            bitrev[i] = j;
        }
        const twC = new Float32Array(N / 2), twS = new Float32Array(N / 2);
        for (let k = 0; k < N / 2; k++) {
            twC[k] = Math.cos(2 * Math.PI * k / N);
            twS[k] = Math.sin(2 * Math.PI * k / N);
        }
        win = new Float32Array(N);
        for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));

        return {
            win,
            run(reIn, imIn) {
                re = reIn; im = imIn;
                for (let i = 1; i < N; i++) {
                    const j = bitrev[i];
                    if (i < j) {
                        let t = re[i]; re[i] = re[j]; re[j] = t;
                        t = im[i]; im[i] = im[j]; im[j] = t;
                    }
                }
                for (let len = 2; len <= N; len <<= 1) {
                    const half = len >> 1, step = N / len;
                    for (let i = 0; i < N; i += len) {
                        for (let j = 0; j < half; j++) {
                            const C = twC[j * step], Ss = twS[j * step];
                            const a = i + j, b = a + half;
                            const xr = re[b], xi = im[b];
                            const tr = xr * C + xi * Ss;
                            const ti = xi * C - xr * Ss;
                            re[b] = re[a] - tr; im[b] = im[a] - ti;
                            re[a] += tr; im[a] += ti;
                        }
                    }
                }
            },
        };
    })();

    // ------------------------------------------------------------ framer
    // Length-based framer for the SDR packet family. It tolerates merged
    // dispatches (the device's short-packet tail can arrive glued to the next
    // packet) and re-syncs by scanning when the length does not fit the type.
    class ScanFramer {
        constructor(fn) { this.fn = fn; this.buf = new Uint8Array(0); }
        push(u8) {
            if (!u8 || u8.length === 0) return;
            if (this.buf.length === 0) {
                this.buf = u8;
            } else {
                const n = new Uint8Array(this.buf.length + u8.length);
                n.set(this.buf); n.set(u8, this.buf.length);
                this.buf = n;
            }
            let pos = 0;
            for (;;) {
                const L = this.buf.length - pos;
                if (L < 3) break;
                const type = this.buf[pos];
                const plen = this.buf[pos + 1] | (this.buf[pos + 2] << 8);
                const need = 3 + plen;
                if (type === PKT_SDR_DDC) {
                    // snapshot: 2 + 1024*2 (int8 I/Q) .. 2 + 512*4 (int16 I/Q)
                    if (plen < 66 || plen > 2050 || (plen & 1) !== 0) { pos += 1; continue; }
                    if (L < need) break;
                    this.fn(type, this.buf[pos + 3], this.buf[pos + 4],
                        this.buf.slice(pos + 5, pos + need));
                    pos += need;
                } else if (type === PKT_SDR_WF && plen === WF_PL) {
                    if (L < need) break;               // radio waterfall: skip
                    pos += need;
                } else if (type === PKT_SDR_AUDIO && (plen === AUD_PL8 || plen === AUD_PL12)) {
                    if (L < need) break;
                    pos += need;
                } else {
                    pos += 1;                          // resync: drop byte
                }
            }
            this.buf = (pos > 0) ? this.buf.subarray(pos) : this.buf;
            if (this.buf.length > 65536) this.buf = new Uint8Array(0);
        }
    }

    // Pending snapshot request (one at a time, browser-paced).
    let snapResolve = null, snapTimer = 0;

    function requestSnap() {
        return new Promise((resolve) => {
            snapResolve = resolve;
            snapTimer = setTimeout(() => {
                if (snapResolve) { const r = snapResolve; snapResolve = null; r(null); }
            }, SNAP_TIMEOUT_MS);
            // Arm the resolver FIRST, then ask the device for the snapshot.
            // sendCommand() already swallows transfer errors internally.
            void microTester.sendCommand(CMD_SDR_SNAP);
        });
    }

    function onDdcPacket(seq, meta, payload) {
        S.snapRecv++;
        if (!snapResolve) return;
        clearTimeout(snapTimer);
        const r = snapResolve; snapResolve = null;
        r({ seq, meta, payload });
    }

    const framer = new ScanFramer((type, seq, meta, payload) => {
        if (type === PKT_SDR_DDC) onDdcPacket(seq, meta, payload);
    });

    // ------------------------------------------------------------ axis / traces
    function buildAxis() {
        S.R = 32 >> S.rcode;
        S.fsOutHz = S.fsHz / S.R;
        S.binHz = S.fsOutHz / N;
        S.stepHz = 2 * S.fsOutHz * S.stepFrac;          // windows tile edge to edge
        const n = Math.max(1, Math.ceil((S.fStop - S.fStart) / S.stepHz));
        S.steps = [];
        for (let k = 0; k < n; k++) {
            S.steps.push(Math.round(S.fStart + (k + 0.5) * S.stepHz));
        }
        const nBins = Math.ceil((S.fStop - S.fStart) / S.binHz) + 2;
        S.trace = new Float32Array(nBins).fill(NaN);
        S.avgTrace = new Float32Array(nBins).fill(NaN);
        S.peakTrace = new Float32Array(nBins).fill(NaN);
        S.sweepN = 0; S.skipped = 0; S.snapRecv = 0; S.consecutiveTimeouts = 0;
        S.markerHz = null;
    }

    function rfIndex(rf) {
        return Math.round((rf - S.fStart) / S.binHz);
    }

    // One snapshot -> bins on the RF axis. Returns true on success.
    function processSnap(fStep, snap) {
        const meta = snap.meta, pl = snap.payload;
        const parity = meta & 1;
        const is16 = (meta & 2) !== 0;
        const cplx = (meta & 4) !== 0;
        if (!cplx || is16) return false;        // analyzer runs 8-bit complex only

        const pairs = pl.length >> 1;
        if (pairs !== N) return false;

        const re = new Float32Array(N), im = new Float32Array(N);
        for (let k = 0; k < N; k++) {
            // int8 LE: low byte = I, high byte = Q (sign-extend each)
            let i = pl[2 * k]; if (i > 127) i -= 256;
            let q = pl[2 * k + 1]; if (q > 127) q -= 256;
            re[k] = i * fft.win[k];
            im[k] = q * fft.win[k];
        }
        fft.run(re, im);

        const sign = parity ? -1 : 1;
        const gEdge = S.fsOutHz * S.stepFrac;
        for (let k = 0; k < N; k++) {
            const g = ((k < N / 2 ? k : k - N) * S.fsOutHz) / N;
            const off = Math.abs(g - IF0);
            if (off > gEdge) continue;
            const rf = fStep + sign * (g - IF0);
            const idx = rfIndex(rf);
            if (idx < 0 || idx >= S.trace.length) continue;
            const m2 = re[k] * re[k] + im[k] * im[k];
            let db = 10 * Math.log10(m2 + 1e-12) - DB_FULL;
            // flatten the CIC passband droop at this output frequency
            // (the CIC runs at the ADC rate: its response is evaluated at
            // the pre-decimation frequency g with fs = S.fsHz)
            const cg = cicPowerGain(g, S.fsHz, S.R);
            if (cg > 1e-9) db += -10 * Math.log10(cg);
            // half a step at the very edges of the whole range stays empty
            if (rf < S.fStart || rf > S.fStop) continue;
            const cur = S.trace[idx];
            S.trace[idx] = isNaN(cur) ? db : Math.max(cur, db);
            const av = S.avgTrace[idx];
            S.avgTrace[idx] = isNaN(av) ? db : av + (db - av) / S.avgN;
            if (S.peakHold) {
                const pk = S.peakTrace[idx];
                S.peakTrace[idx] = isNaN(pk) ? db : Math.max(pk, db);
            }
        }
        return true;
    }

    // ------------------------------------------------------------ sweep engine
    let sweepRun = 0;

    function tunePayload(hz) {
        const b = new Uint8Array(6);
        const f = Math.round(hz) >>> 0;
        b[0] = f & 0xFF; b[1] = (f >> 8) & 0xFF; b[2] = (f >> 16) & 0xFF; b[3] = (f >>> 24) & 0xFF;
        b[4] = IF0 & 0xFF; b[5] = (IF0 >> 8) & 0xFF;
        return b;
    }

    function startPayload() {
        const fs = S.fsKHz;
        // mode: bit0 = complex DDC, bits1-2 = CIC R code
        return new Uint8Array([fs & 0xFF, (fs >> 8) & 0xFF, 2, S.pinIdx, 8, (S.rcode << 1) | 1]);
    }

    async function scanStart() {
        if (S.running) {
            if (!microTester.device) setStatus('nodev');
            return;
        }
        if (!microTester.device) { setStatus('nodev'); return; }
        await microTester.sendCommand(CMD_SDR_STOP);    // own the SDR exclusively
        S.fsHz = actualFsHz(S.fsKHz);
        buildAxis();
        resetGraphView();
        await microTester.sendCommand(CMD_SDR_START, startPayload());
        S.running = true;
        S.sweeping = true;
        updateUi();
        setStatus('sweeping');
        sweepLoop(++sweepRun);
    }

    async function scanStop() {
        if (!S.running) return;
        S.sweeping = false;
        sweepRun++;                                     // abort any in-flight loop
        await microTester.sendCommand(CMD_SDR_STOP);
        S.running = false;
        updateUi();
        setStatus('stopped');
    }

    async function sweepLoop(myRun) {
        let rcode = S.rcode, fsKHz = S.fsKHz, stepFrac = S.stepFrac;  // restart if changed mid-run
        while (S.running && myRun === sweepRun) {
            const t0 = performance.now();
            for (let i = 0; i < S.steps.length; i++) {
                if (!S.running || myRun !== sweepRun) return;
                if (S.rcode !== rcode || S.fsKHz !== fsKHz || S.stepFrac !== stepFrac) {
                    // R / fs / window changed mid-sweep: rebuild the geometry and
                    // restart the sweep from the new fStart with fresh traces.
                    S.fsHz = actualFsHz(S.fsKHz);
                    buildAxis();
                    setStatus('sweeping');
                    rcode = S.rcode; fsKHz = S.fsKHz; stepFrac = S.stepFrac;
                    break;
                }
                const f = S.steps[i];
                // The DC blocker (~fc 78 Hz) kills the channel when the tuned
                // RF aliases near 0 Hz (every fs multiple). Nudge such steps
                // off the grid; labels stay anchored at f, so the only effect
                // is a uniform ~2.4 kHz label shift on those steps.
                const m = f % S.fsHz;
                const fTune = (m < 2400 || m > S.fsHz - 2400) ? f + 2400 : f;
                await microTester.sendCommand(CMD_SDR_TUNE, tunePayload(fTune));
                await sleep(SETTLE_MS);
                const snap = await requestSnap();
                if (!S.running || myRun !== sweepRun) return;
                if (!snap) {
                    S.skipped++; S.consecutiveTimeouts++;
                } else {
                    S.consecutiveTimeouts = 0;
                    if (processSnap(f, snap)) {
                        schedulePaint();
                    } else {
                        S.skipped++;
                    }
                }
                if ((i & 3) === 0 || i === S.steps.length - 1) {
                    setStatus('step', { i, f, t0 });
                }
            }
            S.sweepN++;
        }
    }

    // ------------------------------------------------------------ render
    function setupCanvas() {
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width < 10) return;
        dpr = window.devicePixelRatio || 1;
        cw = Math.round(rect.width); chh = Math.round(rect.height);
        if (cw === lastW && chh === lastH && dpr === lastDpr) return;
        lastW = cw; lastH = chh; lastDpr = dpr;
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(chh * dpr);
        ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        paintDirty = true;
    }

    // Frequency-range zoom (same model as the FR plot): 0/0 = full sweep.
    function resetGraphView() { S.viewLo = 0; S.viewHi = 0; }
    function graphRange() {
        const lo = S.viewLo > 0 ? Math.max(S.fStart, S.viewLo) : S.fStart;
        const hi = S.viewHi > 0 ? Math.min(S.fStop, S.viewHi) : S.fStop;
        return [lo, Math.max(lo + 1, hi)];
    }

    function xToRf(x) {
        const px = x - MARGIN.l, w = cw - MARGIN.l - MARGIN.r;
        if (w <= 0) return S.fStart;
        const [lo, hi] = graphRange();
        return lo + (Math.max(0, Math.min(1, px / w))) * (hi - lo);
    }

    function rfToX(rf) {
        const w = cw - MARGIN.l - MARGIN.r;
        const [lo, hi] = graphRange();
        return MARGIN.l + ((rf - lo) / (hi - lo)) * w;
    }

    function dbToY(db) {
        const h = chh - MARGIN.t - MARGIN.b;
        let y = MARGIN.t + ((S.refDb - db) / S.rangeDb) * h;
        if (!isFinite(y)) y = MARGIN.t + h;
        // Never let the trace fall outside the plotting area.
        return Math.max(MARGIN.t, Math.min(MARGIN.t + h, y));
    }

    function dbAtRf(rf) {
        if (!S.avgTrace) return NaN;
        const idx = rfIndex(rf);
        if (idx < 0 || idx >= S.avgTrace.length) return NaN;
        return S.avgTrace[idx];
    }

    function niceTicks(minHz, maxHz) {
        const span = maxHz - minHz;
        const steps = [10, 50, 100, 200, 500, 1e3, 2e3, 5e3, 1e4, 2e4, 5e4, 1e5, 2e5, 5e5, 1e6, 2e6, 5e6, 1e7];
        let st = steps[steps.length - 1];
        for (const s of steps) { if (span / s <= 12) { st = s; break; } }
        const out = [];
        let f = Math.ceil(minHz / st) * st;
        for (; f <= maxHz; f += st) out.push(f);
        return out;
    }

    function drawTrace(arr, color, lineWidth) {
        if (!arr || !arr.length) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth;
        ctx.beginPath();
        let pen = false;
        const [lo, hi] = graphRange();
        const i0 = Math.max(0, Math.floor((lo - S.fStart) / S.binHz));
        const i1 = Math.min(arr.length - 1, Math.ceil((hi - S.fStart) / S.binHz));
        if (i1 < i0) return;
        const step = Math.max(1, Math.floor((i1 - i0 + 1) / (cw * 2)));
        for (let idx = i0; idx <= i1; idx += step) {
            const db = arr[idx];
            if (isNaN(db)) { pen = false; continue; }
            const x = rfToX(S.fStart + idx * S.binHz);
            const y = dbToY(db);
            if (pen) ctx.lineTo(x, y);
            else { ctx.moveTo(x, y); pen = true; }
        }
        ctx.stroke();
    }

    function paint() {
        setupCanvas();
        if (!ctx) return;
        ctx.fillStyle = '#0b1120';
        ctx.fillRect(0, 0, cw, chh);

        const plotL = MARGIN.l, plotR = cw - MARGIN.r;
        const plotT = MARGIN.t, plotB = chh - MARGIN.b;

        // grid + dB labels
        ctx.font = '10px ui-monospace, monospace';
        ctx.fillStyle = 'rgba(148,163,184,0.75)';
        ctx.strokeStyle = 'rgba(148,163,184,0.12)';
        ctx.lineWidth = 1;
        for (let db = Math.ceil((S.refDb - S.rangeDb) / 10) * 10; db <= S.refDb; db += 10) {
            const y = Math.round(dbToY(db)) + 0.5;
            if (y < plotT || y > plotB) continue;
            ctx.beginPath(); ctx.moveTo(plotL, y); ctx.lineTo(plotR, y); ctx.stroke();
            ctx.fillText(String(db), 4, y + 3);
        }
        // RF grid
        ctx.fillStyle = 'rgba(148,163,184,0.75)';
        const [rfLo, rfHi] = graphRange();
        for (const f of niceTicks(rfLo, rfHi)) {
            const x = Math.round(rfToX(f)) + 0.5;
            if (x < plotL || x > plotR) continue;
            ctx.strokeStyle = 'rgba(148,163,184,0.12)';
            ctx.beginPath(); ctx.moveTo(x, plotT); ctx.lineTo(x, plotB); ctx.stroke();
            const lbl = fmtHz(f);
            ctx.fillText(lbl, x - ctx.measureText(lbl).width / 2, chh - 6);
        }

        // traces: avg (bright), current sweep (thin), peak hold (dashed)
        // Clip to the plot rectangle so even out-of-range dB values and thick
        // stroke ends stay inside the frame.
        ctx.save();
        ctx.beginPath();
        ctx.rect(plotL, plotT, plotR - plotL, plotB - plotT);
        ctx.clip();
        if (S.trace && S.trace.length) {
            drawTrace(S.avgTrace, '#facc15', 1.4);
            drawTrace(S.trace, 'rgba(56,189,248,0.45)', 1);
            if (S.peakHold) {
                ctx.setLineDash([3, 3]);
                drawTrace(S.peakTrace, 'rgba(251,146,60,0.8)', 1);
                ctx.setLineDash([]);
            }
        }
        ctx.restore();

        // marker
        if (S.markerHz !== null) {
            const x = Math.round(rfToX(S.markerHz)) + 0.5;
            ctx.strokeStyle = 'rgba(74,222,128,0.9)';
            ctx.beginPath(); ctx.moveTo(x, plotT); ctx.lineTo(x, plotB); ctx.stroke();
            const db = dbAtRf(S.markerHz);
            const txt = fmtHz(S.markerHz) + (isNaN(db) ? '' : '  ' + db.toFixed(1) + ' dBFS');
            ctx.fillStyle = '#4ade80';
            ctx.fillText(txt, Math.min(x + 4, cw - 150), plotT + 11);
        }

        if (S.viewLo > 0 || S.viewHi > 0) {
            const zt = `Zoom: ${fmtHz(rfLo)} – ${fmtHz(rfHi)} (double-click to reset)`;
            ctx.fillStyle = '#94a3b8';
            ctx.fillText(zt, cw - MARGIN.r - ctx.measureText(zt).width - 4, plotT + 11);
        }

        // frame
        ctx.strokeStyle = 'rgba(148,163,184,0.35)';
        ctx.strokeRect(plotL + 0.5, plotT + 0.5, plotR - plotL - 1, plotB - plotT - 1);
    }

    function schedulePaint() {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = 0;
            paint();
        });
    }

    // ------------------------------------------------------------ status / UI
    function setStatus(kind, arg) {
        const el = document.getElementById('scanStatus');
        if (!el) return;
        if (kind === 'nodev') { el.textContent = 'No device connected'; return; }
        if (kind === 'stopped') { el.textContent = 'Stopped'; return; }
        if (kind === 'sweeping') {
            el.textContent = 'Sweeping 0/' + S.steps.length +
                '  ·  RBW ~' + Math.round(S.binHz * 1.5) + ' Hz  ·  step ' + (S.stepHz / 1e3) + ' kHz';
            return;
        }
        if (kind === 'step') {
            const done = ((performance.now() - arg.t0) / (arg.i + 1)) * S.steps.length;
            const stat = 'Sweeping ' + (arg.i + 1) + '/' + S.steps.length + ' · ' + fmtHz(arg.f) +
                '  ·  sweep ~' + (done / 1000).toFixed(1) + ' s' +
                '  ·  rx ' + S.snapRecv + ' / skipped ' + S.skipped +
                '  ·  sweeps ' + S.sweepN;
            el.textContent = S.consecutiveTimeouts >= 8
                ? stat + '  ·  NO SNAPSHOTS — reflash firmware!'
                : stat;
        }
    }

    function updateUi() {
        const bStart = document.getElementById('btnScanStart');
        const bStop = document.getElementById('btnScanStop');
        if (bStart) bStart.disabled = S.running;
        if (bStop) bStop.disabled = !S.running;
        if (bStop) bStop.textContent = S.sweeping ? 'Stop sweep' : 'Stop';
    }

    function persist() {
        try {
            localStorage.setItem('sdscan_fs', String(S.fsKHz));
            localStorage.setItem('sdscan_r', String(S.rcode));
            localStorage.setItem('sdscan_win', String(S.stepFrac));
            localStorage.setItem('sdscan_pin', String(S.pinIdx));
            localStorage.setItem('sdscan_from', String(S.fStart));
            localStorage.setItem('sdscan_to', String(S.fStop));
            localStorage.setItem('sdscan_avg', String(S.avgN));
            localStorage.setItem('sdscan_peak', S.peakHold ? '1' : '0');
            localStorage.setItem('sdscan_ref', String(S.refDb));
            localStorage.setItem('sdscan_rng', String(S.rangeDb));
        } catch (e) { }
    }

    // ------------------------------------------------------------ wiring
    document.addEventListener('DOMContentLoaded', () => {
        canvas = document.getElementById('scanCanvas');
        if (!canvas) return;
        if ('ResizeObserver' in window) {
            try { new ResizeObserver(() => { lastW = -1; schedulePaint(); }).observe(canvas); } catch (e) { }
        }
        window.addEventListener('resize', () => { lastW = -1; schedulePaint(); });
        microTester.addDataListener((data) => framer.push(data));
        if (microTester.addDisconnectListener) {
            microTester.addDisconnectListener(() => {
                if (S.running) {
                    S.sweeping = false; sweepRun++; S.running = false;
                    updateUi(); setStatus('stopped');
                }
            });
        }

        // restore
        try {
            const g = (k, d) => { const v = localStorage.getItem(k); return v === null ? d : v; };
            S.fsKHz = parseInt(g('sdscan_fs', '1000'), 10);
            S.rcode = Math.min(3, Math.max(0, parseInt(g('sdscan_r', '3'), 10)));
            const w = parseFloat(g('sdscan_win', '0.25'));
            S.stepFrac = [0.25, 1 / 3, 0.4].includes(w) ? w : 0.25;
            S.pinIdx = parseInt(g('sdscan_pin', '0'), 10);
            S.fStart = Math.max(0, parseFloat(g('sdscan_from', '100000')));
            S.fStop = Math.min(60000000, parseFloat(g('sdscan_to', '30000000')));
            S.avgN = parseInt(g('sdscan_avg', '1'), 10);
            S.peakHold = g('sdscan_peak', '0') === '1';
            S.refDb = parseFloat(g('sdscan_ref', '0'));
            S.rangeDb = parseFloat(g('sdscan_rng', '100'));
        } catch (e) { }

        const $ = (id) => document.getElementById(id);

        const inFrom = $('scanFrom'), inTo = $('scanTo');
        inFrom.value = (S.fStart / 1e6).toFixed(3);
        inTo.value = (S.fStop / 1e6).toFixed(3);
        const readLimits = () => {
            let a = parseFloat(inFrom.value) * 1e6, b = parseFloat(inTo.value) * 1e6;
            if (isNaN(a)) a = S.fStart;
            if (isNaN(b)) b = S.fStop;
            a = Math.max(0, Math.min(60e6, a)); b = Math.max(0, Math.min(60e6, b));
            if (b - a < 1e3) b = a + 1e3;
            S.fStart = a; S.fStop = b;
            inFrom.value = (a / 1e6).toFixed(3); inTo.value = (b / 1e6).toFixed(3);
            if (S.running) { buildAxis(); setStatus('sweeping'); }
            persist();
        };
        inFrom.addEventListener('change', readLimits);
        inTo.addEventListener('change', readLimits);

        const selFs = $('cfgScanFs');
        selFs.value = String(S.fsKHz);
        selFs.addEventListener('change', () => {
            S.fsKHz = parseInt(selFs.value, 10) || 1000;
            if (S.running) { S.fsHz = actualFsHz(S.fsKHz); buildAxis(); setStatus('sweeping'); }
            persist();
        });

        const selR = $('cfgScanR');
        selR.value = String(S.rcode);
        selR.addEventListener('change', () => {
            S.rcode = parseInt(selR.value, 10);
            if (S.running) { S.fsHz = actualFsHz(S.fsKHz); buildAxis(); setStatus('sweeping'); }
            persist();
        });

        const selWin = $('cfgScanWin');
        selWin.value = String(S.stepFrac);
        selWin.addEventListener('change', () => {
            S.stepFrac = parseFloat(selWin.value) || 0.25;
            if (S.running) { buildAxis(); setStatus('sweeping'); }
            persist();
        });

        const selPin = $('cfgScanPin');
        selPin.value = String(S.pinIdx);
        selPin.addEventListener('change', () => { S.pinIdx = parseInt(selPin.value, 10); persist(); });

        const selAvg = $('cfgScanAvg');
        selAvg.value = String(S.avgN);
        selAvg.addEventListener('change', () => { S.avgN = Math.max(1, parseInt(selAvg.value, 10) || 1); persist(); });

        const cbPeak = $('scanPeakHold');
        cbPeak.checked = S.peakHold;
        cbPeak.addEventListener('change', () => {
            S.peakHold = cbPeak.checked;
            if (!S.peakHold) S.peakTrace.fill(NaN);
            persist();
        });

        $('scanResetPeak').addEventListener('click', () => S.peakTrace.fill(NaN));

        const inRef = $('scanRef'), inRng = $('scanRange');
        inRef.value = String(S.refDb); inRng.value = String(S.rangeDb);
        inRef.addEventListener('change', () => { S.refDb = parseFloat(inRef.value) || 0; persist(); schedulePaint(); });
        inRng.addEventListener('change', () => { S.rangeDb = Math.max(20, parseFloat(inRng.value) || 100); persist(); schedulePaint(); });

        $('btnScanStart').addEventListener('click', scanStart);
        $('btnScanStop').addEventListener('click', scanStop);

        // marker + hover readout + frequency zoom / pan
        const ro = $('scanReadout');
        let dragActive = false, dragStartX = 0, dragStartLo = 0, dragStartHi = 0, dragMoved = false;
        canvas.addEventListener('mousedown', (ev) => {
            dragActive = true;
            dragMoved = false;
            dragStartX = ev.clientX;
            [dragStartLo, dragStartHi] = graphRange();
            canvas.style.cursor = 'grabbing';
            ev.preventDefault();
        });
        canvas.addEventListener('mousemove', (ev) => {
            const rect = canvas.getBoundingClientRect();
            const x = ev.clientX - rect.left;
            if (dragActive) {
                const w = cw - MARGIN.l - MARGIN.r;
                if (w > 0) {
                    const span = dragStartHi - dragStartLo;
                    const dx = ((ev.clientX - dragStartX) / w) * span;
                    S.viewLo = Math.max(S.fStart, Math.round(dragStartLo - dx));
                    S.viewHi = Math.min(S.fStop, Math.round(dragStartHi - dx));
                    dragMoved = true;
                    schedulePaint();
                }
                return;
            }
            const rf = xToRf(x);
            const db = dbAtRf(rf);
            hover = { x, rf, db };
            if (ro) ro.textContent = fmtHz(rf) + (isNaN(db) ? '' : ' · ' + db.toFixed(1) + ' dBFS');
        });
        window.addEventListener('mouseup', () => {
            if (!dragActive) return;
            dragActive = false;
            canvas.style.cursor = 'crosshair';
        });
        canvas.addEventListener('mouseleave', () => { hover = null; if (ro) ro.textContent = ''; });
        canvas.addEventListener('click', (ev) => {
            if (dragMoved) { dragMoved = false; return; } // pan, not a marker click
            const rect = canvas.getBoundingClientRect();
            S.markerHz = xToRf(ev.clientX - rect.left);
            schedulePaint();
        });
        canvas.addEventListener('dblclick', (ev) => {
            ev.preventDefault();
            resetGraphView();
            schedulePaint();
        });
        canvas.addEventListener('wheel', (ev) => {
            ev.preventDefault();
            const d = ev.deltaY < 0 ? 1 : -1;
            if (ev.shiftKey) {
                // Keep the old dB-range zoom on Shift+wheel.
                S.rangeDb = Math.max(20, Math.min(140, S.rangeDb * Math.pow(1.25, d)));
                schedulePaint();
                return;
            }
            // Plain wheel: frequency-span zoom around the cursor (FR-style).
            const [lo, hi] = graphRange();
            const w = cw - MARGIN.l - MARGIN.r;
            if (w <= 0) return;
            const frac = Math.min(1, Math.max(0, (ev.clientX - canvas.getBoundingClientRect().left - MARGIN.l) / w));
            const fAt = lo + (hi - lo) * frac;
            const k = Math.pow(2, ev.deltaY / 400);
            let nLo = fAt - (fAt - lo) * k;
            let nHi = fAt + (hi - fAt) * k;
            if (nHi - nLo < 1) { nLo = fAt - 0.5; nHi = fAt + 0.5; }
            S.viewLo = Math.max(S.fStart, Math.round(nLo));
            S.viewHi = Math.min(S.fStop, Math.round(nHi));
            schedulePaint();
        }, { passive: false });

        schedulePaint();
    });

    // Debug/automation hook (mirrors window.oscSpectrum): lets tests drive
    // the framer, the snapshot parser and the FFT without a device.
    S._debug = {
        framer, processSnap, buildAxis, rfIndex, cicPowerGain, actualFsHz,
        fft, DB_FULL, N, IF0, requestSnap, state: S,
    };
    window.sdrScan = S;
})();
