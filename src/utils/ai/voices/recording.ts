import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pcm16, samplesOfWav, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { RecordingLimits } from "./types";

export const RECORDING_RATE = 44_100;
/** The shortest speech that a voice of this Mac is learned from. */
export const SPEECH_AT_LEAST_SEC = 5;
const LIMITS: RecordingLimits = { min: SPEECH_AT_LEAST_SEC, max: 30, best: "15 to 30 s" };
/** A recording that starts later than this is refused as one with nobody speaking. */
const READ_AT_MOST_SEC = 600;
const READ_TIMEOUT_MS = 120_000;
/** Of 16-bit samples, with room for the header. A longer file is not read into the memory. */
const WAV_AT_MOST_BYTES = READ_AT_MOST_SEC * RECORDING_RATE * 2 + 1024;
/** What is quieter than this, against the loudest moment, is no speech. */
const SILENT_SHARE = 0.012;
const KEEP_SEC = 0.05;

export interface PreparedRecording {
    /** A WAV file: mono, 16 bit, from the first speech on, cut at the longest length of the limits. */
    path: string;
    seconds: number;
    /** Of the file that was given, not of the prepared one. */
    sha256: string;
    originalSeconds: number;
}

/** Of the whole file, which can be a video of an hour, so it ends at a stop and at a deadline. */
async function sha256Of(path: string, signal?: AbortSignal): Promise<string> {
    const hash = createHash("sha256");
    const late = AbortSignal.timeout(READ_TIMEOUT_MS);
    const stop = signal ? AbortSignal.any([signal, late]) : late;

    try {
        for await (const chunk of createReadStream(path, { signal: stop })) {
            hash.update(chunk);
        }
    } catch (error) {
        stop.throwIfAborted();
        throw error;
    }

    stop.throwIfAborted();
    return hash.digest("hex");
}

/** A file in the form that we write needs no other program. ffmpeg reads every other one. */
async function samplesOf({ path, into, signal }: { path: string; into: string; signal?: AbortSignal }) {
    const mayBeReady = extname(path).toLowerCase() === ".wav" && statSync(path).size <= WAV_AT_MOST_BYTES;
    const ready = mayBeReady ? samplesOfWav(readFileSync(path), RECORDING_RATE) : null;

    if (ready) {
        return ready;
    }

    const raw = join(into, "decoded.f32");
    const rate = String(RECORDING_RATE);
    const input = ["-nostdin", "-v", "error", "-y", "-i", path, "-vn", "-ac", "1", "-ar", rate];

    try {
        await runVideoCommand({
            command: ["ffmpeg", ...input, "-t", String(READ_AT_MOST_SEC), "-f", "f32le", raw],
            timeoutMs: READ_TIMEOUT_MS,
            signal,
        });
    } catch (error) {
        signal?.throwIfAborted();
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`This recording cannot be read: ${why.trim().slice(-300)}`, { cause: error });
    }

    // A copy, because the buffer of a read is not aligned for float values.
    return new Float32Array(new Uint8Array(readFileSync(raw)).buffer);
}

/** Reads any file that ffmpeg reads. Nothing is transcribed. */
export async function prepareRecording({
    path,
    into,
    limits = LIMITS,
    signal,
}: {
    path: string;
    into: string;
    limits?: RecordingLimits;
    signal?: AbortSignal;
}): Promise<PreparedRecording> {
    if (!existsSync(path)) {
        throw new Error(`There is no recording at ${path}`);
    }

    const samples = await samplesOf({ path, into, signal });
    const loudest = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    const speaks = (value: number) => Math.abs(value) > loudest * SILENT_SHARE;
    const first = samples.findIndex(speaks);

    if (loudest === 0 || first < 0) {
        throw new Error("Nobody speaks in this recording");
    }

    const from = Math.max(0, first - Math.round(KEEP_SEC * RECORDING_RATE));
    const last = Math.min(samples.length, samples.findLastIndex(speaks) + Math.round(KEEP_SEC * RECORDING_RATE));
    const to = Math.min(last, from + limits.max * RECORDING_RATE);
    const seconds = (to - from) / RECORDING_RATE;

    if (seconds < limits.min) {
        throw new Error(
            `This recording has ${seconds.toFixed(1)} s of speech. A voice needs at least ${limits.min} s, and ${limits.best} is best.`
        );
    }

    const out = join(into, "voice.wav");
    writeFileSync(out, wavOfPcm16(pcm16([samples.subarray(from, to)]), RECORDING_RATE), { mode: 0o600 });
    const sha256 = await sha256Of(path, signal);
    return { path: out, seconds, sha256, originalSeconds: samples.length / RECORDING_RATE };
}
