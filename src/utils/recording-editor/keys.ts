import { z } from "zod";

/** How a thing reaches a key: "smooth" starts and lands softly, "linear" moves evenly, "cut" jumps when the key is there. */
export const KEY_EASES = ["smooth", "linear", "cut"] as const;
export type KeyEase = (typeof KEY_EASES)[number];
export const keyEaseSchema = z.enum(KEY_EASES);

/** Degrees, clockwise as a viewer sees it. More than a half turn, so that a thing can spin once round. */
export const turnSchema = z.number().min(-360).max(360);

/**
 * What a key of a layer or a text may say beside its place. Absent `opacity` and `turn`: what the thing itself has.
 * Absent `ease`: evenly, as every movement before 2026-12-28.
 */
export const keyLookFields = {
    opacity: z.number().min(0).max(1).optional(),
    turn: turnSchema.optional(),
    ease: keyEaseSchema.optional(),
};

/** The numbers that change over time, each under the word of its own operation: a layer has a width, a text a size, a zoom a scale. */
export const KEY_WORDS = ["x", "y", "width", "size", "scale", "opacity", "turn"] as const;
export type KeyWord = (typeof KEY_WORDS)[number];
export type KeyValues = Partial<Record<KeyWord, number>>;

export interface TimedKey {
    atUs: number;
    ease?: KeyEase;
}

/** Two keys nearer than this are one: a playhead stands on a frame, and a frame is not where the key was typed. */
export const KEY_REACH_US = 20_000;

/**
 * The keys on both sides of a time and how far it is from the first to the second, eased. Before the first key and after
 * the last one the end holds. `absent` is the ease of a key that names none. MotionKeys.swift has the same rule, and
 * keys.cases.json pins both.
 */
export function keysAround<K extends TimedKey>(
    keys: readonly K[],
    us: number,
    absent: KeyEase = "linear"
): { from: K; to: K; share: number } | null {
    const next = keys.findIndex((key) => key.atUs > us);
    const from = next < 0 ? keys.at(-1) : keys[Math.max(0, next - 1)];

    if (!from) {
        return null;
    }

    const to = next > 0 ? keys[next] : from;
    const ease = to.ease ?? absent;

    if (to === from || ease === "cut") {
        return { from, to, share: 0 };
    }

    const t = (us - from.atUs) / (to.atUs - from.atUs);
    return { from, to, share: ease === "linear" ? t : t * t * (3 - 2 * t) };
}

/** What a thing has at a time. `own` is what it has without keys, and a key that leaves a number out has that one. */
export function keyValuesAt(keys: ReadonlyArray<TimedKey & KeyValues>, own: KeyValues, us: number): KeyValues {
    const around = keysAround(keys, us);
    const now: KeyValues = {};

    for (const word of KEY_WORDS) {
        const mine = own[word];

        if (mine === undefined) {
            continue;
        }

        const from = around?.from[word] ?? mine;
        const to = around?.to[word] ?? mine;
        now[word] = from + (to - from) * (around?.share ?? 0);
    }

    return now;
}

/** The same keys so much later: a thing that moves in time takes its movement along. */
export function laterKeys<K extends TimedKey>(keys: readonly K[], byUs: number): K[] {
    return keys.map((key) => ({ ...key, atUs: Math.max(0, key.atUs + byUs) }));
}

/** The keys without some of their numbers: the thing has one new value there from now on. */
export function keysWithout<K extends TimedKey & KeyValues>(keys: readonly K[], words: readonly KeyWord[]): K[] {
    return keys.map((key) => {
        const next = { ...key };

        for (const word of words) {
            delete next[word];
        }

        return next;
    });
}
