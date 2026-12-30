import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";

export const RECORDING_RATE = 44_100;
export const RECORDING_MIN_SEC = 5;
export const RECORDING_MAX_SEC = 30;
/** A recording that starts later than this is refused as one with nobody speaking. */
const READ_AT_MOST_SEC = 600;
/** What is quieter than this, against the loudest moment, is no speech. */
const SILENT_SHARE = 0.012;
const KEEP_SEC = 0.05;

export interface PreparedRecording {
    /** A WAV file: mono, 16 bit, from the first speech on, at most 30 s. */
    path: string;
    seconds: number;
    /** Of the file that was given, not of the prepared one. */
    sha256: string;
    originalSeconds: number;
}

async function sha256Of(path: string): Promise<string> {
    const hash = createHash("sha256");

    for await (const chunk of createReadStream(path)) {
        hash.update(chunk);
    }

    return hash.digest("hex");
}

/** Reads any file that ffmpeg reads. Nothing is transcribed. */
export async function prepareRecording({
    path,
    into,
    signal,
}: {
    path: string;
    into: string;
    signal?: AbortSignal;
}): Promise<PreparedRecording> {
    if (!existsSync(path)) {
        throw new Error(`There is no recording at ${path}`);
    }

    const raw = join(into, "decoded.f32");
    const decoded = await boundedCommand({
        command: [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-i",
            path,
            "-vn",
            "-ac",
            "1",
            "-ar",
            String(RECORDING_RATE),
            "-t",
            String(READ_AT_MOST_SEC),
            "-f",
            "f32le",
            raw,
        ],
        timeoutMs: 120_000,
        signal,
    });

    if (decoded.status !== 0) {
        throw new Error(
            `This recording cannot be read: ${(decoded.error?.message ?? decoded.stderr).trim().slice(-300)}`
        );
    }

    // A copy, because the buffer of a read is not aligned for float values.
    const samples = new Float32Array(new Uint8Array(readFileSync(raw)).buffer);
    const loudest = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    const speaks = (value: number) => Math.abs(value) > loudest * SILENT_SHARE;
    const first = samples.findIndex(speaks);

    if (loudest === 0 || first < 0) {
        throw new Error("Nobody speaks in this recording");
    }

    const from = Math.max(0, first - Math.round(KEEP_SEC * RECORDING_RATE));
    const last = Math.min(samples.length, samples.findLastIndex(speaks) + Math.round(KEEP_SEC * RECORDING_RATE));
    const to = Math.min(last, from + RECORDING_MAX_SEC * RECORDING_RATE);
    const seconds = (to - from) / RECORDING_RATE;

    if (seconds < RECORDING_MIN_SEC) {
        throw new Error(
            `This recording has ${seconds.toFixed(1)} s of speech. A voice needs at least ${RECORDING_MIN_SEC} s, and 15 to ${RECORDING_MAX_SEC} s is best.`
        );
    }

    const out = join(into, "voice.wav");
    writeFileSync(out, wavOfPcm16(pcm16([samples.subarray(from, to)]), RECORDING_RATE), { mode: 0o600 });
    return { path: out, seconds, sha256: await sha256Of(path), originalSeconds: samples.length / RECORDING_RATE };
}
