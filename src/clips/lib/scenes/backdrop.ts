import { clamp, cropOf, place, WHOLE } from "../crop";
import { type ArrangeInput, type PlacedPart, placedOn } from "./arrange";
import { cutTexts } from "./head-room";
import type { Part } from "./layouts";

/** A backdrop reaches this far under the picture, so that rounding never leaves a line between them. */
const UNDER = 0.004;
/** Where the light of a backdrop comes from, as shares of the height of its part: a wall and a lamp stand high. */
const LIGHT = { above: 0.3, below: 0.5 };

/**
 * What the rows leave free, above and below them: a soft copy of the whole part over the whole width, so that the light
 * of the room goes on there.
 */
export function backdrops(
    part: Part,
    rows: readonly PlacedPart[],
    { boxes, source, canvas }: ArrangeInput
): PlacedPart[] {
    const within = boxes[part] ?? WHOLE;
    const top = Math.min(...rows.map((row) => row.canvas.y)) + UNDER;
    const bottom = Math.max(...rows.map((row) => row.canvas.y + row.canvas.height)) - UNDER;
    const soft = (y: number, height: number, light: number): PlacedPart[] =>
        height <= 2 * UNDER
            ? []
            : [
                  {
                      part,
                      source: cropOf({
                          within,
                          aspect: canvas.width / (height * canvas.height),
                          centre: { x: within.x + within.width / 2, y: within.y + light * within.height },
                          source,
                      }),
                      canvas: { x: 0, y: place(y), width: 1, height: place(height) },
                      shape: "rect",
                      role: "backdrop",
                  },
              ];
    return [...soft(0, top, LIGHT.above), ...soft(bottom, 1 - bottom, LIGHT.below)];
}

/** The edge of a cover fades out over this share of its shorter side, and the text stands inside of it. */
export const COVER_EDGE = 0.22;

/** A text of the stream that the window cuts in half goes behind a piece of the wall that stands below it. */
export function coversOn(rows: readonly PlacedPart[], { boxes, facts, span }: ArrangeInput): PlacedPart[] {
    const [window] = rows;
    const { camera } = boxes;

    if (!camera) {
        return [];
    }

    return cutTexts({ facts, span, box: camera, window: window.source }).flatMap((text): PlacedPart[] => {
        const edge = (COVER_EDGE * text.height) / (1 - 2 * COVER_EDGE);
        const width = text.width + 2 * edge;
        const height = text.height + 2 * edge;
        const below = text.y + text.height + edge;
        const at = placedOn(rows, { x: text.x - edge, y: text.y - edge, width, height }, "camera");
        const from = {
            x: place(clamp(text.x - edge, camera.x, camera.x + camera.width - width)),
            y: place(below),
            width: place(width),
            height: place(height),
        };
        return at && below + height <= camera.y + camera.height
            ? [{ part: "camera", source: from, canvas: at, shape: "rect", role: "cover" }]
            : [];
    });
}
