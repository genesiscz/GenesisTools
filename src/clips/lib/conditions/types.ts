import type { FactsFile } from "../facts";
import type { ByMode } from "../modes";
import type { EffectParam } from "../params";
import type { ClipContext } from "../proposals";

/** What a condition looks at: the facts of the scan, and the clip with its layout. */
export interface Scene {
    facts: FactsFile;
    context: ClipContext;
}

/** A place in the clip where a condition holds. */
export interface Moment {
    fromSec: number;
    toSec: number;
    /** The second that it is about. An effect keeps its identity by it. */
    peakSec: number;
    /** 0..1: how strongly the condition holds. */
    score: number;
    /** 0..1: how much the measuring can be trusted. */
    sure: number;
    /** Why, for the person: it goes after "because". */
    say: string;
    /** The moments that it was made of; a fact finds its own data again through them. */
    parts: readonly Moment[];
}

/** A number inside a condition. A person can move it, and the automatic mode does when nobody has. */
export interface ConditionNumber {
    param: Extract<EffectParam, { kind: "number" }>;
    /** What it is as long as nobody chose, in each mode. */
    value: ByMode;
    /** Which end of it lets more moments through: a threshold at its least, a distance at its most. */
    loosest: "least" | "most";
}

/** The value of a number of the condition, by its id. */
export type ReadNumber = (id: string) => number;

export interface FoundMoments {
    moments: Moment[];
    /** Why there is none, in words that go after "no zoom: ". Null when there are some. */
    why: string | null;
}

export type Check =
    | { ok: true; say: string | null; score: number; parts: readonly Moment[] }
    | { ok: false; why: string };

/**
 * When an effect comes by itself. The builder functions (conditions/index.ts) make it out of plain parts, so that it
 * can be shown in words, and so that each number in it can be moved.
 */
export abstract class Condition {
    abstract readonly kind: string;
    /** Whether it happens at a time of its own. The others only say yes or no to a moment. */
    abstract readonly happens: boolean;
    abstract find(scene: Scene, read: ReadNumber): FoundMoments;
    /** Whether it holds at a moment that another condition has found. */
    abstract check(moment: Moment, scene: Scene, read: ReadNumber): Check;
    /** The condition in words, with its numbers in it. */
    abstract say(read: ReadNumber): string;
    /** Its numbers and those of its parts. */
    abstract numbers(): ConditionNumber[];
}

/** Words with the numbers of the condition in them: "{laugh-over}" becomes "45%". */
export function withNumbers(words: string, numbers: readonly ConditionNumber[], read: ReadNumber): string {
    const units = new Map(numbers.map(({ param }) => [param.id, param.unit]));
    return words
        .replace(/\{([a-z0-9-]+)\}/g, (_, id: string) =>
            units.get(id) === "percent" ? `${Math.round(read(id) * 100)}%` : String(read(id))
        )
        .replace(/\b1 times or more\b/g, "once or more");
}

export const yes = (say: string | null = null, score = 1, parts: readonly Moment[] = []): Check => ({
    ok: true,
    say,
    score,
    parts,
});
export const no = (why: string): Check => ({ ok: false, why });

export const wholeClip = ({ facts }: Scene, say = "it holds for the whole clip"): Moment => ({
    fromSec: 0,
    toSec: facts.durationSec,
    peakSec: 0,
    score: 1,
    sure: 1,
    say,
    parts: [],
});

/** How far two moments are apart; 0 when they overlap. */
export const apartSec = (a: Pick<Moment, "fromSec" | "toSec">, b: Pick<Moment, "fromSec" | "toSec">) =>
    Math.max(0, b.fromSec - a.toSec, a.fromSec - b.toSec);
