import type { EvidenceSegment, SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import type { LineShift } from "@genesiscz/utils/transcribe/line-places";
import type { Participant, TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { CalendarLookup } from "./calendar-entry";
import type { ChannelLayout } from "./energy";
import type { MeetingCalendar, MeetingParticipant } from "./record";
import type { SegmentClockShift } from "./segment-clock";

/** The sources a meeting's transcript can come from. A new source is one entry here and one implementation. */
export const MEETING_SOURCE_IDS = ["wisprflow", "recorder"] as const;
export type MeetingSourceId = (typeof MEETING_SOURCE_IDS)[number];

/** What a source can tell about a meeting. `words` are the transcript lines, and one source owns them. */
export const SOURCE_FACTS = ["words", "channels", "speaking", "participants", "sound", "live"] as const;
export type SourceFact = (typeof SOURCE_FACTS)[number];

/** A stretch of the transcript clock. */
export interface EvidenceSpan {
    fromSec: number;
    toSec: number;
}

/** What a source knows about one of its meetings, in the shape every meeting command reads. */
export interface SourceMeeting {
    sourceMeetingId: string;
    title: string;
    start: string;
    end?: string;
    participants: MeetingParticipant[];
    observations?: SpeakingObservation[];
    /** The diarized speakers with their number and who named them (platform, llm, self). */
    speakers: Participant[];
    transcript: TranscriptEntry[];
    /**
     * Set while the source still works on the transcript: it replaces these lines, with another count and other
     * speakers, when it is done. Nothing should be planned on a draft that can wait.
     */
    draft?: true;
    /** The source wrote these lines on the clock of a sound file with lost sound; `transcript` has them moved back. */
    lineShifts?: LineShift[];
    /**
     * The same, not done yet: the record's own copy, and with it every saved item, still has the old times, so
     * `transcript` has them too until the next finish moves both (`line-repair.ts`).
     */
    heldLineShifts?: LineShift[];
    /** The calendar event the source links the meeting to, when it has one. */
    calendar?: MeetingCalendar;
    /** Words that help a project match: the source's folders, for example. */
    folders: string[];
    /** The source's own Markdown summary, with its action items and decisions (`summaryPoints`). */
    summary?: string;
    /**
     * Set when someone else recorded the meeting (an export imported from another Mac): `self` in `participants` is the
     * person at that microphone. Absent when the user recorded it.
     */
    recordedBy?: { owner: false; person?: string };
}

/** How far a read may go. */
export interface SourceReadOptions {
    /**
     * False: answer only from what is on this Mac (the app's own data, an imported export), never a remote service. A
     * record that keeps its own copy reads this way, so a plain read never dials a server or asks for the vault key;
     * `new`, `link` and a refresh read with the default (true).
     */
    remote?: boolean;
}

/** A word the source was taught to spell, for `dictionary suggest`. */
export interface DictionaryCandidate {
    value: string;
    replacement?: string;
}

/** Where a recording's transcript clock starts, so a screen frame's wall time maps to a transcript second. */
export interface RecordingClock {
    /** Wall time of transcript second 0. */
    startedAt: string;
}

/** Raw speaker evidence a source keeps beside its transcript. Times are on the transcript clock. */
export interface MeetingEvidence {
    /** The recording user's name, as the source knows it. */
    selfName?: string;
    /** The call platform, in the source's own words (Wispr: `teams`, `google_meet`); `MeetingPlatform.sourceNames` maps it. */
    platform?: string;
    segments: EvidenceSegment[];
    /** Where the opened meeting moved `segments` back to the clock of the sound. Absent when the clock is right. */
    segmentShifts?: SegmentClockShift[];
    speaking: SpeakingObservation[];
    /** Applied by the opened meeting when its rules read the source observations. */
    mutedCarrySec?: number;
    participants?: MeetingParticipant[];
    /** Words recognized per channel: the user's share of the speech. */
    tokens?: { mic: number; system: number };
    /** The audio setup, as the source recorded it. */
    devices?: Record<string, unknown>;
    /** The meeting's audio, for playing a moment back before confirming a voice. */
    audioPath?: string;
    /**
     * Where the call was recorded, but `audioPath` has none of its sound (a damaged, cut or lost file, a muted call). The
     * microphone may hold the call from the loudspeakers there, so its share of the sound proves nobody.
     */
    callLost?: EvidenceSpan[];
    /** The files the evidence came from, with their sizes, for a doctor view. */
    files: Array<{ name: string; bytes: number }>;
    /**
     * Where the source listened, per fact. Silence inside a span is a fact; outside it nothing is known. Absent: the
     * source covers the whole meeting (Wispr Flow today).
     */
    coverage?: { channels?: EvidenceSpan[]; speaking?: EvidenceSpan[] };
    /** Which source gave which part, when more than one did. Absent with one source, so its bytes stay the same. */
    origins?: Partial<
        Record<"channels" | "speaking" | "participants", Array<EvidenceSpan & { source: MeetingSourceId }>>
    >;
}

/** A recording the source is making right now. */
export interface LiveRecording {
    sourceMeetingId: string;
    title: string;
    startedAt: string;
    /** When the source last wrote to it; a recording silent for long has stopped. */
    liveChangedAt: string;
    /**
     * The source does not see it in this look, and that is no proof of its end: it ended when it stays unseen for this
     * long. Absent: the source sees it now.
     */
    unseen?: { endsAfterMs: number };
}

/**
 * One transcript source. Every member is required: a source that cannot answer says so in its implementation
 * (returns null or an empty list, with the reason in a comment).
 */
export interface TranscriptSource {
    readonly id: MeetingSourceId;
    /** The facts this source can give at all. A meeting may still lack one (null, or an empty list). */
    readonly facts: readonly SourceFact[];
    /** Physical order, if the source's stereo encoder specifies one. Also applies to preserved copies of its audio. */
    readonly sourceLayout?: Exclude<ChannelLayout, "unknown">;
    /** A short name for messages. */
    readonly label: string;
    /** The source's meeting with its transcript. Throws when it does not exist. */
    load(sourceMeetingId: string, options?: SourceReadOptions): Promise<SourceMeeting>;
    /**
     * A token that changes whenever what `load` and `recordingClock` return for this meeting can change, read without
     * the transcript. Null when the source cannot tell (a meeting it would ask a remote service for): the caller then
     * reads the meeting again.
     */
    revision(sourceMeetingId: string): Promise<string | null>;
    /** The block this source writes under `meeting.sources.<id>`. Only this source reads it. */
    describe(meeting: SourceMeeting): Record<string, unknown>;
    /** The source's own word list. */
    dictionary(): Promise<DictionaryCandidate[]>;
    /** Where the source's transcript clock starts for this meeting; null when the source has no times. */
    recordingClock(sourceMeetingId: string, options?: SourceReadOptions): Promise<RecordingClock | null>;
    /** Speaker evidence beside the transcript (channels, the platform's speaking indicator); null when it keeps none. */
    evidence(sourceMeetingId: string): Promise<MeetingEvidence | null>;
    /** A recording running now, for the autostart; null when none is. */
    liveRecording(): Promise<LiveRecording | null>;
    /**
     * The calendar the source keeps beside its meetings (Wispr Flow syncs the owner's calendars, with emails), for
     * entries that start in the range. A source that cannot read one answers `ok: false` with the reason.
     */
    calendarEntries(range: { from: Date; to: Date }): Promise<CalendarLookup>;
    /** Every folder the source has; null when the source keeps no folders on this Mac. */
    folders(): Promise<string[] | null>;
    /**
     * The source's meetings that started in `range`, newest first, without their transcripts (a window offers them to
     * link to a record); null when the source keeps no list on this Mac.
     */
    meetingsBetween(range: { from: Date; to: Date }): Promise<SourceMeetingSummary[] | null>;
    /** The folders one meeting is in now; null when the source cannot tell. */
    meetingFolders(sourceMeetingId: string): Promise<string[] | null>;
    /**
     * Whether this code can put a meeting into a folder. No source can yet, so it says why and what the owner does by
     * hand. A source that can will add `supported: true` and a write member here.
     */
    readonly folderWrite: FolderWriteSupport;
}

/** One meeting of a source as a list shows it: no transcript. */
export interface SourceMeetingSummary {
    sourceMeetingId: string;
    title: string;
    start: string;
    end?: string;
    hasTranscript: boolean;
    /** Somebody else recorded it on another Mac: a person may link it, but no recording of this Mac waits for it. */
    imported?: true;
}

/** A source's folder write capability: none yet, with the evidence and the step the owner takes instead. */
export interface FolderWriteSupport {
    supported: false;
    reason: string;
    manualStep: string;
}

export interface LocalAudioFile {
    sourceMeetingId: string;
    path: string;
}

export interface LocalAudioMeeting {
    sourceMeetingId: string;
    title: string;
    start: string;
    end?: string;
}

/** Local-only provider access. None of these members may load transcripts, evidence or a remote service. */
export interface LocalSourceAudio {
    readonly id: MeetingSourceId;
    files(): Promise<LocalAudioFile[]>;
    legacyFiles(meetingsRoot: string): Promise<LocalAudioFile[]>;
    /** One meeting's metadata by its id, a single-row read; null when the provider does not know it or is absent. */
    load(sourceMeetingId: string): Promise<SourceMeeting | null>;
}
