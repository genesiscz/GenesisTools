import { readChannels } from "../channels";
import { POST_JOBS } from "../service/job-rules";
import type { Job } from "../service/protocol";
import { type PostRecord, postHeld } from "./post-record";
import { type Busy, type PlanFacts, postKey } from "./post-words";

/** A run of another process (the terminal, the clock) can hold a post in these states, and it has no job here. */
const HELD_STATES: ReadonlySet<PostRecord["state"]> = new Set(["planned", "uploading", "processing", "unknown"]);

/** What a row needs beside its record: who holds it now, what changed, where to look, and "Stop all". */
export function planFacts({
    records,
    jobs,
    now,
    paused,
}: {
    records: readonly PostRecord[];
    jobs: readonly Job[];
    now: number;
    paused: boolean;
}): PlanFacts {
    const busy = new Map<string, Busy>();
    const accounts = new Map(readChannels().channels.map((channel) => [channel.id, channel.accounts]));

    for (const record of records.filter(({ state }) => HELD_STATES.has(state))) {
        if (postHeld(record.clipId, record.platform)) {
            busy.set(postKey(record), { jobId: null, runs: true });
        }
    }

    for (const { id, kind, state, target } of jobs) {
        const isOpen = state === "queued" || state === "running";

        if (isOpen && POST_JOBS.has(kind) && target.clipId && target.url) {
            const key = `${target.clipId}/${target.url}`;
            busy.set(key, { jobId: id, runs: state === "running" || (busy.get(key)?.runs ?? false) });
        }
    }

    const pages = records.flatMap((record): Array<[string, string]> => {
        const page = accounts.get(record.channelId)?.find(({ platform }) => platform === record.platform)?.url;
        return page ? [[postKey(record), page]] : [];
    });
    const signedIn = records.flatMap((record): Array<[string, number]> => {
        const account = accounts.get(record.channelId)?.find(({ platform }) => platform === record.platform);
        return account?.connection ? [[postKey(record), Date.parse(account.connection.connectedAt)]] : [];
    });
    return {
        now,
        busy,
        paused,
        changed: new Set(records.filter(({ changedAt }) => changedAt !== null).map(postKey)),
        pages: new Map(pages),
        signedIn: new Map(signedIn),
    };
}
