import { readFileSync, statSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { foldWord } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { z } from "zod";
import { readJsonFile } from "./json-file";
import { streamerPath } from "./paths";
import { asWritten, bare } from "./said-pairs";

/**
 * "He says kvér, not quér": what a person or an agent corrected for one streamer. It is used on the transcripts that
 * come after it was learned, and words() says so. A form that is a word of the dictionary is replaced only when somebody
 * asked for that with `always`.
 */

export const heardWordSchema = z.object({
    wrong: z.string(),
    right: z.string(),
    times: z.number().int().positive(),
    /** Asked for with { always: true }. */
    always: z.boolean(),
    /** When it was first learned: transcripts written after it use it. */
    at: z.string(),
});
export type HeardWord = z.infer<typeof heardWordSchema>;

/** The list in a streamer's memory file (streamer-memory.ts), read without the rest of it. */
const listSchema = z.object({ heard: z.array(heardWordSchema).default([]) });

/** So many corrections of the same pair, without `always`. */
const TIMES_TO_USE = 2;
/** macOS ships an English list only. There is no Czech or Slovak one to ask. */
const DICTIONARY = "/usr/share/dict/words";

/** By path; null where there is none to read. */
const english = new Map<string, ReadonlySet<string> | null>();

/** True too where there is no dictionary: a word that cannot be looked up is not replaced without `always`. */
function mayBeEnglish(word: string, dictionary: string): boolean {
    let words = english.get(dictionary);

    if (words === undefined) {
        try {
            words = new Set(readFileSync(dictionary, "utf8").toLowerCase().split("\n"));
        } catch (error) {
            logger.debug({ error, dictionary }, "[clips] no dictionary of English words here");
            words = null;
        }

        english.set(dictionary, words);
    }

    return words === null || words.has(word);
}

/** The entries that apply to a transcript: learned before it was written. */
export function heardListFor(streamer: string | null, transcript: string, dictionary = DICTIONARY): HeardWord[] {
    const known = streamer ? (readJsonFile(streamerPath(streamer), listSchema)?.heard ?? []) : [];

    if (known.length === 0) {
        return [];
    }

    const written = statSync(transcript, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    return known.filter(
        (item) =>
            written > Date.parse(item.at) &&
            (item.always || (item.times >= TIMES_TO_USE && !mayBeEnglish(foldWord(item.wrong), dictionary)))
    );
}

export function listedForm(list: readonly HeardWord[], token: string): string {
    const word = bare(token);
    const found = word ? list.find((item) => foldWord(item.wrong) === foldWord(word)) : undefined;
    return found ? token.replace(word, () => asWritten(found.right, word)) : token;
}
