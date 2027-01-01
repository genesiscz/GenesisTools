import type { MediaOffer } from "./types";

/**
 * Read 2026-12-31: 4 USD per million input tokens and 20 USD per million output tokens. The tokens of a second of sound
 * are not published, so the price takes the most that the codec can give (15 frames x 10 codebooks).
 */
export const ZYPHRA_MEDIA: readonly MediaOffer[] = [
    {
        provider: "zyphra",
        model: "zyphra/ZONOS3-Small",
        kind: "speech",
        title: "ZONOS3-Small",
        shape: { languages: ["en", "cs", "sk"] },
        // zyphra.com/legal/customer-agreement 3.5, and its acceptable use policy: no deepfakes, no impersonation.
        voice: { publish: true, sayMadeByAi: true, why: "The sound is yours, for a voice that you may use." },
        // 1000 chars / 14 per s x 150 tokens/s x 20 USD/M = 0.214, plus at most 1000 input tokens x 4 USD/M = 0.004.
        price: [{ per: "1k-chars", usd: 0.22 }],
        readAt: "2026-12-31",
    },
];
