import { RpcError } from "@genesiscz/utils/rpc/errors";
import type { Clip } from "../clip";
import { openClip } from "../clip-state";
import type { Box } from "../facts";
import { changeScenes } from "../scenes/change";
import { forgetScene, planBorder, planForget, type SceneWish } from "../scenes/choose";
import { readPictures } from "../scenes/pictures";
import { shownLayouts, shownScenes } from "../scenes/shown";
import { snapped } from "../scenes/window-finder";
import { setStage } from "../stage";
import { readStreamerMemory } from "../streamer-memory";
import { change } from "../tune";
import { CLIPS_ERRORS } from "./protocol";
import { type DoorParts, type Shape, shapeDoors } from "./shape-doors";
import { answered } from "./tune-handlers";

/** A window that is looked at for its edges needs pictures of so many seconds. */
const SNAP_SEC = 8;

export function layoutHandlers(parts: DoorParts) {
    const { clipOf } = parts;
    const doors = shapeDoors(parts);
    const make = (
        { clipId, format }: Shape,
        work: (clip: Pick<Clip, "movie" | "streamer">) => Promise<{ warnings: string[] }>
    ) =>
        answered(async () => {
            const shape = { clipId, format };
            const { warnings } = await doors.here(shape, (movie) => work({ ...clipOf(clipId), movie }));
            return doors.answer(shape, warnings);
        });
    const spanOf = async (clipId: string, id: string) => {
        const state = await openClip(clipOf(clipId).movie);
        const span = setStage(state.input).scenes.find((item) => item.id === id);

        if (!span) {
            throw new RpcError(CLIPS_ERRORS.refused, `No stretch ${id} in this clip`);
        }

        return { state, span };
    };

    return {
        "layout.spans": (shape: Shape) => answered(async () => ({ spans: shownScenes(await doors.state(shape)) })),
        "layout.list": ({ span, atSec, ...shape }: Shape & { span?: string; atSec?: number }) =>
            answered(async () => shownLayouts(await doors.state(shape), span, atSec)),
        "layout.set": ({ clipId, format, ...wish }: Shape & SceneWish) =>
            make({ clipId, format }, (clip) => changeScenes(clip, wish)),
        "layout.border": ({
            atSec,
            there,
            replace,
            ...shape
        }: Shape & { atSec: number; there: boolean; replace?: true }) =>
            make(shape, ({ movie }) =>
                change(movie, (state) => planBorder(state, { kind: there ? "add" : "remove", atSec }, { replace }))
            ),
        "layout.reset": ({ span, ...shape }: Shape & { span: string }) =>
            make(shape, ({ movie }) => change(movie, (state) => planForget(state, span))),
        "layout.snap": (
            { clipId, span: id, box }: { clipId: string; span: string; box: Box },
            { signal }: { signal: AbortSignal }
        ) =>
            answered(async () => {
                const { span } = await spanOf(clipId, id);
                const middle = (span.fromSec + span.toSec) / 2;
                const range = {
                    fromSec: Math.max(span.fromSec, middle - SNAP_SEC / 2),
                    toSec: Math.min(span.toSec, middle + SNAP_SEC / 2),
                };
                const { list } = await readPictures({ movie: clipOf(clipId).movie, fps: 4, range, signal });
                const found = snapped(box, list);
                return { box: found ?? box, found: found !== null };
            }),
        "layout.scenes": ({ streamer, forget }: { streamer: string; forget?: string }) =>
            answered(async () => ({
                scenes: forget ? forgetScene(streamer, forget) : readStreamerMemory(streamer).scenes,
            })),
    };
}
