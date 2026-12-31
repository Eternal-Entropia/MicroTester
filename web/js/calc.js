// Built-in web calculators: choose a circuit, then calculate with a schematic
// and a graph. Pure client-side; does not talk to the device.
document.addEventListener('DOMContentLoaded', () => {
    const panel = document.getElementById('panel-calculator');
    if (!panel) return;

    // Remember inputs between visits; Reset restores the shipped defaults.
    const PREF_KEY = 'mt_calc_v1';
    const prefFields = [...panel.querySelectorAll('input[id], select[id]')];
    const defaultVals = {};
    prefFields.forEach(f => { defaultVals[f.id] = f.value; });
    let savedPrefs = {};
    try {
        savedPrefs = JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {};
        prefFields.forEach(f => { if (savedPrefs[f.id] !== undefined) f.value = savedPrefs[f.id]; });
    } catch (e) { /* storage unavailable: defaults stay */ }
    function savePrefs() {
        try {
            const o = {};
            prefFields.forEach(f => { o[f.id] = f.value; });
            o.__active = activeScheme || '';
            localStorage.setItem(PREF_KEY, JSON.stringify(o));
        } catch (e) { /* ignore */ }
    }

    const R_UNITS = [[1, 'Ω'], [1e3, 'kΩ'], [1e6, 'MΩ']];
    const C_UNITS = [[1e-12, 'pF'], [1e-9, 'nF'], [1e-6, 'µF'], [1e-3, 'mF']];
    const L_UNITS = [[1e-6, 'µH'], [1e-3, 'mH'], [1, 'H']];
    const F_UNITS = [[1, 'Hz'], [1e3, 'kHz'], [1e6, 'MHz']];

    // IEC standard series. E6/E12/E24 are the published 2-digit tables
    // (formula rounding would give 83 instead of 82 and similar errors);
    // E48/E96 are 10^(i/N) rounded to 3 significant digits.
    function seriesBases(count) {
        const arr = [];
        for (let i = 0; i < count; i++) {
            arr.push(Math.round(Math.pow(10, i / count) * 100) / 100);
        }
        return arr;
    }
    const E_SERIES = {
        E6: [1.0, 1.5, 2.2, 3.3, 4.7, 6.8],
        E12: [1.0, 1.2, 1.5, 1.8, 2.2, 2.7, 3.3, 3.9, 4.7, 5.6, 6.8, 8.2],
        E24: [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0,
            3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1],
        E48: seriesBases(48),
        E96: seriesBases(96)
    };
    function snapToSeries(value, key) {
        const base = E_SERIES[key];
        if (!base || !(value > 0) || !isFinite(value)) return null;
        const exp = Math.floor(Math.log10(value));
        let best = null, bestErr = Infinity;
        for (let d = exp - 1; d <= exp + 1; d++) {
            for (const m of base) {
                const cand = m * Math.pow(10, d);
                const err = Math.abs(cand - value);
                if (err < bestErr) { bestErr = err; best = cand; }
            }
        }
        return best;
    }
    const pctDiff = (actual, ideal) => (ideal ? (actual - ideal) / ideal * 100 : 0);
    const fmtPct = (x) => (x >= 0 ? '+' : '') + x.toFixed(2) + '%';

    const el = (id) => document.getElementById(id);
    const num = (id) => {
        const e = el(id);
        if (!e) return NaN;
        const v = parseFloat(String(e.value).replace(',', '.'));
        return isFinite(v) ? v : NaN;
    };
    const unitVal = (id) => {
        const e = el(id);
        const v = e ? parseFloat(e.value) : NaN;
        return (isFinite(v) && v > 0) ? v : 1;
    };

    function fmtNum(x, sig = 4) {
        if (!isFinite(x)) return '—';
        if (x === 0) return '0';
        const a = Math.abs(x);
        if (a >= 1e6 || a < 1e-4) return x.toExponential(2);
        return String(Number(x.toPrecision(sig)));
    }
    function fmtHz(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1e6) return fmtNum(x / 1e6) + ' MHz';
        if (a >= 1e3) return fmtNum(x / 1e3) + ' kHz';
        return fmtNum(x) + ' Hz';
    }
    function fmtOhm(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1e6) return fmtNum(x / 1e6) + ' MΩ';
        if (a >= 1e3) return fmtNum(x / 1e3) + ' kΩ';
        if (a >= 1) return fmtNum(x) + ' Ω';
        if (a >= 1e-3) return fmtNum(x * 1e3) + ' mΩ';
        return x.toExponential(2) + ' Ω';
    }
    function fmtFarad(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1) return fmtNum(x) + ' F';
        if (a >= 1e-3) return fmtNum(x * 1e3) + ' mF';
        if (a >= 1e-6) return fmtNum(x * 1e6) + ' µF';
        if (a >= 1e-9) return fmtNum(x * 1e9) + ' nF';
        if (a >= 1e-12) return fmtNum(x * 1e12) + ' pF';
        return x.toExponential(2) + ' F';
    }
    function fmtHenr(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1) return fmtNum(x) + ' H';
        if (a >= 1e-3) return fmtNum(x * 1e3) + ' mH';
        if (a >= 1e-6) return fmtNum(x * 1e6) + ' µH';
        if (a >= 1e-9) return fmtNum(x * 1e9) + ' nH';
        return x.toExponential(2) + ' H';
    }
    function fmtSec(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1) return fmtNum(x) + ' s';
        if (a >= 1e-3) return fmtNum(x * 1e3) + ' ms';
        if (a >= 1e-6) return fmtNum(x * 1e6) + ' µs';
        if (a >= 1e-9) return fmtNum(x * 1e9) + ' ns';
        return x.toExponential(2) + ' s';
    }
    function fmtVolt(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1) return fmtNum(x) + ' V';
        if (a >= 1e-3) return fmtNum(x * 1e3) + ' mV';
        if (a >= 1e-6) return fmtNum(x * 1e6) + ' µV';
        return x.toExponential(2) + ' V';
    }
    function fmtAmp(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1) return fmtNum(x) + ' A';
        if (a >= 1e-3) return fmtNum(x * 1e3) + ' mA';
        if (a >= 1e-6) return fmtNum(x * 1e6) + ' µA';
        return x.toExponential(2) + ' A';
    }
    function fmtWatt(x) {
        if (!isFinite(x)) return '—';
        const a = Math.abs(x);
        if (a >= 1) return fmtNum(x) + ' W';
        if (a >= 1e-3) return fmtNum(x * 1e3) + ' mW';
        if (a >= 1e-6) return fmtNum(x * 1e6) + ' µW';
        return x.toExponential(2) + ' W';
    }

    function applyField(inputId, unitId, value, units) {
        if (!(value > 0) || !isFinite(value)) return;
        let pick = units[0];
        for (let i = units.length - 1; i >= 0; i--) {
            if (Math.abs(value) >= units[i][0]) { pick = units[i]; break; }
        }
        const inp = el(inputId), sel = el(unitId);
        if (inp) inp.value = String(Number((value / pick[0]).toPrecision(5)));
        if (sel) {
            for (const opt of sel.options) {
                const uv = parseFloat(opt.value);
                if (isFinite(uv) && Math.abs(uv - pick[0]) <= Math.abs(pick[0]) * 1e-9) {
                    sel.value = opt.value;
                    break;
                }
            }
        }
    }

    // ---------------- Scheme selection ----------------
    const TITLES = {
        rc: 'RC Filters',
        lc: 'LC Filters',
        divider: 'Voltage Divider',
        resistors: 'Resistor Network',
        rlc: 'Series RLC Resonance'
    };
    let activeScheme = null;

    function showScheme(id) {
        if (!TITLES[id]) return;
        activeScheme = id;
        el('calcChooser').style.display = 'none';
        el('calcWork').style.display = 'block';
        panel.querySelectorAll('.calc-page').forEach(page => {
            page.style.display = page.dataset.page === id ? 'block' : 'none';
        });
        el('calcWorkTitle').textContent = TITLES[id];
        recalcActive();
    }
    function showChooser(persist = true) {
        activeScheme = null;
        el('calcWork').style.display = 'none';
        el('calcChooser').style.display = 'block';
        if (persist) savePrefs();
    }
    panel.querySelectorAll('.calc-scheme-card').forEach(card => {
        card.addEventListener('click', () => showScheme(card.dataset.scheme));
    });
    el('btnCalcBack')?.addEventListener('click', () => showChooser());

    // ---------------- Canvas helpers ----------------
    function prepCanvas(canvas, h = 200) {
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        const w = Math.max(280, Math.round(rect.width || 620));
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = 'rgba(2, 6, 23, 0.55)';
        ctx.fillRect(0, 0, w, h);
        ctx.font = "10px 'JetBrains Mono', monospace";
        ctx.textBaseline = 'middle';
        return { ctx, w, h };
    }
    function canvasMessage(ctx, w, h, msg) {
        ctx.fillStyle = '#f59e0b';
        ctx.font = "12px 'JetBrains Mono', monospace";
        ctx.textAlign = 'center';
        ctx.fillText(msg, w / 2, h / 2);
        ctx.textAlign = 'left';
    }
    function roundRect(ctx, x, y, w, h, r) {
        const rr = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + rr, y);
        ctx.lineTo(x + w - rr, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
        ctx.lineTo(x + w, y + h - rr);
        ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
        ctx.lineTo(x + rr, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
        ctx.lineTo(x, y + rr);
        ctx.quadraticCurveTo(x, y, x + rr, y);
        ctx.closePath();
    }

    // ---------------- Filter graph helpers ----------------
    function filterGrid(ctx, w, h, fc, n) {
        const padL = 48, padR = 14, padT = 14, padB = 28;
        const pw = w - padL - padR;
        const ph = h - padT - padB;
        const floor = -40 * n;
        const xFor = (t) => padL + t * pw;
        const yFor = (db) => padT + (0 - Math.max(floor, Math.min(0, db))) / (0 - floor) * ph;

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
        ctx.fillStyle = '#94a3b8';
        ctx.lineWidth = 1;
        ctx.textAlign = 'right';
        for (let i = 0; i <= 4; i++) {
            const db = floor * i / 4;
            const y = yFor(db);
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(padL + pw, y);
            ctx.stroke();
            ctx.fillText(fmtNum(db, 3) + ' dB', padL - 6, y);
        }
        ctx.textAlign = 'center';
        for (let k = -2; k <= 2; k++) {
            const x = xFor((k + 2) / 4);
            ctx.beginPath();
            ctx.moveTo(x, padT);
            ctx.lineTo(x, padT + ph);
            ctx.stroke();
            ctx.fillText(fmtHz(fc * Math.pow(10, k)), x, h - 10);
        }
        ctx.textAlign = 'left';
        return { padL, padR, padT, padB, pw, ph, floor, xFor, yFor };
    }

    function drawMarker(ctx, x, y, w, label) {
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.textAlign = 'left';
        ctx.fillStyle = '#cbd5e1';
        ctx.fillText(label, Math.min(x + 8, w - 110), Math.max(12, y - 12));
    }

    const cAdd = (a, b) => [a[0] + b[0], a[1] + b[1]];
    const cMul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
    const cAbs = (a) => Math.hypot(a[0], a[1]);

    // ---------------- RC filters (order 1-4) ----------------
    function rcRead() {
        return {
            type: el('calcRcType')?.value === 'hp' ? 'hp' : 'lp',
            n: Math.max(1, Math.min(4, parseInt(el('calcRcOrder')?.value, 10) || 1)),
            R: num('calcRcR') * unitVal('calcRcRUnit'),
            C: num('calcRcC') * unitVal('calcRcCUnit'),
            F: num('calcRcF') * unitVal('calcRcFUnit')
        };
    }
    function rcScale(n) {
        return Math.sqrt(Math.pow(2, 1 / n) - 1);
    }

    function rcUpdate() {
        const out = el('calcRcOut');
        const { type, n, R, C, F } = rcRead();
        const hp = type === 'hp';
        const series = el('calcRcSeries')?.value || 'off';
        if (!(R > 0 && C > 0) || !isFinite(R) || !isFinite(C)) {
            if (out) out.textContent = 'Enter positive R and C per stage to see f_c.';
        } else {
            const f1 = 1 / (2 * Math.PI * R * C);
            const scale = rcScale(n);
            const fc = f1 * scale;
            let note = '';
            if (F > 0 && Math.abs(F - fc) / fc > 0.005) {
                note = `<br><span class="calc-hint">Typed f_c ${fmtHz(F)} does not match R·C; use Solve R / Solve C or edit R / C.</span>`;
            }
            let stdHtml = '';
            if (series !== 'off') {
                const Rs = snapToSeries(R, series);
                const Cs = snapToSeries(C, series);
                if (Rs && Cs) {
                    const fcStd = rcScale(n) / (2 * Math.PI * Rs * Cs);
                    const same = Math.abs(Rs - R) <= R * 1e-9 && Math.abs(Cs - C) <= C * 1e-9;
                    stdHtml = `<br>Nearest ${series}: R = ${fmtOhm(Rs)}, C = ${fmtFarad(Cs)} → f<sub>c</sub> = ${fmtHz(fcStd)}`;
                    if (same) stdHtml += ' <span style="color:#4ade80;">(already standard)</span>';
                    else stdHtml += ' <button type="button" class="calc-apply" id="btnRcApplyStd" title="Replace R and C with the nearest standard values">Apply</button>';
                }
            }
            if (out) {
                out.innerHTML = `<strong>f<sub>c</sub> = ${fmtHz(fc)}</strong> · order ${n}, ${hp ? 'high-pass' : 'low-pass'}<br>`
                    + `Per-stage f<sub>1</sub> = ${fmtHz(f1)} · τ = RC = ${fmtSec(R * C)}<br>`
                    + `Roll-off ≈ ${20 * n} dB/decade (${6 * n} dB/octave)`
                    + note + stdHtml;
            }
        }
        renderRcSchematic(n, hp);
        drawRcGraph(el('calcRcGraph'), R, C, n, hp);
    }

    function rcApplyStd() {
        const { R, C } = rcRead();
        const series = el('calcRcSeries')?.value || 'off';
        if (series === 'off' || !(R > 0 && C > 0)) return;
        const Rs = snapToSeries(R, series), Cs = snapToSeries(C, series);
        if (!Rs || !Cs) return;
        applyField('calcRcR', 'calcRcRUnit', Rs, R_UNITS);
        applyField('calcRcC', 'calcRcCUnit', Cs, C_UNITS);
        rcUpdate();
        savePrefs();
    }

    function rcSolve(target) {
        const { n, R, C, F } = rcRead();
        const out = el('calcRcOut');
        const scale = rcScale(n);
        if (target === 'f') {
            if (!(R > 0 && C > 0)) {
                if (out) out.innerHTML = '<span class="calc-hint">Enter positive R and C first.</span>';
                return;
            }
            applyField('calcRcF', 'calcRcFUnit', 1 / (2 * Math.PI * R * C) * scale, F_UNITS);
        } else if (target === 'r') {
            if (!(F > 0 && C > 0)) {
                if (out) out.innerHTML = '<span class="calc-hint">Enter positive f_c and C first.</span>';
                return;
            }
            const f1 = F / scale;
            applyField('calcRcR', 'calcRcRUnit', 1 / (2 * Math.PI * f1 * C), R_UNITS);
        } else if (target === 'c') {
            if (!(F > 0 && R > 0)) {
                if (out) out.innerHTML = '<span class="calc-hint">Enter positive f_c and R first.</span>';
                return;
            }
            const f1 = F / scale;
            applyField('calcRcC', 'calcRcCUnit', 1 / (2 * Math.PI * f1 * R), C_UNITS);
        }
        rcUpdate();
    }

    function renderRcSchematic(n, hp) {
        const host = el('calcRcSchematic');
        if (!host) return;
        const W = 760, H = 150, top = 56, gnd = 124;
        const stageW = Math.min(200, 620 / n);
        const total = stageW * n;
        const xStart = (W - total) / 2;
        const xEnd = xStart + total;
        const p = [];
        const f1 = (v) => v.toFixed(1);
        const line = (x1, y1, x2, y2, extra = '') =>
            p.push(`<line x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}" ${extra}/>`);
        const txt = (x, y, s, fill = '#cbd5e1', size = 10) =>
            p.push(`<text x="${f1(x)}" y="${f1(y)}" fill="${fill}" stroke="none" font-size="${size}" font-family="'JetBrains Mono', monospace">${s}</text>`);

        // Ground rail + ground symbol
        line(xStart, gnd, xEnd, gnd);
        const gx = W / 2;
        line(gx, gnd, gx, gnd + 7);
        line(gx - 12, gnd + 7, gx + 12, gnd + 7);
        line(gx - 7, gnd + 11, gx + 7, gnd + 11);
        line(gx - 3, gnd + 15, gx + 3, gnd + 15);

        // Input terminal
        const inX = xStart - 24;
        line(inX, top, xStart, top);
        p.push(`<circle cx="${f1(inX)}" cy="${top}" r="3" fill="#38bdf8"/>`);
        txt(inX - 2, top - 16, 'Vin', '#94a3b8');

        for (let i = 0; i < n; i++) {
            const x0 = xStart + i * stageW;
            const xm = x0 + stageW * 0.42;
            const xNext = x0 + stageW;
            const midY = (top + gnd) / 2;
            const cx = (x0 + xm) / 2;

            // Series element: R for low-pass, C for high-pass
            if (!hp) {
                line(x0, top, cx - 13, top);
                p.push(`<rect x="${f1(cx - 13)}" y="${top - 6}" width="26" height="12" rx="2" stroke="#38bdf8" fill="none"/>`);
                line(cx + 13, top, xm, top);
                txt(cx - 3, top - 14, 'R');
            } else {
                line(x0, top, cx - 4, top);
                p.push(`<line x1="${f1(cx - 4)}" y1="${top - 11}" x2="${f1(cx - 4)}" y2="${top + 11}" stroke="#38bdf8"/>`);
                p.push(`<line x1="${f1(cx + 4)}" y1="${top - 11}" x2="${f1(cx + 4)}" y2="${top + 11}" stroke="#38bdf8"/>`);
                line(cx + 4, top, xm, top);
                txt(cx - 3, top - 16, 'C');
            }
            p.push(`<circle cx="${f1(xm)}" cy="${top}" r="2.6" fill="#cbd5e1"/>`);

            // Shunt element: C for low-pass, R for high-pass
            if (!hp) {
                line(xm, top, xm, midY - 3);
                p.push(`<line x1="${f1(xm - 12)}" y1="${f1(midY - 3)}" x2="${f1(xm + 12)}" y2="${f1(midY - 3)}" stroke="#38bdf8"/>`);
                p.push(`<line x1="${f1(xm - 12)}" y1="${f1(midY + 3)}" x2="${f1(xm + 12)}" y2="${f1(midY + 3)}" stroke="#38bdf8"/>`);
                line(xm, midY + 3, xm, gnd);
                txt(xm + 16, midY + 4, 'C');
            } else {
                line(xm, top, xm, midY - 13);
                p.push(`<rect x="${f1(xm - 6)}" y="${f1(midY - 13)}" width="12" height="26" rx="2" stroke="#38bdf8" fill="none"/>`);
                line(xm, midY + 13, xm, gnd);
                txt(xm + 10, midY + 4, 'R');
            }

            // Buffer triangle
            const bx = xm + stageW * 0.14;
            const bw = Math.min(22, stageW * 0.22);
            line(xm, top, bx, top);
            p.push(`<polygon points="${f1(bx)},${top - 13} ${f1(bx)},${top + 13} ${f1(bx + bw)},${top}" stroke="#38bdf8" fill="rgba(56,189,248,0.08)"/>`);
            line(bx + bw, top, xNext, top);
            txt(bx + bw / 2 - 5, top + 24, 'x1', '#64748b', 8);
        }

        const outX = xEnd + 22;
        line(xEnd, top, outX, top);
        p.push(`<circle cx="${f1(outX)}" cy="${top}" r="3" fill="#f59e0b"/>`);
        txt(outX - 28, top - 16, 'Vout', '#94a3b8');

        host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${p.join('')}</svg>`;
    }

    function drawRcGraph(canvas, R, C, n, hp) {
        const g = prepCanvas(canvas);
        if (!g) return;
        const { ctx, w, h } = g;
        if (!(R > 0 && C > 0) || !isFinite(R) || !isFinite(C)) {
            canvasMessage(ctx, w, h, 'Enter R and C to draw the response');
            return;
        }
        const f1 = 1 / (2 * Math.PI * R * C);
        const scale = rcScale(n);
        const fc = f1 * scale;
        const { xFor, yFor } = filterGrid(ctx, w, h, fc, n);

        ctx.beginPath();
        const N = 320;
        for (let i = 0; i <= N; i++) {
            const f = fc * Math.pow(10, (i / N * 4) - 2);
            const r = f / f1;
            const mag1 = hp ? r / Math.sqrt(1 + r * r) : 1 / Math.sqrt(1 + r * r);
            const db = mag1 > 0 ? 20 * n * Math.log10(mag1) : -1e6;
            const x = xFor(i / N);
            const y = yFor(db);
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.stroke();

        const xc = xFor(0.5);
        const yc = yFor(-3.0103);
        drawMarker(ctx, xc, yc, w, 'f_c ' + fmtHz(fc));
    }

    // ---------------- LC ladder filters (order 2-7) ----------------
    function lcFilterRead() {
        const n = Math.max(2, Math.min(7, parseInt(el('calcLcOrder')?.value, 10) || 2));
        return {
            type: el('calcLcType')?.value === 'hp' ? 'hp' : 'lp',
            n,
            proto: el('calcLcProto')?.value || 'butter',
            fc: num('calcLcFc') * unitVal('calcLcFcUnit'),
            Rs: num('calcLcR') * unitVal('calcLcRUnit'),
            series: el('calcLcSeries')?.value || 'ideal'
        };
    }

    function getGValues(n, proto) {
        const g = new Array(n + 2).fill(1);
        g[0] = 1;
        if (proto === 'butter') {
            for (let k = 1; k <= n; k++) g[k] = 2 * Math.sin((2 * k - 1) * Math.PI / (2 * n));
            g[n + 1] = 1;
            return g;
        }
        const ripple = proto === 'cheb01' ? 0.1 : proto === 'cheb05' ? 0.5 : proto === 'cheb1' ? 1 : 3;
        const beta = Math.log(1 / Math.tanh(ripple / 17.37));
        const gamma = Math.sinh(beta / (2 * n));
        const a = new Array(n + 1), b = new Array(n + 1);
        for (let k = 1; k <= n; k++) {
            a[k] = Math.sin((2 * k - 1) * Math.PI / (2 * n));
            b[k] = gamma * gamma + Math.pow(Math.sin(k * Math.PI / n), 2);
        }
        g[1] = 2 * a[1] / gamma;
        for (let k = 2; k <= n; k++) {
            g[k] = 4 * a[k - 1] * a[k] / (b[k - 1] * g[k - 1]);
        }
        g[n + 1] = (n % 2 === 0) ? 1 / Math.pow(Math.tanh(beta / 4), 2) : 1;
        return g;
    }

    function lcGainAt(f, comps, Rs, RL) {
        const ww = 2 * Math.PI * f;
        // ABCD matrix of the ladder, starting with identity.
        let m00 = [1, 0], m01 = [0, 0], m10 = [0, 0], m11 = [1, 0];
        for (const c of comps) {
            if (c.pos === 'series') {
                const z = c.kind === 'L' ? [0, ww * c.value] : [0, -1 / (ww * c.value)];
                m01 = cAdd(m01, cMul(m00, z));
                m11 = cAdd(m11, cMul(m10, z));
            } else {
                const y = c.kind === 'C' ? [0, ww * c.value] : [0, -1 / (ww * c.value)];
                m00 = cAdd(m00, cMul(m01, y));
                m10 = cAdd(m10, cMul(m11, y));
            }
        }
        const invRL = 1 / RL;
        const a = cAdd(m00, [m01[0] * invRL, m01[1] * invRL]);
        const b = cAdd(m10, [m11[0] * invRL, m11[1] * invRL]);
        const den = cAdd(a, [b[0] * Rs, b[1] * Rs]);
        const abs = cAbs(den);
        // |S21| (power wave): 2*sqrt(Rs/RL) x voltage ratio V_L/V_source,
        // so the passband sits at 0 dB and Butterworth fc at -3 dB.
        const norm = 2 * Math.sqrt(Rs / RL);
        return abs > 0 ? norm / abs : 0;
    }
    function lcDbAt(f, comps, Rs, RL) {
        const mag = lcGainAt(f, comps, Rs, RL);
        return mag > 0 ? 20 * Math.log10(mag) : -Infinity;
    }

    function lcFilterUpdate() {
        const out = el('calcLcOut');
        const compHost = el('calcLcComps');
        const { type, n, proto, fc, Rs, series } = lcFilterRead();
        const hp = type === 'hp';
        if (!(fc > 0 && Rs > 0) || !isFinite(fc) || !isFinite(Rs)) {
            if (out) out.textContent = 'Enter positive cutoff frequency and system impedance R.';
            if (compHost) compHost.innerHTML = '';
            const sch = el('calcLcSchematic');
            if (sch) sch.innerHTML = '';
            drawLcGraph(el('calcLcGraph'), [], 0, 0, 0, 1);
            return;
        }

        const g = getGValues(n, proto);
        const wc = 2 * Math.PI * fc;
        const RL = Rs * g[n + 1];
        const ideal = [];
        for (let k = 1; k <= n; k++) {
            let kind, pos, value;
            if (!hp) {
                if (k % 2 === 1) { kind = 'L'; pos = 'series'; value = g[k] * Rs / wc; }
                else { kind = 'C'; pos = 'shunt'; value = g[k] / (wc * Rs); }
            } else {
                if (k % 2 === 1) { kind = 'C'; pos = 'series'; value = 1 / (wc * Rs * g[k]); }
                else { kind = 'L'; pos = 'shunt'; value = Rs / (wc * g[k]); }
            }
            ideal.push({ kind, pos, name: kind + k, value, ideal: value });
        }
        const snap = series !== 'ideal';
        const comps = ideal.map(c => {
            if (!snap) return c;
            const s = snapToSeries(c.value, series);
            return s ? { ...c, value: s } : c;
        });
        const snappedCount = comps.filter(c => snap && c.value !== c.ideal).length;

        const rippleName = { cheb01: '0.1', cheb05: '0.5', cheb1: '1', cheb3: '3' }[proto] || '0.5';
        const protoName = proto === 'butter' ? 'Butterworth' : ('Chebyshev ' + rippleName + ' dB');
        const dbFc = lcDbAt(fc, comps, Rs, RL);
        let html = `<strong>${protoName} · order ${n} · ${hp ? 'high-pass' : 'low-pass'}</strong><br>`
            + `f<sub>c</sub> = ${fmtHz(fc)} · R<sub>s</sub> = ${fmtOhm(Rs)} · R<sub>L</sub> = ${fmtOhm(RL)}<br>`
            + `|S<sub>21</sub>| at f<sub>c</sub> = ${isFinite(dbFc) ? fmtNum(dbFc, 3) + ' dB' : '—'}`;
        if (snap) {
            html += `<br><span style="color:#4ade80;">Values snapped to ${series}`
                + (snappedCount ? ` (${snappedCount} changed)` : ' (already standard)') + '</span>';
        }
        if (Math.abs(RL - Rs) / Rs > 0.001) {
            html += `<br><span class="calc-hint">Even-order Chebyshev: R_L = ${fmtNum(RL / Rs)} × R_s for equal ripple.</span>`;
        }
        if (out) out.innerHTML = html;
        if (compHost) {
            compHost.innerHTML = comps.map(c => {
                const valTxt = c.kind === 'L' ? fmtHenr(c.value) : fmtFarad(c.value);
                const idealTxt = snap
                    ? `<span class="calc-comp-ideal">ideal ${c.kind === 'L' ? fmtHenr(c.ideal) : fmtFarad(c.ideal)} (${fmtPct(pctDiff(c.value, c.ideal))})</span>`
                    : '';
                return `<div class="calc-comp-pill" title="Click to copy value"><span class="calc-comp-name">${c.pos === 'series' ? 'Series' : 'Shunt'} ${c.name}</span>`
                    + `<span class="calc-comp-val">${valTxt}</span>${idealTxt}</div>`;
            }).join('');
        }
        renderLcSchematic(n, comps);
        drawLcGraph(el('calcLcGraph'), comps, fc, Rs, RL, n);
    }

    function renderLcSchematic(n, comps) {
        const host = el('calcLcSchematic');
        if (!host) return;
        const W = 760, H = 150, top = 56, gnd = 122;
        const loadX = W - 38;
        const xStart = 62;
        const xEnd = loadX - 42;
        const step = (xEnd - xStart) / n;
        const p = [];
        const f1 = (v) => v.toFixed(1);
        const line = (x1, y1, x2, y2, extra = '') =>
            p.push(`<line x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}" ${extra}/>`);
        const txt = (x, y, s, fill = '#cbd5e1', size = 10) =>
            p.push(`<text x="${f1(x)}" y="${f1(y)}" fill="${fill}" stroke="none" font-size="${size}" font-family="'JetBrains Mono', monospace">${s}</text>`);
        const inductorH = (cx, y) => {
            let d = `M${f1(cx - 16)} ${y}`;
            for (let i = 0; i < 4; i++) d += ' q4 -11 8 0';
            return d;
        };
        const inductorV = (x, yTop) => {
            let d = `M${x} ${f1(yTop)}`;
            for (let i = 0; i < 4; i++) d += ' q11 4 0 8';
            return d;
        };

        // Ground rail + ground symbol
        line(xStart, gnd, loadX, gnd);
        const gx = (xStart + xEnd) / 2;
        line(gx, gnd, gx, gnd + 7);
        line(gx - 12, gnd + 7, gx + 12, gnd + 7);
        line(gx - 7, gnd + 11, gx + 7, gnd + 11);
        line(gx - 3, gnd + 15, gx + 3, gnd + 15);

        // Input terminal
        line(18, top, xStart, top);
        p.push(`<circle cx="18" cy="${top}" r="3" fill="#38bdf8"/>`);
        txt(12, top - 16, 'Vin', '#94a3b8');

        for (let k = 0; k < n; k++) {
            const c = comps[k];
            const xa = xStart + k * step;
            const xb = xa + step;
            const xm = (xa + xb) / 2;
            const midY = (top + gnd) / 2;

            if (c.pos === 'series') {
                if (c.kind === 'L') {
                    line(xa, top, xm - 16, top);
                    p.push(`<path d="${inductorH(xm, top)}" stroke="#38bdf8"/>`);
                    line(xm + 16, top, xb, top);
                } else {
                    line(xa, top, xm - 4, top);
                    p.push(`<line x1="${f1(xm - 4)}" y1="${top - 11}" x2="${f1(xm - 4)}" y2="${top + 11}" stroke="#38bdf8"/>`);
                    p.push(`<line x1="${f1(xm + 4)}" y1="${top - 11}" x2="${f1(xm + 4)}" y2="${top + 11}" stroke="#38bdf8"/>`);
                    line(xm + 4, top, xb, top);
                }
                txt(xm, top - 17, c.name);
            } else {
                line(xa, top, xb, top);
                p.push(`<circle cx="${f1(xm)}" cy="${top}" r="2.6" fill="#cbd5e1"/>`);
                if (c.kind === 'C') {
                    line(xm, top, xm, midY - 3);
                    p.push(`<line x1="${f1(xm - 12)}" y1="${f1(midY - 3)}" x2="${f1(xm + 12)}" y2="${f1(midY - 3)}" stroke="#38bdf8"/>`);
                    p.push(`<line x1="${f1(xm - 12)}" y1="${f1(midY + 3)}" x2="${f1(xm + 12)}" y2="${f1(midY + 3)}" stroke="#38bdf8"/>`);
                    line(xm, midY + 3, xm, gnd);
                    txt(xm + 16, midY + 4, c.name);
                } else {
                    const yTop = midY - 16;
                    line(xm, top, xm, yTop);
                    p.push(`<path d="${inductorV(xm, yTop)}" stroke="#38bdf8"/>`);
                    line(xm, midY + 16, xm, gnd);
                    txt(xm + 14, midY + 4, c.name);
                }
            }
        }

        // Load resistor R_L
        line(xEnd, top, loadX, top);
        const ry = top + 16;
        line(loadX, top, loadX, ry);
        p.push(`<rect x="${f1(loadX - 6)}" y="${ry}" width="12" height="30" rx="2" stroke="#38bdf8" fill="none"/>`);
        line(loadX, ry + 30, loadX, gnd);
        txt(loadX + 10, ry + 19, 'RL', '#94a3b8', 9);

        host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${p.join('')}</svg>`;
    }

    function drawLcGraph(canvas, comps, fc, Rs, RL, n) {
        const g = prepCanvas(canvas);
        if (!g) return;
        const { ctx, w, h } = g;
        if (!(fc > 0 && Rs > 0 && RL > 0) || !comps || !comps.length || !isFinite(fc)) {
            canvasMessage(ctx, w, h, 'Enter cutoff frequency and system R to draw the response');
            return;
        }
        const { xFor, yFor, floor } = filterGrid(ctx, w, h, fc, n);

        ctx.beginPath();
        const N = 360;
        for (let i = 0; i <= N; i++) {
            const f = fc * Math.pow(10, (i / N * 4) - 2);
            const mag = lcGainAt(f, comps, Rs, RL);
            const db = mag > 0 ? 20 * Math.log10(mag) : -1e6;
            const x = xFor(i / N);
            const y = yFor(db);
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.stroke();

        const magC = lcGainAt(fc, comps, Rs, RL);
        const dbC = magC > 0 ? 20 * Math.log10(magC) : floor;
        drawMarker(ctx, xFor(0.5), yFor(dbC), w, 'f_c ' + fmtHz(fc) + ' (' + fmtNum(Math.max(floor, dbC), 3) + ' dB)');
    }

    // ---------------- Voltage divider ----------------
    function vdRead() {
        const rlRaw = num('calcVdRL');
        return {
            Vin: num('calcVdVin') * unitVal('calcVdVinUnit'),
            R1: num('calcVdR1') * unitVal('calcVdR1Unit'),
            R2: num('calcVdR2') * unitVal('calcVdR2Unit'),
            RL: rlRaw > 0 ? rlRaw * unitVal('calcVdRLUnit') : 0
        };
    }
    function dividerUpdate() {
        const out = el('calcVdOut');
        const { Vin, R1, R2, RL } = vdRead();
        if (!(isFinite(Vin) && isFinite(R1) && isFinite(R2) && R1 >= 0 && R2 > 0)) {
            if (out) out.textContent = 'Enter Vin, R1 and R2 (R1 may be 0).';
            drawDivider(el('calcVdGraph'), NaN, NaN, NaN, NaN);
            return;
        }
        const R2eff = RL > 0 ? (R2 * RL) / (R2 + RL) : R2;
        const Vout = Vin * R2eff / (R1 + R2eff);
        const ratio = Vin !== 0 ? Vout / Vin : 0;
        const I = Vin / (R1 + R2eff);
        const Vunloaded = Vin * R2 / (R1 + R2);
        let html = `<strong>V<sub>out</sub> = ${fmtVolt(Vout)}</strong><br>`
            + `Ratio = ${fmtNum(ratio)} (${fmtNum(ratio * 100, 3)}%) · I = ${fmtAmp(I)}<br>`
            + `P<sub>Vin</sub> = ${fmtWatt(Vin * I)}`;
        if (RL > 0) {
            html += `<br>R2||RL = ${fmtOhm(R2eff)} · unloaded Vout = ${fmtVolt(Vunloaded)}`;
        }
        if (out) out.innerHTML = html;
        drawDivider(el('calcVdGraph'), Vin, R1, R2, RL);
    }

    function vdSolve(which) {
        const out = el('calcVdOut');
        const { Vin, R1, R2, RL } = vdRead();
        const target = num('calcVdTarget') * unitVal('calcVdTargetUnit');
        const hint = (msg) => {
            dividerUpdate();
            if (out) out.innerHTML += `<br><span class="calc-hint">${msg}</span>`;
        };
        if (!(Vin > 0 && target > 0) || !isFinite(Vin) || !isFinite(target)) {
            hint('Enter positive Vin and target Vout first.');
            return;
        }
        if (target >= Vin) {
            hint(`Target Vout must be below Vin (${fmtVolt(Vin)}) — a passive divider cannot exceed the input.`);
            return;
        }
        if (which === 'r1') {
            if (!(R2 > 0) || !isFinite(R2)) {
                hint('Enter positive R2 first.');
                return;
            }
            const rb = RL > 0 ? (R2 * RL) / (R2 + RL) : R2;
            applyField('calcVdR1', 'calcVdR1Unit', rb * (Vin - target) / target, R_UNITS);
        } else {
            if (!(R1 > 0) || !isFinite(R1)) {
                hint('Enter positive R1 first.');
                return;
            }
            const rb = target * R1 / (Vin - target);
            if (RL > 0 && rb >= RL) {
                hint(`Target needs a bottom resistance of ${fmtOhm(rb)}, which is not below R_L = ${fmtOhm(RL)} — no finite R2 can reach it.`);
                return;
            }
            const r2 = RL > 0 ? 1 / (1 / rb - 1 / RL) : rb;
            applyField('calcVdR2', 'calcVdR2Unit', r2, R_UNITS);
        }
        dividerUpdate();
        savePrefs();
    }

    function drawDivider(canvas, Vin, R1, R2, RL) {
        const g = prepCanvas(canvas);
        if (!g) return;
        const { ctx, w, h } = g;
        if (!(Vin > 0 && R1 >= 0 && R2 > 0) || !isFinite(Vin) || !isFinite(R1) || !isFinite(R2)) {
            canvasMessage(ctx, w, h, 'Enter Vin, R1 and R2 to draw the output');
            return;
        }
        const padL = 48, padR = 14, padT = 14, padB = 28;
        const pw = w - padL - padR;
        const ph = h - padT - padB;
        const xFor = (t) => padL + t * pw;
        const yFor = (v) => padT + (1 - v / Vin) * ph;

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
        ctx.fillStyle = '#94a3b8';
        ctx.lineWidth = 1;
        ctx.textAlign = 'right';
        for (let i = 0; i <= 4; i++) {
            const q = i / 4;
            const y = yFor(Vin * q);
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(padL + pw, y);
            ctx.stroke();
            ctx.fillText(Math.round(q * 100) + '%', padL - 6, y);
        }
        ctx.textAlign = 'center';
        for (let k = -2; k <= 2; k++) {
            const t = (k + 2) / 4;
            const x = xFor(t);
            ctx.beginPath();
            ctx.moveTo(x, padT);
            ctx.lineTo(x, padT + ph);
            ctx.stroke();
            ctx.fillText(fmtOhm(R2 * Math.pow(10, k)), x, h - 10);
        }

        ctx.beginPath();
        const N = 320;
        for (let i = 0; i <= N; i++) {
            const t = i / N;
            const r2var = R2 * Math.pow(10, (t * 4) - 2);
            const r2eff = RL > 0 ? (r2var * RL) / (r2var + RL) : r2var;
            const v = Vin * r2eff / (R1 + r2eff);
            const x = xFor(t);
            const y = yFor(v);
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.stroke();

        const r2effNow = RL > 0 ? (R2 * RL) / (R2 + RL) : R2;
        const vNow = Vin * r2effNow / (R1 + r2effNow);
        const xc = xFor(0.5);
        const yc = yFor(vNow);
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(xc, yc, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.textAlign = 'left';
        ctx.fillStyle = '#cbd5e1';
        ctx.fillText(fmtVolt(vNow), Math.min(xc + 8, w - 82), Math.max(padT + 10, yc - 10));
    }

    // ---------------- Resistor network ----------------
    function suffixMult(ch) {
        if (ch === 'M') return 1e6;
        if (ch === 'm') return 1e-3;
        if (ch === 'k' || ch === 'K') return 1e3;
        return 1;
    }
    function parseResistorList(str) {
        // Decimal comma with a unit suffix: "4,7k" is one resistor, while
        // "10,4k7" stays a list because a digit follows the unit letter.
        const norm = String(str || '').replace(/(\d),(\d+)([rRkKmM])(?![0-9A-Za-z])/g, '$1.$2$3');
        const toks = norm.split(/[\s,;]+/).filter(Boolean);
        if (!toks.length) return { error: 'Enter at least one resistor.' };
        const values = [];
        for (const raw of toks) {
            const t = raw.trim().replace(/Ω|ohm|ом/gi, '');
            let val = NaN;
            let m = t.match(/^(\d+)([rRkKmM])(\d+)$/); // 4k7 / 1M2 notation
            if (m) {
                val = parseFloat(m[1] + '.' + m[3]) * suffixMult(m[2]);
            } else {
                m = t.match(/^([0-9]*\.?[0-9]+)([rRkKmM])?$/);
                if (m) val = parseFloat(m[1]) * (m[2] ? suffixMult(m[2]) : 1);
            }
            if (!isFinite(val) || val <= 0) return { error: `Invalid resistor: ${raw}` };
            values.push(val);
        }
        return { values };
    }
    function resistorUpdate() {
        const out = el('calcResOut');
        const parsed = parseResistorList(el('calcResList')?.value);
        const series = el('calcResSeries')?.value || 'E24';
        let html = '';
        let bars = [];
        if (parsed.error) {
            html = `<span class="calc-hint">${parsed.error}</span>`;
        } else {
            const arr = parsed.values;
            const sum = arr.reduce((a, b) => a + b, 0);
            const par = 1 / arr.reduce((a, b) => a + 1 / b, 0);
            html = `<strong>Series = ${fmtOhm(sum)}</strong> · Parallel = <strong>${fmtOhm(par)}</strong><br>`
                + `Count: ${arr.length} resistor${arr.length > 1 ? 's' : ''}`;
            bars.push({ label: 'Series', value: sum, color: '#38bdf8' });
            bars.push({ label: 'Parallel', value: par, color: '#22c55e' });
        }
        const target = num('calcE24Target') * unitVal('calcE24Unit');
        if (target > 0 && isFinite(target)) {
            const near = snapToSeries(target, series);
            if (near !== null) {
                const err = pctDiff(near, target);
                html += `<br>Nearest ${series} to ${fmtOhm(target)}: <strong>${fmtOhm(near)}</strong> `
                    + `(${fmtPct(err)})`;
                bars.push({ label: `${series} nearest`, value: near, color: '#f59e0b' });
            }
        }
        if (out) out.innerHTML = html;
        drawResGraph(el('calcResGraph'), bars);
    }

    function drawResGraph(canvas, bars) {
        const g = prepCanvas(canvas);
        if (!g) return;
        const { ctx, w, h } = g;
        if (!bars.length) {
            canvasMessage(ctx, w, h, 'Enter valid resistors to draw the chart');
            return;
        }
        const logs = bars.map(b => Math.log10(b.value));
        let lo = Math.min(...logs) - 0.15;
        let hi = Math.max(...logs) + 0.15;
        if (hi - lo < 0.5) { lo -= 0.25; hi += 0.25; }
        const padL = 96, padR = 76, padT = 14, padB = 14;
        const maxW = w - padL - padR;
        const rowH = (h - padT - padB) / bars.length;
        const barH = Math.min(26, rowH - 10);

        for (let i = 0; i < bars.length; i++) {
            const b = bars[i];
            const y = padT + i * rowH + (rowH - barH) / 2;
            const frac = (Math.log10(b.value) - lo) / (hi - lo);
            const bw = Math.max(3, maxW * Math.max(0, Math.min(1, frac)));
            ctx.fillStyle = '#cbd5e1';
            ctx.textAlign = 'right';
            ctx.fillText(b.label, padL - 10, y + barH / 2);
            ctx.fillStyle = b.color;
            roundRect(ctx, padL, y, bw, barH, 4);
            ctx.fill();
            ctx.textAlign = 'left';
            ctx.fillStyle = '#e2e8f0';
            const label = fmtOhm(b.value);
            if (bw > maxW * 0.45) {
                ctx.fillStyle = '#04121f';
                ctx.fillText(label, padL + 8, y + barH / 2);
            } else {
                ctx.fillText(label, padL + bw + 8, y + barH / 2);
            }
        }
    }

    // ---------------- Series RLC ----------------
    function lcRead() {
        return {
            L: num('calcRlcL') * unitVal('calcRlcLUnit'),
            C: num('calcRlcC') * unitVal('calcRlcCUnit'),
            R: num('calcRlcR') * unitVal('calcRlcRUnit')
        };
    }
    function rlcUpdate() {
        const out = el('calcRlcOut');
        const { L, C, R } = lcRead();
        const series = el('calcRlcSeries')?.value || 'off';
        if (!(L > 0 && C > 0) || !isFinite(L) || !isFinite(C)) {
            if (out) out.textContent = 'Enter positive L and C to see the resonant frequency.';
            drawRlc(el('calcRlcGraph'), NaN, NaN, NaN);
            return;
        }
        const f0 = 1 / (2 * Math.PI * Math.sqrt(L * C));
        const Z0 = Math.sqrt(L / C);
        const Q = R > 0 ? Z0 / R : Infinity;
        const BW = R > 0 ? f0 / Q : 0;
        let html = `<strong>f<sub>0</sub> = ${fmtHz(f0)}</strong><br>`
            + `Z<sub>0</sub> = ${fmtOhm(Z0)} · Q = ${isFinite(Q) ? fmtNum(Q) : '∞'}<br>`
            + `BW = ${isFinite(BW) ? fmtHz(BW) : '0 Hz'}`;
        if (!(R > 0)) html += '<br><span class="calc-hint">R = 0: ideal lossless resonance (Q = ∞).</span>';
        if (series !== 'off') {
            const Ls = snapToSeries(L, series), Cs = snapToSeries(C, series);
            if (Ls && Cs) {
                const f0s = 1 / (2 * Math.PI * Math.sqrt(Ls * Cs));
                const same = Math.abs(Ls - L) <= L * 1e-9 && Math.abs(Cs - C) <= C * 1e-9;
                html += `<br>Nearest ${series}: L = ${fmtHenr(Ls)}, C = ${fmtFarad(Cs)} → f<sub>0</sub> = ${fmtHz(f0s)}`;
                if (same) html += ' <span style="color:#4ade80;">(already standard)</span>';
                else html += ' <button type="button" class="calc-apply" id="btnRlcApplyStd" title="Replace L and C with the nearest standard values">Apply</button>';
            }
        }
        if (out) out.innerHTML = html;
        drawRlc(el('calcRlcGraph'), L, C, R);
    }

    function rlcApplyStd() {
        const { L, C } = lcRead();
        const series = el('calcRlcSeries')?.value || 'off';
        if (series === 'off' || !(L > 0 && C > 0)) return;
        const Ls = snapToSeries(L, series), Cs = snapToSeries(C, series);
        if (!Ls || !Cs) return;
        applyField('calcRlcL', 'calcRlcLUnit', Ls, L_UNITS);
        applyField('calcRlcC', 'calcRlcCUnit', Cs, C_UNITS);
        rlcUpdate();
        savePrefs();
    }

    function rlcSolve(which) {
        const out = el('calcRlcOut');
        const { L, C } = lcRead();
        const target = num('calcRlcF0') * unitVal('calcRlcF0Unit');
        const hint = (msg) => {
            rlcUpdate();
            if (out) out.innerHTML += `<br><span class="calc-hint">${msg}</span>`;
        };
        if (!(target > 0) || !isFinite(target)) {
            hint('Enter a positive target f0 first.');
            return;
        }
        const w2 = Math.pow(2 * Math.PI * target, 2);
        if (which === 'l') {
            if (!(C > 0) || !isFinite(C)) {
                hint('Enter positive C first.');
                return;
            }
            applyField('calcRlcL', 'calcRlcLUnit', 1 / (w2 * C), L_UNITS);
        } else {
            if (!(L > 0) || !isFinite(L)) {
                hint('Enter positive L first.');
                return;
            }
            applyField('calcRlcC', 'calcRlcCUnit', 1 / (w2 * L), C_UNITS);
        }
        rlcUpdate();
        savePrefs();
    }

    function drawRlc(canvas, L, C, R) {
        const g = prepCanvas(canvas);
        if (!g) return;
        const { ctx, w, h } = g;
        if (!(L > 0 && C > 0) || !isFinite(L) || !isFinite(C)) {
            canvasMessage(ctx, w, h, 'Enter L and C to draw the impedance');
            return;
        }
        const f0 = 1 / (2 * Math.PI * Math.sqrt(L * C));
        const Rg = R > 0 && isFinite(R) ? R : 0.05;
        const padL = 52, padR = 14, padT = 14, padB = 28;
        const pw = w - padL - padR;
        const ph = h - padT - padB;
        const xFor = (t) => padL + t * pw;

        const N = 360;
        const zs = [];
        let zMin = Infinity, zMax = 0;
        for (let i = 0; i <= N; i++) {
            const f = f0 * Math.pow(10, (i / N * 4) - 2);
            const wL = 2 * Math.PI * f * L;
            const wC = 1 / (2 * Math.PI * f * C);
            const z = Math.sqrt(Rg * Rg + (wL - wC) * (wL - wC));
            zs.push(z);
            if (z < zMin) zMin = z;
            if (z > zMax) zMax = z;
        }
        let lo = Math.log10(Math.max(zMin * 0.7, 1e-6));
        let hi = Math.log10(zMax * 1.35);
        if (hi - lo < 0.6) { lo -= 0.3; hi += 0.3; }
        const yFor = (z) => padT + (hi - Math.log10(Math.max(z, 1e-9))) / (hi - lo) * ph;

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
        ctx.fillStyle = '#94a3b8';
        ctx.lineWidth = 1;
        ctx.textAlign = 'right';
        for (let p = Math.floor(lo); p <= Math.ceil(hi); p++) {
            if (p < lo || p > hi) continue;
            const y = yFor(Math.pow(10, p));
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(padL + pw, y);
            ctx.stroke();
            ctx.fillText(fmtOhm(Math.pow(10, p)), padL - 6, y);
        }
        ctx.textAlign = 'center';
        for (let k = -2; k <= 2; k++) {
            const t = (k + 2) / 4;
            const x = xFor(t);
            ctx.beginPath();
            ctx.moveTo(x, padT);
            ctx.lineTo(x, padT + ph);
            ctx.stroke();
            ctx.fillText(fmtHz(f0 * Math.pow(10, k)), x, h - 10);
        }

        ctx.beginPath();
        for (let i = 0; i <= N; i++) {
            const x = xFor(i / N);
            const y = yFor(zs[i]);
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.stroke();

        const xc = xFor(0.5);
        const yr = yFor(Rg);
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
        ctx.beginPath();
        ctx.moveTo(xc, padT);
        ctx.lineTo(xc, padT + ph);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(xc, yr, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.textAlign = 'left';
        ctx.fillStyle = '#cbd5e1';
        ctx.fillText('f0 ' + fmtHz(f0), Math.min(xc + 8, w - 100), padT + 10);
    }

    // ---------------- Dispatch & events ----------------
    function recalcActive() {
        savePrefs();
        if (activeScheme === 'rc') rcUpdate();
        else if (activeScheme === 'lc') lcFilterUpdate();
        else if (activeScheme === 'divider') dividerUpdate();
        else if (activeScheme === 'resistors') resistorUpdate();
        else if (activeScheme === 'rlc') rlcUpdate();
    }

    el('btnRcSolveF')?.addEventListener('click', () => { rcSolve('f'); savePrefs(); });
    el('btnRcSolveR')?.addEventListener('click', () => { rcSolve('r'); savePrefs(); });
    el('btnRcSolveC')?.addEventListener('click', () => { rcSolve('c'); savePrefs(); });
    el('btnVdSolveR1')?.addEventListener('click', () => vdSolve('r1'));
    el('btnVdSolveR2')?.addEventListener('click', () => vdSolve('r2'));
    el('btnRlcSolveL')?.addEventListener('click', () => rlcSolve('l'));
    el('btnRlcSolveC')?.addEventListener('click', () => rlcSolve('c'));

    panel.addEventListener('input', recalcActive);
    panel.addEventListener('change', recalcActive);

    // Copy helpers, divider swap, reset, select-on-focus
    async function copyText(text) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch (err) { /* ignore */ }
            ta.remove();
            return ok;
        }
    }
    function flashBtn(btn, text) {
        const old = btn.textContent;
        btn.textContent = text;
        setTimeout(() => { btn.textContent = old; }, 1200);
    }
    const OUT_IDS = { rc: 'calcRcOut', lc: 'calcLcOut', divider: 'calcVdOut', resistors: 'calcResOut', rlc: 'calcRlcOut' };
    function resultText() {
        const out = OUT_IDS[activeScheme] ? el(OUT_IDS[activeScheme]) : null;
        let t = (TITLES[activeScheme] || 'Calculator') + '\n' + (out ? out.innerText.trim() : '');
        if (activeScheme === 'lc') {
            const pills = [...panel.querySelectorAll('#calcLcComps .calc-comp-pill')]
                .map(p => {
                    const n = p.querySelector('.calc-comp-name');
                    const v = p.querySelector('.calc-comp-val');
                    return n && v ? `${n.textContent} ${v.textContent}`.replace(/\s+/g, ' ').trim()
                        : p.innerText.replace(/\s+/g, ' ').trim();
                });
            if (pills.length) t += '\n' + pills.join('\n');
        }
        return t;
    }
    el('btnCalcCopy')?.addEventListener('click', async (e) => {
        if (await copyText(resultText())) flashBtn(e.currentTarget, 'Copied');
    });
    function resetCurrentScheme() {
        if (!activeScheme) return;
        const page = panel.querySelector(`.calc-page[data-page="${activeScheme}"]`);
        if (page) {
            page.querySelectorAll('input[id], select[id]').forEach(f => {
                if (defaultVals[f.id] !== undefined) f.value = defaultVals[f.id];
            });
        }
        recalcActive();
    }
    el('btnCalcReset')?.addEventListener('click', resetCurrentScheme);
    el('btnCalcResetAll')?.addEventListener('click', () => {
        try { localStorage.removeItem(PREF_KEY); } catch (err) { /* ignore */ }
        prefFields.forEach(f => { f.value = defaultVals[f.id]; });
        savedPrefs = {};
        if (activeScheme) recalcActive();
    });
    el('btnVdSwapR')?.addEventListener('click', () => {
        const swap = (a, b) => {
            const ea = el(a), eb = el(b);
            if (ea && eb) { const t = ea.value; ea.value = eb.value; eb.value = t; }
        };
        swap('calcVdR1', 'calcVdR2');
        swap('calcVdR1Unit', 'calcVdR2Unit');
        dividerUpdate();
        savePrefs();
    });
    panel.addEventListener('click', async (e) => {
        const t = e.target;
        if (!t.closest) return;
        if (t.closest('#btnRcApplyStd')) { rcApplyStd(); return; }
        if (t.closest('#btnRlcApplyStd')) { rlcApplyStd(); return; }
        const pill = t.closest('.calc-comp-pill');
        if (!pill) return;
        const val = pill.querySelector('.calc-comp-val');
        if (!val) return;
        if (await copyText(val.innerText.trim())) {
            pill.classList.add('copied');
            clearTimeout(pill._copiedTimer);
            pill._copiedTimer = setTimeout(() => pill.classList.remove('copied'), 1100);
        }
    });
    panel.addEventListener('focusin', (e) => {
        if (e.target.matches && e.target.matches('input')) e.target.select();
    });

    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            if (activeScheme) recalcActive();
        }, 160);
    });

    const startScheme = TITLES[savedPrefs.__active] ? savedPrefs.__active : null;
    if (startScheme) showScheme(startScheme);
    else showChooser(false);
});
