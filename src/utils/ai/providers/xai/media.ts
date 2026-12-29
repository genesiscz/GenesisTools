import type { ImageModelV4 } from "@ai-sdk/provider";
import { XAI_MEDIA } from "@genesiscz/utils/ai/catalog/media/xai";
import { SafeJSON } from "@genesiscz/utils/json";
import { APICallError } from "ai";
import { z } from "zod";
import type { MediaFeatures } from "../plugin-types";
import { dataUrl, framesOf, LOAD_MS, NotSentError, ownOptions, type RestVideo, restJson } from "../rest-video-model";

/**
 * Pictures and videos of xAI. The shapes are read from its documents of 2026-12-28 and tried only against a fake
 * service. It names no key against a second bill, so a lost answer goes to the person.
 */

const PROVIDER = "xai";
const FILTERED = "moderation: xAI filtered the result";
const videoSchema = z.looseObject({
    status: z.string().optional(),
    video: z.looseObject({ url: z.string().optional(), respect_moderation: z.boolean().optional() }).nullish(),
    error: z.looseObject({ code: z.string().optional(), message: z.string().optional() }).nullish(),
});

export const xaiVideo = ({
    apiKey,
    baseUrl,
    transport,
}: {
    apiKey: string;
    baseUrl: string;
    transport?: typeof fetch;
}): RestVideo => ({
    provider: PROVIDER,
    startUrl: () => `${baseUrl}/videos/generations`,
    statusUrl: (id) => `${baseUrl}/videos/${encodeURIComponent(id)}`,
    headers: { authorization: `Bearer ${apiKey}` },
    body(ask, model) {
        const { first, last } = framesOf(ask);
        const { resolution, options } = ownOptions(ask, PROVIDER);
        const references = (ask.inputReferences ?? []).map((file) => ({ url: dataUrl(file) }));
        return {
            ...options,
            model,
            prompt: ask.prompt,
            duration: ask.duration,
            resolution,
            generate_audio: ask.generateAudio,
            // The video takes the shape of its first picture.
            ...(first ? { image: { url: dataUrl(first) } } : { aspect_ratio: ask.aspectRatio }),
            ...(last ? { last_frame: { url: dataUrl(last) } } : {}),
            ...(references.length > 0 ? { reference_images: references } : {}),
        };
    },
    idOf: (answer) => z.object({ request_id: z.string().min(1) }).parse(answer).request_id,
    read(answer) {
        const { status, video, error } = videoSchema.parse(answer);

        if (video?.respect_moderation === false) {
            return { status: "error", error: FILTERED };
        }

        if (video?.url) {
            return { status: "completed", url: video.url };
        }

        if (status === "done") {
            return { status: "error", error: "done: no video came" };
        }

        return status === "failed" || status === "expired"
            ? { status: "error", error: `${error?.code ?? status}: ${error?.message ?? "no reason given"}` }
            : { status: "pending" };
    },
    ...(transport ? { fetch: transport } : {}),
});

const pictureSchema = z.object({
    data: z
        .array(z.looseObject({ b64_json: z.string().optional(), respect_moderation: z.boolean().optional() }))
        .min(1),
});

/** Its own shape: xAI takes a ratio and no pixels, and an edit is JSON and no form. */
export function xaiImageModel(settings: {
    apiKey: string;
    baseUrl: string;
    modelId: string;
    transport?: typeof fetch;
}): ImageModelV4 {
    const { apiKey, baseUrl, modelId, transport } = settings;
    return {
        specificationVersion: "v4",
        provider: PROVIDER,
        modelId,
        maxImagesPerCall: 1,
        async doGenerate({ prompt, aspectRatio, files, mask, headers, providerOptions, abortSignal }) {
            if (mask) {
                throw new NotSentError("xAI takes no mask");
            }

            const url = `${baseUrl}/images/${files?.length ? "edits" : "generations"}`;
            let init: RequestInit;

            // A fault while the request is built was never paid.
            try {
                const { resolution, options } = ownOptions({ providerOptions }, PROVIDER);
                const images = (files ?? []).map((file) => ({ url: dataUrl(file), type: "image_url" }));
                const [only] = images;
                const body = {
                    ...options,
                    model: modelId,
                    prompt,
                    n: 1,
                    aspect_ratio: aspectRatio,
                    resolution,
                    response_format: "b64_json",
                    ...(images.length > 1 ? { images } : only ? { image: only } : {}),
                };
                const sent = new Headers({ "content-type": "application/json" });

                for (const [name, value] of Object.entries({ ...headers, authorization: `Bearer ${apiKey}` })) {
                    if (value !== undefined) {
                        sent.set(name, value);
                    }
                }

                init = { method: "POST", headers: sent, body: SafeJSON.stringify(body), signal: abortSignal };
            } catch (error) {
                throw new NotSentError(error instanceof Error ? error.message : String(error), { cause: error });
            }

            const answer = await restJson({ url, init, transport, timeoutMs: LOAD_MS });
            const [picture] = pictureSchema.parse(answer).data;

            if (picture?.respect_moderation === false) {
                throw new APICallError({ message: FILTERED, url, requestBodyValues: {}, statusCode: 400 });
            }

            if (!picture?.b64_json) {
                throw new Error("xAI answered without a picture");
            }

            const response = { timestamp: new Date(), modelId, headers: undefined };
            return { images: [picture.b64_json], warnings: [], response };
        },
    };
}

const BLOCKED = /policy|guideline|moderat/i;

export const xaiMedia: MediaFeatures = {
    offers: XAI_MEDIA,
    repeat: { how: "ask" },
    /**
     * Its price list (2026-12-28): a request against the guidelines is charged like any other, and one that is caught
     * before the work begins costs 0.05 dollars.
     */
    explain(error) {
        const refusal = APICallError.isInstance(error) && (error.statusCode ?? 500) < 500;
        const text = typeof error === "string" ? error : refusal ? error.message : "";

        if (!BLOCKED.test(text)) {
            return null;
        }

        const beforeTheWork = refusal && text !== FILTERED;
        return { code: "refused", text: "xAI refused the content.", chargedUsd: beforeTheWork ? 0.05 : "all" };
    },
};
