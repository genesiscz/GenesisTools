import { randomUUID } from "node:crypto";
import { existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { pcm16 } from "@genesiscz/utils/audio/wav";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import type { PreservedSourceAudio } from "@genesiscz/utils/meetings/record";
import { AUDIO_FOLDER, pieceSpan, type SoundTrack } from "../sound";
import { SPEECH_RATE } from "./listen";
import { TrackSound } from "./track-sound";

const FILE_NAME = "two-channels-";

/** The channel order of a file that `writeTwoChannels` wrote; undefined for every other sound. */
export function writtenLayoutOf(path: string | undefined): "left-mic" | undefined {
    return path && basename(path).startsWith(FILE_NAME) ? "left-mic" : undefined;
}

/** One write to the encoder holds this much sound. */
const BLOCK_SEC = 60;
/** A stalled encoder ends here: this long, and a quarter of a second for every second of sound. */
const DEADLINE_MS = 5 * 60_000;
const DEADLINE_MS_PER_SEC = 250;

/**
 * Our two tracks as one file on the transcript clock, the microphone left and the call right: the shape in which the
 * engine separates voices, measures echo and cuts samples, so a recording of ours gets the same analysis as one of a
 * provider. It is in `audio/`, because it is a copy of the recorded sound and has to go when the retention removes that.
 */
export async function writeTwoChannels(options: {
    folder: string;
    sourceMeetingId: string;
    tracks: readonly SoundTrack[];
    signal?: AbortSignal;
    /** Tests pass a stalled encoder and a short deadline. */
    encoder?: string[];
    deadlineMs?: number;
}): Promise<PreservedSourceAudio> {
    const { folder, tracks, signal } = options;

    if (!Bun.which("ffmpeg")) {
        throw new Error("ffmpeg is not installed (brew install ffmpeg), and the voices of the recording need it.");
    }

    const own = tracks.filter((track) => track.from.kind === "recorder");
    const channels = (["mic-raw", "system"] as const).map(
        (kind) => new TrackSound(own.find((track) => track.kind === kind)?.pieces ?? [], signal)
    );
    const endSec = Math.max(0, ...own.flatMap((track) => track.pieces.map((piece) => pieceSpan(piece).toSec)));
    const pending = join(folder, AUDIO_FOLDER, `.${FILE_NAME}${randomUUID()}.ogg`);
    const input = ["-f", "s16le", "-ar", String(SPEECH_RATE), "-ac", "2", "-i", "pipe:0"];
    const child = Bun.spawn(
        options.encoder ?? [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-nostats",
            ...input,
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
            pending,
        ],
        { stdin: "pipe", stdout: "ignore", stderr: "pipe", ...(signal ? { signal } : {}) }
    );
    const problems = new Response(child.stderr).text();
    // One deadline from the first write to the end of the encoder. The kill ends a pending flush too.
    const deadlineMs = options.deadlineMs ?? DEADLINE_MS + endSec * DEADLINE_MS_PER_SEC;
    let expired = false;
    const timer = setTimeout(() => {
        expired = true;
        child.kill("SIGKILL");
    }, deadlineMs);
    const inTime = () => {
        if (expired) {
            throw new Error(`ffmpeg did not write the two channels within ${Math.round(deadlineMs / 1000)} s.`);
        }
    };

    try {
        for (let fromSec = 0; fromSec < endSec; fromSec += BLOCK_SEC) {
            signal?.throwIfAborted();
            const toSec = Math.min(endSec, fromSec + BLOCK_SEC);
            const block = pcm16(await Promise.all(channels.map((channel) => channel.samples(fromSec, toSec))));
            inTime();
            child.stdin.write(block);
            await child.stdin.flush();
        }

        await child.stdin.end();
        const code = await child.exited;
        signal?.throwIfAborted();
        inTime();

        if (code !== 0) {
            throw new Error(
                `ffmpeg could not write the two channels (exit ${code}): ${(await problems).slice(0, 400)}`
            );
        }

        const sha256 = await sha256FileAsync(pending);
        const path = join(folder, AUDIO_FOLDER, `${FILE_NAME}${sha256.slice(0, 16)}.ogg`);
        renameSync(pending, path);
        const savedAt = new Date().toISOString();
        return { sourceMeetingId: options.sourceMeetingId, path, sha256, bytes: statSync(path).size, savedAt };
    } catch (error) {
        // A write into the killed encoder fails with a broken pipe; the deadline is the reason.
        inTime();
        throw error;
    } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");

        if (existsSync(pending)) {
            unlinkSync(pending);
        }
    }
}
