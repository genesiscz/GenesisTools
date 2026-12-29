import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { logger, out } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { writeJsonFile } from "./json-file";
import { loudnessSchema, savedLevels, soundLevels } from "./loudness";
import { clipsDir } from "./paths";

/** Longer than this the sound is no cheap download: YouTube gives four hours in two to five minutes, and the words come in five seconds. */
const CHEAP_SEC = 90 * 60;

/** The level of each second of a video's smallest sound, or of one part of it. */
export async function youtubeSoundLevels({
    url,
    fromSec,
    toSec,
    windowSec = 1,
    signal,
}: {
    url: string;
    fromSec?: number;
    toSec?: number;
    windowSec?: number;
    signal?: AbortSignal;
}): Promise<number[]> {
    const base = clipsDir("sound");
    const part = fromSec !== undefined && toSec !== undefined ? ["--download-sections", `*${fromSec}-${toSec}`] : [];
    mkdirSync(base, { recursive: true });
    // A directory of its own: a second call, or a file that a killed one left, is never read for this one.
    const dir = mkdtempSync(join(base, "youtube-"));

    try {
        const path = join(dir, "sound.m4a");
        await runVideoCommand({
            command: ["yt-dlp", "--no-warnings", "--no-playlist", "-f", "worstaudio/worst", ...part, "-o", path, url],
            signal,
            timeoutMs: 30 * 60_000,
        });
        return await soundLevels({ path, windowSec, signal });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * The level of each second of a whole video, loaded once and saved beside its captions. Null: it is too long, or it cannot
 * be loaded.
 */
export async function savedYoutubeLoudness({
    url,
    dir,
    durationSec,
    signal,
}: {
    url: string;
    dir: string;
    durationSec: number;
    signal?: AbortSignal;
}): Promise<readonly number[] | null> {
    const seconds = Math.floor(durationSec);
    // A video names its length a second longer or shorter than its sound is.
    const saved = savedLevels(dir, 0, seconds);

    if (saved) {
        return saved.db;
    }

    if (durationSec > CHEAP_SEC) {
        return null;
    }

    try {
        out.log.info("Loading the sound of the video to measure its level");
        const db = await youtubeSoundLevels({ url, signal });
        writeJsonFile(join(dir, `loudness-0-${seconds}.json`), loudnessSchema, { version: 1, fromSec: 0, db });
        return db;
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, url }, "[clips] no sound of the video");
        return null;
    }
}
