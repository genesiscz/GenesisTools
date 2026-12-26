import { foldText } from "@genesiscz/utils/meetings/people-directory";
import { type MeetingItem, type MeetingRecord, speakerVoices } from "@genesiscz/utils/meetings/record";
import { heardLineAt } from "@genesiscz/utils/transcribe/apply";
import type { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { termFixPattern } from "@genesiscz/utils/transcribe/terms";
import { contradictionOf } from "./engine/review/contradiction";
import { storedPresentAt } from "./person-stays";
import { itemsNamed } from "./questions";

export interface DecidedLine {
    index: number;
    startSec?: number;
    endSec?: number;
    speaker: string;
    text: string;
}

/**
 * The source lines an item changes. Ranges keep the correction engine's inclusive end and label filter. Only the item's
 * candidate lines are visited: a range's lines by a start-time lookup and a term's resolved anchors directly, so a
 * question with many targets does not scan the whole transcript once per target.
 */
export function itemLines(item: MeetingItem, transcript: TranscriptLines): DecidedLine[] {
    const { candidates, matches } = lineMatcher(item, transcript);
    const indexes = candidates ?? transcript.entries.keys();
    const lines: DecidedLine[] = [];

    for (const index of indexes) {
        const entry = transcript.entries[index];
        if (entry && matches(entry, index) && entry.text.trim()) {
            lines.push({
                index,
                startSec: entry.startSec,
                endSec: transcript.end(index),
                speaker: entry.speaker,
                text: entry.text,
            });
        }
    }

    return lines;
}

type LineTest = (entry: TranscriptLines["entries"][number], index: number) => boolean;

/** The lines that start in a time range, in transcript order. */
function startingIn(transcript: TranscriptLines, fromSec: number, toSec: number): number[] {
    return transcript.startingBetween(fromSec, toSec).map(({ index }) => index);
}

/**
 * Whether a source line belongs to `item`, with the lines worth testing (`candidates`, in transcript order) when the
 * item names them; without them every line is tested. A term's pattern and anchors depend on the item only, so they
 * are resolved once here and not again for every line; every anchor must still resolve, and the line must be one of
 * them.
 */
function lineMatcher(item: MeetingItem, transcript: TranscriptLines): { candidates?: number[]; matches: LineTest } {
    if (item.kind === "speaker-range" || item.kind === "label") {
        return {
            candidates: startingIn(transcript, item.fromSec, item.toSec),
            matches: (entry) =>
                entry.startSec !== undefined &&
                entry.startSec >= item.fromSec &&
                entry.startSec <= item.toSec &&
                entry.speaker === item.label,
        };
    }

    if (item.kind === "term") {
        const found = termFixPattern({ ...item, replacement: item.proposed ?? item.heard });
        // One test per line: a global pattern would carry its position from one line to the next.
        const pattern = new RegExp(found.source, found.flags.replace("g", ""));
        const local = item.scope === "line" || item.quote !== undefined || item.meaning !== undefined;
        const anchorLine = item.evidence?.transcriptLine;
        const anchors =
            item.reach?.lines ??
            (local && item.atSec !== undefined
                ? [{ atSec: item.atSec, ...(typeof anchorLine === "number" ? { line: anchorLine } : {}) }]
                : undefined);
        const targets = anchors?.map((anchor) => heardLineAt(transcript, anchor, found));
        const lines =
            targets === undefined
                ? undefined
                : targets.every((target) => target.kind === "found")
                  ? [...new Set(targets.flatMap((target) => (target.kind === "found" ? [target.index] : [])))].sort(
                        (a, b) => a - b
                    )
                  : [];
        return { ...(lines ? { candidates: lines } : {}), matches: (entry) => pattern.test(entry.text) };
    }

    if (item.kind === "join") {
        return {
            candidates: startingIn(transcript, item.atSec, item.atSec),
            matches: (entry) => entry.startSec === item.atSec,
        };
    }

    return {
        candidates: startingIn(transcript, item.fromSec, item.toSec),
        matches: (entry) =>
            entry.startSec !== undefined &&
            entry.startSec >= item.fromSec &&
            (entry.startSec < item.toSec || entry.startSec === item.fromSec),
    };
}

/** A question decides its targets wherever they are, or its own half-open span when it has no targets. */
export function decidedLines(options: {
    record: MeetingRecord;
    question: Extract<MeetingItem, { kind: "question" }>;
    transcript: TranscriptLines;
}): DecidedLine[] {
    const { record, question, transcript } = options;
    // A long range can hold other lines too: only the listed ones change.
    const listed = contradictionOf(question) && new Set(contradictionOf(question)?.lines.map((line) => line.index));
    const targets = record.items.filter((item) => question.decides.includes(item.id));
    const lines = (targets.length ? targets : [question]).flatMap((item) => itemLines(item, transcript));
    return [...new Map(lines.map((line) => [line.index, line])).values()]
        .filter((line) => !listed || listed.has(line.index))
        .sort((a, b) => a.index - b.index);
}

export function personKey(text: string): string {
    return nameTokens(text).sort().join(" ");
}

/** A text's words without accents, in lower case: the one folding that every name comparison here uses. */
function foldWords(text: string): string[] {
    return (
        text
            .normalize("NFD")
            .replace(/\p{M}/gu, "")
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu) ?? []
    );
}

export type PersonAnswer = { kind: "people"; people: string[] } | { kind: "comment"; text: string };

export function parsePersonAnswer(options: { text: string; people: string[]; self?: string }): PersonAnswer {
    const text = options.text.trim();
    const seen = new Set<string>();
    const known = options.people.filter((name) => {
        const key = personKey(name);
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
    const exact = known.find((name) => personKey(name) === personKey(text));
    if (exact) {
        return { kind: "people", people: [exact] };
    }
    const folded = ` ${foldWords(text).join(" ")} `;
    const matches = known.flatMap((name) => {
        const tokens = nameTokens(name);
        const positions = tokens.filter((token) => token.length > 2).map((token) => folded.indexOf(` ${token} `));
        return positions.length > 0 && positions.every((at) => at >= 0)
            ? [{ name, at: Math.min(...positions), tokens }]
            : [];
    });
    if (options.self && /\b(me|myself|ja)\b/.test(folded)) {
        matches.push({
            name: options.self,
            at: Math.max(0, folded.search(/\b(me|myself|ja)\b/)),
            tokens: [...SELF_WORDS],
        });
    }
    const people = [...new Set(matches.sort((a, b) => a.at - b.at).map((match) => match.name))];
    if (people.length === 1 && /\b(then|potom|pak|second|druha|druhy|druhe)\b/.test(folded)) {
        return { kind: "comment", text };
    }
    // Only names joined into a list identify: any other word ("not", "whether", "cannot tell") keeps the prose a
    // comment, so a mention of a name never confirms a speaker.
    const named = new Set(matches.flatMap((match) => match.tokens));
    const rest = folded
        .trim()
        .split(" ")
        .filter((word) => word && !named.has(word) && !ANSWER_GLUE.has(word));
    return people.length > 0 && rest.length === 0 ? { kind: "people", people } : { kind: "comment", text };
}

/** An answer that names somebody whom the meeting does not know, or nobody, and still decides the question. */
export type StatedAnswer = { kind: "several" } | { kind: "cannot-tell" } | { kind: "people"; people: string[] };

/** The whole answer in these words, without accents and signs: anything more is prose, and prose stays a comment. */
const SEVERAL_ANSWERS = new Set(
    [
        ...["several", "multiple", "more", "two", "vice", "vic", "nekolik"].flatMap((many) =>
            ["people", "persons", "voices", "speakers", "lidi", "hlasu"].map((who) => `${many} ${who}`)
        ),
        "several",
        "more than one person",
        "more than one voice",
    ].flatMap((words) => [words, `there are ${words}`])
);
const CANNOT_TELL_ANSWERS = new Set(
    ["cannot tell", "can not tell", "can t tell", "cant tell", "do not know", "don t know", "dont know"]
        .flatMap((words) => [words, `i ${words}`])
        .concat("nevim", "nepoznam", "nepoznam to", "nelze poznat", "neda se poznat")
);

/** Words that start an answer with a capital letter and belong to no name. */
const NO_NAME_WORDS = new Set(
    [
        "not no yes nobody somebody someone anybody everybody maybe probably perhaps likely possibly certainly surely",
        "both either neither or nor but the this these those there here he she they we you other another different same",
        "unknown unclear unsure person people voice voices speaker speakers sounds seems could might should",
        "ne ano nikdo nekdo mozna asi snad urcite nebo ani oba obe ten ta ti jiny jina jini stejny neznamy hlas osoba",
    ]
        .join(" ")
        .split(" ")
);
const NAME_PARTICLES = new Set("van von der den de da di du del la le el al bin ben ter ten".split(" "));

/**
 * Whether a text is a person's full name and nothing else: two to four words with a capital letter each. One word can be
 * "Music", and a sentence can hold a name and say that it is not that person.
 */
function isFullName(text: string): boolean {
    const words = text.split(/\s+/);
    const capital = (word: string | undefined) =>
        word !== undefined && /^\p{Lu}(?:\.|[\p{L}\p{M}'’-]*\p{L})$/u.test(word);
    return (
        words.length <= 4 &&
        words.filter(capital).length >= 2 &&
        capital(words[0]) &&
        capital(words.at(-1)) &&
        words.every((word) => capital(word) || NAME_PARTICLES.has(word)) &&
        !foldWords(text).some((word) => NO_NAME_WORDS.has(word) || SELF_WORDS.has(word))
    );
}

/** One word that can be a name: "Petr", and not "Unclear" or "Me". "Music" passes, so nothing is named without a question. */
function isOneName(text: string): boolean {
    const [word, ...rest] = foldWords(text);
    return (
        /^\p{Lu}[\p{L}\p{M}'’-]*\p{L}$/u.test(text) &&
        word !== undefined &&
        rest.length === 0 &&
        !NO_NAME_WORDS.has(word) &&
        !SELF_WORDS.has(word) &&
        !ANSWER_GLUE.has(word)
    );
}

/** Between two names of an answer: "Alice, then Bob", "Alice + Bob", "Alice and Bob". */
const NAME_JOIN = /\s*,\s*(?:then|potom|pak)\s+|\s+(?:then|potom|pak|and|a)\s+|\s*[+,]\s*/u;

/**
 * What an answer says that names not only people whom the meeting knows: several people, "I cannot tell", or full names,
 * alone or joined with others. `known` gives the known person of one name.
 */
export function statedAnswer(
    answer: string,
    known: (name: string) => string | undefined,
    /** A person said that a one-word name is a new person, so it needs no last name. */
    options: { newPerson?: boolean } = {}
): StatedAnswer | undefined {
    const text = answer.trim().replace(/[.!]+$/u, "");
    const folded = foldWords(text).join(" ");
    if (SEVERAL_ANSWERS.has(folded)) {
        return { kind: "several" };
    }

    if (CANNOT_TELL_ANSWERS.has(folded)) {
        return { kind: "cannot-tell" };
    }

    const people = text
        .split(NAME_JOIN)
        .map((name) => known(name) ?? (isFullName(name) || (options.newPerson && isOneName(name)) ? name : undefined));
    return people.every((name) => name !== undefined)
        ? { kind: "people", people: [...new Set(people.map((name) => name.replace(/\s+/g, " ")))] }
        : undefined;
}

/**
 * The names of an answer in which at least one is a single word of nobody known, each with whether it is `unknown`.
 * Undefined for every other answer: a name that is known or full needs no question, and prose is no name.
 */
export function onePartNames(
    answer: string,
    known: (name: string) => string | undefined
): Array<{ name: string; unknown: boolean }> | undefined {
    const text = answer.trim().replace(/[.!]+$/u, "");

    if (statedAnswer(text, known) || !statedAnswer(text, known, { newPerson: true })) {
        return undefined;
    }

    return text.split(NAME_JOIN).map((part) => {
        const name = known(part);
        return { name: name ?? part, unknown: name === undefined && !isFullName(part) };
    });
}

/** The user's own words for themselves, which name `self` in a person answer. */
const SELF_WORDS = new Set(["me", "myself", "ja"]);

/** The words a person answer may hold besides the names: list joins, order words and an affirming lead-in. */
const ANSWER_GLUE_WORDS =
    "and a i plus with s se then potom pak first second nejdriv druha druhy druhe it is was that this to je byl byla";
const ANSWER_GLUE = new Set(ANSWER_GLUE_WORDS.split(" "));

/** A name's words, folded for matching, without a parenthesised note. */
export function nameTokens(name: string): string[] {
    return foldWords(name.replace(/\([^)]*\)/g, ""));
}

/** Every person the record names. A line that several people speak gives its voices, never their joined name. */
export function recordPeople(record: MeetingRecord): string[] {
    return [
        ...new Set(
            [
                ...record.participants.map((person) => person.name),
                ...(record.attendance?.people.map((person) => person.name) ?? []),
                ...Object.values(record.speakers.labels),
                ...record.items.flatMap((item) =>
                    item.kind === "speaker-range" && item.status === "confirmed" && item.speaker ? [item.speaker] : []
                ),
            ].flatMap(speakerVoices)
        ),
    ];
}

type TypedChoice = { answer: string; comment?: string; candidates?: string[] };

/** A relayed answer is allowed to be a sentence. Only a choice or explicit spelling
 * can replace a term. Names outside the current meeting cannot win a shorthand match. */
export function typedChoice(
    record: MeetingRecord,
    question: Extract<MeetingItem, { kind: "question" }>,
    answer: string
): TypedChoice {
    const value = answer.trim();
    if (!value || question.choices.includes(value)) {
        return { answer: value };
    }

    const comment = (candidates: string[]): TypedChoice => ({
        answer: "",
        comment: value,
        ...(candidates.length ? { candidates } : {}),
    });

    if (question.about === "term") {
        const key = (word: string) =>
            foldText(word)
                .replace(/[.!?…,;:]+$/u, "")
                .trim();
        const normalized = key(value);
        const choices = normalized ? [...new Set(question.choices.filter((word) => key(word) === normalized))] : [];
        return choices.length === 1 ? { answer: choices[0]! } : comment(choices);
    }

    if (question.about !== "speaker" || !/^[\p{L}\p{M}][\p{L}\p{M}'’-]+[.!?]?$/u.test(value)) {
        return { answer: value };
    }

    const wanted = personKey(value);
    if (!wanted || SELF_WORDS.has(wanted) || ANSWER_GLUE.has(wanted)) {
        return { answer: value };
    }

    const people = new Map<string, string>();
    for (const name of [...question.choices, ...recordPeople(record).filter(presentInQuestion(record, question))]) {
        const tokens = nameTokens(name);
        if (tokens[0] === wanted || tokens.at(-1) === wanted) {
            const key = personKey(name);
            if (!people.has(key)) {
                people.set(key, name);
            }
        }
    }

    const matches = [...people.values()];
    return matches.length > 1 ? comment(matches) : { answer: matches[0] ?? value };
}

export interface VoiceSegment {
    fromWord: number;
    speaker: string;
}

export function sentenceSegments(text: string, people: string[]): VoiceSegment[] | undefined {
    const words = text.trim().split(/\s+/);
    const starts = [
        0,
        ...words.flatMap((word, index) => (/[.!?]["'”’)]*$/.test(word) && index + 1 < words.length ? [index + 1] : [])),
    ];
    if (starts.length < people.length) {
        return undefined;
    }
    return people.map((speaker, index) => ({ fromWord: starts[index]!, speaker }));
}

/**
 * Whether a person was in the call at a time, by the same stays every other reader starts from (`storedPresentAt`):
 * hand-corrected stays win over imported attendance, so the choices and the parsed answers agree with the presence.
 */
export function personPresent(record: MeetingRecord, name: string, sec: number): boolean {
    return storedPresentAt(record, name, sec);
}

/**
 * Whether a person was in the call at a line that a speaker question decides, or at the clip that it plays. A question
 * about a whole voice reaches over the meeting, so the time of its first line says nothing about a person who came
 * later. Every reader that offers or accepts a name for a question asks here.
 */
export function presentInQuestion(
    record: MeetingRecord,
    question: Extract<MeetingItem, { kind: "question" }>
): (name: string) => boolean {
    const moments = new Set([
        question.fromSec,
        ...(question.clip ? [question.clip.fromSec] : []),
        ...itemsNamed(record, question.decides).flatMap((item) =>
            item.kind === "speaker-range" ? [item.fromSec] : []
        ),
    ]);
    return (name) => [...moments].some((sec) => personPresent(record, name, sec));
}
