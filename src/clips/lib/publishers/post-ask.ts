import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { LockTimeoutError, withFileLock } from "@genesiscz/utils/storage/file-lock";
import { readChannels } from "../channels";
import { findChannel } from "../publishing";
import { openContext, type PostingDeps } from "./deps";
import { LATE_MS } from "./late";
import { isAskedNow, isOpenThere, thereSince } from "./post-clock";
import { changePost, listPosts, type PostRecord, postLockPath, readPost } from "./post-record";
import { dropYes } from "./post-yes";
import { LOST_ANSWER, mayBeThere, NO_ANSWER, reachOf } from "./reach";
import type { Platform, Publisher, PublisherContext, RemotePost, RemoteStatus } from "./types";
import { type PublisherVault, uploadSecrets } from "./vault";

const { log } = logger.scoped("clips-publish");

const LOCK_WAIT_MS = 500;

/** Another run holds the lock of this post. */
export class PostBusyError extends Error {}

export async function withPostLock<T>(clipId: string, platform: Platform, run: () => Promise<T>): Promise<T> {
    try {
        return await withFileLock(postLockPath(clipId, platform), run, LOCK_WAIT_MS);
    } catch (error) {
        if (error instanceof LockTimeoutError) {
            throw new PostBusyError(`Another run posts ${clipId} to ${platform} now`);
        }

        throw error;
    }
}

export const vaultOf = (deps: PostingDeps, publisher: Publisher): Promise<PublisherVault> | null =>
    publisher.connectMethods.length > 0 ? deps.vault() : null;

/** What only helps to go on is not needed any more. A fault here must not touch what the record says. */
export async function dropSecrets(vault: PublisherVault | null, record: PostRecord): Promise<void> {
    const { publisher, channelId, platform, clipId } = record;

    try {
        if (vault) {
            await uploadSecrets.drop(vault, { publisher, channelId, platform }, clipId);
            await dropYes(vault, record);
        }
    } catch (error) {
        log.warn({ error, clipId, platform }, "the address of an ended upload stays in the vault");
    }
}

interface Asked {
    publisher: Publisher;
    context: PublisherContext;
    status: RemoteStatus;
}

/** One question to the site about a post. It never sends anything. */
export async function askSite(
    deps: PostingDeps,
    record: PostRecord,
    { signal, remote = record.remote }: { signal: AbortSignal; remote?: PostRecord["remote"] }
): Promise<Asked | null> {
    const publisher = deps.publishers.find((item) => item.id === record.publisher);

    if (!remote || !publisher?.capabilities.posts) {
        return null;
    }

    const { channelId, platform, clipId } = record;
    const channel = findChannel(readChannels(), channelId);
    const context = await openContext({ deps, publisher, channel, platform, signal });
    const vault = await vaultOf(deps, publisher);
    const place = { publisher: publisher.id, channelId, platform };
    // Without its address nobody can ask YouTube what became of an upload.
    const secret = vault ? await uploadSecrets.read(vault, place, clipId, remote.id) : null;
    return { publisher, context, status: await publisher.status(context, { ...remote, secret }) };
}

const saved = ({ id, data }: RemotePost) => ({ id, data });

/** Writes down what the site says now. */
export async function settle(
    deps: PostingDeps,
    { publisher, context, status }: Asked,
    record: PostRecord
): Promise<PostRecord> {
    const now = deps.host.now();
    const at = new Date(now).toISOString();
    const reach = reachOf(record);
    const remote = status.remote ? saved(status.remote) : record.remote;
    const base = { remote, asked: { at, answered: true } };
    const write = (change: Partial<PostRecord>) =>
        changePost(record, (known) => ({ ...(known ?? record), ...base, ...change }));

    // The site counts late, or it does not list the post yet. Neither is a no.
    const isTooEarly = status.notListed && now - thereSince(record) <= LATE_MS;
    const state = isTooEarly || (status.state === "uploading" && reach === "has") ? "processing" : status.state;

    if (state === "uploading") {
        return write({});
    }

    if (state === "failed") {
        const failed = write({ state, message: status.message, plan: null });
        await dropSecrets(await vaultOf(deps, publisher), failed);
        return failed;
    }

    const there = { reach: "has", hasAt: record.hasAt ?? at, onlyMe: status.onlyMe ?? false } as const;

    if (state !== "published") {
        const plan = record.plan && status.dueAt ? { ...record.plan, at: status.dueAt } : record.plan;
        const message = isTooEarly ? `${publisher.title} does not list it yet.` : status.message;
        const kept = write({ ...there, state, message, plan });
        await dropSecrets(await vaultOf(deps, publisher), kept);
        return kept;
    }

    // Saved before the link is asked for: a fault there must not lose that it is public.
    const by = status.outAt ? "site" : "seen";
    const out = status.onlyMe ? null : (record.out ?? { at: status.outAt ?? at, by });
    const done = write({ ...there, state, message: status.message, afterwards: [], out });
    await dropSecrets(await vaultOf(deps, publisher), done);

    try {
        const url = await publisher.link(context, status);
        return url ? changePost(done, (known) => ({ ...(known ?? done), url })) : done;
    } catch (error) {
        log.warn({ error, clipId: record.clipId, platform: record.platform }, "a public post could not be recorded");
        const why = error instanceof Error ? error.message : String(error);
        const message = `It is public, but its link is not recorded: ${why}`;
        return changePost(done, (known) => ({ ...(known ?? done), message }));
    }
}

/** The site was asked and said nothing. After half an hour a person has to look there. */
export function unanswered(deps: PostingDeps, record: PostRecord, message: string): PostRecord {
    const now = deps.host.now();
    const asked = { at: new Date(now).toISOString(), answered: false };
    const isLong = isOpenThere(record) && now - thereSince(record) > LATE_MS;
    const words = reachOf(record) === "has" ? NO_ANSWER : LOST_ANSWER;
    return changePost(record, (known) => ({
        ...(known ?? record),
        asked,
        ...(isLong ? { state: "unknown" as const, message: words } : { message }),
    }));
}

/** One question, and what came of it in the record. A site that does not answer throws nothing here. */
export async function askAndSettle(deps: PostingDeps, record: PostRecord, signal: AbortSignal): Promise<PostRecord> {
    try {
        const asked = await askSite(deps, record, { signal });
        return asked ? await settle(deps, asked, record) : record;
    } catch (error) {
        signal.throwIfAborted();
        log.warn({ error, clipId: record.clipId, platform: record.platform }, "a post could not be asked about");
        return unanswered(deps, record, error instanceof Error ? error.message : String(error));
    }
}

const needsLook = (record: PostRecord) =>
    record.remote !== null &&
    (["uploading", "late", "processing", "scheduled", "needs-person", "unknown"].includes(record.state) ||
        (record.state === "published" && !record.url));

async function askEach(
    deps: PostingDeps,
    posts: readonly PostRecord[],
    isWanted: (record: PostRecord) => boolean,
    signal: AbortSignal
): Promise<PostRecord[]> {
    const asked: PostRecord[] = [];

    for (const { clipId, platform } of posts.filter(isWanted)) {
        try {
            await withPostLock(clipId, platform, async () => {
                const record = readPost(clipId, platform);

                if (record && isWanted(record)) {
                    asked.push(await askAndSettle(deps, record, signal));
                }
            });
        } catch (error) {
            // The run that holds it hears the answer itself.
            if (!(error instanceof PostBusyError)) {
                throw error;
            }
        }
    }

    return asked;
}

/** Asks the sites about the posts that are still open. It never sends and never publishes; it may renew a login. */
export async function refreshPosts(
    deps: PostingDeps,
    { clipId, signal }: { clipId?: string; signal: AbortSignal }
): Promise<PostRecord[]> {
    await askEach(deps, listPosts(clipId), needsLook, signal);
    return listPosts(clipId);
}

/** The clock's questions: about posts that a site has or may have and whose end nobody knows. */
export function askOpenPosts(deps: PostingDeps, signal: AbortSignal): Promise<PostRecord[]> {
    const paid = new Set(deps.publishers.filter(({ capabilities }) => capabilities.asksCost).map(({ id }) => id));
    const isWanted = (record: PostRecord) => isAskedNow(record, deps.host.now(), { costs: paid.has(record.publisher) });
    return askEach(deps, listPosts(), isWanted, signal);
}

/**
 * An earlier try can be at the site, whatever its record says. So the site is asked before a new post, and nothing is
 * sent while the first one is there, may be there, or cannot be asked about.
 */
export async function assertNotOut(
    deps: PostingDeps,
    earlier: PostRecord,
    { signal, caption: wantedCaption }: { signal: AbortSignal; caption: string }
): Promise<void> {
    const { clipId, platform } = earlier;
    const isOpen = mayBeThere(reachOf(earlier));
    const title = deps.publishers.find(({ id }) => id === earlier.publisher)?.title ?? earlier.publisher;
    const toForget = `When it is not there: ${toolCommand("clips posts")} ${clipId} --platform ${platform} --forget`;
    let asked: Asked | null;

    try {
        asked = await askSite(deps, earlier, { signal });
    } catch (error) {
        signal.throwIfAborted();
        log.warn({ error, clipId, platform }, "an earlier try could not be asked about");

        if (!isOpen) {
            // Its last request never went out, so it cannot be there.
            return;
        }

        const why = error instanceof Error ? error.message : String(error);
        throw new Error(
            `An earlier try of this clip reached ${title}, and the site could not be asked about it (${why}). So nothing was sent. Look on the site. ${toForget}`
        );
    }

    if (!asked || asked.status.state === "failed" || (asked.status.state === "uploading" && !isOpen)) {
        return;
    }

    if (asked.status.state === "uploading") {
        throw new Error(
            `${title} does not say yet what became of your first try, so nothing was sent again. Look on the site. ${toForget}`
        );
    }

    const { caption, remote } = await settle(deps, asked, earlier);
    const page = remote && asked.publisher.changePage?.({ ...remote, secret: null });
    const text = caption === wantedCaption ? "" : ` It has the text of your first click${page ? `: ${page}` : "."}`;
    throw new Error(`The earlier upload went through after all, so nothing was sent again.${text}`);
}

/** A person said that the first try is not there. The site is asked once more, and only a clear yes stops the new one. */
export async function assertStillGone(deps: PostingDeps, earlier: PostRecord, signal: AbortSignal): Promise<void> {
    const { gaveUp, clipId, platform } = earlier;

    if (!gaveUp) {
        return;
    }

    const first: PostRecord = { ...earlier, publisher: gaveUp.publisher, remote: gaveUp.remote, reach: "maybe" };
    const asked = await askSite(deps, first, { signal }).catch((error: unknown) => {
        signal.throwIfAborted();
        log.info({ error, clipId, platform }, "a try that a person gave up could not be asked about");
        return null;
    });

    // A draft of TikTok does not count: nobody but the person can make it public, and he looked.
    if (asked && ["published", "scheduled"].includes(asked.status.state)) {
        const { publisher, remote } = gaveUp;
        const back = changePost(earlier, (known) => ({ ...(known ?? earlier), publisher, remote, gaveUp: null }));
        await settle(deps, asked, back);
        throw new Error("The first try of this clip came after all, so nothing was sent again.");
    }
}
