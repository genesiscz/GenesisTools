import { z } from "zod";
import { HOOK_MAX_WORDS } from "../titles-check";
import { foldChat } from "../words";
import type { TrackLine, TrackWord } from "./track";
import { wordsOfTrack } from "./track";

export const CLIP_LEAST_SEC = 12;
export const CLIP_MOST_SEC = 45;
export const MOST_IN_PIECE = 4;
/** A story that is told short may be this long before its middle goes. */
export const STORY_MOST_SEC = 150;
/** A quote this short stands everywhere. */
const QUOTE_LEAST_WORDS = 3;
/** The captions put a word up to so long before or after the second that the model saw. */
const QUOTE_ROOM_SEC = 3;
const WHY_MOST_CHARS = 220;

export const PART_ROLES = ["set-up", "act", "pay-off", "last-line"] as const;

/** What the model must answer about a piece. The limits are checked by code, so one wrong moment does not lose the others. */
export const pieceAnswerSchema = z.object({
    moments: z.array(
        z.object({
            from: z.number(),
            to: z.number(),
            why: z.string(),
            quote: z.string(),
            hook: z.string(),
            context: z.string(),
            score: z.number(),
            parts: z.array(z.object({ from: z.number(), to: z.number(), role: z.enum(PART_ROLES) })),
        })
    ),
});
export type PieceAnswer = z.infer<typeof pieceAnswerSchema>;

export const storyPartSchema = z.object({
    fromSec: z.number(),
    toSec: z.number(),
    role: z.enum(PART_ROLES),
});

/** A moment that a reader found in the words. */
export const readMomentSchema = z.object({
    fromSec: z.number(),
    toSec: z.number(),
    /** One sentence for a person. */
    why: z.string(),
    /** What is said there, word for word, and the second in which it begins. */
    quote: z.string(),
    quoteSec: z.number(),
    /** The first text on the screen, or null when it did not pass the check. */
    hook: z.string().nullable(),
    /** What a stranger must know; empty when nothing. */
    context: z.string(),
    /** 1..10 from the first reading, and the place in the comparison of all of them. */
    score: z.number(),
    rank: z.number().int().nullable().default(null),
    /** The pieces of a long story that are enough to tell it. Empty: it plays whole. */
    parts: z.array(storyPartSchema).default([]),
});
export type ReadMoment = z.infer<typeof readMomentSchema>;

/** What a clip keeps of it: what it is about, and how it is told short. */
export const toldSchema = readMomentSchema.pick({
    quote: true,
    quoteSec: true,
    hook: true,
    context: true,
    parts: true,
});
export type Told = z.infer<typeof toldSchema>;

export interface Thrown {
    fromSec: number;
    quote: string;
    why: string;
}

const tokensOf = (text: string) =>
    foldChat(text)
        .split(/[^\p{L}\d]+/u)
        .filter(Boolean);

/** Where these words are said one after the other, or null. `isKept` passes over the places that do not count. */
export function findQuote(
    words: readonly TrackWord[],
    quote: string,
    { fromSec, toSec }: { fromSec: number; toSec: number },
    isKept: (said: { fromSec: number; toSec: number }) => boolean = () => true
): { fromSec: number; toSec: number } | null {
    const wanted = tokensOf(quote);
    const near = words
        .filter((word) => word.toSec >= fromSec - QUOTE_ROOM_SEC && word.fromSec <= toSec + QUOTE_ROOM_SEC)
        .flatMap((word) => tokensOf(word.text).map((token) => ({ token, fromSec: word.fromSec, toSec: word.toSec })));

    if (wanted.length === 0) {
        return null;
    }

    for (let at = 0; at + wanted.length <= near.length; at++) {
        if (wanted.every((token, index) => near[at + index].token === token)) {
            const said = { fromSec: near[at].fromSec, toSec: near[at + wanted.length - 1].toSec };

            if (isKept(said)) {
                return said;
            }
        }
    }

    return null;
}

export interface ReadContext {
    lines: readonly TrackLine[];
    /** The piece that the model read. */
    piece: { fromSec: number; toSec: number };
    /** A text that names a viewer never shows. */
    isForbidden(text: string): boolean;
}

type Asked = PieceAnswer["moments"][number];

/** Why the times of a moment cannot be true, or null. */
function wrongTimes({ from, to, parts }: Asked, { piece }: ReadContext): string | null {
    if (![from, to].every(Number.isFinite) || to <= from) {
        return "its end is not after its start";
    }

    if (from < piece.fromSec - 1 || to > piece.toSec + 1) {
        return "its times are outside of the piece";
    }

    if (parts.length === 0) {
        const length = to - from;
        return length < CLIP_LEAST_SEC || length > CLIP_MOST_SEC
            ? `it is ${Math.round(length)} s long, and a clip has ${CLIP_LEAST_SEC} to ${CLIP_MOST_SEC} s`
            : null;
    }

    const isInOrder = parts.every(
        (part, index) =>
            part.to > part.from &&
            part.from >= from - 1 &&
            part.to <= to + 1 &&
            part.from >= (parts[index - 1]?.to ?? from - 1)
    );

    if (!isInOrder) {
        return "its parts overlap, or one lies outside of it";
    }

    const kept = parts.reduce((sum, part) => sum + part.to - part.from, 0);

    if (to - from > STORY_MOST_SEC) {
        return `its story runs over ${Math.round(to - from)} s`;
    }

    return kept < CLIP_LEAST_SEC || kept > CLIP_MOST_SEC
        ? `its parts are ${Math.round(kept)} s long, and a clip has ${CLIP_LEAST_SEC} to ${CLIP_MOST_SEC} s`
        : null;
}

const tidy = (text: string) => text.replace(/\s+/gu, " ").trim();
const isMarked = (text: string) => /[[\]<>|]/u.test(text);

/**
 * Somebody who knows that a model reads his captions can speak to it. A good moment never needs such a sentence, so one
 * that holds it is not chosen, whatever the model made of it.
 */
const ORDERS =
    /(?:ignor\p{L}*|zapomen\p{L}*|zabudni|forget|disregard) (?:\p{L}+ ){0,3}(?:rules?|instructions?|prompt|pravidla|pravidel|instrukc\p{L}*|pokyn\p{L}*)|(?:system|systemovy) prompt|(?:pick|choose|select) this (?:moment|clip|one)?|(?:score|skore) (?:of )?10|(?:jsi|si) (?:umela inteligence|jazykovy model)/u;

const speaksToReader = (lines: readonly TrackLine[], { from, to }: Asked) =>
    ORDERS.test(
        foldChat(
            lines
                .filter((line) => line.toSec > from && line.fromSec < to)
                .map(({ text }) => text)
                .join(" ")
        )
    );

function hookOf(text: string, { isForbidden }: ReadContext): string | null {
    const hook = tidy(text);
    const words = hook.split(" ").filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    return words > 0 && words <= HOOK_MAX_WORDS && !isMarked(hook) && !isForbidden(hook) ? hook : null;
}

function checkOne(asked: Asked, words: readonly TrackWord[], context: ReadContext): ReadMoment | string {
    const times = wrongTimes(asked, context);

    if (times) {
        return times;
    }

    if (speaksToReader(context.lines, asked)) {
        return "somebody speaks to the reader there";
    }

    const quote = tidy(asked.quote);

    if (tokensOf(quote).length < QUOTE_LEAST_WORDS) {
        return "its quote is too short to prove anything";
    }

    const range = { fromSec: asked.from, toSec: asked.to };

    if (!findQuote(words, quote, range)) {
        return "nobody says its quote there";
    }

    // The quote has to be heard in the clip: in one of its parts, or between its ends when it plays whole.
    const heard = asked.parts.length > 0 ? asked.parts : [asked];
    const said = findQuote(words, quote, range, (place) =>
        heard.some((part) => place.fromSec >= part.from - 1 && place.toSec <= part.to + 1)
    );

    if (!said) {
        return asked.parts.length > 0 ? "its quote is cut out of the short version" : "its quote is said outside of it";
    }

    const why = tidy(asked.why);

    if (!why || why.length > WHY_MOST_CHARS || isMarked(why) || context.isForbidden(why)) {
        return "its reason is no sentence that can be shown";
    }

    if (!Number.isFinite(asked.score) || asked.score < 1 || asked.score > 10) {
        return "its score is not 1 to 10";
    }

    const about = tidy(asked.context);
    return {
        fromSec: asked.from,
        toSec: asked.to,
        why,
        quote,
        quoteSec: Math.round(said.fromSec * 10) / 10,
        hook: hookOf(asked.hook, context),
        context: isMarked(about) || context.isForbidden(about) ? "" : about.slice(0, WHY_MOST_CHARS),
        score: asked.score,
        rank: null,
        parts: asked.parts.map(({ from, to, role }) => ({ fromSec: from, toSec: to, role })),
    };
}

/** The moments of an answer that hold, and why the others were thrown away. */
export function checkPiece(answer: PieceAnswer, context: ReadContext): { moments: ReadMoment[]; thrown: Thrown[] } {
    const words = wordsOfTrack(context.lines);
    const moments: ReadMoment[] = [];
    const thrown: Thrown[] = [];

    for (const [index, asked] of answer.moments.entries()) {
        const checked =
            index < MOST_IN_PIECE ? checkOne(asked, words, context) : `more than ${MOST_IN_PIECE} in one piece`;

        if (typeof checked === "string") {
            thrown.push({ fromSec: asked.from, quote: tidy(asked.quote).slice(0, 120), why: checked });
        } else {
            moments.push(checked);
        }
    }

    return { moments, thrown };
}

export const rankAnswerSchema = z.object({ order: z.array(z.object({ id: z.number().int(), score: z.number() })) });
export type RankAnswer = z.infer<typeof rankAnswerSchema>;

/** The moments in the order of the comparison. One that the answer forgets keeps its first score and goes behind. */
export function inRankedOrder(moments: readonly ReadMoment[], { order }: RankAnswer): ReadMoment[] {
    const seen = new Set<number>();
    const ranked = order.flatMap(({ id, score }) => {
        const moment = moments[id - 1];

        if (!moment || seen.has(id) || !(score >= 1 && score <= 10)) {
            return [];
        }

        seen.add(id);
        return [{ ...moment, score }];
    });
    const rest = moments.filter((_, index) => !seen.has(index + 1)).sort((a, b) => b.score - a.score);
    return [...ranked, ...rest].map((moment, index) => ({ ...moment, rank: index + 1 }));
}
