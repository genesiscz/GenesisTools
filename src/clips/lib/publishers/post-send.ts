import { logger } from "@genesiscz/utils/logger";
import { readChannels } from "../channels";
import { findChannel } from "../publishing";
import { openContext, type PostingDeps } from "./deps";
import { holdFile } from "./held-file";
import { PublisherError } from "./http";
import { dropSecrets, settle, unanswered, vaultOf } from "./post-ask";
import { disarmWhenDone } from "./post-clock";
import type { LookedPost, PostRequest } from "./post-preview";
import type { PostRecord } from "./post-record";
import { AllStoppedError, PostEndedError, type PostTry } from "./post-try";
import { markLast } from "./post-yes";
import { LOST_ANSWER, mayBeThere, reachOf } from "./reach";
import type { ClipFile, Publisher, PublisherContext, PublishIo, RemotePost, RemoteStatus, UploadIo } from "./types";
import { uploadSecrets } from "./vault";

const { log } = logger.scoped("clips-publish");

/** How long a post is watched after its upload. A later question reads the rest. */
const WATCH_MS = [2_000, 3_000, 5_000, 10_000, 10_000, 15_000, 15_000, 30_000, 30_000, 30_000];

export interface PostRun {
    signal: AbortSignal;
    /** 0..1, or null while nothing measures it. */
    progress(fraction: number | null, message: string): void;
}

/** The post is not the one that the person saw. */
export class ChangedPostError extends Error {}

/** What one run works with. */
export interface SendParts {
    deps: PostingDeps;
    /** The same, but each request asks first whether the person still wants the post. */
    watched: PostingDeps;
    run: PostRun;
    hand: PostTry;
    publisher: Publisher;
    look: LookedPost;
    request: PostRequest;
}

export const contextOf = ({ watched, publisher, request, run }: SendParts) =>
    openContext({
        deps: watched,
        publisher,
        channel: findChannel(readChannels(), request.channelId),
        platform: request.platform,
        signal: run.signal,
        say: (message) => run.progress(null, message),
    });

/**
 * Brings the post to its site, or goes on with what an earlier run began, and learns what became of it. Each step stands
 * in the record before the next one, so that a kill, a cut or a Cancel at any point leaves a record that is true.
 */
export async function send(
    parts: SendParts,
    { next, earlier, due }: { next: PostRecord; earlier: PostRecord | null; due: boolean }
): Promise<PostRecord> {
    const { deps, publisher, look, hand, run } = parts;
    const { clipId, platform } = next;
    const context = await contextOf(parts);
    const held = holdFile({ movie: look.preview.movie, sha: look.sha, clipId, platform });

    if (!held) {
        throw new ChangedPostError("The movie was exported again a moment ago. Look at the post again.");
    }

    try {
        const clip = await deps.readFile(held.path, run.signal);
        // Whatever ends this run, the clock asks the site what became of the post.
        await deps.arm().catch((error: unknown) => log.warn({ error }, "the clock of the posts could not be set"));
        // A person's click ends an earlier Stop.
        hand.open(
            earlier ? { ...earlier, state: openState(earlier), message: null, changedAt: null, changedWhy: null } : next
        );
        const remote = await upload(parts, { context, clip, resumed: earlier !== null });

        try {
            return await learnEnd(parts, context, remote);
        } catch (error) {
            // It is at the site, so nothing here can make a failed post out of it.
            run.signal.throwIfAborted();
            log.warn({ error, clipId, platform }, "a post is at its site, and the site did not say how it is");
            return unanswered(deps, hand.record, `${publisher.title} has it, and it did not answer yet.`);
        }
    } catch (error) {
        if (hand.isOpen) {
            await keepFailure(parts, error, due).catch((fault: unknown) => {
                // A person ended it, and his word is what the record says.
                if (!(fault instanceof PostEndedError)) {
                    log.error({ error: fault, clipId, platform }, "the end of a post could not be written down");
                }
            });
        }

        // "It did not take the last part" is more than anybody knows when only the answer is missing.
        const isLost =
            hand.isOpen && hand.reach === "maybe" && error instanceof PublisherError && error.remedy === "resume";
        throw isLost ? new PublisherError(LOST_ANSWER, "resume", error.code) : error;
    } finally {
        held.release();

        if (!due) {
            await disarmWhenDone(deps).catch((error: unknown) =>
                log.warn({ error }, "the clock of the posts could not be ended")
            );
        }
    }
}

const openState = (earlier: PostRecord) => (reachOf(earlier) === "has" ? "processing" : "uploading");

/** Brings the file to the site and makes the post, or goes on with what an earlier run began. */
async function upload(
    parts: SendParts,
    { context, clip, resumed }: { context: PublisherContext; clip: ClipFile; resumed: boolean }
): Promise<RemotePost> {
    const { deps, publisher, look, hand, run } = parts;
    const { clipId, channelId, platform, coverSec = 0 } = parts.request;
    const place = { publisher: publisher.id, channelId, platform };
    const vault = await vaultOf(deps, publisher);
    const isThere = hand.reach === "has";
    let remote: RemotePost;
    const steps = stepsOf(parts, (next) => {
        remote = next;
    });

    if (hand.record.remote) {
        const { id, data } = hand.record.remote;
        remote = { id, data, secret: vault ? await uploadSecrets.read(vault, place, clipId, id) : null };
    } else {
        run.progress(null, "Preparing the post");
        remote = await publisher.prepare(context, clip, look.content);
        await steps.moved(remote);
    }

    if (!isThere) {
        const isBytes = publisher.capabilities.progress === "bytes";
        await publisher.upload(context, clip, look.content, remote, {
            ...steps,
            resumed,
            progress: (sent, total) => run.progress(isBytes ? sent / total : null, "Uploading"),
        });
    }

    const picture = async () => {
        const input = { clipId, movie: look.preview.movie, atSec: coverSec, signal: run.signal };
        return Bun.file(await deps.picture({ ...input, width: 1080 }));
    };
    remote = await publisher.publish(context, remote, { ...steps, picture });

    if (hand.reach !== "has") {
        await steps.has(remote);
    }

    return { ...remote, secret: null };
}

const saved = ({ id, data }: RemotePost) => ({ id, data });

/** The steps that a driver tells about. Each one is on the disk before the driver goes on. */
function stepsOf(
    { deps, publisher, hand, run }: SendParts,
    keep: (remote: RemotePost) => void
): Omit<UploadIo, "progress" | "resumed"> & Omit<PublishIo, "picture"> {
    const now = () => new Date(deps.host.now()).toISOString();
    const vaultNow = () => vaultOf(deps, publisher);
    const withRemote = (remote?: RemotePost) => (remote ? { remote: saved(remote) } : {});
    return {
        mayBeWhole: mayBeThere(hand.reach),
        moved: async (remote) => {
            const vault = await vaultNow();
            keep(remote);

            if (vault && remote.secret) {
                const { channelId, platform, clipId } = hand.record;
                const place = { publisher: publisher.id, channelId, platform };
                await uploadSecrets.save(vault, place, clipId, { id: remote.id, secret: remote.secret });
            }

            hand.write({ remote: saved(remote) });
        },
        sending: async (last, remote) => {
            await hand.wanted();

            if (!last) {
                if (hand.reach === "nothing") {
                    hand.write({ reach: "part" });
                }

                return;
            }

            if (!mayBeThere(hand.reach)) {
                const vault = await vaultNow();

                if (vault) {
                    await markLast(vault, hand.record, true);
                }

                run.signal.throwIfAborted();
                hand.write({ reach: "maybe", lastAt: now(), ...withRemote(remote) });
            }
        },
        refused: async (remote) => {
            const vault = await vaultNow();

            if (vault) {
                await markLast(vault, hand.record, false);
            }

            hand.write({ reach: "part", lastAt: null, ...withRemote(remote) });
        },
        has: async (remote) => {
            keep(remote);
            const at = now();
            hand.write({ reach: "has", hasAt: at, state: "processing", message: null, remote: saved(remote) });
            await dropSecrets(await vaultNow(), hand.record);
        },
    };
}

async function watch(
    { publisher, run }: SendParts,
    context: PublisherContext,
    remote: RemotePost
): Promise<RemoteStatus> {
    let status = await publisher.status(context, remote);

    for (const wait of WATCH_MS) {
        if (status.state !== "processing" && status.state !== "uploading") {
            break;
        }

        run.progress(null, status.message ?? "The site works on the file.");
        await context.host.sleep(wait, context.signal);
        status = await publisher.status(context, remote);
    }

    return status;
}

/** The post is at the site. A changed text goes to it, and then the site says how it is. */
async function learnEnd(parts: SendParts, context: PublisherContext, remote: RemotePost): Promise<PostRecord> {
    const { deps, publisher, look, hand } = parts;
    const note = look.changes ? await changeText(parts, context, remote) : null;
    const status = await watch(parts, context, remote);
    const record = await settle(deps, { publisher, context, status }, hand.record);
    return note ? hand.write({ message: [record.message, note].filter(Boolean).join(" ") }) : record;
}

/** Null: the post that is there has the new text. Else why not. */
async function changeText(
    { publisher, look, hand, run }: SendParts,
    context: PublisherContext,
    remote: RemotePost
): Promise<string | null> {
    try {
        await publisher.change?.send(context, remote, look.content);
        const { caption, fingerprint } = look.preview;
        const { madeByAi, disclosure } = look.content;
        hand.write({ caption, fingerprint, labels: { madeByAi, disclosure } });
        return null;
    } catch (error) {
        run.signal.throwIfAborted();
        const why = error instanceof Error ? error.message : String(error);
        return `It has the text of your first click, because the change failed: ${why}`;
    }
}

/** What a later run may do depends on what the site may have done already. */
async function keepFailure({ deps, hand, publisher }: SendParts, error: unknown, due: boolean): Promise<void> {
    // A person's word or another run stands in the record.
    if (error instanceof PostEndedError || hand.reach === "has") {
        return;
    }

    const message = error instanceof Error ? error.message : String(error);
    const isCut = error instanceof AllStoppedError || (error instanceof Error && error.name === "AbortError");
    const remedy = error instanceof PublisherError ? error.remedy : null;

    if (hand.reach === "maybe") {
        // "uploading" lets the clock ask, and send to the same place what the site says is missing.
        const goesOn = isCut || remedy === "resume" || remedy === null;
        hand.write({ state: goesOn ? "uploading" : "unknown", message: goesOn ? LOST_ANSWER : message });
        return;
    }

    if (hand.reach === "nothing") {
        // The clock takes a planned post up again, and a job that "Stop all" holds goes on with its click.
        const words = isCut ? "It was stopped before anything was sent." : message;
        const state = !isCut ? "failed" : due ? "planned" : "uploading";
        const kept = hand.write({ state, message: state === "planned" ? null : words, remote: null });

        if (!due) {
            await dropSecrets(await vaultOf(deps, publisher), kept);
        }

        return;
    }

    const words = isCut ? "Stopped. It can go on." : message;
    hand.write({ state: remedy === "stop" ? "failed" : "uploading", message: words });
}
