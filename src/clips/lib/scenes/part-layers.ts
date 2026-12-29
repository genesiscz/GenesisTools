import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { Size } from "../crop";
import type { Box } from "../facts";
import type { PlacedPart } from "./arrange";
import { COVER_EDGE } from "./backdrop";
import { LAYER_NAMES } from "./layouts";

const round = (value: number) => Math.round(value * 100_000) / 100_000;
/** The corner of a card, as a share of its shorter side. */
const CORNER = 0.09;
/** A backdrop is light without a shape. A cover is just soft enough to be a wall, and its edge fades out. */
const SOFT = { backdrop: { soft: 0.6 }, cover: { soft: 0.18, corner: COVER_EDGE } } as const;

/** So much further than its place a part reaches on each side, so that rounding shows no line of the stream beside it. */
const OVER_PX = 2;

/** The width and the crop with which a layer covers its place. Its height follows from the shape of its crop. */
function covering({ source: crop, canvas: at }: PlacedPart, { source, canvas }: Picture): { width: number; crop: Box } {
    const width = Math.min(1, round(at.width + (2 * OVER_PX) / canvas.width));
    const aspect = (width * canvas.width) / (at.height * canvas.height + 2 * OVER_PX);
    const wide = Math.min(crop.width, (aspect * crop.height * source.height) / source.width);
    return {
        width,
        crop: { ...crop, x: round(crop.x + (crop.width - wide) / 2), width: Math.floor(wide * 1e5) / 1e5 },
    };
}

interface Picture {
    source: Size;
    canvas: Size;
}

/**
 * The parts of a stretch as layers of the movie, the lowest first. With the sizes of the two pictures each part covers its
 * place to the last pixel: the stream itself lies under them.
 */
export function partLayers(
    {
        fromSec,
        toSec,
        parts,
    }: {
        fromSec: number;
        toSec: number;
        parts: readonly PlacedPart[];
    },
    picture?: Picture
): EditOp[] {
    return parts.map((placed): EditOp => {
        const { part, source, canvas, shape, role } = placed;
        return {
            op: "layerAdd",
            kind: "video",
            source: "movie",
            name: LAYER_NAMES[role ?? part],
            crop: source,
            x: round(canvas.x + canvas.width / 2),
            y: round(canvas.y + canvas.height / 2),
            width: canvas.width,
            ...(picture && shape === "rect" && !role ? covering(placed, picture) : {}),
            startUs: Math.round(fromSec * 1e6),
            endUs: Math.round(toSec * 1e6),
            ...(shape === "circle" ? { shape } : {}),
            ...(shape === "rounded" ? { corner: CORNER } : {}),
            ...(role ? SOFT[role] : {}),
        };
    });
}
