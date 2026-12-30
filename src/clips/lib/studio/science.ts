import type { Series } from "./types";

/** The series that comes with the tool. A person's own copy in clips/series/science/ takes its place. */
export const SCIENCE: Series = {
    version: 1,
    id: "science",
    title: "Science in half a minute",
    language: "en",
    about: "One question that a curious person has about something that everybody has seen. It starts with a fact that sounds wrong. Short sentences, plain words, one idea in each. It says how sure we are. It never says more than its sources do.",
    seconds: { min: 25, max: 50 },
    look: {
        words: "Strong flat colors, real pictures cut out as stickers, simple figures with faces, movement with weight.",
        pictures: [],
        // ground, ink, paper, accent, pop: see paint/colors.ts
        colors: ["#38a7f5", "#20184d", "#ffffff", "#ffc93c", "#ff7fb2"],
        captions: "clear",
    },
    cast: [],
    voice: { accountId: "this-mac", provider: "macos", model: "system", name: "Daniel (English (UK))" },
    makers: { picture: null, motionDraft: null, motion: null, writer: null, judge: null },
    rules: { claims: "proved", sourcesForHook: 2, licences: ["public-domain", "cc0", "cc-by", "own"] },
};

/**
 * The voice of a series in another language. A voice of this Mac speaks one language, so another one is taken; a voice
 * of a model speaks all of its languages.
 */
export const voiceNameFor = (voice: { provider: string; name: string }, language: string): string | undefined =>
    voice.provider === "macos" ? TRY_VOICES[language.slice(0, 2)] : voice.name;

/** The voice of this Mac for a language, for a try. */
export const TRY_VOICES: Readonly<Record<string, string>> = {
    en: "Daniel (English (UK))",
    cs: "Zuzana",
    sk: "Laura (Slovak (Slovakia))",
};
