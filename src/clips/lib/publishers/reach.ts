import { type PostRecord, readPost } from "./post-record";
import type { Platform, Reach } from "./types";

/** For a post that the site took and never spoke about again. Only a person can send it again after this. */
export const NO_ANSWER = "The site has it, but does not answer. Look there before you send it again.";
export const LOST_ANSWER =
    "The answer of the site got lost, so the post may be out. Look there before you send it again.";

/** The site has the post, or the request that can make it whole went out and nobody knows its end. */
export const mayBeThere = (reach: Reach): boolean => reach === "maybe" || reach === "has";

/** How far a post is at its site. A record from before this key was kept is asked about first, as if the site may have it. */
export function reachOf({
    reach,
    remote,
    state,
    publisher,
}: Pick<PostRecord, "reach" | "remote" | "state" | "publisher">): Reach {
    if (reach) {
        return reach;
    }

    if (state === "published" || state === "scheduled") {
        return "has";
    }

    // By hand the app sends nothing itself.
    if (publisher === "manual") {
        return "nothing";
    }

    return remote && state !== "planned" ? "maybe" : "nothing";
}

/** For a stop: false means that nothing of this post can be public, so its run may be cut at once. */
export function siteMayHaveIt(clipId: string, platform: Platform): boolean {
    const record = readPost(clipId, platform);
    return record !== null && record.state !== "failed" && mayBeThere(reachOf(record));
}
