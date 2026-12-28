import { z } from "zod";
import { PublisherError } from "../http";
import type { PostContent, PublisherContext, RemotePost, RemoteStatus } from "../types";
import { callYouTube, type YouTubeEndpoints, youtubeFault } from "./api";
import { localWhen, PRIVACIES } from "./form";
import { findVideo, videoResource } from "./upload";

/** Changing a video that is there needs the wide scope: neither of the two small ones covers videos.update. */
export const MANAGE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
/** Waiting for YouTube's processing, before a chosen picture can be set. */
const PICTURE_WAIT_MS = [5_000, 10_000, 15_000, 30_000, 30_000, 30_000];
const PICTURE_MAX_BYTES = 2 * 1024 * 1024;

const videoListSchema = z.object({
    items: z
        .array(
            z.object({
                id: z.string(),
                /** For a video that was private first, this is when it became public. */
                snippet: z.object({ publishedAt: z.string().optional() }).optional(),
                status: z.object({
                    uploadStatus: z.string(),
                    privacyStatus: z.string(),
                    publishAt: z.string().optional(),
                    rejectionReason: z.string().optional(),
                    failureReason: z.string().optional(),
                }),
                processingDetails: z.object({ processingStatus: z.string().optional() }).optional(),
            })
        )
        .default([]),
});

export const studio = (videoId: string) => `https://studio.youtube.com/video/${videoId}/edit`;

async function readVideo(context: PublisherContext, endpoints: YouTubeEndpoints, videoId: string) {
    const { items } = await context.withToken((token) =>
        callYouTube({
            http: context.http,
            endpoints,
            path: "/videos",
            query: { part: "snippet,status,processingDetails", id: videoId },
            what: "YouTube video",
            token,
            schema: videoListSchema,
            signal: context.signal,
        })
    );
    return items[0] ?? null;
}

/** A picture that YouTube does not take never fails the post: the video is there already. */
export async function setPicture(
    context: PublisherContext,
    endpoints: YouTubeEndpoints,
    videoId: string,
    picture: Blob
): Promise<string> {
    for (const wait of PICTURE_WAIT_MS) {
        const video = await readVideo(context, endpoints, videoId);

        if (video?.processingDetails?.processingStatus === "succeeded") {
            break;
        }

        context.say("YouTube still works on the video, and a picture can be set only after that.");
        await context.host.sleep(wait, context.signal);
    }

    if (picture.size > PICTURE_MAX_BYTES) {
        return "The picture is larger than 2 MB, so it was not set.";
    }

    await context.withToken(async (token) => {
        const what = "YouTube picture";
        const answer = await context.http({
            what,
            url: `${endpoints.upload}/thumbnails/set?${new URLSearchParams({ videoId, uploadType: "media" })}`,
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg" },
            body: picture,
            signal: context.signal,
        });

        if (answer.status !== 200) {
            throw youtubeFault(what, answer.status, answer.text);
        }
    });
    return "";
}

function described(remote: RemotePost, status: { privacyStatus: string }): { message: string | null; kept: boolean } {
    const asked = remote.data.privacy ?? "";
    const isPictureOpen = remote.data.picture === "yes" && remote.data.pictureDone !== "yes";
    const notes = remote.data.pictureNote
        ? [remote.data.pictureNote]
        : isPictureOpen
          ? ["The picture that you chose was not set. Set it in YouTube Studio."]
          : [];
    const kept = status.privacyStatus === "private" && asked !== "" && asked !== "private";

    if (kept) {
        notes.unshift(
            `You asked for ${PRIVACIES[asked] ?? asked}, and YouTube made it private. A project that Google has not approved may be locked like this: look in YouTube Studio.`
        );
    } else if (asked !== "" && status.privacyStatus === asked) {
        notes.unshift(`YouTube shows it as you asked: ${PRIVACIES[asked] ?? asked}.`);
    }

    return { message: notes.join(" ") || null, kept };
}

export async function videoStatus(
    context: PublisherContext,
    endpoints: YouTubeEndpoints,
    remote: RemotePost
): Promise<RemoteStatus> {
    // Without the address there is nothing to ask, and the end of the upload stays unknown.
    const videoId = remote.data.videoId ?? (await findVideo(context, endpoints, remote));

    if (!videoId) {
        return { state: "uploading", message: "A part of the file is not at YouTube yet.", postId: null };
    }

    const found = remote.data.videoId ? {} : { remote: { ...remote, data: { ...remote.data, videoId } } };
    const video = await readVideo(context, endpoints, videoId);

    if (!video) {
        const message = "YouTube does not list this video.";
        return { state: "failed", message, postId: null, notListed: true, ...found };
    }

    const { uploadStatus, privacyStatus, publishAt, rejectionReason, failureReason } = video.status;

    if (["rejected", "failed", "deleted"].includes(uploadStatus)) {
        const why = rejectionReason ?? failureReason ?? uploadStatus;
        return { state: "failed", message: `YouTube did not take the video: ${why}.`, postId: videoId, ...found };
    }

    if (privacyStatus === "private" && publishAt && Date.parse(publishAt) > context.host.now()) {
        return {
            state: "scheduled",
            message: `YouTube makes it public on ${localWhen(publishAt)}. ${studio(videoId)}`,
            postId: videoId,
            dueAt: publishAt,
            ...found,
        };
    }

    const done = video.processingDetails?.processingStatus;

    if (uploadStatus === "uploaded" && done !== "succeeded") {
        return { state: "processing", message: "YouTube works on the video.", postId: videoId, ...found };
    }

    const onlyMe = privacyStatus === "private";
    const outAt = onlyMe ? null : (video.snippet?.publishedAt ?? null);
    const { message } = described(remote, video.status);
    return { state: "published", message, postId: videoId, outAt, onlyMe, ...found };
}

/** Gives a video that is there the text and the choices of a later click. videos.update resets what it does not get. */
export async function changeVideo(
    context: PublisherContext,
    endpoints: YouTubeEndpoints,
    remote: RemotePost,
    content: PostContent
): Promise<void> {
    const { snippet, status, paidProductPlacementDetails } = videoResource(content);
    const body = { id: remote.data.videoId, snippet, status: { ...status, embeddable: true } };
    await context.withToken((token) =>
        callYouTube({
            http: context.http,
            endpoints,
            path: "/videos",
            method: "PUT",
            query: { part: "snippet,status,paidProductPlacementDetails" },
            body: { ...body, paidProductPlacementDetails },
            what: "YouTube change",
            token,
            schema: z.object({ id: z.string() }),
            signal: context.signal,
        })
    );
}

export async function rescheduleVideo(
    context: PublisherContext,
    endpoints: YouTubeEndpoints,
    remote: RemotePost,
    publishAt: string | null
): Promise<void> {
    const videoId = remote.data.videoId;

    if (!videoId) {
        throw new PublisherError("The video is not at YouTube yet", "stop", "no-video");
    }

    if (!context.account?.scopes.includes(MANAGE_SCOPE)) {
        throw new PublisherError(
            `This login cannot change a video. Do it in YouTube Studio: ${studio(videoId)} . Or connect again and allow managing.`,
            "reconnect",
            "scope"
        );
    }

    // videos.update resets what it does not get, so every value of the upload goes again.
    const status = {
        privacyStatus: "private",
        ...(publishAt ? { publishAt } : {}),
        selfDeclaredMadeForKids: remote.data.kids === "yes",
        containsSyntheticMedia: remote.data.ai === "yes",
        embeddable: true,
    };
    await context.withToken((token) =>
        callYouTube({
            http: context.http,
            endpoints,
            path: "/videos",
            method: "PUT",
            query: { part: "status" },
            body: { id: videoId, status },
            what: "YouTube change",
            token,
            schema: z.object({ id: z.string() }),
            signal: context.signal,
        })
    );
}
