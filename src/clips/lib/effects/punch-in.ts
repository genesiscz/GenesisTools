import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import {
    all,
    either,
    inside,
    itIsHim,
    layout,
    type Moment,
    reaction,
    rule,
    type Scene,
    seenAndWritten,
} from "../conditions";
import type { FactsFile } from "../facts";
import { factsOf } from "../facts";
import { gameLines } from "../game-view";
import { headNear, layoutAt, middleOf, onCanvas, partsOf } from "../layout";
import { ZOOM } from "../modes";
import { defineParams, type ValuesOf } from "../params";
import { type ZoomOp, zoomsOf } from "../place-text";
import type { ClipContext } from "../proposals";
import { robustZ } from "../signal";
import { wideBanners } from "../wide-banner";
import { bandAt, bandZoom, everybodyIn, holding, pointIn } from "./band-zoom";
import { sec } from "./make";

/** It is on its way before the peak, so that the face is close when the reaction is there. */
const LEAD_SEC = 0.35;
const HOLD_SEC = 1.8;
/** A long laugh is not one long zoom. */
const MOST_SEC = 4;
/** A soft zoom that has to go back after less than this is a twitch. */
const LEAST_SEC = 1.5;
const SHORTEST_SEC = 0.6;
const EASE_OUT_SEC = 0.7;
/** A face this high fills the picture already. Closer it only loses its chin and its hair. */
const LARGE_FACE = 0.42;
/** A face over this share of the camera's part has its hair and its chin at the edge. */
const FULL_BAND = 0.92;
/** Less than this nobody sees as a zoom. */
const SMALLEST = 1.06;
const MOUTH_NEAR_SEC = 0.5;
const MOUTH_MIN_FRAMES = 20;
const MOUTH_FLOOR = 0.08;
const MOUTH_Z = 3.5;

/** The controls of every zoom on a face. */
export const zoomParams = <const S extends number, const E extends number>(scale: S, easeInSec: E) =>
    defineParams([
        {
            id: "strength",
            label: "How close",
            kind: "number",
            min: 1.05,
            max: 2.2,
            step: 0.05,
            unit: "times",
            default: null,
            main: true,
            help: `Without a choice about ${scale}×`,
        },
        {
            id: "speed",
            label: "How long it takes to get there",
            kind: "number",
            min: 0.1,
            max: 2.5,
            step: 0.05,
            unit: "seconds",
            default: easeInSec,
            main: true,
        },
        { id: "target", label: "What it goes to", kind: "place", default: null },
        { id: "when", label: "When", kind: "span", minSec: SHORTEST_SEC, maxSec: 12, default: null },
    ]);

export type ZoomValues = ValuesOf<ReturnType<typeof zoomParams<number, number>>>;

interface Shot {
    fromSec: number;
    toSec: number;
    /** The moment whose face is meant. */
    atSec: number;
    scale: number;
    easeOutSec: number;
    leastSec: number;
}

/**
 * Whether the mouth opens far beyond what this person's mouth does in this clip. Speech alone reaches 0.76 for some
 * faces, but for one sampled frame; a shout or a laugh keeps it open.
 */
export function opensWide(facts: FactsFile, atSec: number): boolean {
    const mouths = factsOf(facts, "head").flatMap(({ atSec: at, mouthOpen }) =>
        mouthOpen === null ? [] : [{ at, mouthOpen }]
    );
    const usual = mouths.map((mouth) => mouth.mouthOpen);
    const wide = mouths.filter(
        (mouth) =>
            Math.abs(mouth.at - atSec) < MOUTH_NEAR_SEC && robustZ(mouth.mouthOpen, usual, MOUTH_FLOOR).z >= MOUTH_Z
    );
    return usual.length >= MOUTH_MIN_FRAMES && wide.length >= 2;
}

export interface MadeZoom {
    op: EditOp;
    from: number;
    to: number;
    scale: number;
    easeInSec: number;
    /** What it goes to, in the picture. */
    target: { x: number; y: number };
}

/** A zoom to the face of a moment: inside the camera's part when there is one, else of the whole picture. */
export function zoomOn(shot: Shot, own: ZoomValues, { facts, context }: Scene): MadeZoom | Refused {
    // A time that a person moved away from the moment has its own face, its own layout and its own scene end.
    const moved = own.when && (shot.atSec < own.when.fromSec || shot.atSec > own.when.toSec) ? own.when : null;
    const atSec = moved ? (moved.fromSec + moved.toSec) / 2 : shot.atSec;
    const span = layoutAt(context.layout, atSec);
    const head = headNear(facts, atSec);

    if (!head && !own.target) {
        return refuse("no face is there");
    }

    const seen = head && onCanvas({ ...context, box: head.box, span });
    const target = own.target ?? (seen ? middleOf(seen) : { x: 0.5, y: 0.5 });
    const band = bandAt(span, target);
    // A person can point at the game: then the whole picture goes there.
    const aim = band && pointIn(band, target);
    const both = span && band && aim ? everybodyIn(facts, span, band) : null;
    const start = sec(Math.max(shot.fromSec, span?.fromSec ?? 0));
    // A zoom of the whole canvas pushes a wide banner and the lines of the game out of the picture, and both are read.
    const read =
        span && !aim && partsOf(span).some(({ part }) => part === "game" || part === "picture")
            ? [
                  ...(span.kind === "stack"
                      ? wideBanners({ facts, span, source: context.source, canvas: context.canvas })
                      : []),
                  ...gameLines(
                      facts,
                      partsOf(span).flatMap(({ part, source }) => (part.startsWith("camera") ? [source] : []))
                  ),
              ].filter((text) => text.toSec > start && text.fromSec < shot.toSec)
            : [];
    const readFrom = Math.min(facts.durationSec, ...read.map((text) => text.fromSec));
    // Another scene has the face somewhere else, so the zoom ends with the scene.
    const end = sec(Math.min(shot.toSec, span?.toSec ?? facts.durationSec, readFrom));

    if (!own.when && end - start < shot.leastSec) {
        return refuse(
            read.length > 0
                ? "a line of the game stands there, and a zoom would cut it"
                : `only ${Math.max(0, end - start).toFixed(1)} s are left there, and a zoom that short is a twitch`
        );
    }

    // Closer than this the face loses its chin or its hair at the edge of its part.
    const tall = seen && band && aim ? (band.canvas.height * FULL_BAND) / seen.height : Number.POSITIVE_INFINITY;
    const wide = both && band ? band.source.width / both.width : Number.POSITIVE_INFINITY;
    const most = Math.min(tall, wide);

    if (seen && (seen.height >= LARGE_FACE || most < SMALLEST) && own.strength === null) {
        return refuse(
            wide < Math.min(tall, SMALLEST)
                ? "two people share the camera, and a closer picture would cut one of them"
                : "the face fills the picture already"
        );
    }

    const inScene = (atSec: number) => Math.min(Math.max(atSec, span?.fromSec ?? 0), span?.toSec ?? atSec);
    const from = own.when ? sec(inScene(Math.min(own.when.fromSec, facts.durationSec - SHORTEST_SEC))) : start;
    const to = own.when ? sec(inScene(Math.min(own.when.toSec, facts.durationSec))) : end;

    if (own.when && to - from < SHORTEST_SEC - 0.001) {
        return refuse("the picture changes there, and a zoom does not fit before it");
    }
    const scale = sec(own.strength ?? Math.min(shot.scale, most));
    // Half of a short zoom is the most that its way in can take, or the face is never close.
    const easeInSec = Math.round(Math.min(own.speed, (to - from) / 2) * 1000) / 1000;
    const easeOutSec = Math.round(Math.min(shot.easeOutSec, (to - from) / 2) * 1000) / 1000;
    const focus = { x: sec(target.x), y: sec(target.y) };
    // With two in one camera it goes to the one who reacts only as far as the other one stays whole.
    const point = aim && band && both && own.target === null ? holding(aim, both, band.source.width / scale) : aim;
    return {
        from,
        to,
        scale,
        easeInSec,
        target: focus,
        op:
            band && point
                ? bandZoom({ band, face: point, scale, from, to, easeInSec, easeOutSec })
                : {
                      op: "zoom",
                      from,
                      to,
                      scale,
                      focus,
                      easeInMs: easeInSec * 1000,
                      easeOutMs: easeOutSec * 1000,
                      target: "canvas",
                  },
    };
}

/** The answer of a zoom effect, with what it decided for each control. */
export function zoomBuilt({ op, from, to, scale, easeInSec, target }: MadeZoom, does: string): Built {
    return {
        ops: [op],
        does,
        fromSec: from,
        toSec: to,
        values: {
            strength: scale,
            speed: easeInSec,
            target,
            when: { fromSec: from, toSec: to },
        },
    };
}

const PARAMS = zoomParams(1.15, 0.45);

export class PunchIn extends ClipEffect<typeof PARAMS> {
    readonly id = "punch-in";
    readonly title = "Zoom on the reaction";
    readonly about = "A soft zoom on the face at a shout, a laugh or a voice that jumps.";
    readonly group = "picture";
    readonly size = "large";
    readonly worth = 0.85;
    readonly needs = ["face"] as const;
    readonly params = PARAMS;
    readonly limits = { perClip: ZOOM.perClip, apartSec: ZOOM.apartSec, notWith: ["slow-push"] };
    readonly when = all(
        either(reaction(), seenAndWritten()),
        itIsHim,
        // A picture that is shown whole has no face to go to; the zoom would only cut the text in it.
        layout("stack", "head", "parts"),
        rule("the first two seconds have passed", ({ peakSec }) =>
            peakSec >= ZOOM.notBeforeSec ? null : "a zoom in the first two seconds has nothing to come from"
        ),
        inside(0.4),
        rule("his face is in the picture", ({ peakSec }, { facts }) =>
            headNear(facts, peakSec) ? null : "his face is not in the picture then"
        )
    );

    build(moment: Moment, values: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { mode } = scene.context.look;
        const [least, most] = [ZOOM.least[mode], ZOOM.most[mode]];
        const fromSec = Math.max(0, moment.peakSec - LEAD_SEC);
        const shot: Shot = {
            fromSec,
            toSec: Math.min(Math.max(moment.toSec, moment.peakSec) + HOLD_SEC, fromSec + MOST_SEC),
            atSec: moment.peakSec,
            // A louder moment gets a little closer.
            scale: least + (most - least) * moment.score,
            easeOutSec: EASE_OUT_SEC,
            leastSec: LEAST_SEC,
        };
        const zoom = zoomOn(shot, values, scene);
        return "refused" in zoom ? zoom : zoomBuilt(zoom, `Zoom on the face at ${clockAt(zoom.from)}`);
    }
}

export const punchIn = new PunchIn();

/** The zooms that can be on while a text shows, so that the text leaves room for the larger face. */
export function reactionZooms(facts: FactsFile, context: ClipContext): ZoomOp[] {
    return zoomsOf(punchIn.propose(facts, context).flatMap((proposal) => proposal.ops));
}
