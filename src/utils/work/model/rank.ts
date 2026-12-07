/**
 * The manual order of the work store. Every item shares one key space, so a tree and a board column show the same
 * order. A key is an 8-character base-36 head (a whole number) plus an optional tail (a fraction that never ends in
 * "0"). Keys compare as plain strings.
 */
const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";
const HEAD_WIDTH = 8;
const HEAD_MAX = 36 ** HEAD_WIDTH - 1;
/** The first key of a filled store; the room below it takes moves to the front. */
const RANK_BASE = 36 ** 7;
/** The gap between two keys the store gives by itself, so the first moves between them need no tail. */
const RANK_STEP = 1024;

function headOf(key: string): number {
    return Number.parseInt(key.slice(0, HEAD_WIDTH), 36);
}

function keyOf(head: number, tail = ""): string {
    return head.toString(36).padStart(HEAD_WIDTH, "0") + tail;
}

/** A fraction strictly between two tails. `low` may be empty; an absent `high` means no upper bound. */
function tailBetween(low: string, high: string | undefined): string {
    if (high !== undefined) {
        let shared = 0;

        while ((low[shared] ?? "0") === high[shared]) {
            shared++;
        }

        if (shared > 0) {
            return high.slice(0, shared) + tailBetween(low.slice(shared), high.slice(shared));
        }
    }

    const lowDigit = low.length > 0 ? DIGITS.indexOf(low[0]) : 0;
    const highDigit = high !== undefined ? DIGITS.indexOf(high[0]) : DIGITS.length;

    if (highDigit - lowDigit > 1) {
        return DIGITS[Math.round((lowDigit + highDigit) / 2)];
    }

    if (high !== undefined && high.length > 1) {
        return high.slice(0, 1);
    }

    return DIGITS[lowDigit] + tailBetween(low.slice(1), undefined);
}

/**
 * A key that sorts after `before` and before `after`. An absent side means "no bound on that side": with only
 * `before` the key goes one step after it, with neither it is the first key of an empty store.
 */
export function rankBetween(before: string | undefined, after: string | undefined): string {
    if (before === undefined) {
        if (after === undefined) {
            return keyOf(RANK_BASE);
        }

        const head = headOf(after);

        if (head > RANK_STEP) {
            return keyOf(head - RANK_STEP);
        }

        if (head > 0) {
            // The whole numbers below are used up; from here the fraction grows, and it never ends.
            return keyOf(0, tailBetween("", undefined));
        }

        const tail = after.slice(HEAD_WIDTH);

        if (tail.length === 0) {
            throw new Error("work rank: no key sorts before the first key");
        }

        return keyOf(0, tailBetween("", tail));
    }

    const low = headOf(before);

    if (after === undefined) {
        if (low < HEAD_MAX) {
            return keyOf(Math.min(HEAD_MAX, low + RANK_STEP));
        }

        return keyOf(low, tailBetween(before.slice(HEAD_WIDTH), undefined));
    }

    if (before >= after) {
        throw new Error(`work rank: ${before} does not sort before ${after}`);
    }

    const high = headOf(after);

    if (high - low > 1) {
        return keyOf(low + Math.floor((high - low) / 2));
    }

    if (high - low === 1) {
        return keyOf(low, tailBetween(before.slice(HEAD_WIDTH), undefined));
    }

    return keyOf(low, tailBetween(before.slice(HEAD_WIDTH), after.slice(HEAD_WIDTH)));
}

/** Evenly spaced keys in creation order, for the one fill of a store that had no ranks. */
export function ranksFor(count: number): string[] {
    return Array.from({ length: count }, (_, index) => keyOf(RANK_BASE + index * RANK_STEP));
}

/** A key longer than this marks a crowded spot: the store spreads the items around it. */
export const RANK_CROWDED = 16;
/** A spread is good when no key of it is longer than this. */
export const RANK_ROOMY = 10;

/** `count` keys in order, all between two keys, spread as evenly as the room allows. */
export function ranksBetween(before: string | undefined, after: string | undefined, count: number): string[] {
    if (count <= 0) {
        return [];
    }

    if (after === undefined) {
        const keys: string[] = [];
        let last = before;

        for (let index = 0; index < count; index++) {
            last = rankBetween(last, undefined);
            keys.push(last);
        }

        return keys;
    }

    if (before === undefined && headOf(after) > count * RANK_STEP) {
        const first = headOf(after) - count * RANK_STEP;
        return Array.from({ length: count }, (_, index) => keyOf(first + index * RANK_STEP));
    }

    const middle = Math.floor(count / 2);
    const key = rankBetween(before, after);
    return [...ranksBetween(before, key, middle), key, ...ranksBetween(key, after, count - middle - 1)];
}
