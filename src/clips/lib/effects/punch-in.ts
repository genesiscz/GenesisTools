import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { followPath, type PathPoint } from "@genesiscz/utils/video/follow-path";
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
import { type SignalId, signalSource } from "../conditions/signal-adapters";
import type { Box, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { gameLines } from "../game-view";
import { type HeadFact, headNear, headsIn, layoutAt, middleOf, onCanvas, partsOf } from "../layout";
import { ZOOM } from "../modes";
import { defineParams, type ValuesOf } from "../params";
import { type ZoomOp, zoomsOf } from "../place-text";
import type { ClipContext } from "../proposals";
import { robustZ } from "../signal";
import { wideBanners } from "../wide-banner";
import { bandAt, bandZoom, everybodyIn, holding, pointIn } from "./band-zoom";
import { LEAST_SEEN, seenShare } from "./close-face";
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

/** The face may come back this far from the moment, and the zoom goes there. */
const LOOK_AROUND_SEC = 6;
/** Cap and hair stand this far above a face, as a share of its height. */
const CAP = 0.55;
/** A head may take this much of the height of a close picture. */
const HEAD_ROOM = 0.97;
const STRONG_SIGNALS = ["laugh", "smile", "mouth", "hand-face", "arms-up"] as const satisfies readonly SignalId[];

/** A laugh, a wide mouth or hands on the head: something that a close picture of the face shows. */
export function strongLook(facts: FactsFile, atSec: number): boolean {
    // Where the lips were not measured, the face says nothing against the moment.
    const lipsRead = headsIn(facts, atSec - 1, atSec + 1).some((head) => head.mouthOpen !== null);

    return (
        !lipsRead ||
        opensWide(facts, atSec) ||
        STRONG_SIGNALS.some((id) =>
            signalSource(id)
                .spans(facts)
                .some((span) => span.score >= 0.5 && span.fromSec - 0.3 <= atSec && atSec <= span.toSec + 0.3)
        )
    );
}

/** The way of one face through a stretch, smooth, in shares of the source. */
function faceWay(facts: FactsFile, head: HeadFact, fromSec: number, toSec: number): PathPoint[] {
    let last = middleOf(head.box);
    const sights = [...Map.groupBy(headsIn(facts, fromSec - 0.6, toSec + 0.6), ({ atSec }) => atSec)].flatMap(
        ([atSec, heads]) => {
            const [near] = heads.sort(
                (a, b) => Math.abs(middleOf(a.box).x - last.x) - Math.abs(middleOf(b.box).x - last.x)
            );

            // Another person in the same picture is not where he went.
            if (Math.abs(middleOf(near.box).x - last.x) > 0.15) {
                return [];
            }

            last = middleOf(near.box);
            return [{ atSec, ...last }];
        }
    );
    return followPath(sights, head.box.width * 4);
}

/** The point of a way at a second; the ends hold. */
function onWay(way: readonly PathPoint[], sec: number, rest: { x: number; y: number }) {
    const after = way.findIndex((point) => point.atSec >= sec);

    if (after < 0) {
        return way.at(-1) ?? rest;
    }

    const [a, b] = [way[Math.max(0, after - 1)], way[after]];
    const share = b.atSec > a.atSec ? Math.min(1, Math.max(0, (sec - a.atSec) / (b.atSec - a.atSec))) : 1;
    return { x: a.x + (b.x - a.x) * share, y: a.y + (b.y - a.y) * share };
}

/** The middle of a zoomed picture that holds the face and does not cut off what stands above it. */
function keptWhole(face: Box, scale: number): { x: number; y: number } {
    const side = 1 / scale;
    const middle = middleOf(face);
    const inRange = (value: number) => Math.min(1 - side, Math.max(0, value));
    const top = inRange(middle.y - side / 2);
    const capTop = inRange(face.y - CAP * face.height);
    return { x: sec(middle.x), y: sec(capTop < top ? capTop + side / 2 : middle.y) };
}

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

    // Closer than this the face loses its chin or its hair at the edge of its part, or of the picture.
    const tall = !seen
        ? Number.POSITIVE_INFINITY
        : band && aim
          ? (band.canvas.height * FULL_BAND) / seen.height
          : HEAD_ROOM / (seen.height * (1 + CAP));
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

    if (!own.when && !own.target && seenShare(facts, from, to) < LEAST_SEEN) {
        return refuse("his face is out of the picture for most of that time");
    }
    const scale = sec(own.strength ?? Math.min(shot.scale, most));
    // Half of a short zoom is the most that its way in can take, or the face is never close.
    const easeInSec = Math.round(Math.min(own.speed, (to - from) / 2) * 1000) / 1000;
    const easeOutSec = Math.round(Math.min(shot.easeOutSec, (to - from) / 2) * 1000) / 1000;
    const focus = { x: sec(target.x), y: sec(target.y) };
    // With two in one camera it goes to the one who reacts only as far as the other one stays whole.
    const point = aim && band && both && own.target === null ? holding(aim, both, band.source.width / scale) : aim;
    // A face that moves is followed while the picture is close. A place that a person chose stays.
    const way = head && !own.target && !both ? faceWay(facts, head, from, to) : [];
    const moves = (axis: "x" | "y") =>
        way.length > 1 && Math.max(...way.map((at) => at[axis])) - Math.min(...way.map((at) => at[axis])) > 0.01;
    const follows = Boolean(head) && (moves("x") || moves("y"));
    const faceAt = follows && head ? (at: number) => onWay(way, at, middleOf(head.box)) : undefined;
    const onCanvasAt = (at: number): Box => {
        if (!head || !faceAt) {
            return seen ?? { x: target.x, y: target.y, width: 0, height: 0 };
        }

        const middle = faceAt(at);
        const { width, height } = head.box;
        const box = { x: middle.x - width / 2, y: middle.y - height / 2, width, height };
        return onCanvas({ ...context, box, span });
    };
    const keys = follows
        ? Array.from({ length: Math.ceil((to - from) * 5) + 1 }, (_, index) => {
              const at = Math.min(to, from + index / 5);
              return { at: sec(at), scale, ...keptWhole(onCanvasAt(at), scale), ease: "linear" as const };
          })
        : [];
    const still = seen && own.target === null ? keptWhole(seen, scale) : focus;
    return {
        from,
        to,
        scale,
        easeInSec,
        target: focus,
        op:
            band && point
                ? bandZoom({
                      band,
                      face: point,
                      scale,
                      from,
                      to,
                      easeInSec,
                      easeOutSec,
                      ...(faceAt ? { faceAt } : {}),
                      aboveFace: head && own.target === null ? head.box.height * (0.5 + CAP) : 0,
                  })
                : {
                      op: "zoom",
                      from,
                      to,
                      scale,
                      focus: keys[0] ? { x: keys[0].x, y: keys[0].y } : still,
                      ...(keys.length > 1 ? { track: keys } : {}),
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

/** The moment itself when the face is there for it, else the nearest second where it is back with a strong look. */
function faceMoment(facts: FactsFile, peakSec: number): number | undefined {
    const isThere = (at: number) =>
        headNear(facts, at) !== undefined && seenShare(facts, at - LEAD_SEC, at + HOLD_SEC) >= LEAST_SEEN;

    if (isThere(peakSec)) {
        return peakSec;
    }

    return headsIn(facts, peakSec - LOOK_AROUND_SEC, peakSec + LOOK_AROUND_SEC)
        .map(({ atSec }) => atSec)
        .sort((a, b) => Math.abs(a - peakSec) - Math.abs(b - peakSec))
        .find((at) => isThere(at) && strongLook(facts, at));
}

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
        // The zoom may go to where the face comes back, so it has to be there at some time near the moment.
        rule("his face is in the picture", ({ peakSec }, { facts }) =>
            headsIn(facts, peakSec - LOOK_AROUND_SEC, peakSec + LOOK_AROUND_SEC).length > 0
                ? null
                : "his face is not in the picture then"
        )
    );

    build(moment: Moment, values: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { mode } = scene.context.look;
        const [least, most] = [ZOOM.least[mode], ZOOM.most[mode]];
        const atSec = values.when ? moment.peakSec : faceMoment(scene.facts, moment.peakSec);

        if (atSec === undefined) {
            return refuse("his face is not in the picture then, and does not come back with a strong look");
        }

        const fromSec = Math.max(0, atSec - LEAD_SEC);
        const end = atSec === moment.peakSec ? Math.max(moment.toSec, atSec) : atSec;
        const shot: Shot = {
            fromSec,
            toSec: Math.min(end + HOLD_SEC, fromSec + MOST_SEC),
            atSec,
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
