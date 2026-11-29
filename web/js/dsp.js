// Shared DSP helpers for MicroTester.
//
// The FFT lives here because two features need it:
//   - sdr.js        : the SDR demodulation chain (overlap-save masked FFT)
//   - spectrum.js   : the oscilloscope spectrum analyzer
// Keeping one implementation avoids two subtly different FFTs drifting apart.
//
// The transform is an iterative in-place radix-2 DIT with precomputed
// twiddles and a bit-reversal table (the same one the SDR used before).

window.MTDsp = (function () {
    'use strict';

    /**
     * Precompute the twiddle factors and the bit-reversal permutation for a
     * radix-2 FFT of size N (N must be a power of two).
     */
    function buildFftTables(N) {
        const twC = new Float32Array(N / 2);
        const twS = new Float32Array(N / 2);
        for (let k = 0; k < N / 2; k++) {
            const a = (2 * Math.PI * k) / N;
            twC[k] = Math.cos(a);
            twS[k] = Math.sin(a);
        }
        const rev = new Uint16Array(N);
        for (let i = 0; i < N; i++) {
            let r = 0;
            for (let b = 1; b < N; b <<= 1) { r <<= 1; if (i & b) r |= 1; }
            rev[i] = r;
        }
        return { twC, twS, rev, N };
    }

    /**
     * In-place complex FFT.
     * @param re    real part (Float32Array, length >= N)
     * @param im    imaginary part (Float32Array, length >= N)
     * @param N     transform size (power of two)
     * @param tables table set from buildFftTables(N)
     * @param inverse true for the inverse transform (scaled by 1/N)
     */
    function fftInPlace(re, im, N, tables, inverse) {
        const twC = tables.twC, twS = tables.twS, rev = tables.rev;

        // Bit-reversal permutation
        for (let i = 0; i < N; i++) {
            const j = rev[i];
            if (i < j) {
                let t = re[i]; re[i] = re[j]; re[j] = t;
                t = im[i]; im[i] = im[j]; im[j] = t;
            }
        }

        // Butterflies
        for (let len = 2; len <= N; len <<= 1) {
            const half = len >> 1;
            const step = N / len;
            const sgn = inverse ? -1 : 1; // forward twiddle e^{-j}, inverse e^{+j}
            for (let i = 0; i < N; i += len) {
                for (let j = 0; j < half; j++) {
                    const wi = j * step;
                    const c = twC[wi];
                    const s = twS[wi] * sgn;
                    const a = i + j, b = a + half;
                    const xr = re[b], xi = im[b];
                    const tr = xr * c + xi * s;   // (x)·e^{-jθ}: Re
                    const ti = xi * c - xr * s;   // Im
                    re[b] = re[a] - tr; im[b] = im[a] - ti;
                    re[a] += tr; im[a] += ti;
                }
            }
        }

        if (inverse) {
            const g = 1 / N;
            for (let i = 0; i < N; i++) { re[i] *= g; im[i] *= g; }
        }
    }

    /** Symmetric Hann window (coherent gain 0.5, ENBW 1.5 bins). */
    function hannWindow(N) {
        const w = new Float32Array(N);
        for (let i = 0; i < N; i++) {
            w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
        }
        return w;
    }

    /** Sum of the window samples - used to normalise the FFT magnitude. */
    function windowSum(w) {
        let s = 0;
        for (let i = 0; i < w.length; i++) s += w[i];
        return s;
    }

    /** Largest power of two <= n (and >= 1). */
    function prevPow2(n) {
        let p = 1;
        while (p * 2 <= n) p *= 2;
        return p;
    }

    return { buildFftTables, fftInPlace, hannWindow, windowSum, prevPow2 };
})();
