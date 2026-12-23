import { correlateEcho } from "@genesiscz/utils/meetings/echo";

/**
 * How much of the microphone's sound is the call from the loudspeakers. `correlateEcho` knows one delay and one gain,
 * and in a room that explains little: the walls answer for a quarter of a second, and in seven recordings
 * with loudspeakers most of the echo stayed far below the limit. So its delay is the start, and a short room response is fitted from there. What the
 * response predicts is echo; a voice in the room is what is left.
 */

/** Both tracks are compared at this rate. */
export const ECHO_RATE = 2000;
/** The answer has one value per this many seconds, each measured over twice that time. */
export const ECHO_CELL_SEC = 0.5;
/** The two tracks have clocks of their own, and one can be corrected by half a second while the other is not. */
const MAX_LAG_MS = 1000;
/** How far the sound of one track may lie outside the other's: the delay and the response. */
export const ECHO_REACH_SEC = 1.5;
/** The response: 300 ms, of which 30 ms before the found delay. 100 ms found 62 % of the echo, 300 ms finds 95 %. */
const TAPS = 600;
const BEFORE = 60;
/** Keeps the fit stable where the call has no energy. */
const LOADING = 1.001;

/** Solves the Toeplitz system of a least-squares filter (Levinson's recursion). `auto` is the first row. */
function solveToeplitz(auto: Float64Array, cross: Float64Array): Float64Array {
    const size = auto.length;
    const filter = new Float64Array(size);
    let error = auto[0]!;
    if (!(error > 0)) {
        return filter;
    }

    filter[0] = cross[0]! / error;
    let predictor = new Float64Array(size);
    predictor[0] = 1;
    for (let n = 1; n < size; n++) {
        let sum = 0;
        for (let i = 0; i < n; i++) {
            sum += predictor[i]! * auto[n - i]!;
        }

        const reflection = -sum / error;
        const next = predictor.slice();
        for (let i = 1; i <= n; i++) {
            next[i] = predictor[i]! + reflection * predictor[n - i]!;
        }

        predictor = next;
        error *= 1 - reflection * reflection;
        if (!(error > 0)) {
            return filter;
        }

        let rest = cross[n]!;
        for (let i = 0; i < n; i++) {
            rest -= filter[i]! * auto[n - i]!;
        }

        for (let i = 0; i <= n; i++) {
            filter[i] = filter[i]! + (rest / error) * predictor[n - i]!;
        }
    }

    return filter;
}

/** The call as the microphone would hear it through the best room response, by least squares over the whole signal. */
function predictedEcho(mic: Float32Array, call: Float32Array): Float32Array {
    const { length } = mic;
    const lag = Math.round(
        (correlateEcho({ mic, call, rate: ECHO_RATE, maxLagMs: MAX_LAG_MS }).lagMs * ECHO_RATE) / 1000
    );
    const auto = new Float64Array(TAPS);
    const cross = new Float64Array(TAPS);
    for (let tap = 0; tap < TAPS; tap++) {
        let own = 0;
        for (let i = tap; i < length; i++) {
            own += call[i]! * call[i - tap]!;
        }

        auto[tap] = own;
        const offset = BEFORE - lag - tap;
        let both = 0;
        for (let i = Math.max(0, -offset); i < Math.min(length, length - offset); i++) {
            both += mic[i]! * call[i + offset]!;
        }

        cross[tap] = both;
    }

    auto[0] = auto[0]! * LOADING;
    const response = solveToeplitz(auto, cross);
    const echo = new Float32Array(length);
    for (let tap = 0; tap < TAPS; tap++) {
        const gain = response[tap]!;
        const offset = BEFORE - lag - tap;
        for (let i = Math.max(0, -offset); i < Math.min(length, length - offset); i++) {
            echo[i] = echo[i]! + gain * call[i + offset]!;
        }
    }

    return echo;
}

/**
 * The part of the microphone's energy that the call explains, 0 to 1, for each cell of `ECHO_CELL_SEC`. Both signals
 * have `ECHO_RATE`, the same length and the same second 0. About a minute of sound is enough for the fit.
 */
export function echoShares(mic: Float32Array, call: Float32Array): number[] {
    const cell = ECHO_CELL_SEC * ECHO_RATE;
    const cells = Math.ceil(mic.length / cell);
    if (mic.length !== call.length) {
        throw new RangeError("The echo of a call needs two signals of one length");
    }

    if (!call.some((value) => value !== 0)) {
        return new Array<number>(cells).fill(0);
    }

    const echo = predictedEcho(mic, call);
    return Array.from({ length: cells }, (_, index) => {
        let heard = 0;
        let left = 0;
        for (let i = Math.max(0, (index - 0.5) * cell); i < Math.min(mic.length, (index + 1.5) * cell); i++) {
            heard += mic[i]! ** 2;
            left += (mic[i]! - echo[i]!) ** 2;
        }

        return heard > 0 ? Math.max(0, 1 - left / heard) : 0;
    });
}
