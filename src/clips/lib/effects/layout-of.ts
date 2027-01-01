import type { ClipEffect } from "../clip-effect";
import { squareLayout } from "./square-layout";
import { wideLayout } from "./wide-layout";

/**
 * The effect that lays out every clip of a shape by itself. The clip's own shape has none: there a person takes one of
 * several layouts. A shape without a row shows the whole picture of the stream.
 */
const BY_ITSELF: readonly ClipEffect[] = [wideLayout, squareLayout];

export const layoutEffectOf = (format: string): ClipEffect | undefined =>
    BY_ITSELF.find(({ formats }) => formats !== "all" && formats.includes(format));
