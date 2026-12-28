#!/usr/bin/env bun
/** `tools work dashboard up` runs this: the supervisor of the dashboard's worker, and the builds of its page. */
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { buildWorkClient } from "@app/work/lib/client-build";
import { WORK_LOOPBACK_MODE } from "@app/work/ui/lib/connection";
import { withTimeout } from "@genesiscz/utils/async";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { startLogCap } from "@genesiscz/utils/DashboardApp/log-cap";
import { staticBuildDir } from "@genesiscz/utils/DashboardApp/pidFile";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { logger, out } from "@genesiscz/utils/logger";
import { PROJECT_ROOT } from "@genesiscz/utils/paths";
import { loadRmConfig, moveToTrash, resolveTarget, rmCallerFromRuntime } from "@genesiscz/utils/rm";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import type { ToSupervisor, ToWorker } from "./messages";
import { hasUncommittedPage, readHead, readSources } from "./sources";
import { buildsToTrash, DashboardSupervisor, type Worker, type WorkerExit } from "./supervisor";

const log = logger.child({ component: "work:dashboard" });
const WORKER_ENTRY = resolve(moduleDir(import.meta), "worker.ts");
const BUILDS_DIR = staticBuildDir("work");
const LOAD_DEADLINE_MS = 60_000;
/** Longer than the worker waits for a port that is still taken. */
const LISTEN_DEADLINE_MS = 15_000;
const STOP_DEADLINE_MS = 5000;
const PARTIAL = ".partial";

const buildDir = (build: string): string => resolve(BUILDS_DIR, build);
const isBuilt = (dir: string): boolean => existsSync(resolve(dir, "index.html"));

/** The finished builds, the newest first. */
function finishedBuilds(): string[] {
    if (!existsSync(BUILDS_DIR)) {
        return [];
    }

    return readdirSync(BUILDS_DIR)
        .map((name) => buildDir(name))
        .filter((dir) => !dir.endsWith(PARTIAL) && isBuilt(dir))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

async function build(name: string, serving: string | undefined): Promise<void> {
    const dir = buildDir(name);

    if (isBuilt(dir)) {
        return;
    }

    const started = performance.now();
    mkdirSync(BUILDS_DIR, { recursive: true });
    // A folder under its final name is always whole: a build that stops half-way leaves only the partial one.
    await buildWorkClient(`${dir}${PARTIAL}`, { mode: WORK_LOOPBACK_MODE, build: name });
    renameSync(`${dir}${PARTIAL}`, dir);
    log.info({ dir, ms: Math.round(performance.now() - started) }, "work dashboard: the page was built");
    trashOldBuilds(serving);
}

function trashOldBuilds(serving: string | undefined): void {
    const old = buildsToTrash(finishedBuilds(), serving === undefined ? undefined : buildDir(serving));

    if (old.length === 0) {
        return;
    }

    try {
        const config = loadRmConfig();
        moveToTrash(
            old.map((dir) => ({ target: resolveTarget(dir, BUILDS_DIR), rule: "work-dashboard-old-build" })),
            { config, caller: rmCallerFromRuntime(), graceMinutes: 0 }
        );
    } catch (error) {
        log.warn({ err: error, old }, "work dashboard: old builds stay on the disk");
    }
}

function startWorker({ build: name, onSeen }: { build: string; onSeen: (rss: number) => void }): Worker {
    const dir = buildDir(name);
    const older = finishedBuilds().filter((one) => one !== dir);
    const loaded = Promise.withResolvers<readonly string[]>();
    const listening = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    let killed = false;
    const child = Bun.spawn([process.execPath, WORKER_ENTRY, name, dir, ...older], {
        cwd: PROJECT_ROOT,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        env: env.getProcessEnv(),
        ipc(message: ToSupervisor) {
            if (message.type === "loaded") {
                loaded.resolve(message.folders);
            } else if (message.type === "listening") {
                listening.resolve();
            } else if (message.type === "stopped") {
                stopped.resolve();
            } else {
                onSeen(message.rss);
            }
        },
    });
    const exited = child.exited.then((code): WorkerExit => ({ code, signal: child.signalCode, killed }));
    const tell = (message: ToWorker): void => {
        child.send(message);
    };
    void exited.then((exit) => {
        const gone = new Error(`The worker ended (code ${exit.code}, signal ${exit.signal}).`);
        loaded.reject(gone);
        listening.reject(gone);
        stopped.resolve();
    });
    // A worker that ends at its normal stop rejects promises nobody waits for any more.
    loaded.promise.catch(() => {});
    listening.promise.catch(() => {});
    const orKill = async <T>(wait: Promise<T>, ms: number, what: string): Promise<T> => {
        try {
            return await withTimeout(wait, ms, new Error(`The worker did not ${what} within ${ms} ms.`));
        } catch (error) {
            killed = true;
            child.kill("SIGKILL");
            throw error;
        }
    };

    return {
        loaded: orKill(loaded.promise, LOAD_DEADLINE_MS, "load"),
        exited,
        listen() {
            tell({ type: "listen" });
            return orKill(listening.promise, LISTEN_DEADLINE_MS, "take the port");
        },
        async stop() {
            if (child.exitCode !== null || child.signalCode !== null) {
                return;
            }

            tell({ type: "stop" });

            try {
                await orKill(stopped.promise, STOP_DEADLINE_MS, "free the port");
            } catch (error) {
                log.warn({ err: error }, "work dashboard: the old worker was killed");
            }
        },
    };
}

const logFile = env.dashboard.getLogFile();

if (logFile) {
    startLogCap(logFile);
}

await withInterrupt(
    async (signal) => {
        const over = Promise.withResolvers<number>();
        signal.addEventListener("abort", () => over.resolve(0), { once: true });
        const dashboard = new DashboardSupervisor({
            head: readHead,
            sources: (folders, rev) => readSources(folders, { rev }),
            uncommitted: hasUncommittedPage,
            build,
            start: startWorker,
            end: over.resolve,
            now: Date.now,
        });

        try {
            await dashboard.start();
            const port = resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port);
            out.println(`Work dashboard at http://127.0.0.1:${port}`);
            process.exitCode = await over.promise;
        } catch (error) {
            log.error({ err: error }, "work dashboard: the start failed");
            out.printlnErr(String(error));
            process.exitCode = 1;
        }

        await dashboard.stop();
    },
    { handleTermination: true }
);
process.exit();
