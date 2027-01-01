import { logger } from "@genesiscz/utils/logger";
import { readLiveServiceEntry } from "@genesiscz/utils/rpc/service-entry";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { readPaused } from "../auto";
import type { PostingDeps } from "./deps";
import { closeCutPosts, duePosts, runDuePosts } from "./plan-run";
import { askOpenPosts } from "./post-ask";
import { disarmWhenDone } from "./post-clock";
import { type PostRecord, readPost } from "./post-record";

const { log } = logger.scoped("clips-publish");

/** The job of one post may upload a large movie. The daemon stops this task after 30 minutes. */
const LOOK_EVERY_MS = 1_000;
const OPEN_STATES = new Set(["queued", "running"]);

export interface ClockService {
    dir: string;
    /** Starts the service when it does not run; false when it cannot start. */
    start: () => Promise<boolean>;
}

async function connect({ dir, start }: ClockService): Promise<RpcSocketClient | null> {
    if (!readLiveServiceEntry(dir) && !(await start())) {
        return null;
    }

    const entry = readLiveServiceEntry(dir);

    if (!entry) {
        return null;
    }

    try {
        return await RpcSocketClient.connect({
            socket: entry.socket,
            logScope: "clips-publish",
            label: "clips service",
        });
    } catch (error) {
        log.warn({ error }, "the clips service did not answer, so this run sends the post itself");
        return null;
    }
}

/**
 * The clock of each minute. It hands a due post to the service, so that the window shows the upload and Stop reaches
 * it. The job holds only the clip and the site. Without a service this process sends the post itself. In between it asks
 * the sites about the posts whose end nobody knows, and never sends one of those again.
 */
export async function postDue(deps: PostingDeps, service: ClockService, signal: AbortSignal): Promise<PostRecord[]> {
    const run = { signal, progress: () => {} };

    if (await readPaused()) {
        return [];
    }

    const closed = await closeCutPosts(deps.host.now());
    const due = duePosts(deps.host.now());
    const client = due.length > 0 ? await connect(service) : null;

    if (!client) {
        return [...closed, ...(await runDuePosts(deps, run))];
    }

    try {
        const sent: PostRecord[] = await askOpenPosts(deps, signal);

        for (const { clipId, platform } of due) {
            const started = await client.call<{ job: { id: string } }>("post.due", { clipId, platform }, { signal });
            await jobEnded(client, started.job.id, deps, signal);
            const record = readPost(clipId, platform);

            if (record) {
                sent.push(record);
            }
        }

        await disarmWhenDone(deps);
        return [...closed, ...sent];
    } finally {
        client.close();
    }
}

async function jobEnded(client: RpcSocketClient, id: string, deps: PostingDeps, signal: AbortSignal): Promise<void> {
    for (;;) {
        const { jobs } = await client.call<{ jobs: Array<{ id: string; state: string }> }>("job.list", {}, { signal });

        if (!jobs.some((job) => job.id === id && OPEN_STATES.has(job.state))) {
            return;
        }

        await deps.host.sleep(LOOK_EVERY_MS, signal);
    }
}
