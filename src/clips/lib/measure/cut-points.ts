import type { Stretch } from "../signals/screen-state";
import { STEP_SEC, Tracks } from "../signals/tracks";
import { readSignals, type SignalsFile } from "./results";
import { measureDir, trackPieces } from "./store";

/** Where one could cut, in seconds of the recording. Facts and no advice: nobody has shown yet that a cut there is better. */
export interface CutPoints {
    /** From the first to the last breath of each laugh, to half a second. */
    laughs: Stretch[];
    /** He fell back or out of the picture, and here he sits in his place again. */
    returns: number[];
    /** Nobody speaks. */
    pauses: Stretch[];
    /** The whole picture changes at once: another scene of the stream, or a cut of the game or the film. */
    scenes: number[];
}

const SPEAKS = 0.25;
const PAUSE_SEC = 1;
/** Changes nearer than this are one: a scene of the stream fades in. */
const ONE_SCENE_SEC = 1;

function pausesIn(tracks: Tracks, { fromSec, toSec }: Stretch): Stretch[] {
    const speech = tracks.column("speech");
    const found: Stretch[] = [];

    for (let i = tracks.step(fromSec); i < tracks.step(toSec); i++) {
        // What nobody listened to is no pause.
        if (!(speech[i] < SPEAKS)) {
            continue;
        }

        const last = found.at(-1);

        if (last && last.toSec === i * STEP_SEC) {
            last.toSec += STEP_SEC;
        } else {
            found.push({ fromSec: i * STEP_SEC, toSec: (i + 1) * STEP_SEC });
        }
    }

    return found.filter((pause) => pause.toSec - pause.fromSec >= PAUSE_SEC);
}

function scenesIn(tracks: Tracks, { fromSec, toSec }: Stretch): number[] {
    const cuts = tracks.column("cuts");
    const found: number[] = [];

    for (let i = tracks.step(fromSec); i < tracks.step(toSec); i++) {
        if (cuts[i] > 0 && i * STEP_SEC - (found.at(-1) ?? Number.NEGATIVE_INFINITY) > ONE_SCENE_SEC) {
            found.push(i * STEP_SEC);
        }
    }

    return found;
}

export function cutPointsOf(file: Pick<SignalsFile, "signals">, tracks: Tracks, range: Stretch): CutPoints {
    const inside = (id: string) =>
        (file.signals.find((signal) => signal.id === id)?.spans ?? []).filter(
            ({ fromSec, toSec }) => fromSec < range.toSec && toSec > range.fromSec
        );
    return {
        laughs: inside("laugh").map(({ fromSec, toSec }) => ({ fromSec, toSec })),
        returns: inside("fall-back").flatMap(({ toSec }) => (toSec <= range.toSec ? [toSec] : [])),
        pauses: pausesIn(tracks, range),
        scenes: scenesIn(tracks, range),
    };
}

/** Null when nobody measured the recording. */
export function cutPointsDuring(vodId: string, range: Stretch): CutPoints | null {
    const file = readSignals(vodId);
    const pieces = trackPieces(measureDir(vodId));
    return file && pieces.length > 0 ? cutPointsOf(file, new Tracks(file.vod.durationSec, pieces), range) : null;
}
