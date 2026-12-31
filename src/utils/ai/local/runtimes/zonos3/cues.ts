import { HELD_IDS, type HeldCue, type Strength } from "../../../cues/catalog";
import type { Manner } from "../../../cues/read";

type Doses = Readonly<Record<Strength, number>>;
const doses = (slightly: number, plain: number, very: number): Doses => ({ slightly, plain, very });

interface Dose {
    /** Controls of `steer.gguf`, by the name that the program gives them. */
    controls: Readonly<Record<string, Doses>>;
    /** How long the same words take, against without the cue. A take of another length is made again. */
    length: Doses;
    /** Every take comes back at one loudness, so a whisper is made quieter afterwards. */
    levelDb?: Doses;
}

/**
 * Measured on 2026-12-31 with 276 takes of one Czech sentence of 139 letters, by a voice of each kind: the length, the
 * pitch, how much of it is voiced, and how near it stays to the fingerprint of its person. A dose stands on or between two
 * measured ones, and there a voice stays itself. Beyond them it shouts (happy 3, scared 4.5), runs away (dominance 4 made 132 s out of 12) or is somebody else
 * (whisper above 2).
 */
const DOSES: Readonly<Record<HeldCue, Dose>> = {
    slow: { controls: { "delivery.tempo": doses(-0.6, -1, -1.2) }, length: doses(1.3, 1.5, 1.7) },
    fast: { controls: { "delivery.tempo": doses(0.6, 1, 1.5) }, length: doses(0.8, 0.75, 0.7) },
    whisper: {
        controls: { "delivery.whisper": doses(1.2, 1.7, 2) },
        length: doses(1.1, 1.2, 1.25),
        levelDb: doses(-3, -6, -8),
    },
    loud: { controls: { "delivery.loud": doses(1, 1.5, 2) }, length: doses(1, 1, 1), levelDb: doses(1, 2, 3) },
    happy: { controls: { "emotions.happy": doses(1.2, 1.7, 2.1) }, length: doses(1.05, 1.1, 1.1) },
    excited: {
        controls: { "mood.valence": doses(1, 1.6, 2.1), "mood.arousal": doses(1, 1.6, 2.1) },
        length: doses(0.9, 0.85, 0.8),
    },
    sad: { controls: { "emotions.sad": doses(2, 3, 3.8) }, length: doses(1.15, 1.3, 1.45) },
    angry: { controls: { "emotions.angry": doses(0.8, 1.3, 1.7) }, length: doses(1, 1, 1) },
    serious: { controls: { "mood.dominance": doses(1, 1.5, 2.1) }, length: doses(1.2, 1.3, 1.5) },
    calm: { controls: { "emotions.serene": doses(1.5, 2.5, 3.2) }, length: doses(1.15, 1.25, 1.4) },
    scared: { controls: { "emotions.scared": doses(2, 3, 3.8) }, length: doses(0.95, 0.9, 0.9) },
    surprised: { controls: { "emotions.surprised": doses(0.8, 1.3, 1.7) }, length: doses(1.05, 1.1, 1.1) },
    unsure: { controls: { "emotions.confused": doses(0.6, 1, 1.4) }, length: doses(1.1, 1.15, 1.2) },
    casual: { controls: { "delivery.conversational": doses(1.5, 2.5, 3.5) }, length: doses(1.1, 1.15, 1.2) },
};

/**
 * No stress on a word. In 96 takes the control for it (`emphasis_nv_nodur.emphasis`, 3 to 10) moved a Czech word by less than
 * a semitone and by 2 dB at most, and not more with a higher dose. A word in capitals sounded like its spelled letters in
 * 8 of 24.
 */
export const ZONOS3_CUES = HELD_IDS;

/** What the program is asked for one stretch, beside its words and its voice. */
export interface Zonos3Delivery {
    controls: Record<string, number>;
    /** How long it takes, against the same words without cues. */
    length: number;
    levelDb: number;
    /** The end of a whisper fades so little that a whole take looks like one that was cut. */
    endsSoftly: boolean;
}

/** Null: the voice speaks as it does by itself, and then nothing of this is needed. */
export function deliveryOf(manner: Manner): Zonos3Delivery | null {
    const held = Object.values(manner);

    if (held.length === 0) {
        return null;
    }

    const delivery: Zonos3Delivery = {
        controls: {},
        length: 1,
        levelDb: 0,
        endsSoftly: manner.volume?.cue === "whisper",
    };

    for (const { cue, strength } of held) {
        const { controls, length, levelDb } = DOSES[cue];

        for (const [name, dose] of Object.entries(controls)) {
            delivery.controls[name] = (delivery.controls[name] ?? 0) + dose[strength];
        }

        delivery.length *= length[strength];
        delivery.levelDb += levelDb?.[strength] ?? 0;
    }

    return delivery;
}
