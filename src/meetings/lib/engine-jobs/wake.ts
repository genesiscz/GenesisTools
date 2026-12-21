import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import type { EngineJob } from "./job";
import type { EngineJobFacts } from "./readiness";
import type { LaunchEngine } from "./request";
import { EngineJobStore } from "./store";

const { log } = logger.scoped("meetings-engine-jobs");

/** A job younger than this is looked at on each check, an older one every `OLD_JOB_EVERY_MS`. */
const NEW_JOB_MS = 60 * 60_000;
const OLD_JOB_EVERY_MS = 10 * 60_000;

/** What one check did: nothing waits, a job still has its reason to wait, or the service was started for one. */
export type EngineWake = "nothing" | "waits" | "launched";

export interface EngineWakerOptions {
    jobs?: EngineJobStore;
    store?: MeetingStore;
    config?: MeetingsConfigStore;
    facts?: EngineJobFacts;
    launch?: LaunchEngine;
    now?: () => Date;
}

/**
 * The check the daemon makes each minute for a job that outlived the service: it starts the service only when the
 * job's reason to wait is over (the Mac is on power again, the transcript came), so a job that waits for a day keeps
 * no process alive. Nothing waits: one read of a small folder. It never changes a job; the service does that.
 */
export function createEngineWaker(options: EngineWakerOptions = {}): () => Promise<EngineWake> {
    const lastLook = new Map<string, number>();

    const due = (job: EngineJob, now: number): boolean => {
        const old = now - Date.parse(job.queuedAt) >= NEW_JOB_MS;
        return !old || now - (lastLook.get(job.id) ?? 0) >= OLD_JOB_EVERY_MS;
    };

    return async () => {
        // A store outside the normal home gets no service by itself, as it gets no watcher.
        if (!options.jobs && sandboxInstalled()) {
            return "nothing";
        }

        const active = (options.jobs ?? new EngineJobStore()).list({ active: true });

        for (const id of lastLook.keys()) {
            if (!active.some((job) => job.id === id)) {
                lastLook.delete(id);
            }
        }

        // A run that is alive has its service, and that service starts the next job.
        if (active.length === 0 || active.some((job) => job.state === "running")) {
            return "nothing";
        }

        const now = options.now?.() ?? new Date();
        const looks = active.filter((job) => due(job, now.getTime()));

        if (looks.length === 0) {
            return "waits";
        }

        const { engineJobFacts, jobReadiness } = await import("./readiness");
        const store = options.store ?? new MeetingStore();
        const configStore = options.config ?? new MeetingsConfigStore();
        const config = await configStore.read();
        const facts = options.facts ?? engineJobFacts({ store, config: () => configStore.read() });

        for (const job of looks) {
            lastLook.set(job.id, now.getTime());

            if ((await jobReadiness({ job, store, config, facts, now })).kind === "wait") {
                continue;
            }

            const launch = await (options.launch ?? (await import("./request")).launchEngineService)();

            if (launch.status === "failed") {
                log.warn({ job: job.id, reason: launch.reason }, "the service for a waiting engine job did not start");
                return "waits";
            }

            log.info({ job: job.id, launch: launch.status }, "a waiting engine job can go on");
            return "launched";
        }

        return "waits";
    };
}
