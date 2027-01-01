import { appendFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { wavHeader } from "@genesiscz/utils/audio/wav";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { joinMovie } from "../studio/encode";

const RATE = 48_000;
const CHANNELS = 2;
const SAMPLE_BYTES = 2 * CHANNELS;
/** Two clips cut a wave at any height, and that jump is a click. This is too short to be heard as a pause. */
const EDGE_SEC = 0.008;
const COPY_MS = 20 * 60_000;
/** How many parts have their sound read at the same time. */
const DECODES_AT_ONCE = 6;

export interface JoinPart {
    path: string;
    frames: number;
    hasSound: boolean;
}

/** The sound of a part, exactly as long as its picture, so that no part moves the sound of the ones behind it. */
async function soundOf({ path, frames, hasSound }: JoinPart, fps: number, signal: AbortSignal): Promise<Buffer> {
    const length = Math.round((frames * RATE) / fps) * SAMPLE_BYTES;
    const chunks: Uint8Array[] = [];

    if (!hasSound) {
        return Buffer.alloc(length);
    }

    await runVideoCommand({
        command: [
            ...["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-map", "0:a:0"],
            // The first sample belongs to second 0 of the picture, also when the file says that its sound starts later.
            ...["-af", `aresample=${RATE}:async=1:first_pts=0`, "-ac", String(CHANNELS), "-f", "s16le", "-"],
        ],
        signal,
        onStdout: (chunk) => {
            chunks.push(chunk.slice());
        },
    });
    const sound = Buffer.alloc(length);
    Buffer.concat(chunks).copy(sound, 0, 0, length);
    return sound;
}

/** Lets the sound start from nothing and end in nothing. */
export function softEdges(sound: Buffer, samples = Math.round(EDGE_SEC * RATE)): Buffer {
    const last = sound.length / SAMPLE_BYTES - 1;
    const edge = Math.min(samples, Math.floor((last + 1) / 2));

    for (let index = 0; index < edge; index++) {
        const gain = Math.sin(((index + 0.5) / edge) * (Math.PI / 2)) ** 2;

        for (const at of [index, last - index]) {
            for (let channel = 0; channel < CHANNELS; channel++) {
                const byte = at * SAMPLE_BYTES + channel * 2;
                sound.writeInt16LE(Math.round(sound.readInt16LE(byte) * gain), byte);
            }
        }
    }

    return sound;
}

/**
 * Puts the parts one after the other. The pictures are copied and not encoded again; the sound is joined sample by
 * sample and encoded once, because joined AAC files have a hole of some milliseconds at every join.
 */
export async function joinParts({
    parts,
    fps,
    path,
    signal,
    before,
}: {
    parts: readonly JoinPart[];
    fps: number;
    path: string;
    signal: AbortSignal;
    /** Hears of the whole new movie a moment before it takes the place of the old one. */
    before?: (part: string) => Promise<void>;
}): Promise<void> {
    const sound = `${path}.join.wav`;
    const list = `${path}.join.txt`;
    const frames = parts.reduce((sum, part) => sum + part.frames, 0);
    const bytes = parts.reduce((sum, part) => sum + Math.round((part.frames * RATE) / fps) * SAMPLE_BYTES, 0);

    try {
        writeFileSync(sound, wavHeader({ bytes, rate: RATE, channels: CHANNELS }));

        // A few at a time, written in order: the sound of an hour of parts is not held at once.
        for (let from = 0; from < parts.length; from += DECODES_AT_ONCE) {
            const batch = parts.slice(from, from + DECODES_AT_ONCE);

            for (const decoded of await Promise.all(batch.map((part) => soundOf(part, fps, signal)))) {
                appendFileSync(sound, softEdges(decoded));
            }
        }

        signal.throwIfAborted();
        await joinMovie({
            ...{ parts: parts.map((part) => part.path), sound, list, path, signal, before },
            seconds: parts.map((part) => part.frames / fps),
            timeoutMs: Math.max(120_000, Math.min(COPY_MS, (frames / fps) * 1000)),
        });
    } finally {
        for (const scratch of [sound, list]) {
            if (existsSync(scratch)) {
                unlinkSync(scratch);
            }
        }
    }
}
