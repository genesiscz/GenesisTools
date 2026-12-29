import { statSync } from "node:fs";
import { probeVideo } from "@genesiscz/utils/video/probe";
import type { Clip } from "./clip";

/**
 * What loads or renders for minutes and writes at its end takes a mark at its start. A person can change the clip
 * meanwhile, and then his newer state stays.
 */

/** Two movies of this much the same length show the same seconds. */
export const SAME_LENGTH_SEC = 0.5;

/** Names the file that lies there now. Null: none. */
export function movieMark(movie: string): string | null {
    const file = statSync(movie, { throwIfNoEntry: false });
    return file ? `${file.size}:${Math.round(file.mtimeMs)}` : null;
}

/** The movie of the clip, and the seconds of the recording that it shows. */
export const clipMark = ({ movie, durationSec, source }: Clip): string =>
    [movie, movieMark(movie), source.fromSec, source.toSec, durationSec].join("|");

export class MovieChangedError extends Error {
    constructor(say: string) {
        super(say);
        this.name = "MovieChangedError";
    }
}

/**
 * Whether the movie shows other seconds than at the mark, so that every time which was read from it is wrong now. The
 * same seconds in a better or a repaired picture are not another movie in this sense.
 */
export async function hasOtherSeconds(
    movie: string,
    was: { mark: string | null; durationSec: number },
    signal?: AbortSignal
): Promise<boolean> {
    if (movieMark(movie) === was.mark) {
        return false;
    }

    const { durationUs } = await probeVideo({ input: movie, hdr: "allow", signal });
    return Math.abs(durationUs / 1e6 - was.durationSec) > SAME_LENGTH_SEC;
}
