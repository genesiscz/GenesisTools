import { createHash } from "node:crypto";
import { toFloat32AudioWindow } from "@genesiscz/utils/audio/converter";

export const DECODE_RATE = 16_000;

/** Reproducible, unrelated waveforms with the same envelope. These are routing inputs, never voice prints. */
export function noise(length: number, seed: number): Float32Array {
    return Float32Array.from({ length }, (_, index) => {
        seed = (seed * 16_807) % 2_147_483_647;
        const magnitude = index % 160 < 80 ? 0.25 : 0.125;
        return seed % 2 ? magnitude : -magnitude;
    });
}

export async function writePcm16(path: string, channels: readonly Float32Array[]): Promise<void> {
    const count = channels.length;
    const frames = channels[0]!.length;
    const dataBytes = frames * count * 2;
    const wav = Buffer.alloc(44 + dataBytes);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + dataBytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(count, 22);
    wav.writeUInt32LE(DECODE_RATE, 24);
    wav.writeUInt32LE(DECODE_RATE * count * 2, 28);
    wav.writeUInt16LE(count * 2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(dataBytes, 40);

    for (let frame = 0; frame < frames; frame++) {
        for (const [channel, samples] of channels.entries()) {
            wav.writeInt16LE(Math.round(samples[frame]! * 32_768), 44 + (frame * count + channel) * 2);
        }
    }

    await Bun.write(path, wav);
}

export async function runFixtureFfmpeg(args: readonly string[]): Promise<string> {
    const child = Bun.spawn(["ffmpeg", "-nostdin", ...args], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);

    if (status !== 0) {
        throw new Error(`Fixture FFmpeg failed (${status}): ${stderr.trim()}`);
    }

    return stdout;
}

export interface MediaCut {
    path: string;
    channel?: 0 | 1;
    fileFromSec: number;
    fileToSec: number;
}

export function decodeCut(cut: MediaCut): Promise<Float32Array> {
    return toFloat32AudioWindow(cut.path, {
        channel: cut.channel,
        fromSec: cut.fileFromSec,
        toSec: cut.fileToSec,
        decoderThreads: 1,
        timeoutMs: 10_000,
    });
}

export function pcmHash(samples: Float32Array): string {
    return createHash("sha256").update(samples).digest("hex");
}

export function comparePcm(reference: Float32Array, actual: Float32Array) {
    if (actual.length !== reference.length) {
        throw new Error(`PCM length changed from ${reference.length} to ${actual.length}`);
    }

    let differentSamples = 0;
    let maxAbsoluteDelta = 0;

    for (const [index, value] of actual.entries()) {
        const prior = reference[index]!;
        const delta = Math.abs(value - prior);
        differentSamples += Number(!Object.is(prior, value));
        maxAbsoluteDelta = Math.max(maxAbsoluteDelta, delta);
    }

    return { differentSamples, maxAbsoluteDelta };
}

export function requireSamePcm(reference: string, actual: string): void {
    if (actual !== reference) {
        throw new Error(`Selected PCM bytes differ: expected ${reference}, observed ${actual}`);
    }
}
