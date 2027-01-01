import { z } from "zod";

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

/** The level of a saved moment: what a person said, else what the finder guesses today. */
export function levelOfSaved(moment: { level: MomentLevel; state: Decision; reasons: readonly string[] }): MomentLevel {
    const { level, state, reasons } = moment;

    if (state !== "new") {
        return levelAfterDecision(level, state);
    }

    return { is: "mid", by: "finder", say: reasons[0] ?? "" };
}
