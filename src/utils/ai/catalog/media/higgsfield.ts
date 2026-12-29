import type { MediaOffer } from "./types";

/** The model pages under docs.higgsfield.ai/docs/models. These are the prices without the sale that ends on 2027-01-01. */
const readAt = "2026-12-28";
const provider = "higgsfield";
const ASPECTS = ["9:16", "16:9", "1:1", "3:4", "4:3", "21:9"];

export const HIGGSFIELD_MEDIA: readonly MediaOffer[] = [
    {
        provider,
        model: "alibaba/happy-wan",
        kind: "video",
        title: "Happy Wan",
        shape: {
            seconds: { min: 2, max: 45 },
            aspects: ASPECTS,
            sizes: ["480p", "720p", "1080p"],
            sound: true,
            firstFrame: true,
            lastFrame: true,
        },
        price: [
            { size: "480p", per: "second", usd: 0.05 },
            { size: "720p", per: "second", usd: 0.1 },
            { size: "1080p", per: "second", usd: 0.2 },
        ],
        readAt,
    },
    {
        provider,
        model: "kling-video/v4.5-preview",
        kind: "video",
        title: "Kling 4.5 Preview",
        shape: {
            seconds: { min: 3, max: 45 },
            aspects: ASPECTS,
            sizes: ["480p", "1080p"],
            firstFrame: true,
            lastFrame: true,
        },
        price: [
            { size: "480p", per: "second", usd: 0.049 },
            { size: "1080p", per: "second", usd: 0.197 },
        ],
        readAt,
    },
];
