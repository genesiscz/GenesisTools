import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import type { PostingDeps } from "./deps";
import { dropSecrets, vaultOf, withPostLock } from "./post-ask";
import { disarmWhenDone } from "./post-clock";
import { changePost, type PostRecord, postHeld } from "./post-record";
import { mayBeThere, reachOf } from "./reach";
import { SITE_NAMES } from "./site-names";
import type { Platform } from "./types";

// The words of a person about a post: cancel, stop, "It is out" and "It is not out".

const { log } = logger.scoped("clips-publish");

interface Place {
    clipId: string;
    platform: Platform;
}

/** Why a post cannot be cancelled any more, or null while nothing of it can be public. */
function tooLate(record: PostRecord): string | null {
    const site = SITE_NAMES[record.platform];
    const reach = reachOf(record);

    if (record.state === "published") {
        return `It is too late to cancel: it is out on ${site}. Delete it there if you do not want it.`;
    }

    if (record.state === "failed") {
        return record.cancelledAt ? null : "There is nothing to cancel, because this post did not go out.";
    }

    if (reach === "has") {
        return `It is too late to cancel: ${site} has it already. Delete it there if you do not want it.`;
    }

    return reach === "maybe"
        ? `It is too late to cancel: the last part went to ${site}, so it may be out. Look there, and delete it if you do not want it.`
        : null;
}

/**
 * Ends a post that this Mac holds. The word of the person and the look at how far the post is are one step on the disk,
 * and a run asks in the same way before its last request (PostTry). So once this answers "cancelled", nothing goes out any
 * more, also while a run still ends. When the last request went out, it throws and says so.
 */
export async function cancelPost(deps: PostingDeps, place: Place): Promise<PostRecord> {
    const at = new Date(deps.host.now()).toISOString();
    const record = changePost(place, (now) => {
        if (!now) {
            const site = SITE_NAMES[place.platform];
            // A click in another window or terminal looks at the post first, and writes its record after that.
            throw new Error(
                postHeld(place.clipId, place.platform)
                    ? `The app looks at this clip for ${site} now, and nothing was sent yet. Press Cancel again in a second.`
                    : `There is no post of this clip on ${site}`
            );
        }

        const late = tooLate(now);

        if (late) {
            throw new Error(late);
        }

        const site = SITE_NAMES[now.platform];
        const message =
            reachOf(now) === "part"
                ? `Cancelled. The upload had begun, and it ends here. Nothing is public on ${site}.`
                : "Cancelled before it was sent.";
        return now.cancelledAt && now.state === "failed"
            ? now
            : { ...now, state: "failed", message, plan: null, cancelledAt: at, afterwards: [] };
    });
    const publisher = deps.publishers.find(({ id }) => id === record.publisher);
    await dropSecrets(publisher ? await vaultOf(deps, publisher) : null, record);
    await disarmWhenDone(deps).catch((error: unknown) =>
        log.warn({ error }, "the clock of the posts could not be ended")
    );
    return record;
}

/**
 * A person stopped the job that sends this post, and the clock does not take it up again. False: the site may have it
 * already, so the run goes on until it knows, and cutting it would only lose the answer.
 */
export function markStopped(clipId: string, platform: Platform, now: number): boolean {
    let mayCut = true;

    try {
        changePost({ clipId, platform }, (record) => {
            if (!record) {
                throw new NothingToStop();
            }

            const reach = reachOf(record);
            const stoppedAt = new Date(now).toISOString();

            if (record.state === "planned") {
                return { ...record, state: "late", stoppedAt, message: "You stopped it. Nothing was sent." };
            }

            if (mayBeThere(reach) && record.state !== "failed") {
                mayCut = false;
                throw new NothingToStop();
            }

            if (record.state !== "uploading") {
                throw new NothingToStop();
            }

            const site = SITE_NAMES[platform];
            const message =
                reach === "part"
                    ? `You stopped it on the way. Nothing is public on ${site}.`
                    : "You stopped it. Nothing was sent.";
            return { ...record, stoppedAt, message };
        });
    } catch (error) {
        if (!(error instanceof NothingToStop)) {
            throw error;
        }
    }

    return mayCut;
}

class NothingToStop extends Error {}

/** The link that a person gives after posting by hand; without one the clip still counts as posted. */
export async function finishByHand(clipId: string, platform: Platform, url: string | null): Promise<PostRecord> {
    return withPostLock(clipId, platform, async () =>
        changePost({ clipId, platform }, (record) => {
            if (!record) {
                throw new Error(
                    `${clipId} was not posted to ${platform} from here. Use: ${toolCommand("clips publish")} ${clipId}`
                );
            }

            const out = record.out ?? { at: new Date().toISOString(), by: "word" as const };
            return { ...record, state: "published", url: url ?? record.url, message: null, afterwards: [], out };
        })
    );
}

/** A person looked: it is not on the site. Then the clip may be posted again, and the first try is asked about once more. */
export async function forgetPost(clipId: string, platform: Platform): Promise<PostRecord> {
    return withPostLock(clipId, platform, async () =>
        changePost({ clipId, platform }, (record) => {
            if (!record) {
                throw new Error(`No post of ${clipId} on ${platform}`);
            }

            if (record.state === "published") {
                throw new Error(`${clipId} is on ${platform}${record.url ? `: ${record.url}` : ""}`);
            }

            const { publisher, remote } = record;
            const at = new Date().toISOString();
            const gaveUp = remote && mayBeThere(reachOf(record)) ? { publisher, at, remote } : record.gaveUp;
            return {
                ...record,
                state: "failed",
                message: `You looked, and it is not on ${SITE_NAMES[platform]}.`,
                afterwards: [],
                remote: null,
                plan: null,
                reach: "nothing",
                lastAt: null,
                hasAt: null,
                asked: null,
                gaveUp,
            };
        })
    );
}
