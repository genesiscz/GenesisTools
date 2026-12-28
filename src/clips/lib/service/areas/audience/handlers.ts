import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { inEveryShape } from "../../../audience/in-shapes";
import { planGiveBack, planTurn } from "../../../audience/plan";
import { shownAudience } from "../../../audience/shown";
import { type ClipState, openClip, type Plan } from "../../../clip-state";
import type { clipsApi } from "../../protocol";
import { type DoorParts, type Shape, shapeDoors } from "../../shape-doors";
import { answered } from "../../tune-handlers";

type AudienceMethod = "audience.get" | "audience.turn";

export function audienceHandlers(parts: DoorParts): Pick<RpcHandlers<typeof clipsApi, object>, AudienceMethod> {
    const doors = shapeDoors(parts);
    const { clipOf } = parts;
    const make = (shape: Shape, plan: (state: ClipState) => Plan) =>
        answered(async () => {
            const { warnings } = await inEveryShape({ clip: clipOf(shape.clipId), format: shape.format }, plan);
            return doors.answer(shape, warnings);
        });

    return {
        "audience.get": ({ clipId }) => answered(async () => shownAudience(await openClip(clipOf(clipId).movie))),
        "audience.turn": ({ at, hidden, ...shape }) =>
            make(shape, (state) => (at ? planTurn(state, at, hidden) : planGiveBack(state))),
    };
}
