import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { FactOf } from "./facts";

const FPS = 8;
const SIZE = { width: 48, height: 27 };
const FRAME = SIZE.width * SIZE.height;
/** The start may move by this much, and the end may take this share of the clip. */
const START_SEC = 2;
const END_SHARE = 0.55;
const MIN_CLIP_SEC = 8;
const KEPT = 12;

/**
 * How far two pictures are from each other: 95 of 100 points differ by at most this much, 0..255. The mean hides it when
 * a dark room stays and only the face in it moves.
 */
const difference = (a: Uint8Array, b: Uint8Array) => {
    const counts = new Uint32Array(256);

    for (let index = 0; index < a.length; index++) {
        counts[Math.abs(a[index] - b[index])]++;
    }

    let seen = 0;
    return counts.findIndex((count) => {
        seen += count;
        return seen >= a.length * 0.95;
    });
};

const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0;

/**
 * Pairs of moments near the start and near the end whose pictures are close to each other. `usual` is how far two
 * pictures of this clip with two seconds between them are from each other, and `step` how far two neighbours are: a jump of one step is not seen.
 */
export function loopPairs(frames: readonly Uint8Array[], fps = FPS): FactOf<"loop">[] {
    const last = frames.length - 1;

    if (last < MIN_CLIP_SEC * fps) {
        return [];
    }

    const far = Math.round(2 * fps);
    const usual = median(frames.slice(far).map((frame, index) => difference(frame, frames[index])));
    const step = median(frames.slice(1).map((frame, index) => difference(frame, frames[index])));
    const pairs: FactOf<"loop">[] = [];

    for (let start = 0; start <= START_SEC * fps; start++) {
        for (let end = Math.ceil(last * (1 - END_SHARE)); end <= last; end++) {
            pairs.push({
                kind: "loop",
                fromSec: start / fps,
                // The frame at the end stays: the next one shown is the first of the clip.
                toSec: Math.min(end + 1, frames.length) / fps,
                difference: round(difference(frames[start], frames[end])),
                usual: round(usual),
                step: round(step),
            });
        }
    }

    const kept: FactOf<"loop">[] = [];

    for (const pair of pairs.sort((a, b) => a.difference - b.difference)) {
        const near = kept.some(
            (other) => Math.abs(other.toSec - pair.toSec) < 0.5 && Math.abs(other.fromSec - pair.fromSec) < 0.4
        );

        if (!near) {
            kept.push(pair);
        }

        if (kept.length === KEPT) {
            break;
        }
    }

    return kept;
}

export async function loopFacts(movie: string, signal?: AbortSignal): Promise<FactOf<"loop">[]> {
    const chunks: Uint8Array[] = [];
    await runVideoCommand({
        command: [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-i",
            movie,
            "-an",
            "-vf",
            `fps=${FPS}:round=up,scale=${SIZE.width}:${SIZE.height}:flags=area,format=gray`,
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
    return loopPairs(
        Array.from({ length: Math.floor(all.length / FRAME) }, (_, index) =>
            all.subarray(index * FRAME, (index + 1) * FRAME)
        )
    );
}

const round = (value: number) => Math.round(value * 100) / 100;
