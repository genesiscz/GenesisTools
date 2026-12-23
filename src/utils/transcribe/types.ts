/** A person in a transcript. `speakerId` links them to the source's diarization number. */
export interface Participant {
    /** The diarization speaker number, when this person was assigned to one. */
    speakerId?: number;
    name: string;
    origin?: string;
    isSelf?: boolean;
}

/**
 * Who stands behind the name a corrected line shows: a person (`direct`), an agent, a decision made before decisions
 * kept their actor (`derived`), the engine's own rules (`automatic`), or only the source's label (`provider`).
 */
export type NameAuthority = "direct" | "agent" | "derived" | "automatic" | "provider";

/** One line of a transcript, whatever source recorded it. */
export interface TranscriptEntry {
    id?: string;
    /** Seconds from the start of the recording, when the source records it. */
    startSec?: number;
    /**
     * Where the line ends, when the recording stops after it: the last line of one recording of a joined meeting, so its
     * end is not the next recording's first line (`TranscriptLines.end`). Absent everywhere else.
     */
    endSec?: number;
    /**
     * The part of the line in which its source heard words, set where a clip is cut (`withSpokenParts`). The line itself
     * lasts until the next one starts, with the pause in between.
     */
    spoken?: { fromSec: number; toSec: number };
    /** The source meeting the line comes from, on a joined meeting of several (its voice line key names it). */
    sourceMeetingId?: string;
    /** Accepted acoustic word timings, when supplied by the bounded local timing cache. */
    words?: Array<{ range: { location: number; length: number }; startSec: number; endSec: number; sourceId: string }>;
    speakerId?: number;
    speaker: string;
    text: string;
    confidence?: number;
    suggestedSpeaker?: string;
    nameSource?: "voice";
    nameScore?: number;
    /** Original source entry index when corrected/segmented entries carry per-line voice evidence. */
    sourceIndex?: number;
    questioned?: boolean;
    /** A display threshold alone cannot turn this evidence into a supported name. */
    speakerReviewOnly?: boolean;
    /** The anonymous voice an open guess names the line by; the reader of the record says why (`voiceReports`). */
    voiceGroup?: string;
    guess?: boolean;
    band?: "confirmed" | "applied" | "guess" | "open";
    /** Set on a corrected line that shows a plain name; absent on a guess, a mark and an anonymous label. */
    authority?: NameAuthority;
    /**
     * The open speaker question on this line, for a reader that draws it (the Meetings window): the source label it is
     * about and the answers on offer. `speaker` keeps the export's mark (`[unclear: "<label>"; 1) … 2) …]`).
     */
    unclear?: { label: string; readings: string[] };
    /** The voices a confirmed answer heard together on this line; `speaker` keeps the export's mark. */
    voices?: string[];
    /** A person said that several people speak on this line, and nobody named them. */
    several?: true;
}
