import { FOCUS_TRACK_MAX } from "@genesiscz/utils/recording-editor/focus-track";
import { followPath, type PathPoint, thinPath } from "@genesiscz/utils/video/follow-path";
import type { FactOf, FactsFile } from "./facts";
import {
    type CameraKeys,
    cameraIn,
    clamp,
    type Follow,
    headsIn,
    headViewOf,
    type LayoutSpan,
    layoutAt,
    MIN_PERSON_HEAD,
} from "./layout";
import { acrossOf } from "./scenes/persons";
import { followTalker, twoPeople } from "./two-people";

type FocusKey = CameraKeys[number];

export interface CameraPath {
    keys: FocusKey[];
    moves: number;
    /** Seconds in which a crop that stands still in the middle loses the head. */
    lostSec: number;
    /** Seconds in which the face stands at the edge of the stream, so that the camera cannot bring it to the middle. */
    edgeSec: number;
    /** A "closer" that would bring it there, when a little more zoom really does. */
    closerAtEdge?: number;
}

interface PlanCameraInput {
    facts: FactsFile;
    /** The width of the picture that a 9:16 crop of its whole height shows, 0..1. */
    shown: number;
    /** The scenes of the clip. In a stacked one the path lies under the layers, ready for a person who takes them away. */
    spans: readonly LayoutSpan[];
}

/** The head may stand this far from the middle, as a share of the shown width: far for a small one, hardly for one that fills it. */
const SAFE = { least: 0.03, most: 0.17 };
/** A move is worth it when it saves this much: a head that is a sixth of the picture off for half a second. */
const MOVE = 0.06;
/** The camera stands at least this long between two moves. */
const HOLD_SEC = 1.6;
/** So many places across the picture are tried. */
const PLACES = 61;
/** The face is in the middle when it is this close to it, as a share of the picture. */
const IN_MIDDLE = 0.05;
/** A key that changes the way by less than this share of the source's width is left out. */
const KEY_TOLERANCE = 0.003;
/** Not more zoom than this is offered to reach a face at the edge. */
const MORE_CLOSER = 0.35;
/** A face at the edge for less than this is not worth a word. */
const EDGE_SEC = 1;
/** Farther than this between two samples is another scene, and a camera that travels there shows only the way. */
const JUMP = 0.3;

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** The largest head of the next sample is this much wider or narrower: the picture changed its angle there. */
const NEW_ANGLE = 1.4;

interface TrackPoint {
    atSec: number;
    /** The middle of the whole head, or for a camera that follows the face the point between its eyes and nose. */
    x: number;
    /** The height of that point, 0..1. */
    y: number;
    /** The width of the whole head, 0..1. */
    width: number;
    /** The first sample of another camera angle of the source. */
    cut: boolean;
}

/** The point between the eyes and the nose; the middle of the face where an older scan did not read it. */
export const faceCentre = ({ box, centre }: FactOf<"head">) =>
    centre ?? { x: box.x + box.width / 2, y: box.y + box.height / 2 };

/**
 * One head per sampled frame: the largest. Outside a webcam scene a tiny face is no person, so the camera does not go
 * to it.
 */
function trackOf(facts: FactsFile, spans: readonly LayoutSpan[], shown: number, follow: Follow): TrackPoint[] {
    const frames = new Map<number, { x: number; y: number; width: number; area: number }>();
    const faces = new Map<number, Array<FactOf<"head">>>();
    const heads = headsIn(facts, 0, facts.durationSec).filter(
        (head) => head.box.height >= MIN_PERSON_HEAD || cameraIn(layoutAt(spans, head.atSec)) !== null
    );

    for (const head of heads) {
        const area = head.box.width * head.box.height;
        const known = frames.get(head.atSec);
        faces.set(head.atSec, [...(faces.get(head.atSec) ?? []), head]);

        if (!known || area > known.area) {
            const across = acrossOf(head);
            const centre = faceCentre(head);
            const x = follow === "always" ? centre.x : across.x;
            frames.set(head.atSec, { x, y: centre.y, width: across.width, area });
        }
    }

    // With two people the largest head is whoever leans in; the camera goes to who speaks, or between both.
    const pair = followTalker(twoPeople(facts, shown));
    const raw = [...frames]
        .map(([atSec, { x, y, width, area }]) => {
            const meant = cameraIn(layoutAt(spans, atSec)) ? undefined : pair.get(atSec);
            const target = meant === undefined ? { x, y } : follow === "always" ? faceAt(faces, atSec, meant) : null;
            return {
                atSec,
                x: target?.x ?? meant ?? x,
                y: target?.y ?? y,
                width,
                size: Math.sqrt(area),
                shot: 0,
            };
        })
        .sort((a, b) => a.atSec - b.atSec);

    for (const [index, item] of raw.entries()) {
        const before = raw[index - 1];

        if (before) {
            const changed = Math.max(item.size / before.size, before.size / item.size) > NEW_ANGLE;
            item.shot = before.shot + (changed ? 1 : 0);
        }
    }

    // The median takes one wrong reading out. It stays inside one angle, or it would blur the change of angle.
    return raw.map((item, index) => {
        const near = raw.slice(Math.max(0, index - 1), index + 2).filter((other) => other.shot === item.shot);
        return {
            atSec: item.atSec,
            x: median(near.map((other) => other.x)),
            y: median(near.map((other) => other.y)),
            width: median(near.map((other) => other.width)),
            cut: index > 0 && raw[index - 1].shot !== item.shot,
        };
    });
}

/** With two people the face nearest to where the camera shall be; between both, that place itself. */
function faceAt(faces: ReadonlyMap<number, ReadonlyArray<FactOf<"head">>>, atSec: number, x: number) {
    const [nearest] = [...(faces.get(atSec) ?? [])].sort(
        (a, b) => Math.abs(acrossOf(a).x - x) - Math.abs(acrossOf(b).x - x)
    );
    const near = nearest && Math.abs(acrossOf(nearest).x - x) < 0.1 ? faceCentre(nearest) : null;
    return near ?? { x, y: nearest ? faceCentre(nearest).y : 0.5 };
}

/** Where the camera stands from one sample to another. */
interface Hold {
    from: number;
    to: number;
    x: number;
    /** It gets there with a cut of the source and not by a move. */
    cut: boolean;
}

/** How bad it looks when the camera stands at `x`: nothing while the whole head has room, then more and more. */
function costAt({ x: head, width }: TrackPoint, x: number, shown: number): number {
    const room = clamp((shown - width) / 2, SAFE.least * shown, SAFE.most * shown);
    const off = Math.abs(clamp(head, shown / 2, 1 - shown / 2) - x);
    return (Math.max(0, off - room) / shown) ** 2 + 0.05 * (off / shown) ** 2;
}

/**
 * The calmest path that keeps the head whole. All of the clip is known, so the camera needs not wait for the head to
 * leave: of all ways to stand and to move the cheapest one is taken, and a move has its price.
 */
function holdsOf(track: readonly TrackPoint[], shown: number, isCut: (index: number) => boolean): Hold[] {
    const places = Array.from({ length: PLACES }, (_, index) => shown / 2 + ((1 - shown) * index) / (PLACES - 1));
    const back: number[][] = [];
    let sums = places.map(() => 0);

    for (const [index, item] of track.entries()) {
        const least = sums.indexOf(Math.min(...sums));
        const price = isCut(index) ? 0 : MOVE;
        back.push(sums.map((sum, place) => (sum <= sums[least] + price ? place : least)));
        sums = sums.map((sum, place) => Math.min(sum, sums[least] + price) + costAt(item, places[place], shown));
    }

    const holds: Hold[] = [];
    let place = sums.indexOf(Math.min(...sums));

    for (let index = track.length - 1; index >= 0; index--) {
        const first = holds[0];

        if (first?.x === places[place]) {
            first.from = index;
        } else {
            holds.unshift({ from: index, to: index, x: places[place], cut: false });
        }

        place = back[index][place];
    }

    return withoutShort(holds, track, isCut).map((hold) => ({ ...hold, cut: isCut(hold.from) }));
}

/**
 * Two moves right after each other look nervous, so a short hold goes to the neighbour that stands nearer. A cut of the
 * source is no move: a hold never goes to a neighbour over one, or a short shot would lose its head.
 */
function withoutShort(holds: readonly Hold[], track: readonly TrackPoint[], isCut: (index: number) => boolean): Hold[] {
    const list = holds.map((hold) => ({ ...hold }));
    const secondsOf = ({ from, to }: Hold) => track[to].atSec - track[from].atSec;

    for (;;) {
        const neighbours = (hold: Hold) => {
            const index = list.indexOf(hold);
            const after = list[index + 1];
            return [isCut(hold.from) ? undefined : list[index - 1], after && !isCut(after.from) ? after : undefined];
        };
        const short = list
            .filter((hold) => secondsOf(hold) < HOLD_SEC && neighbours(hold).some(Boolean))
            .sort((a, b) => secondsOf(a) - secondsOf(b))[0];

        if (!short) {
            return list;
        }

        const index = list.indexOf(short);
        const [before, after] = neighbours(short);
        const taker =
            !after || (before && Math.abs(before.x - short.x) <= Math.abs(after.x - short.x)) ? before : after;
        if (!taker) {
            return list;
        }

        taker.from = Math.min(taker.from, short.from);
        taker.to = Math.max(taker.to, short.to);
        list.splice(index, 1);
    }
}

/**
 * The face stays in the middle: one smooth way per shot of the source, with a cut of the camera where the source cuts.
 * Where the picture has room in height (closer than the full height), the height goes along.
 */
function followKeys({
    track,
    shown,
    closer,
    rest,
    isCut,
    cutAt,
}: {
    track: readonly TrackPoint[];
    shown: number;
    closer: number;
    /** The height of the picture that does not move. */
    rest: number;
    isCut: (index: number) => boolean;
    cutAt: (sec: number) => number;
}): FocusKey[] {
    const high = Math.min(1, 1 / closer);
    const shots: TrackPoint[][] = [];

    for (const [index, item] of track.entries()) {
        if (index === 0 || isCut(index)) {
            shots.push([]);
        }

        shots.at(-1)?.push(item);
    }

    let tolerance = KEY_TOLERANCE;

    // A shot never has less than one key, so more shots than the limit can not get under it with any tolerance.
    for (;;) {
        const keys = shots.flatMap((shot, shotIndex): FocusKey[] => {
            const path = followPath(shot, shown).map(
                (point): PathPoint => ({
                    atSec: point.atSec,
                    x: clamp(point.x, shown / 2, 1 - shown / 2),
                    y: high < 1 ? clamp(point.y, high / 2, 1 - high / 2) : rest,
                })
            );
            const thinned = thinPath(path, tolerance);
            // A shot in which nothing moves is one key.
            const still = thinned.every(
                (point) =>
                    Math.abs(point.x - thinned[0].x) <= tolerance && Math.abs(point.y - thinned[0].y) <= tolerance
            );
            return (still ? thinned.slice(0, 1) : thinned).map((point, index): FocusKey => {
                const startSec = shotIndex === 0 ? 0 : cutAt(point.atSec);
                const key = { atUs: at(index === 0 ? startSec : point.atSec), x: place(point.x), y: place(point.y) };

                if (index > 0) {
                    return { ...key, ease: "linear" };
                }

                return shotIndex > 0 ? { ...key, ease: "cut" } : key;
            });
        });

        if (keys.length <= FOCUS_TRACK_MAX || keys.length === shots.length) {
            return keys;
        }

        tolerance *= 1.5;
    }
}

/**
 * A cut that lands on the edge of a scene can stand before the last key of the shot that ends there. Those keys are left
 * out, or the camera would jump to the new shot, go back and come again.
 */
function inOrder(keys: readonly FocusKey[]): FocusKey[] {
    const list: FocusKey[] = [];

    for (const key of keys) {
        while (key.ease === "cut" && (list.at(-1)?.atUs ?? -1) >= key.atUs) {
            list.pop();
        }

        list.push(key);
    }

    return list;
}

/** A path of a very long source can have more keys than a track holds. The keys of the scenes of the clip stay. */
function withinLimit(keys: FocusKey[], spans: readonly LayoutSpan[]): FocusKey[] {
    if (keys.length <= FOCUS_TRACK_MAX) {
        return keys;
    }

    const fromUs = at(spans[0]?.fromSec ?? 0);
    const first = Math.max(
        0,
        keys.findLastIndex((key) => key.atUs <= fromUs)
    );
    return keys.slice(first, first + FOCUS_TRACK_MAX);
}

/** Where the face stands too close to the edge of the stream, and whether a little more zoom reaches it. */
function edgeOf(track: readonly TrackPoint[], shown: number, closer: number, stepSec: number) {
    const off = (item: TrackPoint, width: number) => Math.abs(clamp(item.x, width / 2, 1 - width / 2) - item.x) / width;
    const edged = track.filter((item) => off(item, shown) > IN_MIDDLE);
    const edgeSec = edged.length * stepSec;

    if (edgeSec < EDGE_SEC) {
        return { edgeSec };
    }

    // The width that would put nine of ten of those faces in the middle.
    const needed = edged.map((item) => (2 * Math.min(item.x, 1 - item.x)) / shown).sort((a, b) => a - b);
    const width = shown * needed[Math.floor(needed.length * 0.1)];
    const closerAtEdge = Math.ceil(((closer * shown) / width) * 20) / 20;
    const reached = edged.filter((item) => off(item, (shown * closer) / closerAtEdge) <= IN_MIDDLE).length;
    // A head that is set to one side can need a width below nothing: no zoom reaches that.
    const inRange = width > 0 && closerAtEdge > closer && closerAtEdge <= Math.min(2, closer + MORE_CLOSER);
    return inRange && reached >= 0.8 * edged.length ? { edgeSec, closerAtEdge } : { edgeSec };
}

/** The whole path before anything is drawn: the camera follows the face, or stands and moves only when it must. */
export function planCamera({ facts, shown: full, spans }: PlanCameraInput): CameraPath | undefined {
    const view = headViewOf(spans);
    const follow = view?.follow ?? "always";
    const shown = full / (view?.closer ?? 1);
    const y = place(view?.y ?? 0.5);
    // A head that shall stand to the right wants a camera that stands to the left of it.
    const track = trackOf(facts, spans, full, follow).map((item) => ({
        ...item,
        x: item.x - (view?.aside ?? 0) * shown,
    }));
    // A head is sampled a few times a second. Where a scene changes at that moment, the cut lands on its exact frame.
    const edges = spans.map((span) => span.fromSec);
    const cutAt = (sec: number) => edges.find((edge) => edge <= sec + 0.05 && sec - edge < 0.45) ?? sec;

    if (track.length === 0) {
        return undefined;
    }

    if (follow === "still") {
        const x = clamp(median(track.map((item) => item.x)), shown / 2, 1 - shown / 2);
        return { keys: [{ atUs: 0, x: place(x), y }], moves: 0, lostSec: 0, edgeSec: 0 };
    }

    const step = track.length > 1 ? median(track.slice(1).map((item, index) => item.atSec - track[index].atSec)) : 0;
    const isCut = (index: number) =>
        index > 0 && (track[index].cut || Math.abs(track[index].x - track[index - 1].x) > JUMP);
    // A jump after a hole is somebody who came back elsewhere, and the camera that follows glides there.
    const isSourceCut = (index: number) =>
        isCut(index) && (track[index].cut || track[index].atSec - track[index - 1].atSec < 1);
    const holds = holdsOf(track, shown, isCut);
    const keys: FocusKey[] = [{ atUs: 0, x: place(holds[0].x), y }];

    for (const [index, hold] of holds.slice(1).entries()) {
        const before = holds[index];

        if (hold.cut) {
            keys.push({ atUs: at(cutAt(track[hold.from].atSec)), x: place(hold.x), y, ease: "cut" });
            continue;
        }

        const lengthSec = clamp(Math.abs(hold.x - before.x) * 3, 0.5, 1);
        const middle = (track[before.to].atSec + track[hold.from].atSec) / 2;
        keys.push(
            { atUs: at(Math.max(0, middle - lengthSec / 2)), x: place(before.x), y },
            { atUs: at(middle + lengthSec / 2), x: place(hold.x), y }
        );
    }

    const follows = (sec: number) =>
        spans.some((span) => span.kind === "head" && sec >= span.fromSec && sec < span.toSec);
    const lost = track.filter((item) => follows(item.atSec) && Math.abs(item.x - 0.5) > full / 2).length;
    const chased =
        follow === "always"
            ? followKeys({ track, shown, closer: view?.closer ?? 1, rest: y, isCut: isSourceCut, cutAt })
            : null;
    const [accepted] = spans.flatMap((span) => (span.kind === "head" && span.path ? [span.path] : []));
    return {
        keys: accepted ? [...accepted] : withinLimit(inOrder(chased ?? keys), spans),
        moves: holds.filter((hold) => !hold.cut).length - 1,
        lostSec: lost * step,
        ...(chased ? edgeOf(track, shown, view?.closer ?? 1, step) : { edgeSec: 0 }),
    };
}

const at = (sec: number) => Math.round(sec * 1_000_000);
const place = (value: number) => Math.round(value * 10_000) / 10_000;
