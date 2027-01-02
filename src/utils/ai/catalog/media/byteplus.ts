import type { MediaOffer, MediaPrice } from "./types";

/**
 * docs.byteplus.com/en/docs/modelark/model-pricing. BytePlus counts tokens and names a price for each second only as an
 * estimate, so an order holds a tenth more. The result names its tokens.
 */
const readAt = "2026-12-28";
const provider = "byteplus";
const perSecond = (size: string, usd: number): MediaPrice => ({ size, per: "second", usd, mostUsd: usd * 1.1 });
const shape = {
    seconds: { min: 4, max: 30 },
    aspects: ["9:16", "16:9", "1:1", "3:4", "4:3"],
    sound: true,
    firstFrame: true,
    lastFrame: true,
    references: 30,
} as const;

export const BYTEPLUS_MEDIA: readonly MediaOffer[] = [
    {
        provider,
        model: "dreamina-seedance-2-6-261215",
        kind: "video",
        title: "Seedance 2.6",
        shape: { ...shape, sizes: ["720p", "1080p"] },
        price: [perSecond("720p", 0.253), perSecond("1080p", 0.622)],
        readAt,
    },
    {
        provider,
        model: "dreamina-seedance-2-6-flash-261215",
        kind: "video",
        title: "Seedance 2.6 Flash",
        shape: { ...shape, sizes: ["480p", "720p", "1080p"] },
        price: [perSecond("480p", 0.05), perSecond("720p", 0.102), perSecond("1080p", 0.204)],
        readAt,
    },
];
