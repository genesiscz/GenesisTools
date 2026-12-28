#!/usr/bin/env bun
/** The process that answers the dashboard's port: the API of the store and the built page. Started by `main.ts`. */
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { PROJECT_ROOT } from "@genesiscz/utils/paths";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import { WORK_API_PREFIX } from "@genesiscz/utils/work/remote/routes";
import { loopbackEntry } from "../entry";
import { createWorkHttpHandler } from "../http";
import { WORK_SERVER_IDLE_TIMEOUT_S } from "../serve";
import { staticAnswer } from "../static";
import { SEEN_EVERY_MS, sourceFolders, type ToSupervisor, type ToWorker } from "./messages";

const log = logger.child({ component: "work:dashboard" });
const [build, dir, ...older] = process.argv.slice(2);
/** The port of a stopped worker can stay taken for a moment. */
const BIND_TRIES = 50;
const BIND_WAIT_MS = 100;
/** How long a stopped worker lets the calls it took finish. */
const DRAIN_MS = 2000;

if (build === undefined || dir === undefined || process.send === undefined) {
    process.stderr.write("The worker of the work dashboard; start it with: tools work dashboard up\n");
    process.exit(2);
}

const tell = (message: ToSupervisor): void => {
    process.send?.(message);
};
const port = resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port);
const url = `http://127.0.0.1:${port}`;
const api = createWorkHttpHandler({
    entry: loopbackEntry({ allowedOrigins: [url, `http://localhost:${port}`] }),
    build,
});
let server: ReturnType<typeof Bun.serve> | null = null;
let told = Number.NEGATIVE_INFINITY;

async function answer(request: Request): Promise<Response> {
    if (performance.now() - told > SEEN_EVERY_MS) {
        told = performance.now();
        tell({ type: "seen", rss: process.memoryUsage().rss });
    }

    const at = new URL(request.url);

    if (at.pathname === WORK_API_PREFIX || at.pathname.startsWith(`${WORK_API_PREFIX}/`)) {
        return (await api(request)) ?? new Response("Not found", { status: 404 });
    }

    return staticAnswer(request, at, { dir, publicUrl: url, older });
}

async function listen(): Promise<void> {
    for (let left = BIND_TRIES; ; left -= 1) {
        try {
            server = Bun.serve({
                // Loopback only: the API has no sign-in, and a write is recorded as the owner's.
                hostname: DASHBOARDS.work.bindHost ?? "127.0.0.1",
                port,
                idleTimeout: WORK_SERVER_IDLE_TIMEOUT_S,
                fetch: answer,
            });
            tell({ type: "listening" });
            return;
        } catch (error) {
            if (left <= 1) {
                log.error({ err: error, port }, "work dashboard: the port stays taken");
                process.exit(1);
            }

            await Bun.sleep(BIND_WAIT_MS);
        }
    }
}

process.on("message", (message: ToWorker) => {
    if (message.type === "listen") {
        void listen();
        return;
    }

    void server?.stop();
    tell({ type: "stopped" });
    setTimeout(() => process.exit(0), DRAIN_MS);
});
// Without its supervisor nobody replaces or stops this process.
process.on("disconnect", () => process.exit(0));
tell({ type: "loaded", folders: sourceFolders(Object.keys(require.cache), PROJECT_ROOT) });
