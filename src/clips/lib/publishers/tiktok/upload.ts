import { z } from "zod";
import { checkedUploadUrl, PublisherError } from "../http";
import type { ClipFile, PublisherContext, RemotePost, UploadIo } from "../types";
import { callTikTok, type TikTokEndpoints } from "./api";

/** Each part 5 to 64 MB, the last one up to 128 MB with the rest in it; a file under 5 MB goes whole. */
export const PART_BYTES = 10_000_000;
const PART_TIMEOUT_MS = 5 * 60_000;
const TRIES = 4;

export function planParts(bytes: number, partBytes = PART_BYTES): { chunkSize: number; count: number } {
    const chunkSize = Math.min(bytes, partBytes);
    return { chunkSize, count: Math.floor(bytes / chunkSize) };
}

export function partRange(bytes: number, index: number, partBytes = PART_BYTES): { from: number; to: number } {
    const { chunkSize, count } = planParts(bytes, partBytes);
    const from = index * chunkSize;
    return { from, to: index === count - 1 ? bytes : from + chunkSize };
}

/** The part after the received bytes, or null when they end inside a part. TikTok's header may name the last byte. */
export function nextPart(bytes: number, received: number, partBytes = PART_BYTES): number | null {
    const { chunkSize, count } = planParts(bytes, partBytes);

    if (received >= bytes - 1) {
        return count;
    }

    const index = Math.round(received / chunkSize);
    return Math.abs(received - index * chunkSize) <= 1 ? index : null;
}

export const statusSchema = z.object({
    status: z.string(),
    fail_reason: z.string().optional(),
    publicaly_available_post_id: z.array(z.string()).optional(),
    publicly_available_post_id: z.array(z.string()).optional(),
    uploaded_bytes: z.number().optional(),
});

export function fetchStatus(
    context: PublisherContext,
    endpoints: TikTokEndpoints,
    id: string
): Promise<z.infer<typeof statusSchema>> {
    return context.withToken((token) =>
        callTikTok({
            http: context.http,
            endpoints,
            path: "/v2/post/publish/status/fetch/",
            what: "TikTok status",
            token,
            body: { publish_id: id },
            schema: statusSchema,
            signal: context.signal,
        })
    );
}

const lostPlace = () =>
    new PublisherError(
        "TikTok took the last part or lost it, and the address of the upload has ended. Look in the TikTok app before you send it again.",
        "unknown",
        "upload-url"
    );

/**
 * Sends the parts in order. After a cut it asks TikTok what arrived, so no part is guessed. As soon as the last part went
 * out and its answer was lost, no new upload is opened: TikTok can have the whole file, and it posts by itself.
 */
export async function sendParts({
    context,
    endpoints,
    clip,
    remote: first,
    io,
    again,
    partBytes = PART_BYTES,
}: {
    context: PublisherContext;
    endpoints: TikTokEndpoints;
    clip: ClipFile;
    remote: RemotePost;
    io: UploadIo;
    /** Asks for a new upload address, when the old one has ended. */
    again: () => Promise<RemotePost>;
    partBytes?: number;
}): Promise<void> {
    const { http, host, signal } = context;
    const { count } = planParts(clip.bytes, partBytes);
    const file = Bun.file(clip.path);
    let remote = first;
    let tries = 0;
    /** The last part went out once, and nobody knows what became of it. */
    let isLastOpen = io.mayBeWhole;

    /** The next part, or `count` when TikTok has the whole file. */
    const ask = async (): Promise<number> => {
        const { status, uploaded_bytes: received = 0 } = await fetchStatus(context, endpoints, remote.id);

        if (status !== "PROCESSING_UPLOAD") {
            return count;
        }

        const next = nextPart(clip.bytes, received, partBytes);
        return next ?? restart();
    };
    const restart = async (): Promise<number> => {
        if (isLastOpen) {
            throw lostPlace();
        }

        remote = await again();
        await io.moved(remote);
        return 0;
    };
    let part = io.resumed ? (remote.secret || isLastOpen ? await ask() : await restart()) : 0;

    while (part < count) {
        signal.throwIfAborted();

        if (!remote.secret) {
            throw isLastOpen
                ? lostPlace()
                : new PublisherError("The upload address is not known any more", "stop", "upload-url");
        }

        const isLast = part === count - 1;
        await io.sending(isLast);
        const { from, to } = partRange(clip.bytes, part, partBytes);
        io.progress(from, clip.bytes);
        let status = 0;

        try {
            const answer = await http({
                what: `TikTok upload, part ${part + 1} of ${count}`,
                url: checkedUploadUrl(remote.secret, endpoints.isUploadUrl),
                method: "PUT",
                headers: {
                    "Content-Type": /\.mov$/i.test(clip.path) ? "video/quicktime" : "video/mp4",
                    "Content-Range": `bytes ${from}-${to - 1}/${clip.bytes}`,
                },
                body: file.slice(from, to),
                signal,
                timeoutMs: PART_TIMEOUT_MS,
            });
            status = answer.status;
        } catch (error) {
            if (!(error instanceof PublisherError) || error.code !== "network") {
                throw error;
            }
        }

        // 201: TikTok has all of it. A 206 to the last part means that something is missing, so it is asked below.
        if (status === 201 || (status === 206 && !isLast)) {
            io.progress(to, clip.bytes);
            part++;
            tries = 0;
            continue;
        }

        tries++;

        if (isLast && status >= 400 && status < 500 && !isLastOpen) {
            // A clear no to the first try of the last part: TikTok does not have it.
            await io.refused();
        } else if (isLast) {
            isLastOpen = true;
        }

        if (tries >= TRIES) {
            throw new PublisherError(
                `TikTok did not take part ${part + 1} of ${count} (${status || "the connection was cut"}). Run it again to go on.`,
                "resume",
                status ? String(status) : "network"
            );
        }

        if (status === 400) {
            throw new PublisherError(
                "TikTok refused a part of the file as wrong",
                isLastOpen ? "unknown" : "stop",
                "400"
            );
        }

        await host.sleep(1000 * 2 ** tries, signal);
        const sentTo = remote;
        part = await ask();

        // 403: the address has ended; 404: TikTok does not know it. The question above can have opened a new one already.
        if (remote === sentTo && part < count && (status === 403 || status === 404)) {
            part = await restart();
        }
    }

    await io.has(remote);
}
