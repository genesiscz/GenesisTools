import {
    SUPERTONIC_DOWNLOAD_BYTES,
    SUPERTONIC_LANGUAGES,
    SUPERTONIC_VOICES,
} from "../../local/runtimes/sherpa/supertonic";
import type { MediaOffer } from "./types";

/** Read 2026-12-30 in the LICENSE file of the model (OpenRAIL-M). */
export const SUPERTONIC_MEDIA: readonly MediaOffer[] = [
    {
        provider: "supertonic",
        model: "supertonic-3",
        kind: "speech",
        title: "Supertonic 3",
        shape: { languages: SUPERTONIC_LANGUAGES, voices: SUPERTONIC_VOICES },
        voice: {
            publish: true,
            why: "The licence allows videos that earn money when each one says that the voice is made by AI.",
            sayMadeByAi: true,
            downloadBytes: SUPERTONIC_DOWNLOAD_BYTES,
        },
        price: [{ per: "1k-chars", usd: 0 }],
        readAt: "2026-12-30",
    },
];
