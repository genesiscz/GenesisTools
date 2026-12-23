import { MEETING_PLATFORM_IDS } from "@genesiscz/utils/meetings/platform";
import { z } from "zod";

/**
 * `works`: the marks agree with the sound. `gaps`: they were read and something is missing or wrong. `silent`: the window
 * was read, the call was heard, and nobody was ever marked. `unread`: there was a call and its window gave nothing.
 * `no-call`: the recording had no call.
 */
export const MARKS_VERDICTS = ["works", "gaps", "silent", "unread", "no-call"] as const;
export type MarksVerdict = (typeof MARKS_VERDICTS)[number];

/** What is wrong, as a code for an agent. The text beside it says it with the numbers. */
export const MARKS_PROBLEMS = [
    "old-reader",
    "reader-failed",
    "unknown-app",
    "not-watched",
    "not-read",
    "no-marks",
    "nothing-heard",
    "no-sound",
    "read-gaps",
    "long-gap",
    "unmarked-speech",
    "marked-in-silence",
    "own-mark",
    "other-speaker",
    "other-mute",
    "other-people",
] as const;
export type MarksProblem = (typeof MARKS_PROBLEMS)[number];

const failedReadSchema = z.object({ reason: z.string(), times: z.number().int(), sec: z.number() });
export type FailedRead = z.infer<typeof failedReadSchema>;

const comparedSchema = z.object({
    source: z.string(),
    label: z.string(),
    /** Seconds that both read and in which at least one of them marks a speaker, and in how many they share one. */
    speakerSec: z.number(),
    sameSpeakerSec: z.number(),
    /** The same for the mute state, counted per person that both show. */
    muteSec: z.number(),
    sameMuteSec: z.number(),
    /** Who only one of the two ever showed as speaking or muted. */
    onlyOurs: z.array(z.string()),
    onlyTheirs: z.array(z.string()),
});
export type ComparedMarks = z.infer<typeof comparedSchema>;

const againstSound = {
    /** Read seconds in which the call was heard, and in how many of them nobody on the call is marked. */
    heardSec: z.number(),
    unmarkedSec: z.number(),
    /** Seconds in which somebody on the call is marked, and in how many of them the call is silent. */
    markedSec: z.number(),
    markedInSilenceSec: z.number(),
};

const numbersSchema = z.object({
    /** Seconds in which the reader had a call, and in how many of them it read the speakers. */
    callSec: z.number(),
    readSec: z.number(),
    failedReads: z.array(failedReadSchema),
    longestGap: z.object({ sec: z.number(), reason: z.string(), at: z.string() }).optional(),
    /** What says who was heard: our measured speech, or the loudness that the recorder kept. */
    sound: z.enum(["speech", "loudness"]).optional(),
    ...againstSound,
    /**
     * The same with the sound moved by five minutes, so with marks that are wrong for sure. When these numbers are as good
     * as the right ones, the call has too few pauses, and its sound proves that marks came and not that they are right.
     */
    control: z.object(againstSound).optional(),
    /**
     * The owner: seconds with their mark, and in how many of them the microphone is heard. Then the seconds in which only
     * their microphone is heard and they are not muted, and in how many of them they are marked: an app may never mark
     * the owner's own tile, so that number is no problem by itself. Absent: the owner was never shown.
     */
    own: z
        .object({ markedSec: z.number(), heardSec: z.number(), aloneSec: z.number(), aloneMarkedSec: z.number() })
        .optional(),
    people: z.number().int(),
    muteRead: z.boolean(),
});
export type MarksNumbers = z.infer<typeof numbersSchema>;

export const marksCheckSchema = z.object({
    meeting: z.string(),
    start: z.string(),
    verdict: z.enum(MARKS_VERDICTS),
    /** One sentence for a person. */
    text: z.string(),
    problems: z.array(z.object({ code: z.enum(MARKS_PROBLEMS), text: z.string() })),
    platform: z.enum(MEETING_PLATFORM_IDS).optional(),
    /** Who used the microphone while no call was found: the name of an app that this reader does not know. */
    app: z.string().optional(),
    numbers: numbersSchema.optional(),
    compared: z.array(comparedSchema),
    /** The ax-tool that read, and why it failed when it did. */
    reader: z.object({ id: z.string(), classes: z.boolean() }).optional(),
    failures: z.array(z.object({ code: z.string(), times: z.number(), text: z.string() })),
    /** The masked trees of the call window, to repair a parser with. */
    shape: z.object({ path: z.string(), trees: z.number().int(), moments: z.array(z.string()) }).optional(),
    /** The verdict that the recording's own job saved after it ended. */
    saved: z.object({ at: z.string(), verdict: z.enum(MARKS_VERDICTS) }).optional(),
});
export type MarksCheck = z.infer<typeof marksCheckSchema>;

export const marksCheckParamsSchema = z
    .object({
        /** One meeting; every recording without it. */
        meeting: z.string().min(1).optional(),
        /** Recordings from this date (YYYY-MM-DD) or ISO time. */
        since: z.string().min(1).optional(),
    })
    .strict();

export const marksCheckReportSchema = z.object({
    since: z.string().optional(),
    summary: z.object({
        recordings: z.number().int(),
        verdicts: z.record(z.enum(MARKS_VERDICTS), z.number().int()),
        /** The call apps and the unknown apps, with the number of recordings. */
        apps: z.array(z.object({ name: z.string(), recordings: z.number().int() })),
        failedReads: z.array(failedReadSchema),
        shapes: z.array(z.string()),
        text: z.string(),
    }),
    /** The newest recording first. */
    checks: z.array(marksCheckSchema),
});
export type MarksCheckReport = z.infer<typeof marksCheckReportSchema>;
