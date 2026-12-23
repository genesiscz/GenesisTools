import type { Seat } from "../../sound";
import { nameGroups } from "./GroupNaming";

/** An anonymous voice of one recording, as far as a comparison with the voices of other meetings needs it. */
export interface AnonymousVoice {
    readonly meeting: string;
    /** The recording and channel the voice was heard in. Two voices of one are two people. */
    readonly recording: string;
    readonly voice: string;
    readonly seat: Seat;
    /** The encoder of the vector. Vectors of two encoders say nothing about each other. */
    readonly encoder: string;
    readonly vector: readonly number[];
    readonly seconds: number;
}

/**
 * From which confidence two voices are one person, and the speech each of them needs. The confidence is the one that the
 * engine gives a match with a saved voice; 90 % is a cosine of 0.79 (ADR 0128).
 */
export const sharedVoiceRule = Object.freeze({ from: 0.9, minSeconds: 30 });

/** How sure the engine is that two voices are one person, by its own rule for a voice and a saved sample. */
export function voiceLikeness(a: AnonymousVoice, b: AnonymousVoice): number {
    if (a.seat !== b.seat || a.encoder !== b.encoder) {
        return 0;
    }

    const [name] = nameGroups({
        groups: [{ group: a.voice, vector: a.vector, seconds: a.seconds }],
        candidates: [{ person: b.voice, prints: [b.vector] }],
        cohort: [],
    });
    return name?.outcome === "unknown" ? 0 : (name?.confidence ?? 0);
}

/**
 * The groups of voices that are one unknown person, only those with two voices or more. Every voice of a group is near
 * every other one, so a chain of near voices never joins two people. Voices of one recording stay apart, and so do two
 * voices that `apart` names. The nearest voices join first, and the order of the input changes nothing.
 */
export function groupAnonymousVoices<V extends AnonymousVoice>(
    voices: readonly V[],
    options: { apart?: (a: V, b: V) => boolean; from?: number } = {}
): V[][] {
    const { apart, from = sharedVoiceRule.from } = options;
    const nodes = voices.filter(({ seconds }) => seconds >= sharedVoiceRule.minSeconds).sort(byName);
    const near = nodes.map((a, i) =>
        nodes.map((b, j) => {
            if (i === j || (a.meeting === b.meeting && a.recording === b.recording) || apart?.(a, b)) {
                return 0;
            }

            return voiceLikeness(a, b);
        })
    );
    const pairs = near
        .flatMap((row, i) => row.flatMap((score, j) => (i < j && score >= from ? [{ i, j, score }] : [])))
        .sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
    const groupOf = nodes.map((_, i) => [i]);
    for (const { i, j } of pairs) {
        const [one, other] = [groupOf[i]!, groupOf[j]!];
        if (one !== other && one.every((a) => other.every((b) => near[a]![b]! >= from))) {
            const joined = [...one, ...other];
            for (const node of joined) {
                groupOf[node] = joined;
            }
        }
    }

    return [...new Set(groupOf)].filter((group) => group.length > 1).map((group) => group.map((node) => nodes[node]!));
}

function byName(a: AnonymousVoice, b: AnonymousVoice): number {
    return a.meeting.localeCompare(b.meeting) || a.voice.localeCompare(b.voice);
}
