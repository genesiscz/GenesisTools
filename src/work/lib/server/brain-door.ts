/** The door of the ask page: `tools brain` behind the checks of this Mac's dashboard, as the owner at it. */
import { createBrainHttpHandler } from "@app/brain/lib/http";
import type { BrainDeps } from "@app/brain/lib/service";
import { loopbackEntry } from "./entry";

export const BRAIN_API_PREFIX = "/api/brain";

export function createBrainDoor(port: number, deps: Omit<BrainDeps, "reader"> = {}) {
    const entry = loopbackEntry({ allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`] });

    return createBrainHttpHandler(
        async (asked) => {
            const refused = await entry.own(asked, new URL(asked.url));

            if (refused !== null) {
                return refused;
            }

            // A read opens mail and chats, so it too must come from a page of this dashboard, as a write does.
            const admitted = await entry.admit(asked, { write: true });
            return admitted instanceof Response ? admitted : null;
        },
        { startedBy: { kind: "page", page: "the work web, page Ask" }, ...deps }
    );
}
