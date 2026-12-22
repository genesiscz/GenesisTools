import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { type DecidedLine, decidedLines } from "./listen-answers";
import {
    askedSpotSec,
    heardClip,
    type QuestionItem,
    questionLabel,
    questionOccurrence,
    reviewEvidenceOf,
} from "./questions";

/**
 * The heard stretch of a target before any pad. `voice` pads by the tone's lead plus `SPEAKER_PAD_SEC` (the voice from
 * the tone on); `around` pads by the pad setting on both sides.
 */
export interface Span {
    fromSec: number;
    toSec: number;
    spotSec: number;
    pad: "voice" | "around";
    label: string;
    gaps?: Array<{ fromSec: number; toSec: number }>;
    /** The longer stretch this span is a part of; the note about it replaces the note about the gaps. */
    partOf?: { fromSec: number; toSec: number };
}

export const range = (fromSec: number, toSec: number): string => `${formatClock(fromSec)}–${formatClock(toSec)}`;

/** What a span that plays a part of a stretch says about itself, from the seconds it plays in the end. */
export function partNoteOf({ fromSec, toSec, partOf }: Span): string | undefined {
    return (
        partOf &&
        `Plays ${Math.round(toSec - fromSec)} s of a ${formatClock(partOf.toSec - partOf.fromSec)} stretch (${range(partOf.fromSec, partOf.toSec)})`
    );
}

/**
 * The excerpt that a review chose for a speaker question, as every player plays it: at most `longestSec` from its start.
 * A quoted "Who says" question plays its own sample.
 */
export function representativePart(question: QuestionItem, longestSec: number): PlayedPart | undefined {
    const excerpt = isQuoted(question) ? undefined : reviewEvidenceOf(question)?.representative;
    return excerpt && { fromSec: excerpt.fromSec, toSec: Math.min(excerpt.toSec, excerpt.fromSec + longestSec) };
}

function isQuoted(question: QuestionItem): boolean {
    return question.about === "speaker" && question.question.startsWith('Who says "');
}

/** A speaker question plays its own passage and the lines its card says the answer decides, on one clock. */
function speakerQuestionBounds({
    record,
    question,
    lines,
}: {
    record: MeetingRecord;
    question: QuestionItem;
    lines: TranscriptLines;
}): Pick<Span, "fromSec" | "toSec" | "gaps"> {
    const passages = question.decides.length
        ? decidedLines({ record, question, transcript: lines }).flatMap(({ index }) => lines.span(index) ?? [])
        : [];
    passages.sort((a, b) => a.fromSec - b.fromSec);
    const local = passages.filter(({ fromSec }) => fromSec >= question.fromSec && fromSec <= question.toSec);
    // Generated questions can already store the end of the final decided line. A new voice starting at that
    // instant belongs to the next passage. Older questions can instead store the start of the final line.
    const endsAtLineEnd = record.items.some(
        (item) =>
            item.kind === "speaker-range" &&
            item.toSec < question.toSec &&
            item.evidence?.endSec === question.toSec &&
            question.decides.includes(item.id)
    );
    let lastLineEnd: number | undefined;
    lines.entries.forEach(({ startSec }, index) => {
        if (
            startSec !== undefined &&
            startSec >= question.fromSec &&
            (startSec < question.toSec || (startSec === question.toSec && !endsAtLineEnd))
        ) {
            const end = lines.end(index);
            if (end !== undefined) {
                lastLineEnd = Math.max(lastLineEnd ?? end, end);
            }
        }
    });
    const asked =
        lastLineEnd === undefined && question.clip
            ? question.clip
            : { fromSec: question.fromSec, toSec: Math.max(question.toSec, lastLineEnd ?? question.toSec) };

    const first = local[0];
    const last = local.at(-1);
    if (first && last) {
        // Keep the primary passage's edges without swallowing gaps between decided lines inside it.
        first.fromSec = Math.min(first.fromSec, asked.fromSec);
        last.toSec = Math.max(last.toSec, asked.toSec);
    } else {
        passages.push(asked);
        passages.sort((a, b) => a.fromSec - b.fromSec);
    }

    const fromSec = passages[0]!.fromSec;
    let toSec = fromSec;
    const gaps = [];
    for (const passage of passages) {
        if (passage.fromSec > toSec) {
            gaps.push({ fromSec: toSec, toSec: passage.fromSec });
        }
        toSec = Math.max(toSec, passage.toSec);
    }
    return { fromSec, toSec, gaps };
}

/** What a question plays before any cut to its longest clip. */
export function questionSpan(record: MeetingRecord, question: QuestionItem, lines: TranscriptLines): Span {
    const occurrence = questionOccurrence(record, question);
    const sample = question.clip ?? { fromSec: question.fromSec, toSec: question.toSec };
    const heard =
        question.about !== "speaker"
            ? (heardClip(question, lines, occurrence) ?? sample)
            : isQuoted(question)
              ? sample
              : speakerQuestionBounds({ record, question, lines });
    return {
        ...heard,
        spotSec: askedSpotSec(question, lines, occurrence),
        pad: question.about === "speaker" ? "voice" : "around",
        label: questionLabel(record, question.id),
    };
}

/**
 * The line a speaker question asks about: the line its sample is cut from, else the one with the most words in the
 * sample or in its own stretch. Two channels can start a line at the same second, so the first line there is not it.
 * The lines that the answer decides come first: another voice can have the same source label between them.
 */
function askedLine(options: {
    question: QuestionItem;
    sample: { fromSec: number; toSec: number } | undefined;
    lines: TranscriptLines;
    decided: ReadonlySet<number>;
}): number | undefined {
    const { question, sample, lines, decided } = options;
    const stretch = sample ?? question;
    const inside = lines
        .startingBetween(stretch.fromSec, stretch.toSec)
        .filter(({ entry }) => !sample || entry.startSec !== sample.toSec)
        .map(({ entry, index }) => ({ entry, index, words: entry.text.trim().split(/\s+/).length }));
    const exact = inside.find(
        ({ entry, index }) => entry.startSec === sample?.fromSec && lines.end(index) === sample?.toSec
    );
    const asked = question.evidence?.originalSpeaker ?? question.evidence?.labels;
    const named = inside.filter(({ entry }) =>
        Array.isArray(asked) ? asked.includes(entry.speaker) : entry.speaker === asked
    );
    const own = inside.filter(({ index }) => decided.has(index));
    const pool = own.length ? own : named.length ? named : inside;
    return exact?.index ?? pool.toSorted((a, b) => b.words - a.words)[0]?.index;
}

/**
 * A speaker question whose stretch is longer than `longestSec` plays one short part of it: the line it asks about (the
 * review's excerpt or the saved sample, else its wordiest line) with the lines of the same label around it while they
 * fit and the answer decides them too, so one voice is heard. An excerpt is played alone, however short the stretch is.
 * `planMoment` and `itemMoment` both use it: the window and `listen` play the same part. A quoted "Who says" question
 * already plays its one sample. The record does not change.
 */
export function speakerPart({
    record,
    question,
    span,
    lines,
    longestSec,
}: {
    record: MeetingRecord;
    question: QuestionItem;
    span: Span;
    lines: TranscriptLines;
    longestSec: number;
}): Span {
    if (question.about !== "speaker" || isQuoted(question)) {
        return span;
    }

    const partOf = { fromSec: span.fromSec, toSec: span.toSec };
    const excerpt = representativePart(question, longestSec);

    if (excerpt) {
        const whole = excerpt.fromSec <= span.fromSec && excerpt.toSec >= span.toSec;
        return whole ? span : { ...span, ...excerpt, spotSec: excerpt.fromSec, gaps: undefined, partOf };
    }

    if (span.toSec - span.fromSec <= longestSec) {
        return span;
    }

    const decided = new Set(
        question.decides.length ? decidedLines({ record, question, transcript: lines }).map(({ index }) => index) : []
    );
    const index = askedLine({ question, sample: question.clip, lines, decided });
    const asked = index === undefined ? undefined : lines.span(index);
    let { fromSec, toSec } = asked ?? question.clip ?? span;

    if (index !== undefined && asked) {
        const speaker = lines.entries[index]!.speaker;
        const same = (at: number) =>
            lines.entries[at]?.speaker === speaker && (!decided.has(index) || decided.has(at))
                ? lines.span(at)
                : undefined;

        for (let at = index + 1; ; at++) {
            const next = same(at);

            if (!next || next.fromSec > question.toSec || next.toSec - fromSec > longestSec) {
                break;
            }

            toSec = next.toSec;
        }

        for (let at = index - 1; ; at--) {
            const previous = same(at);

            if (!previous || previous.fromSec < question.fromSec || toSec - previous.fromSec > longestSec) {
                break;
            }

            fromSec = previous.fromSec;
        }
    }

    toSec = Math.min(toSec, fromSec + longestSec);
    return { ...span, fromSec, toSec, spotSec: fromSec, gaps: undefined, partOf };
}

/** What a question plays at most without the config's `playback.listen.longestClipSec`, whose default it is. */
export const DEFAULT_LONGEST_CLIP_SEC = 30;

/** The part of the recording that a question's clip plays, on the transcript clock and without its pad. */
export interface PlayedPart {
    fromSec: number;
    toSec: number;
}

/** What the play button of a question plays: the part that `planMoment` and `listen` cut (`speakerPart`). */
export function playedPart(options: {
    record: MeetingRecord;
    question: QuestionItem;
    lines: TranscriptLines;
    longestSec: number;
}): PlayedPart {
    const { record, question, lines, longestSec } = options;
    const { fromSec, toSec } = speakerPart({
        record,
        question,
        span: questionSpan(record, question, lines),
        lines,
        longestSec,
    });
    return { fromSec, toSec };
}

/** This much of a line in the clip is enough to know who says it, however long the line is. */
const HEARD_SEC = 3;

/**
 * Whether the clip plays enough of a stretch to say whose voice it is: half of it, or `HEARD_SEC` of a longer one. A
 * stretch of one moment is heard when it starts in the clip.
 */
export function playedEnough(part: PlayedPart, stretch: PlayedPart): boolean {
    const length = stretch.toSec - stretch.fromSec;

    if (length <= 0) {
        return stretch.fromSec >= part.fromSec && stretch.fromSec <= part.toSec;
    }

    const played = Math.min(part.toSec, stretch.toSec) - Math.max(part.fromSec, stretch.fromSec);
    return played >= Math.min(length / 2, HEARD_SEC);
}

/**
 * The lines a speaker question decides, by what an answer does with them: it names the ones its clip plays, and the
 * others keep their guess. The rows show this before the answer, and `answerQuestion` writes the same.
 */
export function answeredLines(options: {
    record: MeetingRecord;
    question: QuestionItem;
    lines: TranscriptLines;
    longestSec: number;
}): { named: DecidedLine[]; notPlayed: DecidedLine[] } {
    const { record, question, lines } = options;
    const decided = decidedLines({ record, question, transcript: lines });

    if (question.about !== "speaker" || question.evidence?.lineTurn !== undefined || decided.length === 0) {
        return { named: decided, notPlayed: [] };
    }

    const part = playedPart(options);
    const { yes = [], no = [] } = Object.groupBy(decided, ({ index }) =>
        playedEnough(part, lines.span(index) ?? question) ? "yes" : "no"
    );
    return { named: yes, notPlayed: no };
}
