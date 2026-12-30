import { type Size, WHOLE } from "../crop";
import type { Box, FactsFile } from "../facts";
import { type LayoutSpan, windowIn } from "../layout";
import { type ArrangeInput, arrange, layOut, partsOf } from "./arrange";
import type { Liked } from "./for-format";
import { blockedBy, type LayoutId, layoutRow } from "./layouts";
import { cutsHeadsDown, headsDownIn } from "./persons";
import type { SceneSpan } from "./spans";

/** The format of a square picture (formats/index.ts of the recording editor). */
export const SQUARE = "1x1";

/**
 * How a clip fills a square picture: the face above the game where his camera is a window, only the face where it fills
 * the stream, and only the game where nobody sits. Half and half is what a person takes.
 */
function ownLayout(scenes: readonly SceneSpan[], scene: SceneSpan): LayoutId {
    if (!scene.boxes.camera) {
        return "game-full";
    }

    // Only a window that is surely one: a face cut out of a camera that fills the stream would show him twice.
    return windowIn(scenes, scene) && !blockedBy(layoutRow("split"), scene.boxes) ? "split" : "camera-full";
}

/** Whether a stretch shows a camera without the top or the chin of a head. */
const cutsHeads = (facts: FactsFile, camera: Box, span: LayoutSpan): boolean => {
    const heads = headsDownIn(facts, span, camera);
    return partsOf(span).some(
        ({ part, role, source }) => part.startsWith("camera") && !role && cutsHeadsDown(heads, source)
    );
};

export interface SquareWishes {
    /** Game above, face below. */
    swap: boolean;
}

export interface SquarePlanInput {
    wishes?: SquareWishes;
    facts: FactsFile;
    source: Size;
    canvas: Size;
    scenes: readonly SceneSpan[];
    /** What a person chose for the clip's own shape, in the layouts of this one. */
    likes?: readonly Liked[];
    may: (atSec: number) => boolean;
}

export function planSquare({ facts, source, canvas, scenes, likes = [], may, wishes }: SquarePlanInput): LayoutSpan[] {
    return scenes.flatMap((scene): LayoutSpan[] => {
        const { fromSec, toSec } = scene;

        if (!scene.layout && !may(fromSec)) {
            return [{ kind: "source", fromSec, toSec }];
        }

        const middle = (fromSec + toSec) / 2;
        const liked = likes.find((like) => middle >= like.fromSec && middle < like.toSec)?.layout;
        const id = [scene.layout, liked].find((wish) => wish && !blockedBy(layoutRow(wish), scene.boxes));
        const row = layoutRow(id ?? ownLayout(scenes, scene));

        if (blockedBy(row, scene.boxes)) {
            return [{ kind: "source", fromSec, toSec }];
        }

        // Where no window is sure, the whole stream is his camera: a doubtful box would cut his face.
        const isDoubted = !id && row.id === "camera-full" && !windowIn(scenes, scene);
        const values = scene.layout === row.id ? scene.values : {};
        const boxes = isDoubted ? { ...scene.boxes, camera: WHOLE } : scene.boxes;
        const input: ArrangeInput = {
            row,
            boxes,
            byHand: new Set(scene.byHand),
            values,
            // A height that a person set stays, with all that follows from it.
            wholeHeads: typeof values.height !== "number",
            facts,
            span: { fromSec, toSec },
            source,
            canvas,
            cutOut: scene.cutOut,
            people: scene.people,
            // What was chosen for one stretch wins over the switch of the clip.
            wishes:
                wishes && !scene.layout
                    ? { faceHeight: null, facePart: null, gamePart: null, alone: false, ...wishes }
                    : undefined,
        };
        let shown = { id: row.id, laid: layOut(input) };
        const { camera } = boxes;

        // No seam gives his head the height: then he fills the picture, unless a person chose this layout.
        if (!id && camera && shown.laid.some((span) => cutsHeads(facts, camera, span))) {
            const row = layoutRow("camera-full");
            // The steady picture of him: a face that is followed is no surer to keep his head.
            const alone = arrange({ ...input, row });
            shown = cutsHeads(facts, camera, alone) ? shown : { id: row.id, laid: [alone] };
        }

        // The effect of a square picture draws parts, so the two halves are given as parts too.
        return shown.laid.map((span) =>
            span.kind === "stack"
                ? { kind: "parts", fromSec: span.fromSec, toSec: span.toSec, layout: shown.id, parts: partsOf(span) }
                : span
        );
    });
}
