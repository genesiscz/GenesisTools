import type { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { AttributionMode } from "../engine/evidence/attribution";
import type { GroupBand } from "../engine/identity/GroupNaming";
import type { LearningSupport } from "../engine/learning/profile-view";
import type { VoiceFinding } from "../engine/words/finding";
import type { MeetingSound, Seat, TrackKind } from "../sound";
import type { GuessChannel } from "../speaker-eligibility";
import type { CutPlacement } from "../voice-turns";

export const SPEAKER_LABELER_IDS = ["seat", "voice"] as const;
export type SpeakerLabelerId = (typeof SPEAKER_LABELER_IDS)[number];

/** Before the id of a "voice" that is only a label of the source. No run hears such a voice. */
export const LABEL_VOICE = "source:";

/**
 * The voice agrees with a seat label: the line, scored against the seat person's saved samples only, passes the voice
 * gate for that person. It is shown beside the seat's name and never changes the seat's confidence.
 */
export interface VoiceSupport {
    person: string;
    /** Cosine of the line against the person's saved samples (0 to 1). Not a probability. */
    score: number;
    next?: { person: string; score: number };
    /** The saved samples on the line's seat and track that the score compared with. */
    samples: number;
}

export interface LineLabel {
    labeler: SpeakerLabelerId;
    index: number;
    seat: Seat;
    person?: string;
    score?: number;
    /** Group naming: how the owner reads `score` (`sure` from 80 %, else `check`); the number stays as it is. */
    band?: GroupBand;
    /** Group naming: the anonymous voice group whose name this line takes. One question can decide all its lines. */
    voiceGroup?: string;
    /**
     * Group naming: the line has no voice group of its own, and `voiceGroup` speaks this share of its speech. The
     * guess is shown and asks nothing: an answer about the group does not decide a line two people may share.
     */
    mainVoice?: number;
    /** What the name of the whole voice is worth. `score` is what it is worth on this line (`mainVoiceConfidence`). */
    voiceConfidence?: number;
    /** The line's own sound named it, against its voice: how near it is to the person's saved samples (`savedLines`). */
    ownSound?: number;
    /** The recorder's times and the sound disagree about the line's channel: this chose where it was heard. */
    channel?: GuessChannel;
    /** Group naming: the name comes from lines of this meeting that a person named, not from saved samples. */
    groupBasis?: "answered";
    /** Group naming with the words witness: what the sound and the words say about the voice of this line. */
    witnesses?: VoiceFinding;
    /** Whom a person took off the voice of this line: no other finding may give the line to them. */
    refused?: readonly string[];
    /** Somebody answered against `person`, about a line that does not sound like the voice. Nothing makes it surer. */
    contested?: boolean;
    /**
     * Group naming of a line heard as several voices: the person of each piece, from the word it starts at, named by
     * the voice group of its turn. `person` joins the voices (`VOICE_JOIN`); the line is a guess, never applied.
     */
    turns?: {
        segments: Array<{ fromWord: number; person: string; score: number }>;
        placement: CutPlacement;
    };
    reviewOnly?: boolean;
    /** Distance below the voice match threshold for the closest enrolled seat-mate. */
    margin?: number;
    next?: { person: string; score: number };
    /** A seat label of one person can carry the voice's agreement (`speakerLabels.voice.supportOnSeatLines`). */
    voiceSupport?: VoiceSupport;
    /** The voice comparison behind this proposal, never a seat or a direct answer. */
    learning?: LearningSupport;
    reason:
        | "named"
        | "exclusion"
        | "exclusion-not-one-voice"
        | "exclusion-too-few-lines"
        | "below-gate"
        | "no-rival-sample"
        | "unsampled-present"
        | "few-samples"
        | "not-the-seat-person"
        | "no-voice"
        | "seat-of-one"
        | "seat-shared"
        | "seat-unknown";
}

export interface LabelContext {
    attributionMode?: AttributionMode;
    lines: readonly {
        index: number;
        fromSec: number;
        toSec: number;
        seat: Seat;
        /** Cut the voice from this track, and from no other one, when a proof names it. */
        track?: TrackKind;
        energyMic?: number;
        /** The name the source wrote on the line. */
        sourceLabel?: string;
        eligible?: string[];
        /** Who may have spoken a line whose channel is not certain. Only a guess from its main voice reads this. */
        guessEligible?: string[];
        rosterOnly?: boolean;
    }[];
    /** People who attended, with the seat each holds in this meeting and the time they were there. */
    attended: readonly { person: string; seat: Seat | undefined; fromSec: number; toSec: number }[];
    /** A caller-supplied track selection. The voice labeler opens the meeting's sound on demand otherwise. */
    sound?: MeetingSound;
    /** Independent, single-speaker lines for this voice pass, keyed by source transcript index. */
    certain?: ReadonlyMap<number, string>;
    /**
     * The lines a person named in this meeting (an assignment, an answer, a confirmation by hand), keyed by source
     * transcript index. Unlike `certain` it holds no line that only a rule names, and it keeps a line whose audio is no
     * training material: the answer is still who spoke.
     */
    answered?: ReadonlyMap<number, string>;
    /** Sole occupancy is provisional if the project voice vetoes the seat owner. */
    seatOnlySeeds?: ReadonlySet<number>;
    /** Lines the seat labeler gave to the only person at their seat, keyed by source transcript index. */
    seatOwners?: ReadonlyMap<number, string>;
    applyAbove?: number;
    /**
     * Remote people the call's speaking indicator never shows speaking in this meeting, while it shows another remote
     * person speaking. Unset or empty: the indicator says nothing about who did not speak.
     */
    neverShownSpeaking?: readonly string[];
    /**
     * The name a person stands under in `lines[].eligible`. A labeler maps every name it brings from elsewhere (a
     * voice owner, an answer, a stay) through it before it compares that name with a candidate.
     */
    personName?: (name: string) => string;
    project: string | undefined;
}

export interface SpeakerLabeler {
    readonly id: SpeakerLabelerId;
    readonly rule: MeetingRule;
    propose(context: LabelContext): Promise<LineLabel[]>;
}
