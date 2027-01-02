import type { CANVAS_ASPECTS } from "../project";

/** A part of the canvas, each value 0..1 of its width or height, from the top left. */
export interface CanvasBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Where a note stands: `x` is its left edge, its middle or its right edge by `align`; `y` is its middle. */
export interface NotePlace {
    x: number;
    y: number;
    align: "left" | "center" | "right";
}

export interface PixelSize {
    width: number;
    height: number;
}

/** One shape a movie is made in. The axis of every value here is the frame format. */
export interface FrameFormat {
    id: "16x9" | "9x16" | "1x1" | (string & {});
    title: string;
    aspect: (typeof CANVAS_ASPECTS)[number];
    full: PixelSize;
    /** Half of `full`: what a preview is rendered in. */
    draft: PixelSize;
    fps: 30 | 60;
    /** Where texts may stand: outside it, a player or a platform covers the picture. */
    safe: CanvasBox;
    noteAt: NotePlace;
}
