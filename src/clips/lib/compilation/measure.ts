import { statSync } from "node:fs";

/** How long the steps of a build took and what they left on the disk, so that a video of sixty clips can be judged. */
export interface BuildMeasured {
    /** Seconds spent on the parts that were rendered, and the longest of them. Parts that were there cost nothing. */
    partsSec: number;
    longestPartSec: number;
    joinSec: number;
    /** Laying the edit over the whole and writing everything. */
    writeSec: number;
    totalSec: number;
    /** All parts of this quality that the video is joined from, and the joined movie. */
    partsBytes: number;
    movieBytes: number;
}

type Phase = "parts" | "join" | "write" | "draw";

const round = (sec: number) => Math.round(sec * 1000) / 1000;

export function bytesOf(paths: Iterable<string>): number {
    let sum = 0;

    for (const path of new Set(paths)) {
        sum += statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    }

    return sum;
}

export function stopwatch(now: () => number = () => performance.now()) {
    const started = now();
    const spent: Record<Phase, number> = { parts: 0, join: 0, write: 0, draw: 0 };
    let longest = 0;

    return {
        async time<T>(phase: Phase, work: () => Promise<T>): Promise<T> {
            const from = now();

            try {
                return await work();
            } finally {
                const sec = (now() - from) / 1000;
                spent[phase] += sec;

                if (phase === "parts") {
                    longest = Math.max(longest, sec);
                }
            }
        },
        seconds: (phase: Phase) => round(spent[phase]),
        measured(files: { parts: Iterable<string>; movie: string }): BuildMeasured {
            return {
                partsSec: round(spent.parts),
                longestPartSec: round(longest),
                joinSec: round(spent.join),
                writeSec: round(spent.write),
                totalSec: round((now() - started) / 1000),
                partsBytes: bytesOf(files.parts),
                movieBytes: bytesOf([files.movie]),
            };
        },
    };
}

export type Stopwatch = ReturnType<typeof stopwatch>;
