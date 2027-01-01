import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { PlayedRange } from "./clock";

const AT_ONCE = 6;
/** The last frame starts a little before the end of the movie. */
const LAST_FRAME_SEC = 0.05;
const FPS = 30;

/**
 * Where to look for the frame that shows at a second. ffmpeg takes the first frame at or after a time, so a time between
 * two frames gave one or the other, and "before" and "after" of the same second differed by a frame. Half a frame
 * earlier there is only one answer; a tenth of a frame covers the rounding of the names.
 */
export const seekOf = (sec: number) => Math.max(0, (Math.floor(sec * FPS + 0.1) - 0.5) / FPS);

async function readFrame(movie: string, atSec: number, width: number, signal?: AbortSignal): Promise<Buffer> {
    const chunks: Uint8Array[] = [];
    await runVideoCommand({
        command: [
            ..."ffmpeg -v error -nostdin".split(" "),
            ...["-ss", seekOf(atSec).toFixed(4), "-i", movie, "-frames:v", "1"],
            ...["-vf", `scale=${width}:-2:flags=lanczos`, "-f", "image2pipe", "-c:v", "png", "-"],
        ],
        signal,
        timeoutMs: 60_000,
        onStdout: (chunk) => {
            chunks.push(chunk.slice());
        },
    });

    if (chunks.length === 0) {
        throw new Error(`No picture at ${atSec} s of ${movie}`);
    }

    return Buffer.concat(chunks);
}

/** Pictures of a movie file at the given seconds, in their order. */
export async function readFrames({
    movie,
    seconds,
    width,
    lengthSec,
    signal,
}: {
    movie: string;
    seconds: readonly number[];
    width: number;
    lengthSec: number;
    signal?: AbortSignal;
}): Promise<Buffer[]> {
    const pictures: Buffer[] = [];

    for (let index = 0; index < seconds.length; index += AT_ONCE) {
        const part = seconds.slice(index, index + AT_ONCE);
        pictures.push(
            ...(await Promise.all(
                part.map((sec) => readFrame(movie, Math.min(sec, lengthSec - LAST_FRAME_SEC), width, signal))
            ))
        );
    }

    return pictures;
}

/** Where a second of the result stands in a proof that holds only a part of it. */
export const inProof = (part: PlayedRange, resultSec: number) => Math.max(0, resultSec - part.fromSec);

export interface RawFrame {
    atSec: number;
    /** RGB, three bytes for each point. */
    data: Uint8Array;
}

/** Hands every frame of a movie at `fps` to `each`, one after the other, so that a whole clip never sits in memory. */
export async function eachFrame({
    movie,
    fps,
    width,
    height,
    part,
    each,
    signal,
}: {
    movie: string;
    fps: number;
    width: number;
    height: number;
    /** Only these seconds of the movie; atSec still counts from its start. */
    part?: PlayedRange;
    each: (frame: RawFrame) => void;
    signal?: AbortSignal;
}): Promise<void> {
    const size = width * height * 3;
    const frame = new Uint8Array(size);
    let filled = 0;
    let index = 0;
    await runVideoCommand({
        command: [
            ..."ffmpeg -v error -nostdin".split(" "),
            ...(part ? ["-ss", String(part.fromSec), "-t", String(part.toSec - part.fromSec)] : []),
            "-i",
            movie,
            ...["-vf", `fps=${fps},scale=${width}:${height}:flags=area`],
            ..."-an -f rawvideo -pix_fmt rgb24 -".split(" "),
        ],
        signal,
        timeoutMs: 5 * 60_000,
        onStdout: (chunk) => {
            for (let at = 0; at < chunk.length; ) {
                const taken = Math.min(size - filled, chunk.length - at);
                frame.set(chunk.subarray(at, at + taken), filled);
                filled += taken;
                at += taken;

                if (filled === size) {
                    each({ atSec: (part?.fromSec ?? 0) + index / fps, data: frame });
                    index += 1;
                    filled = 0;
                }
            }
        },
    });
}
