import { median } from "@genesiscz/utils/math";
import type { Moment } from "./find-score";
import { scaleOf } from "./signal";

interface Span {
    startSec: number;
    endSec: number;
    value: number;
}

const CLIP_SEC = 45;
/** The start of a video is replayed by everyone who skips back; it says nothing. */
const INTRO_SHARE = 0.03;
const MIN_Z = 1.5;
/** From here on more replays say no more. */
const FULL_Z = 12;

/** Moments of YouTube's "most replayed" curve: its local peaks, best first. */
export function momentsOfHeatmap({
    spans,
    durationSec,
    fromSec,
    toSec,
    limit,
}: {
    spans: readonly Span[];
    durationSec: number;
    fromSec: number;
    toSec: number;
    limit: number;
}): Moment[] {
    const body = spans.filter((span) => span.startSec >= durationSec * INTRO_SHARE);
    const values = body.map((span) => span.value);
    const usual = median(values) ?? 0;
    const scale = scaleOf(values, 0.02);
    const peaks = body
        .map((span, i) => ({ span, z: scale(span.value).z, i }))
        .filter(
            ({ span, z, i }) =>
                z >= MIN_Z && span.value >= (body[i - 1]?.value ?? 0) && span.value >= (body[i + 1]?.value ?? 0)
        )
        .sort((a, b) => b.z - a.z);
    const chosen: Moment[] = [];

    for (const { span, z } of peaks) {
        const mid = (span.startSec + span.endSec) / 2;
        const from = Math.max(0, Math.round(mid - CLIP_SEC / 2));
        const to = Math.min(durationSec, Math.round(from + CLIP_SEC));

        if (chosen.length >= limit) {
            break;
        }

        if (to <= fromSec || from >= toSec || chosen.some((other) => from < other.toSec && to > other.fromSec)) {
            continue;
        }

        const times = usual > 0 ? (span.value / usual).toFixed(1) : null;
        const say = times
            ? `viewers replayed this part ${times} times as much as a usual part`
            : "viewers replayed this part more than the rest";
        const score = Math.min(z, FULL_Z);
        chosen.push({
            fromSec: from,
            toSec: to,
            peakSec: Math.round(mid),
            kind: "replayed",
            score: Math.round(score * 10) / 10,
            reasons: [say],
            why: [
                {
                    signal: "replayed",
                    reason: "viewers",
                    score: score / FULL_Z,
                    weight: FULL_Z,
                    count: null,
                    fromSec: from,
                    toSec: to,
                    say,
                },
            ],
        });
    }

    return chosen;
}
