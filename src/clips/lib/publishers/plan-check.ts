import { logger } from "@genesiscz/utils/logger";
import type { PostingDeps } from "./deps";
import { previewPost } from "./post-preview";
import { changePost, listPosts, type PostRecord } from "./post-record";

const { log } = logger.scoped("clips-publish");

/**
 * Marks the posts with a time whose clip is another one now. Asked after an export, a new title and a new text, so that
 * he hears of it at once and not when the time has come. It sends nothing, and a fault here must not fail the export.
 */
export async function markChangedPlans(
    deps: PostingDeps,
    clipId: string,
    signal: AbortSignal,
    /** Given when something else than the clip changed what a post needs: then a post that cannot go out counts too. */
    why?: string
): Promise<PostRecord[]> {
    const changed: PostRecord[] = [];

    for (const record of listPosts(clipId)) {
        if (!record.plan || (record.state !== "planned" && record.state !== "scheduled")) {
            continue;
        }

        try {
            const options = { due: true, accountMaxAgeMs: Number.POSITIVE_INFINITY };
            const { preview } = await previewPost(deps, record.plan, signal, options);
            const stops = why ? preview.findings.filter((finding) => finding.status === "missing") : [];
            const differs = preview.fingerprint !== record.fingerprint || stops.length > 0;
            const changedWhy = differs && why ? [why, ...stops.map((finding) => finding.message)].join(" ") : null;

            if (differs !== (record.changedAt !== null)) {
                const changedAt = differs ? new Date(deps.host.now()).toISOString() : null;
                // The look took a while: a post that was sent or cancelled meanwhile stays as it is.
                const saved = changePost(record, (now) =>
                    now && (now.state !== record.state || now.fingerprint !== record.fingerprint)
                        ? now
                        : { ...(now ?? record), changedAt, changedWhy }
                );

                if (differs && saved.changedAt !== null) {
                    changed.push(saved);
                }
            }
        } catch (error) {
            signal.throwIfAborted();
            log.warn({ error, clipId, platform: record.platform }, "a planned post could not be checked");
        }
    }

    return changed;
}
