import type { FactsFile } from "./facts";
import {
    type CameraKeys,
    cameraIn,
    clamp,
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
/** Farther than this between two samples is another scene, and a camera that travels there shows only the way. */
const JUMP = 0.3;

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** The largest head of the next sample is this much wider or narrower: the picture changed its angle there. */
const NEW_ANGLE = 1.4;

interface TrackPoint {
    atSec: number;
    x: number;
    /** The width of the whole head, 0..1. */
    width: number;
    /** The first sample of another camera angle of the source. */
    cut: boolean;
}

/**
 * One head per sampled frame: the largest. Outside a webcam scene a tiny face is no person, so the camera does not go
 * to it.
 */
function trackOf(facts: FactsFile, spans: readonly LayoutSpan[], shown: number): TrackPoint[] {
    const frames = new Map<number, { x: number; width: number; area: number }>();
    const heads = headsIn(facts, 0, facts.durationSec).filter(
        (head) => head.box.height >= MIN_PERSON_HEAD || cameraIn(layoutAt(spans, head.atSec)) !== null
    );

    for (const head of heads) {
        const area = head.box.width * head.box.height;
        const known = frames.get(head.atSec);

        if (!known || area > known.area) {
            frames.set(head.atSec, { ...acrossOf(head), area });
        }
    }

    // With two people the largest head is whoever leans in; the camera goes to who speaks, or between both.
    const pair = followTalker(twoPeople(facts, shown));
    const raw = [...frames]
        .map(([atSec, { x, width, area }]) => {
            const target = cameraIn(layoutAt(spans, atSec)) ? x : (pair.get(atSec) ?? x);
            return { atSec, x: target, width, size: Math.sqrt(area), shot: 0 };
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
            width: median(near.map((other) => other.width)),
            cut: index > 0 && raw[index - 1].shot !== item.shot,
        };
    });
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

/** The whole path before anything is drawn: the camera stands, and moves with easing when that shows more of the head. */
export function planCamera({ facts, shown: full, spans }: PlanCameraInput): CameraPath | undefined {
    const view = headViewOf(spans);
    const shown = full / (view?.closer ?? 1);
    const y = place(view?.y ?? 0.5);
    // A head that shall stand to the right wants a camera that stands to the left of it.
    const track = trackOf(facts, spans, full).map((item) => ({ ...item, x: item.x - (view?.aside ?? 0) * shown }));
    // A head is sampled a few times a second. Where a scene changes at that moment, the cut lands on its exact frame.
    const edges = spans.map((span) => span.fromSec);
    const cutAt = (sec: number) => edges.find((edge) => edge <= sec + 0.05 && sec - edge < 0.45) ?? sec;

    if (track.length === 0) {
        return undefined;
    }

    if (view?.still) {
        const x = clamp(median(track.map((item) => item.x)), shown / 2, 1 - shown / 2);
        return { keys: [{ atUs: 0, x: place(x), y }], moves: 0, lostSec: 0 };
    }

    const isCut = (index: number) =>
        index > 0 && (track[index].cut || Math.abs(track[index].x - track[index - 1].x) > JUMP);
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
    const step = track.length > 1 ? median(track.slice(1).map((item, index) => item.atSec - track[index].atSec)) : 0;
    const [accepted] = spans.flatMap((span) => (span.kind === "head" && span.path ? [span.path] : []));
    return {
        keys: accepted ? [...accepted] : keys,
        moves: holds.filter((hold) => !hold.cut).length - 1,
        lostSec: lost * step,
    };
}

const at = (sec: number) => Math.round(sec * 1_000_000);
const place = (value: number) => Math.round(value * 10_000) / 10_000;
