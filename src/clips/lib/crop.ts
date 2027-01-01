import type { Box } from "./facts";

export interface Size {
    width: number;
    height: number;
}

export const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export const middleOf = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** The part that two boxes share, 0..1 of what they cover together. */
export function sharedArea(a: Box, b: Box): number {
    const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    const both = Math.max(0, width) * Math.max(0, height);
    const together = a.width * a.height + b.width * b.height - both;
    // Two boxes without any area share nothing: 0 / 0 would fail every threshold without saying why.
    return together > 0 ? both / together : 0;
}

export const place = (value: number) => Math.round(value * 10_000) / 10_000;

/** Width over height of a crop in shares of the source, for a picture of `aspect` in pixels. */
const shapeOf = (aspect: number, source: Size) => (aspect * source.height) / source.width;

/** The largest part of `within` that has the shape `aspect` (width over height in pixels), around `centre`. */
export function cropOf({
    within,
    aspect,
    centre,
    source,
}: {
    within: Box;
    aspect: number;
    centre: { x: number; y: number };
    source: Size;
}): Box {
    const shape = shapeOf(aspect, source);
    const width = Math.min(within.width, within.height * shape);
    const height = width / shape;
    return {
        x: place(clamp(centre.x - width / 2, within.x, within.x + within.width - width)),
        y: place(clamp(centre.y - height / 2, within.y, within.y + within.height - height)),
        width: place(width),
        height: place(height),
    };
}

/** The same part of a picture, cut `times` closer around a point of it. */
export function nearer(box: Box, centre: { x: number; y: number }, times: number): Box {
    const width = Math.min(1, box.width / times);
    const height = Math.min(1, box.height / times);
    return {
        x: clamp(centre.x - width / 2, Math.min(box.x, 1 - width), Math.max(box.x, box.x + box.width - width)),
        y: clamp(centre.y - height / 2, Math.min(box.y, 1 - height), Math.max(box.y, box.y + box.height - height)),
        width,
        height,
    };
}

/** The crop on the way from one to the other, in the shape that the picture has at that moment. */
export function cropBetween({
    from,
    to,
    share,
    aspect,
    source,
}: {
    from: Box;
    to: Box;
    share: number;
    aspect: number;
    source: Size;
}): Box {
    const on = (a: number, b: number) => a + (b - a) * share;
    const height = on(from.height, to.height);
    const width = height * shapeOf(aspect, source);
    const centre = on(middleOf(from).x, middleOf(to).x);
    return {
        x: place(clamp(centre - width / 2, 0, 1 - width)),
        y: place(clamp(on(from.y, to.y), 0, 1 - height)),
        width: place(width),
        height: place(height),
    };
}

/** How much of `box` a crop shows, 0..1. */
function shownPart(box: Box, crop: Box): number {
    const width = Math.min(box.x + box.width, crop.x + crop.width) - Math.max(box.x, crop.x);
    const height = Math.min(box.y + box.height, crop.y + crop.height) - Math.max(box.y, crop.y);
    return (Math.max(0, width) * Math.max(0, height)) / Math.max(1e-6, box.width * box.height);
}

/** Room between the game and the webcam window: its frame and its shadow belong to the window. */
const WEBCAM_ROOM = { x: 0.008, y: 0.014 };
/** Boxes are rounded, so this much of a window in the crop is none of it. */
const ROUNDING = 0.002;
/** Room between the edge of the crop and something that stays out of it or is whole in it. */
const ROOM = 0.006;
/** The game is never drawn larger than this share of its height allows: beyond it, too little of it is left. */
const LEAST_HEIGHT = 0.74;
const HEIGHT_STEP = 0.02;
/** A thing is gone when no more than this of it shows, and whole when no more than this of it is missing. */
const TRACE = { shown: 0.004, missing: 0.02 };
/** A line is read, so it loses less. */
const LINE_MISSING = 0.005;
/**
 * What is worse than what. The webcam in the game half is a mistake at any price. A cut line of the game and a cut
 * overlay cost more than the largest zoom, and a cut panel costs the most of all: it is what the moment is about. A
 * whole overlay is only a little worse than none, and so is a part of a streamer who stands in front of the game. Where
 * nothing speaks for a place, the part that moves most wins.
 */
const COST = {
    webcam: 4,
    cutPanel: 1.2,
    cutLine: 0.8,
    cutOverlay: 0.5,
    person: 0.9,
    motion: 0.3,
    wholeOverlay: 0.03,
    zoom: 1.4,
    aside: 1,
    up: 0.3,
};

export interface GameView {
    /** Width over height of the game half in pixels. */
    aspect: number;
    source: Size;
    /** The cameras of the source. None of them shows in the game half. */
    windows: readonly Box[];
    /** The part of the source that shows the game: without the bars beside it. */
    picture: Box;
    /** Overlays that stand still: each is whole or gone, never half. */
    still: readonly Box[];
    /** Lines that a viewer reads: whole. */
    lines: readonly Box[];
    /** Boards of the game that open for a while: whole. */
    panels: readonly Box[];
    /** The streamer where he stands cut out in front of the game: he shows in the other half already. */
    persons: readonly Box[];
    /** How much of all change each column of the source has, from the left. Empty when nothing was measured. */
    moving: readonly number[];
    /** The game is never drawn larger than this share of its height allows. Absent: 0.74. */
    least?: number;
}

/** Whether a crop shows all of something, as far as anybody can tell. */
export const showsAll = (crop: Box, box: Box): boolean => shownPart(box, crop) >= 1 - PANEL_MISSING;
/** Its box is drawn around its words, with room for a frame that may be smaller. */
const PANEL_MISSING = 0.06;

/** The share of all change between two places of the picture. */
function movingIn(moving: readonly number[], from: number, to: number): number {
    return moving.reduce((sum, share, column) => {
        const left = column / moving.length;
        const right = (column + 1) / moving.length;
        const shown = Math.max(0, Math.min(to, right) - Math.max(from, left)) * moving.length;
        return sum + share * shown;
    }, 0);
}

/** The part of the game that shows most of it and cuts nothing in half, and how much is still wrong with it. */
export function gameCut(view: GameView): { crop: Box; cost: number } {
    const {
        aspect,
        source,
        windows,
        picture,
        still,
        lines,
        panels,
        persons,
        moving,
        least: smallest = LEAST_HEIGHT,
    } = view;
    const shape = shapeOf(aspect, source);
    const most = Math.min(picture.height, picture.width / shape);
    const cameras = windows.map(
        (box): Box => ({
            x: box.x - WEBCAM_ROOM.x,
            y: box.y - WEBCAM_ROOM.y,
            width: box.width + 2 * WEBCAM_ROOM.x,
            height: box.height + 2 * WEBCAM_ROOM.y,
        })
    );
    const things = [...still, ...lines, ...panels, ...persons];
    const middle = middleOf(picture);

    /** The part of the cost that needs no look at what stands in the picture. */
    const shift = (crop: Box) =>
        COST.zoom * (1 - crop.height / most) +
        COST.aside * Math.abs(middleOf(crop).x - middle.x) +
        COST.up * Math.abs(middleOf(crop).y - middle.y);
    const cost = (crop: Box) => {
        const seen = cameras.reduce((sum, window) => sum + shownPart(window, crop), 0);
        const overlays = still.map((box) => shownPart(box, crop));
        const cut = overlays.filter((part) => part > TRACE.shown && part < 1 - TRACE.missing).length;
        const whole = overlays.filter((part) => part >= 1 - TRACE.missing).length;
        return (
            (seen > ROUNDING ? COST.webcam * (1 + seen) : 0) +
            COST.cutPanel * panels.reduce((sum, box) => sum + (showsAll(crop, box) ? 0 : 2 - shownPart(box, crop)), 0) +
            COST.person * persons.reduce((sum, box) => sum + shownPart(box, crop), 0) +
            COST.cutLine * lines.filter((box) => shownPart(box, crop) < 1 - LINE_MISSING).length +
            COST.cutOverlay * cut +
            COST.wholeOverlay * whole
        );
    };
    let best = { crop: picture, cost: Number.POSITIVE_INFINITY };

    for (let share = 1; share >= smallest; share -= HEIGHT_STEP) {
        const height = most * share;
        const width = height * shape;
        const columns = moving.map((_, column) => column / moving.length).filter((x) => x + width <= 1);
        const busiest = columns.reduce((best, x) => Math.max(best, movingIn(moving, x, x + width)), 0);
        const calm = ({ x }: Box) =>
            busiest > 0 ? COST.motion * Math.max(0, 1 - movingIn(moving, x, x + width) / busiest) : 0;
        // The best place touches the middle or the edge of something, or stands where the most moves.
        const xs = [
            ...columns,
            middle.x - width / 2,
            ...cameras.flatMap((window) => [window.x - width, window.x + window.width]),
            ...things.flatMap((box) => edges(box.x, box.width, width)),
        ];
        const ys = [
            middle.y - height / 2,
            ...cameras.flatMap((window) => [window.y - height, window.y + window.height]),
            ...things.flatMap((box) => edges(box.y, box.height, height)),
        ];
        const lefts = new Set(xs.map((x) => clamp(x, picture.x, picture.x + picture.width - width)));
        const tops = new Set(ys.map((y) => clamp(y, picture.y, picture.y + picture.height - height)));

        for (const x of lefts) {
            for (const y of tops) {
                const crop = { x, y, width, height };
                const least = shift(crop) + calm(crop);
                const value = least < best.cost ? least + cost(crop) : least;

                if (value < best.cost - 1e-9) {
                    best = { crop, cost: value };
                }
            }
        }
    }

    const { x, y, width, height } = best.crop;
    return { crop: { x: place(x), y: place(y), width: place(width), height: place(height) }, cost: best.cost };
}

/** Where a crop of this length starts so that a thing is just out of it or just whole in it, on either side. */
const edges = (start: number, length: number, crop: number): number[] => [
    start - ROOM - crop,
    start - ROOM,
    start + length + ROOM,
    start + length + ROOM - crop,
];
