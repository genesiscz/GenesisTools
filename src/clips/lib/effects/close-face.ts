import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { Scene } from "../conditions";
import type { Box, FactsFile } from "../facts";
import { clamp, cropOf, type HeadFact, headsIn, type LayoutSpan, middleOf, partsOf } from "../layout";
import { median, movesBetween } from "../motion";
import { captionsTaken } from "./acting-captions";
import { cameraBand } from "./band-zoom";

type LayerKey = NonNullable<Extract<EditOp, { op: "layerAdd" }>["track"]>[number];

export interface Region {
    y: number;
    height: number;
}

/** With the face in less of a stretch than this, a picture that goes close to it shows an empty chair. */
export const LEAST_SEEN = 0.7;

const FEW_PICTURES = 5;
/** A head box ends at the ears: a cap and headphones need this much of its width. */
const HEAD_ROOM = 1.15;

/** The share of the sampled pictures of a stretch that have a face. */
export function seenShare(facts: FactsFile, fromSec: number, toSec: number): number {
    const times = [...new Set(headsIn(facts, 0, facts.durationSec).map(({ atSec }) => atSec))];
    const step = Math.max(
        0.1,
        median(
            times
                .slice(1)
                .map((time, index) => time - times[index])
                .concat(Infinity)
        )
    );

    // A face seen in a handful of pictures of the whole clip says nothing about when it is away.
    if (times.length < FEW_PICTURES) {
        return 1;
    }

    const expected = Math.max(1, Math.round((toSec - fromSec) / step));
    const seen = times.filter((time) => time >= fromSec - 0.001 && time < toSec - 0.001).length;
    return Math.min(1, seen / expected);
}

/** A menu, a page or a game on pause: 0 to 1 of 255 points change. */
const STILL = 2;
/** Half of the picture. More of it shows a small webcam so large that nobody can look at it. */
const HALF = 0.5;

/** The whole picture stands: a menu, a page or a game on pause. False when the scan does not know. */
export function pictureStands({ facts }: Scene, fromSec: number, toSec: number): boolean {
    const moves = movesBetween(facts, fromSec, toSec);
    return moves !== null && moves < STILL;
}

/** While the game waits there is nothing to see below, and no words stand there that he would cover. */
export function gameWaits(scene: Scene, fromSec: number, toSec: number): boolean {
    return (
        pictureStands(scene, fromSec, toSec) &&
        !captionsTaken(scene.facts, scene.context).some((text) => text.fromSec < toSec && text.toSec > fromSec)
    );
}

/**
 * Where the close face stands: in the camera's place, so the edge to the game stays where it is and the captions below
 * stay free. While the game waits he gets half of the picture. A camera that has no place of its own gives him all of it.
 */
export function regionFor(span: LayoutSpan | undefined, isWaiting: boolean, face?: Box): Region {
    const band = cameraBand(span, face);
    const canvas = band?.canvas;
    // Beside its own blurred backdrops the camera shares the picture with nothing: a close face takes all of it.
    const isAlone = !partsOf(span).some((other) => other.role !== "backdrop" && other.part !== band?.part);

    if (!canvas || isAlone || canvas.width < 0.95 || canvas.height > 0.7) {
        return { y: 0, height: 1 };
    }

    if (!isWaiting) {
        return canvas;
    }

    // The close picture covers the camera's whole place: a strip of the camera below it would show his face twice.
    const height = Math.max(HALF, canvas.height);

    if (canvas.y < 0.3) {
        return { y: 0, height: Math.max(height, canvas.y + canvas.height) };
    }

    const y = Math.min(1 - height, canvas.y);
    return { y, height: 1 - y };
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
    const aspect = context.canvas.width / (context.canvas.height * region.height);
    // In a tall part the width decides: the crop is never narrower than the head and what it wears.
    const wide = (face.width * HEAD_ROOM * context.source.width) / (context.source.height * aspect);
    const height = clamp(Math.max(face.height / share, wide), 0.12, within.height);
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
            aspect,
            centre: { x: mean("x"), y: mean("y") },
            source: context.source,
        });
        return { atUs: Math.round(atSec * 1e6), x: 0.5, y: region.y + region.height / 2, width: 1, crop };
    });
}
