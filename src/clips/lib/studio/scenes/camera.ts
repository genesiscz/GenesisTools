import { mixed } from "../paint/motion";
import { secondOf, soft } from "./clock";
import type { SceneValues } from "./data";
import type { Stage } from "./stage";
import { PLAIN_VIEW, type View } from "./view";

/** One clear movement in a shot, soft at both ends. */

type Camera = SceneValues["camera"];

/** Where the thing that matters stands in the picture: above the captions. */
const FOCUS_Y = 640;
const NEAR = 1.3;
const FAR = 0.72;

function within(view: View, { place }: Stage): View {
    const { top, bottom } = place.reach;
    // The lower edge of the picture stays where it is at its lowest, however near or far the camera is.
    const lowest = bottom + 960 - 960 / view.zoom;
    return { ...view, y: Math.min(lowest, Math.max(top, view.y)) };
}

/** The camera that shows a spot or an actor in the focus. */
function onto(stage: Stage, name: string | null, zoom: number, at: number): View {
    const point = name ? stage.pointOf(name, at) : null;

    if (!point) {
        return { ...PLAIN_VIEW, zoom };
    }

    const depth = Math.max(0.5, point.depth);
    const near = 1 + (zoom - 1) * depth;
    return within(
        {
            x: 540 + (point.x - 540) / depth,
            y: 960 + (point.y + (960 - FOCUS_Y) / near - 960) / depth,
            zoom,
        },
        stage
    );
}

const between = (from: View, to: View, share: number): View => ({
    x: mixed(from.x, to.x, share),
    y: mixed(from.y, to.y, share),
    // By its factor and not by its amount, so that the movement looks even.
    zoom: from.zoom * (to.zoom / from.zoom) ** share,
});

/** When the movement begins and ends in the shot. */
export function movingFrom({ at, move }: Camera, stage: Stage): { from: number; to: number } {
    const { seconds } = stage.clock;
    const from = at === null ? seconds * (move === "enter" ? 0.28 : 0.08) : secondOf(at, stage.clock);
    return { from, to: move === "enter" ? from + ENTER_SEC : Math.max(from + 0.8, seconds * 0.94) };
}

export const ENTER_SEC = 0.95;
/** The middle of the round hole that opens into the inside. */
export const ENTER_Y = 700;

export function cameraAt(camera: Camera, stage: Stage, at: number): View {
    const { move, to, from, zoom } = camera;
    const time = movingFrom(camera, stage);
    const share = soft(at, time.from, time.to);
    const { top, bottom } = stage.place.reach;

    switch (move) {
        case "hold": {
            // A hand that holds a camera: the layers move a little against each other.
            const drift = 16 * Math.sin(at * 0.55 + 0.4);
            const view = to || zoom ? onto(stage, to, zoom ?? 1, at) : PLAIN_VIEW;
            return { ...view, x: view.x + drift };
        }
        case "push": {
            // Only a part of the way up or down, so that nobody else is cut off at the edge.
            const end = onto(stage, to, zoom ?? NEAR, at);
            const kept = within(
                { ...end, x: mixed(PLAIN_VIEW.x, end.x, 0.8), y: mixed(PLAIN_VIEW.y, end.y, 0.7) },
                stage
            );
            return between(PLAIN_VIEW, kept, share);
        }
        case "pull": {
            const start = onto(stage, to, NEAR * 1.12, at);
            return between(start, within({ ...PLAIN_VIEW, zoom: zoom ?? FAR }, stage), share);
        }
        case "pan":
            return between(onto(stage, from, zoom ?? 1, at), onto(stage, to, zoom ?? 1, at), share);
        case "dive":
            return between(
                { ...PLAIN_VIEW, y: top },
                to ? onto(stage, to, zoom ?? 1, at) : { ...PLAIN_VIEW, y: bottom },
                share
            );
        case "rise":
            return between(
                { ...PLAIN_VIEW, y: bottom },
                to ? onto(stage, to, zoom ?? 1, at) : { ...PLAIN_VIEW, y: top },
                share
            );
        case "enter": {
            const near = Math.min(1, Math.max(0, (at - time.from) / (time.to - time.from)));
            const own = (to ? stage.pointOf(to, at) : null) ?? { x: 540, y: ENTER_Y };
            const aside = soft(near, 0, 0.8);
            const zoom2 = 1 + 5 * near ** 2.6;
            // The thing keeps its place in the picture at first and moves to the middle of the hole that opens.
            const [x, y] = [mixed(own.x, 540, aside), mixed(own.y, ENTER_Y, aside)];
            return { x: own.x - (x - 540) / zoom2, y: own.y - (y - 960) / zoom2, zoom: zoom2 };
        }
    }
}
