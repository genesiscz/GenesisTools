import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { shapeOf } from "../clip-shape";
import { clockAt } from "../clock-text";
import { CHAT_DELAY_SEC, defineFact, type Moment, near, type Scene, signal } from "../conditions";
import { signalSource } from "../conditions/signal-adapters";
import type { FactOf } from "../facts";
import { factsOf } from "../facts";
import { layoutAt, partsOf } from "../layout";
import { CHAT, STRONG } from "../modes";
import { defineParams, type ValuesOf } from "../params";
import { swearLevel } from "../swears";
import { nameMatcher } from "../viewer-names";
import { foldChat, wordMatcher } from "../words";
import { readable, spanOf, TEXT_LOOK_LATER, WHEN, WORDS, writeText } from "./text-parts";

const MIN_SCORE = 0.45;
const MAX_CHARS = 70;
const SHOWN_SEC = 2;
/** More messages than this to choose from is the whole chat, and nobody reads that in a menu. */
const MOST_CHOICES = 12;

const PARAMS = defineParams([
    { id: "message", label: "Which message", kind: "choice", options: [], default: null, main: true },
    WORDS,
    ...TEXT_LOOK_LATER,
    WHEN,
]);

/**
 * The message as it may stand in the picture, or null. A name in front of it ("@alice to snad ne") goes away. A name
 * inside it drops the whole message, because without the name the sentence is another one.
 */
export function withoutNames(message: string, viewers: ReadonlySet<string>): string | null {
    const text = message
        .replace(/^(?:\s*@\S+[\s,:]*)+/u, "")
        .replace(/\s+/g, " ")
        .trim();
    const names = nameMatcher(viewers);

    if (!text || text.includes("@") || text.split(/[\s,.!?:;()"]+/u).some((word) => names.isName(word))) {
        return null;
    }

    return text;
}

const sentenceKey = (text: string) =>
    foldChat(text)
        .replace(/[^\p{L}\p{N} ]/gu, "")
        .trim();

/**
 * The long words that he said from 12 s before a second up to 1 s after it, without a look at all of them each time.
 * No word ends before it starts.
 */
export function saidAround(words: ReadonlyArray<{ fromSec: number; toSec: number; text: string }>) {
    const byStart = words
        .map(({ fromSec, toSec, text }) => ({ fromSec, toSec, stem: foldChat(text).replace(/[^\p{L}]/gu, "") }))
        .filter(({ stem }) => stem.length >= 5)
        .sort((a, b) => a.fromSec - b.fromSec);

    return (atSec: number): string[] => {
        let low = 0;
        let high = byStart.length;

        while (low < high) {
            const middle = (low + high) >> 1;

            if (byStart[middle].fromSec < atSec - 12) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        const said: string[] = [];

        for (let at = low; at < byStart.length && byStart[at].fromSec <= atSec + 1; at++) {
            if (byStart[at].toSec <= atSec + 1) {
                said.push(byStart[at].stem);
            }
        }

        return said;
    };
}

/** What makes a line work alone on the screen: a sentence, not too long, best an answer to what he just said. */
function lineScore(text: string, said: readonly string[]): { score: number; echo: string | undefined } {
    const words = text.split(/\s+/).filter((word) => /\p{L}{2,}/u.test(word));
    const matcher = wordMatcher();
    const own = words.filter((word) => matcher.kindsOf(word, []).length === 0);
    // One word is no punchline, and neither is one word three times.
    const different = new Set(own.map((word) => foldChat(word))).size;

    if (different < 2 || text.length > MAX_CHARS || /https?:|www\.|^[!/]/u.test(text)) {
        return { score: 0, echo: undefined };
    }

    const echo = own.find((word) => {
        const stem = foldChat(word).replace(/[^\p{L}]/gu, "");
        return stem.length >= 5 && said.some((heard) => heard.slice(0, 5) === stem.slice(0, 5));
    });
    const length = own.length >= 3 && own.length <= 9 ? 0.2 : 0;
    const asks = text.includes("?") ? 0.1 : 0;
    const shouting = text.length > 12 && text === text.toLocaleUpperCase() ? -0.1 : 0;
    return { score: 0.35 + length + asks + shouting + (echo ? 0.25 : 0), echo };
}

interface Message {
    /** Stays the same when the chat is read again. */
    id: string;
    text: string;
    score: number;
    /** What makes it belong to the clip, or null: then only the wild mode shows it. */
    why: string | null;
    /** When it was written. Null for a chat that was saved without times. */
    atSec: number | null;
}

/** What is written in the first seconds answers something that the clip does not show. */
const BEFORE_CLIP_SEC = 4;
/** A line that comes this long after the best moment is the answer to it. */
const ANSWER_SEC = { from: 0.5, to: 12 };
/** Whoever reads a message and has to laugh does so within this time. */
const READ_SEC = { from: 0.3, to: 5 };
const READS = ["laugh", "smile", "shoulder-shake", "shout"] as const;
const READ_OVER = 0.3;

/** The messages of a spike that may stand in the picture, the best first. */
function messagesOf(spike: FactOf<"chat-spike">, { facts, context }: Scene): Message[] {
    const start = Math.min(...context.kept.map((part) => part.fromSec)) + BEFORE_CLIP_SEC;
    const { best: top } = shapeOf({ facts, context });
    // A clip in which nothing happens has a loudest second too, and nobody answers that one.
    const best = top && top.score >= STRONG.normal ? top.peakSec : undefined;
    // Every message of the spike, not only the first of its sample, which is mostly one laugh repeated.
    const written: Array<{ text: string; atSec: number | null }> =
        spike.messages ?? spike.sample.map((text) => ({ text, atSec: null }));
    const writers = new Map<string, number>();

    for (const message of written) {
        const key = sentenceKey(message.text);
        writers.set(key, (writers.get(key) ?? 0) + 1);
    }

    const saidBefore = saidAround(factsOf(facts, "word"));
    const starts = READS.flatMap((id) => signalSource(id).spans(facts)).flatMap((span) =>
        span.score >= READ_OVER ? [span.fromSec] : []
    );
    const seen = new Set<string>();
    return written
        .filter(({ atSec }) => atSec === null || atSec >= start)
        .flatMap(({ text: message, atSec }): Message[] => {
            const text = withoutNames(message, context.viewers);
            const key = text && sentenceKey(text);

            if (!text || !key || seen.has(key)) {
                return [];
            }

            seen.add(key);
            const line = lineScore(text, saidBefore(atSec ?? spike.fromSec));
            // Two people writing the same words make it the line of the room.
            const shared = (writers.get(key) ?? 0) > 1;
            const late = best === undefined || atSec === null ? null : atSec - best;
            const answers = late !== null && late >= ANSWER_SEC.from && late <= ANSWER_SEC.to;
            // His own swear words get a bleep. One in large letters would undo that.
            const isRude = text.split(/\s+/).some((word) => swearLevel(word) === "strong");
            const isRead =
                atSec !== null && starts.some((at) => at >= atSec + READ_SEC.from && at <= atSec + READ_SEC.to);
            const more = (shared ? 0.2 : 0) + (answers ? 0.15 : 0) + (isRead ? 0.15 : 0) - (isRude ? 0.35 : 0);
            const score = line.score > 0 ? line.score + more : 0;
            const why = line.echo
                ? `the message picks up "${line.echo.replace(/[^\p{L}]/gu, "")}", which was just said`
                : shared
                  ? "more than one person writes it"
                  : isRead
                    ? "he reacts right after it was written"
                    : answers
                      ? "it is written right after the best moment"
                      : atSec === null
                        ? "one message says what everybody thinks"
                        : null;
            return [{ id: Bun.hash(key).toString(36), text, score, atSec, why }];
        })
        .sort((a, b) => b.score - a.score);
}

const lines = defineFact<Message[]>({
    id: "chat-lines",
    phrase: "one of the messages works alone as a line",
    none: (scene) =>
        factsOf(scene.facts, "chat-spike").some((spike) => (messagesOf(spike, scene)[0]?.score ?? 0) >= MIN_SCORE)
            ? "no message answers something in the clip, and he reacts to none of them"
            : "no message of the chat works alone: they are single emotes, links or names",
    find: (scene) =>
        factsOf(scene.facts, "chat-spike").flatMap((spike) => {
            const all = messagesOf(spike, scene);
            const isWild = scene.context.look.mode === "wild";
            const best = all.find((message) => isWild || message.why !== null);
            // A person can choose each of them.
            const messages = best ? [best, ...all.filter((message) => message !== best)] : [];
            return best && best.score >= MIN_SCORE
                ? [
                      {
                          fromSec: best.atSec ?? spike.fromSec,
                          toSec: best.atSec ?? spike.toSec,
                          peakSec: best.atSec ?? spike.fromSec,
                          score: Math.min(1, best.score),
                          sure: 0.9,
                          say: best.why ?? "one message says what everybody thinks",
                          data: messages,
                      },
                  ]
                : [];
        }),
});

export class ChatPunchline extends ClipEffect<typeof PARAMS> {
    readonly id = "chat-punchline";
    readonly title = "Chat has the punchline";
    readonly about = "One real message stands large in the picture when chat explodes. Names never show.";
    readonly group = "chat";
    readonly worth = 0.9;
    readonly needs = ["chat"] as const;
    readonly limits = { perClip: CHAT.perClip, apartSec: CHAT.apartSec, notWith: ["chat-storm"] };
    readonly params = PARAMS;
    // The spike is dated back to what it answers, and the message is some seconds later.
    readonly when = near(lines, signal("chat"), CHAT_DELAY_SEC);

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const messages = lines.of(moment) ?? [];
        const message = messages.find((item) => item.id === own.message) ?? messages[0];
        const words = own.text ?? message?.text;

        if (!words) {
            return refuse("no message of the chat may stand in the picture there");
        }

        const text = `💬 ${words}`;
        // Another message comes at its own time.
        const at = own.message ? (message?.atSec ?? moment.peakSec) : moment.peakSec;
        const start = Math.max(0, Math.min(at, scene.facts.durationSec - SHOWN_SEC));
        const during = spanOf(own.when, readable({ fromSec: start, toSec: start }, text, scene, SHOWN_SEC));
        const isStacked = partsOf(layoutAt(scene.context.layout, during.fromSec)).length > 0;
        const written = writeText({
            scene,
            own,
            text,
            during,
            // Beside a large face a smaller line still fits.
            sizes: words.length <= 32 ? [0.064, 0.052, 0.042] : [0.052, 0.042],
            wanted: { x: 0.5, y: isStacked ? 0.6 : 0.62 },
            animate: { kind: "slideUp", ms: 250 },
            others: "avoid",
            insists: own.text !== null || own.message !== null,
        });

        if ("refused" in written) {
            return written;
        }

        return {
            ops: [written.op],
            does: `Show the chat message "${words}" at ${clockAt(during.fromSec)}`,
            ...during,
            values: { ...written.values, text: words, message: message?.id ?? null, when: during },
            options: { message: messages.slice(0, MOST_CHOICES).map((item) => ({ id: item.id, title: item.text })) },
        };
    }
}

export const chatPunchline = new ChatPunchline();
