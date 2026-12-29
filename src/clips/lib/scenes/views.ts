import { sharedArea, WHOLE } from "../crop";
import type { Box } from "../facts";
import { median } from "../motion";
import { sidesOf } from "./lines";
import { type Picture, type Pictures, SIZE, secondOf } from "./pictures";
import { likeness, type Room, roomOf, usualOf } from "./presence";
import { clearnessOf, type Face, someOf, windowAround } from "./window-finder";

/** One place where the camera stands: a window over the game, or the whole picture. */
export interface View {
    kind: "window" | "full";
    box: Box;
    room: Room;
    /** 0..1: how clear its edges are; for the whole picture, how still the room is. */
    sure: number;
    /** 0..1: how much of it is a camera and not a video that somebody watches: small and still. */
    own: number;
    /** The seconds in which it is in the picture. Whoever is there longest is the streamer. */
    seconds: number;
    /** How it usually looks. */
    usual: Picture;
}

/** Above this the window is in the picture (the numbers stand at `likeness`). */
export const THERE = 0.66;
const MIN_FACES = 5;
const FACES_APART_SEC = 2;
/** Shorter than this and nobody can tell a window from a chance. */
const MIN_VIEW_SEC = 1.2;
const MOST_TRACKS = 14;
const DEEPEST = 4;
/** A face this tall belongs to somebody who fills the picture, and no window has edges around him. */
const FULL_FACE = 0.15;
/** So much of the picture stands still when a camera on a desk fills it. A cut scene of a game moves its camera. */
const FULL_STILL = 0.3;
/** A window with sides as clear as this is looked for in the whole clip. */
const CLEAR = 0.7;
/** So many faces of a track lie in a window that is theirs. */
const MOSTLY = 0.8;
/** Two boxes that share this much are the same window. */
const SAME = 0.82;

/** Faces of one person: near each other in time, place and size. */
function tracksOf(faces: readonly Face[]): Face[][] {
    const tracks: Face[][] = [];

    for (const face of [...faces].sort((a, b) => a.atSec - b.atSec)) {
        const track = tracks.findLast((other) => {
            const last = other[other.length - 1];
            const apart = Math.hypot(
                last.box.x + last.box.width / 2 - face.box.x - face.box.width / 2,
                last.box.y + last.box.height / 2 - face.box.y - face.box.height / 2
            );
            const ratio = last.box.width / Math.max(0.001, face.box.width);
            const gap = face.atSec - last.atSec;
            return (
                gap > 0 &&
                gap <= FACES_APART_SEC &&
                apart < 1.2 * Math.max(last.box.width, face.box.width) &&
                ratio > 0.6 &&
                ratio < 1.7
            );
        });

        if (track) {
            track.push(face);
        } else {
            tracks.push([face]);
        }
    }

    const weight = (track: Face[]) => track.reduce((sum, { box }) => sum + box.width * box.height, 0);
    return tracks.filter((track) => track.length >= MIN_FACES).sort((a, b) => weight(b) - weight(a));
}

/** A living face changes by more than this from one second to the next; a painted one only when somebody passes it. */
const ALIVE = 1.6;

/** A face on a poster, a menu or a loading screen looks at nobody. */
function isAlive(faces: readonly Face[], pictures: readonly Picture[]): boolean {
    const usual = (of: (box: Box) => number) => median(faces.map(({ box }) => of(box)));
    const { left, top, right, bottom } = sidesOf({
        x: usual((box) => box.x),
        y: usual((box) => box.y),
        width: usual((box) => box.width),
        height: usual((box) => box.height),
    });
    const used = someOf(pictures, 24);
    const changes = used.slice(1).map((picture, index) => {
        let off = 0;

        for (let y = top; y < bottom; y++) {
            for (let x = left; x < right; x++) {
                const point = y * SIZE.width + x;
                off += Math.abs(picture[point] - used[index][point]);
            }
        }

        return off / Math.max(1, (right - left) * (bottom - top));
    });
    return median(changes) >= ALIVE;
}

/** The runs of pictures that are not explained yet, long enough to look at. */
function runsOf(open: readonly boolean[], stepSec: number): Array<[from: number, to: number]> {
    const runs: Array<[number, number]> = [];

    for (const [index, isOpen] of open.entries()) {
        const last = runs.at(-1);

        if (isOpen && last && last[1] === index) {
            last[1] = index + 1;
        } else if (isOpen) {
            runs.push([index, index + 1]);
        }
    }

    return runs.filter(([from, to]) => (to - from) * stepSec >= MIN_VIEW_SEC);
}

/**
 * Every place where the camera stands in these pictures, found from the faces. A track of faces can cross a change: a
 * window that moves by less than a face. So what the first window does not explain is looked at again by itself. A
 * window that is clear in one part of the clip helps to find it where it is not, so all is looked at twice.
 */
export function findViews(pictures: Pictures, faces: readonly Face[], known: readonly Box[] = []): View[] {
    const first = lookOnce(pictures, faces, known);
    const clear = first.flatMap((view) => (view.kind === "window" && view.sure >= CLEAR ? [view.box] : []));
    return clear.length > 0 ? lookOnce(pictures, faces, [...known, ...clear]) : first;
}

function lookOnce(pictures: Pictures, faces: readonly Face[], known: readonly Box[]): View[] {
    const views: View[] = [];
    const { stepSec } = pictures;
    const indexOf = (sec: number) => Math.round((sec - pictures.fromSec) / stepSec);

    /** A window that is known already, from this clip or from another one, before a new guess around the same face. */
    const knownAround = (own: readonly Face[], seen: readonly Picture[]) => {
        const boxes = [...views.flatMap((view) => (view.kind === "window" ? [view.box] : [])), ...known];
        return boxes
            .filter((box) => own.filter((face) => holds(box, face.box)).length >= MOSTLY * own.length)
            .flatMap((box) => {
                const sure = clearnessOf(box, seen);
                return sure === null ? [] : [{ box, sure }];
            })
            .sort((a, b) => b.sure - a.sure)[0];
    };

    const look = (from: number, to: number, own: readonly Face[], depth: number): void => {
        const seen = pictures.list.slice(from, to);
        const inside = own.filter(({ atSec }) => indexOf(atSec) >= from && indexOf(atSec) < to);

        if (inside.length < MIN_FACES || seen.length * stepSec < MIN_VIEW_SEC) {
            return;
        }

        if (!isAlive(inside, seen)) {
            return;
        }

        const found = knownAround(inside, seen) ?? windowAround(inside, seen);
        const tall = median(inside.map(({ box }) => box.height)) >= FULL_FACE;
        const box = found?.box ?? (tall ? WHOLE : null);
        const first = box ? roomOf(box, seen) : null;
        const there = first ? seen.map((picture) => likeness(first, picture) >= THERE) : seen.map(() => false);
        const shown = seen.filter((_, index) => there[index]);
        const isSteady = shown.length * stepSec >= MIN_VIEW_SEC && shown.length >= 0.5 * seen.length;
        const room = box && isSteady ? roomOf(box, shown) : null;

        if (box && room && (found || room.still >= FULL_STILL)) {
            views.push({
                kind: found ? "window" : "full",
                box,
                room,
                sure: found ? found.sure : Math.min(1, room.still / 0.6),
                own: room.still * (found ? 1 - box.width * box.height : 1),
                seconds: pictures.list.filter((picture) => likeness(room, picture) >= THERE).length * stepSec,
                usual: usualOf(shown),
            });

            for (const [start, end] of runsOf(
                seen.map((picture) => likeness(room, picture) < THERE),
                stepSec
            )) {
                if (end - start < seen.length) {
                    look(from + start, from + end, inside, depth + 1);
                }
            }

            return;
        }

        // Two windows in one track blur each other. Half of it holds one of them more clearly.
        if (depth < DEEPEST && seen.length * stepSec >= 2 * MIN_VIEW_SEC) {
            const middle = Math.floor((from + to) / 2);
            look(from, middle, inside, depth + 1);
            look(middle, to, inside, depth + 1);
        }
    };

    for (const track of tracksOf(faces).slice(0, MOST_TRACKS)) {
        const from = Math.max(0, indexOf(track[0].atSec));
        const to = Math.min(pictures.list.length, indexOf(track[track.length - 1].atSec) + 1);
        const open = pictures.list.slice(from, to).map((picture, index) => {
            const atSec = secondOf(pictures, from + index);
            const face = track.find((item) => Math.abs(item.atSec - atSec) <= stepSec / 2);
            return !views.some((view) => (!face || isOf(view, face.box)) && likeness(view.room, picture) >= THERE);
        });

        for (const [start, end] of runsOf(open, stepSec)) {
            look(from + start, from + end, track, 0);
        }
    }

    return merged(views);
}

/** Whether a face is the one of a view. A small face in front of a full camera is one of a window on it. */
const isOf = (view: View, face: Box) =>
    holds(view.box, face) && (view.kind === "window" || face.height >= FULL_FACE * 0.7);

const holds = (outer: Box, { x, y, width, height }: Box) =>
    x + width / 2 >= outer.x &&
    x + width / 2 <= outer.x + outer.width &&
    y + height / 2 >= outer.y &&
    y + height / 2 <= outer.y + outer.height;

/** The clearest of several finds of one window. */
function merged(views: readonly View[]): View[] {
    const kept: View[] = [];

    for (const view of [...views].sort((a, b) => b.sure * b.room.still - a.sure * a.room.still)) {
        const isSame = (other: View) =>
            other.kind === view.kind &&
            sharedArea(other.box, view.box) >= SAME &&
            // Two people can fill the picture one after the other: he, and somebody whom he watches.
            likeness(other.room, view.usual) >= THERE;

        if (!kept.some(isSame)) {
            kept.push(view);
        }
    }

    return kept;
}
