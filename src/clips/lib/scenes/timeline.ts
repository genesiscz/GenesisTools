import type { Box } from "../facts";
import { type Picture, type Pictures, secondOf } from "./pictures";
import { likeness } from "./presence";
import { THERE, type View } from "./views";

/** A stretch in which the camera stands in one place; null: it is not in the picture. */
export interface Stretch {
    fromSec: number;
    toSec: number;
    view: View | null;
    /** Where the streamer stands cut out in front of the game. He has no window, so there is no view of him. */
    person?: Box;
    /** The game beside the camera is on pause. */
    paused?: boolean;
    /** 0..1: how much the pictures of the stretch look like it. */
    sure: number;
}

/** Without a camera a picture counts a little less than one in which a window is just there. */
const NOBODY = THERE - 0.11;
/** A window that is there counts so much at least, and up to 1 for the one that is there longest. */
const SEEN = 0.75;
/** A camera that fills the picture hides nothing, but a page with a person on it looks like one. */
const FULL_WORTH = 0.75;
/** What a change costs, in seconds of pictures that say so: a window that is covered for a moment is no change. */
const CHANGE_SEC = 0.6;
/** By how much a picture usually speaks for one view against another. */
const USUAL_GAIN = 0.25;

/**
 * How much a view is the streamer: he is in the clip longest. A donation that plays a video, a guest and somebody whom
 * he watches are there for less of it.
 */
const worthOf = ({ kind, box, seconds }: View) =>
    seconds * (kind === "full" ? FULL_WORTH : 1 - 0.7 * box.width * box.height);

/** How well each view fits a picture. The last one is "nobody". */
export function fitsOf(views: readonly View[], picture: Picture): number[] {
    const most = Math.max(1e-6, ...views.map(worthOf));
    return [
        ...views.map((view) => {
            const like = likeness(view.room, picture);
            return like >= THERE ? SEEN + (1 - SEEN) * (worthOf(view) / most) : like;
        }),
        NOBODY,
    ];
}

/** Which view each picture shows, so that the whole story has few changes. */
export function labelsOf(views: readonly View[], { list, stepSec }: Pictures): number[] {
    const cost = (CHANGE_SEC / stepSec) * USUAL_GAIN;
    const from: number[][] = [];
    let best = Array.from({ length: views.length + 1 }, () => 0);

    for (const picture of list) {
        const fit = fitsOf(views, picture);
        const most = Math.max(...best);
        const top = best.indexOf(most);
        from.push(best.map((value, state) => (value >= most - cost ? state : top)));
        best = best.map((value, state) => Math.max(value, most - cost) + fit[state]);
    }

    const labels: number[] = [];
    let state = best.indexOf(Math.max(...best));

    for (let index = list.length - 1; index >= 0; index--) {
        labels[index] = state;
        state = from[index][state];
    }

    return labels;
}

/** The labels as stretches, in seconds of the movie. */
export function stretchesOf(views: readonly View[], pictures: Pictures, durationSec: number): Stretch[] {
    const stretches: Array<Stretch & { state: number; count: number }> = [];

    for (const [index, state] of labelsOf(views, pictures).entries()) {
        const last = stretches.at(-1);
        const view = views[state] ?? null;
        const fit = view ? likeness(view.room, pictures.list[index]) : 1;

        if (last && last.state === state) {
            last.toSec = secondOf(pictures, index + 1);
            last.sure += fit;
            last.count++;
        } else {
            const fromSec = secondOf(pictures, index);
            stretches.push({ fromSec, toSec: secondOf(pictures, index + 1), view, sure: fit, state, count: 1 });
        }
    }

    const last = stretches.at(-1);

    if (last) {
        last.toSec = durationSec;
    }

    return stretches.map(({ fromSec, toSec, view, sure, count }) => ({
        fromSec,
        toSec,
        view,
        sure: Math.min(1, sure / count) * (view?.sure ?? 1),
    }));
}

/** He leans, stands up and leaves his chair, and the full picture then hardly looks like itself for a while. */
const LOST_SEC = 4;

/**
 * One stretch for each place of the camera. A person who only moves in the picture gives several views of one room, and
 * they are the same scene. `isSame` compares two views.
 */
export function oneForEach(stretches: readonly Stretch[], isSame: (a: View, b: View) => boolean): Stretch[] {
    const known: View[] = [];
    const named = stretches.map((stretch) => {
        const { view } = stretch;
        const first = view && known.find((other) => isSame(other, view));

        if (view && !first) {
            known.push(view);
        }

        return { ...stretch, view: first ?? view };
    });
    const list: Stretch[] = [];

    for (const [index, stretch] of named.entries()) {
        const last = list.at(-1);
        const next = named[index + 1];
        const isLost =
            stretch.view === null &&
            last?.view?.kind === "full" &&
            next?.view === last.view &&
            stretch.toSec - stretch.fromSec <= LOST_SEC;

        if (last && (isLost || last.view === stretch.view)) {
            const [before, now] = [last.toSec - last.fromSec, stretch.toSec - stretch.fromSec];
            last.sure = isLost ? last.sure : (last.sure * before + stretch.sure * now) / Math.max(0.01, before + now);
            last.toSec = stretch.toSec;
        } else {
            list.push({ ...stretch });
        }
    }

    return list;
}

/**
 * The stretches without a short one: whoever watches needs about two seconds to understand a layout. The shortest goes
 * first, and its time belongs to the longer neighbour, or to both when they show the same.
 *
 * At the start and the end of a clip only one change is near it, so there a camera in another place stays from `edgeSec`
 * on: with the layout of its neighbour the clip would begin on a piece of the game, without his face.
 */
export function calmed(
    stretches: readonly Stretch[],
    { leastSec, edgeSec }: { leastSec: number; edgeSec: number }
): Stretch[] {
    const list = stretches.map((stretch) => ({ ...stretch }));
    const length = ({ fromSec, toSec }: Stretch) => toSec - fromSec;
    const isShort = (stretch: Stretch, index: number) => {
        const isEdge = stretch.view !== null && (index === 0 || index === list.length - 1);
        return length(stretch) < (isEdge ? edgeSec : leastSec);
    };

    while (list.length > 1) {
        const [short] = list.filter(isShort).sort((a, b) => length(a) - length(b));

        if (!short) {
            break;
        }

        const index = list.indexOf(short);
        const before = list[index - 1];
        const after = list[index + 1];

        if (before && after && before.view === after.view) {
            before.toSec = after.toSec;
            list.splice(index, 2);
        } else if (before && (!after || length(before) >= length(after))) {
            before.toSec = short.toSec;
            list.splice(index, 1);
        } else {
            after.fromSec = short.fromSec;
            list.splice(index, 1);
        }
    }

    return list;
}
