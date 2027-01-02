import type { StartedBy } from "@genesiscz/utils/ai/consent/types";
import { registerBrainDoor } from "@genesiscz/utils/brain/door";

/**
 * The tool fills the brain area's seam; importing the actions package never loads the brain tool until a call.
 * `ownerAt`: the page whose calls a service answers as the owner. Without it the process knows who started it.
 */
export function registerCliBrainDoor(ownerAt?: StartedBy): void {
    registerBrainDoor({
        call: async (method, params, reader) => {
            // lint-rules-ignore: the actions tool fills the brain area's registered seam; a lazy import keeps the brain tool out of every other action's start
            const { callBrain } = await import("@app/brain/lib/door");
            return callBrain(method, params, reader, reader === "owner" ? { startedBy: ownerAt } : {});
        },
    });
}
