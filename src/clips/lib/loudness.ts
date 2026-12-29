import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readVodPlayback } from "@app/video/clips/hls";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import type { Vod, VodPlayback } from "@app/video/clips/types";
import { downloadVodPart } from "@app/video/clips/vod";
import { discardParts } from "@app/video/stream/download";
import { twitchVodPlaylistUrl } from "@app/video/twitch/api";
import { CONTAINER_CLOCK_FILTER } from "@genesiscz/utils/audio/converter";
import { out } from "@genesiscz/utils/logger";
import { runVideoCommand, VideoCommandExitError } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "./json-file";

const SAMPLE_RATE = 8000;
const SILENCE_DB = -90;

export const loudnessSchema = z.object({
    version: z.literal(1),
    fromSec: z.number(),
    /** The level of each second from `fromSec`, in dB below full scale. */
    db: z.array(z.number()),
});
export type Loudness = z.infer<typeof loudnessSchema>;

/** The smallest sound of a VOD: Twitch's audio-only rendition, else the lowest video. */
export async function soundPlayback(vod: Vod, signal?: AbortSignal): Promise<VodPlayback> {
    const provider = CLIP_PROVIDERS[vod.provider];

    if (vod.provider === "twitch") {
        const url = `${await twitchVodPlaylistUrl(vod.id, signal)}&allow_audio_only=true`;

        try {
            return await readVodPlayback({
                masterUrl: url,
                quality: "audio_only",
                fetchText: provider.fetchPlaylist,
                signal,
            });
        } catch (error) {
            out.log.warn(`No audio-only copy of this VOD (${String(error)}); taking the lowest video`);
        }
    }

    return provider.vodPlayback({ vod, quality: "worst", signal });
}

/** The saved levels of a range, cut from any saved file that covers it. */
export function savedLevels(cacheDir: string, fromSec: number, toSec: number): Loudness | null {
    for (const name of existsSync(cacheDir) ? readdirSync(cacheDir) : []) {
        const range = /^loudness-(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\.json$/.exec(name);

        if (!range || Number(range[1]) > fromSec || Number(range[2]) < toSec) {
            continue;
        }

        const saved = readJsonFile(join(cacheDir, name), loudnessSchema);

        if (!saved) {
            continue;
        }

        const start = fromSec - saved.fromSec;
        const isSameRange = Number(range[1]) === fromSec && Number(range[2]) === toSec;
        // The file of this very range is all that the source had. Another one has to hold the asked seconds, on whole
        // seconds; the sound can end a second before the length that the video names.
        const holds = Number.isInteger(start) && saved.db.length >= start + (toSec - fromSec) - 1;

        if (isSameRange || holds) {
            return { version: 1, fromSec, db: saved.db.slice(start, start + toSec - fromSec) };
        }
    }

    return null;
}

/** Reads the level of every second of the range, once; later calls read the saved numbers. */
export async function readVodLoudness({
    vod,
    fromSec,
    toSec,
    cacheDir,
    signal,
}: {
    vod: Vod;
    fromSec: number;
    toSec: number;
    cacheDir: string;
    signal?: AbortSignal;
}): Promise<Loudness> {
    const path = join(cacheDir, `loudness-${fromSec}-${toSec}.json`);
    const saved = savedLevels(cacheDir, fromSec, toSec);

    if (saved) {
        return saved;
    }

    const audioDir = join(cacheDir, "audio");
    mkdirSync(audioDir, { recursive: true });
    const playback = await soundPlayback(vod, signal);
    out.log.info(`Loading the sound of the recording (${playback.variantName}) to measure its level`);
    const part = await downloadVodPart({
        vod,
        playback,
        fromSec,
        toSec: Math.min(toSec, playback.durationSec),
        outDir: audioDir,
        force: false,
        fetchPlaylist: CLIP_PROVIDERS[vod.provider].fetchPlaylist,
        jobs: 8,
        signal,
    });
    const db = await levelsPerSecond(part.output, signal);
    const result = writeJsonFile(path, loudnessSchema, { version: 1, fromSec, db });
    discardParts(audioDir);
    return result;
}

/** RMS of each second of a media file's sound, in dB below full scale. */
export function levelsPerSecond(path: string, signal?: AbortSignal): Promise<number[]> {
    return soundLevels({ path, windowSec: 1, signal });
}

/**
 * RMS of each window of a media file's sound, in dB below full scale; a movie without sound has no levels. A part that is
 * missing in the file is silence, so a window stands at its second of the movie.
 */
export async function soundLevels({
    path,
    windowSec,
    signal,
}: {
    path: string;
    windowSec: number;
    signal?: AbortSignal;
}): Promise<number[]> {
    const window = Math.round(SAMPLE_RATE * windowSec);
    const levels: number[] = [];
    let sum = 0;
    let count = 0;
    let carry: number | null = null;

    const close = () => {
        const rms = Math.sqrt(sum / Math.max(1, count)) / 32768;
        levels.push(rms > 0 ? Math.max(SILENCE_DB, Math.round(200 * Math.log10(rms)) / 10) : SILENCE_DB);
        sum = 0;
        count = 0;
    };

    const decoding = runVideoCommand({
        command: [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-i",
            path,
            "-vn",
            "-af",
            CONTAINER_CLOCK_FILTER,
            "-ac",
            "1",
            "-ar",
            String(SAMPLE_RATE),
            "-f",
            "s16le",
            "-",
        ],
        signal,
        timeoutMs: 30 * 60_000,
        onStdout: (chunk) => {
            let at = 0;
            const add = (value: number) => {
                const sample = value > 32767 ? value - 65536 : value;
                sum += sample * sample;
                count++;

                if (count === window) {
                    close();
                }
            };

            if (carry !== null && chunk.length > 0) {
                add(carry | (chunk[0] << 8));
                carry = null;
                at = 1;
            }

            for (; at + 1 < chunk.length; at += 2) {
                add(chunk[at] | (chunk[at + 1] << 8));
            }

            if (at < chunk.length) {
                carry = chunk[at];
            }
        },
    });

    try {
        await decoding;
    } catch (error) {
        // With the picture left out, a movie without sound has nothing that ffmpeg could write.
        if (error instanceof VideoCommandExitError && error.message.includes("does not contain any stream")) {
            return [];
        }

        throw error;
    }

    if (count > window / 2) {
        close();
    }

    return levels;
}

const QUIET_DB = -50;
const LOUD_DB = -8;

/** Levels as a hill for the eye: at most so many bars, each the loudest of its part, 0..1. */
export function loudHill(db: readonly number[], most: number): number[] {
    const bars = Math.min(most, db.length);
    return Array.from({ length: bars }, (_, bar) => {
        const part = db.slice(Math.floor((bar * db.length) / bars), Math.ceil(((bar + 1) * db.length) / bars));
        const share = (Math.max(...part) - QUIET_DB) / (LOUD_DB - QUIET_DB);
        return Math.round(Math.min(1, Math.max(0, share)) * 100) / 100;
    });
}

/** How loud a movie is for a person over its whole length (LUFS), and its highest peak. Null: it has no sound. */
export async function movieLoudness(
    movie: string,
    signal?: AbortSignal
): Promise<{ lufs: number; peakDb: number } | null> {
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    await runVideoCommand({
        command: [
            ..."ffmpeg -v error -nostdin -i".split(" "),
            movie,
            ..."-af ebur128=peak=true:metadata=1,ametadata=print:file=- -f null /dev/null".split(" "),
        ],
        signal,
        onStdout: (chunk) => {
            chunks.push(decoder.decode(chunk, { stream: true }));
        },
    });
    const text = chunks.join("");
    const lufs = [...text.matchAll(/lavfi\.r128\.I=(-?[\d.]+)/g)].at(-1)?.[1];
    const peaks = [...text.matchAll(/lavfi\.r128\.true_peaks_ch\d+=(-?[\d.]+|-inf)/g)].map((match) => Number(match[1]));
    const peak = Math.max(...peaks.filter(Number.isFinite), 0.000_01);
    return lufs === undefined
        ? null
        : { lufs: Math.round(Number(lufs) * 10) / 10, peakDb: Math.round(2000 * Math.log10(peak)) / 100 };
}
