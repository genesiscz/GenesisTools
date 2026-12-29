import { nextGreater } from "@genesiscz/utils/array";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { readJsonFile } from "./json-file";
import { transcriptPathFor } from "./paths";
import { foldChat } from "./words";

/** What the local speech model writes: a line that it lost the thread of has no start or no end. */
const heardLineSchema = z
    .object({ text: z.string(), start: z.number().nullable(), end: z.number().nullable() })
    .passthrough();
const heardSchema = z.object({ segments: z.array(heardLineSchema).default([]) }).passthrough();
type HeardLine = z.infer<typeof heardLineSchema>;

export interface SpokenLine {
    text: string;
    start: number;
    end: number;
}

/** Slow speech. A line without an end gets this much time for each word. */
const WORD_SEC = 0.5;
const LOOP_LINES = 3;
const LOOP_WORDS = 8;
/** In a loop the model says the same few words again and again. Real speech repeats itself less. */
const LEAST_NEW_WORDS = 0.6;
const NO_VOWEL = /^[^aeiouyáéěíóúůýäôö]+$/iu;
/** A letter of another script. The vowels above are Latin ones and say nothing about such a word. */
const OTHER_SCRIPT = /[^\p{Script=Latin}\p{N}\p{M}]/u;
const isNoise = (word: string) => NO_VOWEL.test(word) && !OTHER_SCRIPT.test(word);

const wordsOf = (text: string) =>
    foldChat(text)
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);

/** Two short lines that start alike: "Konec." and "Koneco." */
function isEcho(a: HeardLine, b: HeardLine): boolean {
    const [first, ...more] = wordsOf(a.text);
    const [second, ...others] = wordsOf(b.text);
    return Boolean(first && second && more.length < 2 && others.length < 2 && first.slice(0, 4) === second.slice(0, 4));
}

function isLoop(text: string): boolean {
    const words = wordsOf(text);
    return words.length >= LOOP_WORDS && new Set(words).size / words.length < LEAST_NEW_WORDS;
}

/** Lines in a row that echo each other are one loop, and none of them was said. */
function withoutEchoes(lines: readonly HeardLine[]): HeardLine[] {
    const kept: HeardLine[] = [];

    for (let i = 0; i < lines.length; ) {
        let last = i;

        while (last + 1 < lines.length && isEcho(lines[last], lines[last + 1])) {
            last++;
        }

        if (last - i + 1 < LOOP_LINES) {
            kept.push(...lines.slice(i, last + 1));
        }

        i = last + 1;
    }

    return kept;
}

/**
 * The lines of a transcription that can have been said. On shouting and music the model loops, writes noises, and
 * loses its times; such a line on screen is an invented word.
 */
export function heardLines(lines: readonly HeardLine[], durationSec: number): SpokenLine[] {
    const said = withoutEchoes(lines).filter(({ text }) => {
        const words = wordsOf(text);
        return words.length > 0 && !words.every(isNoise) && !isLoop(text);
    });
    const nexts = nextGreater(said.map(({ start }) => start));
    return said.flatMap(({ text, start, end }, index) => {
        if (start === null || start >= durationSec) {
            return [];
        }

        const next = nexts[index];
        const guess = start + Math.max(1, wordsOf(text).length * WORD_SEC);
        const until = Math.min(end !== null && end > start ? end : guess, next ?? durationSec, durationSec);
        return [{ text: text.trim(), start, end: until }];
    });
}

/** Whether a model on this Mac heard the words. Captions of the site are read by many people; these by nobody yet. */
export function isHeard(movie: string): boolean {
    return readJsonFile(transcriptPathFor(movie), z.object({ heard: z.boolean().optional() }))?.heard === true;
}

/** Cleans the transcript that a local model just wrote beside a movie. Answers how many lines are left. */
export function cleanTranscript(movie: string, durationSec: number): number {
    const path = transcriptPathFor(movie);
    const heard = readJsonFile(path, heardSchema);

    if (!heard) {
        return 0;
    }

    const segments = heardLines(heard.segments, durationSec);
    const text = segments.map((line) => line.text).join(" ");
    atomicWriteFileSync(path, `${SafeJSON.stringify({ ...heard, heard: true, text, segments }, null, 2)}\n`);
    return segments.length;
}

/** A transcript that `tools transcribe` wrote by hand can hold lines without a time, and then nothing reads it. */
export function repairTranscript(movie: string, durationSec: number): void {
    const lines = readJsonFile(transcriptPathFor(movie), heardSchema)?.segments ?? [];

    if (lines.some((line) => line.start === null || line.end === null)) {
        cleanTranscript(movie, durationSec);
    }
}
