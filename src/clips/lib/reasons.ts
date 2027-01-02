import { z } from "zod";

/** Why a moment is worth a look, as a person says it. A signal names its own reason in its own file. The skin gives it a colour and a sign. */
export const REASONS = ["laugh", "shout", "quiet", "said", "chat", "viewers", "game", "sound"] as const;
export type Reason = (typeof REASONS)[number];

/** One reason of a moment, with its numbers. Saved with the candidate, and once more with the clip that was cut for it. */
export const whySchema = z.object({
    signal: z.string(),
    reason: z.enum(REASONS),
    /** 0..1, and how much a full score counted then. */
    score: z.number(),
    weight: z.number(),
    /** The number that is shown: 24 viewers, 67 messages. */
    count: z.number().int().nullable().default(null),
    /** What it counts beside the reason "viewers": people, or their clips when the site does not say whose each one is. */
    counts: z.enum(["viewers", "clips"]).optional(),
    fromSec: z.number(),
    toSec: z.number(),
    say: z.string(),
    /** Of a voice: his face did the same, so it is his. */
    isHis: z.boolean().optional(),
});
export type Why = z.infer<typeof whySchema>;

/** The colour of a card and the filter that finds it. */
export const mainReason = (why: readonly Why[]): Reason | null =>
    [...why].sort((a, b) => b.score * b.weight - a.score * a.weight)[0]?.reason ?? null;

/** What he sets for one streamer or for all: how much a reason counts, and how much stands around its peak. */
export const reasonChoiceSchema = z.object({
    dots: z.number().int().min(0).max(3),
    beforeSec: z.number().min(0).max(120),
    afterSec: z.number().min(0).max(120),
});

/** What a person says about moments, in the file of one streamer and in the one for all. */
export const momentKeys = {
    reasons: z.partialRecord(z.enum(REASONS), reasonChoiceSchema.partial()).default({}),
    /** Words that HE says and that mean "clip that". The ones of the chat are in "words". */
    said: z.array(z.string()).default([]),
    /** Words that are switched off, as "chat:gg" and "he:clip it". */
    wordsOff: z.array(z.string()).default([]),
    /** Words that are on here although the layer before switches them off, written like "wordsOff". */
    wordsOn: z.array(z.string()).default([]),
};

/** The sentences of files from before 2026-12-28, which say the reason and its number in words only. */
const SENTENCES: ReadonlyArray<{ say: RegExp; signal: string; reason: Reason; counts?: Why["counts"] }> = [
    { say: /^(\d+) viewers? made a clip of it/u, signal: "viewers-clipped", reason: "viewers", counts: "viewers" },
    { say: /^viewers made (\d+) clips of it/u, signal: "viewers-clipped", reason: "viewers", counts: "clips" },
    { say: /^viewers replayed this part/u, signal: "replayed", reason: "viewers" },
    { say: /^(\d+) people laughed/u, signal: "chat-laugh", reason: "chat" },
    { say: /^(\d+) people reacted with surprise/u, signal: "chat-shock", reason: "chat" },
    { say: /^(\d+) people cheered/u, signal: "chat-hype", reason: "chat" },
    { say: /^(\d+) people in chat/u, signal: "chat-spike", reason: "chat" },
    {
        say: /^(\d+) (?:people|person) asks? for a clip|^(\d+) people asked for a clip/u,
        signal: "chat-clip",
        reason: "chat",
    },
    { say: /^the chat was busier than usual: (\d+) people/u, signal: "chat-busy", reason: "chat" },
    { say: /^(?:laughs|he laughs|the captions mark laughter|somebody laughs)/iu, signal: "laugh", reason: "laugh" },
    { say: /^(?:he )?(?:shouts|screams)/iu, signal: "shout", reason: "shout" },
    { say: /^the sound (?:was louder|is loud)/u, signal: "loudness", reason: "sound" },
];

const VIEWERS_SAID = /^(\d+) viewers? made a clip of it/u;

/**
 * Until 2026-12-28 the list of a recording did not keep whose each clip is, and the sentence called clips viewers. Only a
 * folder of clips that viewers made knew it.
 */
export const trueWords = (say: string): string =>
    say.replace(VIEWERS_SAID, (_said, count: string) =>
        count === "1" ? "1 viewer made a clip of it" : `viewers made ${count} clips of it`
    );

export const trueWhy = (why: Why): Why =>
    why.reason === "viewers" && why.counts === undefined && VIEWERS_SAID.test(why.say)
        ? { ...why, counts: "clips", say: trueWords(why.say) }
        : why;

/** A moment as an older version saved it, in words that are true. */
export const inTrueWords = <T extends { reasons: string[]; why: Why[] }>(moment: T): T =>
    moment.why.some(({ counts }) => counts !== undefined)
        ? moment
        : { ...moment, reasons: moment.reasons.map(trueWords), why: moment.why.map(trueWhy) };

/** The reasons of an older moment. They have no score, so their order is all that they say. */
export function whyFromWords(says: readonly string[], { fromSec, toSec }: { fromSec: number; toSec: number }): Why[] {
    return says.flatMap((say, index) => {
        for (const { say: sentence, signal, reason, counts } of SENTENCES) {
            const found = sentence.exec(say);

            if (found) {
                const number = found.slice(1).find((part) => part !== undefined);
                const count = number ? Number(number) : null;
                const weight = says.length - index;
                return [
                    { signal, reason, score: 1, weight, count, ...(counts ? { counts } : {}), fromSec, toSec, say },
                ];
            }
        }

        return [];
    });
}
