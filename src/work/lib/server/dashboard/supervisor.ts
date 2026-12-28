/**
 * The dashboard of this Mac as two processes: this small one, and a worker that answers the port. The worker never loads
 * code again. When a commit changed the code, or the worker grew too large, a new worker loads first and then takes the
 * port over. The dev server it replaces loaded the whole work library again after every edit in the checkout and grew
 * from 750 MB to 3 GB in 30 edits (2026-12-28, ADR 0139).
 */
import { logger } from "@genesiscz/utils/logger";
import type { Sources } from "./sources";

const log = logger.child({ component: "work:dashboard" });

/** A worker needs about 300 MB. One above this is replaced, whatever made it grow. */
export const WORKER_RSS_LIMIT = 1024 ** 3;
/** A new worker keeps the port at least this long, so a limit that is wrong costs a swap per 10 minutes, not a loop. */
export const WORKER_MIN_AGE_MS = 10 * 60_000;
const CRASH_LIMIT = 3;

export interface WorkerExit {
    code: number | null;
    signal: string | null;
}

export interface Worker {
    /** Settles when its code is loaded, with the folders of `src/` it runs from; rejects when it ended before. */
    loaded: Promise<readonly string[]>;
    exited: Promise<WorkerExit>;
    /** Takes the port. */
    listen(): Promise<void>;
    /** Frees the port; the process ends after the answers it still owes. */
    stop(): Promise<void>;
}

export interface SupervisorDeps {
    sources(folders: readonly string[]): Promise<Sources | null>;
    uncommitted(): Promise<boolean>;
    /** Builds the page under this name, or finds it built. */
    build(name: string): Promise<void>;
    start(input: { build: string; onSeen: (rss: number) => void }): Worker;
    /** The dashboard is over: a person stopped the worker, or it does not stay up. */
    end(code: number): void;
    now(): number;
}

interface Running {
    worker: Worker;
    build: string;
    folders: readonly string[];
    sources: Sources | null;
    since: number;
}

export class DashboardSupervisor {
    private running: Running | null = null;
    private busy = false;
    private stopping = false;
    private crashes: number[] = [];
    /** The code whose build or start failed: it is tried again only after the next commit. */
    private refused: string | null = null;

    constructor(private readonly deps: SupervisorDeps) {}

    async start(): Promise<void> {
        const sources = await this.deps.sources([]);
        const page = sources?.page ?? "unversioned";
        // Edits that no commit holds have no name of their own, so such a build is never taken for a later one.
        const own = sources === null || (await this.deps.uncommitted());
        await this.swap(own ? `${page}-${this.deps.now().toString(36)}` : page);
    }

    async stop(): Promise<void> {
        this.stopping = true;
        await this.running?.worker.stop();
    }

    /** Somebody uses the dashboard, and its worker holds this much memory: the moment to look for newer code. */
    async seen(rss: number): Promise<void> {
        const running = this.running;

        if (running === null || this.busy || this.stopping) {
            return;
        }

        this.busy = true;

        try {
            const heavy = rss > WORKER_RSS_LIMIT && this.deps.now() - running.since > WORKER_MIN_AGE_MS;
            const sources = await this.deps.sources(running.folders);
            const newPage = sources !== null && running.sources !== null && sources.page !== running.sources.page;
            const newServer = sources !== null && running.sources !== null && sources.server !== running.sources.server;
            const code = sources === null ? null : `${sources.page} ${sources.server}`;

            if (!heavy && ((!newPage && !newServer) || code === this.refused)) {
                return;
            }

            if (heavy) {
                log.warn(
                    { rss, limit: WORKER_RSS_LIMIT, sinceMs: this.deps.now() - running.since },
                    "work dashboard: the worker grew past its limit and is replaced"
                );
            }

            try {
                await this.swap(newPage && code !== this.refused ? sources.page : running.build);
                this.refused = null;
            } catch (error) {
                this.refused = code;
                log.error({ err: error, code }, "work dashboard: the new code does not start; the old one stays");
            }
        } finally {
            this.busy = false;
        }
    }

    private async swap(build: string): Promise<void> {
        await this.deps.build(build);
        const worker = this.deps.start({ build, onSeen: (rss) => void this.seen(rss) });
        const folders = await worker.loaded;
        const sources = await this.deps.sources(folders);
        const previous = this.running;
        // Before the old one stops, so its end is not taken for a crash.
        this.running = { worker, build, folders, sources, since: this.deps.now() };
        void worker.exited.then((exit) => this.ended(worker, exit));
        await previous?.worker.stop();
        await worker.listen();
        log.info({ build, sources, replaced: previous !== null }, "work dashboard: the worker listens");
    }

    private async ended(worker: Worker, exit: WorkerExit): Promise<void> {
        if (this.stopping || this.running?.worker !== worker) {
            return;
        }

        // A signal is a person (Activity Monitor, kill) or macOS out of memory: starting again would work against both.
        if (exit.signal !== null) {
            log.warn({ exit }, "work dashboard: the worker was stopped from outside, so the dashboard ends");
            this.deps.end(0);
            return;
        }

        const now = this.deps.now();
        this.crashes = [...this.crashes.filter((at) => now - at < WORKER_MIN_AGE_MS), now];
        log.error({ exit, crashes: this.crashes.length }, "work dashboard: the worker ended by itself");

        if (this.crashes.length >= CRASH_LIMIT) {
            this.deps.end(1);
            return;
        }

        try {
            await this.swap(this.running.build);
        } catch (error) {
            log.error({ err: error }, "work dashboard: no worker starts any more");
            this.deps.end(1);
        }
    }
}
