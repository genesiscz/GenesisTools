import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { checkedUploadUrl, PublisherError, TokenRefusedError } from "../http";
import type { ClipFile, PostContent, PublisherContext, RemotePost, UploadIo } from "../types";
import { parseYouTube, type YouTubeEndpoints, youtubeFault } from "./api";

/** A part must be a multiple of 256 KB, all but the last. */
export const CHUNK_BYTES = 8 * 1024 * 1024;
const PART_TIMEOUT_MS = 5 * 60_000;
const TRIES = 4;

export const videoSchema = z.object({ id: z.string() });

/** Where the upload goes on: the number of bytes that YouTube has, or the finished video. */
type Where = { sent: number; videoId: null } | { sent: number; videoId: string };

const mimeOf = (path: string) => (/\.mov$/i.test(path) ? "video/quicktime" : "video/mp4");

/** The body of `videos.insert`: https://developers.google.com/youtube/v3/docs/videos/insert, read 2026-12-28. */
export function videoResource(content: PostContent) {
    const { title, caption, tags, settings, publishAt, disclosure, madeByAi } = content;
    return {
        snippet: { title, description: caption, tags, categoryId: settings.category },
        status: {
            // YouTube publishes by itself at publishAt, and only a private video may carry one.
            privacyStatus: publishAt ? "private" : settings.privacy,
            ...(publishAt ? { publishAt } : {}),
            selfDeclaredMadeForKids: settings.kids === "yes",
            containsSyntheticMedia: madeByAi.made,
        },
        paidProductPlacementDetails: { hasPaidProductPlacement: disclosure === "paid" },
    };
}

/** Asks for the address that takes the file. It is a credential of its own, so it is kept as a secret. */
export async function openSession({
    context,
    endpoints,
    clip,
    content,
}: {
    context: PublisherContext;
    endpoints: YouTubeEndpoints;
    clip: ClipFile;
    content: PostContent;
}): Promise<RemotePost> {
    const what = "YouTube upload place";
    const query = new URLSearchParams({
        uploadType: "resumable",
        part: "snippet,status,paidProductPlacementDetails",
        notifySubscribers: content.settings.notify === "no" ? "false" : "true",
    });
    const address = await context.withToken(async (token) => {
        const answer = await context.http({
            what,
            url: `${endpoints.upload}/videos?${query}`,
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Length": String(clip.bytes),
                "X-Upload-Content-Type": mimeOf(clip.path),
            },
            body: SafeJSON.stringify(videoResource(content)),
            signal: context.signal,
        });

        if (answer.status !== 200) {
            throw youtubeFault(what, answer.status, answer.text);
        }

        return answer.header("location") ?? "";
    });
    const short = clip.height !== null && clip.width !== null && clip.height >= clip.width;
    return {
        id: "upload",
        data: {
            bytes: String(clip.bytes),
            picture: content.settings.picture ?? "no",
            short: short && (clip.durationSec ?? 0) <= 180 ? "yes" : "no",
            kids: content.settings.kids ?? "no",
            ai: content.madeByAi.made ? "yes" : "no",
            publishAt: content.publishAt ?? "",
        },
        secret: checkedUploadUrl(address, endpoints.isUploadUrl),
    };
}

/** One request to the upload address: a part of the file, or without one the question what has arrived. */
async function put({
    context,
    endpoints,
    url,
    bytes,
    part,
}: {
    context: PublisherContext;
    endpoints: YouTubeEndpoints;
    url: string;
    /** Of the whole file. */
    bytes: number;
    /** Absent: only ask. */
    part?: { path: string; from: number; to: number };
}): Promise<Where | "gone" | "cut"> {
    const what = part ? "YouTube upload" : "YouTube upload state";
    const range = part ? `bytes ${part.from}-${part.to - 1}/${bytes}` : `bytes */${bytes}`;

    try {
        return await context.withToken(async (token) => {
            const answer = await context.http({
                what,
                url: checkedUploadUrl(url, endpoints.isUploadUrl),
                method: "PUT",
                redirect: "manual",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Range": range,
                    ...(part ? { "Content-Type": mimeOf(part.path) } : {}),
                },
                body: part ? Bun.file(part.path).slice(part.from, part.to) : undefined,
                signal: context.signal,
                timeoutMs: PART_TIMEOUT_MS,
            });

            if (answer.status === 200 || answer.status === 201) {
                return { sent: bytes, videoId: parseYouTube(answer.text, what, videoSchema).id };
            }

            if (answer.status === 308) {
                const last = /bytes=0-(\d+)/.exec(answer.header("range") ?? "")?.[1];
                return { sent: last === undefined ? 0 : Number(last) + 1, videoId: null };
            }

            if (answer.status === 404 || answer.status === 410) {
                return "gone";
            }

            if (answer.status === 401) {
                throw new TokenRefusedError("YouTube");
            }

            if (answer.status >= 500) {
                return "cut";
            }

            throw youtubeFault(what, answer.status, answer.text);
        });
    } catch (error) {
        if (error instanceof PublisherError && error.code === "network") {
            return "cut";
        }

        throw error;
    }
}

const forgotten = () =>
    new PublisherError(
        "YouTube forgot the upload after the last part was sent, so the video may be on the channel. Look in YouTube Studio.",
        "unknown",
        "gone"
    );

/**
 * Asks the address of an upload whose end nobody heard. The id of the video, or null while bytes are missing. An address
 * that YouTube forgot says nothing: the video can be there.
 */
export async function findVideo(
    context: PublisherContext,
    endpoints: YouTubeEndpoints,
    remote: RemotePost
): Promise<string | null> {
    if (!remote.secret) {
        throw forgotten();
    }

    const where = await put({ context, endpoints, url: remote.secret, bytes: Number(remote.data.bytes) });

    if (where === "gone") {
        throw forgotten();
    }

    if (where === "cut") {
        throw new PublisherError("YouTube did not say what became of the upload", "resume", "network");
    }

    return where.videoId;
}

/**
 * Sends the file in parts and goes on after a cut from the bytes that YouTube says it has. A video that may have
 * arrived whole is never sent again: an ended address gets a new one only while bytes were still missing.
 */
export async function sendVideo({
    context,
    endpoints,
    clip,
    content,
    remote: first,
    io,
    partBytes = CHUNK_BYTES,
}: {
    context: PublisherContext;
    endpoints: YouTubeEndpoints;
    clip: ClipFile;
    content: PostContent;
    remote: RemotePost;
    io: UploadIo;
    partBytes?: number;
}): Promise<void> {
    let remote = first;

    if (remote.data.videoId) {
        return io.has(remote);
    }

    let tries = 0;
    let sent = 0;
    let ask = io.resumed;
    /** The last part went out once, and nobody knows what became of it. */
    let isLastOpen = io.mayBeWhole;

    while (true) {
        context.signal.throwIfAborted();

        if (!remote.secret) {
            throw isLastOpen
                ? forgotten()
                : new PublisherError("The upload address is not known any more", "stop", "upload-url");
        }

        const to = Math.min(sent + partBytes, clip.bytes);
        const isLast = !ask && to === clip.bytes;

        if (!ask) {
            await io.sending(isLast);
        }

        io.progress(sent, clip.bytes);
        const part = ask ? undefined : { path: clip.path, from: sent, to };
        const asked = put({ context, endpoints, url: remote.secret, bytes: clip.bytes, part });
        const where = await asked.catch(async (error: unknown) => {
            // A clear no to the first try of the last part: YouTube does not have it.
            if (isLast && !isLastOpen && error instanceof PublisherError && error.code !== "shape") {
                await io.refused();
            }

            throw error;
        });

        if (where === "cut") {
            isLastOpen ||= isLast;
            tries++;

            if (tries >= TRIES) {
                throw new PublisherError(
                    "YouTube did not take a part of the file. Run it again to go on where it stopped.",
                    "resume",
                    "network"
                );
            }

            await context.host.sleep(1000 * 2 ** tries, context.signal);
            ask = true;
            continue;
        }

        if (where === "gone") {
            if (isLastOpen || isLast) {
                throw forgotten();
            }

            remote = await openSession({ context, endpoints, clip, content });
            await io.moved(remote);
            sent = 0;
            ask = false;
            continue;
        }

        if (where.videoId !== null) {
            io.progress(clip.bytes, clip.bytes);
            return io.has({ ...remote, data: { ...remote.data, videoId: where.videoId } });
        }

        // A part that arrived moves the count on; only a standing still counts as a try.
        tries = where.sent > sent ? 0 : tries + (ask ? 0 : 1);

        if (tries >= TRIES) {
            throw new PublisherError("YouTube takes no more of the file. Run it again to go on.", "resume", "stall");
        }

        sent = where.sent;
        ask = false;
    }
}
