import { RATE, type Stereo } from "./dsp";

/** Third-octave centres from 25 Hz to 16 kHz. */
export const BANDS = Array.from({ length: 29 }, (_, i) => 1000 * 2 ** ((i - 16) / 3));

/** In-place radix-2 FFT. `re` and `im` have the same power-of-two length. */
export function fft(re: Float64Array, im: Float64Array): void {
    const size = re.length;

    for (let i = 1, j = 0; i < size; i++) {
        let bit = size >> 1;

        for (; j & bit; bit >>= 1) {
            j ^= bit;
        }

        j ^= bit;

        if (i < j) {
            [re[i], re[j]] = [re[j], re[i]];
            [im[i], im[j]] = [im[j], im[i]];
        }
    }

    for (let span = 2; span <= size; span <<= 1) {
        const angle = (-2 * Math.PI) / span;
        const stepRe = Math.cos(angle);
        const stepIm = Math.sin(angle);
        const half = span >> 1;

        for (let start = 0; start < size; start += span) {
            let wr = 1;
            let wi = 0;

            for (let k = start; k < start + half; k++) {
                const tr = re[k + half] * wr - im[k + half] * wi;
                const ti = re[k + half] * wi + im[k + half] * wr;
                re[k + half] = re[k] - tr;
                im[k + half] = im[k] - ti;
                re[k] += tr;
                im[k] += ti;
                const next = wr * stepRe - wi * stepIm;
                wi = wr * stepIm + wi * stepRe;
                wr = next;
            }
        }
    }
}

export interface BandLevels {
    /** Power of each band against the whole signal, in dB. */
    level: number[];
    /** Side power against mid power of each band, in dB. 0 is as wide as it is centred. */
    side: number[];
}

/** Average third-octave balance between two points in time. */
export function bandLevels(buffer: Stereo, from = 0, to = buffer.left.length): BandLevels {
    const size = 16384;
    const mid = new Float64Array(BANDS.length);
    const side = new Float64Array(BANDS.length);
    // Audio shorter than one transform is read whole, under a window of its own length.
    const span = Math.min(size, to - from);
    const window = Float64Array.from({ length: span }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / span));
    const bandOf = Int16Array.from({ length: size / 2 }, (_, bin) => {
        const index = Math.round(Math.log2(((bin || 1e-9) * RATE) / size / 1000) * 3) + 16;
        return index >= 0 && index < BANDS.length ? index : -1;
    });

    for (let start = from; span > 0 && start + span <= to; start += size / 2) {
        // The mid is the real part and the side is the imaginary part, so one transform reads both.
        const re = new Float64Array(size);
        const im = new Float64Array(size);

        for (let n = 0; n < span; n++) {
            re[n] = (buffer.left[start + n] + buffer.right[start + n]) * 0.5 * window[n];
            im[n] = (buffer.left[start + n] - buffer.right[start + n]) * 0.5 * window[n];
        }

        fft(re, im);

        for (let bin = 1; bin < size / 2; bin++) {
            const band = bandOf[bin];

            if (band < 0) {
                continue;
            }

            const other = size - bin;
            mid[band] += ((re[bin] + re[other]) ** 2 + (im[bin] - im[other]) ** 2) / 4;
            side[band] += ((im[bin] + im[other]) ** 2 + (re[other] - re[bin]) ** 2) / 4;
        }
    }

    const total = mid.reduce((sum, value, i) => sum + value + side[i], 0) || 1;
    const decibels = (value: number) => 10 * Math.log10(Math.max(value, 1e-12));
    return {
        level: [...mid].map((value, i) => decibels((value + side[i]) / total)),
        side: [...mid].map((value, i) => decibels(side[i] / Math.max(value, 1e-12))),
    };
}
