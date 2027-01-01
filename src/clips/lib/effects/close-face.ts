import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { Scene } from "../conditions";
import type { Box } from "../facts";
import { clamp, cropOf, type HeadFact, headsIn, type LayoutSpan, middleOf } from "../layout";
import { movesBetween } from "../motion";
import { captionsTaken } from "./acting-captions";
import { cameraBand } from "./band-zoom";

type LayerKey = NonNullable<Extract<EditOp, { op: "layerAdd" }>["track"]>[number];

export interface Region {
    y: number;
    height: number;
}

/** A menu, a page or a game on pause: 0 to 1 of 255 points change. */
const STILL = 2;
/** Half of the picture. More of it shows a small webcam so large that nobody can look at it. */
const HALF = 0.5;

/** While the game waits there is nothing to see below, and no words stand there that he would cover. */
export function gameWaits({ facts, context }: Scene, fromSec: number, toSec: number): boolean {
    const moves = movesBetween(facts, fromSec, toSec);
    return (
        moves !== null &&
        moves < STILL &&
        !captionsTaken(facts, context).some((text) => text.fromSec < toSec && text.toSec > fromSec)
    );
}

/**
 * Where the close face stands: in the camera's place, so the edge to the game stays where it is and the captions below
 * stay free. While the game waits he gets half of the picture. A camera that has no place of its own gives him all of it.
 */
export function regionFor(span: LayoutSpan | undefined, isWaiting: boolean, face?: Box): Region {
    const canvas = cameraBand(span, face)?.canvas;

    if (!canvas || canvas.width < 0.95 || canvas.height > 0.7) {
        return { y: 0, height: 1 };
    }

    const height = Math.max(HALF, canvas.height);
    return isWaiting ? { y: canvas.y < 0.3 ? 0 : 1 - height, height } : canvas;
}

/** Of two people in one camera the readings of the one whose face it is: a close picture never goes to and fro. */
function ofOne(heads: readonly HeadFact[], face: Box): HeadFact[] {
    const away = ({ box }: HeadFact) => Math.abs(middleOf(box).x - middleOf(face).x);
    const others = [...Map.groupBy(heads, ({ atSec }) => atSec).values()]
        .filter((all) => all.length > 1)
        .flatMap((all) => all.map(away).sort((a, b) => a - b)[1]);
    const nearest = [...Map.groupBy(heads, ({ atSec }) => atSec).values()].map((all) =>
        all.reduce((a, b) => (away(b) < away(a) ? b : a))
    );
    // A reading that shows only the other one is none of him.
    return others.length === 0 ? nearest : nearest.filter((head) => away(head) < Math.min(...others) / 2);
}

interface CloseUp {
    from: number;
    to: number;
    face: Box;
    within: Box;
    share: number;
    region: Region;
}

/** The same size all the time, and the face in the middle: somebody who laughs or shouts throws the head around. */
export function closeUps({ from, to, face, within, share, region }: CloseUp, { facts, context }: Scene): LayerKey[] {
    const height = clamp(face.height / share, 0.12, within.height);
    const inside = (box: Box) => {
        const { x, y } = middleOf(box);
        return x > within.x && x < within.x + within.width && y > within.y && y < within.y + within.height;
    };
    const heads = ofOne(
        headsIn(facts, from - 0.2, to + 0.2).filter(
            ({ box }) => inside(box) && Math.abs(box.height - face.height) < face.height * 0.5
        ),
        face
    );
    return heads.map(({ atSec }, index): LayerKey => {
        const near = heads.slice(Math.max(0, index - 1), index + 2).map((head) => middleOf(head.box));
        const mean = (side: "x" | "y") => near.reduce((sum, point) => sum + point[side], 0) / near.length;
        const y = clamp(mean("y") - height * 0.45, within.y, within.y + within.height - height);
        const crop = cropOf({
            within: { ...within, y, height },
            aspect: context.canvas.width / (context.canvas.height * region.height),
            centre: { x: mean("x"), y: mean("y") },
            source: context.source,
        });
        return { atUs: Math.round(atSec * 1e6), x: 0.5, y: region.y + region.height / 2, width: 1, crop };
    });
}
