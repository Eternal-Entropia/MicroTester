// ============================================================
// [Signal Generator] — вкладка "Signal Generator" (панель #panel-pwmdac)
// 2nd-Order Sigma-Delta DAC waveform output on PB5 @ 42 MHz SPI+DMA
// (sine / saw / triangle / square / DC / noise).
// (ранее файл назывался pwmdac.js — переименован для ясности; старые
//  дубликаты siggen.js и pwmdac.js удалены как мёртвый код)
// ============================================================

// DAC & 2nd-Order Sigma-Delta (Σ-Δ) DAC Controller for MicroTester (42 MHz SPI+DMA)

document.addEventListener('DOMContentLoaded', () => {
    // --- UI Elements ---
    const cfgPwmDacWaveform = document.getElementById('cfgPwmDacWaveform');
    const cfgPwmDacFreq = document.getElementById('cfgPwmDacFreq');
    const cfgPwmDacFreqRange = document.getElementById('cfgPwmDacFreqRange');
    const cfgPwmDacDuty = document.getElementById('cfgPwmDacDuty');
    const cfgPwmDacDutyRange = document.getElementById('cfgPwmDacDutyRange');
    const cfgPwmDacPin = document.getElementById('cfgPwmDacPin');
    const cfgSdAmplitude = document.getElementById('cfgSdAmplitude');
    const lblSdAmplitude = document.getElementById('lblSdAmplitude');
    const cfgSdOrder = document.getElementById('cfgSdOrder');
    // Noise colours are selected directly in the waveform dropdown.
    const NOISE_MODES = {
        'sd_noise': 'white',
        'sd_noise_pink': 'pink',
        'sd_noise_brown': 'brown',
        'sd_noise_blue': 'blue',
        'sd_noise_violet': 'violet'
    };
    function isNoiseMode(mode) {
        return Object.prototype.hasOwnProperty.call(NOISE_MODES, mode);
    }
    function noiseColorOfMode(mode) {
        return NOISE_MODES[mode] || 'white';
    }

    function getSdAmplitude() {
        let a = (parseInt(cfgSdAmplitude && cfgSdAmplitude.value, 10) || 75) / 100;
        const order = parseInt(cfgSdOrder && cfgSdOrder.value, 10) || 2;
        if (order === 3) a = Math.min(a, 0.50); // 3rd order 1-bit is unstable above ~0.5
        if (order === 1) a = Math.min(a, 0.80);
        return Math.max(0.05, Math.min(0.85, a));
    }
    function getSdOrder() {
        return Math.max(1, Math.min(3, parseInt(cfgSdOrder && cfgSdOrder.value, 10) || 2));
    }
    function updateSdModLabel() {
        if (!lblSdAmplitude) return;
        const a = getSdAmplitude();
        const forced = (getSdOrder() === 3 && (parseInt(cfgSdAmplitude && cfgSdAmplitude.value, 10) || 75) > 50);
        lblSdAmplitude.innerText = `${Math.round(a * 100)} % (${a.toFixed(2)} FS)${forced ? ' — capped for 3rd order' : ''}`;
    }

    const btnPwmDacStart = document.getElementById('btnPwmDacStart');
    const btnPwmDacStop = document.getElementById('btnPwmDacStop');

    // Display Elements
    const lblPwmDacPeriod = document.getElementById('lblPwmDacPeriod');
    const lblPwmDacTHigh = document.getElementById('lblPwmDacTHigh');
    const lblPwmDacTLow = document.getElementById('lblPwmDacTLow');
    const lblPwmDacResolution = document.getElementById('lblPwmDacResolution');
    const lblPwmDacStepPrecision = document.getElementById('lblPwmDacStepPrecision');
    const lblPwmDacStatus = document.getElementById('lblPwmDacStatus');
    const pwmDacIndicator = document.getElementById('pwmDacIndicator');
    const canvas = document.getElementById('pwmDacWaveCanvas');
    const cfgShowLevelLabels = document.getElementById('cfgShowLevelLabels');

    const showLevelLabels = () => !cfgShowLevelLabels || cfgShowLevelLabels.checked;

    let isRunning = false;

    // --- Enable/Disable Buttons based on Running state ---
    // Start stays clickable while disconnected: clicking it opens the WebUSB
    // device picker (same UX as the oscilloscope / voltmeter tabs).
    const syncRunButtons = () => {
        if (btnPwmDacStart) btnPwmDacStart.disabled = isRunning;
        if (btnPwmDacStop) btnPwmDacStop.disabled = !isRunning;
    };
    syncRunButtons();
    setInterval(syncRunButtons, 500);

    // --- Helper: Format Time Units ---
    function formatTime(seconds) {
        if (seconds < 1e-6) return (seconds * 1e9).toFixed(1) + ' ns';
        if (seconds < 1e-3) return (seconds * 1e6).toFixed(2) + ' µs';
        if (seconds < 1) return (seconds * 1e3).toFixed(2) + ' ms';
        return seconds.toFixed(3) + ' s';
    }

    // --- Helper: Format Frequency Units ---
    function formatFreq(hz) {
        if (hz >= 1e6) return (hz / 1e6).toFixed(3) + ' MHz';
        if (hz >= 1e3) return (hz / 1e3).toFixed(2) + ' kHz';
        return hz.toFixed(0) + ' Hz';
    }

    // --- Noise random helpers (deterministic per index for reproducible bitstream) ---
    function sdPrng(n) {
        let x = (Math.imul(n, 2654435761) ^ 0x9E3779B9) >>> 0;
        x ^= x >>> 13; x = Math.imul(x, 0x5bd1e995); x ^= x >>> 15;
        return (x >>> 0) / 4294967296; // [0,1)
    }
    function sdNoiseStepIndex(i, freqHz) {
        const hold = Math.max(1, Math.round(42000000 / Math.max(1, freqHz)));
        return Math.floor(i / hold);
    }
    function sdNoiseVal(n) {
        return sdPrng(n) * 2 - 1; // [-1,1]
    }

    // Coloured noise, generated deterministically from the bit index so the
    // pre-roll / fixed-point iteration always sees the exact same sequence.
    function buildColouredNoise(nSamples, freqHz, color, bitRate) {
        const out = new Float32Array(nSamples);
        const hold = Math.max(1, Math.round((bitRate || 42000000) / Math.max(1, freqHz)));
        const whiteAt = (i) => sdPrng(Math.floor(i / hold)) * 2 - 1;

        // Pink: Paul Kellet's 1/f approximation (7 one-pole sections).
        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
        // Brown: leaky integrator; Blue/Violet: first/second difference.
        let brown = 0, dc = 0, prevW = 0, prevPrevW = 0;

        for (let i = 0; i < nSamples; i++) {
            const w = whiteAt(i);
            let v;
            switch (color) {
                case 'pink': {
                    b0 = 0.99886 * b0 + w * 0.0555179;
                    b1 = 0.99332 * b1 + w * 0.0750759;
                    b2 = 0.96900 * b2 + w * 0.1538520;
                    b3 = 0.86650 * b3 + w * 0.3104856;
                    b4 = 0.55000 * b4 + w * 0.5329522;
                    b5 = -0.7616 * b5 - w * 0.0168980;
                    v = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
                    b6 = w * 0.115926;
                    break;
                }
                case 'brown':
                    brown = (brown + 0.02 * w) / 1.02;
                    v = brown * 3.5;
                    break;
                case 'blue':
                    v = w - prevW;
                    break;
                case 'violet':
                    v = w - 2 * prevW + prevPrevW;
                    break;
                case 'white':
                default:
                    v = w;
                    break;
            }
            prevPrevW = prevW;
            prevW = w;
            // Remove the slow DC drift of integrated colours.
            if (color === 'brown' || color === 'pink') {
                dc += (v - dc) * 0.001;
                v -= dc;
            }
            out[i] = v;
        }

        // Normalise to a common peak so the amplitude slider behaves the same
        // for every colour.
        let peak = 0;
        for (let i = 0; i < nSamples; i++) {
            const a = Math.abs(out[i]);
            if (a > peak) peak = a;
        }
        if (peak > 0) {
            const k = 0.95 / peak;
            for (let i = 0; i < nSamples; i++) out[i] *= k;
        }
        return out;
    }

    function getSdMaxBytes() {
        const isOscActive = !!(window.oscState && window.oscState.running);
        return isOscActive ? 16384 : 53248;
    }

    // --- 2nd-Order Sigma-Delta (Σ-Δ) Modulator Bitstream Generator ---
    function pickSdParams(freqHz) {
        // Choose the highest SPI bitrate whose full cycle fits the buffer:
        // 52 KB (425,984 bits) when osc is stopped, 16 KB (131,072 bits) when osc is running.
        const maxBytes = getSdMaxBytes();
        const MAX_BITS = maxBytes * 8;
        let exp = 7;
        for (let e = 0; e <= 7; e++) {
            const br = MT_PCLK2_HZ / Math.pow(2, e + 1);
            if (br <= MAX_BITS * Math.max(1, freqHz)) { exp = e; break; }
        }
        const bitRate = MT_PCLK2_HZ / Math.pow(2, exp + 1);
        const minFreq = bitRate / MAX_BITS;
        const actual = (freqHz < minFreq) ? minFreq : freqHz;
        return { prescalerExp: exp, bitRate, minFreq, actual };
    }

    // An SPI buffer of `bytes` bytes holds `bytes*8` bits and repeats forever.
    // To be click-free it must contain an integer number of waveform cycles:
    //     f_actual = bitRate * cycles / (bytes * 8)
    // The old code stopped at the first candidate with < 0.1 bit rounding error
    // and rounded cycles to whole bits, which left up to ~10 Hz error near 1 MHz
    // (and worse close to simple fractions of the bit rate). Search every
    // buffer length instead and pick the pair with the smallest frequency error.
    function findBestSdPeriod(targetFreq, bitRate, maxBytes) {
        let best = null;
        for (let bytes = maxBytes; bytes >= 1; bytes--) {
            const totalBits = bytes * 8;
            const cycles = Math.round(totalBits * targetFreq / bitRate);
            if (cycles < 1) continue;
            const actualFreq = bitRate * cycles / totalBits;
            const err = Math.abs(actualFreq - targetFreq);
            if (!best || err < best.err - 1e-12) {
                best = { numBytes: bytes, numCycles: cycles, actualFreq, err };
                if (err === 0) break; // largest exact buffer already reached
            }
        }
        return best;
    }

    function generateSigmaDeltaBitstream(mode, freqHz, dutyPct = 50, amplitude = 0.75, order = 2, noiseColor = 'white') {
        const { prescalerExp, bitRate, actual: targetFreq } = pickSdParams(freqHz);
        const SPI_FREQ = bitRate; // chosen SPI bit rate
        const MAX_BYTES = getSdMaxBytes();   // 52 KB buffer alone or 16 KB in dual mode
        const MAX_BITS = MAX_BYTES * 8;

        let numBytes, numCycles, actualFreq;
        if (isNoiseMode(mode)) {
            // Noise is not periodic in the waveform sense: always fill the whole
            // buffer so the random sequence repeats as rarely as possible.
            numBytes = MAX_BYTES;
            numCycles = Math.max(1, Math.round(MAX_BITS * targetFreq / SPI_FREQ));
            actualFreq = SPI_FREQ * numCycles / (numBytes * 8);
        } else {
            const period = findBestSdPeriod(targetFreq, SPI_FREQ, MAX_BYTES);
            numBytes = period.numBytes;
            numCycles = period.numCycles;
            actualFreq = period.actualFreq;
        }

        let totalBits = numBytes * 8;
        const buffer = new Uint8Array(numBytes);
        const noiseBuf = isNoiseMode(mode)
            ? buildColouredNoise(totalBits, freqHz, noiseColor, bitRate)
            : null;

        // The buffer already contains an INTEGER number of waveform cycles
        // (numCycles above), so the ideal waveform phase at the end equals the
        // phase at the start. The remaining source of a click at the DMA wrap
        // is the sigma-delta modulator state: integrators/y_prev must repeat.
        // Same amplitude for pre-roll and recording, then iterate to a fixed
        // point of the modulator state (like the firmware's exact sine path).
        const SD_AMP = Math.max(0.05, Math.min(0.85, amplitude));
        const SD_ORDER = Math.max(1, Math.min(3, order | 0));
        const clampIntegrator = (v) => Math.max(-8.0, Math.min(8.0, v)); // runaway guard

        function waveValue(i) {
            if (isNoiseMode(mode)) return noiseBuf ? noiseBuf[i] : sdNoiseVal(sdNoiseStepIndex(i, freqHz)) * 0.6;
            const phase = (i / totalBits) * numCycles;
            const normPhase = phase % 1.0;
            switch (mode) {
                case 'sd_sine': return Math.sin(2 * Math.PI * normPhase);
                case 'sd_saw': return 2.0 * normPhase - 1.0;
                case 'sd_tri': return (normPhase < 0.5) ? (4.0 * normPhase - 1.0) : (3.0 - 4.0 * normPhase);
                case 'sd_square': return (normPhase < (dutyPct / 100.0)) ? 1.0 : -1.0;
                case 'sd_dc': return (dutyPct / 100.0) * 2.0 - 1.0;
                default: return Math.sin(2 * Math.PI * normPhase);
            }
        }

        function runPass(st, record) {
            let i1 = st.i1, i2 = st.i2, i3 = st.i3, yp = st.yp;
            if (record) buffer.fill(0);
            for (let i = 0; i < totalBits; i++) {
                const x = waveValue(i) * SD_AMP;
                i1 = clampIntegrator(i1 + x - yp);
                let s = i1;
                if (SD_ORDER >= 2) {
                    i2 = clampIntegrator(i2 + i1 - yp);
                    s = i2;
                }
                if (SD_ORDER >= 3) {
                    i3 = clampIntegrator(i3 + i2 - yp);
                    s = i3;
                }
                const bit = (s >= 0) ? 1 : 0;
                yp = bit ? 1.0 : -1.0;
                if (record && bit) buffer[i >> 3] |= (1 << (7 - (i & 7))); // MSB first
            }
            return { i1, i2, i3, yp };
        }

        // Pre-roll with the production amplitude, then iterate to a fixed point
        // so the modulator state at the DMA wrap matches the start.
        let sdState = runPass({ i1: 0, i2: 0, i3: 0, yp: 0 }, false);
        for (let iter = 0; iter < 6; iter++) {
            const next = runPass(sdState, true); // (re)record the whole buffer
            const delta = Math.abs(next.i1 - sdState.i1) + Math.abs(next.i2 - sdState.i2)
                + Math.abs(next.i3 - sdState.i3) + (next.yp === sdState.yp ? 0 : 2);
            sdState = next;
            if (delta < 1e-3) break; // start state == end state -> seamless wrap
        }

        return { buffer, totalBits, numBytes, actualFreq, prescalerExp, bitRate };
    }

    // --- Update Parameters & Waveform Canvas Preview ---
    function updateCalculationsAndPreview() {
        const mode = cfgPwmDacWaveform?.value || 'sd_sine';
        const isSigmaDelta = mode.startsWith('sd_');
        let freq = Math.max(1, Math.min(1000000, parseInt(cfgPwmDacFreq?.value || '1000')));
        const isNoise = isNoiseMode(mode);
        if (isNoise && freq < 100000) {
            freq = 100000;
            if (cfgPwmDacFreq) cfgPwmDacFreq.value = freq;
            if (cfgPwmDacFreqRange) cfgPwmDacFreqRange.value = Math.log10(freq);
        }
        const duty = (mode === '0') ? 50 : ((mode === '2' || mode === 'sd_dc') ? 100 : Math.min(100, Math.max(0, parseInt(cfgPwmDacDuty?.value || '50'))));

        const isDc = (mode === '2' || mode === 'sd_dc');
        if (cfgPwmDacFreq) cfgPwmDacFreq.disabled = isDc;
        if (cfgPwmDacFreqRange) cfgPwmDacFreqRange.disabled = isDc;
        const freqKnob = document.getElementById('freqKnobDac');
        if (freqKnob) freqKnob.style.opacity = isDc ? '0.5' : '1';
        if (freqKnob) freqKnob.style.pointerEvents = isDc ? 'none' : 'auto';
        const isDutyDisabled = (mode === '0' || mode === 'sd_sine' || mode === 'sd_saw' || mode === 'sd_tri' || isNoise);
        if (cfgPwmDacDuty) cfgPwmDacDuty.disabled = isDutyDisabled;
        if (cfgPwmDacDutyRange) cfgPwmDacDutyRange.disabled = isDutyDisabled;
        const dutyKnob = document.getElementById('dutyKnobDac');
        if (dutyKnob) dutyKnob.style.opacity = isDutyDisabled ? '0.5' : '1';
        if (dutyKnob) dutyKnob.style.pointerEvents = isDutyDisabled ? 'none' : 'auto';

        updateKnobUI(freq);
        updateDutyKnobUI(duty);

        let sdInfo = null;
        if (!isDc) {
            // Dynamic ENOB & OverSampling Ratio (OSR) Calculation
            const sd = pickSdParams(freq);
            const osr = Math.max(1, Math.round(sd.bitRate / Math.max(1, sd.actual)));
            const enob = Math.min(16, Math.max(1, Math.round(2.5 * Math.log2(osr) - 1.5)));
            const levels = Math.pow(2, enob);
            const stepPct = (100.0 / levels).toFixed(enob >= 10 ? 3 : 1);
            // Real frequency produced by the periodic bitstream for this buffer.
            let actualFreq = sd.actual;
            if (mode.startsWith('sd_') && !isNoise) {
                const period = findBestSdPeriod(sd.actual, sd.bitRate, getSdMaxBytes());
                if (period) actualFreq = period.actualFreq;
            }
            sdInfo = { ...sd, actualFreq, osr, enob, levels, stepPct };
        }

        if (isDc) {
            if (lblPwmDacPeriod) lblPwmDacPeriod.innerText = 'DC';
            if (lblPwmDacTHigh) lblPwmDacTHigh.innerText = 'Continuous';
            if (lblPwmDacTLow) lblPwmDacTLow.innerText = '0 ms';
            if (lblPwmDacResolution) lblPwmDacResolution.innerText = '42 MHz Σ-Δ PDM';
            if (lblPwmDacStepPrecision) lblPwmDacStepPrecision.innerText = '16-bit ENOB';
        } else {
            const periodSec = 1.0 / freq;
            const tHighSec = periodSec * (duty / 100.0);
            const tLowSec = periodSec - tHighSec;

            if (lblPwmDacPeriod) lblPwmDacPeriod.innerText = formatTime(periodSec);
            if (lblPwmDacTHigh) lblPwmDacTHigh.innerText = formatTime(tHighSec);
            if (lblPwmDacTLow) lblPwmDacTLow.innerText = formatTime(tLowSec);

            if (lblPwmDacResolution) lblPwmDacResolution.innerText = `${sdInfo.enob}-bit ENOB (${sdInfo.levels.toLocaleString()} levels @ OSR=${sdInfo.osr.toLocaleString()})`;
            if (lblPwmDacStepPrecision) lblPwmDacStepPrecision.innerText = `±${sdInfo.stepPct}%`;
        }

        // Canvas Rendering
        if (canvas) {
            const ctx = canvas.getContext('2d');
            // Hi-DPI rendering: sharp text/lines on any display
            const dpr = window.devicePixelRatio || 1;
            const w = canvas.parentElement ? canvas.parentElement.clientWidth : 600;
            const h = 160;
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
            canvas.style.width = '100%';
            canvas.style.height = h + 'px';
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            ctx.clearRect(0, 0, w, h);

            // Grid
            ctx.strokeStyle = '#1e293b';
            ctx.lineWidth = 1;
            for (let x = 0; x < w; x += 40) {
                ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
            }
            for (let y = 0; y < h; y += 32) {
                ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
            }

            const yMid = h / 2;
            const yAmp = (h / 2) - 25;

            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 3;
            ctx.shadowColor = 'rgba(56, 189, 248, 0.5)';
            ctx.shadowBlur = 10;

            let waveformName = 'SINE WAVE';
            if (mode === 'sd_saw') waveformName = 'SAWTOOTH';
            else if (mode === 'sd_tri') waveformName = 'TRIANGLE';
            else if (mode === 'sd_square') waveformName = 'SQUARE WAVE';
            else if (mode === 'sd_dc') waveformName = `DC VOLTAGE (${(3.3 * duty / 100).toFixed(2)}V)`;
            else if (isNoiseMode(mode)) waveformName = `${noiseColorOfMode(mode).toUpperCase()} NOISE`;

            const points = 300;
            let previewNoise = null, previewColor = null;
            ctx.beginPath();
            for (let i = 0; i <= points; i++) {
                const px = (i / points) * w;
                const phase = (i / points) * 3.0; // 3 periods
                const normPhase = phase % 1.0;
                let val = 0;

                if (mode === 'sd_sine') val = Math.sin(2 * Math.PI * phase);
                else if (mode === 'sd_saw') val = 2.0 * normPhase - 1.0;
                else if (mode === 'sd_tri') val = (normPhase < 0.5) ? (4.0 * normPhase - 1.0) : (3.0 - 4.0 * normPhase);
                else if (mode === 'sd_square' || mode === '0') val = (normPhase < (duty / 100.0)) ? 1.0 : -1.0;
                else if (mode === 'sd_dc' || mode === '2') val = (duty / 100.0) * 2.0 - 1.0;
                else if (isNoiseMode(mode)) {
                    const color = noiseColorOfMode(mode);
                    if (!previewNoise || previewColor !== color) {
                        previewNoise = buildColouredNoise(points + 1, freq, color, 1000000);
                        previewColor = color;
                    }
                    val = previewNoise[i] || 0;
                }
                else val = (normPhase < (duty / 100.0)) ? 1.0 : -1.0;

                const py = yMid - val * yAmp;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            }
            ctx.stroke();
            ctx.shadowBlur = 0;

            const actualFreq = sdInfo ? sdInfo.actualFreq : freq;
            const enob = sdInfo ? sdInfo.enob : 0;

            // Text Labels & Info Overlay
            ctx.fillStyle = '#38bdf8';
            ctx.font = 'bold 13px JetBrains Mono, Consolas, monospace';
            ctx.fillText(`▶ ${waveformName}`, 16, 25);

            ctx.fillStyle = '#94a3b8';
            ctx.font = '11px JetBrains Mono, Consolas, monospace';
            if (showLevelLabels()) {
                ctx.fillText(`3.3V`, 16, 45);
                ctx.fillText(`0.0V`, 16, h - 12);
            }

            const df = actualFreq - freq;
            const errStr = Math.abs(df) >= 0.0005
                ? ` (Δ${Math.abs(df) < 1 ? Math.abs(df).toFixed(3) : Math.abs(df).toFixed(1)} Hz)`
                : '';
            const infoStr = isDc ? `DC Level: ${(3.3 * duty / 100).toFixed(2)}V` :
                (isNoise ? `Noise Bandwidth: ${formatFreq(actualFreq)}` :
                    `Freq: ${formatFreq(actualFreq)}${errStr}  |  ENOB: ${enob}-bit`);
            canvas.title = isDc ? '' : `Requested ${freq} Hz, bitstream repeat ${actualFreq.toFixed(6)} Hz`;
            ctx.fillStyle = '#cbd5e1';
            ctx.fillText(infoStr, w - ctx.measureText(infoStr).width - 16, 25);
        }
    }

    // --- Send Command Helper ---
    async function sendPwmDacStart() {
        if (!microTester || !microTester.device) return;

        const mode = cfgPwmDacWaveform?.value || 'sd_sine';
        const isSigmaDelta = mode.startsWith('sd_');

        if (lblPwmDacStatus) {
            lblPwmDacStatus.innerText = 'WAIT...';
            lblPwmDacStatus.className = 'status-badge waiting';
        }
        if (pwmDacIndicator) pwmDacIndicator.classList.remove('active');

        if (isSigmaDelta) {
            // On-device sine (CMD_SIGMA_DELTA_SINE -> sigma_delta_dac_play_sine)
            // is intentionally NOT used by Signal Gen: every waveform here goes
            // through the browser-built bitstream, so arbitrary non-PWM
            // frequencies get the same optimal-period search below.
            // Kept disabled for reference:
            // const sinePayload = new Uint8Array(5); // [pin][freq LE32]
            // sinePayload[0] = 0;
            // new DataView(sinePayload.buffer).setUint32(1, freq, true);
            // microTester.sendCommand(CMD_SIGMA_DELTA_SINE, sinePayload);
            const isNoise = isNoiseMode(mode);
            let freq = Math.max(1, Math.min(42000000, parseInt(cfgPwmDacFreq?.value || '1000')));
            if (isNoise && freq < 100000) freq = 100000;
            const duty = parseInt(cfgPwmDacDuty?.value || '50');
            const { buffer, numBytes, prescalerExp, actualFreq } = generateSigmaDeltaBitstream(
                mode, freq, duty, getSdAmplitude(), getSdOrder(), noiseColorOfMode(mode));

            // Chunk transfer over WebUSB
            const pinSelect = document.getElementById('cfgPwmDacPin');
            const pinVal = pinSelect ? parseInt(pinSelect.value) : 0; // 0=PB5, 1=PA7
            const CHUNK_SIZE = 58;
            let offset = 0;

            // Header Packet: CMD_SIGMA_DELTA_START [pin, prescalerExp, bufSize_lo, bufSize_hi, data...]
            const firstChunkLen = Math.min(numBytes, CHUNK_SIZE);
            const startPayload = new Uint8Array(4 + firstChunkLen);
            startPayload[0] = pinVal;
            startPayload[1] = prescalerExp;
            startPayload[2] = numBytes & 0xFF;
            startPayload[3] = (numBytes >> 8) & 0xFF;
            startPayload.set(buffer.subarray(0, firstChunkLen), 4);

            await microTester.sendCommand(CMD_SIGMA_DELTA_START, startPayload);
            offset += firstChunkLen;

            // Remaining data chunks
            while (offset < numBytes) {
                const len = Math.min(numBytes - offset, CHUNK_SIZE);
                const chunkPayload = new Uint8Array(2 + len);
                chunkPayload[0] = offset & 0xFF;
                chunkPayload[1] = (offset >> 8) & 0xFF;
                chunkPayload.set(buffer.subarray(offset, offset + len), 2);

                await microTester.sendCommand(CMD_SIGMA_DELTA_DATA, chunkPayload);
                offset += len;
            }
        } else {
            const pin = parseInt(cfgPwmDacPin?.value || '0');
            const waveform = parseInt(mode);
            const freq = Math.max(1, Math.min(42000000, parseInt(cfgPwmDacFreq?.value || '1000')));
            const duty = Math.min(100, Math.max(0, parseInt(cfgPwmDacDuty?.value || '50')));

            const payload = new Uint8Array(7);
            payload[0] = pin;
            payload[1] = waveform;
            payload[2] = freq & 0xFF;
            payload[3] = (freq >> 8) & 0xFF;
            payload[4] = (freq >> 16) & 0xFF;
            payload[5] = (freq >> 24) & 0xFF;
            payload[6] = duty;

            microTester.sendCommand(CMD_SIG_START, payload);
            if (lblPwmDacStatus) {
                lblPwmDacStatus.innerText = 'GENERATING';
                lblPwmDacStatus.className = 'status-badge active';
            }
            if (pwmDacIndicator) pwmDacIndicator.classList.add('active');
        }
    }

    function sendPwmDacStop() {
        if (!microTester || !microTester.device) return;
        microTester.sendCommand(CMD_SIGMA_DELTA_STOP);
        microTester.sendCommand(CMD_SIG_STOP);
    }

    window.syncSignalGeneratorRamPreset = async function() {
        if (!isRunning || !microTester || !microTester.device) return;
        const mode = cfgPwmDacWaveform?.value || 'sd_sine';
        if (mode.startsWith('sd_')) {
            await sendPwmDacStart();
        }
    };


    let dacStartTimeout = null;
    function debouncedPwmDacStart() {
        if (!isRunning) return;
        if (dacStartTimeout) clearTimeout(dacStartTimeout);
        dacStartTimeout = setTimeout(() => {
            sendPwmDacStart();
        }, 500);
    }

    // --- Event Listeners for Live Inputs ---
    if (cfgPwmDacFreq && cfgPwmDacFreqRange) {
        cfgPwmDacFreq.addEventListener('input', () => {
            const freqVal = Math.max(1, Math.min(42000000, parseFloat(cfgPwmDacFreq.value) || 1));
            if (cfgPwmDacFreqRange) cfgPwmDacFreqRange.value = Math.log10(freqVal);
            updateCalculationsAndPreview();
            debouncedPwmDacStart();
        });
        cfgPwmDacFreqRange.addEventListener('input', () => {
            const freqHz = Math.min(42000000, Math.round(Math.pow(10, parseFloat(cfgPwmDacFreqRange.value))));
            cfgPwmDacFreq.value = freqHz;
            updateCalculationsAndPreview();
            debouncedPwmDacStart();
        });
    }

    if (cfgPwmDacDuty && cfgPwmDacDutyRange) {
        cfgPwmDacDuty.addEventListener('input', () => {
            cfgPwmDacDutyRange.value = cfgPwmDacDuty.value;
            updateCalculationsAndPreview();
            debouncedPwmDacStart();
        });
        cfgPwmDacDutyRange.addEventListener('input', () => {
            cfgPwmDacDuty.value = cfgPwmDacDutyRange.value;
            updateCalculationsAndPreview();
            debouncedPwmDacStart();
        });
    }

    // --- Mouse Wheel Adjustment Handlers ---
    function adjustFreqByWheel(e) {
        if (cfgPwmDacFreq?.disabled) return;
        e.preventDefault();
        const dir = e.deltaY < 0 ? 1 : -1;
        const isFast = e.shiftKey || e.ctrlKey;
        const currentFreq = Math.max(1, Math.min(42000000, parseFloat(cfgPwmDacFreq?.value || 1000)));

        let step = 1;
        if (dir > 0) {
            if (currentFreq < 100) step = 1;
            else if (currentFreq < 1000) step = 10;
            else if (currentFreq < 10000) step = 100;
            else if (currentFreq < 100000) step = 1000;
            else if (currentFreq < 1000000) step = 10000;
            else if (currentFreq < 10000000) step = 100000;
            else step = 1000000;
        } else {
            if (currentFreq <= 100) step = 1;
            else if (currentFreq <= 1000) step = 10;
            else if (currentFreq <= 10000) step = 100;
            else if (currentFreq <= 100000) step = 1000;
            else if (currentFreq <= 1000000) step = 10000;
            else if (currentFreq <= 10000000) step = 100000;
            else step = 1000000;
        }

        if (isFast) step *= 5;

        const newFreq = Math.min(42000000, Math.max(1, currentFreq + dir * step));
        if (cfgPwmDacFreq) cfgPwmDacFreq.value = newFreq;
        updateCalculationsAndPreview();
        debouncedPwmDacStart();
    }

    if (cfgPwmDacFreq) cfgPwmDacFreq.addEventListener('wheel', adjustFreqByWheel, { passive: false });
    if (cfgPwmDacFreqRange) cfgPwmDacFreqRange.addEventListener('wheel', adjustFreqByWheel, { passive: false });

    if (cfgPwmDacWaveform) {
        cfgPwmDacWaveform.addEventListener('change', () => {
            updateCalculationsAndPreview();
            debouncedPwmDacStart();
        });
    }

    if (cfgSdAmplitude) {
        cfgSdAmplitude.addEventListener('input', () => { updateSdModLabel(); });
        cfgSdAmplitude.addEventListener('change', () => { updateSdModLabel(); debouncedPwmDacStart(); });
    }
    if (cfgSdOrder) {
        cfgSdOrder.addEventListener('change', () => { updateSdModLabel(); debouncedPwmDacStart(); });
    }

    if (cfgPwmDacPin) {
        cfgPwmDacPin.addEventListener('change', () => {
            debouncedPwmDacStart();
        });
    }

    // Preset Frequency Buttons
    document.querySelectorAll('.pwm-dac-preset-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const val = parseInt(btn.getAttribute('data-freq'));
            if (val && cfgPwmDacFreq) {
                cfgPwmDacFreq.value = val;
                if (cfgPwmDacFreqRange) cfgPwmDacFreqRange.value = Math.log10(val);
                updateCalculationsAndPreview();
                debouncedPwmDacStart();
            }
        });
    });

    // Preset Resolution Buttons (16-bit down to 12-bit)
    document.querySelectorAll('.pwm-dac-res-preset-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const bits = parseInt(btn.getAttribute('data-res'), 10);
            if (bits && cfgPwmDacFreq) {
                let freqHz;
                if (bits >= 16) freqHz = 325000;
                else if (bits === 15) freqHz = 430000;
                else if (bits === 14) freqHz = 575000;
                else if (bits === 13) freqHz = 750000;
                else freqHz = 1000000; // 12-bit @ 1 MHz

                cfgPwmDacFreq.value = freqHz;
                if (cfgPwmDacFreqRange) cfgPwmDacFreqRange.value = Math.log10(freqHz);
                updateCalculationsAndPreview();
                debouncedPwmDacStart();
            }
        });
    });

    // --- Start / Stop Handlers ---
    if (btnPwmDacStart) {
        btnPwmDacStart.addEventListener('click', async () => {
            if (!microTester || !microTester.device) {
                if (!microTester) return alert("Connect USB first!");
                // Same UX as the oscilloscope: clicking Start opens the device picker
                const ok = await microTester.connect();
                if (!ok || !microTester.device) return alert("Connect USB first!");
            }

            isRunning = true;

            if (lblPwmDacStatus) {
                lblPwmDacStatus.innerText = 'WAIT...';
                lblPwmDacStatus.className = 'status-badge waiting';
            }
            if (pwmDacIndicator) pwmDacIndicator.classList.remove('active');

            if (btnPwmDacStart) btnPwmDacStart.disabled = true;
            if (btnPwmDacStop) btnPwmDacStop.disabled = false;

            sendPwmDacStart();
        });
    }

    if (btnPwmDacStop) {
        btnPwmDacStop.addEventListener('click', () => {
            sendPwmDacStop();
            isRunning = false;

            if (lblPwmDacStatus) {
                lblPwmDacStatus.innerText = 'STOPPED';
                lblPwmDacStatus.className = 'status-badge stopped';
            }
            if (pwmDacIndicator) pwmDacIndicator.classList.remove('active');

            if (btnPwmDacStart) btnPwmDacStart.disabled = false;
            if (btnPwmDacStop) btnPwmDacStop.disabled = true;
        });
    }

    if (typeof microTester !== 'undefined') {
        // Listen for hardware confirmation that bitstream is loaded and DMA playback started
        microTester.addDataListener((data) => {
            if (data && data[0] === PKT_SIGMA_DELTA_READY) {
                if (isRunning) {
                    if (lblPwmDacStatus) {
                        lblPwmDacStatus.innerText = 'GENERATING';
                        lblPwmDacStatus.className = 'status-badge active';
                    }
                    if (pwmDacIndicator) pwmDacIndicator.classList.add('active');
                }
            }
        });

        const origConn = microTester.onConnect;
        microTester.onConnect = function () {
            if (origConn) origConn.apply(this, arguments);
            isRunning = false;
            if (lblPwmDacStatus) {
                lblPwmDacStatus.innerText = 'STOPPED';
                lblPwmDacStatus.className = 'status-badge stopped';
            }
            if (pwmDacIndicator) pwmDacIndicator.classList.remove('active');
            if (btnPwmDacStart) btnPwmDacStart.disabled = false;
            if (btnPwmDacStop) btnPwmDacStop.disabled = true;
        };

        const origDis = microTester.onDisconnect;
        microTester.onDisconnect = function () {
            if (origDis) origDis.apply(this, arguments);
            isRunning = false;
            if (lblPwmDacStatus) {
                lblPwmDacStatus.innerText = 'STOPPED';
                lblPwmDacStatus.className = 'status-badge stopped';
            }
            if (pwmDacIndicator) pwmDacIndicator.classList.remove('active');
            if (btnPwmDacStart) btnPwmDacStart.disabled = false;
            if (btnPwmDacStop) btnPwmDacStop.disabled = true;
        };
    }

    // Expose update function globally
    window.updatePwmDacPreview = updateCalculationsAndPreview;

    // Multi-Turn Knob Slider Logic
    const freqKnob = document.getElementById('freqKnobDac');
    const freqKnobFill = document.getElementById('freqKnobFillDac');
    const freqKnobThumb = document.getElementById('freqKnobThumbDac');
    const freqKnobText = document.getElementById('freqKnobTextDac');

    let isKnobDragging = false;
    let lastKnobAngle = 0;
    const MAX_TURNS = 5.0;

    function freqToTurns(freq) {
        freq = Math.max(1, Math.min(1000000, freq));
        if (freq <= 100) return 0.0 + (freq - 1) / 99;
        if (freq <= 1000) return 1.0 + (freq - 100) / 900;
        if (freq <= 10000) return 2.0 + (freq - 1000) / 9000;
        if (freq <= 100000) return 3.0 + (freq - 10000) / 90000;
        return 4.0 + (freq - 100000) / 900000;
    }

    function turnsToFreq(turns) {
        turns = Math.max(0, Math.min(MAX_TURNS, turns));
        let f;
        if (turns <= 1.0) f = 1 + turns * 99;
        else if (turns <= 2.0) f = 100 + (turns - 1.0) * 900;
        else if (turns <= 3.0) f = 1000 + (turns - 2.0) * 9000;
        else if (turns <= 4.0) f = 10000 + (turns - 3.0) * 90000;
        else f = 100000 + (turns - 4.0) * 900000;
        return Math.round(f);
    }

    function updateKnobUI(freq) {
        if (!freqKnobFill || !freqKnobThumb || !freqKnobText) return;
        const turns = freqToTurns(freq);
        let turnFraction = turns % 1.0;
        if (turns >= MAX_TURNS) turnFraction = turns - Math.floor(turns);

        const totalDash = 251.33;
        freqKnobFill.style.strokeDashoffset = totalDash - (turnFraction * totalDash);

        const angle = -90 + (turnFraction * 360);
        const rad = angle * Math.PI / 180;
        freqKnobThumb.setAttribute('cx', 50 + 40 * Math.cos(rad));
        freqKnobThumb.setAttribute('cy', 50 + 40 * Math.sin(rad));

        if (freq >= 1e6) {
            freqKnobText.innerHTML = (freq / 1e6).toFixed(2) + '<br><span style="font-size:12px; color: #94a3b8">MHz</span>';
        } else if (freq >= 1e3) {
            freqKnobText.innerHTML = (freq / 1e3).toFixed(2) + '<br><span style="font-size:12px; color: #94a3b8">kHz</span>';
        } else {
            freqKnobText.innerHTML = freq.toFixed(0) + '<br><span style="font-size:12px; color: #94a3b8">Hz</span>';
        }
    }

    let dragTurns = 0;

    function handleKnobStart(e) {
        if (!freqKnob) return;
        isKnobDragging = true;

        const currentFreq = Math.max(1, Math.min(1000000, parseFloat(cfgPwmDacFreq?.value || 1000)));
        dragTurns = freqToTurns(currentFreq);

        const rect = freqKnob.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;

        let clientX = e.clientX;
        let clientY = e.clientY;
        if (e.touches && e.touches.length > 0) {
            clientX = e.touches[0].clientX;
            clientY = e.touches[0].clientY;
        }

        lastKnobAngle = Math.atan2(clientY - centerY, clientX - centerX) * 180 / Math.PI;
    }

    function quantizeFreq(freq) {
        freq = Math.max(1, Math.min(1000000, freq));
        let step = 1;
        if (freq < 100) step = 1;         // 1 - 100 Hz -> 1 Hz
        else if (freq < 1000) step = 10;        // 100 - 1000 Hz -> 10 Hz
        else if (freq < 10000) step = 100;       // 1 - 10 kHz -> 100 Hz (1.1, 1.2 kHz)
        else if (freq < 100000) step = 1000;      // 10 - 100 kHz -> 1 kHz (10, 11, 12... 100 kHz)
        else step = 10000;     // 100 - 1000 kHz -> 10 kHz (100, 110, 120... 1000 kHz)

        return Math.min(1000000, Math.max(1, Math.round(freq / step) * step));
    }

    function handleKnobMove(e) {
        if (!isKnobDragging || !freqKnob) return;
        e.preventDefault();

        const rect = freqKnob.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;

        let clientX = e.clientX;
        let clientY = e.clientY;
        if (e.touches && e.touches.length > 0) {
            clientX = e.touches[0].clientX;
            clientY = e.touches[0].clientY;
        }

        const currentAngle = Math.atan2(clientY - centerY, clientX - centerX) * 180 / Math.PI;
        let delta = currentAngle - lastKnobAngle;
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;

        lastKnobAngle = currentAngle;

        dragTurns = Math.max(0, Math.min(MAX_TURNS, dragTurns + (delta / 360)));

        let newFreq = turnsToFreq(dragTurns);
        newFreq = quantizeFreq(newFreq);

        if (cfgPwmDacFreq && parseFloat(cfgPwmDacFreq.value) !== newFreq) {
            cfgPwmDacFreq.value = newFreq;
            cfgPwmDacFreq.dispatchEvent(new Event('input'));
        }
    }

    // --- Duty Cycle Knob Logic ---
    const dutyKnob = document.getElementById('dutyKnobDac');
    const dutyKnobFill = document.getElementById('dutyKnobFillDac');
    const dutyKnobThumb = document.getElementById('dutyKnobThumbDac');
    const dutyKnobText = document.getElementById('dutyKnobTextDac');

    let isDutyKnobDragging = false;
    let lastDutyKnobAngle = 0;

    function updateDutyKnobUI(duty) {
        if (!dutyKnobFill || !dutyKnobThumb || !dutyKnobText) return;
        const clampedDuty = Math.max(0, Math.min(100, duty));
        const turnFraction = clampedDuty / 100.0;

        const totalDash = 251.33;
        dutyKnobFill.style.strokeDashoffset = totalDash - (turnFraction * totalDash);

        const angle = -90 + (turnFraction * 360);
        const rad = angle * Math.PI / 180;
        dutyKnobThumb.setAttribute('cx', 50 + 40 * Math.cos(rad));
        dutyKnobThumb.setAttribute('cy', 50 + 40 * Math.sin(rad));

        dutyKnobText.innerHTML = clampedDuty.toFixed(0) + '<br><span style="font-size:11px; color: #94a3b8">%</span>';
    }

    function handleDutyKnobStart(e) {
        if (!dutyKnob) return;
        isDutyKnobDragging = true;

        const rect = dutyKnob.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;

        let clientX = e.clientX;
        let clientY = e.clientY;
        if (e.touches && e.touches.length > 0) {
            clientX = e.touches[0].clientX;
            clientY = e.touches[0].clientY;
        }

        lastDutyKnobAngle = Math.atan2(clientY - centerY, clientX - centerX) * 180 / Math.PI;
    }

    function handleDutyKnobMove(e) {
        if (!isDutyKnobDragging || !dutyKnob) return;
        e.preventDefault();

        const rect = dutyKnob.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;

        let clientX = e.clientX;
        let clientY = e.clientY;
        if (e.touches && e.touches.length > 0) {
            clientX = e.touches[0].clientX;
            clientY = e.touches[0].clientY;
        }

        const currentAngle = Math.atan2(clientY - centerY, clientX - centerX) * 180 / Math.PI;
        let delta = currentAngle - lastDutyKnobAngle;
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;

        lastDutyKnobAngle = currentAngle;

        const currentDuty = Math.max(0, Math.min(100, parseFloat(cfgPwmDacDuty?.value || 50)));
        let newDuty = Math.max(0, Math.min(100, Math.round(currentDuty + (delta / 3.6))));

        if (cfgPwmDacDuty) {
            cfgPwmDacDuty.value = newDuty;
            cfgPwmDacDuty.dispatchEvent(new Event('input'));
        }
    }

    if (freqKnob) {
        freqKnob.addEventListener('mousedown', (e) => handleKnobStart(e));
        freqKnob.addEventListener('touchstart', (e) => handleKnobStart(e), { passive: false });

        freqKnob.addEventListener('wheel', adjustFreqByWheel, { passive: false });
    }

    if (dutyKnob) {
        dutyKnob.addEventListener('mousedown', (e) => handleDutyKnobStart(e));
        dutyKnob.addEventListener('touchstart', (e) => handleDutyKnobStart(e), { passive: false });

        dutyKnob.addEventListener('wheel', (e) => {
            if (cfgPwmDacDuty?.disabled) return;
            e.preventDefault();
            const dir = e.deltaY < 0 ? 1 : -1;
            const currentDuty = parseFloat(cfgPwmDacDuty?.value || 50);
            const step = e.shiftKey ? 5 : 1;
            const newDuty = Math.min(100, Math.max(0, currentDuty + dir * step));
            if (cfgPwmDacDuty) {
                cfgPwmDacDuty.value = newDuty;
                cfgPwmDacDuty.dispatchEvent(new Event('input'));
            }
        }, { passive: false });
    }

    document.addEventListener('mousemove', (e) => { handleKnobMove(e); handleDutyKnobMove(e); });
    document.addEventListener('touchmove', (e) => { handleKnobMove(e); handleDutyKnobMove(e); }, { passive: false });

    document.addEventListener('mouseup', () => { isKnobDragging = false; isDutyKnobDragging = false; });
    document.addEventListener('touchend', () => { isKnobDragging = false; isDutyKnobDragging = false; });

    // Initial render
    updateSdModLabel();
    updateCalculationsAndPreview();
    setTimeout(updateCalculationsAndPreview, 50);
    setTimeout(updateCalculationsAndPreview, 200);

    window.addEventListener('resize', updateCalculationsAndPreview);

    if (window.ResizeObserver && canvas && canvas.parentElement) {
        const resizeObserver = new ResizeObserver(() => {
            if (canvas.parentElement.clientWidth > 0) {
                updateCalculationsAndPreview();
            }
        });
        resizeObserver.observe(canvas.parentElement);
    }
});
