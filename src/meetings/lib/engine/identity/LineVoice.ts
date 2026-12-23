import { farLine, lendsItsName, type MainVoice } from "./MainVoice";

/** How near the sound of one line is to the voices of its track, as cosines of the voice model. */
export interface LineNearness {
    /** To the voice that the grouping gave the line. */
    readonly own: number;
    /** To the nearest other voice of the track. */
    readonly other?: { readonly group: string; readonly cosine: number };
}

export interface LineVoiceLimits {
    /** Under this many seconds a line's own sound says too little. */
    readonly minSec: number;
    /** The model hears no more of a line than this. */
    readonly maxSec: number;
    /**
     * A line that is less near to its voice than this is not that voice's: a noise, or a word of somebody else. The voice
     * still lends it a name as a guess, and the line says nothing of the voice.
     */
    readonly own: number;
    /** From here on a line sounds like the rest of its voice, so it is the one to play in a question about the voice. */
    readonly typical: number;
    /** The line belongs to another voice of the track that is this near, and nearer than its own by `gap`. */
    readonly other: { readonly cosine: number; readonly gap: number; readonly minSec: number };
    /** The line is a saved person's when it is this near, nearer than its own voice by `gap` and than the next person by `lead`. */
    readonly saved: { readonly cosine: number; readonly gap: number; readonly lead: number };
}

export const lineVoiceLimits: LineVoiceLimits = Object.freeze({
    minSec: 1.5,
    maxSec: 10,
    own: farLine.near,
    typical: 0.6,
    other: Object.freeze({ cosine: 0.5, gap: 0.1, minSec: 30 }),
    saved: Object.freeze({ cosine: 0.65, gap: 0.05, lead: 0.1 }),
});

/**
 * Whether a person's name for a line names its voice too. One line of 1.5 seconds that sounded nothing like its voice once
 * gave its name to 52 minutes of another person.
 */
export function provesItsVoice(main: MainVoice, limits: LineVoiceLimits = lineVoiceLimits): boolean {
    return lendsItsName(main) && (main.nearness ?? 1) >= limits.own;
}

/** Whether a line that a question plays stands for its whole voice. A line that nobody measured does not say. */
export function typicalOfItsVoice(main: MainVoice | undefined, limits: LineVoiceLimits = lineVoiceLimits): boolean {
    return (main?.nearness ?? 0) >= limits.typical;
}

/**
 * The voice a line belongs to by its own sound. The grouping hears windows of ten seconds and gives a short turn to a
 * neighbour now and then; the sound of the whole line then lies near another voice. That voice lends the line its name as
 * a guess, and the line counts for neither of the two.
 */
export function voiceByOwnSound(
    main: MainVoice | undefined,
    near: LineNearness,
    seconds: number,
    limits: LineVoiceLimits = lineVoiceLimits
): MainVoice | undefined {
    const { other } = near;
    if (!main || !other || other.cosine < limits.other.cosine || other.cosine - near.own < limits.other.gap) {
        return undefined;
    }

    return { group: other.group, share: 1, seconds, nearness: other.cosine };
}
