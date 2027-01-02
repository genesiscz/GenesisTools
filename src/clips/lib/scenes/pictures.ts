import { runVideoCommand } from "@genesiscz/utils/video/process";

/** Small grey pictures of a movie: enough for the edges of a window, and an hour of them costs little to read. */
export const SIZE = { width: 480, height: 270 };
const POINTS = SIZE.width * SIZE.height;

export type Picture = Uint8Array;

export interface Pictures {
    /** The second of the first one, and the time between two. */
    fromSec: number;
    stepSec: number;
    list: readonly Picture[];
}

export const secondOf = ({ fromSec, stepSec }: Pictures, index: number) => fromSec + index * stepSec;

/**
 * The pictures of a stretch at an even pace; the first one is the frame that shows at `fromSec`. `fps` null: every frame
 * of the movie, whose times the caller knows.
 */
export async function readPictures({
    movie,
    fps,
    range,
    signal,
}: {
    movie: string;
    fps: number | null;
    range?: { fromSec: number; toSec: number };
    signal?: AbortSignal;
}): Promise<Pictures> {
    const chunks: Uint8Array[] = [];
    const part = range ? ["-ss", range.fromSec.toFixed(3), "-t", (range.toSec - range.fromSec).toFixed(3)] : [];
    const pace = fps === null ? "" : `fps=${fps}:start_time=0:round=up,`;
    const picture = `${pace}scale=${SIZE.width}:${SIZE.height}:flags=area,format=gray`;
    await runVideoCommand({
        command: [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            ...part,
            "-i",
            movie,
            "-an",
            "-vf",
            picture,
            "-fps_mode",
            "passthrough",
            "-f",
            "rawvideo",
            "-",
        ],
        signal,
        timeoutMs: 10 * 60_000,
        onStdout: (chunk) => {
            chunks.push(chunk.slice());
        },
    });
    const all = Buffer.concat(chunks);
    return {
        fromSec: range?.fromSec ?? 0,
        stepSec: fps === null ? 0 : 1 / fps,
        list: Array.from({ length: Math.floor(all.length / POINTS) }, (_, index) =>
            all.subarray(index * POINTS, (index + 1) * POINTS)
        ),
    };
}
