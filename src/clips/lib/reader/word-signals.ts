import type { Reason } from "../reasons";
import { usualAndSpread } from "../signal";
import { swearLevel } from "../swears";
import { foldChat } from "../words";
import crowd from "./crowd-words.json";
import type { MarkKind, TrackLine, TrackWord } from "./track";
import { wordsOfTrack } from "./track";

/** One place in the words where something shows that people react or that something happens. */
export interface Hit {
    atSec: number;
    /** 1 for a clear sign, less for a weak one. */
    worth: number;
    /** What was said there, when the sign is a word. */
    text?: string;
}

export interface TrackFacts {
    lines: readonly TrackLine[];
    words: readonly TrackWord[];
    /** The level of each second from the start of the recording, when its sound was loaded. */
    levels: readonly number[] | null;
}

/** One sign that the words alone show. A new one is a row in the table below. */
export interface WordSignal {
    id: string;
    reason: Reason;
    /** The most that it counts in one half minute. */
    weight: number;
    /** So many are nothing special, whatever the usual of the evening is. */
    least: number;
    find(track: TrackFacts): Hit[];
    say(count: number, hits: readonly Hit[]): string;
}

const times = (count: number, one: string, many: string) => (count === 1 ? one : `${count} ${many}`);
const quoted = (hits: readonly Hit[]) => {
    const texts = [...new Set(hits.map(({ text }) => text).filter((text) => text !== undefined))].slice(0, 2);
    return texts.map((text) => `"${text}"`).join(" and ");
};

const marked =
    (kind: MarkKind, worth = 1) =>
    ({ lines }: TrackFacts): Hit[] =>
        lines.flatMap(({ marks }) => marks.filter((mark) => mark.kind === kind).map(({ atSec }) => ({ atSec, worth })));

const LAUGH_WORD = /^(?:(?:a?h[ae]){2,}h?|(?:hi){2,}|(?:cha){2,})$/u;

/** A pattern of the list: "umrel*" is any ending, a phrase stands as it is. */
function matcher(list: readonly string[]): RegExp {
    const parts = list.map((item) =>
        foldChat(item)
            .replace(/[.+?^${}()|[\]\\]/gu, "\\$&")
            .replace(/\*/gu, "\\p{L}*")
    );
    return new RegExp(`(?<!\\p{L})(?:${parts.join("|")})(?!\\p{L})`, "gu");
}

const HAPPENS = matcher(crowd.happens);
const DISBELIEF = matcher(crowd.disbelief);
const MONEY =
    /(?<!\d)(?:\d{1,3}(?:[ .]\d{3})+|\d+ ?(?:tisic|milion|miliard|euro|eur|korun|kc|dolar)\p{L}*|(?:sto|dve ste|tri sta|pet set) tisic|milion\p{L}*)(?!\d)/gu;

const said =
    (pattern: RegExp) =>
    ({ lines }: TrackFacts): Hit[] =>
        lines.flatMap(({ fromSec, text }) =>
            [...foldChat(text).matchAll(pattern)].map((found) => ({
                atSec: fromSec,
                worth: 1,
                // Folding keeps the number of letters, so the place in the folded text is the place in the line.
                text: text.normalize("NFC").slice(found.index, found.index + found[0].length),
            }))
        );

/** A question that somebody else answers at once with a few words. */
const ANSWER_SEC = 5;
const ANSWER_WORDS = 4;

function shortAnswers({ lines }: TrackFacts): Hit[] {
    return lines.flatMap((line, index) => {
        const next = lines[index + 1];

        if (!line.text.trimEnd().endsWith("?") || !next?.startsTurn || next.fromSec - line.toSec > ANSWER_SEC) {
            return [];
        }

        const isShort = next.text.split(/\s+/u).filter(Boolean).length <= ANSWER_WORDS;
        return isShort && next.text ? [{ atSec: next.fromSec, worth: 1, text: next.text }] : [];
    });
}

const REPEAT_WORDS = 3;
/** "jo jo jo" and "ne ne ne" are how people talk. */
const TALK = new Set("jo joo no ne ok hej hele tak ja a to je na se si ty mm hm nie ano ale vole".split(" "));

function repeated({ words }: TrackFacts): Hit[] {
    const plain = words.flatMap((word) =>
        word.text.split(/\s+/u).map((text) => ({ ...word, text, key: foldChat(text).replace(/[^\p{L}\d]/gu, "") }))
    );
    const hits: Hit[] = [];

    for (let index = 0; index < plain.length; index++) {
        const { key, text, fromSec } = plain[index];
        let last = index;

        while (plain[last + 1]?.key === key) {
            last++;
        }

        if (last - index + 1 >= REPEAT_WORDS && key.length >= 3 && !TALK.has(key)) {
            hits.push({ atSec: fromSec, worth: 1, text: text.replace(/[^\p{L}\d]/gu, "") });
        }

        index = last;
    }

    return hits;
}

function swears({ lines, words }: TrackFacts): Hit[] {
    return [
        ...lines.flatMap(({ fromSec, hidden }) => Array.from({ length: hidden }, () => ({ atSec: fromSec, worth: 1 }))),
        ...words.flatMap(({ fromSec, text }) =>
            text.split(/\s+/u).some((word) => swearLevel(word) === "strong") ? [{ atSec: fromSec, worth: 1 }] : []
        ),
    ].sort((a, b) => a.atSec - b.atSec);
}

/** Below this it is a waiting screen or a muted part, which says nothing about how loud he usually is. */
const SILENT_DB = -60;
const LOUD_Z = 2;
const LEAST_SPREAD_DB = 2;

/** The seconds that are far louder than his usual. A shout gets no sign in the captions when it is one with words. */
function loudSeconds({ levels }: TrackFacts): Hit[] {
    const audible = (levels ?? []).filter((db) => db > SILENT_DB);
    const { usual, spread } = usualAndSpread(audible);
    const line = usual + LOUD_Z * Math.max(LEAST_SPREAD_DB, spread);
    return (levels ?? []).flatMap((db, atSec) => (db > line ? [{ atSec, worth: 1 }] : []));
}

/**
 * The weights follow nine evenings of one streamer (the note 2026-12-28-Reader.md): a laugh and a loud second say the most, the
 * others little. The first words after a long silence said nothing in any of them, so they are no sign.
 */
export const WORD_SIGNALS: readonly WordSignal[] = [
    {
        id: "words-laugh",
        reason: "laugh",
        weight: 6,
        least: 1,
        find: (track) => [
            ...marked("laugh")(track),
            ...track.words.flatMap(({ fromSec, text }) =>
                LAUGH_WORD.test(foldChat(text).replace(/[^\p{L}]/gu, "")) ? [{ atSec: fromSec, worth: 1 }] : []
            ),
        ],
        say: (count) => times(count, "somebody laughs", "laughs in half a minute"),
    },
    {
        id: "words-scream",
        reason: "shout",
        weight: 3,
        least: 1,
        find: (track) => [...marked("scream")(track), ...marked("cheer")(track)],
        say: (count) => times(count, "somebody screams", "screams in half a minute"),
    },
    {
        id: "words-loud",
        reason: "sound",
        weight: 3,
        least: 1,
        find: loudSeconds,
        say: (count) => `it is much louder than usual for ${times(count, "a second", "seconds")}`,
    },
    {
        id: "words-breath",
        reason: "said",
        weight: 1,
        least: 1,
        find: marked("breath"),
        say: (count) => times(count, "somebody sighs", "sighs in half a minute"),
    },
    {
        id: "words-swear",
        reason: "shout",
        weight: 2,
        least: 2,
        find: swears,
        say: (count) => times(count, "a swear word falls", "swear words fall"),
    },
    {
        id: "words-turns",
        reason: "said",
        weight: 1,
        least: 4,
        find: ({ lines }) =>
            lines.flatMap(({ fromSec, turns }) => Array.from({ length: turns }, () => ({ atSec: fromSec, worth: 1 }))),
        say: (count) => `they talk over each other, ${count} changes of the speaker`,
    },
    {
        id: "words-answer",
        reason: "said",
        weight: 0.5,
        least: 1,
        find: shortAnswers,
        say: (_, hits) => `a question gets a short answer: ${quoted(hits)}`,
    },
    {
        id: "words-repeat",
        reason: "said",
        weight: 1,
        least: 1,
        find: repeated,
        say: (_, hits) => `a word is said again and again: ${quoted(hits)}`,
    },
    {
        id: "words-money",
        reason: "said",
        weight: 0.5,
        least: 1,
        find: said(MONEY),
        say: (_, hits) => `a number that people like is said: ${quoted(hits)}`,
    },
    {
        id: "words-happens",
        reason: "said",
        weight: 1,
        least: 1,
        find: said(HAPPENS),
        say: (_, hits) => `something happens: ${quoted(hits)}`,
    },
    {
        id: "words-disbelief",
        reason: "said",
        weight: 0.5,
        least: 1,
        find: said(DISBELIEF),
        say: (_, hits) => `he does not believe it: ${quoted(hits)}`,
    },
];

export const factsOfTrack = (lines: readonly TrackLine[], levels: readonly number[] | null = null): TrackFacts => ({
    lines,
    words: wordsOfTrack(lines),
    levels,
});
