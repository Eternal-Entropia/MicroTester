// MicroSDR receiver for MicroTester (Phase 0: under-sampled HF capture, MCU
// NCO+CIC DDC, browser analytic-signal (Hilbert) DSP). Requires firmware with
// CMD_SDR_* (0x70..0x72) support.
//
// Data flow:
//   MCU @ fs (default 1 MSps, 8-bit):
//     ├─ waterfall: Hann(1024) FFT on MCU -> 512 log-magnitude bins, ~10 fps
//     │   (PKT_SDR_WF, span = fs/2 = 500 kHz)
//     └─ NCO + CIC ÷32 -> real stream at fs/32 = 31.25 kS/s (PKT_SDR_AUDIO)
//   Browser (this file), overlap-save masked-FFT chain on the audio stream:
//     block A: analytic signal + bandpass around IF0
//              (one-sided spectrum = Hilbert transform, done in freq domain)
//     block B: complex rotate to 0 Hz (~IF0, with CW beat), FFT, keep ONE
//              sideband depending on mode & zone parity, IFFT, Re -> audio
//     AM: envelope of the analytic signal (no rotation needed)
//
// Zone parity (meta bit0 from MCU): 0 = direct fold, 1 = mirrored fold:
//   even zone: RF offset +Δ appears at audio +Δ   (USB content is positive)
//   odd  zone: RF offset +Δ appears at audio −Δ   (USB content is negative)

(function () {
    'use strict';

    // ------------------------------------------------------------ state
    const S = {
        running: false,
        fsKHz: 1000,
        wfFps: 10,
        listenHz: 7100000,
        if0Hz: 8000,
        parity: 0,
        pinIdx: 0,
        adcBits: 8,         // 8 or 12 (ADC resolution; 12 -> int16 audio, +24 dB DR)
        mode: 'usb',        // usb | lsb | cw | am | fm
        bwHz: 2800,         // total passband around demod carrier
        ssbBw: 2800,        // bandwidth memory for SSB/AM modes (swapped on refresh)
        fmBw: 10000,        // FM channel width (2.5k NBFM / 5k / 10k wide)
        beatHz: 700,        // CW beat note
        volume: 0.7,
        waterGainDb: 0,     // waterfall gain (contrast), dB
        effectiveBw: 2800,
    };

    // ---- Polyakov external-mixer mode ---------------------------------------
    // Hardware: the ADC input receives the IF of an external Polyakov mixer
    // (two anti-parallel Schottky diodes, second-harmonic conversion by the
    // "Radio" 1977 scheme). The mixer LO is the device's own sigma-delta sine
    // on PB5 (CMD_SIGMA_DELTA_SINE, pi-filtered afterwards): IF = RF - 2*LO.
    // The physical IF is parked near the middle of the fs/2 window (~247 kHz
    // @ fs=1 MHz) -> LO = (RF - park)/2, inside the 15 MHz mixer ceiling.
    // The ring is generated in whole super-periods, so arbitrary integer Hz
    // are only approximated (up to a few hundred Hz at 42 Mbit/s). Therefore
    // the firmware REPORTS the frequency it really programmed
    // (PKT_SIGMA_DELTA_FREQ), the browser anchors qfs = 2*LO_actual and
    // re-tunes the NCO to the exact physical IF |RF - 2*LO_actual|.
    // The browser only remaps coordinates -- the firmware tune gets that
    // physical IF, which sits in zone 0 (direct orientation, parity 0): the
    // wanted channel again appears at the standard +8 kHz digital low IF
    // (NCO output, NOT the physical IF). The waterfall labels RF = qfs + bin
    // over [qfs, qfs + fs/2]; inside the window the LO rests and tuning is a
    // pure NCO retune.
    // Park limits: LO 20 kHz .. 15 MHz. 15 MHz is the MIXER DESIGN ceiling --
    // the pi-filter (200 pF / 1 uH / 200 pF, fc ~ 15.9 MHz) starts rolling
    // off there and the sigma-delta image 42-f0 approaches its skirt, so a
    // higher LO loses purity and coverage is already complete: RF = 2*LO +
    // fs/2 window reaches ~30.5 MHz, the whole HF ham range (the front end
    // itself is not designed above that). 21 MHz (bitstream Nyquist, 42
    // Mbit / 2) stays a GENERATOR-level limit -- CMD_SIGMA_DELTA_SINE still
    // accepts values above 15 MHz, the mixer parking just never asks for
    // them. The sigma-delta sine ring is generated on-device (seeded
    // warm-up) in ~20 ms per re-park; the 2 kHz floor belongs to the Manual
    // field only.
    // Practical LOW-RF park floor (Hz): with the channel above 2*LO the mixer
    // side never crosses while wheeling, and the upper-side window stays
    // fully valid (no RF<0 ruler span). 2*20k = 40 kHz base of the window.
    const MIX_LO_FLOOR_HZ = 20000;
    const MIX_LO_MAX_HZ = 15000000; // mixer design ceiling: pi-filter fc ~15.9M; generator Nyquist is 21M
    const MIX = {
        on: false,          // mixer mode active
        if0Nom: 8000,       // nominal channel position (firmware low-IF offset)
        loMode: 'auto',     // 'auto': LO follows the tune; 'aligned': LO locked to the
                            // fs/4 grid (anchor 2*LO on fs/2 grid); 'manual':
                            // user-typed, the parking never overrides it (empty
                            // register parks once)
        gap: false,         // Aligned: RF in a dead sliver around an anchor; LO stays
                            // on the grid, status shows ALG GAP
        loReal: 0,          // parked LO, Hz (requested integer frequency). 0 = not
                            // parked yet; deliberately NOT persisted: the LO is
                            // re-derived from the tuned frequency at every SDR start
        loActual: 0,        // LO really programmed (PKT_SIGMA_DELTA_FREQ); 0 = reply
                            // not received yet -> qfs falls back to 2*loReal
        loSent: 0,          // last Hz value sent to the firmware for that LO
        loRunning: false,   // firmware is already playing loRunningFreq (skip a
        loRunningFreq: 0,   // redundant 20 ms ring regeneration on same-LO redrives)
        loAwaitReq: 0,      // parked LO whose actual-frequency reply is pending
        loAwaitUntil: 0,    // deadline for that reply (performance.now ms)
        qfs: 0,             // RF anchor of the current direct window
                            // [qfs .. qfs+fs/2] (all modes, no mirrored side).
                            // Equals 2*LO (actual once the firmware reply is in):
                            // the Polyakov pair converts on the 2nd LO harmonic,
                            // so the anchor IS what the IF is measured against
                            // (NOT the raw LO!)
        loOwned: false,     // SDR started the LO -> SDR also stops it
        minRfHz: 60000,     // below this the LO-following math is pointless
    };

    try {
        const m = parseFloat(localStorage.getItem('sdr_listen_mhz'));
        if (m > 0) S.listenHz = Math.round(m * 1e6);
        const md = localStorage.getItem('sdr_mode');
        if (md === 'usb' || md === 'lsb' || md === 'cw' || md === 'am' || md === 'fm') S.mode = md;
        const fb = parseInt(localStorage.getItem('sdr_fm_bw'), 10);
        if (fb === 2500 || fb === 5000 || fb === 10000) { S.fmBw = fb; if (S.mode === 'fm') S.bwHz = fb; }
        const v = parseFloat(localStorage.getItem('sdr_volume'));
        if (!isNaN(v)) S.volume = v;
        const p = parseInt(localStorage.getItem('sdr_pin'), 10);
        if (!isNaN(p) && p >= 0 && p <= 8) S.pinIdx = p;
        const ab = parseInt(localStorage.getItem('sdr_adcbits'), 10);
        if (ab === 8 || ab === 12) S.adcBits = ab;
        // SDR mixer / on-device sigma-delta LO is removed: always direct ADC.
        MIX.on = false;
        // LO mode (Auto / Aligned / Manual); the LO value itself is never
        // restored -- it is re-derived from the tuned frequency at SDR start
        // (Auto/Aligned) or typed by the user (Manual). Migrate the old
        // Auto/Manual flag of v21 sessions, also wipe stale keys (the LO pin
        // and the harmonic budget died with the PWM LO -- PB5 sine now).
        // const lom = localStorage.getItem('sdr_mix_mode');
        // if (lom === 'aligned' || lom === 'manual' || lom === 'auto') MIX.loMode = lom;
        // else if (localStorage.getItem('sdr_mix_auto') === '0') MIX.loMode = 'manual';
        localStorage.removeItem('sdr_mix_on');
        localStorage.removeItem('sdr_mix_mode');
        localStorage.removeItem('sdr_mix_auto');
        localStorage.removeItem('sdr_mix_lomhz');
        localStorage.removeItem('sdr_mix_lopin');
        localStorage.removeItem('sdr_mix_hmax');
        const fs = parseInt(localStorage.getItem('sdr_fs'), 10);
        if (fs === 1500 || fs === 1000 || fs === 800 || fs === 500 || fs === 250) S.fsKHz = fs;
    } catch (e) { }

    let persistTimer = null;
    function persist() {
        clearTimeout(persistTimer);
        persistTimer = setTimeout(() => {
            try {
                localStorage.setItem('sdr_listen_mhz', (S.listenHz / 1e6).toFixed(4));
                localStorage.setItem('sdr_mode', S.mode);
                localStorage.setItem('sdr_volume', String(S.volume));
                localStorage.setItem('sdr_pin', String(S.pinIdx));
                localStorage.setItem('sdr_adcbits', String(S.adcBits));
                localStorage.setItem('sdr_fm_bw', String(S.fmBw));
                // SDR mixer removed; do not persist mixer state.
                // localStorage.setItem('sdr_mix_on', MIX.on ? '1' : '0');
                // localStorage.setItem('sdr_mix_mode', MIX.loMode);
                localStorage.setItem('sdr_fs', String(S.fsKHz));
            } catch (e) { }
        }, 400);
    }

    // Packet payload lengths emitted by firmware
    const WF_PL = 2 + 512;     // seq + meta + 512 bins
    const AUD_PL8 = 2 + 240;   // seq + meta + 240 int8 samples  (8-bit ADC)
    const AUD_PL12 = 2 + 480;  // seq + meta + 240 int16 LE samples (12-bit ADC)

    // ---------------------------------------------------- stream framer
    class SdrFramer {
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
                // Mixer LO reply [0x36][len=4][freq LE32] (no seq/meta) — SDR
                // mixer LO is disabled, so this reply is never expected.
                // It used to be consumed ONLY while a CMD_SIGMA_DELTA_SINE reply
                // was pending, so random 0x36 0x04 0x00 bytes inside audio payload
                // never resync the stream.
                // if (type === PKT_SIGMA_DELTA_FREQ && plen === 4 &&
                //     MIX.loAwaitReq !== 0 && performance.now() <= MIX.loAwaitUntil) {
                //     if (L < 7) break;
                //     const f = (this.buf[pos + 3] | (this.buf[pos + 4] << 8) |
                //                (this.buf[pos + 5] << 16) | (this.buf[pos + 6] << 24)) >>> 0;
                //     try { mixLoReply(f); } catch (e) { console.error('[SDR] LO reply', e); }
                //     pos += 7;
                //     continue;
                // }
                const ok = (type === PKT_SDR_WF && plen === WF_PL) ||
                           (type === PKT_SDR_AUDIO && (plen === AUD_PL8 || plen === AUD_PL12)) ||
                           // sweep-analyzer snapshots stream past while the
                           // radio tab is open: skip them by length, no resync
                           (type === PKT_SDR_DDC && plen >= 66 && plen <= 2050 && (plen & 1) === 0);
                if (!ok) { pos += 1; continue; }     // resync: drop byte
                if (L < 3 + plen) break;             // incomplete: wait
                const seq = this.buf[pos + 3];
                const meta = this.buf[pos + 4];
                const payload = this.buf.subarray(pos + 5, pos + 3 + plen);
                try { this.fn(type, seq, meta, payload); } catch (e) { console.error('[SDR] parser', e); }
                pos += 3 + plen;
            }
            this.buf = (pos > 0) ? this.buf.subarray(pos) : this.buf;
            if (this.buf.length > 65536) this.buf = new Uint8Array(0);
        }
    }

    const stats = { wf: 0, aud: 0, gaps: 0, wfSeq: null, audSeq: null };

    // Compact frame-timing log: last 160 frames with arrival time, sequence,
    // inter-arrival interval and byte count. Silent by default: one summary
    // line per second; sdrLog(true) enables per-frame output, sdrLog(40)
    // prints the last 40 frames as a table.
    const PKTLOG = {
        verbose: false, t0: performance.now(), ring: [], last: Object.create(null),
        secN: 0, secMin: Infinity, secMax: 0, secGaps: 0, secT: performance.now(),
    };
    const PKT_TAG = { 0x70: 'W', 0x71: 'A', 0x73: 'D', 0x74: 'S' };
    function frameLog(type, seq, payload) {
        const now = performance.now();
        const dt = PKTLOG.last[type] === undefined ? 0 : now - PKTLOG.last[type];
        PKTLOG.last[type] = now;
        const rel = (now - PKTLOG.t0).toFixed(1);
        PKTLOG.ring.push({ t: +rel, p: PKT_TAG[type] || '?', s: seq, d: +dt.toFixed(1), b: payload.length });
        if (PKTLOG.ring.length > 160) PKTLOG.ring.shift();
        if (type === PKT_SDR_AUDIO && dt > 0) {
            PKTLOG.secN++;
            PKTLOG.secMin = Math.min(PKTLOG.secMin, dt);
            PKTLOG.secMax = Math.max(PKTLOG.secMax, dt);
            if (Math.abs(dt - 7.68) > 2) PKTLOG.secGaps++;
        }
        if (PKTLOG.verbose) {
            console.debug('[SDR] frame ' + rel + 'ms ' + (PKT_TAG[type] || '?') + '#' + seq +
                ' dt=' + dt.toFixed(1) + 'ms ' + payload.length + 'B');
        }
        if (now - PKTLOG.secT >= 1000) {
            if (PKTLOG.secN) {
                console.info('[SDR] AUD ' + PKTLOG.secN + '/s  dt ' + PKTLOG.secMin.toFixed(1) +
                    '..' + PKTLOG.secMax.toFixed(1) + 'ms  gaps ' + PKTLOG.secGaps);
            }
            PKTLOG.secN = 0; PKTLOG.secMin = Infinity; PKTLOG.secMax = 0;
            PKTLOG.secGaps = 0; PKTLOG.secT = now;
        }
    }
    window.sdrLog = function (arg) {
        if (arg === true) { PKTLOG.verbose = true; console.info('[SDR] per-frame log ON'); return; }
        if (arg === false) { PKTLOG.verbose = false; console.info('[SDR] per-frame log OFF'); return; }
        console.table(PKTLOG.ring.slice(-(typeof arg === 'number' ? arg : 40)));
    };
    console.info('[SDR] frame log: sdrLog(true) = per-frame, sdrLog(40) = last 40 frames');

    const framer = new SdrFramer((type, seq, meta, payload) => {
        frameLog(type, seq, payload);
        if (type === PKT_SDR_WF) {
            stats.wf++;
            if (stats.wfSeq !== null && seq !== ((stats.wfSeq + 1) & 0xFF)) stats.gaps++;
            stats.wfSeq = seq;
            onWaterfall(payload, meta & 1);
        } else if (type === PKT_SDR_AUDIO) {
            stats.aud++;
            if (stats.audSeq !== null && seq !== ((stats.audSeq + 1) & 0xFF)) stats.gaps++;
            stats.audSeq = seq;
            onAudioSamples(payload, meta);   // full meta: bit0 parity, bit1 = 12-bit
        }
    });

    // ---------------------------------------------------- waterfall view
    const WF_BINS = 512;
    const WF_ROWS = 240;
    const wfRows = [];
    let wfDirty = false, wfAcc = 0;

    const WF_LUT = (() => {
        const stops = [
            [4, 6, 16, 0], [10, 14, 46, 0.14], [28, 16, 92, 0.3], [0, 110, 150, 0.44],
            [0, 170, 160, 0.56], [30, 210, 110, 0.68], [130, 230, 40, 0.8],
            [235, 215, 10, 0.9], [255, 120, 20, 0.96], [255, 250, 220, 1]
        ];
        const lut = new Uint8Array(256 * 3);
        for (let i = 0; i < 256; i++) {
            const t = (i / 255) * (stops.length - 1);
            const j = Math.min(stops.length - 2, Math.floor(t));
            const f = t - j;
            for (let c = 0; c < 3; c++) {
                lut[i * 3 + c] = Math.round(stops[j][c] + (stops[j + 1][c] - stops[j][c]) * f);
            }
        }
        return lut;
    })();

    function onWaterfall(payload, parity) {
        // mixer: every window is direct (parity 0); firmware reports the
        // pseudo-IF zone, also 0 -- keep the browser-side value in that mode
        if (!MIX.on) S.parity = parity;
        const row = new Uint8Array(WF_BINS);
        row.set(payload.subarray(0, WF_BINS));
        wfRows.push(row);
        if (wfRows.length > WF_ROWS) wfRows.shift();
        // waterfall keeps its ~10 rows/s roll regardless of packet rate; the
        // spectrum consumes every packet (it has its own render loop)
        wfAcc += 10 / Math.max(1, S.wfFps);
        if (wfAcc >= 1) { wfAcc -= 1; wfDirty = true; }
    }

    let wfCtx = null, specCtx = null, wovCtx = null;
    let offRow = null, offRowCtx = null, rowImg = null;
    let dpr = 1, wfW = 0, wfH = 0, specW = 0, specH = 0, rowHpx = 1;
    let lastW = -1, lastH = -1, lastSH = -1, lastDpr = -1;

    function setupCanvases() {
        const wf = document.getElementById('sdrWf');
        const sp = document.getElementById('sdrSpectrum');
        if (!wf || !sp) return;
        const ndpr = Math.min(2, window.devicePixelRatio || 1);
        // Canvas CSS size comes from styles; internal size = device pixels.
        // Hidden panels report 0 -> skip until it becomes visible.
        const cssW = wf.clientWidth;
        const wfHcss = wf.clientHeight;
        const spHcss = sp.clientHeight;
        if (cssW < 50 || wfHcss < 50) return;
        const nw = Math.round(cssW * ndpr);
        const nh = Math.round(wfHcss * ndpr);
        const nsh = Math.round(spHcss * ndpr);
        if (nw === lastW && nh === lastH && nsh === lastSH && ndpr === lastDpr) return;
        lastW = nw; lastH = nh; lastSH = nsh; lastDpr = ndpr;
        dpr = ndpr;

        wfW = nw; wfH = nh; specW = nw; specH = nsh;
        wf.width = wfW; wf.height = wfH;
        sp.width = specW; sp.height = specH;
        wfCtx = wf.getContext('2d');
        specCtx = sp.getContext('2d');
        wfCtx.imageSmoothingEnabled = false;
        wfCtx.fillStyle = '#05070f';
        wfCtx.fillRect(0, 0, wfW, wfH);
        rowHpx = wfH / WF_ROWS;             // pixels per incoming data row

        // transparent overlay for the tune bracket (must NOT scroll into history)
        const ov = document.getElementById('sdrWfOverlay');
        if (ov) {
            ov.width = wfW; ov.height = wfH;
            wovCtx = ov.getContext('2d');
            wovCtx.clearRect(0, 0, wfW, wfH);
        }

        offRow = document.createElement('canvas');
        offRow.width = WF_BINS; offRow.height = 1;
        offRowCtx = offRow.getContext('2d');
        rowImg = offRowCtx.createImageData(WF_BINS, 1);
    }

    function wfByte(v) {
        let b = Math.round(v + S.waterGainDb * 2.8);
        return Math.max(0, Math.min(255, b));
    }

    // screen X (CSS px) of bin center, on both spectrum and waterfall
    function binXcss(b, Wcss) {
        return (b + 0.5) * Wcss / WF_BINS;
    }

    // Screen column <-> raw FFT bin.
    // In mirrored zones RF grows right-to-left while the raw IF spectrum always
    // grows left-to-right. Mirrored zones are therefore drawn reversed, so the
    // waterfall x-axis always means "increasing RF" and matches the ruler,
    // the passband bracket and clicks in every zone.
    function screenColOfBinF(bf) {
        return foldParity(S.listenHz) ? (WF_BINS - 1 - bf) : bf;
    }
    function rawBinOfScreenCol(c) {
        return foldParity(S.listenHz) ? (WF_BINS - 1 - c) : c;
    }

    function bracketEdgesCss(Wcss) {
        const b = tuneBinX();
        if (b < 0) return null;
        const bx = screenColOfBinF(b) + 0.5;
        let half = (S.effectiveBw / binHz() / 2) * Wcss / WF_BINS;
        const minHalf = 1.6;                 // keeps the two lines apart for narrow filters
        if (half < minHalf) half = minHalf;
        return { xc: binXcss(bx, Wcss), half: half };
    }

    // Tune bracket on the transparent overlay (never scrolls into waterfall history)
    function drawWfOverlay() {
        if (!wovCtx) return;
        wovCtx.setTransform(1, 0, 0, 1, 0, 0);
        wovCtx.clearRect(0, 0, wfW, wfH);
        const br = bracketEdgesCss(wfW / dpr);
        if (br) {
            const xcD = Math.round(br.xc * dpr);
            const halfD = Math.round(br.half * dpr);
            const lw = Math.max(1, Math.round(dpr));
            wovCtx.fillStyle = 'rgba(56,189,248,0.10)';
            wovCtx.fillRect(xcD - halfD, 0, halfD * 2, wfH);
            wovCtx.strokeStyle = 'rgba(56,189,248,0.95)';
            wovCtx.lineWidth = lw;
            wovCtx.beginPath();
            wovCtx.moveTo(xcD - halfD + 0.5, 0); wovCtx.lineTo(xcD - halfD + 0.5, wfH);
            wovCtx.moveTo(xcD + halfD - 0.5, 0); wovCtx.lineTo(xcD + halfD - 0.5, wfH);
            wovCtx.stroke();
        }
        // transient banner right after a Nyquist-zone crossing
        if (zoneFlashT && wfW > 0 && performance.now() - zoneFlashT < 1000) {
            const half = fsHz() / 2;
            const z0 = MIX.on ? mixWinBase() : Math.floor(S.listenHz / half) * half;
            const par = foldParity(S.listenHz);
            wovCtx.font = 'bold 13px JetBrains Mono, monospace';
            wovCtx.textAlign = 'center';
            wovCtx.fillStyle = 'rgba(125,211,252,0.95)';
            wovCtx.fillText(
                `T ${(S.listenHz / 1e6).toFixed(4)} MHz · WINDOW ${(z0 / 1e6).toFixed(1)}–${((z0 + half) / 1e6).toFixed(1)} MHz${par ? ' (MIRROR)' : ''}`,
                wfW / dpr / 2, 30);
        }
    }

    function drawWaterfall() {
        if (!wfDirty || !wfCtx) return;
        wfDirty = false;
        const shift = Math.max(1, Math.round(rowHpx));
        // shift previous content down by one row
        wfCtx.setTransform(1, 0, 0, 1, 0, 0);       // raw device pixels
        wfCtx.imageSmoothingEnabled = false;
        wfCtx.drawImage(wfCtx.canvas, 0, 0, wfW, wfH - shift, 0, shift, wfW, wfH - shift);
        // paint newest row (nearest-neighbor upscale -> crisp columns)
        const row = wfRows[wfRows.length - 1];
        if (row && offRow) {
            const d = rowImg.data;
            // paint along the RF axis: mirrored zones are drawn reversed so
            // that x always means "increasing RF" (matches ruler + clicks)
            const mir = foldParity(S.listenHz);
            for (let x = 0; x < WF_BINS; x++) {
                const raw = mir ? (WF_BINS - 1 - x) : x;
                const v = wfByte(row[raw]);
                d[x * 4 + 0] = WF_LUT[v * 3 + 0];
                d[x * 4 + 1] = WF_LUT[v * 3 + 1];
                d[x * 4 + 2] = WF_LUT[v * 3 + 2];
                d[x * 4 + 3] = 255;
            }
            offRowCtx.putImageData(rowImg, 0, 0);
            wfCtx.drawImage(offRow, 0, 0, WF_BINS, 1, 0, 0, wfW, shift);
        }
        // tune bracket lives on a non-scrolling overlay so it never leaves trails
        drawWfOverlay();
    }

    // --------------------------------- console-style spectrum
    // Look & feel after the SDR Console reference: frequency ruler strip on
    // top (red blocks over the non-tunable bin span), blue dB grid every
    // 10 dB, white noise trace, green max-hold fill, blue passband panel,
    // red tune line, peak readout top-right.
    const RULER_H = 18;                  // ruler strip height, css px
    const DB_HI = 0, DB_LO = -140;       // vertical display range, dB
    const DB_OFF = 135;                  // display dB = binByte/2.8 - DB_OFF
    let pkHold = null, pkT = 0;          // max-hold trace

    function specY(db, Hcss) {
        return RULER_H + (DB_HI - db) * (Hcss - RULER_H) / (DB_HI - DB_LO);
    }

    function pkReset() {
        if (!pkHold) pkHold = new Float32Array(WF_BINS);
        pkHold.fill(DB_LO - 20);
        pkT = 0;
    }

    function pkUpdate(row, now) {
        if (!pkHold) pkReset();
        const dt = pkT ? Math.min(60, now - pkT) : 16;   // ms since last row
        pkT = now;
        const decay = dt * 0.006;                        // ~6 dB/s fall
        for (let x = 0; x < WF_BINS; x++) {
            const db = row[x] / 2.8 - DB_OFF;
            pkHold[x] = db > pkHold[x] ? db : Math.max(db, pkHold[x] - decay);
        }
    }

    // real RF Hz -> fractional bin index (may be outside [0, WF_BINS)).
    // In mirrored zones RF grows right-to-left in the raw IF spectrum, so the
    // sign flips. This was previously always the direct formula -> the ruler
    // disagreed with clicks by almost a whole zone in mirrored zones.
    function binFOfRF(f) {
        const nu = foldParity(S.listenHz)
            ? foldAlias(S.listenHz) - (f - S.listenHz)
            : foldAlias(S.listenHz) + (f - S.listenHz);
        return nu / binHz();
    }

    // fractional bin -> x position (CSS px), honouring the zone mirror
    function xOfBinF(bf, Wcss) {
        return screenColOfBinF(bf) * Wcss / WF_BINS;
    }

    // bins actually showing RF of the tuned Nyquist zone (contiguous)
    function validBinRange() {
        let lo = 0, hi = WF_BINS - 1;
        while (lo < WF_BINS && rfFromBin(lo) === null) lo++;
        while (hi > lo && rfFromBin(hi) === null) hi--;
        return (lo > hi) ? null : { lo: lo, hi: hi };
    }

    function drawSpectrum() {
        if (!specCtx) return;
        const c = specCtx;
        const Wcss = specW / dpr, Hcss = specH / dpr;
        c.setTransform(dpr, 0, 0, dpr, 0, 0);       // draw in CSS px
        const xAt = (bf) => xOfBinF(bf, Wcss);

        // background
        c.fillStyle = '#060a20';
        c.fillRect(0, 0, Wcss, Hcss);

        // frequency ruler strip + red "no direct RF" blocks at edges
        c.fillStyle = '#181c66';
        c.fillRect(0, 0, Wcss, RULER_H);
        const vr = validBinRange();
        if (vr) {
            // valid bins form a contiguous screen range thanks to the mirror
            const cLo = Math.min(screenColOfBinF(vr.lo), screenColOfBinF(vr.hi));
            const cHi = Math.max(screenColOfBinF(vr.lo), screenColOfBinF(vr.hi));
            c.fillStyle = '#a02222';
            if (cLo > 0) c.fillRect(0, 0, xAt(cLo), RULER_H);
            if (cHi < WF_BINS - 1) {
                const x0 = xAt(cHi + 1);
                c.fillRect(x0, 0, Wcss - x0, RULER_H);
            }
        }
        const half = fsHz() / 2;
        // ascending-RF base of the drawn window (mixer windows are always direct)
        const zone0 = MIX.on ? mixWinBase() : Math.floor(S.listenHz / half) * half;
        c.font = '10px JetBrains Mono, monospace';
        c.textAlign = 'center';
        c.lineWidth = 1;
        for (let f = Math.ceil(zone0 / 10000) * 10000; f < zone0 + half; f += 10000) {
            if (f < 0) continue;                 // mixer image below DC: no negative-RF labels
            const bf = binFOfRF(f);
            if (bf < 0 || bf >= WF_BINS) continue;
            const x = xAt(bf);
            const major = (f % 50000 === 0);
            c.strokeStyle = 'rgba(150,170,255,0.8)';
            c.beginPath();
            c.moveTo(x, RULER_H); c.lineTo(x, RULER_H - (major ? 7 : 4));
            c.stroke();
            if (major) {
                c.fillStyle = '#dfe6ff';
                c.fillText(String(Math.round(f / 1000)), x, 11);
            }
        }
        // exact tuned RF, top-left of the ruler
        c.textAlign = 'left';
        c.fillStyle = 'rgba(6,10,32,0.85)';
        c.font = '10px JetBrains Mono, monospace';
        const tSig = (S.listenHz >= 1e6)
            ? 'T ' + (S.listenHz / 1e6).toFixed(4) + 'M'
            : 'T ' + Math.round(S.listenHz / 1e3) + 'k';
        const tW = c.measureText(tSig).width + 8;
        c.fillRect(0, 0, tW, RULER_H);
        c.fillStyle = '#67e8f9';
        c.fillText(tSig, 4, 12);
        c.strokeStyle = 'rgba(90,110,240,0.6)';
        c.beginPath(); c.moveTo(0, RULER_H + 0.5); c.lineTo(Wcss, RULER_H + 0.5); c.stroke();

        // dB grid every 10 dB, labels every 20 dB
        c.font = '9px JetBrains Mono, monospace';
        c.textAlign = 'left';
        for (let db = DB_HI; db > DB_LO; db -= 10) {
            const y = Math.round(specY(db, Hcss)) + 0.5;
            c.strokeStyle = 'rgba(46,88,220,0.35)';
            c.beginPath(); c.moveTo(0, y); c.lineTo(Wcss, y); c.stroke();
            if (db % 20 === 0) {
                c.fillStyle = '#7a9bff';
                c.fillText(String(db), 2, y - 2);
            }
        }

        // peak-hold update (max falls ~6 dB/s; also drives the PK readout)
        const row = wfRows[wfRows.length - 1];
        if (row) pkUpdate(row, performance.now());

        // translucent blue passband panel
        const br = bracketEdgesCss(Wcss);
        if (br) {
            c.fillStyle = 'rgba(30,90,230,0.22)';
            c.fillRect(br.xc - br.half, RULER_H, br.half * 2, Hcss - RULER_H);
            c.strokeStyle = 'rgba(90,150,255,0.55)';
            c.beginPath();
            c.moveTo(br.xc - br.half + 0.5, RULER_H); c.lineTo(br.xc - br.half + 0.5, Hcss);
            c.moveTo(br.xc + br.half - 0.5, RULER_H); c.lineTo(br.xc + br.half - 0.5, Hcss);
            c.stroke();
        }

        // white current trace (x = RF axis, mirrored zone already applied)
        if (row) {
            c.beginPath();
            for (let x = 0; x < WF_BINS; x++) {
                const py = specY(row[x] / 2.8 - DB_OFF, Hcss);
                const px = xAt(x + 0.5);
                if (x === 0) c.moveTo(px, py); else c.lineTo(px, py);
            }
            c.strokeStyle = '#eef3ff';
            c.lineWidth = 1;
            c.stroke();
        }

        // red tune line
        const bx = tuneBinX();
        if (bx >= 0) {
            const x = Math.round(xAt(bx + 0.5)) + 0.5;
            c.strokeStyle = '#ff2d2d';
            c.lineWidth = 1;
            c.beginPath(); c.moveTo(x, RULER_H); c.lineTo(x, Hcss); c.stroke();
        }

        // peak readout, top-right
        if (pkHold) {
            let mx = DB_LO;
            for (let x = 0; x < WF_BINS; x++) if (pkHold[x] > mx) mx = pkHold[x];
            c.fillStyle = '#3ee6a0';
            c.font = '10px JetBrains Mono, monospace';
            c.textAlign = 'right';
            c.fillText(`PK ${mx.toFixed(0)} dB`, Wcss - 4, RULER_H + 12);
        }
    }

    // spectrum has its own render loop (~30 fps): the trace gets every
    // incoming packet, the peak fall animates smoothly between packets,
    // and the passband/tune markers move without waiting for waterfall rows
    function specLoop() {
        requestAnimationFrame(specLoop);
        specTog = !specTog;
        if (specTog || !specCtx) return;    // ~30 fps is plenty for a spectrum
        drawSpectrum();
    }
    let specTog = false;
    requestAnimationFrame(specLoop);

    // ---- Mixer helpers -------------------------------------------------------
    // The LO is the device's sigma-delta sine up to the 15 MHz mixer ceiling
    // (bitstream Nyquist is 21 MHz, the pi-filter skirt starts ~15.9 MHz). Its
    // ring is generated in whole super-periods, so the frequency the firmware
    // can realize for an arbitrary integer Hz request is quantized (up to a
    // few hundred Hz at 42 Mbit/s). It reports the true value in
    // PKT_SIGMA_DELTA_FREQ; mixLoReply() anchors qfs to that value and
    // re-centres the NCO, so tuning/ruler accuracy stays within ~1 Hz.
    function mixDelta(hz) { return hz - MIX.qfs; }
    // workable window for the physical IF |delta|: away from DC boundary
    // junk, below the spectrum top (the firmware NCO places the demod
    // carrier at +IF0 wherever the channel actually sits, so ANY position
    // inside the band is fine)
    function mixBounds() {
        const half = fsHz() / 2;
        return {
            // 4 kHz floor: the audio passband reaches down to (channel - IF0),
            // a parked channel below ~4k would pull ADC DC/1-f junk into the
            // demod band; 10 kHz margin under the spectrum top
            dLow: 4000,
            dHigh: half - Math.min(10000, half * 0.06),
        };
    }
    // Register a new parked LO (requested Hz): qfs starts at 2*requested and
    // is refined to 2*actual when the firmware's PKT_SIGMA_DELTA_FREQ arrives.
    // If that exact LO is already playing, keep its known actual value.
    function mixSetLo(lo) {
        MIX.loReal = lo;
        MIX.loSent = lo;
        if (MIX.loRunning && MIX.loRunningFreq === lo && MIX.loActual > 0) {
            MIX.qfs = 2 * MIX.loActual;
        } else {
            MIX.loActual = 0;
            MIX.qfs = 2 * lo;
        }
    }
    // Apply the LO frequency the firmware actually programmed. Guarded by the
    // pending request + tolerance so a stray byte pattern can never move qfs.
    function mixLoReply(f) {
        if (!MIX.on || !(f > 0)) return;
        if (MIX.loAwaitReq === 0 || MIX.loAwaitReq !== MIX.loReal) return;   // stale
        if (performance.now() > MIX.loAwaitUntil) return;
        // generator error at 42-60 Mbit/s is < 310 Hz; wider = stray match
        if (Math.abs(f - MIX.loAwaitReq) > 1000) return;
        MIX.loAwaitReq = 0;
        MIX.loAwaitUntil = 0;
        MIX.loActual = f;
        MIX.qfs = 2 * f;                                // true mixer anchor
        updateMixLabels();
        drawWfOverlay();
        if (S.running) {
            // re-centre the NCO on the exact physical IF with the real LO
            S.parity = foldParity(S.listenHz);
            microTester.sendCommand(CMD_SDR_TUNE, tunePayload(mixPseudo()));
        }
    }
    // Choose the LO so the channel lands in the workable band. Every mixer
    // mode is upper-sideband-only: RF = 2*LO + IF, IF inside [dLow..dHigh] --
    // the picture is always a direct view, there is no mirrored window.
    // Auto parks near the window middle -> ~fs/2 tuning headroom in both
    // directions; when the tune leaves the window, a new LO is derived from
    // the new window frequency -- nothing else is kept.
    // Returns 0 (no LO change), 1 (LO re-set).
    function mixRetune(force) {
        if (MIX.loMode === 'aligned') return mixRetuneAligned(force);
        // Manual override: the LO belongs to the user and the parking never
        // touches it. The only exception -- a fresh session with nothing
        // parked yet (force start derives it from the tune once, so the
        // Manual field has a sane value to work from).
        if (MIX.loMode === 'manual' && !(force && MIX.loReal <= 0)) return 0;
        return mixAutoParkExact(force);
    }
    // Plain Auto park (direct upper sideband only): LO follows the tune, the
    // window is not tied to the fs grid. Only the Auto mode uses this now;
    // Aligned always keeps its grid LO, even in dead slivers (ALG GAP).
    // ifvTarget: the IF the channel is parked at (undefined = window middle).
    function mixAutoParkExact(force, ifvTarget) {
        if (S.listenHz < MIX.minRfHz) return 0;
        const { dLow, dHigh } = mixBounds();
        const park = (dLow + dHigh) / 2;
        if (!force) {
            // in-window cruising keeps the LO while RF stays inside
            // [2*LO + dLow .. 2*LO + dHigh]; below the window base it is
            // already another window -> the LO is recomputed from RF
            const d = mixDelta(S.listenHz);
            if (d >= dLow && d <= dHigh) return 0;
        }
        // park target: mid-window while RF allows it, clamped at BOTH ends so
        // the LO stays in [floor .. ceiling]: bottom -> 2*LO = 40 kHz under
        // the tuned RF (low bands ride one parking); top -> LO = 15 MHz
        // (qfs = 30 MHz), so stations up to ~fs/2 below 30.5 MHz still land
        // inside the direct window instead of failing the LO ceiling check.
        let parkU = (ifvTarget !== undefined) ? ifvTarget : park;
        parkU = Math.min(parkU, S.listenHz - 2 * MIX_LO_FLOOR_HZ);
        parkU = Math.max(parkU, S.listenHz - 2 * MIX_LO_MAX_HZ);
        // integer-Hz LO for that target; usable only inside the mixer range
        const lo = Math.round((S.listenHz - parkU) / 2);
        if (lo < MIX_LO_FLOOR_HZ || lo > MIX_LO_MAX_HZ) return 0;
        if (!force && lo === MIX.loReal) return 0;
        MIX.gap = false;
        mixSetLo(lo);                               // anchor = 2*LO (actual once reported)
        return 1;
    }
    // ---- Aligned mode: direct-only windows on the fs/2 anchor grid ----------
    // Direct-only windows [anchor, anchor + fs/2] tile the band without holes
    // only if the anchor 2*LO steps by fs/2, so LO = j*fs/4 (250 kHz steps at
    // fs = 1 MHz). Every window is direct upper sideband (parity 0): there is
    // no mirrored lower-side window and no side trip.
    // 2*LO = anchor = j*fs/2 is exact for every j, so the desired 2*LO product
    // still aliases to DC (even j) or fs/2 (odd j) -- the screen edges. On odd
    // j (LO = fs/4, 3fs/4, ...) the LO fundamental and odd harmonics alias to
    // fs/4, the middle of the window (spur, not on the edge).
    // Dead slivers around every anchor (4 kHz DC notch above, 10 kHz parking
    // margin below) keep the nearest grid node anyway: no off-grid windows,
    // ever -- the status marks such slots "ALG GAP", the channel IF is junk.
    function mixRetuneAligned(force) {
        const step = fsHz() / 2;            // anchor step = window width
        const { dLow, dHigh } = mixBounds();
        const jMax = Math.floor(2 * MIX_LO_MAX_HZ / step); // LO <= 15 MHz ceiling
        let j = Math.floor(S.listenHz / step);
        let qf = 0;
        if (j >= 1 && j <= jMax) {
            const up = S.listenHz - j * step;
            if (up >= dLow && up <= dHigh) qf = j * step;
        }
        if (qf === 0) {
            // dead sliver: nearest grid anchor, channel IF unusable -> ALG GAP
            let jg = Math.round(S.listenHz / step);
            if (jg < 1) jg = 1;
            if (jg > jMax) jg = jMax;
            qf = jg * step;
            if (!force && MIX.gap && qf === MIX.qfs) return 0;
            MIX.gap = true;
            mixSetLo(qf / 2);               // grid LO (2*LO = qf)
            return 1;
        }
        if (!force && !MIX.gap && qf === MIX.qfs) return 0;
        MIX.gap = false;
        mixSetLo(qf / 2);                   // grid LO (2*LO = qf)
        return 1;
    }
    // User-typed LO (Manual mode): clamped to [2 kHz .. 15 MHz]. The request
    // is integer Hz; the firmware reports what it actually programmed and
    // mixLoReply() anchors qfs/NCO to that value. Returns true when accepted.
    function applyManualLo(txt) {
        if (!MIX.on) return false;
        const v = parseFloat(String(txt).replace(',', '.'));
        if (!(v > 0)) return false;
        const lo = Math.round(Math.min(MIX_LO_MAX_HZ, Math.max(2000, v * 1e6)));
        MIX.gap = false;
        mixSetLo(lo);                       // anchor = 2*LO (actual once reported)
        updateMixLabels();
        return true;
    }
    // (re)start the sigma-delta sine LO on PB5 (CMD_SIGMA_DELTA_SINE): the
    // firmware generates the whole ring on-device (seeded warm-up, ~20 ms for
    // the 12 KB mixer ring), starts playback and replies PKT_SIGMA_DELTA_FREQ
    // with the frequency it REALLY programmed; mixLoReply() anchors qfs to it.
    // Skipping a re-send when the same LO is already playing saves that 20 ms
    // ring rebuild (and its audio gap) on mode/menu redrives.
    function mixLoStart() {
        // SDR mixer LO disabled: on-device sigma-delta sine was commented out
        // in firmware (CMD_SIGMA_DELTA_SINE), VNA/FR keep their own sine path.
        return;
        // eslint-disable-next-line no-unreachable
        if (!(MIX.loSent > 0 || MIX.loReal > 0)) return;    // nothing parked yet
        const f = Math.round(Math.max(2000, Math.min(MIX_LO_MAX_HZ, MIX.loSent || MIX.loReal)));
        if (MIX.loRunning && MIX.loRunningFreq === f) return;   // already playing f
        MIX.loReal = f;
        MIX.loSent = f;
        MIX.loActual = 0;                      // actual arrives in the reply
        MIX.qfs = 2 * f;                       // provisional anchor = 2*requested
        const payload = new Uint8Array(5);
        payload[0] = 0;                        // pin ignored: the lane is hardwired to PB5
        payload[1] = f & 0xFF;
        payload[2] = (f >> 8) & 0xFF;
        payload[3] = (f >> 16) & 0xFF;
        payload[4] = (f >>> 24) & 0xFF;
        // microTester.sendCommand(CMD_SIGMA_DELTA_SINE, payload); // SDR LO disabled
        MIX.loOwned = true;
        MIX.loRunning = true;
        MIX.loRunningFreq = f;
        MIX.loAwaitReq = f;
        MIX.loAwaitUntil = performance.now() + 500;   // reply timeout
        updateMixLabels();
    }
    function mixLoStop() {
        // microTester.sendCommand(CMD_SIGMA_DELTA_STOP); // SDR LO disabled
        MIX.loOwned = false;
        MIX.loRunning = false;
        MIX.loRunningFreq = 0;
        MIX.loAwaitReq = 0;
        MIX.loAwaitUntil = 0;
    }
    // firmware-safe pseudo "listen" frequency: positive physical IF, clamped
    // below fs/2 (on blind RF the firmware then gets a sane value; the audio
    // is junk there anyway and the status shows the gap)
    function mixPseudo() {
        let d = Math.abs(mixDelta(S.listenHz));
        const lim = fsHz() / 2 - 1000;
        if (d > lim) d = lim;
        return d;
    }
    // RF of the left edge of the drawn window: every mixer window is direct
    // and spans [qfs .. qfs+fs/2]
    function mixWinBase() {
        return MIX.qfs;
    }
    function updateMixLabels() {
        const el = document.getElementById('sdrMixerLo');
        if (el) {
            const f = MIX.on ? (MIX.loActual || MIX.loReal) : 0;
            const tag = !MIX.on ? ''
                : (MIX.loMode === 'manual' ? ' · M' : (MIX.loMode === 'aligned' ? ' · A' : ''));
            el.textContent = (MIX.on && f > 0) ? (f >= 1e6 ? 'LO ' + (f / 1e6).toFixed(5) + 'M'
                : 'LO ' + Math.round(f / 1e3) + 'k') + tag : '';
        }
    }

    // alias-fold helpers
    function fsHz() { return S.fsKHz * 1000; }
    function binHz() { return fsHz() / 1024; }
    // mixer: every window is the upper (direct) sideband, so the parity is
    // fixed 0 -- no mirrored image view at all; outside the mixer the
    // undersampling display still alternates even/direct and odd/mirrored zones
    function foldParity(f) {
        return MIX.on ? 0 : Math.floor(f / (fsHz() / 2)) & 1;
    }
    function foldAlias(f) {
        if (MIX.on) return Math.abs(mixDelta(f));          // physical IF vs window anchor
        const half = fsHz() / 2;
        const z = Math.floor(f / half);
        return (z & 1) ? ((z + 1) * half - f) : (f - z * half);
    }
    // RF of waterfall bin b, null if outside the tuned half-zone
    function rfFromBin(b) {
        const half = fsHz() / 2;
        const nu = b * binHz();
        if (nu >= half) return null;
        const diff = nu - foldAlias(S.listenHz);
        const rf = S.listenHz + (foldParity(S.listenHz) ? -diff : diff);
        if (MIX.on) return rf < 0 ? null : rf;   // image bins below DC show no real RF
        if (Math.floor(rf / half) !== Math.floor(S.listenHz / half)) return null;
        return rf;
    }
    function tuneBinX() {
        const b = Math.round(foldAlias(S.listenHz) / binHz());
        return (b < 0 || b >= WF_BINS) ? -1 : b;
    }

    let drawPending = false;
    function scheduleDraw() {
        if (drawPending) return;
        drawPending = true;
        requestAnimationFrame(() => { drawPending = false; drawWaterfall(); });
    }

    // ---------------------------------------------------- DSP core
    const DSP = {
        fsAud: 31250,
        N: 1024,
        HOP: 512,
        ring: null, rd: 0, wr: 0,
        reA: null, imA: null,     // stage A spectrum / time workspace
        reB: null, imB: null,     // stage B
        tmRe: null, tmIm: null,   // stage B pristine copy for sideband mirror
        hRe: null, hIm: null,     // stage A -> rotated fresh (z_d)
        h2Re: null, h2Im: null,   // stage B history (previous z_d fresh)
        h2Valid: false,
        hARe: null, hAIm: null,   // stage B cache while switching modes
        fmOk: false,              // FM demod phase history valid
        fmPrevRe: 0, fmPrevIm: 0, // last rotated sample of the previous block
        fLpf: 0,                  // FM post-demod audio LPF state
        fmRms: 0,                 // smoothed CHANNEL carrier RMS (FM S-meter source)
        agcGain: 1,
        audAbs: 0,
    };
    const OUT = { buf: null, len: 0, rms: 0, peak: 0, prevIn: 0, prevOut: 0 };

    // The FFT itself lives in js/dsp.js (shared with the oscilloscope
    // spectrum analyzer); the tables are built once per DSP block size.
    let fftTables = null;
    function buildFftTables(N) {
        fftTables = MTDsp.buildFftTables(N);
    }
    function fftInPlace(re, im, N, inverse) {
        MTDsp.fftInPlace(re, im, N, fftTables, inverse);
    }

    function initDsp() {
        DSP.fsAud = fsHz() / 32;
        const N = DSP.N, HOP = DSP.HOP;
        DSP.reA = new Float32Array(N); DSP.imA = new Float32Array(N);
        DSP.reB = new Float32Array(N); DSP.imB = new Float32Array(N);
        DSP.tmRe = new Float32Array(N); DSP.tmIm = new Float32Array(N);
        DSP.hRe = new Float32Array(HOP); DSP.hIm = new Float32Array(HOP);
        DSP.h2Re = new Float32Array(HOP); DSP.h2Im = new Float32Array(HOP);
        DSP.hARe = new Float32Array(HOP); DSP.hAIm = new Float32Array(HOP);
        DSP.h2Valid = false;
        DSP.ring = new Float32Array(32768); DSP.rd = 0; DSP.wr = 0;
        DSP.agcGain = 1;
        DSP.audAbs = 0;
        DSP.fmOk = false; DSP.fLpf = 0;
        DSP.fmRms = 0;
        OUT.buf = new Float32Array(HOP); OUT.len = 0; OUT.rms = 0;
        OUT.peak = 0; OUT.prevIn = 0; OUT.prevOut = 0;
        buildFftTables(N);
        if (workletNode) workletNode.port.postMessage({ t: 'rate', v: DSP.fsAud });
        else if (sprocNode) { SP.base = DSP.fsAud / audioCtx.sampleRate; SP.rate = SP.base; SP.step = SP.base; }
    }

    // raw payload -> input ring. Fixed-width float scale (~+-1) keeps AGC,
    // S-meter and worklet pacing identical in both ADC modes.
    function onAudioSamples(payload, meta) {
        if (!MIX.on) S.parity = meta & 1;   // mixer keeps its browser-side parity
        const twelve = !!(meta & 2);
        const packed12 = twelve && !!(meta & 4);   // int8 wire format from 12-bit ADC
        S.effectiveBw = S.bwHz;
        if (!DSP.reA) return;
        const m = DSP.ring.length - 1;
        if (packed12) {
            // firmware packs int16/2048 samples into int8 with >>4; expand
            for (let i = 0; i < payload.length; i++) {
                const v = (payload[i] << 24) >> 24;    // sign-extend int8
                DSP.ring[DSP.wr & m] = (v * 16) / 2048;
                DSP.wr++;
            }
        } else if (twelve) {
            // firmware sends little-endian int16, +-2047 -> float/2048
            for (let i = 0; i + 1 < payload.length; i += 2) {
                let v = payload[i] | (payload[i + 1] << 8);
                v = (v << 16) >> 16;                 // sign-extend
                DSP.ring[DSP.wr & m] = v / 2048;
                DSP.wr++;
            }
        } else {
            // two's-complement int8 bytes -> sign-extend
            for (let i = 0; i < payload.length; i++) {
                const v = (payload[i] << 24) >> 24;  // -128..127
                DSP.ring[DSP.wr & m] = v / 128;
                DSP.wr++;
            }
        }
        dspProcess();
    }

    // Raised-cosine edge taper for frequency-domain masks (bin index k)
    function shapedW(k, lo, hi, tap) {
        if (k <= lo - tap || k >= hi + tap) return 0;
        let t = Math.min(1, (k - (lo - tap)) / tap, (hi + tap - k) / tap);
        if (t < 0) t = 0;
        return 0.5 - 0.5 * Math.cos(Math.PI * t);
    }

    function dspProcess() {
        if (!DSP.reA) return;
        const N = DSP.N, HOP = DSP.HOP, fsAud = DSP.fsAud, binH = fsAud / N;
        const m = DSP.ring.length - 1;
        const isAm = (S.mode === 'am');
        const TAP = 8;
        while (DSP.wr - DSP.rd >= HOP) {
            // ---- Overlap-save blocks: NO time window (a window is never undone
            // by frequency masking and would AM the output at 61 Hz).
            const aLo = Math.max(1, Math.floor((S.if0Hz - Math.max(S.bwHz, 1500) / 2) / binH));
            const aHi = Math.min(N / 2 - 1, Math.ceil((S.if0Hz + Math.max(S.bwHz, 1500) / 2) / binH));

            for (let i = 0; i < N; i++) {
                DSP.reA[i] = DSP.ring[(DSP.rd - HOP + i) & m];
                DSP.imA[i] = 0;
            }
            fftInPlace(DSP.reA, DSP.imA, N, false);
            // analytic + bandpass around IF0: positive bins only, smooth edges
            for (let k = 0; k < N; k++) {
                if (k >= 1 && k < N / 2) {
                    const w = shapedW(k, aLo, aHi, TAP) * 2;
                    DSP.reA[k] *= w; DSP.imA[k] *= w;
                } else { DSP.reA[k] = 0; DSP.imA[k] = 0; }
            }
            fftInPlace(DSP.reA, DSP.imA, N, true);

            if (isAm) {
                for (let i = HOP; i < N; i++) {
                    const r = DSP.reA[i], ii = DSP.imA[i];
                    emitAudio(Math.sqrt(r * r + ii * ii));
                }
            } else {
                for (let i = 0; i < HOP; i++) {
                    DSP.hRe[i] = DSP.reA[HOP + i];
                    DSP.hIm[i] = DSP.imA[HOP + i];
                }
                // ---- rotate z_an by e^{-j·2π fRot n/fs} -> carrier to 0 (+beat)
                const fRot = S.if0Hz + (S.mode === 'cw' ? -S.beatHz : 0);
                const th = 2 * Math.PI * fRot / fsAud;
                const ph0 = -(((DSP.audAbs % fsAud) * fRot % fsAud) / fsAud) * 2 * Math.PI;
                let c = Math.cos(ph0), s = Math.sin(ph0);
                const cr = Math.cos(th), sn = -Math.sin(th);
                let renorm = 0;
                for (let i = 0; i < HOP; i++) {
                    const r = DSP.hRe[i], ii = DSP.hIm[i];
                    const nr = r * c - ii * s;
                    const ni = r * s + ii * c;
                    DSP.hRe[i] = nr; DSP.hIm[i] = ni;
                    const tc = c * cr - s * sn, ts = c * sn + s * cr;
                    c = tc; s = ts;
                    if (++renorm >= 256) {
                        const nn = Math.hypot(c, s) || 1;
                        c /= nn; s /= nn; renorm = 0;
                    }
                }
                // ---- stage B: FFT of z_d block, one-sided sideband mask
                for (let i = 0; i < HOP; i++) {
                    DSP.reB[i] = DSP.h2Re[i]; DSP.imB[i] = DSP.h2Im[i];
                    DSP.reB[HOP + i] = DSP.hRe[i]; DSP.imB[HOP + i] = DSP.hIm[i];
                }
                if (S.mode === 'fm') {
                    // ---- FM: instantaneous-frequency demod on the rotated channel.
                    // w[n] = arg-derivative of the analytic channel at DC; freq
                    // = arg(w[n] * conj(w[n-1])) * fsAud/2pi. The carrier cluster
                    // is whole-band here in BOTH parities (mirrored zones only
                    // conjugate the phase -> negated audio amplitude), so like
                    // AM this path is parity-agnostic and skips the sideband FFT.
                    // Normalization: |dev| = bw/2 -> +-1.0 out (AGC handles the rest).
                    const rot = fsAud / (2 * Math.PI);
                    const sca = 2 / S.bwHz;
                    const lpfA = 1 - Math.exp(-2 * Math.PI * 3400 / fsAud); // ~3.4 kHz audio LPF (FM noise falls fast, voice <= 3k)
                    if (!DSP.fmOk) {                       // fresh tune/start: seed from itself
                        DSP.fmPrevRe = DSP.reB[HOP]; DSP.fmPrevIm = DSP.imB[HOP];
                        DSP.fmOk = true; DSP.fLpf = 0;
                    }
                    let pr = DSP.fmPrevRe, pi = DSP.fmPrevIm;
                    let chp = 0;                           // channel power for the S-meter
                    for (let i = HOP; i < N; i++) {
                        const vr = DSP.reB[i], vi = DSP.imB[i];
                        chp += vr * vr + vi * vi;
                        const dr = vr * pr + vi * pi;      // Re{ w[i] * conj(w[i-1]) }
                        const di = vr * pi - vi * pr;      // Im{ w[i] * conj(w[i-1]) }
                        pr = vr; pi = vi;
                        DSP.fLpf += lpfA * (Math.atan2(di, dr) - DSP.fLpf);
                        emitAudio(DSP.fLpf * rot * sca);
                    }
                    DSP.fmPrevRe = pr; DSP.fmPrevIm = pi;
                    {
                        // S-meter source: carrier amplitude of the analytic channel.
                        // Demod AUDIO RMS on FM tracks voice syllables and dominates
                        // on tuning noise (reads S9+20 while idle) — channel power is
                        // the real signal-strength measure and stays put during speech.
                        const r = Math.sqrt(chp / (N - HOP));
                        DSP.fmRms = DSP.fmRms ? DSP.fmRms * 0.95 + r * 0.05 : r;  // ~0.33 s
                    }
                } else {
                fftInPlace(DSP.reB, DSP.imB, N, false);
                const even = (S.parity === 0);
                let wantPos;
                if (S.mode === 'cw') wantPos = true;
                else wantPos = (S.mode === 'usb') ? even : !even;
                const bwHalf = S.bwHz / 2;
                const fCenter = (S.mode === 'cw') ? S.beatHz : 0;
                const bLo = Math.max(1, Math.floor((fCenter - bwHalf) / binH));
                const bHi = Math.min(N / 2 - 1, Math.ceil((fCenter + bwHalf) / binH));
                // pristine copy for mirror reads
                DSP.tmRe.set(DSP.reB); DSP.tmIm.set(DSP.imB);
                for (let k = 0; k < N; k++) {
                    let vr = 0, vi = 0;
                    if (k >= 1 && k < N / 2) {
                        const f = k * binH;
                        if (wantPos) {
                            if (f >= fCenter - bwHalf && f <= fCenter + bwHalf) {
                                const w = shapedW(k, bLo, bHi, TAP);
                                vr = DSP.tmRe[k] * w; vi = DSP.tmIm[k] * w;
                            }
                        } else {
                            // keep audio at -f: pull Z[N-k] (conjugated) into slot k
                            const j = N - k;
                            if (f >= fCenter - bwHalf && f <= fCenter + bwHalf) {
                                const w = shapedW(k, bLo, bHi, TAP);
                                vr = DSP.tmRe[j] * w; vi = -DSP.tmIm[j] * w;
                            }
                        }
                    }
                    DSP.reB[k] = vr; DSP.imB[k] = vi;
                }
                fftInPlace(DSP.reB, DSP.imB, N, true);
                for (let i = HOP; i < N; i++) emitAudio(DSP.reB[i]);
                }
            }

            // stage-B history = rotated fresh samples (SSB) or stage-A analytic (AM)
            if (isAm) {
                // on switch back to SSB, h2 is slight garbage for one block — ok
                for (let i = 0; i < HOP; i++) {
                    DSP.h2Re[i] = DSP.reA[HOP + i];
                    DSP.h2Im[i] = DSP.imA[HOP + i];
                }
            } else {
                for (let i = 0; i < HOP; i++) {
                    DSP.h2Re[i] = DSP.hRe[i];
                    DSP.h2Im[i] = DSP.hIm[i];
                }
            }
            DSP.h2Valid = true;
            DSP.audAbs += HOP;
            DSP.rd += HOP;
        }
    }

    // output: DC blocker + AGC + push to worklet
    function emitAudio(x) {
        const a = 0.992; // ~55 Hz HPF @31.25k
        const y = x - OUT.prevIn + a * OUT.prevOut;
        OUT.prevIn = x; OUT.prevOut = y;
        OUT.rms += y * y;
        const p = y < 0 ? -y : y;
        if (p > OUT.peak) OUT.peak = p;
        OUT.buf[OUT.len++] = y * DSP.agcGain;
        if (OUT.len >= OUT.buf.length) {
            const rms = Math.sqrt(OUT.rms / OUT.len) + 1e-7;
            // peak-aware target: never let gain*peak exceed ~0.8 (no clipping
            // on spiky content / pumped noise), rms target 0.45 for speech
            let gT = Math.min(0.45 / rms, 0.8 / (OUT.peak + 1e-6));
            if (gT > 24) gT = 24;
            if (gT < 0.02) gT = 0.02;
            DSP.agcGain += (gT - DSP.agcGain) * (gT < DSP.agcGain ? 0.9 : 0.08);
            OUT.rms = 0; OUT.len = 0; OUT.peak = 0;
            pushAudio(OUT.buf);
            OUT.buf = new Float32Array(DSP.HOP);
        }
    }

    // ---------------------------------------------------- audio output
    let audioCtx = null, workletNode = null, sprocNode = null;
    let audioRate = 1;                  // worklet playback-rate correction (1 = nominal)
    // ScriptProcessor fallback state (needed on file:// pages where Chrome
    // refuses to load blob-URL AudioWorklet module scripts)
    const SP = { ring: null, wr: 0, rd: 0, p: 0, step: 0, base: 0, rate: 0, vol: 0.7, prerolled: false, target: 4096, meter: 0, meterN: 0 };
    const WORKLET_SRC = `
    class SdrOutProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.ring = new Float32Array(32768);
        this.wr = 0; this.rd = 0;
        this.p = 0;
        this.base = 31250 / sampleRate;   // nominal read step
        this.step = this.base;
        this.rate = this.base;
        this.vol = 0.7;
        // Pre-roll: accumulate a buffer before playback starts. Without it the
        // read pointer (rd) instantly catches the write pointer (wr) because
        // production and consumption rates are identical -> constant silence.
        this.prerolled = false;
        this.target = 6144;               // ~196 ms: absorbs bursts of late USB packets
        this.meter = 0; this.meterN = 0;
        this.port.onmessage = (e) => {
          const d = e.data;
          if (d.t === 's') {
            const arr = d.d;
            for (let i = 0; i < arr.length; i++) this.ring[this.wr++ & 32767] = arr[i];
          } else if (d.t === 'v') { this.vol = d.v; }
          else if (d.t === 'rate') { this.base = d.v / sampleRate; this.step = this.base; }
        };
      }
      process(inputs, outputs) {
        const out = outputs[0][0];
        const lvl = this.wr - this.rd;
        if (!this.prerolled) {
          if (lvl < this.target) { out.fill(0); return true; }  // wait for buffer
          this.prerolled = true;
        }
        // Async pacing: the MCU at fs=1 MHz / 12-bit can deliver slightly
        // under 31250 samples/s (DDC barely keeps up). +-0.15% was too slow
        // to follow, so the ring emptied periodically -> re-buffer silence.
        // Allow +-8% with smoothing (~0.2 s) to track the real input rate.
        const err = Math.max(-1, Math.min(1, (lvl - this.target) / this.target));
        this.rate += (this.base * (1 + 0.08 * err) - this.rate) * 0.02;
        this.step = this.rate;
        let rms = 0;
        let hardUnderrun = false;
        for (let i = 0; i < out.length; i++) {
          this.p += this.step;
          while (this.p >= 1) { this.p -= 1; this.rd++; }
          if (this.rd > this.wr) { this.rd = this.wr; hardUnderrun = true; } // hard underrun
          const i0 = this.rd & 32767, i1 = (this.rd + 1) & 32767;
          let v;
          if (this.rd >= this.wr) v = 0;
          else v = this.ring[i0] + (this.ring[i1] - this.ring[i0]) * this.p;
          out[i] = v * this.vol;
          rms += v * v;
        }
        if (hardUnderrun) this.prerolled = false; // re-buffer only after empty drain
        this.meter += rms; this.meterN += out.length;
        if (this.meterN > 2048) {
          this.port.postMessage({ t: 'm', v: Math.sqrt(this.meter / this.meterN + 1e-12), r: this.rate / this.base });
          this.meter = 0; this.meterN = 0;
        }
        return true;
      }
    }
    registerProcessor('sdr-out', SdrOutProcessor);
    `;

    function pushAudio(f32) {
        if (workletNode) {
            workletNode.port.postMessage({ t: 's', d: f32 });
            return;
        }
        if (sprocNode) sprocPush(f32);
    }

    function sprocPush(f32) {
        const r = SP.ring;
        for (let i = 0; i < f32.length; i++) r[SP.wr++ & 32767] = f32[i];
    }

    // Same pacing algorithm as the worklet: preroll, +-0.15% async read rate,
    // hard-underrun re-buffer. Runs in the main thread at 2048-sample chunks.
    function sprocFill(out) {
        if (!SP.ring) { out.fill(0); return; }
        const lvl = SP.wr - SP.rd;
        if (!SP.prerolled) {
            if (lvl < SP.target) { out.fill(0); return; }
            SP.prerolled = true;
        }
        // Same wider pacing range as the worklet (see above).
        const err = Math.max(-1, Math.min(1, (lvl - SP.target) / SP.target));
        SP.rate += (SP.base * (1 + 0.08 * err) - SP.rate) * 0.05;
        SP.step = SP.rate;
        let rms = 0;
        let hard = false;
        for (let i = 0; i < out.length; i++) {
            SP.p += SP.step;
            while (SP.p >= 1) { SP.p -= 1; SP.rd++; }
            if (SP.rd > SP.wr) { SP.rd = SP.wr; hard = true; }
            let v = 0;
            if (SP.rd < SP.wr) {
                const i0 = SP.rd & 32767, i1 = (SP.rd + 1) & 32767;
                v = SP.ring[i0] + (SP.ring[i1] - SP.ring[i0]) * SP.p;
            }
            out[i] = v * SP.vol;
            rms += v * v;
        }
        if (hard) SP.prerolled = false;
        SP.meter += rms; SP.meterN += out.length;
        if (SP.meterN > 4096) {
            meterTick(Math.sqrt(SP.meter / SP.meterN + 1e-12));
            SP.meter = 0; SP.meterN = 0;
        }
    }

    async function ensureAudio() {
        if (audioCtx) return;
        audioCtx = new AudioContext({ latencyHint: 'interactive' });
        // file:// blocks blob: worklet modules in Chrome; a data: URL often
        // still works, so try both before falling back to the main-thread
        // ScriptProcessor (which is the source of the "half a second on /
        // half a second off" audio when opening the page as a local file).
        const blobUrl = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'text/javascript' }));
        const candidates = [blobUrl];
        try { candidates.push('data:application/javascript;base64,' + btoa(WORKLET_SRC)); } catch (e) { }
        let loaded = false;
        for (const url of candidates) {
            try {
                await audioCtx.audioWorklet.addModule(url);
                loaded = true;
                break;
            } catch (e) {
                console.warn('[SDR] AudioWorklet module load failed:', url.slice(0, 24), e && e.name);
            }
        }
        URL.revokeObjectURL(blobUrl);
        if (loaded) {
            try {
                workletNode = new AudioWorkletNode(audioCtx, 'sdr-out', {
                    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1]
                });
                workletNode.connect(audioCtx.destination);
                workletNode.port.postMessage({ t: 'v', v: S.volume });
                workletNode.port.postMessage({ t: 'rate', v: DSP.fsAud || (fsHz() / 32) });
                workletNode.port.onmessage = (e) => {
                    if (e.data.t === 'm') {
                        if (isFinite(e.data.r)) audioRate = e.data.r;
                        meterTick(e.data.v);
                    }
                };
            } catch (e) {
                console.warn('[SDR] AudioWorklet node failed:', e && e.name);
                workletNode = null;
            }
        }
        if (!workletNode) {
            console.warn('[SDR] AudioWorklet unavailable, using ScriptProcessor fallback');
            sprocNode = audioCtx.createScriptProcessor(1024, 0, 1);
            sprocNode.onaudioprocess = (ev) => sprocFill(ev.outputBuffer.getChannelData(0));
            sprocNode.connect(audioCtx.destination);
            SP.ring = new Float32Array(32768);
            SP.wr = 0; SP.rd = 0; SP.p = 0;
            SP.base = DSP.fsAud / audioCtx.sampleRate;
            SP.rate = SP.base;
            SP.step = SP.base;
            SP.vol = S.volume;
            SP.target = 4096;           // bigger headroom than the worklet (~131 ms)
            SP.prerolled = false;
        }
        await audioCtx.resume();
    }

    // ---------------------------------------------------- S-meter
    let smDb = -60;
    function updateSMeter(rms) {
        const db = 20 * Math.log10(rms * 2.5 + 1e-9);
        smDb = smDb * 0.7 + db * 0.3;
    }
    // FM: feed the meter from the channel carrier RMS, not the audio RMS —
    // audio RMS on FM swings with syllables and tuning noise, the carrier
    // level is what an S-meter should read.
    function updateSMeterFm() {
        const db = 20 * Math.log10(DSP.fmRms * 2.5 + 1e-9);
        smDb = smDb * 0.7 + db * 0.3;
    }
    const meterTick = (rms) => { if (S.mode === 'fm') updateSMeterFm(); else updateSMeter(rms); };
    setInterval(() => {
        const bar = document.getElementById('sdrSMeterBar');
        const txt = document.getElementById('sdrSMeterDb');
        if (!bar) return;
        const v = Math.max(0, Math.min(100, (smDb + 60) / 45 * 100));
        bar.style.width = v + '%';
        const s = smDb + 60;
        let word;
        if (s < 6) word = 'S1'; else if (s < 12) word = 'S2'; else if (s < 18) word = 'S3';
        else if (s < 24) word = 'S4'; else if (s < 30) word = 'S5'; else if (s < 36) word = 'S6';
        else if (s < 42) word = 'S7'; else if (s < 48) word = 'S8'; else word = 'S9' + (s < 54 ? '+' : '+20');
        if (txt) txt.textContent = word;
    }, 250);

    // ---------------------------------------------------- status
    setInterval(() => {
        const el = document.getElementById('sdrStatus');
        if (!el) return;
        if (!S.running) { el.textContent = 'Stop'; return; }
        const sink = workletNode ? 'AW' : (sprocNode ? 'SP (file://? use localhost!)' : '--');
        const half = fsHz() / 2;
        let win;
        if (MIX.on) {
            const b = mixBounds();
            const ad = Math.abs(mixDelta(S.listenHz));
            const gap = (ad < b.dLow || ad > b.dHigh) ? 'GAP·' : '';
            const base = mixWinBase();        // screen-ascending window left edge
            let head = 'MIX';
            if (MIX.loMode === 'aligned') {
                // Direct-only windows on the fs/2 anchor grid (LO = j*fs/4).
                // In the narrow dead slivers the channel IF is unusable.
                head = MIX.gap ? 'ALG GAP' : 'ALG';
            }
            win = `${gap}${head} ${(base / 1e6).toFixed(3)}–${((base + half) / 1e6).toFixed(3)}M · LO ${((MIX.loActual || MIX.loReal) / 1e6).toFixed(4)}M PB5`;
        } else {
            const z0 = Math.floor(S.listenHz / half) * half;
            win = `win ${(z0 / 1e6).toFixed(1)}–${((z0 + half) / 1e6).toFixed(1)}M ${S.parity ? 'MIR' : 'DIR'}`;
        }
        el.textContent =
            `fs ${S.fsKHz} kHz · ADC ${S.adcBits}b · water ${stats.wf}@${S.wfFps}fps · audio pkt ${stats.aud} ${sink} rate ${audioRate.toFixed(3)} · ${win} · gaps ${stats.gaps}`;
    }, 1000);

    // ---------------------------------------------------- WebUSB control
    function u32(x) {
        return new Uint8Array([x & 0xFF, (x >> 8) & 0xFF, (x >> 16) & 0xFF, (x >>> 24) & 0xFF]);
    }

    function startPayload() {
        // SDR mixer removed: bit3 (reserve 12 KB for the sigma-delta LO ring)
        // is never requested; the firmware always uses the full capture ring.
        // const modeBits = MIX.on ? 0x08 : 0;
        const modeBits = 0;
        return new Uint8Array([S.fsKHz & 0xFF, (S.fsKHz >> 8) & 0xFF, S.wfFps, S.pinIdx, S.adcBits, modeBits]);
    }
    function tunePayload(hz) {
        const b = new Uint8Array(6);
        const f = Math.round(hz);
        b[0] = f & 0xFF; b[1] = (f >> 8) & 0xFF; b[2] = (f >> 16) & 0xFF; b[3] = (f >>> 24) & 0xFF;
        b[4] = S.if0Hz & 0xFF; b[5] = (S.if0Hz >> 8) & 0xFF;
        return b;
    }

    async function sdrStart() {
        if (!microTester.device) {
            const ok = await microTester.connect();
            if (!ok || !microTester.device) { alert('Connect device first!'); return; }
        }
        // The oscilloscope and the SDR share ADC1 / DMA2_Stream0 / TIM2 and
        // the 48 KB RAM pool - they can never run together. The firmware
        // stops the scope when the SDR starts; stopping it here as well keeps
        // the scope panel from showing a dead capture as running.
        if (window.oscState && window.oscState.running && typeof window.stopOsc === 'function') {
            window.stopOsc();
        }
        const fsSel = document.getElementById('cfgSdrFs');
        const fpsSel = document.getElementById('cfgSdrFps');
        const pinSel = document.getElementById('cfgSdrPin');
        const bitsSel = document.getElementById('cfgSdrBits');
        if (fsSel) S.fsKHz = parseInt(fsSel.value, 10) || 1000;
        if (fpsSel) S.wfFps = parseInt(fpsSel.value, 10) || 10;
        if (pinSel) S.pinIdx = parseInt(pinSel.value, 10) || 0;
        if (bitsSel) S.adcBits = parseInt(bitsSel.value, 10) === 12 ? 12 : 8;
        // 12-bit at fs 1000k saturates the F401 (measured ddc 750 + usb 179 +
        // wf 74 ~= 1003 ms/s). Cap the on-MCU waterfall FFT rate AFTER the
        // bits selector is read, so the DDC keeps up with the ADC.
        if (S.adcBits === 12 && S.fsKHz >= 1000) S.wfFps = Math.min(S.wfFps, 3);
        persist();
        stats.wf = 0; stats.aud = 0; stats.gaps = 0;
        stats.wfSeq = null; stats.audSeq = null;
        pkReset();
        if (MIX.on) {
            const r = mixRetune(true);         // park the channel on the grid / mid-window
            S.parity = foldParity(S.listenHz); // mixer windows are always direct (0)
            tuneZone = 0;
        } else {
            S.parity = foldParity(S.listenHz);
            tuneZone = Math.floor(S.listenHz / (fsHz() / 2));
        }
        resetWaterfall();
        initDsp();
        // NOTE: sdr_rx_start stops every other lane (pwm_gen, the sigma-delta
        // DAC included -- capture mux discipline), so the sequence must be:
        // SDR first, then the sigma-delta sine LO, then the tune with the
        // mixer pseudo frequency.
        await microTester.sendCommand(CMD_SDR_START, startPayload());
        S.running = true;
        if (MIX.on) {
            // sdr_rx_start stops the DAC lane, so any previous LO is gone: force
            // a fresh sine start / reply even if the parked frequency is unchanged
            MIX.loRunning = false;
            MIX.loRunningFreq = 0;
            mixLoStart();
        }
        await microTester.sendCommand(CMD_SDR_TUNE, tunePayload(MIX.on ? mixPseudo() : S.listenHz));
        try { await ensureAudio(); } catch (e) { console.error('[SDR] audio init failed', e); }
        updateUi();
    }

    async function sdrStop() {
        await microTester.sendCommand(CMD_SDR_STOP);
        if (MIX.loOwned) mixLoStop();          // release the LO the mixer started
        S.running = false;
        tuneZone = -1;
        if (audioCtx) {
            try { await audioCtx.close(); } catch (e) { }
            audioCtx = null; workletNode = null; sprocNode = null;
        }
        updateUi();
    }

    let tuneTimer = null;
    let tuneZone = -1;              // Nyquist zone the waterfall history belongs to
    let zoneFlashT = 0;

    // fresh waterfall for a new RF window: the rows are the raw IF spectrum,
    // which is meaningless under the ruler of a different zone
    function resetWaterfall() {
        wfRows.length = 0;
        wfAcc = 0;
        pkReset();
        wfDirty = true;
        if (wfCtx && wfW > 0) {
            wfCtx.setTransform(1, 0, 0, 1, 0, 0);
            wfCtx.fillStyle = '#05070f';
            wfCtx.fillRect(0, 0, wfW, wfH);
        }
        zoneFlashT = performance.now();
        drawWfOverlay();
        setTimeout(drawWfOverlay, 1100);        // clear the flash banner
    }

    function setListen(hz) {
        S.listenHz = Math.max(500, Math.min(60000000, Math.round(hz)));
        // parity must be CURRENT immediately: it drives the demod side mask,
        // the ruler and the zone-cross reset — a 200 ms stale window is what
        // makes the picture look "off by half a zone" while wheeling fast
        S.parity = foldParity(S.listenHz);
        const inp = document.getElementById('sdrListenMHz');
        if (inp && document.activeElement !== inp) inp.value = (S.listenHz / 1e6).toFixed(4);
        persist();
        drawWfOverlay();                     // instant bracket move (no packet wait)
        if (S.running) {
            clearTimeout(tuneTimer);
            tuneTimer = setTimeout(() => {
                if (MIX.on) {
                    // window edge or hole? -> derive a new LO from the tuned
                    // frequency (the window then starts at the new 2*LO and
                    // the ruler/labels move with it); in-window retunes keep
                    // the waterfall history
                    const r = mixRetune(false);
                    if (r) {
                        mixLoStart();
                        S.parity = foldParity(S.listenHz);
                        // LO changed -> the whole RF window moved: rows of the
                        // old window mean other frequencies now, keep nothing
                        resetWaterfall();
                    }
                    // tune = pure NCO retune with the physical IF
                    microTester.sendCommand(CMD_SDR_TUNE, tunePayload(mixPseudo()));
                    updateMixLabels();
                    drawWfOverlay();
                    return;
                }
                // crossing a Nyquist zone re-labels every bin -> drop the
                // stale waterfall history, it belongs to the old RF window
                const z = Math.floor(S.listenHz / (fsHz() / 2));
                if (z !== tuneZone) {
                    tuneZone = z;
                    resetWaterfall();
                }
                microTester.sendCommand(CMD_SDR_TUNE, tunePayload(S.listenHz));
            }, 200);
        }
    }

    function updateUi() {
        const bStart = document.getElementById('btnSdrStart');
        const bStop = document.getElementById('btnSdrStop');
        if (bStart) bStart.disabled = S.running;
        if (bStop) bStop.disabled = !S.running;
        // sidebar green dot
        const dot = document.getElementById('sdrIndicator');
        if (dot) dot.classList.toggle('active', !!S.running);
    }

    // FM uses a different bandwidth set (whole RF channel width, not audio BW).
    // The two sets are disjoint (SSB max 6000, FM entries 2500/5000/10000).
    function syncBwOptions() {
        const sel = document.getElementById('cfgSdrBw');
        if (!sel) return;
        const isFm = (S.mode === 'fm');
        const list = isFm
            ? [[2500, '2.5 kHz (NBFM)'], [5000, '5 kHz'], [10000, '10 kHz (FM wide)']]
            : [[500, '500 Hz'], [1800, '1.8 kHz'], [2400, '2.4 kHz'], [2800, '2.8 kHz'], [3600, '3.6 kHz'], [6000, '6 kHz (AM)']];
        sel.innerHTML = '';
        for (const v of list) {
            const o = document.createElement('option');
            o.value = String(v[0]); o.textContent = v[1];
            if (v[0] === S.bwHz) o.selected = true;
            sel.appendChild(o);
        }
        if (sel.selectedIndex < 0) {         // current width not in this set
            S.bwHz = isFm ? S.fmBw : S.ssbBw;
            sel.value = String(S.bwHz);
        }
    }


    // ---------------------------------------------------- UI wiring
    document.addEventListener('DOMContentLoaded', () => {
        setupCanvases();
        updateUi();
        // Canvas internal size follows CSS layout (HiDPI-crisp). Hidden panels
        // report zero size, so re-init whenever the element gets resized/shown.
        const wfEl = document.getElementById('sdrWf');
        if (wfEl) {
            if ('ResizeObserver' in window) {
                try { new ResizeObserver(() => setupCanvases()).observe(wfEl); } catch (e) { }
            }
            window.addEventListener('resize', () => setupCanvases());
        }
        microTester.addDataListener((data) => framer.push(data));

        // USB unplug: stop the receiver, close audio, clear the green dot.
        // sendCommand is a no-op without the device, so sdrStop is safe here.
        if (microTester.addDisconnectListener) {
            microTester.addDisconnectListener(() => { if (S.running) sdrStop(); });
        }

        const bStart = document.getElementById('btnSdrStart');
        const bStop = document.getElementById('btnSdrStop');
        if (bStart) bStart.addEventListener('click', sdrStart);
        if (bStop) bStop.addEventListener('click', sdrStop);

        const listenInp = document.getElementById('sdrListenMHz');
        if (listenInp) {
            listenInp.value = (S.listenHz / 1e6).toFixed(4);
            listenInp.addEventListener('change', () => {
                const v = parseFloat(listenInp.value);
                if (!isNaN(v) && v > 0) setListen(v * 1e6);
            });
        }

        const bandSel = document.getElementById('cfgSdrBand');
        if (bandSel) {
            bandSel.addEventListener('change', () => {
                const v = parseFloat(bandSel.value);
                if (v > 0) { setListen(v * 1e6); bandSel.selectedIndex = 0; }
            });
        }

        const modeSel = document.getElementById('cfgSdrMode');
        if (modeSel) {
            modeSel.value = S.mode;
            modeSel.addEventListener('change', () => {
                S.mode = modeSel.value;
                // bandwidth option sets for SSB/AM (audio filters, up to 6 kHz)
                // and FM (whole-channel RF width, 2.5/5/10 kHz) are disjoint ->
                // the width tells which group the CURRENT S.bwHz belongs to;
                // each group keeps its own last choice across switches.
                const wasFm = (S.bwHz === 2500 || S.bwHz === 5000 || S.bwHz === 10000);
                if (S.mode === 'fm') {
                    if (!wasFm) S.ssbBw = S.bwHz;
                    S.bwHz = S.fmBw;
                } else {
                    if (wasFm) S.bwHz = S.ssbBw;
                }
                syncBwOptions();
                persist();
                drawWfOverlay();
            });
        }

        // sample-rate select: remember the choice, keep the RF span label
        // honest (span = fs/2); 1500 kHz also halves the mixer's blind gaps
        const fsSel = document.getElementById('cfgSdrFs');
        const spanLbl = document.getElementById('sdrSpanLbl');
        function applyFsUi() {
            if (fsSel) fsSel.value = String(S.fsKHz);
            if (spanLbl) spanLbl.textContent = String(S.fsKHz / 2);
        }
        if (fsSel) {
            fsSel.addEventListener('change', () => {
                S.fsKHz = parseInt(fsSel.value, 10) || 1000;
                applyFsUi();
                persist();
            });
        }
        applyFsUi();
        const bwSel = document.getElementById('cfgSdrBw');
        if (bwSel) {
            bwSel.addEventListener('change', () => {
                S.bwHz = parseInt(bwSel.value, 10) || S.bwHz;
                if (S.mode === 'fm') S.fmBw = S.bwHz;
                persist();
                drawWfOverlay();              // resize bracket instantly
            });
        }
        syncBwOptions();

        const pinSel = document.getElementById('cfgSdrPin');
        if (pinSel) pinSel.value = String(S.pinIdx);

        // ---- Polyakov external-mixer selector ------------------------------
        const mixSel = document.getElementById('sdrMixMode');
        const mixModeSel = document.getElementById('sdrMixLoMode');
        const mixLoInp = document.getElementById('sdrMixLoMhz');
        const mixModeField = document.getElementById('sdrMixModeField');
        const mixManualField = document.getElementById('sdrMixManualField');
        const mixField = document.getElementById('sdrMixLoField');
        // (re)drive the LO after a mode change while the SDR runs:
        // park by the new rules, restart the sigma-delta sine LO, retune the
        // NCO to the physical IF. Called after mixRetune() reported a move
        // (0 = nothing moved; the caller checks that).
        function mixRedrive() {
            mixLoStart();
            S.parity = foldParity(S.listenHz);
            microTester.sendCommand(CMD_SDR_TUNE, tunePayload(mixPseudo()));
        }
        function applyMixUi() {
            if (mixField) mixField.style.display = MIX.on ? '' : 'none';
            if (mixModeField) mixModeField.style.display = MIX.on ? '' : 'none';
            if (mixManualField) mixManualField.style.display = (MIX.on && MIX.loMode === 'manual') ? '' : 'none';
            if (mixModeSel) mixModeSel.value = MIX.loMode;
            if (mixLoInp) mixLoInp.value = (MIX.loActual || MIX.loReal) > 0 ? ((MIX.loActual || MIX.loReal) / 1e6).toFixed(5) : '';
            updateMixLabels();
        }
        if (mixModeSel) {
            mixModeSel.addEventListener('change', () => {
                const prev = MIX.loMode;
                MIX.loMode = mixModeSel.value;
                persist();
                applyMixUi();
                if (S.running && MIX.on && MIX.loMode !== prev) {
                    // re-park by the new mode's rules (Manual keeps its LO)
                    const r = mixRetune(true);
                    if (r) mixRedrive(); else S.parity = foldParity(S.listenHz);
                    // window semantics changed with the mode -> the columns
                    // mean other RF now; keep the history only for the
                    // Manual switch that kept the same LO
                    if (r !== 0 || MIX.loMode !== 'manual') resetWaterfall();
                    drawWfOverlay();
                }
            });
        }
        if (mixLoInp) {
            mixLoInp.addEventListener('change', () => {
                if (!MIX.on || MIX.loMode !== 'manual') { applyMixUi(); return; }
                const ok = applyManualLo(mixLoInp.value);
                applyMixUi();                           // shows the accepted value
                if (ok && S.running) {
                    mixLoStart();                       // sine LO at the new value
                    S.parity = foldParity(S.listenHz);
                    // the NCO now tunes the residual offset for the new LO
                    microTester.sendCommand(CMD_SDR_TUNE, tunePayload(mixPseudo()));
                    resetWaterfall();                   // the window just moved
                    drawWfOverlay();
                }
            });
        }
        if (mixSel) {
            mixSel.value = MIX.on ? '1' : '0';
            mixSel.addEventListener('change', async () => {
                MIX.on = false; // SDR mixer removed; selector is gone from the UI
                persist();
                applyMixUi();
                if (S.running) {
                    // The firmware layout depends on the mixer flag (it reserves
                    // the LO ring at the start of the shared pool), so apply a
                    // mid-run change by restarting the stream; sdrStart() then
                    // parks the LO / tunes with the new mode.
                    await sdrStop();
                    await sdrStart();
                }
            });
        }
        applyMixUi();

        const volInp = document.getElementById('sdrVolume');
        if (volInp) {
            volInp.value = S.volume;
            volInp.addEventListener('input', () => {
                S.volume = parseFloat(volInp.value);
                if (workletNode) workletNode.port.postMessage({ t: 'v', v: S.volume });
                else if (sprocNode) SP.vol = S.volume;
                persist();
            });
        }

        const wfGainInp = document.getElementById('sdrWfGain');
        if (wfGainInp) {
            wfGainInp.addEventListener('input', () => {
                S.waterGainDb = parseFloat(wfGainInp.value);
                wfDirty = true;
            });
        }

        // click spectrum/waterfall to tune
        ['sdrSpectrum', 'sdrWf'].forEach(id => {
            const cv = document.getElementById(id);
            if (!cv) return;
            cv.addEventListener('click', (ev) => {
                if (!S.running) return;
                const r = cv.getBoundingClientRect();
                // screen column -> raw IF bin (undo the zone mirror)
                const sc = Math.round((ev.clientX - r.left) / r.width * (WF_BINS - 1));
                if (sc < 0 || sc >= WF_BINS) return;
                const rf = rfFromBin(rawBinOfScreenCol(sc));
                if (rf !== null) setListen(rf);
            });

            // mouse wheel over the graphs:
            //   plain wheel   -> tune +-10 kHz (clamped 0..30 MHz)
            //   Shift + wheel -> waterfall gain +-1 dB (picture up/down over noise)
            cv.addEventListener('wheel', (ev) => {
                ev.preventDefault();
                const dir = ev.deltaY < 0 ? 1 : -1;
                if (ev.shiftKey) {
                    S.waterGainDb = Math.max(-40, Math.min(30, S.waterGainDb + dir));
                    const s = document.getElementById('sdrWfGain');
                    if (s) s.value = S.waterGainDb;
                    wfDirty = true;
                } else {
                    const f = Math.max(0, Math.min(30e6, S.listenHz + dir * 10000));
                    setListen(Math.round(f / 5000) * 5000);
                }
            }, { passive: false });
        });

        // Start button stays clickable even without a device: the click opens
        // the USB picker and starts the mode right after (FR-sweep UX).
        setInterval(() => { if (S.running) scheduleDraw(); }, 110);
    });

    window.MicroSdr = { start: sdrStart, stop: sdrStop, setListen, state: S };
})();
