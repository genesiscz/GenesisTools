import type { MediaOffer } from "./types";

/** openrouter.ai/docs/api_reference/videos. The real charge stands in each result. */
export const OPENROUTER_MEDIA: readonly MediaOffer[] = [
    {
        provider: "openrouter",
        model: "google/veo-3.1",
        kind: "video",
        title: "Veo 3.1",
        shape: {
            seconds: { min: 4, max: 8, only: [4, 6, 8] },
            aspects: ["9:16", "16:9"],
            sizes: ["720p", "1080p", "4K"],
            sound: true,
            firstFrame: true,
            lastFrame: true,
        },
        price: [
            { size: "720p", sound: true, per: "second", usd: 0.4 },
            { size: "720p", sound: false, per: "second", usd: 0.2 },
            { size: "1080p", sound: true, per: "second", usd: 0.4 },
            { size: "1080p", sound: false, per: "second", usd: 0.2 },
            { size: "4K", sound: true, per: "second", usd: 0.6 },
            { size: "4K", sound: false, per: "second", usd: 0.4 },
        ],
        readAt: "2026-12-28",
    },
];
