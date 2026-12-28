import { z } from "zod";
import { checkedUploadUrl, PublisherError } from "../http";
import type { ClipFile, PublisherContext, RemotePost, UploadIo } from "../types";
import { callGraph, type InstagramEndpoints, readJson, refusal } from "./api";

const UPLOAD_TIMEOUT_MS = 20 * 60_000;
/** Meta asks for one look a minute and at most five; the first two are sooner because a short clip is ready then. */
const LOOKS_MS = [5_000, 20_000, 60_000, 60_000, 60_000];
/** How long a lost answer to "publish" may still turn into a published reel. */
const LOST_ANSWER_LOOKS_MS = [0, 20_000, 40_000];

const containerSchema = z.object({
    status_code: z.string(),
    status: z.string().optional(),
    video_status: z
        .object({
            uploading_phase: z.object({ status: z.string().optional(), bytes_transferred: z.number().optional() }),
        })
        .optional(),
});
const uploadedSchema = z.object({ success: z.literal(true) });
const failedSchema = z.object({ debug_info: z.object({ retriable: z.boolean(), type: z.string().optional() }) });
const publishedSchema = z.object({ id: z.string(), config_issue: z.string().optional() });

export function readContainer(context: PublisherContext, endpoints: InstagramEndpoints, id: string) {
    return context.withToken((token) =>
        callGraph({
            http: context.http,
            endpoints,
            path: `/${id}`,
            query: { fields: "status,status_code,video_status" },
            what: "Instagram status",
            token,
            schema: containerSchema,
            signal: context.signal,
        })
    );
}

export async function sendReel({
    context,
    endpoints,
    clip,
    remote,
    io,
}: {
    context: PublisherContext;
    endpoints: InstagramEndpoints;
    clip: ClipFile;
    remote: RemotePost;
    io: UploadIo;
}): Promise<void> {
    let offset = 0;

    if (io.mayBeWhole) {
        // The reel was asked for already, so the whole file is there.
        return;
    }

    if (io.resumed) {
        const { status_code: code, video_status: video } = await readContainer(context, endpoints, remote.id);
        offset = video?.uploading_phase.bytes_transferred ?? 0;

        if (code === "FINISHED" || code === "PUBLISHED" || offset >= clip.bytes) {
            return;
        }
    }

    // The whole file is no post yet: Instagram makes one of it only when `publishReel` asks.
    await io.sending(false);
    io.progress(offset, clip.bytes);
    const answer = await context.withToken(async (token) => {
        const sent = await context.http({
            what: "Instagram upload",
            url: checkedUploadUrl(remote.data.uri ?? "", endpoints.isUploadUrl),
            method: "POST",
            headers: { Authorization: `OAuth ${token}`, offset: String(offset), file_size: String(clip.bytes) },
            body: Bun.file(clip.path).slice(offset, clip.bytes),
            signal: context.signal,
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
        const json = readJson(sent.text);

        if (uploadedSchema.safeParse(json).success) {
            return "sent" as const;
        }

        const failed = failedSchema.safeParse(json);

        if (failed.success) {
            throw new PublisherError(
                `Instagram did not take the file (${failed.data.debug_info.type ?? sent.status})`,
                failed.data.debug_info.retriable ? "resume" : "stop",
                failed.data.debug_info.type ?? String(sent.status)
            );
        }

        throw refusal("Instagram upload", sent.status, json);
    });

    if (answer === "sent") {
        io.progress(clip.bytes, clip.bytes);
    }
}

async function waitUntilReady(
    context: PublisherContext,
    endpoints: InstagramEndpoints,
    id: string
): Promise<"FINISHED" | "PUBLISHED"> {
    for (const wait of [0, ...LOOKS_MS]) {
        await context.host.sleep(wait, context.signal);
        const { status_code: code, status } = await readContainer(context, endpoints, id);

        if (code === "FINISHED" || code === "PUBLISHED") {
            return code;
        }

        if (code === "EXPIRED") {
            throw new PublisherError(
                "The upload is older than 24 hours and has ended. Post the clip again.",
                "stop",
                code
            );
        }

        if (code === "ERROR") {
            throw new PublisherError(
                `Instagram could not use the file (${(status ?? "no reason").slice(0, 200)})`,
                "stop",
                code
            );
        }

        context.say("Instagram prepares the reel.");
    }

    throw new PublisherError(
        "Instagram still prepares the reel, and it is not public. Run it again in a few minutes.",
        "resume",
        "not-ready"
    );
}

const lostAnswer = () =>
    new PublisherError(
        "The answer to the last step was lost, so the reel may be public. Look at the profile before you do anything else.",
        "unknown",
        "lost-answer"
    );

export async function publishReel({
    context,
    endpoints,
    remote,
    io,
}: {
    context: PublisherContext;
    endpoints: InstagramEndpoints;
    remote: RemotePost;
    io: Pick<UploadIo, "mayBeWhole" | "sending" | "refused" | "has">;
}): Promise<RemotePost> {
    if (remote.data.mediaId) {
        await io.has(remote);
        return remote;
    }

    if (io.mayBeWhole || remote.data.asked === "yes") {
        // An earlier run asked and heard nothing. Asking twice could post twice, so this only looks.
        for (const wait of LOST_ANSWER_LOOKS_MS) {
            await context.host.sleep(wait, context.signal);

            if ((await readContainer(context, endpoints, remote.id)).status_code === "PUBLISHED") {
                await io.has(remote);
                return remote;
            }
        }

        throw lostAnswer();
    }

    if ((await waitUntilReady(context, endpoints, remote.id)) === "PUBLISHED") {
        await io.has(remote);
        return remote;
    }

    const asked: RemotePost = { ...remote, data: { ...remote.data, asked: "yes" } };
    await io.sending(true, asked);

    try {
        const answer = await context.withToken((token) =>
            callGraph({
                http: context.http,
                endpoints,
                path: `/${context.account?.accountId}/media_publish`,
                what: "Instagram publish",
                token,
                body: { creation_id: remote.id },
                schema: publishedSchema,
                signal: context.signal,
            })
        );
        const issue: Record<string, string> = answer.config_issue ? { issue: answer.config_issue } : {};
        const outAt = new Date(context.host.now()).toISOString();
        const done = { ...asked, data: { ...asked.data, mediaId: answer.id, outAt, ...issue } };
        await io.has(done);
        return done;
    } catch (error) {
        // Only a fault of the call itself says something about the reel.
        if (!(error instanceof PublisherError)) {
            throw error;
        }

        const isLost = error.code === "network" || error.code === "shape" || /^5\d\d$/.test(error.code ?? "");

        if (!isLost) {
            // Instagram said no, so nothing is public and a later run may ask again.
            await io.refused(remote);
            throw error;
        }

        throw lostAnswer();
    }
}
