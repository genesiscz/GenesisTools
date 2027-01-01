import { median } from "@genesiscz/utils/math";
import type { Moment } from "./find-score";
import type { Reason, Why } from "./reasons";
import { scaleOf } from "./signal";
import { wordMatcher } from "./words";
import type { downloadCaptions } from "./youtube";

/**
 * Moments of a video that YouTube gives no "most replayed" curve for: where its captions mark laughter or applause,
 * where the speaker exclaims or says what a surprised person says, and where the voice gets loud when the sound is at
 * hand. Weaker than the curve, but a video is never refused.
 */

const WINDOW_SEC = 20;
const STEP_SEC = 5;
const BEFORE_SEC = 25;
const AFTER_SEC = 15;
/** Below this one exclamation in a calm minute would be a moment. */
const MIN_SCORE = 3;
const LOUD_Z = 2.5;
const WEIGHT = { mark: 3, reaction: 1.5, exclaim: 1, loud: 0.5 } as const;

type Signal = keyof typeof WEIGHT;
type Captions = NonNullable<Awaited<ReturnType<typeof downloadCaptions>>>;

function signalsOf(captions: Captions, loudness: readonly number[] | null): Array<{ atSec: number; signal: Signal }> {
    const matcher = wordMatcher();
    const found: Array<{ atSec: number; signal: Signal }> = captions.marks.map((atSec) => ({ atSec, signal: "mark" }));

    for (const line of captions.lines) {
        if (line.text.includes("!")) {
            found.push({ atSec: line.startSec, signal: "exclaim" });
        }

        if (matcher.kindsOf(line.text, []).some((kind) => kind === "laugh" || kind === "shock")) {
            found.push({ atSec: line.startSec, signal: "reaction" });
        }
    }

    if (loudness && loudness.length > 0) {
        const usual = median([...loudness]) ?? 0;
        const scale = scaleOf(loudness, 3);

        for (const [second, db] of loudness.entries()) {
            if (db > usual && scale(db).z >= LOUD_Z) {
                found.push({ atSec: second, signal: "loud" });
            }
        }
    }

    return found;
}

const times = (count: number) => (count === 1 ? "once" : `${count} times`);

const REASONS: Record<Signal, (count: number) => string> = {
    mark: (count) => `the captions mark laughter or applause ${times(count)}`,
    reaction: (count) => `somebody laughs or gasps in words ${times(count)}`,
    exclaim: (count) => (count === 1 ? "one exclamation is spoken" : `${count} exclamations are spoken`),
    loud: (count) => `the sound is loud for ${count} seconds`,
};

const REASON_OF: Record<Signal, Reason> = { mark: "laugh", reaction: "laugh", exclaim: "shout", loud: "sound" };
/** The most that all signals of one window count together. */
const FULL_SCORE = 12;

export function momentsOfCaptions({
    captions,
    loudness,
    durationSec,
    fromSec,
    toSec,
    limit,
}: {
    captions: Captions;
    /** The level of each second from the start, or null when the sound was not loaded. */
    loudness: readonly number[] | null;
    durationSec: number;
    fromSec: number;
    toSec: number;
    limit: number;
}): Moment[] {
    // A window reaches past the asked range, and what is said there belongs to nobody who asked.
    const signals = signalsOf(captions, loudness)
        .filter(({ atSec }) => atSec <= Math.min(toSec, durationSec))
        .sort((a, b) => a.atSec - b.atSec);
    const windows: Array<{ atSec: number; score: number; counts: Record<Signal, number> }> = [];

    // The signals of one window stand beside each other, and both of its edges only move on.
    let [first, end] = [0, 0];

    for (let at = Math.max(0, fromSec); at < Math.min(toSec, durationSec); at += STEP_SEC) {
        const counts: Record<Signal, number> = { mark: 0, reaction: 0, exclaim: 0, loud: 0 };
        while (first < signals.length && signals[first].atSec < at) {
            first++;
        }

        while (end < signals.length && signals[end].atSec < at + WINDOW_SEC) {
            end++;
        }

        const inside = signals.slice(first, end);

        for (const item of inside) {
            counts[item.signal]++;
        }

        // A loud voice alone is a raid or a jingle as often as a moment, so it only adds to what the captions say.
        const spoken = inside.filter((item) => item.signal !== "loud");
        const score = inside.reduce((sum, item) => sum + WEIGHT[item.signal], 0);

        if (spoken.length > 0 && score >= MIN_SCORE) {
            const peak = spoken.reduce((sum, item) => sum + item.atSec, 0) / spoken.length;
            windows.push({ atSec: peak, score, counts });
        }
    }

    const chosen: Moment[] = [];

    for (const window of windows.sort((a, b) => b.score - a.score || a.atSec - b.atSec)) {
        const from = Math.max(0, Math.round(window.atSec - BEFORE_SEC));
        const to = Math.min(durationSec, Math.round(window.atSec + AFTER_SEC));

        if (chosen.length >= limit) {
            break;
        }

        if (chosen.some((other) => from < other.toSec && to > other.fromSec)) {
            continue;
        }

        const why = (Object.keys(REASONS) as Signal[])
            .filter((signal) => window.counts[signal] > 0)
            .map(
                (signal): Why => ({
                    signal: `captions-${signal}`,
                    reason: REASON_OF[signal],
                    score: Math.min(1, (WEIGHT[signal] * window.counts[signal]) / FULL_SCORE),
                    weight: FULL_SCORE,
                    count: null,
                    fromSec: from,
                    toSec: to,
                    say: REASONS[signal](window.counts[signal]),
                })
            );
        chosen.push({
            fromSec: from,
            toSec: to,
            peakSec: Math.round(window.atSec),
            kind: window.counts.mark + window.counts.reaction > 0 ? "laugh" : "exclaimed",
            score: Math.round(Math.min(window.score, FULL_SCORE) * 10) / 10,
            reasons: why.map((part) => part.say),
            why,
        });
    }

    return chosen;
}
