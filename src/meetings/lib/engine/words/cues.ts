import { speakerGender } from "@genesiscz/utils/transcribe/languages/cs-gender";
import { NameListener } from "@genesiscz/utils/transcribe/languages/cs-names";
import type { WordsInput, WordsLine } from "./types";

/** A name in a line of `voice`. */
export interface NameCue {
    readonly line: number;
    readonly voice: string;
    /** The name is in the form that addresses somebody, not in one that speaks of them. */
    readonly call: boolean;
    /** The positions in the list of people that the name can mean. */
    readonly bearers: readonly number[];
    /** The other voice that speaks next, when it does so soon. */
    readonly next?: string;
}

export interface GenderCue {
    readonly line: number;
    readonly voice: string;
    readonly female: number;
    readonly male: number;
}

export interface WordCues {
    readonly names: readonly NameCue[];
    readonly genders: readonly GenderCue[];
}

/** An answer comes within this many lines, or it is not an answer. */
const ANSWER_LINES = 4;

function nextVoice(lines: readonly WordsLine[], from: number): string | undefined {
    const voice = lines[from]!.voice;
    return lines
        .slice(from + 1, from + 1 + ANSWER_LINES)
        .find((line) => line.voice !== undefined && line.voice !== voice)?.voice;
}

/** Everything the words say about who speaks, before any choice of a person. */
export function wordCues(input: WordsInput): WordCues {
    const listener = new NameListener(input.people.map((person) => person.name));
    const names: NameCue[] = [];
    const genders: GenderCue[] = [];
    for (const [index, { line, voice, text }] of input.lines.entries()) {
        if (voice === undefined) {
            continue;
        }

        for (const { use, bearers } of listener.hear(text)) {
            names.push({ line, voice, call: use === "call", bearers, next: nextVoice(input.lines, index) });
        }

        const spoken = speakerGender(text);
        if (spoken.female > 0 || spoken.male > 0) {
            genders.push({ line, voice, ...spoken });
        }
    }

    return { names, genders };
}
