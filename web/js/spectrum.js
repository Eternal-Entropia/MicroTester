// Oscilloscope spectrum analyzer - browser-side FFT.
//
// The device streams time-domain samples (PKT_OSCILLOSCOPE_DATA) and the
// oscilloscope already converts them to volts (divider, per-rate zero
// correction, roll-off compensation). This module takes those very frames,
// applies a Hann window and runs the FFT in the browser, so a spectrum
// analyzer needs NO firmware change.
//
// Limits imposed by the current firmware: the device decimates every frame to
// at most 2048 buckets per channel, so the FFT length is bounded by that
// (the effective size is reduced automatically to the largest power of two
// that fits). The oscilloscope asks for at least the selected FFT length of
// samples/buckets while this analyzer is visible.

(function () {
    'use strict';

    const GRID_X = 10, GRID_Y = 8;
    // Height of the status strip at the bottom of the canvas (Fs / Nyq / FFT
    // / dF / ENBW / peak). The plot area is shortened by that much.
    const STATUS_H = 17;

    const S = {
        visible: false,
        fftSize: 1024,         // requested FFT length (power of two)
        dBSpan: 60,            // vertical span in dB
        autoScale: true,       // follow the peak
        bins: null,            // magnitudes of the last FFT (volts)
        binHz: 0,              // frequency per bin
        rate: 0,               // effective rate of the analysed data
        adcRate: 0,            // ADC rate the data was sampled at (before decimation)
        decimated: false,      // true when the frame was decimated by the device
        step: 1,               // decimation factor of the frame
        effSize: 0,            // FFT length actually used
        peakHz: 0, peakVolts: 0, peakDb: -200,
        markerHz: null,        // user marker (click on the spectrum)
        markerVolts: 0,
        lastFrameSeq: -1,
        note: ''               // status / hint text,
    };
    // Debug/automation hook: recompute the spectrum on demand.
    S.compute = function () { return computeSpectrum(); };
    window.oscSpectrum = S;

    let canvas = null, ctx = null;
    let tables = null, tablesN = 0;
    let re = null, im = null, win = null, winSum = 1;
    let hannGain = null;     // peak-bin gain vs fractional bin offset
    const GAIN_STEPS = 64;
    let rafId = 0;
    let dBTop = 0;            // the top of the vertical scale (dBFS)

    // ------------------------------------------------------------------ utils

    function fmtHz(hz) {
        if (!isFinite(hz)) return '--';
        if (hz >= 1e6) return (hz / 1e6).toFixed(hz >= 1e7 ? 1 : 3) + ' MHz';
        if (hz >= 1e3) return (hz / 1e3).toFixed(hz >= 1e4 ? 1 : 3) + ' kHz';
        return hz.toFixed(hz >= 100 ? 1 : 2) + ' Hz';
    }

    function fmtVolts(v) {
        if (!isFinite(v)) return '--';
        const a = Math.abs(v);
        if (a >= 1) return v.toFixed(3) + ' V';
        if (a >= 1e-3) return (v * 1e3).toFixed(2) + ' mV';
        return (v * 1e6).toFixed(2) + ' µV';
    }

    /** The real sampling rate: the firmware sets ARR = floor(84 MHz / rateHz) - 1. */
    function actualSampleRate() {
        const osc = window.oscState;
        const rateKHz = (osc && osc.sampleRateKHz) ? osc.sampleRateKHz : 100;
        const rateHz = rateKHz * 1000;
        const ticks = Math.max(1, Math.floor(MT_TIM2CLK_HZ / rateHz));
        return MT_TIM2CLK_HZ / ticks;
    }

    /** The samples the waveform is drawn from, in volts. */
    function currentSamples() {
        const osc = window.oscState;
        if (!osc) return null;
        if (osc.multiChannel) {
            const ch = (osc.activeChannels && osc.activeChannels[osc.currentMultiIdx] !== undefined)
                ? osc.activeChannels[osc.currentMultiIdx]
                : (osc.activeChannels && osc.activeChannels[0]);
            return (osc.multiFrames && osc.multiFrames[ch]) ? osc.multiFrames[ch] : null;
        }
        return osc.currentFrame || null;
    }

    /**
     * Extract the samples the FFT has to work on, together with THEIR OWN
     * sampling rate.
     *
     * The firmware decimates a frame when the request does not fit into it
     * (req > buckets): the frame then holds one bucket per group of `step`
     * raw samples, each stored as a pair of points - (min,max) in peak-detect
     * mode or (avg,avg) when the oscilloscope oversampling is on. The bucket
     * sequence is sampled at fs/step - using the plain ADC rate here would
     * scale the whole frequency axis wrongly.
     *
     * The bucket count is the "AC chunk" setting (oscState.oscBuckets, the
     * firmware's oscBuckets), NOT a fixed 800 - with a smaller chunk the
     * frame holds fewer buckets and the decimation is deeper.
     */
    function acquisition() {
        const osc = window.oscState;
        const samples = currentSamples();
        if (!samples) return null;

        const fs = actualSampleRate();
        const req = (osc && osc.reqSamplesSent) ? osc.reqSamplesSent : 0;
        const buckets = (osc && osc.oscBuckets) ? osc.oscBuckets : 800;
        // A firmware that predates the bucket setting always used 800
        // buckets, no matter what the host asked for.
        const devBuckets = (buckets !== 800 && samples.length === 1600) ? 800 : buckets;
        // The device decimates iff more samples are requested than the frame
        // has buckets; then it sends exactly two values per bucket.
        const decimated = (req > devBuckets) && (samples.length === 2 * devBuckets);

        if (decimated) {
            const step = Math.max(1, Math.floor(req / devBuckets));
            const n = Math.floor(samples.length / 2);
            const oversampled = (osc.oversample || 0) > 0;
            const out = new Float64Array(n);
            for (let i = 0; i < n; i++) {
                const a = samples[2 * i], b = samples[2 * i + 1];
                // oversampling on -> both points are the bucket average;
                // off -> they are the bucket minimum and maximum
                out[i] = oversampled ? a : Math.max(a, b);
            }
            return { data: out, rate: fs / step, decimated: true, step, adcRate: fs };
        }

        return { data: samples, rate: fs, decimated: false, step: 1, adcRate: fs };
    }

    /** Full scale at the probe = ADC full scale x input divider. */
    function referenceVolts() {
        const osc = window.oscState;
        const vDda = (window.Calibration && window.Calibration.vDda) || (osc && osc.vRef) || 3.3;
        const divider = (osc && osc.divider) ? osc.divider : 1.0;
        return vDda * divider;
    }

    // ------------------------------------------------------------------- FFT

    function ensureBuffers(N) {
        if (N === tablesN) return;
        tables = MTDsp.buildFftTables(N);
        re = new Float32Array(N);
        im = new Float32Array(N);
        win = MTDsp.hannWindow(N);
        winSum = MTDsp.windowSum(win);
        hannGain = buildHannGain(N, win, winSum);
        tablesN = N;
    }

    /**
     * Peak-bin gain of the Hann window as a function of the fractional bin
     * offset. A tone that does not fall exactly on a bin spreads over the
     * main lobe, so the peak bin reads low (up to -1.42 dB for Hann). The
     * table is computed numerically from the window itself - no closed form,
     * no chance of a wrong formula.
     */
    function buildHannGain(N, w, sum) {
        const g = new Float32Array(GAIN_STEPS / 2 + 1);
        for (let d = 0; d <= GAIN_STEPS / 2; d++) {
            const delta = d / GAIN_STEPS;
            let re = 0, im = 0;
            for (let n = 0; n < N; n++) {
                const a = (-2 * Math.PI * delta * n) / N;
                re += w[n] * Math.cos(a);
                im += w[n] * Math.sin(a);
            }
            g[d] = Math.hypot(re, im) / sum;
        }
        return g;
    }

    /** Gain lookup with linear interpolation. */
    function gainAt(delta) {
        if (!hannGain) return 1;
        const a = Math.min(0.5, Math.abs(delta)) * GAIN_STEPS;
        const i = Math.floor(a);
        if (i >= GAIN_STEPS / 2) return hannGain[GAIN_STEPS / 2];
        const f = a - i;
        return hannGain[i] * (1 - f) + hannGain[i + 1] * f;
    }

    function computeSpectrum() {
        const acq = acquisition();
        if (!acq || !acq.data || acq.data.length < 32) {
            S.bins = null;
            S.note = 'waiting for samples…';
            return false;
        }
        const samples = acq.data;

        // The frame may be shorter than the requested FFT size -> use the
        // largest power of two that fits.
        let N = Math.min(S.fftSize, MTDsp.prevPow2(samples.length));
        if (N < 32) {
            S.bins = null;
            S.note = 'not enough samples for an FFT';
            return false;
        }
        ensureBuffers(N);
        S.effSize = N;

        // Use the newest N samples of the frame.
        const off = samples.length - N;

        // Remove the DC component so it does not smear into the low bins.
        let mean = 0;
        for (let i = 0; i < N; i++) mean += samples[off + i];
        mean /= N;

        for (let i = 0; i < N; i++) {
            re[i] = (samples[off + i] - mean) * win[i];
            im[i] = 0;
        }

        MTDsp.fftInPlace(re, im, N, tables, false);

        // One-sided magnitude in volts: the Hann coherent gain is 0.5, so the
        // amplitude of a tone is |X| / sum(window) (doubled for the mirrored
        // negative half of the spectrum).
        const half = N / 2;
        const bins = new Float32Array(half);
        for (let k = 0; k < half; k++) {
            const m = Math.hypot(re[k], im[k]);
            bins[k] = (2 * m) / winSum;
        }
        bins[0] = 0; // DC bin is not meaningful for a spectrum

        S.bins = bins;
        S.rate = acq.rate;
        S.adcRate = acq.adcRate || acq.rate;
        S.decimated = acq.decimated;
        S.step = acq.step;
        S.binHz = acq.rate / N;
        // Keep the user marker's voltage in sync with every new frame.
        if (S.markerHz !== null) {
            const mBin = Math.min(bins.length - 1, Math.max(0, Math.round(S.markerHz / S.binHz)));
            S.markerVolts = bins[mBin];
        }

        // Peak search (skip the DC bin and the first bin, which is polluted by
        // the window's skirt).
        let pk = 1, pv = 0;
        for (let k = 2; k < half; k++) {
            if (bins[k] > pv) { pv = bins[k]; pk = k; }
        }

        // A tone that does not sit exactly on a bin spreads over the main
        // lobe: the peak bin reads low and the true frequency is between two
        // bins. Recover the fractional offset by a parabolic fit on the log
        // magnitudes and correct the amplitude with the window's gain.
        let delta = 0;
        if (pk > 0 && pk < half - 1) {
            const lm = (i) => 20 * Math.log10(Math.max(bins[i], 1e-12));
            const a = lm(pk - 1), b = lm(pk), c = lm(pk + 1);
            const den = (a - 2 * b + c);
            if (den !== 0 && isFinite(den)) delta = (0.5 * (a - c)) / den;
            if (!isFinite(delta)) delta = 0;
            delta = Math.max(-0.5, Math.min(0.5, delta));
        }
        const gain = gainAt(delta);
        S.peakVolts = pv / (gain > 1e-6 ? gain : 1);
        S.peakHz = (pk + delta) * S.binHz;
        const ref = referenceVolts();
        S.peakDb = 20 * Math.log10(Math.max(S.peakVolts, 1e-12) / ref);
        S.note = '';
        return true;
    }

    // -------------------------------------------------------------- rendering

    function niceStep(span) {
        const raw = span / GRID_X;
        const mag = Math.pow(10, Math.floor(Math.log10(raw)));
        const n = raw / mag;
        const step = (n <= 1) ? 1 : (n <= 2) ? 2 : (n <= 5) ? 5 : 10;
        return step * mag;
    }

    function draw() {
        if (!canvas || !ctx) return;
        const container = canvas.parentElement;
        const w = container.clientWidth;
        const h = container.clientHeight;
        if (w === 0 || h === 0) return;

        if (parseInt(canvas.style.width) !== w || parseInt(canvas.style.height) !== h) {
            resizeCanvas();
        }

        // Background
        ctx.fillStyle = '#0a0e14';
        ctx.fillRect(0, 0, w, h);

        // The plot area ends above the status strip at the bottom.
        const plotH = Math.max(40, h - STATUS_H);

        // The frequency axis uses the rate of the analysed data - with a
        // decimated frame that is the bucket rate (fs/step), not the ADC rate.
        const fs = S.rate || actualSampleRate();
        const nyq = fs / 2;

        // Vertical scale: dBFS with an optional auto-follow of the peak.
        if (S.autoScale && isFinite(S.peakDb)) {
            dBTop = Math.ceil(S.peakDb / 10) * 10 + 10;
        } else {
            dBTop = 0;
        }
        const dBBottom = dBTop - S.dBSpan;

        const dbToY = (db) => plotH - ((db - dBBottom) / S.dBSpan) * plotH;
        const hzToX = (hz) => (hz / nyq) * w;

        // Grid
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.08)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = 1; i < GRID_X; i++) {
            const x = Math.round((i * w) / GRID_X) + 0.5;
            ctx.moveTo(x, 0); ctx.lineTo(x, plotH);
        }
        for (let i = 1; i < GRID_Y; i++) {
            const y = Math.round((i * plotH) / GRID_Y) + 0.5;
            ctx.moveTo(0, y); ctx.lineTo(w, y);
        }
        ctx.stroke();

        // Frequency ticks
        const step = niceStep(nyq);
        ctx.fillStyle = 'rgba(148, 163, 184, 0.9)';
        ctx.font = '11px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        for (let f = 0; f <= nyq + 1; f += step) {
            const x = hzToX(f);
            if (x > w - 18) break;
            ctx.fillText(fmtHz(f), x, plotH - 6);
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.18)';
            ctx.beginPath();
            ctx.moveTo(Math.round(x) + 0.5, plotH - 18);
            ctx.lineTo(Math.round(x) + 0.5, plotH);
            ctx.stroke();
        }

        // dB ticks
        ctx.textAlign = 'right';
        for (let i = 0; i <= GRID_Y; i++) {
            const db = dBTop - (i * S.dBSpan) / GRID_Y;
            const y = dbToY(db);
            ctx.fillStyle = 'rgba(148, 163, 184, 0.9)';
            ctx.fillText(db.toFixed(0) + ' dB', w - 6, y - 3);
        }

        if (!S.bins || S.bins.length < 4) {
            ctx.fillStyle = 'rgba(148, 163, 184, 0.7)';
            ctx.textAlign = 'center';
            ctx.font = '13px Inter, system-ui, sans-serif';
            ctx.fillText(S.note || 'no data', w / 2, plotH / 2);
            return;
        }

        // Trace
        const n = S.bins.length;
        const grad = ctx.createLinearGradient(0, 0, 0, plotH);
        grad.addColorStop(0, 'rgba(56, 189, 248, 0.35)');
        grad.addColorStop(1, 'rgba(56, 189, 248, 0.02)');
        ctx.beginPath();
        ctx.moveTo(0, plotH);
        for (let k = 0; k < n; k++) {
            const x = (k / (n - 1)) * w;
            const db = 20 * Math.log10(Math.max(S.bins[k], 1e-12) / referenceVolts());
            const y = Math.max(-2, Math.min(plotH + 2, dbToY(db)));
            ctx.lineTo(x, y);
        }
        ctx.lineTo(w, plotH);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        ctx.beginPath();
        for (let k = 0; k < n; k++) {
            const x = (k / (n - 1)) * w;
            const db = 20 * Math.log10(Math.max(S.bins[k], 1e-12) / referenceVolts());
            const y = Math.max(-2, Math.min(plotH + 2, dbToY(db)));
            if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Peak marker
        if (S.peakVolts > 0) {
            const px = hzToX(S.peakHz);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.75)';
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(Math.round(px) + 0.5, 0);
            ctx.lineTo(Math.round(px) + 0.5, plotH);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = '#f59e0b';
            ctx.textAlign = (px > w * 0.7) ? 'right' : 'left';
            ctx.font = '11px "JetBrains Mono", monospace';
            ctx.fillText(fmtHz(S.peakHz) + '  ' + fmtVolts(S.peakVolts),
                px + (px > w * 0.7 ? -6 : 6), 16);
        }

        // User marker
        if (S.markerHz !== null) {
            const mx = hzToX(S.markerHz);
            ctx.strokeStyle = 'rgba(74, 222, 128, 0.7)';
            ctx.setLineDash([2, 3]);
            ctx.beginPath();
            ctx.moveTo(Math.round(mx) + 0.5, 0);
            ctx.lineTo(Math.round(mx) + 0.5, plotH);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = '#4ade80';
            ctx.textAlign = (mx > w * 0.7) ? 'right' : 'left';
            ctx.font = '11px "JetBrains Mono", monospace';
            ctx.fillText('M ' + fmtHz(S.markerHz) + '  ' + fmtVolts(S.markerVolts),
                mx + (mx > w * 0.7 ? -6 : 6), 32);
        }

        // Status strip at the bottom of the canvas: Fs / Nyq / FFT / dF /
        // ENBW / peak. It sits below the plot, so it never covers the trace.
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.18)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(plotH) + 0.5);
        ctx.lineTo(w, Math.round(plotH) + 0.5);
        ctx.stroke();

        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(148, 163, 184, 0.95)';
        ctx.font = '11px "JetBrains Mono", monospace';
        const df = S.binHz;
        const enbw = df * 1.5;
        // When the frame was decimated, the analysed sequence runs at the
        // bucket rate (fs/step) - show the ADC rate it came from as well, so
        // the connection to the oscilloscope's sample rate stays visible.
        const fsNote = S.decimated
            ? ' (decimated x' + S.step + ' of ' + fmtHz(S.adcRate || fs) + ')'
            : '';
        ctx.fillText(
            `Fs ${fmtHz(fs)}${fsNote}  Nyq ${fmtHz(nyq)}  FFT ${S.effSize}  ` +
            `Δf ${fmtHz(df)}  ENBW ${fmtHz(enbw)}  ` +
            `peak ${fmtHz(S.peakHz)} / ${fmtVolts(S.peakVolts)} (${S.peakDb.toFixed(1)} dBFS)`,
            8, h - 5);
    }

    // --------------------------------------------------------------- plumbing

    function resizeCanvas() {
        if (!canvas) return;
        const container = canvas.parentElement;
        const dpr = window.devicePixelRatio || 1;
        const w = container.clientWidth;
        const h = container.clientHeight;
        canvas.width = Math.max(1, Math.round(w * dpr));
        canvas.height = Math.max(1, Math.round(h * dpr));
        canvas.style.width = w + 'px';
        canvas.style.height = h + 'px';
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function loop() {
        rafId = requestAnimationFrame(loop);
        if (!S.visible) return;
        const osc = window.oscState;
        const seq = (osc && osc.frameSeq) || 0;
        if (seq !== S.lastFrameSeq) {
            S.lastFrameSeq = seq;
            computeSpectrum();
        }
        draw();
    }

    function setVisible(on) {
        S.visible = on;
        const container = document.getElementById('oscSpectrumContainer');
        if (container) container.style.display = on ? '' : 'none';
        const splitter = document.getElementById('oscSplitter');
        if (splitter) splitter.style.display = on ? '' : 'none';
        const btn = document.getElementById('btnOscSpectrum');
        if (btn) {
            btn.classList.toggle('btn-primary', on);
            btn.innerText = on ? 'Spectrum ON' : 'Spectrum';
        }
        const panel = document.getElementById('cfgOscSpectrum');
        if (panel) panel.style.display = on ? '' : 'none';
        if (on) {
            S.lastFrameSeq = -1;
            resizeCanvas();
            if (typeof window.applyOscSplit === 'function') window.applyOscSplit();
        }
        window.dispatchEvent(new Event('resize'));
        // Let the oscilloscope restart with enough samples/buckets for the FFT.
        window.dispatchEvent(new Event('osc-spectrum-changed'));
    }

    function onCanvasClick(ev) {
        if (!S.bins || !canvas) return;
        const rect = canvas.getBoundingClientRect();
        const x = ev.clientX - rect.left;
        const fs = S.rate || actualSampleRate();
        const hz = (x / rect.width) * (fs / 2);
        S.markerHz = hz;
        const bin = Math.min(S.bins.length - 1, Math.max(0, Math.round(hz / S.binHz)));
        S.markerVolts = S.bins[bin];
        draw();
    }

    function init() {
        canvas = document.getElementById('oscSpectrumCanvas');
        if (!canvas) return;
        ctx = canvas.getContext('2d');

        const btn = document.getElementById('btnOscSpectrum');
        if (btn) btn.addEventListener('click', () => setVisible(!S.visible));

        const selSize = document.getElementById('cfgOscFftSize');
        if (selSize) {
            selSize.value = String(S.fftSize);
            selSize.addEventListener('change', () => {
                S.fftSize = parseInt(selSize.value) || 1024;
                S.lastFrameSeq = -1;
                window.dispatchEvent(new Event('osc-spectrum-changed'));
            });
        }

        const selSpan = document.getElementById('cfgOscSpecSpan');
        if (selSpan) {
            selSpan.value = String(S.dBSpan);
            selSpan.addEventListener('change', () => {
                S.dBSpan = parseFloat(selSpan.value) || 60;
            });
        }

        const chkAuto = document.getElementById('cfgOscSpecAuto');
        if (chkAuto) {
            chkAuto.checked = S.autoScale;
            chkAuto.addEventListener('change', () => { S.autoScale = chkAuto.checked; });
        }

        canvas.addEventListener('click', onCanvasClick);
        window.addEventListener('resize', resizeCanvas);

        rafId = requestAnimationFrame(loop);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
