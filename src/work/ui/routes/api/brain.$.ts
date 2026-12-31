/** The door of the ask page: every path under /api/brain goes to `tools brain`, as the owner at this Mac's dashboard. */
import { createBrainHttpHandler } from "@app/brain/lib/http";
import { loopbackEntry } from "@app/work/lib/server/entry";
// Not `env.client`: TanStack Start replaces a `*.client.*` module with a mock on the server.
import { env } from "@genesiscz/utils/env";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import { createFileRoute } from "@tanstack/react-router";

let door: ReturnType<typeof createBrainHttpHandler> | undefined;

async function answer({ request }: { request: Request }): Promise<Response> {
    if (door === undefined) {
        const port = resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port);
        const entry = loopbackEntry({ allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`] });
        door = createBrainHttpHandler(async (asked) => {
            const refused = await entry.own(asked, new URL(asked.url));

            if (refused !== null) {
                return refused;
            }

            // A read opens mail and chats, so it too must come from a page of this dashboard, as a write does.
            const admitted = await entry.admit(asked, { write: true });
            return admitted instanceof Response ? admitted : null;
        });
    }

    return door(request);
}

export const Route = createFileRoute("/api/brain/$")({ server: { handlers: { POST: answer } } });
