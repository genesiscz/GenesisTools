import { clamp, eventsOf, highestIn, meanIn, round, smooth, zAboveUsual } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { shareOf, VOICE_ASKS, whoseVoice } from "./whose-voice";

/** One bang is over at once; what is still loud a second later is a moment. */
const OVER_STEPS = 3;
/** The sound of a stream is pressed against its ceiling, so even its loudest second is only this far over the usual. */
const LOUDEST_Z = 2.6;
const BEFORE_SEC = 600;

/** It gets loud and stays loud for some seconds, whoever makes the noise: he, the game or the others in the call. */
export class LoudSignal extends ClipSignal {
    readonly id = "loud";
    readonly title = "Loud moments";
    readonly group = "voice";
    readonly reason = "sound";
    readonly needs = ["sound"] as const;
    override readonly weight = 6;
    readonly words = {
        noun: "loud moment",
        phrase: "it gets much louder than usual",
        none: "it never gets louder than usual",
    };

    override readonly after = VOICE_ASKS;

    measure(input: SignalInput): SignalSpan[] {
        const { tracks } = input;

        if (!tracks) {
            return [];
        }

        const levels = smooth(tracks.column("db"), OVER_STEPS);
        // Against the whole recording: a loud half hour is full of moments, and a quiet one has none.
        const usual = zAboveUsual(levels, { floor: 2, stepSec: STEP_SEC });
        return eventsOf(usual, { open: 1, keep: 0.7, gap: 4 }).map(({ from, to, peak, top }) => {
            const level = highestIn(levels, from, to) ?? 0;
            const before = meanIn(levels, Math.round(from - BEFORE_SEC / STEP_SEC), from) ?? level;
            const isFilm = whoseVoice(input, from * STEP_SEC, to * STEP_SEC) === "film";
            const score = clamp((top - 0.8) / (LOUDEST_Z - 0.8));
            return {
                fromSec: from * STEP_SEC,
                toSec: to * STEP_SEC,
                peakSec: peak * STEP_SEC,
                score: round(score * shareOf(isFilm ? "film" : "his")),
                sure: 0.85,
                say: `it gets loud${isFilm ? " in what he watches" : ""}, ${Math.max(1, Math.round(level - before))} dB over the last minutes`,
            };
        });
    }
}
