import { basename } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { PublisherError } from "../http";
import type { ClipFile, PublisherContext, RemotePost, UploadIo } from "../types";
import { callX, type XEndpoints } from "./api";

/** A part may hold 8 MB (https://docs.x.com/x-api/media/append-media-upload, read 2026-12-28). */
export const PART_BYTES = 4 * 1024 * 1024;
const PART_TIMEOUT_MS = 5 * 60_000;
const TRIES = 4;
/** How many times the processing is asked about before the person runs it again. */
const STATE_ASKS = 60;

const initSchema = z.object({
    data: z.object({ id: z.string(), media_key: z.string().optional(), expires_after_secs: z.number().optional() }),
});
const stateSchema = z.object({
    data: z.object({
        processing_info: z
            .object({
                state: z.string(),
                check_after_secs: z.number().optional(),
                progress_percent: z.number().optional(),
            })
            .optional(),
    }),
});

const isMov = (path: string) => /\.mov$/i.test(path);

/** Asks X for a place for the file. It lasts a day. */
export async function openMedia({
    context,
    endpoints,
    clip,
    post,
}: {
    context: PublisherContext;
    endpoints: XEndpoints;
    clip: ClipFile;
    /** What the post says later: saved with the place, because `publish` gets no content. */
    post: Record<string, string>;
}): Promise<RemotePost> {
    const { data } = await context.withToken((token) =>
        callX({
            http: context.http,
            endpoints,
            path: "/2/media/upload/initialize",
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: SafeJSON.stringify({
                media_type: isMov(clip.path) ? "video/quicktime" : "video/mp4",
                total_bytes: clip.bytes,
                media_category: "tweet_video",
            }),
            what: "X upload place",
            token,
            schema: initSchema,
            signal: context.signal,
        })
    );
    const lasts = data.expires_after_secs ?? 86_400;
    return {
        id: data.id,
        data: {
            ...post,
            bytes: String(clip.bytes),
            next: "0",
            mediaKey: data.media_key ?? `13_${data.id}`,
            expiresAt: String(context.host.now() + lasts * 1000),
        },
        secret: null,
    };
}

/**
 * A part as multipart, in one Blob. Sending a part with the same number again replaces it. The bytes are read first:
 * Bun 1.4.2 makes an empty part out of a `Bun.file` that stands inside `new Blob([…])`.
 */
async function partBody(path: string, index: number, from: number, to: number): Promise<{ body: Blob; type: string }> {
    const boundary = `clips${crypto.randomUUID().replaceAll("-", "")}`;
    const head = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="segment_index"',
        "",
        String(index),
        `--${boundary}`,
        `Content-Disposition: form-data; name="media"; filename="${basename(path)}"`,
        "Content-Type: application/octet-stream",
        "",
        "",
    ].join("\r\n");
    const type = `multipart/form-data; boundary=${boundary}`;
    const bytes = await Bun.file(path).slice(from, to).arrayBuffer();
    return { body: new Blob([head, bytes, `\r\n--${boundary}--\r\n`], { type }), type };
}

/** The state of X's processing, or null when it has none (the file is ready). */
async function readState(context: PublisherContext, endpoints: XEndpoints, mediaId: string) {
    const { data } = await context.withToken((token) =>
        callX({
            http: context.http,
            endpoints,
            path: `/2/media/upload?${new URLSearchParams({ command: "STATUS", media_id: mediaId })}`,
            what: "X upload state",
            token,
            schema: stateSchema,
            signal: context.signal,
        })
    );
    return data.processing_info ?? null;
}

async function awaitProcessing(context: PublisherContext, endpoints: XEndpoints, mediaId: string): Promise<void> {
    for (let ask = 0; ask < STATE_ASKS; ask++) {
        const info = await readState(context, endpoints, mediaId);

        if (!info || info.state === "succeeded") {
            return;
        }

        if (info.state === "failed") {
            throw new PublisherError("X could not process the video, so it cannot be posted.", "stop", "processing");
        }

        const percent = info.progress_percent === undefined ? "" : ` (${info.progress_percent} %)`;
        context.say(`X processes the video${percent}.`);
        await context.host.sleep(1000 * Math.min(info.check_after_secs ?? 5, 60), context.signal);
    }

    throw new PublisherError("X still processes the video. Run the post again in a few minutes.", "resume", "slow");
}

/** Sends the parts in order, then waits for X's processing. After a cut it goes on with the part that was missing. */
export async function sendMedia({
    context,
    endpoints,
    clip,
    remote: first,
    io,
    again,
    partBytes = PART_BYTES,
}: {
    context: PublisherContext;
    endpoints: XEndpoints;
    clip: ClipFile;
    remote: RemotePost;
    io: UploadIo;
    /** A new upload place, when the old one has ended. */
    again: () => Promise<RemotePost>;
    partBytes?: number;
}): Promise<void> {
    let remote = first;

    // Once the post was asked for, nothing is sent again.
    if (io.mayBeWhole || remote.data.asked === "yes" || remote.data.postId) {
        return;
    }

    const keep = async (data: Record<string, string>) => {
        remote = { ...remote, data: { ...remote.data, ...data } };
        await io.moved(remote);
    };

    if (remote.data.finalized !== "yes" && Number(remote.data.expiresAt) <= context.host.now() + 60_000) {
        remote = await again();
        await io.moved(remote);
    }

    const count = Math.ceil(clip.bytes / partBytes);
    let part = Number(remote.data.next ?? 0);
    let tries = 0;

    while (remote.data.finalized !== "yes" && part < count) {
        context.signal.throwIfAborted();
        const from = part * partBytes;
        const to = Math.min(from + partBytes, clip.bytes);
        io.progress(from, clip.bytes);
        const { body, type } = await partBody(clip.path, part, from, to);
        await io.sending(false);

        try {
            await context.withToken((token) =>
                callX({
                    http: context.http,
                    endpoints,
                    path: `/2/media/upload/${remote.id}/append`,
                    method: "POST",
                    headers: { "Content-Type": type },
                    body,
                    what: `X upload, part ${part + 1} of ${count}`,
                    token,
                    schema: z.object({}),
                    signal: context.signal,
                    timeoutMs: PART_TIMEOUT_MS,
                })
            );
        } catch (error) {
            if (!(error instanceof PublisherError) || error.remedy !== "resume") {
                throw error;
            }

            tries++;

            if (tries >= TRIES) {
                throw new PublisherError(
                    `X did not take part ${part + 1} of ${count}. Run it again to go on.`,
                    "resume",
                    error.code
                );
            }

            await context.host.sleep(1000 * 2 ** tries, context.signal);
            continue;
        }

        part++;
        tries = 0;
        await keep({ next: String(part) });
    }

    if (remote.data.finalized !== "yes") {
        io.progress(clip.bytes, clip.bytes);

        try {
            await context.withToken((token) =>
                callX({
                    http: context.http,
                    endpoints,
                    path: `/2/media/upload/${remote.id}/finalize`,
                    method: "POST",
                    what: "X upload end",
                    token,
                    schema: z.object({}),
                    signal: context.signal,
                })
            );
        } catch (error) {
            // A lost answer: X knows whether it has the file.
            const info =
                error instanceof PublisherError && error.remedy === "resume"
                    ? await readState(context, endpoints, remote.id)
                    : null;

            if (!info) {
                throw error;
            }
        }

        await keep({ finalized: "yes" });
    }

    await awaitProcessing(context, endpoints, remote.id);
}
