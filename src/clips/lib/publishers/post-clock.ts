import type { PostingDeps } from "./deps";
import { LATE_MS } from "./late";
import { listPosts, type PostRecord } from "./post-record";
import { mayBeThere, reachOf } from "./reach";

export const planTime = (record: PostRecord): number => (record.plan?.at ? Date.parse(record.plan.at) : Number.NaN);

/** Waits for its time on this Mac, or stopped on the way and may still go on in time. A person's Stop ends that. */
export function isWaiting(record: PostRecord, now: number): boolean {
    if (record.plan === null || !record.clock || record.stoppedAt !== null) {
        return false;
    }

    return record.state === "planned" || (record.state === "uploading" && now - planTime(record) <= LATE_MS);
}

export const isDue = (record: PostRecord, now: number) => isWaiting(record, now) && planTime(record) <= now;

/** Since when the site may have it. */
export const thereSince = ({ hasAt, lastAt, startedAt }: PostRecord) => Date.parse(hasAt ?? lastAt ?? startedAt);

const OPEN_THERE: ReadonlySet<PostRecord["state"]> = new Set(["uploading", "processing", "unknown"]);

/** The site has it or may have it, and nobody knows its end. */
export const isOpenThere = (record: PostRecord): boolean =>
    record.remote !== null && OPEN_THERE.has(record.state) && mayBeThere(reachOf(record));

/** The clock still has questions about it: for half an hour, and once after that. It never sends. */
export function isAsked(record: PostRecord, now: number): boolean {
    if (!isOpenThere(record) || isWaiting(record, now)) {
        return false;
    }

    const since = thereSince(record);
    return record.asked ? Date.parse(record.asked.at) - since <= LATE_MS : now - since <= 2 * LATE_MS;
}

/**
 * Each minute. Where an answer costs something, each question waits twice as long as the one before, which makes about six.
 */
export function isAskedNow(record: PostRecord, now: number, { costs }: { costs: boolean }): boolean {
    const since = thereSince(record);
    const last = record.asked ? Date.parse(record.asked.at) - since : 0;
    return isAsked(record, now) && (!costs || now - since >= 2 * last);
}

/** Without a post that waits or that the site still owes an answer for, the task of each minute goes. */
export async function disarmWhenDone(deps: PostingDeps): Promise<void> {
    const now = deps.host.now();

    if (!listPosts().some((record) => isWaiting(record, now) || isAsked(record, now))) {
        await deps.disarm();
    }
}
