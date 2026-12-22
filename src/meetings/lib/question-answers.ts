import { channelCut } from "@genesiscz/utils/meetings/channel-cut";
import type { Correction } from "@genesiscz/utils/meetings/corrections";
import { type VoiceRun, voiceRuns } from "@genesiscz/utils/meetings/energy";
import { nameKey } from "@genesiscz/utils/meetings/people";
import {
    type MeetingItem,
    type MeetingRecord,
    meetingItemSchema,
    nextId,
    VOICE_JOIN,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { type DictionaryEntry, dictionaryEntrySchema } from "@genesiscz/utils/transcribe/dictionary";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";
import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import { LAST_LINE_SEC, LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { contradictionOf, settleContradiction } from "./engine/review/contradiction";
import { parsePersonAnswer, personPresent, recordPeople, sentenceSegments } from "./listen-answers";
import {
    heardKey,
    heardTimes,
    linesOf,
    type NewQuestion,
    NONE_OF_THESE,
    openQuestions,
    type QuestionItem,
    questionLabel,
    questionRank,
    type RangeItem,
    TERM_CLIP_SEC,
    wordPriority,
} from "./questions";
import { anchorScores, needsSpeakerReview, speakerScoresOf } from "./speaker-scores";
import { decisionLedger, ledgerEntryFor } from "./transcript-corrections";

/** An answer raises compatible questions for the same labelled passage by this much, up to `PROPAGATED_MAX`. */
const PROPAGATED_BONUS = 0.3;
const PROPAGATED_MAX = 0.9;

/**
 * One answer settles compatible open speaker questions for the same single label and evidence group. They must share
 * its signature and offer the answer, which raises their items by +0.3 up to 0.9. A question that reaches
 * `listenBelow` is closed as settled; the others stay, scored higher. Returns the questions it closed. Mutates `record`.
 */
export function propagateAnswer(
    record: MeetingRecord,
    answered: QuestionItem,
    options: { answer: string; listenBelow: number; now: string; except?: readonly string[] }
): string[] {
    if (
        answered.about !== "speaker" ||
        !answered.signature ||
        answered.evidence?.reviewOnly === true ||
        options.answer.toLowerCase() === NONE_OF_THESE
    ) {
        return [];
    }

    const labels = answered.evidence?.labels;
    if (!Array.isArray(labels) || labels.length !== 1) {
        return [];
    }

    const settled: string[] = [];

    for (const question of openQuestions(record)) {
        const offers = question.choices.some((choice) => sameName(choice, options.answer));

        const otherLabels = question.evidence?.labels;
        if (
            question.id === answered.id ||
            options.except?.includes(question.id) ||
            question.signature !== answered.signature ||
            question.evidence?.reviewOnly === true ||
            !offers ||
            !Array.isArray(otherLabels) ||
            otherLabels.length !== 1 ||
            otherLabels[0] !== labels[0]
        ) {
            continue;
        }

        detachTargets({ question, except: options.except });
        let lowest = 1;

        for (const item of record.items) {
            if (item.kind !== "speaker-range" || !question.decides.includes(item.id)) {
                continue;
            }

            item.speaker = options.answer;
            item.confidence = Math.min(
                PROPAGATED_MAX,
                Math.round(((item.confidence ?? 0) + PROPAGATED_BONUS) * 100) / 100
            );
            item.rules = [...new Set([...item.rules, MeetingRule.User])];
            lowest = Math.min(lowest, item.confidence);
            const scores = speakerScoresOf(item);

            // The answer raised its speaker: the other candidates keep their proportions in the room it leaves.
            if (scores.length > 0) {
                item.evidence = {
                    ...item.evidence,
                    candidateScores: anchorScores(scores, options.answer, item.confidence, [
                        { kind: "answer", rule: MeetingRule.User },
                    ]),
                };
            }
        }

        question.confidence = lowest;

        if (lowest >= options.listenBelow) {
            for (const item of record.items) {
                if (item.kind === "speaker-range" && question.decides.includes(item.id)) {
                    item.status = "confirmed";
                    item.decidedAt = options.now;
                }
            }

            question.status = "rejected";
            question.decidedAt = options.now;
            question.comment = `settled by the answer to ${answered.id}`;
            settled.push(question.id);
        }
    }

    const askedTargets = new Set(record.items.flatMap((item) => (item.kind === "question" ? item.decides : [])));
    for (const item of record.items) {
        if (
            item.kind !== "speaker-range" ||
            item.status !== "suggested" ||
            askedTargets.has(item.id) ||
            options.except?.includes(item.id) ||
            item.label !== labels[0] ||
            item.evidence?.signature !== answered.signature ||
            needsSpeakerReview(item) ||
            !Array.isArray(item.evidence?.choices) ||
            !item.evidence.choices.some((name) => typeof name === "string" && sameName(name, options.answer))
        ) {
            continue;
        }
        item.speaker = options.answer;
        item.confidence = Math.min(PROPAGATED_MAX, Math.round(((item.confidence ?? 0) + PROPAGATED_BONUS) * 100) / 100);
        item.rules = [...new Set([...item.rules, MeetingRule.User])];
        const scores = speakerScoresOf(item);
        item.evidence = {
            ...item.evidence,
            propagatedFrom: answered.id,
            ...(scores.length
                ? {
                      candidateScores: anchorScores(scores, options.answer, item.confidence, [
                          { kind: "answer", rule: MeetingRule.User },
                      ]),
                  }
                : {}),
        };
    }

    return settled;
}

/** A line shorter than this is one voice; a longer one is cut where the voice moves between the channels. */
const SPLIT_LINE_MIN_SEC = 3;

/** A stretch of a line with one voice, and its words. A whole line has no `words`: they are the line's own. */
interface LinePart {
    run: VoiceRun;
    words?: { text: string; fromWord: number };
}

/**
 * The parts of one line, each with its channel and its words. The recorder's own segments give the word where a room
 * speaker and a call speaker change over (`channelCut`). Where they do not, the words follow the share of the time.
 */
function lineParts(
    line: { text: string; fromSec: number; toSec: number },
    segments: readonly EvidenceSegment[],
    micShare: (fromSec: number, toSec: number) => number | undefined
): LinePart[] {
    const cut = channelCut(line, segments, micShare);

    if (!cut) {
        return voiceRuns(micShare, line.fromSec, line.toSec).map((run) => ({
            run,
            words: partWords(line.text, line, run),
        }));
    }

    const words = line.text.split(/\s+/).filter(Boolean);
    const part = (side: (typeof cut.sides)[number], from: number, to: number, fromSec: number, toSec: number) => ({
        run: { fromSec, toSec, side },
        words: { text: words.slice(from, to).join(" "), fromWord: from },
    });
    return [
        part(cut.sides[0], 0, cut.fromWord, line.fromSec, cut.atSec),
        part(cut.sides[1], cut.fromWord, words.length, cut.atSec, line.toSec),
    ];
}

/** The words of a part of a line, by its place in the line's time: the transcript has no time per word. */
function partWords(text: string, line: { fromSec: number; toSec: number }, part: { fromSec: number; toSec: number }) {
    const words = text.split(/\s+/).filter(Boolean);
    const span = Math.max(0.001, line.toSec - line.fromSec);
    const from = Math.round((words.length * (part.fromSec - line.fromSec)) / span);
    const to = Math.round((words.length * (part.toSec - line.fromSec)) / span);
    return {
        text: words.slice(from, Math.max(from + 1, to)).join(" "),
        fromWord: Math.max(0, Math.min(from, words.length - 1)),
    };
}

/**
 * Which part of a line a question from `splitQuestion` plays (`evidence.lineTurn`), and on the line's range each part
 * answered so far (`evidence.lineTurns`): one line is one range, so the parts' answers meet there as its segments.
 */
const lineTurnSchema = z.object({
    transcriptLine: z.number().int().nonnegative(),
    fromWord: z.number().int().nonnegative(),
    splitFrom: z.string(),
});
const answeredTurnsSchema = z.object({
    splitFrom: z.string(),
    turns: z.array(z.object({ fromWord: z.number().int().nonnegative(), speaker: z.string().min(1) })),
});

/** The speaker, and the voices with their segments when they differ, that the answered parts of one line give it. */
function namedByTurns(turns: ReadonlyArray<{ fromWord: number; speaker: string }>) {
    const segments = turns.filter((turn, index) => index === 0 || turn.speaker !== turns[index - 1]!.speaker);
    const voices = [...new Set(segments.map((turn) => turn.speaker))];
    return {
        speaker: voices.join(VOICE_JOIN),
        ...(voices.length > 1
            ? {
                  voices,
                  segments: segments.map(({ fromWord, speaker }, index) => ({
                      fromWord: index === 0 ? 0 : fromWord,
                      speaker,
                  })),
              }
            : {}),
    };
}

/** An answer that names nobody's line: the question stays open, and the message says why. */
export class AnswerWithoutLineError extends Error {
    override readonly name = "AnswerWithoutLineError";
}

/**
 * The lines a speaker question without targets is about: the ones that start in its stretch, or the one still running
 * at its start when none does. A question of the groups `spot-check` and `long-stretch` names the running line only,
 * and a part of a split line names that line.
 */
function heardLines(question: QuestionItem, transcript: TranscriptLines): number[] {
    const { entries } = transcript;
    const turn = lineTurnSchema.safeParse(question.evidence?.lineTurn);

    if (turn.success) {
        return entries[turn.data.transcriptLine]?.startSec === undefined ? [] : [turn.data.transcriptLine];
    }

    if (question.group !== "spot-check" && question.group !== "long-stretch") {
        const { fromSec, toSec } = question;
        const starting = (from: number) =>
            transcript
                .startingBetween(from, toSec)
                .filter(({ entry }) => entry.text.trim() && (entry.startSec! < toSec || entry.startSec! <= fromSec));
        const exact = starting(fromSec);
        // A stretch given in whole seconds can begin just after its first line does.
        const near = exact.some(({ entry }) => entry.startSec! <= fromSec + LINE_AT_TOLERANCE_SEC)
            ? exact
            : starting(fromSec - LINE_AT_TOLERANCE_SEC);

        // Lines that start in the same second are told apart by the question's own line address, when it has one.
        const address = question.evidence?.transcriptLine;
        const addressed = near.find(({ index }) => index === address)?.entry.startSec;
        const named = near.filter(({ entry, index }) => entry.startSec !== addressed || index === address);

        if (named.length > 0) {
            return named.map(({ index }) => index);
        }
    }

    const running = entries.findLastIndex(
        (entry) => entry.startSec !== undefined && entry.startSec <= question.fromSec
    );
    const startSec = entries[running]?.startSec;
    return startSec !== undefined && (transcript.end(running) ?? startSec) >= question.fromSec ? [running] : [];
}

/** Gives a speaker question without targets the lines it is about, or refuses when it has none. Mutates `record`. */
function targetHeardLines(
    record: MeetingRecord,
    question: QuestionItem,
    options: { transcript?: readonly TranscriptEntry[]; now: string }
): void {
    const label = questionLabel(record, question.id);

    if (!options.transcript) {
        throw new AnswerWithoutLineError(
            `${label} names no line and the meeting has no readable transcript to find one in, so the answer would name nobody`
        );
    }

    const lines = new TranscriptLines(options.transcript);
    const heard = heardLines(question, lines);

    if (heard.length === 0) {
        throw new AnswerWithoutLineError(
            `no transcript line is spoken from ${formatClock(question.fromSec)} to ${formatClock(question.toSec)}, so the answer to ${label} would name nobody`
        );
    }

    // A moment, not a stretch: only one of the lines that start there can be the one that was heard.
    if (heard.length > 1 && question.fromSec === question.toSec) {
        throw new AnswerWithoutLineError(
            `${heard.length} lines start at ${formatClock(question.fromSec)}, and ${label} does not say which one it asks about`
        );
    }

    // The answer to another part of the same line made its range already.
    const turn = lineTurnSchema.safeParse(question.evidence?.lineTurn).data;
    const earlier = turn
        ? record.items.find(
              (item) =>
                  item.kind === "speaker-range" &&
                  item.status === "confirmed" &&
                  item.evidence?.transcriptLine === turn.transcriptLine &&
                  answeredTurnsSchema.safeParse(item.evidence.lineTurns).data?.splitFrom === turn.splitFrom
          )
        : undefined;

    if (earlier) {
        question.decides.push(earlier.id);
        return;
    }

    for (const index of heard) {
        const source = options.transcript[index]!;
        const target = meetingItemSchema.parse({
            id: nextId("i", record.items),
            kind: "speaker-range",
            label: source.speaker,
            fromSec: source.startSec,
            toSec: source.startSec,
            status: "suggested",
            rules: question.rules,
            suggestedAt: options.now,
            evidence: { transcriptLine: index, endSec: lines.end(index), splitQuestion: question.id },
        });
        record.items.push(target);
        question.decides.push(target.id);
    }
}

const SIDE_HINT = { mic: ", on your microphone", call: ", from the call", mixed: "" } as const;

/**
 * "Several voices": the question is cut into one question per line inside it, and a long line also where the voice
 * moves between the microphone and the call (`micShare`). Each part shows its words and plays only its own audio.
 * A part that is a whole line of a range the question decides gets its own range. The question and its ranges are
 * rejected only when there are two parts or more; otherwise nothing changes and no question is returned.
 * Mutates `record`.
 */
export function splitQuestion(
    record: MeetingRecord,
    id: string,
    options: {
        transcript: TranscriptEntry[];
        now: string;
        micShare?: (fromSec: number, toSec: number) => number | undefined;
        /** What the recorder wrote down on each channel: it gives the word where the other channel starts. */
        segments?: readonly EvidenceSegment[];
    }
): QuestionItem[] {
    const question = record.items.find((item): item is QuestionItem => item.id === id && item.kind === "question");

    if (!question) {
        throw new Error(`${record.id} has no question ${id}`);
    }

    // Its lines are spread over the meeting and keep their name until one person is named.
    if (contradictionOf(question)) {
        return [];
    }

    const addressed = linesOf(options.transcript);
    const lastTimed = options.transcript.findLastIndex((entry) => entry.startSec !== undefined);
    const ranges = record.items.filter(
        (item): item is RangeItem => item.kind === "speaker-range" && question.decides.includes(item.id)
    );
    const inQuestion = (startSec: number) =>
        startSec >= question.fromSec - 0.5 && (startSec < question.toSec || startSec === question.fromSec);
    const lines = options.transcript.flatMap((entry, index) => {
        const startSec = entry.startSec;

        if (startSec === undefined) {
            return [];
        }

        const range = ranges.find(
            (candidate) =>
                entry.speaker === candidate.label && startSec >= candidate.fromSec && startSec <= candidate.toSec
        );

        if (ranges.length > 0 ? !range : !inQuestion(startSec)) {
            return [];
        }

        const end = addressed.end(index) ?? startSec + LAST_LINE_SEC;
        // The transcript's last line has no next start: it lasts at least to the question's end.
        const next = index >= lastTimed ? Math.max(end, question.toSec) : end;
        const toSec = range || question.toSec <= startSec ? next : Math.min(next, question.toSec);
        return [{ entry, index, range, fromSec: startSec, toSec }];
    });
    const parts = lines.flatMap((line): Array<LinePart & { line: typeof line }> => {
        const { fromSec, toSec, entry } = line;
        const turns =
            options.micShare && toSec - fromSec >= SPLIT_LINE_MIN_SEC
                ? lineParts({ text: entry.text, fromSec, toSec }, options.segments ?? [], options.micShare)
                : [];
        return turns.length > 1
            ? turns.map((turn) => ({ line, ...turn }))
            : [{ line, run: { fromSec, toSec, side: "mixed" } }];
    });

    if (parts.length < 2) {
        return [];
    }

    const created: QuestionItem[] = [];
    // A part that is split again still belongs to the line its first question asked about.
    const splitFrom = lineTurnSchema.safeParse(question.evidence?.lineTurn).data?.splitFrom ?? question.id;

    for (const range of ranges) {
        if (parts.some((part) => part.line.range === range && part.words)) {
            continue;
        }

        range.status = "rejected";
        range.decidedAt = options.now;
    }

    for (const { line, run, words: cut } of parts) {
        const words = cut?.text ?? line.entry.text;
        const decided =
            !cut && line.range
                ? meetingItemSchema.parse({
                      ...line.range,
                      id: nextId("i", record.items),
                      status: "suggested",
                      fromSec: line.fromSec,
                      toSec: line.fromSec,
                      evidence: { ...line.range.evidence, endSec: line.toSec, splitFrom: line.range.id },
                      suggestedAt: options.now,
                      decidedAt: undefined,
                  })
                : undefined;

        if (decided) {
            record.items.push(decided);
        }

        // A part counts its own words, not the whole question's, and ranks by them from the moment it is asked. A
        // legacy question without a word count keeps its priority for its parts.
        const part = {
            ...question,
            decides: decided ? [decided.id] : [],
            evidence:
                typeof question.evidence?.words === "number"
                    ? { ...question.evidence, words: importanceOf(words).words }
                    : question.evidence,
        };
        const asked = meetingItemSchema.parse({
            ...part,
            id: nextId("i", record.items),
            status: "suggested",
            fromSec: run.fromSec,
            toSec: run.toSec,
            question: `Who says "${words.length > 120 ? `${words.slice(0, 120)}…` : words}" (${formatClock(run.fromSec)} to ${formatClock(run.toSec)}${SIDE_HINT[run.side]})?`,
            evidence: {
                ...part.evidence,
                rank: questionRank(part),
                ...(cut ? { lineTurn: { transcriptLine: line.index, fromWord: cut.fromWord, splitFrom } } : {}),
            },
            answer: undefined,
            comment: undefined,
            clip: undefined,
            signature: undefined,
            suggestedAt: options.now,
            decidedAt: undefined,
        });
        record.items.push(asked);

        if (asked.kind === "question") {
            created.push(asked);
        }
    }

    question.status = "rejected";
    question.decidedAt = options.now;
    question.comment = `split into ${created.length} parts, one per line and voice`;
    return created;
}

function detachTargets(options: { question: QuestionItem; except?: readonly string[] }): void {
    if (options.except?.length) {
        const excluded = new Set(options.except);
        options.question.decides = options.question.decides.filter((id) => !excluded.has(id));
    }
}

/**
 * Where the second voice of a question's proposed split starts on its line, as a word index: the first place the
 * proposal's `from` words stand in the line, compared without case or punctuation. Undefined when the answer given is
 * not the proposal, the line is not read, or the words are not on it (the split then falls on a sentence end).
 */
function proposedSplit(
    record: MeetingRecord,
    question: QuestionItem,
    transcript: readonly TranscriptEntry[] | undefined
): number | undefined {
    const range = record.items.find(
        (item): item is Extract<MeetingItem, { kind: "speaker-range" }> =>
            item.kind === "speaker-range" && question.decides.includes(item.id)
    );
    const source = transcript?.find(
        (line) => line.startSec === (range?.fromSec ?? question.fromSec) && (!range || line.speaker === range.label)
    );
    // The index counts every whitespace-delimited token, as splitEntry and the segment checks do: a token of punctuation
    // alone ("—") holds its place even though it has no word to compare.
    const tokens = (text: string) =>
        (text.toLowerCase().match(/\S+/gu) ?? [])
            .map((token, index) => ({ word: token.replace(/[^\p{L}\p{N}]+/gu, ""), index }))
            .filter(({ word }) => word !== "");
    const words = source ? tokens(source.text) : [];
    const from = tokens(question.proposed?.from ?? "").map(({ word }) => word);

    if (from.length === 0) {
        return undefined;
    }

    const at = words.findIndex((_, position) => from.every((word, offset) => words[position + offset]?.word === word));
    return at > 0 ? words[at]!.index : undefined;
}

/**
 * Writes an answer into the record: the question is confirmed, and each item it decides is confirmed with the answer
 * (a range's speaker, a term's spelling, a join's speaker) or rejected when the answer is "none of these". Returns
 * the confirmed term and join corrections for the ledger. Mutates `record`.
 */
export function answerQuestion(
    record: MeetingRecord,
    id: string,
    options: {
        answer: string;
        /** A journaled single-speaker name can be absent from this copy's current choice list. */
        knownSpeaker?: boolean;
        comment?: string;
        now: string;
        except?: readonly string[];
        transcript?: readonly TranscriptEntry[];
        people?: readonly string[];
        segments?: Array<{ fromWord: number; speaker: string }>;
        /** Where each next named voice starts on the line, by word index; with the parsed voices it makes `segments`. */
        splitAtWords?: readonly number[];
        /**
         * A person's name as the meeting shows it (`meetingNamer`). With it an answer may use the current name of a
         * renamed or merged person as well as the stored one, and the current name is what is stored.
         */
        name?: (name: string) => string;
    }
): Correction[] {
    const question = record.items.find((item): item is QuestionItem => item.id === id && item.kind === "question");

    if (!question) {
        throw new Error(`${record.id} has no question ${id}`);
    }

    let answer = options.answer.trim();
    if (!answer && options.comment?.trim()) {
        question.comment = [question.comment, options.comment.trim()].filter(Boolean).join("\n");
        return [];
    }
    if (!answer) {
        throw new Error("An empty answer decides nothing: answer with a person, word or comment");
    }
    const nameOf = options.name ?? ((name: string) => name);
    const candidates = [...question.choices, ...recordPeople(record), ...(options.people ?? [])].filter(
        (name) =>
            question.choices.some((choice) => sameName(choice, name)) || personPresent(record, name, question.fromSec)
    );
    const self = record.participants.find((person) => person.self)?.name;
    const parsed =
        question.about === "speaker" && !options.knownSpeaker && answer.toLowerCase() !== NONE_OF_THESE
            ? parsePersonAnswer({
                  text: answer,
                  // The current name of each person first, then the stored one: either names the person.
                  people: [...candidates.map(nameOf), ...candidates],
                  self: self === undefined ? undefined : nameOf(self),
              })
            : undefined;
    if (parsed?.kind === "comment") {
        question.comment = [question.comment, parsed.text, options.comment].filter(Boolean).join("\n");
        return [];
    }
    // One voice per person, under the current name: two stored names of one person are not two voices.
    const voices = parsed?.kind === "people" ? [...new Set(parsed.people.map(nameOf))] : undefined;

    if (options.splitAtWords && options.segments) {
        throw new Error("Give the split as segments or as word indexes, not both");
    }

    if (options.splitAtWords && (!voices || voices.length !== options.splitAtWords.length + 1)) {
        throw new Error(
            `A split at ${options.splitAtWords.length} word index(es) needs ${options.splitAtWords.length + 1} people in order ("A, then B"); the answer names ${voices?.length ?? 0}`
        );
    }

    // The asker's proposed split, picked as it stands: the second voice starts at the words the proposal names.
    const proposedAt =
        !options.splitAtWords &&
        !options.segments &&
        voices?.length === 2 &&
        question.proposed?.from &&
        options.answer.trim().toLowerCase() === question.proposed.answer.trim().toLowerCase()
            ? proposedSplit(record, question, options.transcript)
            : undefined;
    const splitAtWords = options.splitAtWords ?? (proposedAt === undefined ? undefined : [proposedAt]);
    const segments = splitAtWords
        ? [0, ...splitAtWords].map((fromWord, index) => ({ fromWord, speaker: voices![index]! }))
        : options.segments?.map((segment) => ({ ...segment, speaker: nameOf(segment.speaker) }));
    if (
        segments &&
        (!voices ||
            segments[0]?.fromWord !== 0 ||
            segments.some(
                (segment, index) =>
                    !voices.includes(segment.speaker) ||
                    (index > 0 && segment.fromWord <= segments[index - 1]!.fromWord)
            ))
    ) {
        throw new Error("Voice segments need known speakers, start at word zero and increase strictly");
    }
    if (voices) {
        answer = voices.join(" + ");
    }

    if (!answer) {
        throw new Error(`An empty answer decides nothing: answer ${id} with a name or a word, or "${NONE_OF_THESE}"`);
    }

    const none = answer.toLowerCase() === NONE_OF_THESE;
    const turn = lineTurnSchema.safeParse(question.evidence?.lineTurn).data;

    const contradiction = contradictionOf(question);
    if (contradiction && (none || (voices?.length ?? 0) > 1)) {
        throw new AnswerWithoutLineError(
            `${questionLabel(record, id)} asks who speaks on lines that have a name: answer it with one person, or skip it to keep ${nameOf(contradiction.answer)}`
        );
    }

    if (turn && voices && voices.length > 1) {
        throw new AnswerWithoutLineError(
            `${questionLabel(record, id)} plays one voice of a split line: answer it with one person`
        );
    }

    if (question.about === "speaker" && !none && question.decides.length === 0) {
        targetHeardLines(record, question, {
            transcript: options.transcript,
            now: options.now,
        });
    }

    question.status = "confirmed";
    question.answer = answer;
    question.decidedAt = options.now;

    if (options.comment?.trim()) {
        question.comment = options.comment.trim();
    }

    // A target struck from the answer leaves the question: it stays as it was, for its own decision.
    detachTargets({ question, except: options.except });

    if (contradiction) {
        settleContradiction({ record, question, contradiction, answer, now: options.now, name: nameOf });
        return [];
    }

    const ledger: Correction[] = [];

    for (const item of record.items) {
        if (!question.decides.includes(item.id) || item.kind === "question") {
            continue;
        }

        item.decidedAt = options.now;
        const prior = ledgerEntryFor(record, item, options.now);

        if (none) {
            item.status = "rejected";
            ledger.push(...decisionLedger(prior, undefined));
            continue;
        }

        item.status = "confirmed";

        if (item.kind === "speaker-range" || item.kind === "join") {
            item.speaker = answer;

            // A new answer replaces the whole split of an earlier one: a one-person answer leaves no voices behind.
            if (item.kind === "speaker-range") {
                delete item.voices;
                delete item.segments;
            }

            if (item.kind === "speaker-range" && turn) {
                const answered = answeredTurnsSchema.safeParse(item.evidence?.lineTurns).data?.turns ?? [];
                const turns = [
                    ...answered.filter((one) => one.fromWord !== turn.fromWord),
                    { fromWord: turn.fromWord, speaker: answer },
                ].sort((a, b) => a.fromWord - b.fromWord);
                item.evidence = { ...item.evidence, lineTurns: { splitFrom: turn.splitFrom, turns } };
                Object.assign(item, namedByTurns(turns));
            }

            if (item.kind === "speaker-range" && voices && voices.length > 1) {
                const source = options.transcript?.find(
                    (line) => line.speaker === item.label && line.startSec === item.fromSec
                );
                item.voices = voices;
                item.segments = segments ?? (source ? sentenceSegments(source.text, voices) : undefined);
                if (
                    source &&
                    item.segments?.some((segment) => segment.fromWord >= source.text.trim().split(/\s+/).length)
                ) {
                    throw new Error("Voice split is outside the source words");
                }
            }
        }

        if (item.kind === "term") {
            item.proposed = answer;
            delete item.quote;
            delete item.meaning;
        }

        ledger.push(...decisionLedger(prior, ledgerEntryFor(record, item, options.now)));
    }

    return ledger;
}

/**
 * After an answer to a word question, every open word question whose heard word starts with the answered one (and is
 * longer) gets the derived spelling as its first choice: "zorb" answered "sorb" offers "sorb-fe" for "zorb-fe". A
 * prefix replacement, no language rule; a person still confirms each. Mutates `record`.
 */
export function siblingChoices(record: MeetingRecord, answered: QuestionItem, answer: string): void {
    const stem = answered.heard?.toLowerCase();

    if (!stem || answer.toLowerCase() === NONE_OF_THESE || answer.toLowerCase() === stem) {
        return;
    }

    for (const item of record.items) {
        if (
            item.kind !== "question" ||
            item.id === answered.id ||
            item.status !== "suggested" ||
            item.group !== "words" ||
            item.about !== "term" ||
            !item.heard
        ) {
            continue;
        }

        const end = lowerPrefixEnd(item.heard, stem);

        if (end === undefined || end >= item.heard.length) {
            continue;
        }

        const choice = answer + item.heard.slice(end);

        if (!item.choices.includes(choice)) {
            item.choices.unshift(choice);
        }

        item.evidence = { ...item.evidence, derivedFrom: answered.id };
    }
}

/**
 * Where the part of `text` that lowercases to `prefix` ends in `text` itself, or undefined when no start of it does.
 * Lowercasing can change a length ("İ" becomes "i" and a combining dot), so the stem's own length cannot cut `text`.
 */
function lowerPrefixEnd(text: string, prefix: string): number | undefined {
    if (!text.toLowerCase().startsWith(prefix)) {
        return undefined;
    }

    for (let end = 1; end <= text.length; end++) {
        if (text.slice(0, end).toLowerCase() === prefix) {
            return end;
        }
    }

    return undefined;
}

/** The two answers of a dictionary question. */
export const DICTIONARY_CHOICES = ["add", "do not add"] as const;

/** The dictionary entry a corrected word becomes: kept as heard when the answer equals it, else a fix. */
export function learnedEntry(heard: string, fixed: string): DictionaryEntry {
    return fixed.toLowerCase() === heard.toLowerCase()
        ? dictionaryEntrySchema.parse({ type: "keep", value: heard })
        : dictionaryEntrySchema.parse({ type: "fix", value: heard, substitution: fixed });
}

/**
 * The question a corrected word leaves for a person (the owner's answer to M5): add it to the project dictionary or
 * not. The tool never adds it on its own; `listen` asks it at once in a terminal, every other caller leaves it here.
 */
export function dictionaryQuestion(options: {
    term: Extract<MeetingItem, { kind: "term" }>;
    fixed: string;
    project: string;
}): NewQuestion {
    const { term, fixed, project } = options;
    const occurrences = heardTimes(term);
    const fromSec = term.atSec ?? 0;
    const keep = fixed.toLowerCase() === term.heard.toLowerCase();
    return {
        kind: "question",
        status: "suggested",
        about: "dictionary",
        group: "words",
        fromSec,
        toSec: fromSec + TERM_CLIP_SEC,
        question: keep
            ? `Keep "${term.heard}" as a word of the ${project} dictionary? It is heard ${occurrences} times.`
            : `Add "${term.heard}" → "${fixed}" to the ${project} dictionary? It is heard ${occurrences} times.`,
        heard: term.heard,
        choices: [...DICTIONARY_CHOICES],
        decides: [],
        rules: [],
        priority: wordPriority(occurrences),
        evidence: { fixed, occurrences, item: term.id },
    };
}

/** A skipped question is rejected; the items it decides stay as they were. Mutates `record`. */
export function skipQuestion(record: MeetingRecord, id: string, now: string): void {
    const question = record.items.find((item) => item.id === id && item.kind === "question");

    if (!question) {
        throw new Error(`${record.id} has no question ${id}`);
    }

    question.status = "rejected";
    question.decidedAt = now;
}

/**
 * The names and words an answer may be: the attendees, the participants, the calendar, then the people the people
 * directory knows for the meeting (`known`, ranked: its people first, then everyone else it knows), then the
 * dictionary. A name the record holds keeps its place, so the terminal's choices only gain names (R10, G3).
 */
export function answerVocabulary(record: MeetingRecord, dictionaryValues: string[], known: string[] = []): string[] {
    const values = [
        ...(record.attendance?.people.map((person) => person.name) ?? []),
        ...record.participants.map((person) => person.name),
        ...(record.calendar?.attendees ?? []),
        ...recordPeople(record),
    ];
    const keys = new Set(values.map((value) => nameKey(value)));
    const others = known.filter((name) => !keys.has(nameKey(name)));
    return [...new Set([...values, ...others, ...dictionaryValues])].filter((value) => value.trim().length > 0);
}

/**
 * One answer settles its look-alikes. A speaker answer raises the questions with its signature (`propagateAnswer`).
 * A word answer answers every other open word question on the same heard words the same way, so the same word is not
 * asked twice; each is marked "settled by the answer to iN". "None of these" settles nothing. Mutates `record`.
 */
export function settleLookAlikes(
    record: MeetingRecord,
    answered: QuestionItem,
    options: { answer: string; listenBelow: number; now: string; except?: readonly string[] }
): { settled: string[]; corrections: Correction[] } {
    if (answered.about === "speaker") {
        return { settled: propagateAnswer(record, answered, options), corrections: [] };
    }

    const heard = heardKey(answered);
    const globalTerms = (question: QuestionItem) =>
        question.decides.length > 0 &&
        question.decides.every((id) => {
            const item = record.items.find((item) => item.id === id);
            return (
                item?.kind === "term" &&
                (item.scope ?? (item.quote || item.meaning ? "line" : "everywhere")) === "everywhere"
            );
        });

    if (!heard || !globalTerms(answered) || options.answer.trim().toLowerCase() === NONE_OF_THESE) {
        return { settled: [], corrections: [] };
    }

    const settled: string[] = [];
    const corrections: Correction[] = [];

    for (const question of openQuestions(record)) {
        if (
            question.id === answered.id ||
            options.except?.includes(question.id) ||
            question.about === "speaker" ||
            heardKey(question) !== heard ||
            !globalTerms(question) ||
            question.choices.length !== answered.choices.length ||
            question.choices.some((choice, index) => choice !== answered.choices[index])
        ) {
            continue;
        }

        corrections.push(
            ...answerQuestion(record, question.id, {
                answer: options.answer,
                comment: `settled by the answer to ${answered.id}`,
                now: options.now,
                except: options.except,
            })
        );
        settled.push(question.id);
    }

    return { settled, corrections };
}
