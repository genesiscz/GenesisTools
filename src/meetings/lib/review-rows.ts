import { isDeepStrictEqual } from "node:util";
import { logger } from "@genesiscz/utils/logger";
import { onePerPerson } from "@genesiscz/utils/meetings/meeting-names";
import { type RoomDevice, roomDeviceAccountKeys, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule, meetingRuleNames } from "@genesiscz/utils/meetings/rules";
import { predictionScope, readVoiceLibrary, type VoiceScope, voicesIn } from "@genesiscz/utils/meetings/voice-library";
import { LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { actorText } from "./decision-journal";
import { guardedSpeakerReview, speakerReviewCandidate } from "./engine/evidence/attribution";
import { contradictionOf } from "./engine/review/contradiction";
import { voiceFindingOf } from "./engine/words/finding";
import { factSentences, namedByFacts } from "./engine/words/why";
import { itemWhat } from "./item-text";
import { personPresent } from "./listen-answers";
import { momentsInText } from "./moment-schema";
import { answeredLines, DEFAULT_LONGEST_CLIP_SEC } from "./played-part";
import {
    askedRank,
    heardTimes,
    inputNeeded,
    itemsNamed,
    NONE_OF_THESE,
    namedSinceAsked,
    type QuestionItem,
    questionLabel,
    questionView,
} from "./questions";
import { indicatorIgnoredSentence, itemKindWord, labelerReasonSentence, type ReasonEvidence } from "./reason-words";
import type {
    ClockTime,
    ReviewRow,
    ReviewRows,
    ReviewRowsPatch,
    RowChoice,
    RowPart,
    RowSource,
    RowVoice,
    TextPiece,
} from "./review-row-schema";
import { askedInAnother, askedInText } from "./shared-voices/evidence";
import { speakerChoiceScores } from "./speaker-scores";

export * from "./review-row-schema";

/**
 * The review rows of a meeting (F3): one row per item with its structured question, its typed choices, its edit kind,
 * its sources, its Moment and its last decision. The Meetings window, `tools meetings rows`, `items` and the REPL print
 * from these rows, so a question reads the same everywhere and the window computes nothing itself. Every word a person
 * reads for a code (a labeler's reason, an item kind) comes from the one table in reason-words.ts.
 *
 * The order is one rule (G32): open rows first and decided rows after them (U15, U16), each group in the same order:
 * questions first, by uncertain words and distinct answer targets as they were when the question was asked
 * (`askedRank`), then by time, which is the order `listen` asks them in until an answer raises another question's
 * confidence; then every other item by time, then by id. Legacy and term questions use their priority. A decision
 * moves its row into the decided group; the window keeps a row it has just decided in place while it is shown. Open
 * questions under `playback.listen.minPriority` are left out, as `listen` leaves them, and counted (G13).
 */

const { log } = logger.scoped("meetings-rows");

type Transcript = readonly TranscriptEntry[] | TranscriptLines;
type TermItem = Extract<MeetingItem, { kind: "term" }>;

export function clockTime(sec: number): ClockTime {
    return { sec, text: formatClock(sec) };
}

/** Characters of transcript a row quotes before it cuts with "…". */
const SAID_CHARS = 240;

/**
 * One typed candidate score as suggest writes it (`evidence.candidateScores`); other keys are dropped. A score outside
 * 0 to 1 is left out like one that does not read, because a row choice's confidence is 0 to 1 (`rowChoiceSchema`).
 */
const candidateScoreSchema = z.object({ term: z.string(), confidence: z.number().min(0).max(1) });

/**
 * A term's candidates with their confidence 0 to 1, best first: the typed `evidence.candidateScores` of a newer
 * suggestion, else the "EMP 82 %" strings of `evidence.candidates` a saved record holds (decision 7). A candidate
 * without a score is left out rather than given one.
 */
export function candidateScores(item: MeetingItem): Array<{ term: string; confidence: number }> {
    const typed = item.evidence?.candidateScores;

    if (Array.isArray(typed)) {
        return typed
            .flatMap((one: unknown) => {
                const candidate = candidateScoreSchema.safeParse(one);
                return candidate.success ? [candidate.data] : [];
            })
            .sort((a, b) => b.confidence - a.confidence);
    }

    const strings = item.evidence?.candidates;

    if (!Array.isArray(strings)) {
        return [];
    }

    return strings
        .flatMap((one: unknown) => {
            const match = typeof one === "string" ? /^(.*\S)\s+(\d+(?:[.,]\d+)?)\s*%$/u.exec(one) : null;
            const confidence = match ? Number(match[2]!.replace(",", ".")) / 100 : Number.NaN;
            return match && confidence <= 1 ? [{ term: match[1]!, confidence }] : [];
        })
        .sort((a, b) => b.confidence - a.confidence);
}

const REFERENCE_PATTERNS: Array<{ pattern: RegExp; piece: (match: RegExpExecArray) => Omit<TextPiece, "text"> }> = [
    { pattern: /https?:\/\/[^\s)>\]]+/gu, piece: (match) => ({ url: match[0] }) },
    { pattern: /\bcommit\s+([0-9a-f]{7,40})\b/giu, piece: (match) => ({ commit: match[1]! }) },
    { pattern: /\b(?:ADO|AB#|work item)\s*#?(\d{3,})\b/giu, piece: (match) => ({ workItem: match[1]! }) },
    {
        pattern: /([\p{L}\p{N}_./-]+)(?:\s+[0-9a-f]{7,40})?,\s*(?:line|ř\.)\s*(\d+)/giu,
        piece: (match) => ({ document: { path: match[1]!, line: Number(match[2]) } }),
    },
];

/**
 * A reason or a question text as pieces: plain words, the times and ranges it names (a Moment each), and the commits,
 * work items, document lines and URLs it cites (G19). One parser for every row text.
 */
export function textPieces(text: string): TextPiece[] {
    const found: Array<{ start: number; end: number; piece: TextPiece }> = momentsInText(text).map((mention) => ({
        start: mention.start,
        end: mention.end,
        piece: { text: mention.text, target: mention.target },
    }));

    for (const { pattern, piece } of REFERENCE_PATTERNS) {
        for (const match of text.matchAll(pattern)) {
            const start = match.index;
            const end = start + match[0].length;

            if (!found.some((one) => one.start < end && start < one.end)) {
                found.push({ start, end, piece: { text: match[0], ...piece(match as RegExpExecArray) } });
            }
        }
    }

    found.sort((a, b) => a.start - b.start);
    const pieces: TextPiece[] = [];
    let at = 0;

    for (const one of found) {
        if (one.start > at) {
            pieces.push({ text: text.slice(at, one.start) });
        }

        pieces.push(one.piece);
        at = one.end;
    }

    if (at < text.length) {
        pieces.push({ text: text.slice(at) });
    }

    return pieces;
}

/**
 * What the engine's own question sentences ask, without the times baked into them (G20): the row's `when` part holds
 * the time as a Moment. An agent's question text matches none and is kept whole, its times turned into Moments.
 */
const ENGINE_QUESTIONS: Array<{ pattern: RegExp; asks: (match: RegExpExecArray) => string }> = [
    {
        pattern: /^Who speaks under (.+?) from \S+ to \S+?(?: \(\d+ ranges\))?\?$/u,
        asks: (match) => `Who speaks under ${match[1]}?`,
    },
    { pattern: /^Is "(.+)" at \S+ really "(.+)"\?$/u, asks: (match) => `Is "${match[1]}" really "${match[2]}"?` },
    { pattern: /^What is "(.+)" at \S+\?$/u, asks: (match) => `What is "${match[1]}"?` },
    { pattern: /^Who says "(.+)" \(\S+ to \S+?(?:, [^)]*)?\)\?$/u, asks: (match) => `Who says "${match[1]}"?` },
];

function askedPieces(question: QuestionItem): TextPiece[] {
    for (const { pattern, asks } of ENGINE_QUESTIONS) {
        const match = pattern.exec(question.question);

        if (match) {
            return [{ text: asks(match) }];
        }
    }

    return textPieces(question.question);
}

function linesOf(transcript: Transcript): TranscriptLines {
    return transcript instanceof TranscriptLines ? transcript : new TranscriptLines(transcript);
}

/** The transcript line at a time: one starting there, else the last one that started before it. */
function lineAt(lines: TranscriptLines, atSec: number): { index: number; entry: TranscriptEntry } | undefined {
    let found: { index: number; entry: TranscriptEntry } | undefined;

    for (const [index, entry] of lines.entries.entries()) {
        if (entry.startSec === undefined) {
            continue;
        }

        if (entry.startSec > atSec + LINE_AT_TOLERANCE_SEC) {
            break;
        }

        found = { index, entry };
    }

    return found;
}

function cut(text: string): string {
    return text.length > SAID_CHARS ? `${text.slice(0, SAID_CHARS)}…` : text;
}

/**
 * The words said from one time to another, each line that starts in the span. With `voices`, only the lines of those
 * voices (a speaker range quotes its own speaker, not the people talking over it); all lines when none of theirs is
 * in the span.
 */
function saidBetween(lines: TranscriptLines, fromSec: number, toSec: number, voices: readonly string[] = []): string {
    const inSpan = lines.entries.filter(
        (entry) => entry.startSec !== undefined && entry.startSec >= fromSec - 0.5 && entry.startSec < toSec
    );
    const own = inSpan.filter((entry) => voices.some((voice) => sameName(voice, entry.speaker)));
    return (own.length > 0 ? own : inSpan).map((entry) => entry.text).join(" ");
}

/**
 * The names a speaker range's lines carry: its label, or the label's name in this meeting. Not the range's proposed
 * speaker: that may be someone else talking in the same span.
 */
function voicesOf(record: MeetingRecord, item: MeetingItem): string[] {
    if (item.kind !== "speaker-range") {
        return [];
    }

    return [item.label, record.speakers.labels[item.label]].filter(
        (name): name is string => typeof name === "string" && name.length > 0
    );
}

/** The answer an earlier question about the same words got, as `listen` offers it ("as at 1:49:54"). */
function earlierAnswer(record: MeetingRecord, question: QuestionItem): { answer: string; atSec: number } | undefined {
    const heard = question.heard?.toLowerCase();

    if (!heard) {
        return undefined;
    }

    const earlier = record.items.findLast(
        (item): item is QuestionItem =>
            item.kind === "question" &&
            item.id !== question.id &&
            item.status === "confirmed" &&
            item.answer !== undefined &&
            item.heard?.toLowerCase() === heard
    );
    return earlier?.answer === undefined ? undefined : { answer: earlier.answer, atSec: earlier.fromSec };
}

/** R49: every scored choice is highest first, regardless of its role; unscored actions keep their engine order. */
function ordered(choices: RowChoice[]): RowChoice[] {
    const scored = choices
        .filter((choice) => choice.confidence !== undefined)
        .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
    const unscored = choices.filter((choice) => choice.confidence === undefined);
    return [...scored, ...unscored];
}

function confidenceOf(value: number | undefined): { confidence?: number } {
    return value === undefined ? {} : { confidence: value };
}

/**
 * The score a row shows for an item. A voice range that passed the cosine and margin gate keeps the gate (0.8) as its
 * confidence, so the row shows its cosine instead (`evidence.score`), never the gate as a voice score.
 */
export function shownConfidence(item: MeetingItem): number | undefined {
    return item.kind === "speaker-range" &&
        item.evidence?.decisionGate === "cosine and margin" &&
        typeof item.evidence.score === "number"
        ? item.evidence.score
        : item.confidence;
}

/** The proposed answer of a term: its spelling, else the document line it reads aloud, else what it means. */
function termValue(item: TermItem): string | undefined {
    return item.proposed ?? item.quote?.text ?? item.meaning;
}

/** The best candidate of a term that is neither its suggestion nor its heard words (GLOSSARY.md "presumed"). */
function presumedOf(term: TermItem, suggested: string | undefined) {
    const taken = new Set([suggested?.toLowerCase(), term.heard.toLowerCase()]);
    return candidateScores(term).find((candidate) => !taken.has(candidate.term.toLowerCase()));
}

function termChoices(item: TermItem): RowChoice[] {
    const suggested = termValue(item);
    const presumed = presumedOf(item, suggested);
    return ordered([
        ...(suggested
            ? [
                  {
                      value: suggested,
                      label: suggested,
                      role: "suggested" as const,
                      action: { kind: "confirm" as const },
                      ...confidenceOf(item.confidence),
                  },
              ]
            : []),
        ...(presumed
            ? [
                  {
                      value: presumed.term,
                      label: presumed.term,
                      role: "presumed" as const,
                      action: { kind: "respell" as const, text: presumed.term },
                      confidence: presumed.confidence,
                  },
              ]
            : []),
        {
            value: item.heard,
            label: "Real word · keep as heard",
            role: "heard" as const,
            action: { kind: "reject" as const },
        },
    ]);
}

/** A choice's score among a speaker range's typed candidate scores (G31), by the identity rules. */
function scoreOf(scores: Map<string, number>, name: string): number | undefined {
    return [...scores].find(([speaker]) => sameName(speaker, name))?.[1];
}

/**
 * A speaker range's choices: its speaker, the other people it could be (its candidates and every name its typed scores
 * weigh, one per person by the identity rules), then "None of these".
 */
function rangeChoices(item: Extract<MeetingItem, { kind: "speaker-range" }>): RowChoice[] {
    const scores = speakerChoiceScores([item]);
    const named = [...(item.candidates ?? []), ...scores.keys()];
    const others = named.filter(
        (name, index) =>
            !(item.speaker && sameName(name, item.speaker)) &&
            named.findIndex((other) => sameName(other, name)) === index
    );
    return ordered([
        ...(item.speaker
            ? [
                  {
                      value: item.speaker,
                      label: item.speaker,
                      role: "suggested" as const,
                      action: { kind: "confirm" as const },
                      ...confidenceOf(shownConfidence(item)),
                  },
              ]
            : []),
        ...ordered(
            others.map((name) => ({
                value: name,
                label: name,
                role: "candidate" as const,
                action: { kind: "confirm" as const, speaker: name },
                ...confidenceOf(scoreOf(scores, name)),
            }))
        ),
        {
            value: NONE_OF_THESE,
            // A name the voice model gave is refused as such, and the refusal stays: the next pass does not give the
            // line that name again (the record keeps the rejected range, P7 decision 2).
            label:
                item.speaker && item.rules.includes(MeetingRule.VoiceEmbedding) ? "Not this person" : "None of these",
            role: "none" as const,
            action: { kind: "reject" as const },
        },
    ]);
}

/** A confirm and a reject, each named by what it does to the item. */
function plainChoices(item: MeetingItem, words: { confirm: string; reject?: string }): RowChoice[] {
    return [
        {
            value: words.confirm,
            label: words.confirm,
            role: "suggested",
            action: { kind: "confirm" },
            ...confidenceOf(item.confidence),
        },
        { value: NONE_OF_THESE, label: words.reject ?? "Reject", role: "none", action: { kind: "reject" } },
    ];
}

/**
 * A question's choices (G1, G2, G31, G32): the engine's answers with their roles and confidence (a term's suggestion
 * the term's own, its candidates their scores; a speaker question's names, the suggested one included, their typed
 * candidate scores over the ranges it decides, none for a name without one, and the suggested speaker the first range's
 * confidence only when its ranges have no typed scores), then "None of these", "Several voices" for a speaker
 * question, and "Skip".
 */
function questionChoices(record: MeetingRecord, question: QuestionItem): RowChoice[] {
    const decided = itemsNamed(record, question.decides);
    const term = decided.find((item): item is TermItem => item.kind === "term");
    const range = decided.find(
        (item): item is Extract<MeetingItem, { kind: "speaker-range" }> => item.kind === "speaker-range"
    );
    const suggested =
        question.about === "speaker"
            ? range && !guardedSpeakerReview(range)
                ? range.speaker
                : undefined
            : term
              ? termValue(term)
              : undefined;
    const scores = term ? candidateScores(term) : [];
    const speakerScores =
        question.about === "speaker"
            ? speakerChoiceScores(
                  decided.filter(
                      (item): item is Extract<MeetingItem, { kind: "speaker-range" }> => item.kind === "speaker-range"
                  )
              )
            : new Map<string, number>();
    const presumed = term ? presumedOf(term, suggested) : undefined;
    const earlier = earlierAnswer(record, question);
    const asked = question.proposed;
    const answer = (value: string) => ({ kind: "answer" as const, answer: value });
    const values = [...question.choices];

    if (presumed && !values.some((value) => value.toLowerCase() === presumed.term.toLowerCase())) {
        values.push(presumed.term);
    }

    const answers = values.map((value): RowChoice => {
        const lower = value.toLowerCase();
        const role =
            earlier && value === earlier.answer
                ? "earlier"
                : suggested && lower === suggested.toLowerCase() && !(asked && lower !== asked.answer.toLowerCase())
                  ? "suggested"
                  : presumed && lower === presumed.term.toLowerCase()
                    ? "presumed"
                    : question.heard && lower === question.heard.toLowerCase()
                      ? "heard"
                      : "candidate";
        // A speaker question's every name, its suggestion too, takes the score over all the ranges it decides; only
        // ranges without typed scores fall back to the first range's own confidence for the suggestion.
        const confidence =
            question.about === "speaker"
                ? role === "suggested" && speakerScores.size === 0
                    ? range && shownConfidence(range)
                    : scoreOf(speakerScores, value)
                : role === "suggested"
                  ? term?.confidence
                  : scores.find((score) => score.term.toLowerCase() === lower)?.confidence;
        return {
            value,
            label: value,
            role,
            action: answer(value),
            ...confidenceOf(confidence),
            ...(role === "earlier" && earlier ? { hint: `as at ${formatClock(earlier.atSec)}` } : {}),
            // The asker proposed another answer: the voice model's pick is one candidate, named as such.
            ...(asked && role === "candidate" && suggested && lower === suggested.toLowerCase()
                ? { hint: "voice model" }
                : {}),
        };
    });
    const offered = asked && answers.find((choice) => choice.value.toLowerCase() === asked.answer.toLowerCase());

    if (asked && offered) {
        offered.role = "suggested";
    }

    if (earlier && !values.includes(earlier.answer)) {
        answers.unshift({
            value: earlier.answer,
            label: earlier.answer,
            role: "earlier",
            action: answer(earlier.answer),
            hint: `as at ${formatClock(earlier.atSec)}`,
        });
    }

    // The asker's proposal goes first, whatever the scores: a split ("A, then B") is no stored choice, so it is added.
    const proposal: RowChoice[] =
        asked && !offered
            ? [
                  {
                      value: asked.answer,
                      label: asked.answer,
                      role: "suggested",
                      ...(asked.from ? { hint: `from "${asked.from}"` } : {}),
                      action: answer(asked.answer),
                  },
              ]
            : [];
    // The two people of a contradicted answer stand first, whatever the scores of their ranges.
    const contradiction = contradictionOf(question);
    const rest = contradiction ? answers : ordered(answers);

    return [
        ...proposal,
        ...(offered ? [offered, ...rest.filter((choice) => choice !== offered)] : rest),
        // Its lines have a confirmed name: one person takes them, or they keep it.
        ...(contradiction
            ? []
            : [
                  {
                      value: NONE_OF_THESE,
                      // A word question without a candidate has no "these": the same answer reads as what it does to the word.
                      label: answers.length === 0 && question.about !== "speaker" ? "Keep as heard" : "None of these",
                      role: "none" as const,
                      action: answer(NONE_OF_THESE),
                  },
              ]),
        ...(question.about === "speaker" && !contradiction
            ? [{ value: "split", label: "Several voices", role: "split" as const, action: { kind: "split" as const } }]
            : []),
        { value: "skip", label: "Skip", role: "skip", action: { kind: "skip" } },
    ];
}

/**
 * The confidence of each answer of a speaker question as its row shows it (R49, G31): `listen` prints it beside the
 * name. Empty for other questions and for answers without a score.
 */
export function speakerAnswerScores(record: MeetingRecord, question: QuestionItem): Map<string, number> {
    if (question.about !== "speaker") {
        return new Map();
    }

    return new Map(
        questionChoices(record, question).flatMap(
            (choice): Array<[string, number]> =>
                choice.action.kind === "answer" && choice.confidence !== undefined
                    ? [[choice.value, choice.confidence]]
                    : []
        )
    );
}

/** When an item is: a span or a time on the transcript clock, with its Moment. */
function whenPart(item: MeetingItem): Extract<RowPart, { kind: "when" }> {
    const target = { kind: "item" as const, id: item.id };

    if (item.kind === "term" || item.kind === "join") {
        return item.atSec === undefined
            ? { kind: "when", from: clockTime(0), target }
            : { kind: "when", from: clockTime(item.atSec), target };
    }

    return {
        kind: "when",
        from: clockTime(item.fromSec),
        ...(Math.round(item.toSec) === Math.round(item.fromSec) ? {} : { to: clockTime(item.toSec) }),
        target,
    };
}

function itemTime(item: MeetingItem): number | undefined {
    return item.kind === "term" || item.kind === "join" ? item.atSec : item.fromSec;
}

function partsOf(
    record: MeetingRecord,
    item: MeetingItem,
    lines: TranscriptLines | undefined,
    context: { name?: (name: string) => string; longestClipSec?: number } = {}
): RowPart[] {
    const { name = (plain: string) => plain, longestClipSec: longestSec = DEFAULT_LONGEST_CLIP_SEC } = context;
    const parts: RowPart[] = [];
    const at = itemTime(item);
    const line = lines && at !== undefined ? lineAt(lines, at) : undefined;

    if (item.kind === "question") {
        const view = lines ? questionView(record, item, lines, SAID_CHARS) : undefined;
        const ranges = itemsNamed(record, item.decides).filter(
            (one): one is Extract<MeetingItem, { kind: "speaker-range" }> => one.kind === "speaker-range"
        );
        const who =
            [...new Set(ranges.map((range) => name(range.label)))].join(", ") ||
            (line ? name(line.entry.speaker) : undefined);

        if (who) {
            parts.push({ kind: "who", text: who });
        }

        if (view?.context) {
            const context = view.context;
            parts.push({
                kind: "said",
                text: `${context.lead}${context.heard}${context.rest}`,
                ...(line ? { speaker: line.entry.speaker } : {}),
                context,
            });
        } else if (view?.said) {
            parts.push({ kind: "said", text: view.said });
        } else if (item.heard) {
            parts.push({ kind: "said", text: item.heard });
        }

        parts.push(whenPart(item));
        parts.push({ kind: "asks", pieces: askedPieces(view ? { ...item, question: view.question } : item) });

        if (item.decides.length > 0) {
            const n = item.decides.length;
            const reach =
                lines && item.status === "suggested"
                    ? answeredLines({ record, question: item, lines, longestSec })
                    : undefined;
            parts.push({
                kind: "settles",
                text: reach?.notPlayed.length
                    ? `It names ${reach.named.length} of ${reach.named.length + reach.notPlayed.length} lines, the ones its clip plays`
                    : `It settles ${n} item${n === 1 ? "" : "s"}`,
                items: item.decides,
            });
        }
    } else {
        if (item.kind === "speaker-range" || item.kind === "label") {
            parts.push({
                kind: "who",
                text:
                    item.kind === "speaker-range" && item.speaker
                        ? `${name(item.label)} → ${name(item.speaker)}`
                        : name(item.label),
            });
        } else if (line) {
            parts.push({ kind: "who", text: name(line.entry.speaker) });
        }

        // A removal quotes the words it removes. A range that starts and ends at one time (a split part) quotes the
        // line it starts, because `saidBetween` over a zero-length span finds no line or the one before it.
        const said =
            item.kind === "join"
                ? item.joined
                : item.kind === "removal"
                  ? item.heard
                  : item.kind === "term" || item.toSec <= item.fromSec
                    ? line?.entry.text
                    : lines
                      ? saidBetween(lines, item.fromSec, item.toSec, voicesOf(record, item))
                      : undefined;

        if (said) {
            parts.push({ kind: "said", text: cut(said) });
        }

        parts.push(whenPart(item));
    }

    const ruleNames = meetingRuleNames(item.rules);
    if (ruleNames.length > 0) {
        parts.push({ kind: "reason", pieces: [{ text: ruleNames.join(" ") }] });
    }

    if (typeof item.evidence?.indicatorIgnored === "string") {
        parts.push({ kind: "reason", pieces: textPieces(indicatorIgnoredSentence(item.evidence.indicatorIgnored)) });
    }
    const swap = item.evidence?.swap;
    if (typeof swap === "object" && swap !== null && "skipped" in swap && Array.isArray(swap.skipped)) {
        parts.push({
            kind: "reason",
            pieces: textPieces(`Swap applies to this line; ${swap.skipped.length} contradictory lines skipped`),
        });
    }
    const candidateSources = item.evidence?.candidateSources;
    if (Array.isArray(candidateSources)) {
        const sources = candidateSources.flatMap((value) =>
            typeof value === "object" &&
            value !== null &&
            "term" in value &&
            "source" in value &&
            typeof value.term === "string" &&
            typeof value.source === "string"
                ? [`${value.term}: ${value.source}`]
                : []
        );
        if (sources.length > 0) {
            parts.push({ kind: "reason", pieces: textPieces(`Vocabulary sources: ${sources.join("; ")}`) });
        }
    }
    const reason = item.evidence?.reason;
    const finding = item.kind === "speaker-range" ? voiceFindingOf(item.evidence) : undefined;
    const facts = (finding?.facts ?? []).map((fact) => ({ ...fact, person: name(fact.person) }));

    if (facts.length > 0) {
        parts.push({ kind: "reason", pieces: [{ text: factSentences(facts).join(" ") }] });
    }

    const elsewhere =
        finding && item.status === "suggested" ? askedInAnother(record.items, item.evidence?.voiceGroup) : undefined;

    if (elsewhere) {
        parts.push({ kind: "reason", pieces: [{ text: askedInText(elsewhere, name) }] });
    }

    // A name that only the facts give sounds like no saved voice.
    if (typeof reason === "string" && reason.trim() && !namedByFacts(finding)) {
        // A labeler's code reads as its sentence (U9); an agent's own words stay as they are.
        const sentence = labelerReasonSentence(reasonEvidence(item, reason, name));
        parts.push({ kind: "reason", pieces: sentence ? [{ text: sentence }] : textPieces(reason.trim()) });
    }

    return parts;
}

const nextVoiceSchema = z.object({ person: z.string().min(1), score: z.number() });
const seatSchema = z.enum(["mic", "call"]);
/** The voice's agreement with a seat's label (`evidence.voiceSupport`, speaker-labels/types.ts). */
const voiceSupportSchema = z.object({
    person: z.string().min(1),
    score: z.number(),
    next: nextVoiceSchema.optional(),
});

function textOf(value: unknown): string | undefined {
    return typeof value === "string" && value ? value : undefined;
}

/**
 * The speaker a rule named on a range. A person may confirm another one; the decision keeps the speaker from before
 * it (`decision.previous`), so a decided row still words what the rule heard, never the person's correction.
 */
function suggestedSpeaker(item: MeetingItem): string | undefined {
    if (item.kind !== "speaker-range") {
        return undefined;
    }

    return item.status === "suggested" ? item.speaker : (item.decision?.previous.speaker ?? item.speaker);
}

/**
 * What a labeler's reason is worded from. The person is the seat's for a voice that does not match it, the one person
 * without a sample for an exclusion, else the speaker the rule named.
 */
function reasonEvidence(item: MeetingItem, reason: string, name: (name: string) => string): ReasonEvidence {
    const evidence = item.evidence ?? {};
    const next = nextVoiceSchema.safeParse(evidence.next);
    const person =
        reason === "not-the-seat-person"
            ? textOf(evidence.seatPerson)
            : (textOf(evidence.exclusionPerson) ?? suggestedSpeaker(item));
    return {
        reason,
        ...(textOf(evidence.labeler) ? { labeler: textOf(evidence.labeler) } : {}),
        ...(textOf(evidence.seat) ? { seat: textOf(evidence.seat) } : {}),
        ...(person ? { person: name(person) } : {}),
        ...(typeof evidence.score === "number" ? { score: evidence.score } : {}),
        ...(next.success ? { next: { ...next.data, person: name(next.data.person) } } : {}),
    };
}

/** A person's saved voice samples and their meetings; nothing when the voice library cannot be read. */
export type VoiceSamplesOf = (person: string) => RowVoice["samples"] | undefined;

/**
 * Reads the voice library once and counts each person's samples in the scope the voice labeler compares a line with
 * (`speakerLabels.voice.sampleScope`): this meeting's project, or every project.
 */
function countVoiceSamples(record: MeetingRecord): VoiceSamplesOf {
    try {
        const scope: VoiceScope =
            predictionScope() === "project" && record.project
                ? { kind: "project", project: record.project }
                : { kind: "all" };
        const people = voicesIn(readVoiceLibrary(), scope);
        const counted = new Map<string, RowVoice["samples"]>();
        log.debug({ meeting: record.id, scope: scope.kind, people: people.length }, "voice samples read for rows");
        return (person) => {
            const known = counted.get(person);

            if (known) {
                return known;
            }

            const samples = people.filter((row) => sameName(row.owner.name, person)).flatMap((row) => row.samples);
            const count = {
                count: samples.length,
                meetings: new Set(samples.map((sample) => sample.source.rootMeeting)).size,
            };
            counted.set(person, count);
            return count;
        };
    } catch (error) {
        log.warn({ error, meeting: record.id }, "voice library unreadable; rows show no voice evidence");
        return () => undefined;
    }
}

/** Reads the voice library at the first row that needs it, so a meeting without a voice row reads nothing. */
function lazyVoiceSamples(record: MeetingRecord): VoiceSamplesOf {
    let read: VoiceSamplesOf | undefined;
    return (person) => {
        read ??= countVoiceSamples(record);
        return read(person);
    };
}

/**
 * The samples a lone `reviewRow` counts with, one read per record object: a caller that builds its rows one by one
 * (the `items` table, the REPL's `items.list`, a decision's reach) passes the same record, so it reads the library
 * once, and a record read again later reads it again.
 */
const voicesByRecord = new WeakMap<MeetingRecord, VoiceSamplesOf>();

function voiceSamplesOfRecord(record: MeetingRecord): VoiceSamplesOf {
    let voices = voicesByRecord.get(record);

    if (!voices) {
        voices = lazyVoiceSamples(record);
        voicesByRecord.set(record, voices);
    }

    return voices;
}

/**
 * The voice behind a row (U13): a range the voice model named, with its score and runner-up, or a seat line whose
 * voice agrees with the seat (`voiceSupport`), which keeps the seat's confidence.
 */
function voiceOf(item: MeetingItem, samplesOf: VoiceSamplesOf): RowVoice | undefined {
    const evidence = item.evidence ?? {};
    const next = nextVoiceSchema.safeParse(evidence.next);
    const speaker = suggestedSpeaker(item);
    const named =
        speaker &&
        evidence.labeler === "voice" &&
        evidence.reason === "named" &&
        typeof evidence.score === "number" &&
        !namedByFacts(voiceFindingOf(evidence))
            ? { person: speaker, score: evidence.score, ...(next.success ? { next: next.data } : {}) }
            : undefined;
    const support = voiceSupportSchema.safeParse(evidence.voiceSupport);
    const heard = named ?? (support.success ? support.data : undefined);

    if (!heard) {
        return undefined;
    }

    const samples = samplesOf(heard.person);

    if (!samples) {
        return undefined;
    }

    const seat = seatSchema.safeParse(evidence.seat);
    return {
        person: heard.person,
        score: heard.score,
        ...(heard.next ? { next: heard.next } : {}),
        samples,
        ...(seat.success ? { seat: seat.data } : {}),
        support: named === undefined,
    };
}

function sourcesOf(item: MeetingItem, parts: RowPart[], lines: TranscriptLines | undefined): RowSource[] {
    const sources: RowSource[] = [];
    const evidence = item.evidence ?? {};
    const index = typeof evidence.transcriptLine === "number" ? evidence.transcriptLine : undefined;
    const at = itemTime(item);

    if (at !== undefined && (index !== undefined || lines)) {
        const entry = index !== undefined ? lines?.entries[index] : lines ? lineAt(lines, at)?.entry : undefined;
        sources.push({
            kind: "line",
            at: clockTime(entry?.startSec ?? at),
            ...(index !== undefined ? { line: index } : {}),
            ...(entry ? { text: cut(entry.text) } : {}),
        });
    }

    if (typeof evidence.doc === "string") {
        sources.push({
            kind: "document",
            path: evidence.doc,
            ...(typeof evidence.line === "number" ? { line: evidence.line } : {}),
        });
    }

    const reason = parts.find((part) => part.kind === "reason");

    for (const piece of reason?.kind === "reason" ? reason.pieces : []) {
        if (piece.commit) {
            sources.push({ kind: "commit", sha: piece.commit });
        } else if (piece.workItem) {
            sources.push({ kind: "workItem", id: piece.workItem });
        } else if (piece.document) {
            sources.push({ kind: "document", ...piece.document });
        } else if (piece.url) {
            sources.push({ kind: "url", url: piece.url });
        }
    }

    return sources;
}

const EDITS: Record<MeetingItem["kind"], ReviewRow["edit"]> = {
    removal: "none",
    term: "spelling",
    "speaker-range": "person",
    question: "answer",
    join: "none",
    label: "none",
};

function choicesOf(record: MeetingRecord, item: MeetingItem): RowChoice[] {
    switch (item.kind) {
        case "removal":
            return plainChoices(item, { confirm: "Remove local speech output" });
        case "question":
            return questionChoices(record, item);
        case "term":
            return termChoices(item);
        case "speaker-range":
            return rangeChoices(item);
        case "join":
            return plainChoices(item, { confirm: item.joined ? `Join "${item.joined}"` : "Join" });
        case "label":
            // A confirmed label item makes its lines unclear unless something else names them (README, label items).
            return plainChoices(item, { confirm: "Mark its lines unclear", reject: "Keep the label" });
    }
}

/** What a decided item was decided as; nothing for an open or rejected one, and for a kind that decides no value. */
function decidedAs(item: MeetingItem): string | undefined {
    if (item.status !== "confirmed") {
        return undefined;
    }

    if (item.kind === "question") {
        return item.answer;
    }

    if (item.kind === "term") {
        return item.proposed;
    }

    return item.kind === "speaker-range" ? item.speaker : undefined;
}

/**
 * One item's row. `transcript`: the meeting's lines, for what was said; without it a row names no words. `voices`: the
 * saved voice samples, read once by `reviewRows` for all its rows; a lone row reads them once per record object.
 */
/** The roles of a choice that names a person. */
const PERSON_ROLES: ReadonlySet<RowChoice["role"]> = new Set(["suggested", "candidate", "earlier"]);

/**
 * A speaker row's choices with each person under the name the meeting shows (a participant's alias, a people-book
 * merge), one choice per person. The value stays the stored name, so the answer still matches the question's choices;
 * of two names of one person the first stays (the suggested one, since the choices are ordered).
 */
function namedChoices(choices: RowChoice[], name: ((name: string) => string) | undefined): RowChoice[] {
    if (!name) {
        return choices;
    }

    const shown = choices.map((choice) =>
        PERSON_ROLES.has(choice.role) ? { ...choice, label: name(choice.value) } : choice
    );
    const people = onePerPerson(
        shown.filter((choice) => PERSON_ROLES.has(choice.role)),
        (choice) => choice.label
    );
    return shown.filter((choice) => !PERSON_ROLES.has(choice.role) || people.includes(choice));
}

export function reviewRow(
    record: MeetingRecord,
    saved: MeetingItem,
    transcript?: Transcript,
    context: {
        voices?: VoiceSamplesOf;
        deviceAccounts?: ReadonlySet<string>;
        /** A person's name as the meeting shows it (`meetingNamer`): the label of a speaker choice, never its value. */
        name?: (name: string) => string;
        /** The longest stretch a question plays (`playback.listen.longestClipSec`): its answer names no line outside it. */
        longestClipSec?: number;
    } = {}
): ReviewRow {
    const item = speakerReviewCandidate(saved);
    const lines = transcript ? linesOf(transcript) : undefined;
    const parts = partsOf(record, item, lines, context);
    const needs = inputNeeded(item) ?? (item.kind === "question" && item.status === "suggested" ? "listen" : undefined);
    const decision = item.decision;
    const actor = decision?.actor ?? { kind: "unknown" as const };
    const answer = decidedAs(item);
    const voice = guardedSpeakerReview(item)
        ? undefined
        : voiceOf(item, context.voices ?? voiceSamplesOfRecord(record));
    const speakerChoice = item.kind === "speaker-range" || (item.kind === "question" && item.about === "speaker");
    return {
        id: item.id,
        label: item.kind === "question" ? questionLabel(record, item.id) : item.id,
        kind: item.kind,
        kindWord: itemKindWord(item.kind),
        status: item.status,
        rules: item.rules,
        ...confidenceOf(shownConfidence(item)),
        ...(item.kind === "question" && item.priority !== undefined ? { priority: item.priority } : {}),
        ...(item.kind === "question" && item.group ? { group: item.group } : {}),
        ...(item.kind === "question" && item.group === "words" ? { occurrences: heardTimes(item) } : {}),
        ...(item.kind === "question" && typeof item.evidence?.reach === "number" ? { reach: item.evidence.reach } : {}),
        ...(item.kind === "question" && item.comment ? { comment: item.comment } : {}),
        what: itemWhat(item, context.name ? { name: context.name } : {}),
        parts,
        choices: namedChoices(
            choicesOf(record, item).filter(
                (choice) =>
                    !(
                        item.status === "suggested" &&
                        speakerChoice &&
                        context.deviceAccounts?.has(rosterAccountKey(choice.value))
                    ) &&
                    (item.kind !== "question" ||
                        item.about !== "speaker" ||
                        personPresent(record, choice.value, item.fromSec))
            ),
            speakerChoice ? context.name : undefined
        ),
        edit: EDITS[item.kind],
        ...(needs ? { needs } : {}),
        sources: sourcesOf(item, parts, lines),
        ...(voice ? { voice } : {}),
        target: { kind: "item", id: item.id },
        ...(decision
            ? {
                  decision: {
                      token: decision.token,
                      actor,
                      by: actorText(actor),
                      action: decision.entry?.action ?? "unknown",
                      ...(decision.entry?.reason ? { reason: decision.entry.reason } : {}),
                      ...(decision.entry?.question ? { question: decision.entry.question } : {}),
                      ...(item.decidedAt ? { at: item.decidedAt } : {}),
                  },
              }
            : {}),
        // A person the row was decided as reads as the meeting shows them; a term's spelling is no person.
        ...(answer
            ? {
                  answer:
                      context.name && !(item.kind === "question" && item.about !== "speaker") && item.kind !== "term"
                          ? context.name(answer)
                          : answer,
              }
            : {}),
    };
}

/**
 * The row order (see the module comment): open rows before decided ones; in each group, questions by uncertain-word
 * score then time, then the rest by time and id.
 */
function rowOrder(a: MeetingItem, b: MeetingItem): number {
    const aOpen = a.status === "suggested";
    const bOpen = b.status === "suggested";

    if (aOpen !== bOpen) {
        return aOpen ? -1 : 1;
    }

    const aQuestion = a.kind === "question";
    const bQuestion = b.kind === "question";

    if (aQuestion !== bQuestion) {
        return aQuestion ? -1 : 1;
    }

    if (a.kind === "question" && b.kind === "question") {
        // As `openQuestions` asks them: the group `words` after every other group, the most heard word first, so a
        // spelling that fixes the most places leads.
        const aWords = a.group === "words" ? 1 : 0;
        const bWords = b.group === "words" ? 1 : 0;
        const byPriority =
            aWords - bWords || (aWords === 1 ? heardTimes(b) - heardTimes(a) : askedRank(b) - askedRank(a));

        if (byPriority !== 0) {
            return byPriority;
        }
    }

    return (itemTime(a) ?? 0) - (itemTime(b) ?? 0) || a.id.localeCompare(b.id, undefined, { numeric: true });
}

/**
 * Every row of a meeting in the row order, with the count of the open questions left out under `minPriority`
 * (`lowPriority: "show"` keeps them). The voice library is read once for all rows, and only when a row needs it.
 */
export function reviewRows(
    record: MeetingRecord,
    options: {
        transcript?: Transcript;
        minPriority: number;
        lowPriority?: "hide" | "show";
        voices?: VoiceSamplesOf;
        devices?: readonly RoomDevice[];
        /** A person's name as the meeting shows it; see `reviewRow`. */
        name?: (name: string) => string;
        longestClipSec?: number;
    }
): ReviewRows {
    const lines = options.transcript ? linesOf(options.transcript) : undefined;
    const voices = options.voices ?? lazyVoiceSamples(record);
    const deviceAccounts = roomDeviceAccountKeys(options.devices);
    const low = (item: MeetingItem) =>
        item.kind === "question" &&
        item.status === "suggested" &&
        (item.priority ?? options.minPriority) < options.minPriority;
    const named = namedSinceAsked(record);
    const items = record.items.filter((item) => item.kind !== "question" || !named(item));
    const shown = items.filter((item) => options.lowPriority === "show" || !low(item));
    return {
        meeting: record.id,
        rows: [...shown].sort(rowOrder).map((item) =>
            reviewRow(record, item, lines, {
                voices,
                deviceAccounts,
                ...(options.name ? { name: options.name } : {}),
                ...(options.longestClipSec === undefined ? {} : { longestClipSec: options.longestClipSec }),
            })
        ),
        hidden: {
            lowPriority: options.lowPriority === "show" ? 0 : items.filter(low).length,
            minPriority: options.minPriority,
        },
    };
}

/** Compare every rendered row: a decision can change another row's choices without changing that item's status. */
export function reviewRowsPatch(options: {
    devices?: readonly RoomDevice[];
    before: MeetingRecord;
    after: MeetingRecord;
    transcript?: Transcript;
    minPriority: number;
    lowPriority?: "hide" | "show";
    longestClipSec?: number;
}): ReviewRowsPatch {
    // One read of the voice library for both sides: a decision does not change the saved samples a row counts.
    const voices = lazyVoiceSamples(options.after);
    const before = reviewRows(options.before, { ...options, voices });
    const after = reviewRows(options.after, { ...options, voices });
    const previous = new Map(before.rows.map((row) => [row.id, row]));
    const next = new Map(after.rows.map((row) => [row.id, row]));
    const fields = (record: MeetingRecord) => ({
        title: record.title,
        ...(record.project ? { project: record.project } : {}),
        labels: record.labels,
        speakerLabels: record.speakers.labels,
    });
    return {
        meeting: after.meeting,
        changes: [...new Set([...previous.keys(), ...next.keys()])].flatMap((id) => {
            const was = previous.get(id),
                now = next.get(id);
            return isDeepStrictEqual(was, now)
                ? []
                : [{ id, ...(was ? { before: was } : {}), ...(now ? { after: now } : {}) }];
        }),
        order: after.rows.map((row) => row.id),
        hidden: { before: before.hidden, after: after.hidden },
        fields: { before: fields(options.before), after: fields(options.after) },
    };
}
