import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";

export interface CaptionWord {
    word: string;
    start: number;
    end: number;
}

export interface CaptionSegment {
    text: string;
    start: number;
    end: number;
    words?: CaptionWord[];
}

/** Where YouTube wrote `[ __ ]` instead of a swear word. `estimated`: from its place in the line and not from its time. */
const censoredWordSchema = z.object({ start: z.number(), end: z.number(), estimated: z.boolean() });
export const censoredWordsSchema = z.object({ censored: z.array(censoredWordSchema).default([]) });
type CensoredWord = z.infer<typeof censoredWordSchema>;

export interface CaptionTranscript {
    censored?: CensoredWord[];
    /** Set for words that the site made itself; missing for YouTube's captions and for a transcription. */
    origin?: "kick";
    text: string;
    segments: CaptionSegment[];
    language: string | null;
    duration: number;
}

const json3Schema = z.object({
    events: z
        .array(
            z.object({
                tStartMs: z.number().default(0),
                dDurationMs: z.number().default(0),
                aAppend: z.number().optional(),
                segs: z.array(z.object({ utf8: z.string(), tOffsetMs: z.number().optional() })).optional(),
            })
        )
        .default([]),
});

/** The events of a `json3` track as YouTube writes them. */
export const parseJson3Events = (content: string) =>
    json3Schema.parse(SafeJSON.parse(content, { strict: true })).events;

interface Line {
    startSec: number;
    endSec: number;
    text: string;
    /** Set only when the captions time their words (YouTube's automatic ones). */
    words: CaptionWord[] | null;
    censored: CensoredWord[];
}

const CENSORED = /\[\s*_+\s*\]/gu;

/** A track with times gives each piece its own; else the place in the text of the line stands for it. */
function censoredIn(
    pieces: ReadonlyArray<{ text: string; start: number; end: number }>,
    estimated: boolean
): CensoredWord[] {
    return pieces.flatMap(({ text, start, end }) =>
        [...text.matchAll(CENSORED)].map((found) => {
            const at = (index: number) => start + ((end - start) * index) / text.length;
            const alone = text.trim() === found[0];
            return alone
                ? { start, end, estimated }
                : { start: at(found.index), end: at(found.index + found[0].length), estimated };
        })
    );
}

/**
 * What YouTube writes into a track that nobody says: `>>` for a new speaker, `[ __ ]` for a censored word and tags
 * such as `[Hudba]`. On screen they read as a fault.
 */
const spoken = (text: string) =>
    text
        .replace(/>>|\[[^\]]*\]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

/** YouTube's `json3` captions as lines, with each word's time when the track has it. */
export function parseJson3(content: string): Line[] {
    const lines: Line[] = [];

    for (const event of parseJson3Events(content)) {
        const raw = (event.segs ?? []).filter((seg) => seg.utf8.trim().length > 0);
        const segs = raw
            .map((seg, at) => ({ ...seg, at, utf8: spoken(seg.utf8) }))
            .filter((seg) => seg.utf8.length > 0);

        const startSec = event.tStartMs / 1000;
        const endSec = (event.tStartMs + event.dDurationMs) / 1000;
        const startOfPiece = (index: number) =>
            index < raw.length ? (event.tStartMs + (raw[index].tOffsetMs ?? 0)) / 1000 : endSec;
        // A line with nothing but a censored word has one piece, and the line's own start is its time.
        const pieceTimes = raw.slice(1).every((seg) => seg.tOffsetMs !== undefined);
        const whole = raw.map((seg) => seg.utf8).join(" ");
        const censored = pieceTimes
            ? censoredIn(
                  raw.map((seg, i) => ({ text: seg.utf8, start: startOfPiece(i), end: startOfPiece(i + 1) })),
                  raw.length === 1 && raw[0].utf8.trim().includes(" ") && spoken(raw[0].utf8) !== ""
              )
            : censoredIn([{ text: whole, start: startSec, end: endSec }], true);

        if (event.aAppend || (segs.length === 0 && censored.length === 0)) {
            continue;
        }

        const text = segs.map((seg) => seg.utf8.trim()).join(" ");
        // Judged on the track's own pieces: a line that keeps one word after the cleaning still has its time.
        const timed = raw.length > 1 && raw.slice(1).every((seg) => seg.tOffsetMs !== undefined);
        const words = timed
            ? segs.map((seg) => ({
                  word: seg.utf8.trim(),
                  start: (event.tStartMs + (seg.tOffsetMs ?? 0)) / 1000,
                  // A marker that was taken out still ends the word before it.
                  end: startOfPiece(seg.at + 1),
              }))
            : null;
        lines.push({ startSec, endSec, text, words, censored });
    }

    // An automatic track keeps a line on screen until the next one has passed; the next line's start ends it.
    for (let i = 0; i + 1 < lines.length; i++) {
        const next = lines[i + 1].startSec;

        if (lines[i].endSec > next) {
            lines[i].endSec = Math.max(lines[i].startSec, next);

            // No word ends before it starts, also when the next line starts before this word or this line.
            for (const word of [...(lines[i].words ?? []), ...lines[i].censored]) {
                word.end = Math.max(word.start, Math.min(word.end, next));
            }
        }
    }

    return lines;
}

const round = (sec: number) => Math.round(sec * 1000) / 1000;

const LINE_WORDS = 8;
const PAUSE_SEC = 1;

/** Timed words as caption lines: a line ends at a pause, at the end of a sentence, or after a few words. */
export function linesOfWords(words: readonly CaptionWord[]): Line[] {
    const lines: CaptionWord[][] = [];

    for (const word of words) {
        const line = lines.at(-1);
        const last = line?.at(-1);

        if (
            !line ||
            !last ||
            line.length >= LINE_WORDS ||
            word.start - last.end > PAUSE_SEC ||
            /[.?!]$/.test(last.word)
        ) {
            lines.push([word]);
            continue;
        }

        line.push(word);
    }

    return lines.map((line) => ({
        startSec: line[0].start,
        endSec: line[line.length - 1].end,
        text: line.map((word) => word.word).join(" "),
        words: line,
        censored: [],
    }));
}

/** The captions of `fromSec`..`toSec` as the transcript of a movie that starts at `fromSec`. */
export function cutCaptions({
    lines,
    fromSec,
    toSec,
    language,
}: {
    lines: readonly Line[];
    fromSec: number;
    toSec: number;
    language: string | null;
}): CaptionTranscript {
    const shift = (sec: number) => round(Math.min(toSec, Math.max(fromSec, sec)) - fromSec);
    const segments: CaptionSegment[] = [];
    const censored: CensoredWord[] = [];

    for (const line of lines) {
        if (line.endSec <= fromSec || line.startSec >= toSec) {
            continue;
        }

        for (const word of line.censored) {
            if (word.start >= fromSec && word.start < toSec) {
                censored.push({ ...word, start: shift(word.start), end: shift(word.end) });
            }
        }

        if (line.words) {
            const kept = line.words.filter((word) => word.start >= fromSec && word.start < toSec);

            if (kept.length === 0) {
                continue;
            }

            const words = kept.map((word) => ({ word: word.word, start: shift(word.start), end: shift(word.end) }));
            segments.push({
                text: words.map((word) => word.word).join(" "),
                start: words[0].start,
                end: words[words.length - 1].end,
                words,
            });
            continue;
        }

        if (line.text) {
            segments.push({ text: line.text, start: shift(line.startSec), end: shift(line.endSec) });
        }
    }

    return {
        text: segments.map((segment) => segment.text).join(" "),
        segments: segments.filter((segment) => segment.end > segment.start),
        language,
        duration: round(toSec - fromSec),
        ...(censored.length > 0 ? { censored } : {}),
    };
}

const REACTION_MARK = /\[[^\]]*(laugh|smích|smiech|chechot|applause|potlesk|cheer)[^\]]*\]/iu;

/** The seconds where a track marks laughter or applause, which the lines themselves do not keep. */
export function parseMarks(content: string): number[] {
    return parseJson3Events(content).flatMap((event) =>
        (event.segs ?? []).some((seg) => REACTION_MARK.test(seg.utf8)) ? [event.tStartMs / 1000] : []
    );
}

/** The captions near a range as timed words, on the recording's own clock; a line without word times is one word. */
export function spokenWords(
    lines: ReturnType<typeof parseJson3>,
    { fromSec, toSec }: { fromSec: number; toSec: number }
): Array<{ fromSec: number; toSec: number; text: string }> {
    return lines
        .filter((line) => line.endSec > fromSec - 15 && line.startSec < toSec + 20)
        .flatMap((line) =>
            line.words
                ? line.words.map((word) => ({ fromSec: word.start, toSec: word.end, text: word.word }))
                : [{ fromSec: line.startSec, toSec: line.endSec, text: line.text }]
        );
}
