import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import type { EngineJobFacts } from "./readiness";
import type { LaunchEngine } from "./request";
import { EngineJobStore } from "./store";
import { VoiceRounds } from "./voice-round";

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
    rounds?: VoiceRounds;
}

/** The look at a round of changed voices, among the ids of jobs. */
const ROUND = "voice-round";

/**
 * The check the daemon makes each minute for a job that outlived the service: it starts the service only when the
 * job's reason to wait is over (the Mac is on power again, the transcript came), so a job that waits for a day keeps
 * no process alive. A round of changed voices that nobody looked at yet counts like a job. Nothing waits: one read of
 * a small folder. It never changes a job; the service does that.
 */
export function createEngineWaker(options: EngineWakerOptions = {}): () => Promise<EngineWake> {
    const lastLook = new Map<string, number>();

    const due = ({ id, since }: { id: string; since: string }, now: number): boolean => {
        const old = now - Date.parse(since) >= NEW_JOB_MS;
        return !old || now - (lastLook.get(id) ?? 0) >= OLD_JOB_EVERY_MS;
    };

    return async () => {
        // A store outside the normal home gets no service by itself, as it gets no watcher.
        if (!options.jobs && sandboxInstalled()) {
            return "nothing";
        }

        const active = (options.jobs ?? new EngineJobStore()).list({ active: true });
        const round = (options.rounds ?? new VoiceRounds()).open();

        for (const id of lastLook.keys()) {
            if (!(id === ROUND && round) && !active.some((job) => job.id === id)) {
                lastLook.delete(id);
            }
        }

        // A run that is alive has its service, and that service starts the next job.
        if ((active.length === 0 && !round) || active.some((job) => job.state === "running")) {
            return "nothing";
        }

        const now = options.now?.() ?? new Date();
        const looks = active.filter((job) => due({ id: job.id, since: job.queuedAt }, now.getTime()));
        const lookAtRound = round && due({ id: ROUND, since: round.last }, now.getTime()) ? round : undefined;

        if (looks.length === 0 && !lookAtRound) {
            return "waits";
        }

        const { engineJobFacts, jobReadiness, roundReady } = await import("./readiness");
        const store = options.store ?? new MeetingStore();
        const configStore = options.config ?? new MeetingsConfigStore();
        const config = await configStore.read();
        const facts = options.facts ?? engineJobFacts({ store, config: () => configStore.read() });

        let goesOn: string | undefined;

        for (const job of looks) {
            lastLook.set(job.id, now.getTime());

            if ((await jobReadiness({ job, store, config, facts, now, voicesChanging: !!round })).kind !== "wait") {
                goesOn = job.id;
                break;
            }
        }

        if (!goesOn && lookAtRound) {
            lastLook.set(ROUND, now.getTime());
            goesOn = (await roundReady({ round: lookAtRound, config, facts, now })) ? ROUND : undefined;
        }

        if (!goesOn) {
            return "waits";
        }

        const launch = await (options.launch ?? (await import("./request")).launchEngineService)();

        if (launch.status === "failed") {
            log.warn({ job: goesOn, reason: launch.reason }, "the service for a waiting engine job did not start");
            return "waits";
        }

        log.info({ job: goesOn, launch: launch.status }, "a waiting engine job can go on");
        return "launched";
    };
}
