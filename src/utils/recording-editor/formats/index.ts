import { ROWS } from "./index.generated";
import type { FrameFormat } from "./types";

/** Every frame format, in the order a person is offered them. */
export const FRAME_FORMATS: readonly FrameFormat[] = ROWS;

export function formatNamed(id: string): FrameFormat {
    const format = FRAME_FORMATS.find((row) => row.id === id);

    if (!format) {
        throw new Error(`No frame format "${id}". The formats are ${FRAME_FORMATS.map((row) => row.id).join(", ")}.`);
    }

    return format;
}

/** The format of an edit's canvas shape, or undefined for a shape that is no format ("source", "4:3", none). */
export function formatOfAspect(aspect: string | undefined): FrameFormat | undefined {
    return FRAME_FORMATS.find((row) => row.aspect === aspect);
}

export type { CanvasBox, FrameFormat, NotePlace, PixelSize } from "./types";
