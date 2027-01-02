import { z } from "zod";
import { FUNNY_LINE_SIGNAL, highlightName, highlightsOf, strengthOf } from "./highlights";
import { likedChance, type MomentModel } from "./moment-learn";
import type { Why } from "./reasons";

/**
 * How good a moment is. A person says it in place of a yes or a no, the finder guesses it. The old decision stays beside
 * it: top, good and mid keep a moment, low drops it.
 */
export const MOMENT_LEVELS = ["top", "good", "mid", "low"] as const;
export type MomentLevelName = (typeof MOMENT_LEVELS)[number];

export const momentLevelSchema = z.object({
    is: z.enum(MOMENT_LEVELS),
    by: z.enum(["person", "finder"]),
    /** One short sentence why: "funny line: …, and the chat laughed". */
    say: z.string(),
});
export type MomentLevel = z.infer<typeof momentLevelSchema>;

/** What a moment holds until its level is worked out. The loader of the saved file replaces it. */
export const UNRATED: MomentLevel = { is: "mid", by: "finder", say: "" };

export type Decision = "new" | "kept" | "dropped";

export const decisionOfLevel = (level: MomentLevelName | null): Decision =>
    level === null ? "new" : level === "low" ? "dropped" : "kept";

export const personLevel = (is: MomentLevelName): MomentLevel => ({ is, by: "person", say: `you said ${is}` });

/** The level after a plain keep or skip: a keep means good, a skip means low. A level that agrees stays. */
export function levelAfterDecision(level: MomentLevel, state: Decision): MomentLevel {
    if (state === "new") {
        return UNRATED;
    }

    if (level.by === "person" && decisionOfLevel(level.is) === state) {
        return level;
    }

    return personLevel(state === "kept" ? "good" : "low");
}

/** "top,good" as a person writes it; an unknown word stops with the ones there are. */
export function levelsOf(text: string | undefined): MomentLevelName[] | undefined {
    return text?.split(",").map((word) => {
        const level = MOMENT_LEVELS.find((name) => name === word.trim().toLowerCase());

        if (!level) {
            throw new Error(`A level is one of ${MOMENT_LEVELS.join(", ")}, not "${word}"`);
        }

        return level;
    });
}

/** The asked levels alone, best first by level and then by score, or by score only. */
export function byLevel<T extends { level: MomentLevel; score: number }>(
    moments: readonly T[],
    { levels, sort }: { levels?: readonly MomentLevelName[]; sort: string }
): T[] {
    const place = ({ level }: T) => MOMENT_LEVELS.indexOf(level.is);
    return moments
        .filter(({ level }) => !levels || levels.includes(level.is))
        .sort((a, b) => (sort === "score" ? 0 : place(a) - place(b)) || b.score - a.score);
}

/** A moment of the chat with this score had a strong reaction on the streams that the finder was tuned on. */
const TOP_SCORE = 18;
const LOW_SCORE = 5;
const STRONG = 0.75;

interface Rated {
    why: readonly Why[];
    score: number;
    reasons: readonly string[];
}

const quoted = (why: readonly Why[]) => why.find(({ signal }) => signal === FUNNY_LINE_SIGNAL)?.say;

/** The guess of the finder from what was heard, before anything was learned. */
function guessOf({ why, score }: Rated): MomentLevelName {
    const laugh = strengthOf(why, "laugh");
    const isViewers = why.some(({ reason }) => reason === "viewers");

    if (score >= TOP_SCORE && (laugh >= STRONG || isViewers)) {
        return "top";
    }

    if (laugh >= STRONG || quoted(why) || strengthOf(why, "failure") > 0 || (laugh > 0 && isViewers)) {
        return "good";
    }

    return laugh === 0 && score < LOW_SCORE && !isViewers ? "low" : "mid";
}

/** One step by what the levels of a person taught; the model alone never makes a moment "top". */
function withTaste(level: MomentLevelName, chance: number): MomentLevelName {
    if (chance < 0.5) {
        return MOMENT_LEVELS[Math.min(MOMENT_LEVELS.length - 1, MOMENT_LEVELS.indexOf(level) + 1)] ?? level;
    }

    return chance > 0.85 && (level === "mid" || level === "low") ? "good" : level;
}

/** One sentence: what was heard there. */
function sayOf(moment: Rated): string {
    const line = quoted(moment.why);
    const names = highlightsOf(moment.why)
        .filter((id) => id !== "line")
        .map(highlightName);

    if (line) {
        return names.length > 0 ? `${line}, and ${names.join(" and ")}` : line;
    }

    const first = moment.reasons[0] ?? "";
    const heard = names.join(" and ");
    return heard ? `${heard}${first ? `: ${first}` : ""}` : first;
}

export function finderLevel(moment: Rated, model: MomentModel | null = null): MomentLevel {
    const guess = guessOf(moment);
    const level = model ? withTaste(guess, likedChance(model, moment.why)) : guess;
    return { is: level, by: "finder", say: sayOf(moment) };
}

/** The level of a saved moment: what a person said, else what the finder guesses today. */
export function levelOfSaved(
    moment: Rated & { level: MomentLevel; state: Decision },
    model: MomentModel | null
): MomentLevel {
    const { level, state } = moment;
    return state === "new" ? finderLevel(moment, model) : levelAfterDecision(level, state);
}
