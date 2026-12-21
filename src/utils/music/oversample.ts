const FACTOR = 4;
const HALF = 32;
const TAPS = HALF * 2 + 1;
/** Samples the two filters delay, at the base rate. The loop below writes that far behind, so nothing moves in time. */
const DELAY = (HALF * 2) / FACTOR;

function bessel(x: number): number {
    let sum = 1;
    let term = 1;

    for (let k = 1; k < 24; k++) {
        term *= (x / 2 / k) ** 2;
        sum += term;
    }

    return sum;
}

/** A Kaiser windowed low-pass at 0.45 of the base rate, with unity gain at 0 Hz. */
const KERNEL = (() => {
    const taps = Float64Array.from({ length: TAPS }, (_, i) => {
        const x = i - HALF;
        const cutoff = 0.45 / FACTOR;
        const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
        return sinc * bessel(6 * Math.sqrt(1 - (x / HALF) ** 2));
    });
    const sum = taps.reduce((total, tap) => total + tap, 0);
    return taps.map((tap) => tap / sum);
})();

/**
 * Bend a channel through `shape` at four times the sample rate. The overtones a curve makes above 24 kHz are filtered
 * away there. At the base rate they would fold back as tones that belong to no note.
 */
export function shapeOversampled(channel: Float32Array, shape: (sample: number) => number): void {
    const total = channel.length;
    const history = new Float64Array(DELAY + 1);
    // The kernel, and the samples of this step that are newer than its first tap.
    const ring = TAPS + FACTOR - 1;
    const fast = new Float64Array(ring);
    let slot = 0;
    let fastSlot = 0;

    for (let n = 0; n < total + DELAY; n++) {
        slot = slot === 0 ? DELAY : slot - 1;
        history[slot] = n < total ? channel[n] : 0;

        for (let phase = 0; phase < FACTOR; phase++) {
            let up = 0;

            for (let tap = phase, at = slot; tap < TAPS; tap += FACTOR) {
                up += KERNEL[tap] * history[at];
                at = at === DELAY ? 0 : at + 1;
            }

            fast[fastSlot] = shape(up * FACTOR);
            fastSlot = fastSlot === ring - 1 ? 0 : fastSlot + 1;
        }

        if (n < DELAY) {
            continue;
        }

        // The newest of the four samples of this step is three later than the one the output lines up with.
        let down = 0;
        let at = fastSlot - FACTOR;
        at = at < 0 ? at + ring : at;

        for (let tap = 0; tap < TAPS; tap++) {
            down += KERNEL[tap] * fast[at];
            at = at === 0 ? ring - 1 : at - 1;
        }

        channel[n - DELAY] = down;
    }
}
