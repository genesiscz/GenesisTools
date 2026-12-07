/**
 * The web door's route. It has no behaviour of its own: every path under /api/work goes to the handler in
 * `lib/server/http.ts`, which calls the method table that the CLI calls.
 */
import { createWorkHttpHandler } from "@app/work/lib/server/http";
// Not `env.client`: TanStack Start replaces a `*.client.*` module with a mock on the server.
import { env } from "@genesiscz/utils/env";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import { createFileRoute } from "@tanstack/react-router";

let door: ReturnType<typeof createWorkHttpHandler> | undefined;

async function answer({ request }: { request: Request }): Promise<Response> {
    if (door === undefined) {
        const port = resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port);
        door = createWorkHttpHandler({ allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`] });
    }

    return (await door(request)) ?? new Response("Not found", { status: 404 });
}

export const Route = createFileRoute("/api/work/$")({
    server: {
        handlers: {
            GET: answer,
            POST: answer,
        },
    },
});
