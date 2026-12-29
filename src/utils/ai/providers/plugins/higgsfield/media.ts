import type { Experimental_VideoModelV4File as VideoModelV4File } from "@ai-sdk/provider";
import { HIGGSFIELD_MEDIA } from "@genesiscz/utils/ai/catalog/media/higgsfield";
import { SafeJSON } from "@genesiscz/utils/json";
import { APICallError } from "ai";
import { z } from "zod";
import { resolveCredential } from "../../credentials";
import type { BindContext, CredentialSpec, FailureCode, MediaFeatures } from "../../plugin-types";
import { framesOf, LOAD_MS, NotSentError, ownOptions, type RestVideo, restJson } from "../../rest-video-model";

/**
 * The API of Higgsfield, paid in dollars. The web plan and its credits are another wallet: see ../higgsfield-cli. The
 * shapes are read from docs.higgsfield.ai on 2026-12-28 and tried only against a fake service.
 */

export const HIGGSFIELD = "higgsfield";
export const HIGGSFIELD_CREDENTIAL: CredentialSpec = {
    fields: ["apiKey"],
    envKeys: ["HIGGSFIELD_CREDENTIALS"],
    required: ["apiKey"],
};
const BASE_URL = "https://api.higgsfield.ai";
const uploadSchema = z.object({
    public_url: z.string(),
    upload_url: z.string(),
    upload_headers: z.record(z.string(), z.string()),
});
const statusSchema = z.looseObject({
    status: z.string(),
    video: z.looseObject({ url: z.string() }).nullish(),
    error: z.string().nullish(),
});

/** "<key id>:<key secret>", as the service writes it. */
export async function higgsfieldKey({ account }: BindContext): Promise<string> {
    const { apiKey } = await resolveCredential(account, HIGGSFIELD_CREDENTIAL);

    if (!apiKey?.includes(":")) {
        throw new Error("Higgsfield needs its key id and its secret as one text: <key id>:<key secret>");
    }

    return apiKey;
}

const keyHeader = (credentials: string) => ({ authorization: `Key ${credentials}` });

/** Puts a picture into the storage of the service. Each upload has another address. */
async function upload({
    bytes,
    mediaType,
    context,
}: {
    bytes: Uint8Array;
    mediaType: string;
    context: BindContext;
}): Promise<string> {
    const transport = context.fetch ?? fetch;
    const headers = { ...keyHeader(await higgsfieldKey(context)), "content-type": "application/json" };
    const body = SafeJSON.stringify({ content_type: mediaType });
    const init = { method: "POST", headers, body };
    const asked = await restJson({ url: `${BASE_URL}/files/generate-upload-url`, init, transport });
    const { public_url, upload_url, upload_headers } = uploadSchema.parse(asked);
    // The storage gets the picture and never the key.
    const picture = Buffer.from(bytes);
    const signal = AbortSignal.timeout(LOAD_MS);
    const stored = await transport(upload_url, { method: "PUT", headers: upload_headers, body: picture, signal });

    if (!stored.ok) {
        throw new Error(`The picture could not be uploaded: HTTP ${stored.status}`);
    }

    return public_url;
}

/** The same key is only answered for the same JSON, so a picture has its address before the order starts: see upload. */
function addressOf(file: VideoModelV4File): string {
    if (file.type !== "url") {
        throw new NotSentError("Higgsfield takes a picture only by its address");
    }

    return file.url;
}

export function higgsfieldVideo({
    credentials,
    transport = fetch,
}: {
    credentials: string;
    transport?: typeof fetch;
}): RestVideo {
    const headers = keyHeader(credentials);

    return {
        provider: HIGGSFIELD,
        startUrl: (model, ask) => `${BASE_URL}/${model}/${framesOf(ask).first ? "image" : "text"}-to-video`,
        statusUrl: (id) => `${BASE_URL}/requests/${encodeURIComponent(id)}/status`,
        headers,
        body(ask, model) {
            const { first, last } = framesOf(ask);
            const { resolution, options } = ownOptions(ask, HIGGSFIELD);
            const row = HIGGSFIELD_MEDIA.find((offer) => offer.model === model);

            if (last && !first) {
                throw new NotSentError("Higgsfield takes a last picture only together with a first one");
            }

            return {
                ...options,
                prompt: ask.prompt,
                duration: ask.duration,
                resolution,
                // It refuses a field that a model does not have.
                ...(row?.shape.sound ? { generate_audio: ask.generateAudio } : {}),
                ...(first ? { image_url: addressOf(first) } : { aspect_ratio: ask.aspectRatio }),
                ...(last ? { end_image_url: addressOf(last) } : {}),
            };
        },
        idOf: (answer) => z.object({ request_id: z.string().min(1) }).parse(answer).request_id,
        read(answer) {
            const { status, video, error } = statusSchema.parse(answer);

            if (status === "completed" && video) {
                return { status: "completed", url: video.url };
            }

            return status === "queued" || status === "in_progress"
                ? { status: "pending" }
                : { status: "error", error: `${status}: ${error ?? "no reason given"}` };
        },
        fetch: transport,
    };
}

export const higgsfieldMedia: MediaFeatures = {
    offers: HIGGSFIELD_MEDIA,
    /** Its page names no end for a key; the data of a request lives seven days. One day is the careful reading. */
    repeat: { how: "same-key", hours: 24 },
    upload,
    /** "Failed and NSFW requests are not charged; any reserved amount is refunded." */
    explain(error) {
        if (typeof error === "string") {
            const code: FailureCode = error.startsWith("nsfw") ? "refused" : "failed";
            const text =
                code === "refused" ? "Higgsfield refused the content." : `Higgsfield could not make it (${error}).`;
            // Only these two are named as free. A finished job without a video may be billed.
            return { code, text, chargedUsd: /^(failed|nsfw)\b/.test(error) ? 0 : undefined };
        }

        const status = APICallError.isInstance(error) ? error.statusCode : undefined;

        if (status === 403) {
            return { code: "empty", text: "The balance of the Higgsfield API is empty." };
        }

        return status === 423 ? { code: "busy", text: "Higgsfield has blocked this model for the moment." } : null;
    },
};
