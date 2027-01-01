import type { MediaOffer } from "./types";

/** The credits of the web plan. The tool names the price of each ask, so the row names none. */
export const HIGGSFIELD_CLI_MEDIA: readonly MediaOffer[] = [
    {
        provider: "higgsfield-cli",
        model: "seedance_2_5",
        kind: "video",
        title: "Seedance 2.5, credits of Higgsfield",
        shape: {
            seconds: { min: 4, max: 30 },
            aspects: ["9:16", "16:9"],
            sizes: ["480p", "720p", "1080p"],
            firstFrame: true,
        },
        price: null,
        readAt: "2026-12-28",
    },
];
