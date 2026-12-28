import { channelCut } from "@genesiscz/utils/meetings/channel-cut";
import type { Correction } from "@genesiscz/utils/meetings/corrections";
import { type VoiceRun, voiceRuns } from "@genesiscz/utils/meetings/energy";
import { nameKey } from "@genesiscz/utils/meetings/people";
import {
    type MeetingItem,
    type MeetingRecord,
    meetingItemSchema,
    microphoneOwner,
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
import { VOICE_RULES } from "./engine/evidence/ProposalReconciler";
import { microphoneVoiceOf } from "./engine/evidence/SharedMicrophone";
import { answeredShare } from "./engine/identity/GroupAnchors";
import { linesOfRange } from "./engine/learning/heard-voice";
import { type Contradiction, contradictionOf, settleContradiction } from "./engine/review/contradiction";
import { aboutVoice } from "./engine/review/WholeVoiceQuestions";
import {
    parsePersonAnswer,
    personKey,
    presentInQuestion,
    recordPeople,
    sentenceSegments,
    statedAnswer,
} from "./listen-answers";
import { DEFAULT_LONGEST_CLIP_SEC, type PlayedPart, playedEnough, playedPart } from "./played-part";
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
import { putAssignments } from "./speaker-assign";
import { anchorScores, speakerScoresOf } from "./speaker-scores";
import { decisionLedger, ledgerEntryFor } from "./transcript-corrections";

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

type AnsweredTurn = z.infer<typeof answeredTurnsSchema>["turns"][number];

/**
 * What the questions about the parts of one line say so far (`splitQuestion`): the parts with a person, in the order of
 * the words, and whether that is every part. A part that was skipped, or that nobody of the choices speaks, has none. A
 * part that was split again starts at the word where the first of its own parts starts.
 */
function answeredTurns(
    record: MeetingRecord,
    turn: z.infer<typeof lineTurnSchema>
): { turns: AnsweredTurn[]; complete: boolean } {
    const starts = new Set<number>();
    const speakers = new Map<number, string>();
    for (const item of record.items) {
        const part = item.kind === "question" ? lineTurnSchema.safeParse(item.evidence?.lineTurn).data : undefined;
        if (
            item.kind !== "question" ||
            part?.splitFrom !== turn.splitFrom ||
            part.transcriptLine !== turn.transcriptLine
        ) {
            continue;
        }

        starts.add(part.fromWord);
        if (item.status === "confirmed" && item.answer && item.answer.toLowerCase() !== NONE_OF_THESE) {
            speakers.set(part.fromWord, item.answer);
        }
    }

    const turns = [...speakers]
        .map(([fromWord, speaker]) => ({ fromWord, speaker }))
        .sort((a, b) => a.fromWord - b.fromWord);
    return { turns, complete: [...starts].every((fromWord) => speakers.has(fromWord)) };
}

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

/** The lines that a speaker question without targets is about and that its clip plays, or the refusal when it has none. */
function untargetedLines(
    record: MeetingRecord,
    question: QuestionItem,
    options: { transcript?: readonly TranscriptEntry[]; longestClipSec: number }
): { lines: TranscriptLines; heard: number[] } {
    const label = questionLabel(record, question.id);

    if (!options.transcript) {
        throw new AnswerWithoutLineError(
            `${label} names no line and the meeting has no readable transcript to find one in, so the answer would name nobody`
        );
    }

    const lines = new TranscriptLines(options.transcript);
    const asked = heardLines(question, lines);
    // One line is what the question asks about. Of several, the answer is about the ones its clip plays.
    const part =
        asked.length > 1 ? playedPart({ record, question, lines, longestSec: options.longestClipSec }) : undefined;
    const heard = part ? asked.filter((index) => playedEnough(part, lines.span(index) ?? question)) : asked;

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

    return { lines, heard };
}

/** Gives a speaker question without targets the lines it is about, or refuses when it has none. Mutates `record`. */
function targetHeardLines(
    record: MeetingRecord,
    question: QuestionItem,
    options: { transcript?: readonly TranscriptEntry[]; longestClipSec: number; now: string }
): void {
    const { lines, heard } = untargetedLines(record, question, options);

    // The answer to another part of the same line made its range already.
    const turn = lineTurnSchema.safeParse(question.evidence?.lineTurn).data;
    const earlier = turn
        ? record.items.find(
              (item) =>
                  item.kind === "speaker-range" &&
                  item.status !== "rejected" &&
                  item.evidence?.transcriptLine === turn.transcriptLine &&
                  answeredTurnsSchema.safeParse(item.evidence.lineTurns).data?.splitFrom === turn.splitFrom
          )
        : undefined;

    if (earlier) {
        question.decides.push(earlier.id);
        return;
    }

    for (const index of heard) {
        const source = lines.entries[index]!;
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

    const sideHint = { mic: `, on ${microphoneOwner(record).whose} microphone`, call: ", from the call", mixed: "" };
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
            question: `Who says "${words.length > 120 ? `${words.slice(0, 120)}…` : words}" (${formatClock(run.fromSec)} to ${formatClock(run.toSec)}${sideHint[run.side]})?`,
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

/** Without the transcript nobody can tell which lines a clip played: only a stretch that plays whole is decided. */
function refuseUnreadStretch(record: MeetingRecord, question: QuestionItem, spans: PlayedPart[], longestSec: number) {
    const from = Math.min(...spans.map(({ fromSec }) => fromSec));
    const to = Math.max(...spans.map(({ toSec }) => toSec));

    if (to - from > longestSec) {
        throw new AnswerWithoutLineError(
            `${questionLabel(record, question.id)} decides ${formatClock(from)} to ${formatClock(to)}, its clip plays at most ${longestSec} s, and the meeting has no readable transcript to tell which lines those are`
        );
    }
}

function nothingPlayed(record: MeetingRecord, question: QuestionItem, part: PlayedPart): AnswerWithoutLineError {
    return new AnswerWithoutLineError(
        `the clip of ${questionLabel(record, question.id)} plays ${formatClock(part.fromSec)} to ${formatClock(part.toSec)} and none of the lines it decides, so the answer would name lines that nobody heard`
    );
}

/**
 * A contradicted answer with only the lines that the question's clip plays: the new answer is about those, and the
 * others keep their name. A range changes as a whole only when every line of it was played.
 */
function playedContradiction(
    record: MeetingRecord,
    question: QuestionItem,
    contradiction: Contradiction,
    options: { transcript?: readonly TranscriptEntry[]; longestClipSec: number }
): Contradiction {
    const { lines } = contradiction;
    const spans = lines.map(({ fromSec, endSec }) => ({ fromSec, toSec: endSec }));

    if (!options.transcript) {
        refuseUnreadStretch(record, question, spans, options.longestClipSec);
        return contradiction;
    }

    const part = playedPart({
        record,
        question,
        lines: new TranscriptLines(options.transcript),
        longestSec: options.longestClipSec,
    });
    const played = lines.filter((_, index) => playedEnough(part, spans[index]!));

    if (played.length === 0) {
        throw nothingPlayed(record, question, part);
    }

    const left = new Set(lines.filter((line) => !played.includes(line)).map(({ item }) => item));
    return { ...contradiction, lines: played.map((line) => ({ ...line, whole: line.whole && !left.has(line.item) })) };
}

/** A decided range and, of its lines, the runs that the clip played and the runs that it did not. */
export interface RangeRuns {
    range: RangeItem;
    runs: Array<{ heard: boolean; lines: number[] }>;
}

/**
 * Cuts a range's lines where "the clip played it" changes. Lines of one second stay together: no time tells them apart.
 * `keeps` names lines that count as played although the clip has them not.
 */
export function runsOf(options: {
    range: RangeItem;
    lines: TranscriptLines;
    part: PlayedPart;
    keeps?: (line: number) => boolean;
}): RangeRuns {
    const { range, lines, part, keeps } = options;
    const runs: RangeRuns["runs"] = [];
    const starts = Map.groupBy(linesOfRange(range, lines), (index) => lines.entries[index]?.startSec);

    for (const group of starts.values()) {
        const heard = group.every((index) => keeps?.(index) || playedEnough(part, lines.span(index) ?? range));
        const last = runs.at(-1);

        if (last?.heard === heard) {
            last.lines.push(...group);
        } else {
            runs.push({ heard, lines: [...group] });
        }
    }

    // A label the transcript no longer has: the range itself is all there is to compare.
    return { range, runs: runs.length > 0 ? runs : [{ heard: playedEnough(part, range), lines: [] }] };
}

/** The range's own times and line address for some of its lines, as a range of those lines alone stores them. */
function stretchOf(range: RangeItem, run: readonly number[], lines: TranscriptLines): Partial<RangeItem> {
    const first = run[0]!;
    const last = run.at(-1)!;
    const { transcriptLine: _line, endSec: _end, ...evidence } = range.evidence ?? {};
    const endSec = lines.end(last);
    return {
        fromSec: lines.entries[first]!.startSec!,
        toSec: lines.entries[last]!.startSec!,
        evidence: {
            ...evidence,
            ...(run.length === 1 ? { transcriptLine: first } : {}),
            ...(endSec === undefined ? {} : { endSec }),
        },
    };
}

/**
 * An answer is about what its clip played. A question can decide more: a stretch of minutes of which the clip plays
 * `longestClipSec`, or ranges elsewhere. Before the answer is written, each decided range is cut down to its played
 * lines; the other lines get a range of their own, which stays open with its guess. A range with no played line leaves
 * the question. Of 18 lines that older answers named without playing them and that somebody judged by ear later, 7 were
 * right (2026-12-22). With `voice` the question is about one whole voice: its other lines take the answer as a guess,
 * as sure as so many heard lines of a voice make it, or as sure as they were when they had this name. With `nobodyOf`
 * they lose the guess of anybody whom the answer refused. Mutates `record` only when at least one line was played.
 */
function keepPlayedLines(
    record: MeetingRecord,
    question: QuestionItem,
    options: {
        transcript?: readonly TranscriptEntry[];
        longestClipSec: number;
        now: string;
        /** Whose voice it is, when the question asks about a voice and the answer is one person. */
        voice?: string;
        /** Whom the voice is not, when the question asks about a voice and the answer takes nobody that it offered. */
        nobodyOf?: readonly string[];
        /** A person's name as the meeting shows it: a guess can hold a name from before a rename or a merge. */
        nameOf: (name: string) => string;
    }
): void {
    const { longestClipSec } = options;
    const ranges = record.items.filter(
        (item): item is RangeItem => item.kind === "speaker-range" && question.decides.includes(item.id)
    );

    if (ranges.length === 0) {
        return;
    }

    if (!options.transcript) {
        refuseUnreadStretch(record, question, ranges, longestClipSec);
        return;
    }

    const lines = new TranscriptLines(options.transcript);
    const part = playedPart({ record, question, lines, longestSec: longestClipSec });
    const cuts = ranges.map((range) => runsOf({ range, lines, part }));

    const heard = cuts.flatMap(({ runs }) => runs.filter((run) => run.heard));

    if (heard.length === 0) {
        throw nothingPlayed(record, question, part);
    }

    cutToPlayed({
        record,
        question,
        cuts,
        lines,
        heard: heard.reduce((sum, run) => sum + Math.max(1, run.lines.length), 0),
        now: options.now,
        ...(options.voice ? { voice: options.voice } : {}),
        ...(options.nobodyOf ? { nobodyOf: options.nobodyOf } : {}),
        nameOf: options.nameOf,
        guessOf: (range) => range,
    });
}

/**
 * Leaves the ranges of a question only the lines that their cuts call heard. The first heard run stays in the range and
 * every other run gets a range of its own; one that was not heard is open and leaves the question. `guessOf` gives a
 * range as it is without the answer, or nothing when the answer made it. A new answer calls this before it names the
 * ranges, and the recheck of older answers after. Mutates `record`.
 */
export function cutToPlayed(options: {
    record: MeetingRecord;
    question: QuestionItem;
    cuts: readonly RangeRuns[];
    lines: TranscriptLines;
    /** How many lines the clip played: how sure `voice` is as a guess for the others. */
    heard: number;
    now: string;
    /** Whose voice it is, when the question asks about a voice and the answer is one person. */
    voice?: string;
    /** Whom the voice is not, when the answer about it takes nobody that the question offered. */
    nobodyOf?: readonly string[];
    nameOf?: (name: string) => string;
    guessOf: (range: RangeItem) => RangeItem | undefined;
}): void {
    const { record, question, lines, voice, nobodyOf, nameOf = (name: string) => name } = options;
    const isPerson = (range: RangeItem, name: string) =>
        range.speaker !== undefined && sameName(nameOf(range.speaker), nameOf(name));
    const asOpen = (range: RangeItem): RangeItem => {
        range.evidence = { ...range.evidence, notPlayedBy: question.id };

        if (range.status === "suggested" && nobodyOf?.some((name) => isPerson(range, name))) {
            // Nobody heard this line, so it is not refused: it only loses the guess. The next run gives it a number.
            delete range.speaker;
            delete range.confidence;
            delete range.candidates;
            const { candidateScores: _scores, ...evidence } = range.evidence;
            range.evidence = { ...evidence, propagatedFrom: question.id };
        }

        if (voice && range.status === "suggested") {
            const lent = answeredShare(options.heard, options.heard);
            // An answer that agrees with the guess never makes it less certain.
            const agrees = isPerson(range, voice);
            const confidence = agrees ? Math.max(lent, range.confidence ?? 0) : lent;
            const scores = speakerScoresOf(range);
            if (!agrees) {
                // The reasons for the name from before say nothing of this one.
                const own = range.rules.filter((rule) => VOICE_RULES.has(rule));
                range.rules = own.length > 0 ? own : range.rules;
                range.candidates = [voice];
            }

            range.speaker = voice;
            range.confidence = confidence;
            range.evidence.propagatedFrom = question.id;
            range.evidence.candidateScores = anchorScores(scores, voice, confidence, [
                { kind: "answer", rule: MeetingRule.User },
            ]);
        }

        return range;
    };

    for (const { range, runs } of options.cuts) {
        const own = runs.findIndex((run) => run.heard);

        if (own >= 0 && runs.length === 1) {
            continue;
        }

        const guess = structuredClone(options.guessOf(range));

        if (own < 0) {
            question.decides = question.decides.filter((id) => id !== range.id);
            record.items.splice(record.items.indexOf(range), 1, ...(guess ? [asOpen(guess)] : []));
            continue;
        }

        const whole = structuredClone(range);

        for (const [index, run] of runs.entries()) {
            if (index === own) {
                Object.assign(range, stretchOf(whole, run.lines, lines));
                continue;
            }

            const from = run.heard ? whole : guess;

            if (!from) {
                continue;
            }

            const rest: RangeItem = {
                ...structuredClone(from),
                ...stretchOf(from, run.lines, lines),
                id: nextId("i", record.items),
                suggestedAt: options.now,
            };
            record.items.push(run.heard ? rest : asOpen(rest));

            if (run.heard) {
                question.decides.push(rest.id);
            }
        }
    }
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

/** A question that plays one voice (a contradiction, one side of a split line): only one person can answer it. */
export function asksOneVoice(question: QuestionItem): boolean {
    return Boolean(contradictionOf(question)) || lineTurnSchema.safeParse(question.evidence?.lineTurn).success;
}

/**
 * "Several people speak here": each line that the clip played says so and names nobody (ADR 0115). The other lines of
 * the question keep their guess, and nothing asks about the clip again. Mutates `record`.
 */
function answerSeveral(
    record: MeetingRecord,
    question: QuestionItem,
    options: { transcript?: readonly TranscriptEntry[]; longestClipSec: number; now: string }
): void {
    if (asksOneVoice(question)) {
        throw new AnswerWithoutLineError(
            `${questionLabel(record, question.id)} asks about one voice: answer it with one person, or skip it`
        );
    }

    const { transcript, longestClipSec } = options;
    const ranges = record.items.filter(
        (item): item is RangeItem => item.kind === "speaker-range" && question.decides.includes(item.id)
    );
    const lines = transcript && new TranscriptLines(transcript);
    let heard: number[];
    if (ranges.length === 0 || !lines) {
        ({ heard } = untargetedLines(record, question, options));
    } else {
        const part = playedPart({ record, question, lines, longestSec: longestClipSec });
        heard = ranges.flatMap((range) =>
            runsOf({ range, lines, part }).runs.flatMap((run) => (run.heard ? run.lines : []))
        );
        if (heard.length === 0) {
            throw nothingPlayed(record, question, part);
        }
    }

    putAssignments(
        record,
        [...new Set(heard)].map((index) => {
            const { speaker: label, startSec } = transcript![index]!;
            return { label, fromSec: startSec!, toSec: startSec!, several: true as const, transcriptLine: index };
        }),
        options.now
    );
    skipQuestion(record, question.id, options.now);
}

/**
 * Writes an answer into the record: the question is confirmed, and each item it decides is confirmed with the answer
 * (a range's speaker, a term's spelling, a join's speaker) or rejected when the answer is "none of these". Returns
 * the confirmed term and join corrections for the ledger. Mutates `record`.
 */
/** Whom an answer to a question can name without a question back: its choices and the people who were there. */
export function answerPeople(record: MeetingRecord, question: QuestionItem, more: readonly string[] = []): string[] {
    const present = presentInQuestion(record, question);
    return [...question.choices, ...recordPeople(record), ...more].filter(
        (name) => question.choices.some((choice) => sameName(choice, name)) || present(name)
    );
}

export function answerQuestion(
    record: MeetingRecord,
    id: string,
    options: {
        answer: string;
        /** A journaled single-speaker name can be absent from this copy's current choice list. */
        knownSpeaker?: boolean;
        /** A one-word name in the answer is a new person: somebody was asked and said so (`answerCheck`). */
        newPerson?: boolean;
        comment?: string;
        now: string;
        except?: readonly string[];
        transcript?: readonly TranscriptEntry[];
        /** The longest stretch a question plays (`playback.listen.longestClipSec`): the answer names no line outside it. */
        longestClipSec?: number;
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
    const candidates = answerPeople(record, question, options.people);
    const self = record.participants.find((person) => person.self)?.name;
    // The current name of each person first, then the stored one: either names the person.
    const people = [...candidates.map(nameOf), ...candidates];
    const known =
        question.about === "speaker" && !options.knownSpeaker && answer.toLowerCase() !== NONE_OF_THESE
            ? parsePersonAnswer({ text: answer, people, self: self === undefined ? undefined : nameOf(self) })
            : undefined;
    const stated =
        known?.kind === "comment"
            ? statedAnswer(known.text, (name) => people.find((person) => personKey(person) === personKey(name)), {
                  newPerson: options.newPerson,
              })
            : undefined;
    if (stated && stated.kind !== "people") {
        const targeted = question.decides.length > 0;
        // Before the lines are read: a struck target keeps its lines and their names.
        detachTargets({ question, except: options.except });
        // With every target struck the question says nothing of any line, not of the ones its own span covers either.
        if (stated.kind === "several" && (!targeted || question.decides.length > 0)) {
            answerSeveral(record, question, {
                transcript: options.transcript,
                longestClipSec: options.longestClipSec ?? DEFAULT_LONGEST_CLIP_SEC,
                now: options.now,
            });
        } else {
            skipQuestion(record, question.id, options.now);
        }

        if (options.comment?.trim()) {
            question.comment = [question.comment, options.comment.trim()].filter(Boolean).join("\n");
        }

        return [];
    }

    const parsed = stated ?? known;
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

    const longestClipSec = options.longestClipSec ?? DEFAULT_LONGEST_CLIP_SEC;
    const asked = contradictionOf(question);
    const contradiction =
        asked && playedContradiction(record, question, asked, { transcript: options.transcript, longestClipSec });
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

    const targeted = question.decides.length > 0;
    // A target struck from the answer leaves the question: it stays as it was, for its own decision.
    detachTargets({ question, except: options.except });

    if (question.about === "speaker" && !none && !targeted) {
        targetHeardLines(record, question, {
            transcript: options.transcript,
            longestClipSec,
            now: options.now,
        });
    } else if (question.about === "speaker" && !turn && !contradiction) {
        const wholeVoice = aboutVoice(question) || microphoneVoiceOf(question) !== undefined;
        const oneVoice = !none && (voices?.length ?? 1) === 1 && wholeVoice;
        keepPlayedLines(record, question, {
            transcript: options.transcript,
            longestClipSec,
            now: options.now,
            ...(oneVoice ? { voice: answer } : {}),
            ...(none && wholeVoice ? { nobodyOf: question.choices } : {}),
            nameOf,
        });
    }

    question.status = "confirmed";
    question.answer = answer;
    question.decidedAt = options.now;

    if (options.comment?.trim()) {
        question.comment = options.comment.trim();
    }

    if (contradiction) {
        settleContradiction({
            record,
            question,
            contradiction,
            answer,
            now: options.now,
            name: nameOf,
        });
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
                const { turns, complete } = answeredTurns(record, turn);
                item.evidence = { ...item.evidence, lineTurns: { splitFrom: turn.splitFrom, turns } };
                if (complete) {
                    Object.assign(item, namedByTurns(turns));
                } else {
                    // Nobody said who speaks the rest of the line, so the line has no name yet.
                    item.status = "suggested";
                    delete item.speaker;
                    delete item.decidedAt;
                }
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
 * One answer settles its look-alikes. A word answer answers every other open word question on the same heard words the
 * same way, so the same word is not asked twice; each is marked "settled by the answer to iN". "None of these" settles
 * nothing. A speaker answer settles only its own lines: another passage under the same label with the same two names on
 * offer can be the other person, so there the answer is evidence for the next guess and never a name. Mutates `record`.
 */
export function settleLookAlikes(
    record: MeetingRecord,
    answered: QuestionItem,
    options: { answer: string; now: string; except?: readonly string[] }
): { settled: string[]; corrections: Correction[] } {
    if (answered.about === "speaker") {
        return { settled: [], corrections: [] };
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
