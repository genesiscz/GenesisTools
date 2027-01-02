import { byChance } from "../chance";
import type { Verdict } from "../fairness";
import { type ScienceId, sayEvidence, scienceOf } from "../science";
import { differenceOf, PUSHES, type Sign } from "./sign";

type End = "low" | "mid" | "high";

export interface MeterRules {
    /** How much of a difference between people in a laboratory reaches one moment of one speaker. Nobody measured it: 0 and 1 are the ends, and the middle is our choice. */
    transfer: Record<End, number>;
    /** How much two clues say the same. 0.3 is our choice. */
    together: Record<End, number>;
    /** The largest difference that all clues of a study reached together: R = .52 (Hartwig and Bond 2014), which is d = 1.22. */
    cap: number;
    /** Further off than this a value counts no more: it is a fault of the reading as often as a change of the person. */
    clip: number;
}

export const METER_RULES: MeterRules = {
    transfer: { low: 0, mid: 0.5, high: 1 },
    together: { low: 0, mid: 0.3, high: 0.6 },
    cap: 1.22,
    clip: 3,
};

export interface Share {
    clue: ScienceId;
    /** Its part of the whole in the logarithm of the ratio: over 0 is towards what is more frequent in lies. */
    leans: number;
    counts: boolean;
    /** Not further from what is usual for the speaker than its own error, so it leans nowhere. */
    isUsual: boolean;
    /** What was read, or why it counts for nothing. */
    because: string;
}

/** What labelled moments said about the meter; see truth.ts. */
export interface Tested {
    moments: number;
    people: number;
    /** 0..1, lies and truths each counted for a half; null under the least count. */
    hitRate: { value: number; low: number; high: number } | null;
}

/** 50 is "the clues say nothing". A number here is never the chance of a lie. */
export type Meter = { shares: readonly Share[]; tested: Tested } & (
    | { state: "cannot-say"; because: string }
    /** Questions of the comparison are open, so there is a range and no point in it. */
    | { state: "open"; because: string; low: number; high: number }
    | {
          state: "leans";
          value: number;
          low: number;
          high: number;
          /** How many times more such a moment is expected in a lie than in a truth. */
          ratio: number;
          /** How often chance alone makes the highest of all judged moments stand this high, 0..1. */
          highestByChance: number;
      }
);

export interface LeanInput {
    signs: readonly Sign[];
    fair: Verdict;
    /** All moments of the movie that were judged, also those that nobody looks at. */
    moments: number;
    tested: Tested;
    rules?: MeterRules;
}

const OTHER: Record<End, End> = { low: "high", mid: "mid", high: "low" };
const AT: Record<End, "near" | "value" | "far"> = { low: "near", mid: "value", high: "far" };

const sum = (values: readonly number[]): number => values.reduce((all, value) => all + value, 0);
const onScale = (lean: number): number => 100 / (1 + Math.exp(-lean));

type Used = Sign & { z: number; difference: NonNullable<ReturnType<typeof differenceOf>> };

/**
 * The moment under one reading of what is not known: nothing reaches one person, half of it, or all of it. `errors`
 * moves every value by its error, to the side of a lie (1) or away from it (-1).
 */
function leanAt(end: End, errors: -1 | 0 | 1, used: readonly Used[], { transfer, together, cap, clip }: MeterRules) {
    const clamp = (z: number) => Math.max(-clip, Math.min(clip, z));
    const shared = 1 + (used.length - 1) * together[OTHER[end]];
    const wanted = used.map(({ difference }) => transfer[end] * difference[AT[end]]);
    const size = Math.sqrt(sum(wanted.map((shift) => shift * shift)) / shared);
    const shifts = wanted.map((shift) => shift * (size > cap ? cap / size : 1));
    const parts = used.map(({ z, zError, runs }, i) => {
        const shift = shifts[i];
        const x = clamp(z + errors * Math.sign(shift) * zError);
        // Against few values chance alone spreads wider than one step (chance.ts).
        return (shift * x - (shift * shift) / 2) / ((1 + Math.PI / (2 * runs)) * shared);
    });
    const lean = sum(parts);
    // Many clues that all stand far off are one person on one bad recording. Together they count as one clue of their
    // whole difference, and that one is clipped too.
    const whole = Math.min(size, cap);
    const most = whole * clip - (Math.sign(lean) * whole * whole) / 2;
    const held = Math.abs(lean) > most ? most / Math.abs(lean) : 1;
    return { shifts, parts: parts.map((part) => part * held), lean: lean * held };
}

/** How often the highest of so many moments stands as high as this one by chance. */
function chanceOfHighest(used: readonly Used[], shifts: readonly number[], moments: number, rules: MeterRules): number {
    const squares = sum(shifts.map((shift) => shift * shift));
    const plain = sum(shifts.map(Math.abs));
    const score = sum(shifts.map((shift, i) => shift * Math.max(-rules.clip, Math.min(rules.clip, used[i].z))));
    const standing = squares > 0 ? score / Math.sqrt(squares + rules.together.mid * (plain * plain - squares)) : 0;

    if (standing <= 0) {
        return 1;
    }

    const runs = Math.min(...used.map((sign) => sign.runs));
    const once = byChance({ robustZ: standing, runs, windows: 1 }) / 2;
    return 1 - (1 - once) ** moments;
}

function whyNothing(sign: Sign): string {
    if (sign.z === null && sign.clue in PUSHES) {
        return sign.say;
    }

    if (differenceOf(sign.clue)) {
        return "its studies counted something else than what is read here";
    }

    const card = scienceOf(sign.clue);
    return card.lie ? sayEvidence(card) : "no study says how lies and truths differ in it";
}

/** Only code writes this. A model may explain it and sets none of it. */
export function leanOf({ signs, fair, moments, tested, rules = METER_RULES }: LeanInput): Meter {
    const used = signs.flatMap((sign): Used[] => {
        const difference = differenceOf(sign.clue);
        return sign.z === null || !difference ? [] : [{ ...sign, z: sign.z, difference }];
    });
    const mid = leanAt("mid", 0, used, rules);
    const shares = signs.map((sign): Share => {
        const place = used.findIndex(({ clue }) => clue === sign.clue);
        return place < 0
            ? { clue: sign.clue, leans: 0, counts: false, isUsual: false, because: whyNothing(sign) }
            : {
                  clue: sign.clue,
                  leans: mid.parts[place],
                  counts: true,
                  isUsual: Math.abs(used[place].z) <= used[place].zError,
                  because: sign.say,
              };
    });

    if (fair.answer === "no") {
        return { state: "cannot-say", because: fair.because, shares, tested };
    }

    if (used.length === 0) {
        return {
            state: "cannot-say",
            because: "no clue that differs between lies and truths was read",
            shares,
            tested,
        };
    }

    // The errors go both ways: a moment with nothing in it is open to both sides.
    const ends = [leanAt("low", 0, used, rules), mid, leanAt("high", 1, used, rules), leanAt("high", -1, used, rules)];
    const scale = ends.map(({ lean }) => onScale(lean));
    const [low, high] = [Math.min(...scale), Math.max(...scale)];

    if (fair.answer === "unknown") {
        return { state: "open", because: fair.because, low, high, shares, tested };
    }

    const highestByChance = chanceOfHighest(used, mid.shifts, moments, rules);
    return {
        state: "leans",
        value: onScale(mid.lean),
        low,
        high,
        ratio: Math.exp(mid.lean),
        highestByChance,
        shares,
        tested,
    };
}
