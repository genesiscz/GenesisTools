import { WORDS_WITNESSES, type WordsWitnessName } from "@genesiscz/utils/meetings/config";
import { z } from "zod";
import { GROUP_BASES, type GroupName } from "../identity/GroupNaming";
import { AGREEMENTS, type JoinedName, soundName } from "./agreement";
import type { WordsName } from "./types";

/** Where the list of possible people came from, the surest first. */
export const PEOPLE_SOURCES = ["seats", "attendance", "project", "calendar", "voices", "nobody"] as const;
export type PeopleSource = (typeof PEOPLE_SOURCES)[number];

/** The lines a finding quotes for one rule. */
const REASON_LINES = 3;

/** What both witnesses say about one voice, as the evidence of each of its guesses keeps it. */
export const voiceFindingSchema = z.object({
    state: z.enum(AGREEMENTS),
    sound: z.object({ person: z.string(), confidence: z.number(), basis: z.enum(GROUP_BASES).optional() }).optional(),
    words: z
        .object({
            person: z.string(),
            confidence: z.number(),
            by: z.enum(WORDS_WITNESSES),
            reasons: z.array(z.object({ rule: z.string(), lines: z.array(z.number()) })),
        })
        .optional(),
    /** Which list of people the words chose from. */
    people: z.enum(PEOPLE_SOURCES),
    /** Nobody names the voice: the transcript shows this instead of a name (`Person 1`). */
    shownAs: z.string().optional(),
});
export type VoiceFinding = z.infer<typeof voiceFindingSchema>;

export function voiceFindingOf(evidence: Record<string, unknown> | undefined): VoiceFinding | undefined {
    const parsed = voiceFindingSchema.safeParse(evidence?.witnesses);
    return parsed.success ? parsed.data : undefined;
}

/** The list of people reaches past the seats and the attendance, so a line's own choices cannot hold the name. */
export function namedPastSeats(finding: Pick<VoiceFinding, "people"> | undefined): boolean {
    const { people } = finding ?? {};
    return people === "project" || people === "calendar" || people === "voices";
}

export function voiceFinding(options: {
    joined: JoinedName;
    sound: GroupName | undefined;
    words: WordsName | undefined;
    by: WordsWitnessName;
    people: PeopleSource;
    shownAs?: string;
}): VoiceFinding {
    const { joined, words, by, people, shownAs } = options;
    const sound = soundName(options.sound);
    return {
        state: joined.agreement,
        ...(sound
            ? {
                  sound: {
                      person: sound.person,
                      confidence: sound.confidence,
                      ...(sound.basis ? { basis: sound.basis } : {}),
                  },
              }
            : {}),
        ...(words?.person === undefined
            ? {}
            : {
                  words: {
                      person: words.person,
                      confidence: words.confidence,
                      by,
                      reasons: words.reasons.map(({ rule, lines }) => ({ rule, lines: lines.slice(0, REASON_LINES) })),
                  },
              }),
        people,
        ...(shownAs ? { shownAs } : {}),
    };
}
