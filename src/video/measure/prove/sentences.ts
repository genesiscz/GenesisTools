import type { SaidWord } from "@genesiscz/utils/video/measure/detector";
import { memory } from "@genesiscz/utils/video/measure/detectors/memory";
import { repeats } from "@genesiscz/utils/video/measure/detectors/repeats";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import type { Known, Shown } from "@genesiscz/utils/video/measure/prove/trial";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { z } from "zod";
import written from "./sentences.json";
import type { ProofSet } from "./types";

const DETECTORS = { memory, repeats } as const;
const LANGUAGES = { en: "English", cs: "Czech", sk: "Slovak" } as const;
const WORD_SEC = 0.35;

/**
 * Invented sentences, written by somebody who did not know the rules of the detectors. What must be found stands in
 * double square brackets; 4 of 10 have nothing to find and sound as if they had.
 */
const sentences = z
    .array(
        z.object({
            id: z.string(),
            language: z.enum(["en", "cs", "sk"]),
            kind: z.enum(["memory", "repeats"]),
            text: z.string(),
        })
    )
    .parse(written);

/** The words with a time for each, and where the brackets stood. */
export function spokenOf(text: string): { words: SaidWord[]; known: Known[] } {
    const words: SaidWord[] = [];
    const known: Known[] = [];
    let opened = 0;

    for (const part of text.split(/(\[\[|\]\])/)) {
        if (part === "[[") {
            opened = words.length;
        } else if (part === "]]") {
            known.push({ fromSec: opened * WORD_SEC, toSec: words.length * WORD_SEC, value: null });
        } else {
            for (const word of part.split(/\s+/).filter((one) => /[\p{L}\p{N}]/u.test(one))) {
                const fromSec = words.length * WORD_SEC;
                words.push({ text: word, fromSec, toSec: fromSec + WORD_SEC, estimated: false, speaker: "A" });
            }
        }
    }

    return { words, known };
}

export const sentenceSet: ProofSet = {
    id: "sentences",
    what: "invented speakers",
    detectors: Object.keys(DETECTORS),
    async shown() {
        return sentences.map(({ id, language, kind, text }, i): Shown => {
            const { words, known } = spokenOf(text);
            const seconds = words.length * WORD_SEC;
            const evidence = gatherEvidence({
                channels: [],
                words,
                turns: [{ speaker: "A", fromSec: 0, toSec: seconds }],
                cuts: [],
            });
            const { readings } = runDetectors([DETECTORS[kind]], evidence, ["speaker:A"]);
            // Whoever repairs a detector reads the mistakes of the first half only. The second half says what it is worth.
            const isKeptBack = i % 2 === 1;
            return {
                detector: kind,
                condition: LANGUAGES[language],
                source: "made",
                person: id,
                material: id,
                seconds,
                isKeptBack,
                known,
                readings,
            };
        });
    },
};
