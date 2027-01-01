import type { MediaOffer } from "./types";

export const OPENAI_MEDIA: readonly MediaOffer[] = [
    {
        provider: "openai",
        model: "tts-1",
        kind: "speech",
        title: "OpenAI voice",
        shape: {},
        voice: { publish: false, why: "Nobody has read what OpenAI allows for a published voice." },
        price: null,
        endsAt: "2027-01-06",
        readAt: "2026-12-28",
    },
];
