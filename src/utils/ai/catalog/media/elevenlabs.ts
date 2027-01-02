import type { MediaOffer } from "./types";

const readAt = "2026-12-28";
const voice = { publish: true, why: "Allowed from the Starter plan on, and not on the free plan." };
const shape = { languages: ["en", "cs", "sk"], wordTimes: true } as const;

/**
 * Dollars for 1,000 characters of the voice models that `tools say` can name and the Studio does not offer.
 * elevenlabs.io/pricing/api, read 2027-01-01.
 */
export const ELEVENLABS_SAY_ONLY_USD: Readonly<Record<string, number>> = {
    eleven_v3: 0.08,
    eleven_multilingual_v2: 0.08,
    eleven_flash_v2_5: 0.04,
    eleven_flash_v2: 0.04,
    eleven_turbo_v2_5: 0.04,
    eleven_turbo_v2: 0.04,
};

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
