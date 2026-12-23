import { WORDS_WITNESSES, type WordsWitnessName } from "@genesiscz/utils/meetings/config";
import { z } from "zod";
import { GROUP_BASES, type GroupName } from "../identity/GroupNaming";
import { WITNESS_IDS } from "../identity/witnesses/registry";
import type { Said } from "../identity/witnesses/verdict";
import { AGREEMENTS, type JoinedName, soundName } from "./agreement";
import type { WordsName } from "./types";

/** Where the list of possible people came from, the surest first. */
export const PEOPLE_SOURCES = ["seats", "attendance", "project", "calendar", "voices", "nobody"] as const;
export type PeopleSource = (typeof PEOPLE_SOURCES)[number];

/** The lines a finding quotes for one rule. */
const REASON_LINES = 3;

/** A fact of the meeting that says who a voice is or is not (`witnesses/registry.ts`). */
const voiceFactSchema = z.object({
    witness: z.enum(WITNESS_IDS),
    person: z.string(),
    says: z.enum(["is", "is-not"]),
    seconds: z.number().optional(),
});
export type VoiceFact = z.infer<typeof voiceFactSchema>;

/** What both witnesses say about one voice, as the evidence of each of its guesses keeps it. */
export const voiceFindingSchema = z.object({
    state: z.enum(AGREEMENTS),
    sound: z
        .object({
            person: z.string(),
            confidence: z.number(),
            basis: z.enum(GROUP_BASES).optional(),
            witnessed: z.boolean().optional(),
        })
        .optional(),
    /** The facts that name somebody for the voice, and those that rule out a person who was named for it. */
    facts: z.array(voiceFactSchema).optional(),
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
    /** What the facts of the meeting say of this voice. */
    said?: readonly Said[];
}): VoiceFinding {
    const { joined, words, by, people, shownAs, said = [] } = options;
    const sound = soundName(options.sound);
    const facts = said.map(
        ({ witness, person, says, seconds }): VoiceFact => ({
            witness,
            person,
            says,
            ...(seconds === undefined ? {} : { seconds: Math.round(seconds) }),
        })
    );
    return {
        state: joined.agreement,
        ...(sound
            ? {
                  sound: {
                      person: sound.person,
                      confidence: sound.confidence,
                      ...(sound.basis ? { basis: sound.basis } : {}),
                      ...(sound.witnessed ? { witnessed: true } : {}),
                  },
              }
            : {}),
        ...(facts.length > 0 ? { facts } : {}),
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
