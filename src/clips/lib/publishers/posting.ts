import { readPaused } from "../auto";
import type { PostingDeps } from "./deps";
import { asksForSignIn, PublisherError } from "./http";
import { askAndSettle, assertNotOut, assertStillGone, withPostLock } from "./post-ask";
import { isOpenThere } from "./post-clock";
import { type LookedPost, type PostPreview, type PostRequest, previewPost } from "./post-preview";
import { changePost, type PostRecord, postRecordSchema, readPost } from "./post-record";
import { ChangedPostError, contextOf, type PostRun, type SendParts, send } from "./post-send";
import { PostTry } from "./post-try";
import { giveYes, NO_YES, NoYesError, yesTo } from "./post-yes";
import { mayBeThere, reachOf } from "./reach";
import { publisherById } from "./registry";
import type { Publisher } from "./types";

export { PostBusyError, refreshPosts, withPostLock } from "./post-ask";
export { finishByHand, forgetPost } from "./post-end";
export { ChangedPostError, type PostRun } from "./post-send";
export { PostEndedError } from "./post-try";

type Asked = PostRequest & { fingerprint: string };

interface StartOptions {
    /** The time of a planned post has come, so it goes out instead of being planned again. */
    due?: boolean;
    /** The record as it was when the person clicked: what he cancelled after that click stays cancelled. */
    seen?: PostRecord | null;
}

/**
 * Posts what a person has just confirmed. The caller asks the person; this function refuses a post that differs from
 * the shown one, a clip that is already there, and one that fails a check. A planned post goes out only for the yes that
 * the person gave when he planned it.
 */
export function startPost(
    deps: PostingDeps,
    request: Asked,
    run: PostRun,
    { due = false, seen }: StartOptions = {}
): Promise<PostRecord> {
    const { clipId, platform } = request;
    return withPostLock(clipId, platform, async () => {
        const known = readPost(clipId, platform);
        const earlier = due ? await approved(deps, known, request.fingerprint) : known;
        const wasStopped = await readPaused();
        const hand = new PostTry({ clipId, platform }, seen === undefined ? earlier : seen, {
            signal: run.signal,
            isStopped: async () => !wasStopped && (await readPaused()),
        });

        // Every request that leads to the post asks first whether the person still wants it. A question to the site does not.
        const watched: PostingDeps = {
            ...deps,
            http: async (ask) => {
                await hand.wanted();
                return deps.http(ask);
            },
        };
        const look = await lookAgain({ deps, watched }, request, { earlier, due, signal: run.signal });
        const { preview, content } = look;
        assertShown(preview, request.fingerprint);

        if (earlier && !preview.resumes) {
            await assertNotOut(deps, earlier, { signal: run.signal, caption: preview.caption });
            await assertStillGone(deps, earlier, run.signal);
        }

        const publisher = publisherById(deps.publishers, preview.publisher);
        const now = new Date().toISOString();
        const next = postRecordSchema.parse({
            version: 1,
            clipId,
            channelId: request.channelId,
            platform,
            publisher: publisher.id,
            state: "uploading",
            message: null,
            url: null,
            afterwards: preview.afterwards,
            movie: preview.movie,
            caption: preview.caption,
            fingerprint: preview.fingerprint,
            remote: null,
            plan: request.at ? planOf(request) : null,
            startedAt: now,
            updatedAt: now,
            labels: { madeByAi: content.madeByAi, disclosure: content.disclosure },
            cost: preview.cost,
            reach: "nothing",
            movieSha: look.sha,
            clock: preview.waits !== "site",
        });

        // A time that only this Mac can keep: the approval is saved, and nothing is sent yet.
        if (preview.waits === "mac" && !due && !preview.resumes) {
            return plan(deps, hand, next, publisher);
        }

        const parts = { deps, watched, run, hand, publisher, look, request };
        return publisher.capabilities.posts
            ? await send(parts, { next, earlier: preview.resumes ? earlier : null, due })
            : await byHand(parts, next);
    });
}

const planOf = ({ fingerprint: _, ...asked }: Asked): PostRequest => asked;

/** The clock names a post, and only the yes in the vault lets it out. */
async function approved(deps: PostingDeps, record: PostRecord | null, fingerprint: string): Promise<PostRecord> {
    const waits = record?.state === "planned" || record?.state === "uploading";

    if (!record || !waits || record.fingerprint !== fingerprint || !record.clock) {
        throw new Error("This post is not planned any more");
    }

    const yes = await yesTo(await deps.vault(), record);

    if (!yes) {
        throw new NoYesError(NO_YES);
    }

    if (!yes.last || mayBeThere(reachOf(record))) {
        return record;
    }

    // Its last request went out for this yes, and the record says less. Killed between the two writes, it still knows
    // its upload, so the site is asked. A record that was put back does not.
    if (record.state === "planned" || !record.remote) {
        throw new NoYesError("This post was sent before, and its file was put back after that.", true);
    }

    return changePost(record, (now) => ({ ...(now ?? record), reach: "maybe" }));
}

/**
 * What the person saw, computed again. When his earlier click may have reached the site and he wants another post now,
 * the site is asked first: once it says no, the new one can go.
 */
async function lookAgain(
    { deps, watched }: Pick<SendParts, "deps" | "watched">,
    request: Asked,
    { earlier, due, signal }: { earlier: PostRecord | null; due: boolean; signal: AbortSignal }
): Promise<LookedPost> {
    const asked = planOf(request);
    const look = await previewPost(watched, asked, signal, { due });

    if (due || look.preview.ready || !earlier || !isOpenThere(earlier) || earlier.fingerprint === request.fingerprint) {
        return look;
    }

    await askAndSettle(deps, earlier, signal);
    return previewPost(deps, asked, signal);
}

async function plan(deps: PostingDeps, hand: PostTry, next: PostRecord, publisher: Publisher): Promise<PostRecord> {
    if (publisher.capabilities.posts && next.plan?.at) {
        await giveYes(await deps.vault(), next, { fingerprint: next.fingerprint, at: next.plan.at });
    }

    const planned = hand.open({ ...next, state: "planned", afterwards: [] });
    await deps.arm();
    return planned;
}

/** The page is opened and the file is shown. What is sent by hand keeps its name, because the person takes that file. */
async function byHand(parts: SendParts, next: PostRecord): Promise<PostRecord> {
    const { deps, publisher, look, hand, run } = parts;
    const context = await contextOf(parts);
    const clip = await deps.readFile(look.preview.movie, run.signal);
    run.progress(null, "Preparing the post");
    await hand.wanted();
    const { id, data } = await publisher.prepare(context, clip, look.content);
    const status = await publisher.status(context, { id, data, secret: null });
    return hand.open({ ...next, state: status.state, message: status.message, remote: { id, data } });
}

function assertShown(preview: PostPreview, fingerprint: string): void {
    const stops = preview.findings.filter((finding) => finding.status === "missing");

    // Without the login the site names no choices either, so each other reason is only a result of it.
    const account = stops.find((finding) => finding.rule === "account");

    if (account && asksForSignIn(account.message)) {
        throw new PublisherError(account.message, "reconnect", "token-refused");
    }

    if (stops.length > 0) {
        throw new Error(`This cannot be posted: ${stops.map((finding) => finding.message).join("; ")}`);
    }

    if (preview.fingerprint !== fingerprint) {
        throw new ChangedPostError(
            "The post is not the one that was shown (the movie, the caption or a choice changed). Look at it again."
        );
    }
}
