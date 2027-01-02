import { type FactsFile, factsOf } from "../facts";
import type { Span } from "./cover";

/** How sure the measuring must be that somebody screams, and how close two parts are one scream. */
const LEAST_SCORE = 0.45;
const JOIN_SEC = 0.35;
/** Room on both sides, so that the loud beginning is softer too. */
const AIR_SEC = 0.08;

/** The screams of a clip in their order. */
export function screamsIn(facts: FactsFile): Span[] {
    const found = factsOf(facts, "signal")
        .filter(({ id, score }) => id === "scream" && score >= LEAST_SCORE)
        .map(({ fromSec, toSec }) => ({
            fromSec: Math.max(0, fromSec - AIR_SEC),
            toSec: Math.min(facts.durationSec, toSec + AIR_SEC),
        }))
        .sort((a, b) => a.fromSec - b.fromSec);
    const joined: Span[] = [];

    for (const span of found) {
        const last = joined.at(-1);

        if (last && span.fromSec - last.toSec < JOIN_SEC) {
            last.toSec = Math.max(last.toSec, span.toSec);
        } else {
            joined.push({ ...span });
        }
    }

    return joined;
}
