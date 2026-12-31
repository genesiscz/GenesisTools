import { HELD_IDS, type HeldCue, SOUND_IDS, type SoundCue } from "../../cues/catalog";
import type { Manner } from "../../cues/read";
import type { MarkedCues } from "../../cues/types";
import { writeMarks } from "../../cues/write";

/** Its best practices, read 2026-12-31: v3 and v4 read words in square brackets, and the models before them only a break. */
const READS_BRACKETS = /^eleven_v[34]/;
const TAGS: Record<HeldCue | SoundCue, string> = {
    slow: "slowly",
    fast: "rushed",
    whisper: "whispers",
    loud: "loudly",
    happy: "happy",
    excited: "excited",
    sad: "sad",
    angry: "angry",
    serious: "serious",
    calm: "calm",
    scared: "nervous",
    surprised: "surprised",
    unsure: "hesitates",
    casual: "casual",
    laugh: "laughs",
    sigh: "sighs",
};
/** The longest break that the older models take. */
const MOST_BREAK_SEC = 3;

const tagged = ({ cue, strength }: NonNullable<Manner[keyof Manner]>): string =>
    `[${strength === "plain" ? "" : `${strength} `}${TAGS[cue]}]`;

const IN_BRACKETS: MarkedCues = {
    by: "marks",
    can: ["pause", "emphasis", ...HELD_IDS, ...SOUND_IDS],
    readsBrackets: true,
    write: (script) => {
        let last = "";
        return writeMarks(script, {
            pause: (seconds) => (seconds < 0.4 ? "[short pause]" : seconds < 0.9 ? "[pause]" : "[long pause]"),
            sound: (cue) => `[${TAGS[cue]}]`,
            stress: (words) => words.toUpperCase(),
            speech: (text, manner) => {
                // A tag holds until the delivery changes, so it is written only where it does. Nothing ends one but another.
                const tags = Object.values(manner).map(tagged).join(" ");
                const changes = tags !== last;
                last = tags;
                return [changes ? tags || "[normal]" : "", text].filter(Boolean).join(" ");
            },
        });
    },
};

const WITH_BREAKS: MarkedCues = {
    by: "marks",
    can: ["pause", "emphasis"],
    write: (script) =>
        writeMarks(script, {
            pause: (seconds) => `<break time="${Math.min(MOST_BREAK_SEC, seconds)}s" />`,
            sound: () => "",
            stress: (words) => words.toUpperCase(),
            speech: (text) => text,
        }),
};

export const elevenLabsCues = (modelId: string): MarkedCues =>
    READS_BRACKETS.test(modelId) ? IN_BRACKETS : WITH_BREAKS;
