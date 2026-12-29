import { eventsOf, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Cuts are counted over this long. A game is played with one camera, and a film cuts every few seconds. */
const OVER_SEC = 40;
const OPEN_CUTS = 4;
const KEEP_CUTS = 2;
const LEAST_SEC = 15;

/** A film begins or ends: a cut scene of the game, a trailer, a video that he watches. */
export class CutsceneSignal extends ClipSignal {
    readonly id = "cutscene";
    readonly title = "Cut scenes and films";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["glance"] as const;
    readonly words = { noun: "cut scene", phrase: "a cut scene or a film plays", none: "no cut scene plays" };
    override readonly offBecause = "three of its five strongest were a film; the others were a map and a walk";

    measure({ tracks }: SignalInput): SignalSpan[] {
        if (!tracks?.has("cuts")) {
            return [];
        }

        const cuts = tracks.column("cuts");
        const steps = Math.round(OVER_SEC / STEP_SEC);
        const sums = new Float64Array(tracks.length).fill(Number.NaN);
        let sum = 0;

        // The window runs on past the end: near it, as near the start, only a part of it is there to count.
        for (let i = 0; i < tracks.length + Math.floor(steps / 2); i++) {
            sum += cuts[i] || 0;
            sum -= i >= steps ? cuts[i - steps] || 0 : 0;
            const middle = i - Math.floor(steps / 2);

            if (middle >= 0 && middle < tracks.length) {
                sums[middle] = sum;
            }
        }

        return eventsOf(sums, { open: OPEN_CUTS, keep: KEEP_CUTS, gap: Math.round(20 / STEP_SEC) })
            .filter(({ from, to }) => (to - from) * STEP_SEC >= LEAST_SEC)
            .map(({ from, to, top }) => ({
                fromSec: from * STEP_SEC,
                toSec: to * STEP_SEC,
                // It is over: that is where he says what he thinks of it.
                peakSec: to * STEP_SEC,
                score: round(Math.min(1, 0.25 + top / 20)),
                sure: 0.7,
                say: `a cut scene or a film plays for ${Math.round((to - from) * STEP_SEC)} s`,
            }));
    }
}
