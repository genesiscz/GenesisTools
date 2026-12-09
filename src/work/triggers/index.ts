/**
 * The trigger kinds. A new kind is one folder beside these and one row here; the library reaches the table through
 * the `TriggerPort` (`WorkPorts.triggers`), and a saved trigger names its kind by the row's key.
 */

import { batteryPower } from "@genesiscz/utils/compress/transparent-run";
import { isTaskRegistered } from "@genesiscz/utils/daemon/register";
import type { PowerSource, TriggerKind, TriggerPort } from "@genesiscz/utils/work/triggers/types";
import { adoItemKind } from "./ado-item";
import { dateKind } from "./date";
import { githubPrKind } from "./github-pr";
import { gitlabMrKind } from "./gitlab-mr";

/** The daemon task that runs the triggers (`tools work triggers-install`). */
export const TRIGGER_TASK_NAME = "work-triggers";

/** The order is the order `trigger` tries `accepts` in when no --kind is given. */
export const TRIGGER_KINDS = {
    "gitlab-mr": gitlabMrKind(),
    "github-pr": githubPrKind(),
    "ado-item": adoItemKind(),
    date: dateKind,
} satisfies Record<string, TriggerKind>;

export type TriggerKindId = keyof typeof TRIGGER_KINDS;

/** A failed probe (no pmset, Linux) is "unknown", which the run treats as AC. */
async function powerSource(): Promise<PowerSource> {
    try {
        return (await batteryPower()) ? "battery" : "ac";
    } catch {
        return "unknown";
    }
}

export function triggerPort(kinds: readonly TriggerKind[] = Object.values(TRIGGER_KINDS)): TriggerPort {
    return {
        kinds: () => kinds,
        power: powerSource,
        scheduled: async () => {
            try {
                return await isTaskRegistered(TRIGGER_TASK_NAME);
            } catch {
                return null;
            }
        },
    };
}
