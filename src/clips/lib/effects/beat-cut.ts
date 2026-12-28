import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { EditMusic, PlayedBeat } from "../edit-music";
import type { FactsFile } from "../facts";
import { headNear, layoutAt, middleOf, onCanvas } from "../layout";
import { inMode, ZOOM } from "../modes";
import { findMoments } from "../moments";
import { defineParams, type ValuesOf } from "../params";
import type { ZoomOp } from "../place-text";
import type { ClipContext } from "../proposals";
import { sec } from "./make";

/** A picture change this close to a beat looks as if it was made for it: two frames of a 30 fps clip. */
const ON_BEAT_SEC = 0.07;
const SHIFT_STEP_SEC = 0.01;
/** So many steps come by themselves, and only in a clip that wants many zooms. */
const USUAL_ZOOMS = 6;
const MIN_ZOOM_SEC = 0.4;
const MIN_BEATS = 8;

const PARAMS = defineParams([
    {
        id: "steps",
        label: "How many times it steps closer",
        kind: "number",
        min: 0,
        max: 16,
        step: 1,
        unit: "count",
        default: null,
        main: true,
    },
    {
        id: "strength",
        label: "How close it steps",
        kind: "number",
        min: 1.03,
        max: 1.5,
        step: 0.01,
        unit: "times",
        default: null,
        main: true,
    },
    { id: "move", label: "Move the music so that cuts fall on beats", kind: "switch", default: true, main: true },
]);

function nearest(beats: readonly PlayedBeat[], atSec: number): number {
    return beats.reduce((best, beat) => Math.min(best, Math.abs(beat.outSec - atSec)), Number.POSITIVE_INFINITY);
}

/** How the music has to start so that most picture changes fall on a beat. It moves by less than one beat. */
export function bestStart(
    music: EditMusic,
    hits: readonly number[]
): { startSec: number; before: number; after: number } {
    const onBeat = (startSec: number) => {
        const beats = music.beats(startSec);
        const apart = hits.map((hit) => nearest(beats, hit));
        return {
            count: apart.filter((sec) => sec <= ON_BEAT_SEC).length,
            sum: apart.reduce((a, b) => a + Math.min(b, 1), 0),
        };
    };
    const now = onBeat(music.startSec);
    let best = { startSec: music.startSec, ...now };

    for (let shift = SHIFT_STEP_SEC; shift < (music.beatSec ?? 0); shift += SHIFT_STEP_SEC) {
        const found = onBeat(music.startSec + shift);

        if (found.count > best.count || (found.count === best.count && found.sum < best.sum - 0.005)) {
            best = { startSec: music.startSec + shift, ...found };
        }
    }

    return { startSec: best.startSec, before: now.count, after: best.count };
}

/** From one bar to the next the picture stands closer, then as before: a cut that needs no second camera. */
function barZooms(
    beats: readonly PlayedBeat[],
    { facts, context }: { facts: FactsFile; context: ClipContext },
    { most, scale }: { most: number; scale: number }
): ZoomOp[] {
    const bars = beats.filter((beat) => beat.bar);
    const steps = bars.length >= 4 ? bars : beats.filter((_, index) => index % 4 === 0);
    const zooms: ZoomOp[] = [];

    for (let index = 1; index + 1 < steps.length && zooms.length < most; index += 2) {
        const from = steps[index].sourceSec;
        const to = steps[index + 1].sourceSec;
        const span = layoutAt(context.layout, from);
        const head = headNear(facts, from);
        // The picture must play on between the two beats: over a cut of the edit the times of the movie jump.
        const straight = Math.abs(to - from - (steps[index + 1].outSec - steps[index].outSec)) < 0.01;

        if (!straight || !head || to - from < MIN_ZOOM_SEC || (span && span.toSec < to)) {
            continue;
        }

        const face = middleOf(onCanvas({ ...context, box: head.box, span }));
        zooms.push({
            op: "zoom",
            from: sec(from),
            to: sec(to),
            scale,
            focus: { x: sec(face.x), y: sec(face.y) },
            easeInMs: 0,
            easeOutMs: 0,
            target: "canvas",
        });
    }

    return zooms;
}

const beats = defineFact<EditMusic>({
    id: "music-with-beats",
    phrase: "the edit has music of its own with a clear beat",
    none: ({ context }) => (context.music ? "its music has no clear beat" : "the edit has no music of its own"),
    find({ facts, context: { music } }) {
        return music?.beatSec && music.beats(music.startSec).length >= MIN_BEATS
            ? [
                  {
                      fromSec: 0,
                      toSec: facts.durationSec,
                      peakSec: 0,
                      score: 0.8,
                      sure: 0.8,
                      say: `the music has ${Math.round(60 / music.beatSec)} beats a minute and a change of the picture on a beat looks made for it`,
                      data: music,
                  },
              ]
            : [];
    },
});

export class BeatCut extends ClipEffect<typeof PARAMS> {
    readonly id = "beat-cut";
    readonly title = "Cut on the beat";
    readonly about =
        "Moves the new music so that cuts and zooms fall on its beats, and steps closer from bar to bar. Needs music in the edit.";
    readonly group = "sound";
    readonly size = "large";
    readonly worth = 0.8;
    readonly params = PARAMS;
    readonly when = beats;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const music = beats.of(moment) ?? context.music;

        if (!music?.beatSec) {
            return refuse("the edit has no music with a clear beat");
        }

        const { look } = context;
        const most = own.steps ?? (look.mode === "wild" || look.zooms === "many" ? USUAL_ZOOMS : 0);
        const scale = own.strength ?? inMode(ZOOM.least, look.mode);
        const strongest = findMoments(facts)
            .sort((a, b) => b.score - a.score)
            .slice(0, 3)
            .flatMap((item) => music.toOutput(item.atSec) ?? []);
        const hits = music.hits.length > 0 ? music.hits : strongest;
        const found = bestStart(music, hits);
        const moved = own.move && found.startSec - music.startSec >= SHIFT_STEP_SEC / 2;
        const zooms = barZooms(music.beats(moved ? found.startSec : music.startSec), scene, { most, scale });

        if (!moved && zooms.length === 0) {
            return refuse(most > 0 ? "no bar of the music finds a face" : "the cuts fall on its beats already");
        }

        const what = music.hits.length > 0 ? "cuts and zooms" : "strongest moments";
        const parts = [
            moved
                ? `Start ${music.name} ${Math.round((found.startSec - music.startSec) * 1000)} ms later in the file, so that ${found.after} of ${hits.length} ${what} fall on a beat (now ${found.before})`
                : "",
            zooms.length > 0 ? `${moved ? "step" : "Step"} closer to the face on ${zooms.length} bars` : "",
        ];
        const gained = hits.length > 0 && moved ? (found.after - found.before) / hits.length : 0;
        return {
            ops: [...(moved ? [{ op: "music", startMs: Math.round(found.startSec * 1000) } as const] : []), ...zooms],
            does: parts.filter(Boolean).join("; "),
            fromSec: Number(zooms[0]?.from ?? 0),
            toSec: Number(zooms.at(-1)?.to ?? facts.durationSec),
            quality: Math.min(1, 0.6 + 0.4 * gained + 0.06 * zooms.length),
            values: { steps: zooms.length, strength: scale },
        };
    }
}

export const beatCut = new BeatCut();
