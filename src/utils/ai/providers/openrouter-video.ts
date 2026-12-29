import { OPENROUTER_MEDIA } from "@genesiscz/utils/ai/catalog/media/openrouter";
import { APICallError } from "ai";
import { z } from "zod";
import type { MediaFeatures } from "./plugin-types";
import { dataUrl, framesOf, ownOptions, type RestVideo } from "./rest-video-model";

/**
 * Videos of OpenRouter. Its installed model waits inside its call and names no id, so a crash would lose what was paid;
 * this one asks and comes back. Read from openrouter.ai/docs/api_reference/videos on 2026-12-28.
 */

const PROVIDER = "openrouter";
const jobSchema = z.looseObject({
    status: z.string(),
    urls: z.array(z.string()).optional(),
    unsigned_urls: z.array(z.string()).optional(),
    error: z.unknown().optional(),
    usage: z.looseObject({ cost: z.number().nullish() }).nullish(),
});

export const openRouterVideo = ({
    apiKey,
    baseUrl,
    transport,
}: {
    apiKey: string;
    baseUrl: string;
    transport?: typeof fetch;
}): RestVideo => ({
    provider: PROVIDER,
    startUrl: () => `${baseUrl}/videos`,
    statusUrl: (id) => `${baseUrl}/videos/${encodeURIComponent(id)}`,
    headers: { authorization: `Bearer ${apiKey}` },
    body(ask, model) {
        const { first, last } = framesOf(ask);
        const { resolution, options } = ownOptions(ask, PROVIDER);
        const picture = (file: Parameters<typeof dataUrl>[0]) => ({
            type: "image_url",
            image_url: { url: dataUrl(file) },
        });
        const frames = [
            ...(first ? [{ ...picture(first), frame_type: "first_frame" }] : []),
            ...(last ? [{ ...picture(last), frame_type: "last_frame" }] : []),
        ];
        const references = (ask.inputReferences ?? []).map(picture);
        return {
            ...options,
            model,
            prompt: ask.prompt,
            duration: ask.duration,
            resolution,
            aspect_ratio: ask.aspectRatio,
            generate_audio: ask.generateAudio,
            seed: ask.seed,
            ...(frames.length > 0 ? { frame_images: frames } : {}),
            ...(references.length > 0 ? { input_references: references } : {}),
        };
    },
    idOf: (answer) => z.object({ id: z.string().min(1) }).parse(answer).id,
    read(answer) {
        const { status, urls, unsigned_urls, error, usage } = jobSchema.parse(answer);

        if (status === "pending" || status === "in_progress") {
            return { status: "pending" };
        }

        const [open] = urls ?? [];
        const [locked] = unsigned_urls ?? [];

        if (status !== "completed" || !(open ?? locked)) {
            return { status: "error", error: `${status}: ${typeof error === "string" ? error : "no video came"}` };
        }

        if (!open && locked && new URL(locked).origin !== new URL(baseUrl).origin) {
            throw new Error("The result stands on another host, and the key does not go there");
        }

        return {
            status: "completed",
            url: open ?? locked ?? "",
            needsKey: !open,
            ...(typeof usage?.cost === "number" ? { metadata: { cost: usage.cost } } : {}),
        };
    },
    ...(transport ? { fetch: transport } : {}),
});

const billedSchema = z.looseObject({ [PROVIDER]: z.looseObject({ cost: z.number() }) });

export const openRouterMedia: MediaFeatures = {
    offers: OPENROUTER_MEDIA,
    /** The first receipt is answered again for 24 hours; after that the same key makes a second job. */
    repeat: { how: "same-key", hours: 24 },
    /**
     * A 4xx is not billed. A job that failed later "may still have been charged", so nothing is said about its cost and
     * the order holds its most.
     */
    explain(error) {
        const refusal = APICallError.isInstance(error) ? error : undefined;
        const text = typeof error === "string" ? error : (refusal?.message ?? "");

        if (/moderat|flagged/i.test(text) && (typeof error === "string" || refusal?.statusCode === 403)) {
            const chargedUsd = refusal ? 0 : undefined;
            return { code: "refused", text: "OpenRouter or its provider refused the content.", chargedUsd };
        }

        // With "Retry-After" the money is only held by other jobs, and without it the balance is empty.
        if (refusal?.statusCode === 402 && refusal.responseHeaders?.["retry-after"]) {
            return { code: "busy", text: "Other jobs hold the balance of OpenRouter." };
        }

        return refusal?.statusCode === 403
            ? { code: "empty", text: "A spending limit at OpenRouter is reached." }
            : null;
    },
    billed: (metadata) => billedSchema.safeParse(metadata).data?.[PROVIDER].cost ?? null,
};
