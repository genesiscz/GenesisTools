import type { GuessChannel } from "../../speaker-eligibility";
import type { SamplingInterval } from "../sampling/VoiceSampler";

/** The voice group that speaks most of a line, and how much of the line's speech is its own. */
export interface MainVoice {
    readonly group: string;
    /** The group's part of the line's speech, 0 to 1. */
    readonly share: number;
    /** The group's speech in the line, in seconds. */
    readonly seconds: number;
}

/** A main voice that lends its line a name. `channel`: what chose the channel it was heard on, when nothing certain did. */
export interface LentVoice extends MainVoice {
    readonly channel?: GuessChannel;
}

export interface MainVoiceRule {
    /** Under this share the line has no main voice to guess from. */
    readonly share: number;
    /** Under this many seconds the main voice is one short sound. */
    readonly seconds: number;
}

export const mainVoiceRule: MainVoiceRule = Object.freeze({ share: 0.6, seconds: 0.6 });

/**
 * The main voice of a line, from the sampler's intervals. Speech that several voices share is split evenly between
 * them, so nobody owns an overlap. A line without speech has none.
 */
export function mainVoiceOf(
    intervals: readonly Pick<SamplingInterval, "fromSample" | "toSample" | "groups">[],
    sampleRate: number
): MainVoice | undefined {
    const own = new Map<string, number>();
    let speech = 0;
    for (const piece of intervals) {
        const length = piece.toSample - piece.fromSample;
        if (!piece.groups.length) {
            continue;
        }

        speech += length;
        for (const group of piece.groups) {
            own.set(group, (own.get(group) ?? 0) + length / piece.groups.length);
        }
    }

    const [top] = [...own].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
    return top && speech > 0 ? { group: top[0], share: top[1] / speech, seconds: top[1] / sampleRate } : undefined;
}

/**
 * How often each witness chose the right channel for a line whose recorder and sound disagree. On the wrong channel the
 * main voice is another person, or an echo. `energy`: 74 of the 80 lines whose words decide it (ADR 0092). `words`: 107
 * of the 111 lines of three words or more whose sound is clear (ADR 0093).
 */
export const CHANNEL_CONFIDENCE: Readonly<Record<GuessChannel, number>> = Object.freeze({ words: 0.96, energy: 0.92 });

/**
 * The confidence of a line that takes its group's name from its main voice. The rest of the speech is another person
 * or a mistake of the grouping, so half of its share is lost. On 47 ear-named lines of the owner's meetings this
 * claims 94.5 % on average where 45 lines (95.7 %) were right; the plain share claims 89 %, and no loss 100 %.
 */
export function mainVoiceConfidence(group: number, { share, channel }: Pick<LentVoice, "share" | "channel">): number {
    return group * ((1 + share) / 2) * (channel ? CHANNEL_CONFIDENCE[channel] : 1);
}

/** Whether a line's main voice is clear enough to lend the line its group's name as a guess. */
export function lendsItsName(main: MainVoice, rule: MainVoiceRule = mainVoiceRule): boolean {
    return main.share >= rule.share && main.seconds >= rule.seconds;
}
