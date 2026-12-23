import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import type { Presence } from "@genesiscz/utils/transcribe/speakers";
import type { Seat } from "../../../sound";
import type { VoiceGroups } from "../../../voice-names";
import type { PossiblePeople } from "../../words/people";

export interface Span {
    readonly fromSec: number;
    readonly toSec: number;
}

/** One voice of the recording, before anybody has a name. */
export interface FactVoice {
    readonly voice: string;
    readonly seat: Seat;
    readonly seconds: number;
    /** The lines that it speaks alone. */
    readonly lines: readonly number[];
    /** Where it speaks alone, in transcript seconds and in order. */
    readonly speech: readonly Span[];
    /** Enough speech, on enough lines over enough time, to be a person who stayed (`persistent`). */
    readonly lasting: boolean;
}

/** What a meeting itself knows, on one clock and with one name for each person. */
export interface MeetingFacts {
    readonly groups: VoiceGroups;
    readonly voices: readonly FactVoice[];
    readonly transcript: ReadonlyArray<{ readonly speaker: string; readonly text: string }>;
    /** Whom the call window marked as speaking, and who was muted. */
    readonly marks: readonly SpeakingObservation[];
    readonly mutedCarrySec?: number;
    /** When each person was in the call. */
    readonly stays?: readonly Presence[];
    /** Who sits at the microphone as the seats say, undefined for a room account. Absent: nobody said it. */
    readonly room?: ReadonlyArray<string | undefined>;
    readonly people: PossiblePeople;
    /** The one name of a person, or undefined for a room account, a control of the call or this Mac's own voice. */
    readonly personOf: (name: string) => string | undefined;
    /** The person that a label of the transcript stands for. The owner is nobody here (`transcriptPerson`). */
    readonly labelPerson: (label: string) => string | undefined;
    readonly isOwnerLabel: (label: string) => boolean;
    /** The record's renames of the source's labels. */
    readonly labels?: Readonly<Record<string, string>>;
    /** The voices that have a name already. Empty for a witness of the first round (`WitnessRow.after`). */
    readonly named: ReadonlyMap<string, string>;
}

/** What one witness says of one voice. */
export interface Testimony {
    readonly voice: string;
    readonly person: string;
    /** `is-not` never names anybody: it takes a name away. */
    readonly says: "is" | "is-not";
    /** How much of the meeting stands behind it, for the sentence that a person reads. */
    readonly seconds?: number;
    /** 0 to 1, from a witness that measures each voice. Absent: the measured share of the witness itself. */
    readonly confidence?: number;
}

export interface VoiceWitness {
    testify(facts: MeetingFacts): Testimony[];
}
