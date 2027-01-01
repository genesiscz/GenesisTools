/** The door of the ask page: every path under /api/brain goes to `tools brain`, as the owner at this Mac's dashboard. */
import { createBrainDoor } from "@app/work/lib/server/brain-door";
// Not `env.client`: TanStack Start replaces a `*.client.*` module with a mock on the server.
import { env } from "@genesiscz/utils/env";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import { createFileRoute } from "@tanstack/react-router";

let door: ReturnType<typeof createBrainDoor> | undefined;

async function answer({ request }: { request: Request }): Promise<Response> {
    door ??= createBrainDoor(resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port));
    return door(request);
}

export const Route = createFileRoute("/api/brain/$")({ server: { handlers: { POST: answer } } });
