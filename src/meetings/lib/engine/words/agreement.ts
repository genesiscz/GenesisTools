import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { GroupName } from "../identity/GroupNaming";
import type { WordsName } from "./types";

/** What the sound and the words together say about one voice. */
export const AGREEMENTS = ["agreed", "voice-only", "words-only", "conflict", "neither"] as const;
export type Agreement = (typeof AGREEMENTS)[number];

export interface JoinedName {
    readonly voice: string;
    readonly person?: string;
    readonly agreement: Agreement;
    /** 0 to 1, shown as a percentage. */
    readonly confidence: number;
}

/** The share of ear-named lines that were right where both agreed (ADR 0088). No agreement claims more. */
export const AGREED_MOST = 0.97;
/** The words alone never claim more than this: 18 of 24 ear-named lines of such voices were right (ADR 0088). */
export const WORDS_MOST = 0.75;

/** The sound's own name: a person, matched or left over. A group that resembles nobody names nobody. */
export function soundName(name: GroupName | undefined): (GroupName & { person: string }) | undefined {
    return name?.person !== undefined && name.outcome !== "unknown" ? { ...name, person: name.person } : undefined;
}

/** The words hold the name without the owner's microphone, which the sound has already used. */
function independent(words: WordsName): boolean {
    return words.reasons.some((reason) => reason.rule !== "owner-microphone");
}

/** Names no print stands behind: the only person left, or the only voice at the owner's microphone or at the one seat. */
const UNMATCHED: ReadonlySet<GroupName["basis"]> = new Set(["elimination", "channel", "alone", "owner-label"]);

/** The owner's own voice at the owner's own microphone: a match with confirmed samples needs no words. */
function ownerMatched(sound: GroupName, words: WordsName): boolean {
    return (
        words.reasons.some((reason) => reason.rule === "owner-microphone") &&
        !UNMATCHED.has(sound.basis) &&
        sound.person !== undefined &&
        words.person !== undefined &&
        sameName(sound.person, words.person)
    );
}

function joinOne(sound: ReturnType<typeof soundName>, words: WordsName | undefined): Omit<JoinedName, "voice"> {
    const owner = sound && words && ownerMatched(sound, words);
    const said =
        words?.person !== undefined && (independent(words) || !sound)
            ? { person: words.person, confidence: words.confidence }
            : undefined;
    if (!sound) {
        return said
            ? { ...said, confidence: Math.min(WORDS_MOST, said.confidence), agreement: "words-only" }
            : { agreement: "neither", confidence: 0 };
    }

    if (owner || (said && sameName(sound.person, said.person))) {
        const other = said?.confidence ?? words?.confidence ?? 0;
        const together = 1 - (1 - sound.confidence) * (1 - other);
        return { person: sound.person, agreement: "agreed", confidence: Math.min(AGREED_MOST, together) };
    }

    // A person named lines of this voice in this meeting: their word outranks what the words suggest.
    if (!said || sound.basis === "answered") {
        return { person: sound.person, agreement: "voice-only", confidence: sound.confidence };
    }

    // One of the two is wrong: each share counts only where the other one fails.
    const first = sound.confidence * (1 - said.confidence);
    const second = said.confidence * (1 - sound.confidence);
    const sum = first + second;
    const winner = first >= second ? { person: sound.person, share: first } : { person: said.person, share: second };
    return { person: winner.person, agreement: "conflict", confidence: sum > 0 ? winner.share / sum : 0.5 };
}

/** Joins the two witnesses of each voice. Both name the whole voice, never a line, and the result is only a guess. */
export function joinWitnesses(voice: readonly GroupName[], words: readonly WordsName[]): JoinedName[] {
    const sound = new Map(voice.map((name) => [name.group, soundName(name)]));
    const said = new Map(words.map((name) => [name.voice, name]));
    return [...new Set([...sound.keys(), ...said.keys()])].map((id) => ({
        voice: id,
        ...joinOne(sound.get(id), said.get(id)),
    }));
}
