import type { Moment } from "./find-score";
import { FUNNY_LINE_SIGNAL } from "./highlights";
import type { Why } from "./reasons";
import { foldChat } from "./words";

/**
 * The sentence that made somebody laugh, found on this Mac from the times alone: the words of the recording, the
 * laughs, and what the chat writes back. No model reads anything.
 */

export interface SpokenLine {
    fromSec: number;
    toSec: number;
    text: string;
}

/** A laugh that was heard from him or a guest, or the start of the laughing of the chat (already moved back). */
export interface Laughed {
    atSec: number;
    by: "voice" | "chat";
}

export interface ChatMessage {
    atSec: number;
    who: string;
    text: string;
}

export interface FunnyLine {
    fromSec: number;
    toSec: number;
    text: string;
    laughAtSec: number;
    by: "voice" | "chat" | "echo";
}

/** A sentence ends at its mark, at a breath, or when it gets this long: automatic captions have no marks. */
const PAUSE_SEC = 1.2;
const MOST_LETTERS = 140;
const ENDS = /[.?!…]["“”')]*$/u;
/** So long before a laugh its sentence can end. The chat is dated less exactly than a voice. */
const BEFORE: Record<Laughed["by"], number> = { voice: 5, chat: 9 };
/** A laugh can start while the last word still sounds. */
const OVERLAP_SEC = 1.5;
const LEAST_WORDS = 3;
const ECHO_SEC = 40;
const ECHO_WORDS = 3;
const ECHO_LETTERS = 12;
const ECHO_PEOPLE = 2;
const ONLY_LAUGH = /^(?:(?:ha|he|hi|cha|lol|xd)+\W*)+$/iu;

export function sentencesOf(lines: readonly SpokenLine[]): SpokenLine[] {
    const sentences: SpokenLine[] = [];
    let open: SpokenLine | null = null;

    for (const line of lines) {
        const text = line.text.trim();

        if (!text) {
            continue;
        }

        if (
            open &&
            (line.fromSec - open.toSec > PAUSE_SEC ||
                open.text.length + text.length > MOST_LETTERS ||
                ENDS.test(open.text))
        ) {
            sentences.push(open);
            open = null;
        }

        open = open
            ? { fromSec: open.fromSec, toSec: line.toSec, text: `${open.text} ${text}` }
            : { fromSec: line.fromSec, toSec: line.toSec, text };
    }

    if (open) {
        sentences.push(open);
    }

    return sentences;
}

const wordsOf = (text: string): string[] => foldChat(text).match(/[\p{L}\p{N}]+/gu) ?? [];

const saysSomething = ({ text }: SpokenLine) => wordsOf(text).length >= LEAST_WORDS && !ONLY_LAUGH.test(text.trim());

/** The place of the first message at or after `sec`. The messages are in time order. */
function firstFrom(messages: readonly ChatMessage[], sec: number): number {
    let [low, high] = [0, messages.length];

    while (low < high) {
        const middle = (low + high) >> 1;

        if (messages[middle].atSec < sec) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    return low;
}

/** Whether enough people wrote a piece of the sentence back right after it. */
function echoed(sentence: SpokenLine, messages: readonly ChatMessage[]): boolean {
    const words = wordsOf(sentence.text);
    const runs = words
        .slice(0, Math.max(0, words.length - ECHO_WORDS + 1))
        .map((_, index) => words.slice(index, index + ECHO_WORDS).join(" "))
        .filter((run) => run.length >= ECHO_LETTERS);
    const people = new Set<string>();

    for (let index = firstFrom(messages, sentence.fromSec); index < messages.length; index++) {
        const message = messages[index];

        if (message.atSec > sentence.toSec + ECHO_SEC) {
            break;
        }

        const written = ` ${wordsOf(message.text).join(" ")} `;

        if (runs.some((run) => written.includes(` ${run} `))) {
            people.add(message.who);
        }
    }

    return people.size >= ECHO_PEOPLE;
}

/** So many people laughing in so many seconds is the chat laughing at one thing. */
const BURST_PEOPLE = 3;
const BURST_SEC = 10;

/** The seconds at which the chat started to laugh. The events are in time order. */
export function chatLaughs(events: ReadonlyArray<{ atSec: number; who: string; kinds: readonly string[] }>): Laughed[] {
    const laughing = events.filter(({ kinds }) => kinds.includes("laugh"));
    const bursts: Laughed[] = [];
    let until = Number.NEGATIVE_INFINITY;

    for (let first = 0; first < laughing.length; first++) {
        const { atSec } = laughing[first];
        const people = new Set<string>();

        for (let i = first; i < laughing.length && laughing[i].atSec < atSec + BURST_SEC; i++) {
            people.add(laughing[i].who);
        }

        if (atSec >= until && people.size >= BURST_PEOPLE) {
            bursts.push({ atSec, by: "chat" });
            until = atSec + BURST_SEC * 2;
        }
    }

    return bursts;
}

/** Every funny line, in the order of the recording. A voice that laughed counts before the chat. `messages`: in time order. */
export function funnyLines({
    lines,
    laughs,
    messages = [],
}: {
    lines: readonly SpokenLine[];
    laughs: readonly Laughed[];
    messages?: readonly ChatMessage[];
}): FunnyLine[] {
    const sentences = sentencesOf(lines).filter(saysSomething);
    const found = new Map<SpokenLine, FunnyLine>();

    for (const laugh of [...laughs].sort((a, b) => (a.by === b.by ? a.atSec - b.atSec : a.by === "voice" ? -1 : 1))) {
        const before = sentences.findLast(
            ({ fromSec, toSec }) =>
                fromSec < laugh.atSec && toSec <= laugh.atSec + OVERLAP_SEC && toSec >= laugh.atSec - BEFORE[laugh.by]
        );

        if (before && !found.has(before)) {
            found.set(before, { ...before, laughAtSec: laugh.atSec, by: laugh.by });
        }
    }

    for (const sentence of messages.length > 0 ? sentences : []) {
        if (!found.has(sentence) && echoed(sentence, messages)) {
            found.set(sentence, { ...sentence, laughAtSec: sentence.toSec, by: "echo" });
        }
    }

    return [...found.values()].sort((a, b) => a.fromSec - b.fromSec);
}

const MOST_SHOWN = 120;
const HOW: Record<FunnyLine["by"], string> = {
    voice: "then somebody laughs",
    chat: "then the chat laughed",
    echo: "the chat wrote it back",
};

const shortened = (text: string) => (text.length > MOST_SHOWN ? `${text.slice(0, MOST_SHOWN)}...` : text);

/** How much a funny line counts as a part of a moment. */
const WEIGHT = 6;

/**
 * The moment with its funny line as the first reason. It starts early enough to hold the whole line and ends after the
 * laugh. The line nearest the peak is the one.
 */
export function withFunnyLine(moment: Moment, lines: readonly FunnyLine[]): Moment {
    const [line] = lines
        .filter(({ laughAtSec }) => laughAtSec >= moment.fromSec && laughAtSec <= moment.toSec)
        .sort(
            (a, b) =>
                Number(b.by === "echo") - Number(a.by === "echo") ||
                Math.abs(a.laughAtSec - moment.peakSec) - Math.abs(b.laughAtSec - moment.peakSec)
        );

    if (!line) {
        return moment;
    }

    const say = `funny line: "${shortened(line.text)}" (${HOW[line.by]})`;
    const why: Why = {
        ...{ signal: FUNNY_LINE_SIGNAL, reason: "said", score: line.by === "chat" ? 0.6 : 0.9, weight: WEIGHT },
        ...{ count: null, fromSec: line.fromSec, toSec: line.toSec, say },
    };
    return {
        ...moment,
        fromSec: Math.max(0, Math.min(moment.fromSec, Math.floor(line.fromSec) - 1)),
        toSec: Math.max(moment.toSec, Math.ceil(line.laughAtSec) + 3),
        reasons: [say, ...moment.reasons],
        why: [why, ...moment.why],
    };
}

/** A sentence that runs on may move the end of a moment this far. */
const MOST_LATER_SEC = 10;

/** A moment ends after the sentence that is being spoken at its end. */
export function endAfterSentence(moment: Moment, sentences: readonly SpokenLine[]): Moment {
    const open = sentences.find(({ fromSec, toSec }) => fromSec < moment.toSec && toSec > moment.toSec);
    return open && open.toSec - moment.toSec <= MOST_LATER_SEC ? { ...moment, toSec: Math.ceil(open.toSec) } : moment;
}
