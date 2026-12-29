import { z } from "zod";

/**
 * Cutting a movie by its transcript: words of a line, or every filler word ("ehm", "um"). A transcript line has a
 * start and an end; a provider that times words (`segments[].words`) gives each word its own time, and without one a
 * word's time is estimated from where its letters sit in the line (`estimated: true`), which is close for steady
 * speech and off by a few hundred ms for a pause inside the line.
 */

/**
 * The filler words per spoken language, in two levels: `sounds` are never words ("ehm"), `words` are fillers that are
 * also real words ("jako" is "as" in "stejně jako"), so cutting them is a choice. A caller passes its own list instead.
 * Measured on a 54-minute Czech meeting (2026-11-04): 24 sounds and 199 "jako"/"jakože".
 */
export type FillerLists = Record<string, { sounds: readonly string[]; words: readonly string[] }>;

/** The shipped lists. The meetings config (`languages.<code>.fillers`) starts from them and may replace each. */
export const FILLER_WORDS: FillerLists = {
    cs: { sounds: ["ehm", "hm", "hmm", "eh", "em", "ee", "éé", "mhm"], words: ["jako", "jakože"] },
    sk: { sounds: ["ehm", "hm", "hmm", "eh", "em", "ee", "éé", "mhm"], words: ["akože", "jako"] },
    en: { sounds: ["um", "uh", "uhm", "erm", "er", "hmm", "hm", "mhm"], words: ["like"] },
};

/** `sounds` (default) cuts only the non-words; `all` also the filler words. */
export const FILLER_LEVELS = ["sounds", "all"] as const;
export type FillerLevel = (typeof FILLER_LEVELS)[number];

const wordSchema = z
    .object({ start: z.number(), end: z.number() })
    .and(z.union([z.object({ word: z.string() }), z.object({ text: z.string() })]));

export const transcriptSegmentSchema = z.object({
    text: z.string(),
    start: z.number(),
    end: z.number(),
    words: z.array(wordSchema).optional(),
});
export type TranscriptSegment = z.infer<typeof transcriptSegmentSchema>;

export const transcriptFileSchema = z.object({ segments: z.array(transcriptSegmentSchema).default([]) });

export interface WordSpan {
    word: string;
    /** Source seconds. */
    start: number;
    end: number;
    estimated: boolean;
}

/**
 * A word as the lists compare it: lowercase, without the punctuation around it. An accent can be a letter of its own: macOS
 * takes the arguments of a command apart like that.
 */
export function foldWord(word: string): string {
    return word
        .normalize("NFC")
        .toLowerCase()
        .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/** Pairs of positions that hold the same word, the longest such run. */
export function sameWords(before: readonly string[], after: readonly string[]): Array<[number, number]> {
    const at = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));

    for (let i = before.length - 1; i >= 0; i--) {
        for (let j = after.length - 1; j >= 0; j--) {
            at[i][j] = before[i] === after[j] ? at[i + 1][j + 1] + 1 : Math.max(at[i + 1][j], at[i][j + 1]);
        }
    }

    const pairs: Array<[number, number]> = [];

    for (let i = 0, j = 0; i < before.length && j < after.length; ) {
        if (before[i] === after[j]) {
            pairs.push([i++, j++]);
        } else if (at[i + 1][j] >= at[i][j + 1]) {
            i++;
        } else {
            j++;
        }
    }

    return pairs;
}

/**
 * What a corrected line says in the place of each heard word: several words where more came, "" where the word before says
 * it all now ("na víc" became "navíc"), and null where the line leaves the word out, so that nobody reads it. The heard words
 * stay the ones that a cut is made with, because only they have a time.
 */
export function wordsNow(heard: readonly string[], text: string): Array<string | null> {
    const tokens = text.split(/\s+/u).filter(Boolean);
    const now = heard.map((): string | null => null);
    let [i, j] = [0, 0];

    for (const [oldAt, newAt] of [
        ...sameWords(heard.map(foldWord), tokens.map(foldWord)),
        [heard.length, tokens.length] as [number, number],
    ]) {
        const came = tokens.slice(j, newAt);
        const places = Math.max(1, oldAt - i);

        if (came.length > 0) {
            now.fill("", i, oldAt);
        }

        // New words between two that stayed go to the one before, or to the first word of the line.
        const first = oldAt > i ? i : Math.max(0, i - 1);

        for (const [index, token] of came.entries()) {
            const at = first + Math.min(index, places - 1);

            if (at < now.length) {
                now[at] = [now[at], token].filter(Boolean).join(" ");
            }
        }

        if (oldAt < heard.length) {
            now[oldAt] = [now[oldAt], tokens[newAt]].filter(Boolean).join(" ");
        }

        [i, j] = [oldAt + 1, newAt + 1];
    }

    return now;
}

/** The words of one line with their times. */
export function wordSpans(segment: TranscriptSegment): WordSpan[] {
    if (segment.words && segment.words.length > 0) {
        return segment.words.map((word) => ({
            word: "word" in word ? word.word : word.text,
            start: word.start,
            end: word.end,
            estimated: false,
        }));
    }

    const spans: WordSpan[] = [];
    const length = Math.max(1, segment.text.length);
    const seconds = segment.end - segment.start;

    for (const match of segment.text.matchAll(/\S+/g)) {
        const from = match.index ?? 0;
        spans.push({
            word: match[0],
            start: segment.start + (seconds * from) / length,
            end: segment.start + (seconds * (from + match[0].length)) / length,
            estimated: true,
        });
    }

    return spans;
}

export interface CutMatch {
    /** What is cut, as it reads in the line. */
    text: string;
    fromUs: number;
    toUs: number;
    /** The line the words are in, by its source start in seconds. */
    line: number;
    estimated: boolean;
}

function toMatch(spans: WordSpan[], segment: TranscriptSegment, padSec: number): CutMatch {
    const from = Math.max(segment.start, spans[0].start - padSec);
    const to = Math.min(segment.end, (spans.at(-1) as WordSpan).end + padSec);
    return {
        text: spans.map((span) => span.word).join(" "),
        fromUs: Math.round(from * 1_000_000),
        toUs: Math.round(to * 1_000_000),
        line: segment.start,
        estimated: spans.some((span) => span.estimated),
    };
}

/** The line spoken at `atSec`. A line can go on over the start of the next one, so the one that starts there wins. */
export function lineSpokenAt<T extends { start: number; end: number }>(
    segments: readonly T[],
    atSec: number
): T | undefined {
    return (
        segments.find((segment) => Math.abs(segment.start - atSec) <= 0.0005) ??
        segments.find((segment) => segment.start <= atSec && atSec < segment.end)
    );
}

/** The line spoken at `atSec` (or the nearest one that starts within 1 s of it). */
export function lineAt(segments: readonly TranscriptSegment[], atSec: number): TranscriptSegment | undefined {
    return lineSpokenAt(segments, atSec) ?? segments.find((segment) => Math.abs(segment.start - atSec) <= 1);
}

function assertPadMs(padMs: number | undefined): void {
    if (padMs !== undefined && !(Number.isFinite(padMs) && padMs >= 0)) {
        throw new RangeError(`padMs must be a finite, non-negative number of milliseconds, not ${padMs}`);
    }
}

/**
 * Where `words` (one or more words, in order) are said in the line at `atSec`: every place they occur, or with
 * `occurrence` only that one (1 is the first place in the line). `picked` (the words' start and end, source seconds,
 * as the editor's word picker showed them) names the place by its times instead, so a transcript that changed since
 * the pick still cuts the words that were picked, and a pick whose words are no longer there is refused.
 */
export function wordCuts(options: {
    segments: readonly TranscriptSegment[];
    atSec: number;
    words: string;
    occurrence?: number;
    picked?: { start: number; end: number };
    padMs?: number;
}): CutMatch[] {
    assertPadMs(options.padMs);

    const segment = lineAt(options.segments, options.atSec);

    if (!segment) {
        throw new RangeError(`nobody speaks at ${options.atSec} s; transcript() lists the lines`);
    }

    const wanted = options.words.split(/\s+/).map(foldWord).filter(Boolean);

    if (wanted.length === 0) {
        throw new RangeError("give the words to cut");
    }

    const spans = wordSpans(segment);
    const matches: CutMatch[] = [];
    const runs: WordSpan[][] = [];

    for (let index = 0; index + wanted.length <= spans.length; index++) {
        const run = spans.slice(index, index + wanted.length);

        if (run.every((span, at) => foldWord(span.word) === wanted[at])) {
            matches.push(toMatch(run, segment, (options.padMs ?? 40) / 1000));
            runs.push(run);
        }
    }

    if (matches.length === 0) {
        throw new RangeError(
            `the line at ${segment.start} s ("${segment.text.trim()}") does not say "${options.words}"`
        );
    }

    if (options.picked) {
        const { start, end } = options.picked;
        const at = runs.findIndex(
            (run) => Math.abs(run[0].start - start) <= 0.005 && Math.abs((run.at(-1) as WordSpan).end - end) <= 0.005
        );

        if (at < 0) {
            throw new RangeError(
                `the transcript changed since the words were picked: the line at ${segment.start} s no longer says "${options.words}" from ${start} s to ${end} s; pick them again`
            );
        }

        return [matches[at]];
    }

    if (options.occurrence === undefined) {
        return matches;
    }

    const picked = matches[options.occurrence - 1];

    if (!picked) {
        throw new RangeError(
            `the line at ${segment.start} s says "${options.words}" ${matches.length === 1 ? "once" : `${matches.length} times`}, so there is no place ${options.occurrence}`
        );
    }

    return [picked];
}

/**
 * The filler words to cut: your own `words`, else `language`'s list (absent: every language's) at `level`. `lists`
 * is where the lists come from: the shipped `FILLER_WORDS` unless the caller passes the config's.
 */
export function fillerList(options: {
    language?: string;
    words?: readonly string[];
    level?: FillerLevel;
    lists?: FillerLists;
}): string[] {
    if (options.words && options.words.length > 0) {
        return options.words.map(foldWord).filter(Boolean);
    }

    const level = options.level ?? "sounds";
    const lists = options.lists ?? FILLER_WORDS;
    const pick = (list: { sounds: readonly string[]; words: readonly string[] }) =>
        level === "all" ? [...list.sounds, ...list.words] : [...list.sounds];

    if (options.language !== undefined) {
        const list = lists[options.language];

        if (!list) {
            throw new RangeError(
                `no filler list for "${options.language}"; known: ${Object.keys(lists).join(", ")}, or pass words`
            );
        }

        return pick(list);
    }

    return [...new Set(Object.values(lists).flatMap(pick))];
}

/** Every filler word said in the transcript, each as its own cut (a run of fillers is one cut). */
export function fillerCuts(options: {
    segments: readonly TranscriptSegment[];
    fillers: readonly string[];
    padMs?: number;
}): CutMatch[] {
    assertPadMs(options.padMs);

    const fillers = new Set(options.fillers.map(foldWord));
    const padSec = (options.padMs ?? 40) / 1000;
    const matches: CutMatch[] = [];

    for (const segment of options.segments) {
        let run: WordSpan[] = [];

        for (const span of [...wordSpans(segment), undefined]) {
            if (span && fillers.has(foldWord(span.word))) {
                run.push(span);
                continue;
            }

            if (run.length > 0) {
                matches.push(toMatch(run, segment, padSec));
                run = [];
            }
        }
    }

    return matches;
}

/** The cuts as source ranges, overlapping or touching ones joined, latest first (the order cuts apply in). */
export function cutRanges(cuts: readonly CutMatch[]): Array<{ fromUs: number; toUs: number }> {
    const merged: Array<{ fromUs: number; toUs: number }> = [];

    for (const cut of [...cuts].sort((a, b) => a.fromUs - b.fromUs)) {
        const last = merged.at(-1);

        if (last && cut.fromUs <= last.toUs) {
            last.toUs = Math.max(last.toUs, cut.toUs);
        } else {
            merged.push({ fromUs: cut.fromUs, toUs: cut.toUs });
        }
    }

    return merged.reverse();
}
