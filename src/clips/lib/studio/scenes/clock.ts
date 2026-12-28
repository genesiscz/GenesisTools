import type { When } from "./data";

/** What a scene knows of its shot and its sentence. */
export interface Clock {
    /** How long the shot is. */
    seconds: number;
    /** When each word of the sentence begins, in seconds of the shot. A word before the shot began is below 0. */
    words: readonly number[];
}

/** The clock of a shot before there is a voice: every word takes the same time. */
export function guessedClock({
    say,
    seconds,
    from,
    until,
}: {
    say: string;
    /** Of the whole sentence. */
    seconds: number;
    /** The first word of the shot, and the first one of the next shot. */
    from: number;
    until?: number;
}): Clock {
    const count = Math.max(1, say.split(/\s+/).filter(Boolean).length);
    const each = seconds / count;
    return {
        seconds: Math.max(1, ((until ?? count) - from) * each),
        words: Array.from({ length: count }, (_, word) => (word - from) * each),
    };
}

export function secondOf(when: When, { words, seconds }: Clock): number {
    if (typeof when === "number") {
        return when;
    }

    return Math.max(0, words[when.word] ?? words.at(-1) ?? seconds / 2);
}

/** 0..1 between two moments, soft at both ends and without a jerk. */
export function soft(at: number, from: number, to: number): number {
    const share = Math.min(1, Math.max(0, (at - from) / Math.max(1e-6, to - from)));
    return share * share * share * (share * (share * 6 - 15) + 10);
}
