import type { PlannerModel, VisionModel } from "../../computer-use/live-contract";
import type { Ability } from "../types";
import type { DriveMode } from "./live-drive";

/** The on-device model. Any other id sends pictures or texts of the bench windows to that provider. */
export const ON_DEVICE = "apple";
/** Codex reads its catalog, signs in and opens a thread; on a loaded Mac each of these takes seconds. */
const READY_MS = 60_000;

/** One model call for each action, whatever the model. */
export function stepMode(id: string): DriveMode {
    const model: VisionModel = id === ON_DEVICE ? { kind: "apple" } : { kind: "chat", model: id, share_window: true };
    return {
        name: "live.drive",
        able: new Set<Ability>(["click", "type", "scroll", "answer"]),
        model,
        options: (_, schema) => ({
            max_actions: 16,
            // Without it a chat model gets the queue. A commit from before the queue refuses the key.
            ...(model.kind === "chat" && "pace" in schema.shape ? { pace: "step" as const } : {}),
        }),
        async ready() {
            const { controlChatAccount, requireControlModels } = await import("../../model-policy");
            await (model.kind === "chat" ? controlChatAccount(model.model) : requireControlModels());
        },
    };
}

/** One model call for a list of steps. `session` keeps one conversation warm, `chat` sends each prompt whole. */
export function queueMode(name: string, kind: PlannerModel["kind"], id: string): DriveMode {
    const model: PlannerModel = { kind, model: id, share_window: true };
    return {
        name,
        // Its `point` clicks, and it has no drag and no menu.
        able: new Set<Ability>(["click", "type", "scroll", "keys", "answer"]),
        model,
        options: (task) => ({
            // The question would open on the screen of the person who works at this Mac, and wait there.
            confirm: "refuse",
            ...(task.endless ? { max_actions: 50 } : {}),
        }),
        async ready(signal) {
            if (id === ON_DEVICE) {
                throw new Error(`${name} needs a model that writes lists of steps: --model <provider>/<model>.`);
            }

            const { livePlanner } = await import("../../computer-use/live-planner");
            const planner = await livePlanner(model);
            try {
                // It signs in and finds the model, and asks it nothing.
                await planner.prepare?.({ signal, timeoutMs: READY_MS });
            } finally {
                planner.close();
            }
        },
    };
}
