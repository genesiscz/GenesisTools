import { CZECH_FUNCTION_WORDS } from "@genesiscz/utils/transcribe/languages/cs-function-words";
import type { WordsInput } from "./types";

/** How often a person says each small word and each pair of them. */
export interface WordProfile {
    /** The confirmed lines it was counted on. */
    readonly lines: number;
    readonly total: number;
    readonly counts: ReadonlyMap<string, number>;
}

/** With fewer confirmed lines a person has no profile: under this the counts say more about one talk than a person. */
export const PROFILE_MIN_LINES = 40;
/** Added to every count in proportion to how common the word is, so a rare word does not decide alone. */
const SMOOTHING = 200;

/** The small words of a text and their pairs. A word that is no small word only marks that a pair is broken. */
export function profileFeatures(text: string): string[] {
    const words = (text.toLowerCase().match(/\p{L}+/gu) ?? []).map((word) =>
        CZECH_FUNCTION_WORDS.has(word) ? word : undefined
    );
    return words.flatMap((word, index) => {
        const before = index > 0 ? words[index - 1] : undefined;
        return [
            ...(word === undefined ? [] : [word]),
            ...(index > 0 && (word !== undefined || before !== undefined) ? [`${before ?? "_"} ${word ?? "_"}`] : []),
        ];
    });
}

/** A profile from counts, or nothing when too few confirmed lines carry it. */
export function wordProfile(texts: { lines: number; counts: ReadonlyMap<string, number> }): WordProfile | undefined {
    if (texts.lines < PROFILE_MIN_LINES) {
        return undefined;
    }

    let total = 0;
    for (const count of texts.counts.values()) {
        total += count;
    }

    return { ...texts, total };
}

/**
 * How much more a voice talks like each person than like the profiled people together: the mean log ratio of its small
 * words, less the mean of the whole meeting for that person. Without that mean the profile learns the topic. A person
 * without a profile, and a meeting with fewer than two profiled people, get nothing.
 */
export function profileScores(input: WordsInput): ReadonlyMap<string, readonly (number | undefined)[]> {
    const profiles = input.people.map((person) => person.profile);
    const known = profiles.filter((profile) => profile !== undefined);
    if (known.length < 2) {
        return new Map();
    }

    const all = new Map<string, number>();
    let total = 0;
    for (const profile of known) {
        total += profile.total;
        for (const [feature, count] of profile.counts) {
            all.set(feature, (all.get(feature) ?? 0) + count);
        }
    }

    const spoken = new Map<string, string[]>();
    for (const { voice, text } of input.lines) {
        if (voice === undefined) {
            continue;
        }

        const features = spoken.get(voice) ?? [];
        spoken.set(voice, features);
        for (const feature of profileFeatures(text)) {
            features.push(feature);
        }
    }

    const ratio = (profile: WordProfile, feature: string) => {
        const common = ((all.get(feature) ?? 0) + 1) / (total + all.size + 1);
        return Math.log(
            ((profile.counts.get(feature) ?? 0) + SMOOTHING * common) / (profile.total + SMOOTHING) / common
        );
    };
    const voices = [...spoken].filter(([, features]) => features.length > 0);
    const size = voices.reduce((sum, [, features]) => sum + features.length, 0);
    const rows = profiles.map((profile) => {
        const sums = voices.map(([, features]) =>
            profile ? features.reduce((sum, feature) => sum + ratio(profile, feature), 0) : undefined
        );
        const mean = sums.reduce<number>((sum, one) => sum + (one ?? 0), 0) / Math.max(1, size);
        return sums.map((sum, voice) => (sum === undefined ? undefined : sum / voices[voice]![1].length - mean));
    });
    return new Map(voices.map(([voice], at) => [voice, rows.map((row) => row[at])]));
}
