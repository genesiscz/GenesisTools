import { openProject } from "@app/recorder/lib/edit";
import { openClip } from "../clip-state";
import { readFacts } from "../facts";
import { downThenUp, overlap, type Place, type TextShape, textBox, textRoom, zoomsOf } from "../place-text";
import { SAFE_CENTRE_X, SAFE_ZONE } from "../safe-zone";
import { setStage } from "../stage";
import { drawnTexts } from "./checks/evidence";
import { sourceTextsIn } from "./source-texts";

/** Where a text starts to look for room when nobody named a place. */
const FIRST: Place = { x: SAFE_CENTRE_X, y: SAFE_ZONE.y + 0.07 };

/**
 * A place in the finished picture where a text covers no face, no other text and no button of an app: the upper part
 * first. Null when there is none. A clip that nobody scanned has no known faces, so the text goes to the upper part.
 */
export async function freePlace(
    movie: string,
    shape: TextShape,
    during: { fromSec: number; toSec: number },
    /** Where across the picture somebody wants it; only the height is looked for then. */
    x?: number
): Promise<Place | null> {
    const wanted = { x: x ?? FIRST.x, y: FIRST.y };
    const { project } = await openProject(movie);
    const taken = drawnTexts(project).map(({ note, box }) => ({
        fromSec: note.startUs / 1e6,
        toSec: note.endUs / 1e6,
        box,
    }));

    const seen = readFacts(movie);

    if (!seen) {
        // No face is known, and the texts that are there are.
        const near = taken.filter((text) => text.fromSec < during.toSec && during.fromSec < text.toSec);
        const places = x === undefined ? downThenUp(wanted) : downThenUp(wanted).map(({ y }) => ({ x, y }));
        return places.find((place) => !near.some(({ box }) => overlap(textBox(shape, place), box))) ?? null;
    }

    const state = await openClip(movie);
    // Every effect sees the same picture; the name only picks whose controls would be read.
    const { facts, context } = setStage(state.input).scene("hook-text");
    const accepted = state.file.proposals.filter((item) => item.state === "accepted").flatMap((item) => item.ops);
    const place = (boxes: typeof taken) =>
        textRoom({ facts, context, zooms: zoomsOf(accepted), taken: boxes }).place(
            shape,
            // A named x is the only one that is tried, so no place is checked there and written elsewhere.
            x === undefined ? downThenUp(wanted) : downThenUp(wanted).map(({ y }) => ({ x, y })),
            during
        );
    // A text of the stream is no face: when nothing else is free, it may be covered, and check() names it.
    const stream = sourceTextsIn(project, seen, during).map(({ box }) => ({ ...during, box }));
    return place([...taken, ...stream]) ?? place(taken) ?? null;
}
