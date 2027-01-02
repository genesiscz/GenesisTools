import { existsSync } from "node:fs";
import { CONTAINER_CLOCK_FILTER } from "@genesiscz/utils/audio/converter";
import { hearWords, type RoughWord, speechShape, WORD_TIMES_RATE } from "@genesiscz/utils/audio/word-times";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { FactOf } from "./facts";
import { isVoiceOutdated, voicePathFor } from "./voice";

/**
 * The times of the words, corrected by the sound. A site times its captions roughly, and a line without word times is
 * only spread by its letters, so a word would light up long before or after it is said.
 */

type Word = FactOf<"word">;

/** So much sound is searched at once, and so far around the words of a stretch. */
const STRETCH_SEC = 14;
const AROUND_SEC = { timed: 0.35, estimated: 0.5 };
/** Between two words this far apart nothing holds them together. */
const PAUSE_SEC = 1.2;

/** The sound of a movie at its own seconds: a part that is missing in the file is silence. */
export async function samplesOf(path: string, signal?: AbortSignal): Promise<Float32Array> {
    const chunks: Uint8Array[] = [];
    await runVideoCommand({
        command: [
            ...["ffmpeg", "-v", "error", "-nostdin", "-threads", "2", "-i", path, "-vn"],
            ...["-af", CONTAINER_CLOCK_FILTER, "-ac", "1"],
            ...["-ar", String(WORD_TIMES_RATE), "-f", "f32le", "-"],
        ],
        signal,
        timeoutMs: 10 * 60_000,
        onStdout: (chunk) => {
            chunks.push(chunk.slice());
        },
    });
    const all = Buffer.concat(chunks);
    return new Float32Array(all.buffer.slice(all.byteOffset, all.byteOffset + all.length - (all.length % 4)));
}

/** Words that are looked for together: a few seconds, and never over a long pause. */
export function stretches<W extends RoughWord>(words: readonly W[]): W[][] {
    const parts: W[][] = [];

    for (const word of words) {
        const part = parts.at(-1);
        const last = part?.at(-1);
        const together =
            part &&
            last &&
            word.toSec - part[0].fromSec <= STRETCH_SEC &&
            word.fromSec - last.toSec <= PAUSE_SEC &&
            word.estimated === last.estimated;

        if (together) {
            part.push(word);
        } else {
            parts.push([word]);
        }
    }

    return parts;
}

/** The words of a sound with their corrected times. A stretch in which nothing fits keeps the times that it had. */
export function correctTimes(words: readonly Word[], samples: Float32Array, durationSec: number): Word[] {
    const parts = stretches([...words].sort((a, b) => a.fromSec - b.fromSec));
    return parts.flatMap((part, index) => {
        const around = AROUND_SEC[part[0].estimated ? "estimated" : "timed"];
        const before = parts[index - 1]?.at(-1)?.toSec ?? 0;
        const after = parts[index + 1]?.[0].fromSec ?? durationSec;
        const from = Math.max(0, Math.min(part[0].fromSec, Math.max(part[0].fromSec - around, before)));
        const last = part[part.length - 1].toSec;
        const to = Math.min(durationSec, Math.max(last, Math.min(last + around, after)));
        const sound = samples.subarray(Math.round(from * WORD_TIMES_RATE), Math.round(to * WORD_TIMES_RATE));
        const heard = hearWords(speechShape(sound), part, from);

        if (!heard) {
            return part;
        }

        return part.map((word, at): Word => {
            const fromSec = Math.round(heard[at].fromSec * 1000) / 1000;
            return {
                ...word,
                fromSec,
                toSec: Math.max(fromSec + 0.03, Math.round(heard[at].toSec * 1000) / 1000),
                estimated: false,
            };
        });
    });
}

/** The voice alone says it best, and the scan may have written it beside the movie. */
export async function hearWordTimes({
    movie,
    words,
    durationSec,
    signal,
}: {
    movie: string;
    words: readonly Word[];
    durationSec: number;
    signal?: AbortSignal;
}): Promise<Word[]> {
    if (words.length === 0) {
        return [];
    }

    const voice = voicePathFor(movie);

    try {
        const samples = await samplesOf(existsSync(voice) && !isVoiceOutdated(movie) ? voice : movie, signal);
        return samples.length === 0 ? [...words] : correctTimes(words, samples, durationSec);
    } catch (error) {
        if (signal?.aborted) {
            throw error;
        }

        // Rough times are better than no captions.
        logger.warn({ error, movie }, "[clips] the sound could not correct the times of the words");
        return [...words];
    }
}
