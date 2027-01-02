import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { samplesOf, stretches } from "@app/clips/lib/word-sound";
import { hearWords, type RoughWord, speechShape, WORD_TIMES_RATE } from "@genesiscz/utils/audio/word-times";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { transcriptCachePath } from "@genesiscz/utils/recording-editor/project";
import { transcriptFileSchema, wordSpans } from "@genesiscz/utils/recording-editor/transcript-cuts";
import type { SaidWord } from "@genesiscz/utils/video/measure/detector";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import type { Sensor } from "./types";

/** So far around a stretch of spread words their sound is searched. */
const AROUND_SEC = 0.5;

/** The transcript that a person named, else the one that the recorder and the editor keep beside the movie. */
export function transcriptOf(movie: string, named: string | null): string | null {
    const path = named ? resolve(named) : transcriptCachePath(movie);
    return existsSync(path) ? path : null;
}

async function wordsIn(path: string): Promise<RoughWord[]> {
    const { segments } = transcriptFileSchema.parse(SafeJSON.parse(await Bun.file(path).text(), { strict: true }));
    return segments.flatMap(wordSpans).map(({ word, start, end, estimated }) => ({
        text: word,
        fromSec: start,
        toSec: end,
        estimated,
    }));
}

/** Words whose time was only spread over a sentence get it from the sound; those it does not find stay estimated. */
async function heardWhereSpread(movie: string, words: RoughWord[], signal?: AbortSignal): Promise<RoughWord[]> {
    const spread = words.filter((word) => word.estimated);

    if (spread.length === 0) {
        return words;
    }

    let samples: Float32Array;

    try {
        samples = await samplesOf(movie, signal);
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, movie }, "[measure] the sound could not be read; the word times stay estimated");
        return words;
    }

    const heard = new Map<RoughWord, RoughWord>();

    for (const part of stretches(spread)) {
        const from = Math.max(0, part[0].fromSec - AROUND_SEC);
        const to = part[part.length - 1].toSec + AROUND_SEC;
        const sound = samples.subarray(Math.round(from * WORD_TIMES_RATE), Math.round(to * WORD_TIMES_RATE));

        if (sound.length === 0) {
            continue;
        }

        hearWords(speechShape(sound), part, from)?.forEach((times, index) => {
            heard.set(part[index], { text: part[index].text, ...times, estimated: false });
        });
    }

    return words.map((word) => heard.get(word) ?? word);
}

export const wordsSensor: Sensor = {
    id: "words",
    version: 1,
    key: ({ wordsFile }) => (wordsFile ? `${wordsFile}|${movieMark(wordsFile)}` : ""),
    guess: { workPerMinute: 2 },
    async ready({ movie, ask }) {
        if (ask.wordsFile && existsSync(ask.wordsFile)) {
            return { ready: true };
        }

        const beside = transcriptCachePath(movie);
        return {
            ready: false,
            because: ask.wordsFile ? `${ask.wordsFile} is not there` : "there is no transcript",
            // Never started from here: a transcription is a person's decision.
            command: `tools transcribe "${movie}" --format json -o "${beside}"`,
        };
    },
    async run({ movie, ask, signal }) {
        if (!ask.wordsFile) {
            throw new Error("there is no transcript");
        }

        const words = await heardWhereSpread(movie, await wordsIn(ask.wordsFile), signal);
        const { fromSec, toSec } = ask.range;
        return {
            clock: null,
            channels: [],
            words: words
                .filter((word) => word.toSec > fromSec && word.fromSec < toSec)
                .map((word): SaidWord => ({ ...word, speaker: null })),
        };
    },
};
