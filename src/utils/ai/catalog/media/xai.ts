import type { MediaOffer, MediaPrice } from "./types";

/** docs.x.ai/developers/pricing and the pages on images and videos. */
const readAt = "2026-12-28";
const ASPECTS = ["9:16", "16:9", "1:1", "3:4", "4:3", "2:3", "3:2"];
const REFUSAL_USD = 0.05;
const perSecond = (size: string, usd: number): MediaPrice => ({ size, per: "second", usd, perInputPictureUsd: 0.01 });
const video = { provider: "xai", kind: "video", refusalUsd: REFUSAL_USD, readAt } as const;
const shape = {
    seconds: { min: 1, max: 15 },
    aspects: ASPECTS,
    sizes: ["480p", "720p", "1080p"],
    sound: true,
    firstFrame: true,
} as const;

export const XAI_MEDIA: readonly MediaOffer[] = [
    {
        ...video,
        model: "grok-imagine-video-1.5-lite",
        title: "Grok Imagine Lite",
        shape,
        price: [perSecond("480p", 0.02), perSecond("720p", 0.03), perSecond("1080p", 0.14)],
    },
    {
        ...video,
        model: "grok-imagine-video-1.5",
        title: "Grok Imagine",
        shape: { ...shape, lastFrame: true, references: 14, referenceSizes: ["480p", "720p"] },
        price: [perSecond("480p", 0.08), perSecond("720p", 0.14), perSecond("1080p", 0.25)],
    },
    {
        provider: "xai",
        model: "grok-imagine-image",
        kind: "image",
        title: "Grok Imagine picture",
        shape: { aspects: ASPECTS, sizes: ["1k", "2k"], firstFrame: true, references: 3 },
        price: [{ per: "picture", usd: 0.02, perInputPictureUsd: 0.002 }],
        refusalUsd: REFUSAL_USD,
        readAt,
    },
    {
        provider: "xai",
        model: "xai-tts",
        kind: "speech",
        title: "Grok voice",
        // 20 languages, and neither Czech nor Slovak is one of them.
        shape: { languages: ["en"] },
        voice: { publish: false, why: "Nobody has read what xAI allows for a published voice." },
        price: [{ per: "1k-chars", usd: 0.015 }],
        readAt,
    },
];
