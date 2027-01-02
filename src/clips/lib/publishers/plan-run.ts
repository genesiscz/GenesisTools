import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { readPaused } from "../auto";
import { readChannels } from "../channels";
import { findChannel } from "../publishing";
import { openContext, type PostingDeps } from "./deps";
import { afterFailedTry, backToPlanned } from "./due-again";
import { PublisherError } from "./http";
import { LATE_MS } from "./late";
import { askOpenPosts, dropSecrets, vaultOf } from "./post-ask";
import { disarmWhenDone, isDue, planTime } from "./post-clock";
import { cancelPost } from "./post-end";
import { changePost, listPosts, type PostRecord, readPost } from "./post-record";
import { PostEndedError } from "./post-try";
import { NoYesError } from "./post-yes";
import { ChangedPostError, PostBusyError, type PostRun, startPost, withPostLock } from "./posting";
import { reachOf } from "./reach";
import { publisherById } from "./registry";

export { LATE_MS };

const { log } = logger.scoped("clips-publish");

/** The posts whose time has come. */
export function duePosts(now: number): PostRecord[] {
    return listPosts().filter((record) => isDue(record, now));
}

const again = (record: PostRecord) =>
    `To send it now: ${toolCommand("clips post")} ${record.clipId} --channel ${record.channelId} --to ${record.platform} (add --at for a new time).`;

/** Writes to a post that no run holds. What a person or a run wrote since `record` was read stays. */
const changeWaiting = (record: PostRecord, change: Partial<PostRecord>): PostRecord =>
    changePost(record, (now) => (now && now.updatedAt !== record.updatedAt ? now : { ...(now ?? record), ...change }));

/** Late only when nothing can be at the site. Else the first try may be out, so it stays a stopped upload. */
function late(record: PostRecord, message: string): PostRecord {
    return changeWaiting(record, { state: "late", message, afterwards: [], reach: "nothing" });
}

/**
 * Sends one post whose time has come. The person approved it when he planned it, and the checks, the caption and the time
 * are all here. It asks nothing and approves nothing. Null: nothing was to do.
 */
async function sendOne(deps: PostingDeps, record: PostRecord, run: PostRun): Promise<PostRecord | null> {
    const at = planTime(record);
    const now = deps.host.now();
    const { clipId, platform, plan } = record;

    // "Stop all": it stays as it is, and the page says that it will not go out.
    if (!plan || !isDue(record, now) || (await readPaused())) {
        return null;
    }

    if (record.state === "planned" && now - at > LATE_MS) {
        return late(
            record,
            `The Mac slept, ${toolCommand("daemon")} did not run or all work was stopped at its time, so nothing was sent. ${again(record)}`
        );
    }

    if (record.state === "planned" && record.changedAt !== null) {
        const why = record.changedWhy
            ? `${record.changedWhy} Nothing was sent.`
            : "You changed the clip after you planned it, so nothing was sent.";
        return late(record, `${why} ${again(record)}`);
    }

    const publisher = publisherById(deps.publishers, record.publisher);

    if (!publisher.capabilities.posts) {
        return late(record, `It is time to post this by hand. ${again(record)}`);
    }

    try {
        return await startPost(deps, { ...plan, fingerprint: record.fingerprint }, run, { due: true });
    } catch (error) {
        run.signal.throwIfAborted();

        // Another run holds this post now, or a person ended it; what they saved is the truth.
        if (error instanceof PostBusyError || error instanceof PostEndedError) {
            return null;
        }

        log.warn({ error, clipId, platform }, "a planned post did not go out");
        const current = readPost(clipId, platform);
        return current && afterError(deps, current, error);
    }
}

async function afterError(deps: PostingDeps, current: PostRecord, error: unknown): Promise<PostRecord> {
    const why = error instanceof Error ? error.message : String(error);

    if (error instanceof NoYesError) {
        const state = error.wasSent
            ? { state: "unknown" as const, reach: "maybe" as const }
            : { state: "late" as const };
        const refused = changeWaiting(current, { ...state, message: why, afterwards: [] });
        await dropSecrets(await vaultOf(deps, publisherById(deps.publishers, current.publisher)), refused);
        return refused;
    }

    if (error instanceof ChangedPostError) {
        const changedAt = new Date(deps.host.now()).toISOString();
        return late({ ...current, changedAt }, `${why} ${again(current)}`);
    }

    const isPassing = error instanceof PublisherError && error.remedy === "resume";
    const verdict = afterFailedTry(current, deps.host.now(), isPassing);

    if (verdict === "again") {
        return changeWaiting(current, backToPlanned(current, why));
    }

    return verdict === "late" ? late(current, `${why} ${again(current)}`) : current;
}

/**
 * A post cut before its last request is late once its time to go on by itself is over: nothing of it is public. When the
 * site may have it, it stays a stopped upload. A run that holds the post now is left alone.
 */
export async function closeCutPosts(now: number): Promise<PostRecord[]> {
    const cut = (record: PostRecord | null) =>
        record?.state === "uploading" && reachOf(record) === "nothing" && now - planTime(record) > LATE_MS
            ? record
            : null;
    const closed: PostRecord[] = [];

    for (const { clipId, platform } of listPosts().filter((record) => cut(record))) {
        try {
            await withPostLock(clipId, platform, async () => {
                const record = cut(readPost(clipId, platform));

                if (record) {
                    closed.push(late(record, `The upload stopped before the site got anything. ${again(record)}`));
                }
            });
        } catch (error) {
            if (!(error instanceof PostBusyError)) {
                throw error;
            }
        }
    }

    return closed;
}

/** Sends one due post for the service. It reads the post record, so a caller can name a post and nothing else. */
export async function sendDuePost(
    deps: PostingDeps,
    { clipId, platform }: { clipId: string; platform: PostRecord["platform"] },
    run: PostRun
): Promise<PostRecord | null> {
    const record = readPost(clipId, platform);
    await closeCutPosts(deps.host.now());
    const sent = record ? await sendOne(deps, record, run) : null;
    await disarmWhenDone(deps);
    return sent;
}

/** Every due post, in this process, and the questions that are open. The way without a service. */
export async function runDuePosts(deps: PostingDeps, run: PostRun): Promise<PostRecord[]> {
    const touched = await closeCutPosts(deps.host.now());
    touched.push(...(await askOpenPosts(deps, run.signal)));

    for (const record of duePosts(deps.host.now())) {
        run.signal.throwIfAborted();
        const done = await sendOne(deps, record, run);

        if (done) {
            touched.push(done);
        }
    }

    await disarmWhenDone(deps);
    return touched;
}

/**
 * Takes a post out of the plan, or moves a time that the site keeps. A post that waits on this Mac is moved by
 * approving it again with a new time.
 */
export async function changePlan(
    deps: PostingDeps,
    {
        clipId,
        platform,
        at,
        signal,
    }: { clipId: string; platform: PostRecord["platform"]; at: string | null; signal: AbortSignal }
): Promise<PostRecord> {
    const record = readPost(clipId, platform);

    if (at === null && record?.state !== "scheduled") {
        return cancelPost(deps, { clipId, platform });
    }

    if (!record?.plan) {
        throw new Error(`No planned post of ${clipId} on ${platform}`);
    }

    if (record.state === "planned" || record.state === "late") {
        throw new Error(
            `A new time needs a new approval: ${toolCommand("clips post")} ${clipId} --channel ${record.channelId} --to ${platform} --at <time>`
        );
    }

    const publisher = publisherById(deps.publishers, record.publisher);

    if (record.state !== "scheduled" || !publisher.reschedule || !record.remote) {
        throw new Error(`${clipId} on ${platform} is ${record.state}, so there is no time to change`);
    }

    if (at !== null && Date.parse(at) <= deps.host.now()) {
        throw new Error("That time is past");
    }

    const channel = findChannel(readChannels(), record.channelId);
    const context = await openContext({ deps, publisher, channel, platform, signal });
    await publisher.reschedule(context, { ...record.remote, secret: null }, at);
    const plan = record.plan;

    return changePost(record, (now) => ({
        ...(now ?? record),
        ...(at === null
            ? {
                  state: "needs-person" as const,
                  message: "It is on the site as private and has no time any more. Publish or delete it there.",
                  plan: null,
              }
            : { plan: { ...plan, at }, message: "The site got the new time." }),
    }));
}
