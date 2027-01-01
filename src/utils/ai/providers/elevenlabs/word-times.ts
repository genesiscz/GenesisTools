import type { SpokenWord } from "@genesiscz/utils/ai/types";

export interface CharacterTimes {
    characters: readonly string[];
    character_start_times_seconds: readonly number[];
    character_end_times_seconds: readonly number[];
}

/** The words of a sentence from the times of its letters. A word ends at a space, and its comma belongs to it. */
export function wordsOfCharacters(times: CharacterTimes): SpokenWord[] {
    const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = times;
    const words: SpokenWord[] = [];
    let open: SpokenWord | null = null;

    for (const [index, character] of characters.entries()) {
        const [start, end] = [starts[index], ends[index]];

        if (/^\s*$/.test(character) || start === undefined || end === undefined) {
            open = null;
            continue;
        }

        if (open) {
            open.word += character;
            open.end = end;
        } else {
            open = { word: character, start, end };
            words.push(open);
        }
    }

    return words;
}
