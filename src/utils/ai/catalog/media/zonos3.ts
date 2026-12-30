import { totalBytes } from "../../local/artifacts/model-files";
import { ZONOS3_FILES, ZONOS3_MODEL } from "../../local/runtimes/zonos3/files";
import type { MediaOffer } from "./types";

/**
 * Read 2026-12-30: the code is MIT, the model card says that the weights are Apache 2.0. The voices are the learned
 * ones, so the engine lists them and this row names none.
 */
export const ZONOS3_MEDIA: readonly MediaOffer[] = [
    {
        provider: "zonos3",
        model: ZONOS3_MODEL,
        kind: "speech",
        title: "ZONOS3-Mini",
        shape: { languages: ["cs", "sk", "en"] },
        voice: {
            publish: true,
            why: "The licence allows videos that earn money. Only your own voice or one with written consent is learned, and each video says that the voice is made by AI.",
            sayMadeByAi: true,
            downloadBytes: totalBytes(ZONOS3_FILES.speak),
        },
        price: [{ per: "1k-chars", usd: 0 }],
        readAt: "2026-12-30",
        heavy: true,
    },
];
