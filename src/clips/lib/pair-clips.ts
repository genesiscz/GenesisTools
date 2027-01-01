import { openProject } from "@app/recorder/lib/edit";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { clipOfMovie } from "./clip";
import { saveBefore } from "./effects/before-after";
import { piecesOf } from "./pieces";

export interface EarlierTry {
    movie: string;
    earlier: string;
    /** Absent: the first second that plays. */
    fromSec?: number;
    earlierFromSec?: number;
    seconds?: number;
}

/** Remembers which clip was the earlier try. Answers the time between them, or null for two recordings. */
export async function pairEarlier({
    movie,
    earlier,
    fromSec: asked,
    earlierFromSec = 0,
    seconds = 6,
}: EarlierTry): Promise<number | null> {
    if (movie === earlier) {
        throw new Error("Give two different clips");
    }

    const fromSec = asked ?? piecesOf((await openProject(movie)).project)[0].fromSec;
    const { width, height } = await probeVideo({ input: earlier, hdr: "allow" });
    const now = clipOfMovie(movie)?.source;
    const then = clipOfMovie(earlier)?.source;
    const isOneRecording = now?.url && now.url === then?.url;
    const apartSec = isOneRecording ? Math.max(0, now.fromSec + fromSec - (then.fromSec + earlierFromSec)) : null;
    saveBefore(movie, {
        version: 1,
        earlierMovie: earlier,
        earlierFromSec,
        fromSec,
        seconds,
        apartSec,
        source: { width, height },
    });
    return apartSec;
}
