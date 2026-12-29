import type { MediaOffer } from "./types";

const readAt = "2026-12-28";
const voice = { publish: true, why: "Allowed from the Starter plan on, and not on the free plan." };
const shape = { languages: ["en", "cs", "sk"], wordTimes: true } as const;

/** elevenlabs.io/pricing/api. */
export const ELEVENLABS_MEDIA: readonly MediaOffer[] = [
    {
        provider: "elevenlabs",
        model: "eleven_v4",
        kind: "speech",
        title: "ElevenLabs v4",
        shape,
        voice,
        price: [{ per: "1k-chars", usd: 0.08 }],
        readAt,
    },
];
