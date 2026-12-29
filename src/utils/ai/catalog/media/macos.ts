import type { MediaOffer } from "./types";

/** Read 2026-12-28 in the licence of macOS 27. */
export const MACOS_MEDIA: readonly MediaOffer[] = [
    {
        provider: "macos",
        model: "system",
        kind: "speech",
        title: "Voice of this Mac",
        // The languages are those of the installed voices, so the row cannot name them.
        shape: {},
        voice: {
            publish: false,
            why: "Apple's licence (macOS 27, 2 F) allows system voices for personal, non-commercial use and forbids to publish them.",
        },
        price: [{ per: "1k-chars", usd: 0 }],
        readAt: "2026-12-28",
    },
];
