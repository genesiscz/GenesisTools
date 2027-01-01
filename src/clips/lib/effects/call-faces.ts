import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { WHOLE } from "../crop";
import type { Box, FactsFile } from "../facts";
import { cameraIn, clamp, cropOf, headsIn, middleOf, nearer } from "../layout";
import type { Paired } from "../pair";
import type { ClipContext } from "../proposals";
import { sec } from "./make";

/** The face takes about a third of the height of its picture: close, with the shoulders in it. */
const CLOSE = 3;

export function closeUp(face: Box | null, closer = 1): Box {
    if (!face) {
        return WHOLE;
    }

    const height = clamp((face.height * CLOSE) / closer, Math.min(0.25, 0.25 / closer), 1);
    return { x: 0, y: clamp(middleOf(face).y - height / 2, 0, 1 - height), width: 1, height };
}

/** A face to cut a band around, and whether the box is his whole webcam window. */
export interface OwnFace {
    box: Box | null;
    isWindow: boolean;
}

/** Where the face of this clip's streamer stands, in this clip's own picture. */
export function ownFace(facts: FactsFile, context: ClipContext, fromSec: number, toSec: number): OwnFace {
    const camera = context.layout
        .filter((span) => span.fromSec < toSec && fromSec < span.toSec)
        .flatMap((span) => cameraIn(span) ?? [])[0];

    if (camera) {
        return { box: camera, isWindow: true };
    }

    const heads = headsIn(facts, fromSec, toSec);
    const box =
        heads.length > 0
            ? heads.sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height)[heads.length >> 1].box
            : null;
    return { box, isWindow: false };
}

/** The face of the other one at this time: of the turn that is on, else of the nearest one that saw a face. */
export function theirFace(turns: Paired["turns"], fromSec: number, toSec: number): Box | null {
    const middle = (fromSec + toSec) / 2;
    const gap = (turn: Paired["turns"][number]) => Math.max(0, turn.fromSec - toSec, fromSec - turn.toSec);
    const off = (turn: Paired["turns"][number]) => Math.abs((turn.fromSec + turn.toSec) / 2 - middle);
    const [near] = turns.filter((turn) => turn.face).sort((a, b) => gap(a) - gap(b) || off(a) - off(b));
    return near?.face ?? null;
}

/** A head is small in its webcam window, so the close-up is taken around it; a whole window is used as it is. */
export function facePart(face: Box | null, isWindow: boolean, closer = 1): Box {
    return isWindow && face ? nearer(face, middleOf(face), Math.max(1, closer)) : closeUp(face, closer);
}

/** The controls that every effect with a second recording has. */
export const CLOSER = {
    id: "closer",
    label: "How close the faces are",
    kind: "number",
    min: 0.6,
    max: 2.5,
    step: 0.05,
    unit: "times",
    default: 1,
    main: true,
} as const;
export const LIPS = {
    id: "lips",
    label: "Move the other picture until the lips fit",
    kind: "number",
    min: -2,
    max: 2,
    step: 0.04,
    unit: "seconds",
    default: 0,
    main: true,
} as const;

export interface Band {
    name: string;
    /** Share of the height of the finished picture. */
    share: number;
    face: Box | null;
    window: boolean;
    /** Closer than the others. */
    closer?: number;
    /** Absent: this clip itself. */
    other?: { pair: Paired; fromSec: number };
}

/** Faces above each other over the whole width, from `fromSec` to `toSec`. */
export function bandsOps({
    bands,
    context,
    fromSec,
    toSec,
    closer = 1,
    lips = 0,
}: {
    bands: readonly Band[];
    context: ClipContext;
    fromSec: number;
    toSec: number;
    closer?: number;
    lips?: number;
}): EditOp[] {
    const { canvas, source } = context;
    let top = 0;

    return bands.map((band): EditOp => {
        const middle = top + band.share / 2;
        top += band.share;
        const size = band.other ? band.other.pair.other : source;
        const crop = cropOf({
            within: facePart(band.face, band.window, band.closer ?? closer),
            aspect: canvas.width / (canvas.height * band.share),
            centre: band.face ? middleOf(band.face) : { x: 0.5, y: 0.5 },
            source: size,
        });
        const common = {
            op: "layerAdd",
            kind: "video",
            name: band.name,
            startUs: Math.round(fromSec * 1e6),
            endUs: Math.round(toSec * 1e6),
            crop,
            x: 0.5,
            y: sec(middle),
            width: 1,
        } as const;

        return band.other
            ? {
                  ...common,
                  file: band.other.pair.other.movie,
                  videoStartMs: Math.max(0, Math.round((fromSec + band.other.pair.offsetSec + lips) * 1000)),
              }
            : { ...common, source: "movie" };
    });
}

/** The stretch of this clip that the other recording shows too. */
export function coveredBy(pair: Paired, durationSec: number, lips = 0): { fromSec: number; toSec: number } {
    const offsetSec = pair.offsetSec + lips;
    return {
        fromSec: Math.max(0, -offsetSec),
        toSec: Math.min(durationSec, pair.other.durationSec - offsetSec),
    };
}
