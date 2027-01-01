import { RpcError } from "@genesiscz/utils/rpc/errors";
import { backOps, changePieces, cutOps, edgeOps, joinOps, splitOps } from "../pieces";
import { CLIPS_ERRORS } from "./protocol";
import { type DoorParts, type Shape, shapeDoors } from "./shape-doors";

type Stretch = { fromSec: number; toSec: number };

const clock = (second: number) => `${Math.floor(second / 60)}:${String(Math.floor(second % 60)).padStart(2, "0")}`;

export function pieceHandlers(parts: DoorParts) {
    const doors = shapeDoors(parts);
    const change = async ({ clipId, format }: Shape, ops: Parameters<typeof changePieces>[1], say: string) => {
        const shape = { clipId, format };
        const warnings = await doors
            .inClip(shape, (movie) => changePieces(movie, ops, say))
            .catch((error) => {
                throw new RpcError(CLIPS_ERRORS.refused, error instanceof Error ? error.message : String(error), {
                    cause: error,
                });
            });
        return doors.answer(shape, warnings);
    };
    return {
        "piece.split": ({ atSec, ...shape }: Shape & { atSec: number }) =>
            change(shape, (project) => splitOps(project, atSec), `The cut at ${clock(atSec)}`),
        "piece.cut": ({ fromSec, toSec, also = [], ...shape }: Shape & { also?: Stretch[] } & Stretch) =>
            change(
                shape,
                () => [{ fromSec, toSec }, ...also].flatMap((part) => cutOps(part.fromSec, part.toSec)),
                also.length === 0 ? `${clock(fromSec)} to ${clock(toSec)} out` : `${also.length + 1} short parts out`
            ),
        "piece.edge": ({
            piece,
            fromSec,
            toSec,
            ...shape
        }: Shape & { piece: string; fromSec?: number; toSec?: number }) =>
            change(shape, (project) => edgeOps(project, { piece, fromSec, toSec }), "The end of a piece"),
        "piece.join": ({ atSec, ...shape }: Shape & { atSec: number }) =>
            change(shape, (project) => joinOps(project, atSec), `The cut at ${clock(atSec)} closed`),
        "piece.back": ({ fromSec, toSec, ...shape }: Shape & Stretch) =>
            change(
                shape,
                (project) => backOps(project, { fromSec, toSec }),
                `${clock(fromSec)} to ${clock(toSec)} back`
            ),
    };
}
