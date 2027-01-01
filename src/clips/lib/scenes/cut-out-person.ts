import type { Box } from "../facts";
import { median } from "../motion";
import type { Face } from "./window-finder";

/**
 * A streamer who stands cut out in front of his game. There is no window and no edge to find, but his face stays in one
 * corner of the picture the whole time, and that is something that no face of a game does.
 */

/** A smaller face is an icon, and a larger one fills the picture. */
const FACE = { least: 0.05, most: 0.17 };
/** The face stays this near to its usual place, in widths of the face. */
const NEAR = 1.1;
/** In so many of the pictures with a face, and in so many of all pictures. */
const MOSTLY = { faces: 0.7, pictures: 0.4 };
/** He stands on the lower edge, on the left or on the right: his shoulders reach out of the picture. */
const CORNER = { aside: 0.2, down: 0.55 };
/** What belongs to him around his face, in sizes of the face: hair and headphones above, shoulders beside and below. */
const BODY = { above: 0.9, beside: 1.25, below: 2.2 };
/** Faces are looked for so many times a second. */
const FACES_PER_SEC = 5;

export function cutOutPerson(faces: readonly Face[], span: { fromSec: number; toSec: number }): Box | null {
    const seen = faces.filter(
        ({ atSec, box }) =>
            atSec >= span.fromSec && atSec < span.toSec && box.height >= FACE.least && box.height <= FACE.most
    );
    const pictures = (span.toSec - span.fromSec) * FACES_PER_SEC;

    if (seen.length < MOSTLY.pictures * pictures) {
        return null;
    }

    const usual = (of: (box: Box) => number) => median(seen.map(({ box }) => of(box)));
    const width = usual((box) => box.width);
    const height = usual((box) => box.height);
    const x = usual((box) => box.x + box.width / 2);
    const y = usual((box) => box.y + box.height / 2);
    const staying = seen.filter(({ box }) => {
        const aside = Math.abs(box.x + box.width / 2 - x) / width;
        const away = Math.abs(box.y + box.height / 2 - y) / height;
        return aside <= NEAR && away <= NEAR;
    });
    const isThere = staying.length >= MOSTLY.faces * seen.length && staying.length >= MOSTLY.pictures * pictures;
    const isInCorner = Math.abs(x - 0.5) >= CORNER.aside && y >= CORNER.down;

    if (!isThere || !isInCorner) {
        return null;
    }

    const left = Math.max(0, x - (0.5 + BODY.beside) * width);
    const right = Math.min(1, x + (0.5 + BODY.beside) * width);
    const top = Math.max(0, y - (0.5 + BODY.above) * height);
    const bottom = Math.min(1, y + (0.5 + BODY.below) * height);
    const share = (value: number) => Math.round(value * 10_000) / 10_000;
    return { x: share(left), y: share(top), width: share(right - left), height: share(bottom - top) };
}
