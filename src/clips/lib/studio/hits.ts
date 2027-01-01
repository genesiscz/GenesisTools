import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { soundPath } from "../sounds";
import type { Hit } from "./drawing";
import { drawingNamed } from "./drawings";
import { FPS } from "./layout";
import { type SaidScene, wordsOfShot } from "./said-scenes";
import type { StudioVideo } from "./types";

const LENGTH_SEC: Record<Hit["sound"], number> = {
    bleep: 0.3,
    duck: 0.3,
    horn: 0.4,
    scratch: 0.4,
    thud: 0.34,
    pop: 0.12,
    whoosh: 0.56,
    burst: 0.46,
};
/** More than one in a second is noise, and the louder one wins. */
const APART_SEC = 1;
/** Under the voice, always. */
const VOLUME = 0.42;

/** At most one hit in a second. The loudest ones stay. */
export function sparse(hits: readonly Hit[]): Hit[] {
    const kept: Hit[] = [];

    for (const hit of [...hits].sort((a, b) => b.loud - a.loud || a.atSec - b.atSec)) {
        if (kept.every((other) => Math.abs(other.atSec - hit.atSec) >= APART_SEC)) {
            kept.push(hit);
        }
    }

    return kept.sort((a, b) => a.atSec - b.atSec);
}

/** What the drawings of a video make heard, on the clock of its movie. */
export function hitsOf(video: StudioVideo, scenes: readonly SaidScene[]): Hit[] {
    const hits = video.scenes.flatMap(({ shots }, index) =>
        shots.flatMap(({ see }, shot) => {
            const said = scenes[index];
            const place = said?.placed.shots[shot];
            return see.from === "drawing" && place
                ? drawingNamed(see.drawing)
                      .sounds(see.values, place.frames / FPS, wordsOfShot(said, shot))
                      .map((hit) => ({ ...hit, atSec: place.fromFrame / FPS + hit.atSec }))
                : [];
        })
    );
    return sparse(hits);
}

/** The hits as normal sounds of the edit, which a person can move, change or take out. */
export const hitOps = (hits: readonly Hit[]): EditOp[] =>
    hits.map(({ atSec, sound, loud }) => ({
        op: "voiceover",
        at: Math.round(atSec * 1000) / 1000,
        file: soundPath(sound, LENGTH_SEC[sound]),
        volume: Math.round(loud * VOLUME * 100) / 100,
        label: `Sound: ${sound}`,
    }));
