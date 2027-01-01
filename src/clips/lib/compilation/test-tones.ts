import { runVideoCommand } from "@genesiscz/utils/video/process";

/** Sound of a movie for tests: each clip has a tone of its own, so what is heard says which clip plays. */
export const RATE = 48_000;

/** The sound of a movie as numbers, one channel. */
export async function soundOf(path: string): Promise<Int16Array> {
    const chunks: Uint8Array[] = [];
    await runVideoCommand({
        command: [..."ffmpeg -v error -nostdin -i".split(" "), path, ..."-ac 1 -ar 48000 -f s16le -".split(" ")],
        onStdout: (chunk) => {
            chunks.push(chunk.slice());
        },
    });
    const bytes = Buffer.concat(chunks);
    return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length - (bytes.length % 2)));
}

/** How strong a tone is in 10 ms of sound (Goertzel), as a share of all that is heard there. */
export function shareOf(sound: Int16Array, atSec: number, pitch: number): number {
    const from = Math.round(atSec * RATE);
    const part = sound.subarray(from, from + RATE / 100);
    const step = (2 * Math.PI * pitch) / RATE;
    let [real, imaginary, all] = [0, 0, 0];

    for (const [index, value] of part.entries()) {
        real += value * Math.cos(step * index);
        imaginary += value * Math.sin(step * index);
        all += value * value;
    }

    return all === 0 ? 0 : (2 * (real ** 2 + imaginary ** 2)) / (part.length * all);
}

/** The largest step from one sample to the next in this part. A click is a step that the sound itself never makes. */
export function largestStep(sound: Int16Array, from: number, to: number): number {
    const part = sound.subarray(from, to);
    return part.reduce((most, value, index) => Math.max(most, Math.abs(value - (part[index - 1] ?? value))), 0);
}
