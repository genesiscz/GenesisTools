import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { followPath, thinPath } from "@genesiscz/utils/video/follow-path";
import { faceCentre } from "../camera-path";
import type { Box, FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { clamp, headsIn, middleOf } from "../layout";

/**
 * The halves of a stacked picture inside one camera scene of the source. Where the layout changes there, the two pictures
 * grow, shrink and move to their new place in a short eased move and never in one jump; where the source itself cuts,
 * the change stays a cut. The face can follow the person in its half.
 *
 * Each stretch keeps its own layer with its settled place and crop (the layout is read back from those, accepted.ts);
 * the move is in the keys of the layer.
 */

type Layer = Extract<EditOp, { op: "layerAdd" }> & { startUs: number; endUs: number };
type LayerKey = NonNullable<Layer["track"]>[number];
type Webcam = FactOf<"webcam-box">;
type State = Pick<LayerKey, "x" | "y" | "width" | "crop">;

const MOVE_US = 350_000;
/** The camera window has to stand this long on each side of a change, or the source changed it. */
const AROUND_SEC = 0.3;
const FOLLOW_TOLERANCE = 0.003;
const NAMES = new Set(["Face", "Game"]);

const holds = (window: Box, crop: Box) => {
    const { x, y } = middleOf(crop);
    return x >= window.x && x <= window.x + window.width && y >= window.y && y <= window.y + window.height;
};
const round = (value: number) => Math.round(value * 1e5) / 1e5;
const isHalf = (op: EditOp): op is Layer =>
    op.op === "layerAdd" && NAMES.has(op.name ?? "") && op.startUs !== undefined && op.endUs !== undefined;
const touches = (a: number, b: number) => Math.abs(a - b) < 50_000;
const sameCrop = (a: Box | undefined, b: Box | undefined) =>
    a?.x === b?.x && a?.y === b?.y && a?.width === b?.width && a?.height === b?.height;
/** How high a layer is drawn, up to a factor that all halves share. */
const heightOf = ({ width = 1, crop }: Layer) => (crop ? (width * crop.height) / crop.width : 0);

/** The camera window that stands through a change, when the source did not change there. */
function windowAt(webcams: readonly Webcam[], atSec: number, faces: readonly Box[]): Box | undefined {
    return webcams.find(
        ({ box, fromSec, toSec }) =>
            fromSec <= atSec - AROUND_SEC && toSec >= atSec + AROUND_SEC && faces.every((face) => holds(box, face))
    )?.box;
}

/** The crop of a face over its stretch, moved so that the face stays in its middle, as far as the camera has room. */
function followed(facts: FactsFile, webcams: readonly Webcam[], layer: Layer): Array<{ atUs: number; crop: Box }> {
    const { crop } = layer;
    const window =
        crop &&
        webcams.find(
            ({ box, fromSec, toSec }) =>
                holds(box, crop) && fromSec * 1e6 <= layer.endUs && toSec * 1e6 >= layer.startUs
        )?.box;

    if (!crop || !window || (window.width - crop.width < 0.005 && window.height - crop.height < 0.005)) {
        return [];
    }

    const sights = headsIn(facts, layer.startUs / 1e6, layer.endUs / 1e6)
        .filter((head) => holds(window, head.box))
        .map((head) => ({ atSec: head.atSec, ...faceCentre(head) }));

    // Clamped first and thinned after: the turns at the edge of the camera window are points of the way then.
    const way = followPath(sights, crop.width).map((point) => ({
        atSec: point.atSec,
        x: clamp(point.x - crop.width / 2, window.x, window.x + window.width - crop.width),
        y: clamp(point.y - crop.height / 2, window.y, window.y + window.height - crop.height),
    }));

    return thinPath(way, FOLLOW_TOLERANCE).map((point) => ({
        atUs: Math.round(point.atSec * 1e6),
        crop: { ...crop, x: round(point.x), y: round(point.y) },
    }));
}

/** `ops` of a stacked layout with eased moves between its halves inside one camera scene, and a face that follows. */
export function movingHalves(
    ops: readonly EditOp[],
    { facts, follow }: { facts: FactsFile; follow: boolean }
): EditOp[] {
    const webcams = factsOf(facts, "webcam-box");
    const halves = ops.filter(isHalf);
    const faces = halves.filter((op) => op.name === "Face");
    const ways = new Map(halves.map((op) => [op, follow && op.name === "Face" ? followed(facts, webcams, op) : []]));
    const stateOf = (layer: Layer, end: "first" | "last"): State => {
        const { x = 0.5, y = 0.5, width = 1, crop } = layer;
        const way = ways.get(layer) ?? [];
        return { x, y, width, crop: (end === "first" ? way[0] : way.at(-1))?.crop ?? crop };
    };
    // A picture that grows moves before the change, so it covers what goes; one that shrinks moves after it.
    const changes = faces.flatMap((after) => {
        const before = faces.find((face) => face !== after && touches(face.endUs, after.startUs));
        const isOneScene =
            before?.crop &&
            after.crop &&
            windowAt(webcams, after.startUs / 1e6, [before.crop, after.crop]) !== undefined;
        return before && isOneScene
            ? [{ atUs: after.startUs, isBefore: heightOf(after) > heightOf(before) + 1e-6 }]
            : [];
    });
    const neighbour = (layer: Layer, side: "before" | "after") =>
        halves.find(
            (other) =>
                other !== layer &&
                other.name === layer.name &&
                touches(
                    side === "before" ? other.endUs : other.startUs,
                    side === "before" ? layer.startUs : layer.endUs
                )
        );

    return ops.map((op) => {
        if (!isHalf(op)) {
            return op;
        }

        const comes = changes.find((change) => touches(change.atUs, op.startUs) && !change.isBefore);
        const goes = changes.find((change) => touches(change.atUs, op.endUs) && change.isBefore);
        const previous = comes && neighbour(op, "before");
        const next = goes && neighbour(op, "after");
        const fromUs = op.startUs + (previous ? MOVE_US : 0);
        const toUs = op.endUs - (next ? MOVE_US : 0);
        const own = stateOf(op, "first");
        const inner = (ways.get(op) ?? [])
            .filter(({ atUs }) => atUs > fromUs && atUs < toUs)
            .map(({ atUs, crop }): LayerKey => ({ ...own, crop, atUs, ease: "linear" }));

        const way = ways.get(op) ?? [];
        const isMoved = way.some(({ crop }) => !sameCrop(crop, op.crop));

        if (!previous && !next && !isMoved) {
            return op;
        }

        // Without a next half nothing else says where the face is at the end of the stretch.
        const last = stateOf(op, "last");
        const isLeft = !sameCrop(last.crop, inner.at(-1)?.crop ?? own.crop);

        const keys: LayerKey[] = [
            ...(previous ? [{ ...stateOf(previous, "last"), atUs: op.startUs, ease: "linear" as const }] : []),
            { ...own, atUs: fromUs, ease: previous ? "smooth" : "linear" },
            ...inner,
            ...(next
                ? [
                      { ...stateOf(op, "last"), atUs: toUs, ease: "linear" as const },
                      { ...stateOf(next, "first"), atUs: op.endUs, ease: "smooth" as const },
                  ]
                : isLeft
                  ? [{ ...last, atUs: toUs, ease: "linear" as const }]
                  : []),
        ];
        return { ...op, track: keys.filter((key, index) => index === 0 || key.atUs > keys[index - 1].atUs) };
    });
}
