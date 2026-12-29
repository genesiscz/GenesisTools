import { BYTEPLUS_MEDIA } from "@genesiscz/utils/ai/catalog/media/byteplus";
import { APICallError } from "ai";
import { z } from "zod";
import type { MediaFeatures } from "../../plugin-types";
import { dataUrl, framesOf, ownOptions, type RestVideo } from "../../rest-video-model";

/**
 * Seedance at its maker. The shapes are read from docs.byteplus.com on 2026-12-28 and tried only against a fake service.
 * It names no key against a second bill, and its list of tasks shows no prompt, so a lost answer goes to the person.
 */

export const BYTEPLUS = "byteplus";
/** Only these end without a bill. */
const FAILED: ReadonlySet<string> = new Set(["failed", "cancelled", "expired"]);
/** A finished task, or a word that is not known: it may be billed. */
const UNCLEAR = "the task ended as";
const TASKS_URL = "https://ark.ap-southeast.bytepluses.com/api/v3/contents/generations/tasks";
const taskSchema = z.looseObject({
    status: z.string(),
    content: z.looseObject({ video_url: z.string().optional() }).nullish(),
    error: z.looseObject({ code: z.string().optional(), message: z.string().optional() }).nullish(),
});

export const byteplusVideo = ({ apiKey, transport }: { apiKey: string; transport?: typeof fetch }): RestVideo => ({
    provider: BYTEPLUS,
    startUrl: () => TASKS_URL,
    statusUrl: (id) => `${TASKS_URL}/${encodeURIComponent(id)}`,
    headers: { authorization: `Bearer ${apiKey}` },
    body(ask, model) {
        const { first, last } = framesOf(ask);
        const { resolution, options } = ownOptions(ask, BYTEPLUS);
        const picture = (file: Parameters<typeof dataUrl>[0], role: string) => ({
            type: "image_url",
            image_url: { url: dataUrl(file) },
            role,
        });
        return {
            ...options,
            model,
            content: [
                { type: "text", text: ask.prompt },
                ...(first ? [picture(first, "first_frame")] : []),
                ...(last ? [picture(last, "last_frame")] : []),
                ...(ask.inputReferences ?? []).map((file) => picture(file, "reference_image")),
            ],
            resolution,
            ratio: ask.aspectRatio,
            duration: ask.duration,
            seed: ask.seed,
            generate_audio: ask.generateAudio,
        };
    },
    idOf: (answer) => z.object({ id: z.string().min(1) }).parse(answer).id,
    read(answer) {
        const { status, content, error } = taskSchema.parse(answer);

        if (status === "succeeded" && content?.video_url) {
            return { status: "completed", url: content.video_url };
        }

        if (status === "queued" || status === "running") {
            return { status: "pending" };
        }

        return FAILED.has(status)
            ? { status: "error", error: `${error?.code ?? status}: ${error?.message ?? "no reason given"}` }
            : { status: "error", error: `${UNCLEAR} "${status}" without a video` };
    },
    ...(transport ? { fetch: transport } : {}),
});

const SENSITIVE = /sensitive|moderation|risk/i;

export const byteplusMedia: MediaFeatures = {
    offers: BYTEPLUS_MEDIA,
    repeat: { how: "ask" },
    /** "You are only charged for successfully generated videos. No fee is charged if generation fails." */
    explain(error) {
        const refusal = APICallError.isInstance(error) && (error.statusCode ?? 500) < 500 && error.statusCode !== 429;
        const text = typeof error === "string" ? error : refusal ? error.message : "";

        if (SENSITIVE.test(text)) {
            return { code: "refused", text: "BytePlus refused the content.", chargedUsd: 0 };
        }

        if (typeof error !== "string") {
            return null;
        }

        const chargedUsd = error.startsWith(UNCLEAR) ? undefined : 0;
        return { code: "failed", text: `BytePlus could not make it (${error}).`, chargedUsd };
    },
};
