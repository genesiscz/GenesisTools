import type { GuessChannel } from "../../speaker-eligibility";
import type { SamplingInterval } from "../sampling/VoiceSampler";

/** The voice group that speaks most of a line, and how much of the line's speech is its own. */
export interface MainVoice {
    readonly group: string;
    /** The group's part of the line's speech, 0 to 1. */
    readonly share: number;
    /** The group's speech in the line, in seconds. */
    readonly seconds: number;
    /** How near the sound of the whole line is to the group's voice, as a cosine. Absent on a line that is too short. */
    readonly nearness?: number;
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

export interface LineVoiceRule {
    /** The power of the main voice's share. The rest of the speech is another person, or a mistake of the grouping. */
    readonly share: number;
    /** A voice that speaks this long keeps 63 % of its confidence, one of three times as long 95 %. */
    readonly seconds: number;
}

/**
 * Fitted on 194 guesses of seven meetings that a person judged by ear (ADR 0121). A line of several people counts as
 * wrong. Without the lines of any one meeting the fit gives 1.0 to 1.8 and 0.60 to 0.75 s.
 */
export const lineVoiceRule: LineVoiceRule = Object.freeze({ share: 1.4, seconds: 0.65 });

/**
 * A line that sounds less like its voice than `near` is worth `most` at the most, however long it is. Of the ear-named
 * lines under it 5 of 9 were the voice's person, and 5 of 15 with the lines of several people (ADR 0129).
 */
export const farLine = Object.freeze({ near: 0.4, most: 0.6 });

/**
 * The confidence of a line that takes the name of its voice: what the voice's name is worth, less for every other
 * voice in the line, less for a short sound, and never much for a line that does not sound like the voice. It is the one
 * place that does this. The seconds of the second voice and of the overlap add nothing to the share, so they are not in it.
 */
export function mainVoiceConfidence(
    group: number,
    { share, seconds, channel, nearness = 1 }: Pick<LentVoice, "share" | "seconds" | "channel" | "nearness">,
    rule: LineVoiceRule = lineVoiceRule
): number {
    const worth =
        group *
        share ** rule.share *
        (1 - Math.exp(-seconds / rule.seconds)) *
        (channel ? CHANNEL_CONFIDENCE[channel] : 1);
    return nearness < farLine.near ? Math.min(farLine.most, worth) : worth;
}

/** Whether a line's main voice is clear enough to lend the line its group's name as a guess. */
export function lendsItsName(main: MainVoice, rule: MainVoiceRule = mainVoiceRule): boolean {
    return main.share >= rule.share && main.seconds >= rule.seconds;
}
