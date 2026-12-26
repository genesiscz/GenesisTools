import type { CalendarPerson } from "@genesiscz/utils/meetings/calendar-entry";
import type { LineShift } from "@genesiscz/utils/transcribe/line-places";
import type { Participant, TranscriptEntry } from "@genesiscz/utils/transcribe/types";

/** Which source answered: the app's data on this Mac, an export imported from another Mac, or the MCP. */
export type SourceName = "local" | "imported" | "mcp";
/** What `--source` asks for. `local` covers the imported exports too: both are on this Mac. */
export type SourceChoice = "local" | "mcp" | "auto";

export interface Folder {
    id: string;
    name: string;
}

export interface MeetingSummary {
    id: string;
    title: string;
    start: string;
    end?: string;
    modifiedAt?: string;
    hasTranscript: boolean;
    shareLink?: string;
    folders: Folder[];
    excerpt?: string;
    /** In a list: the meeting is an export imported from another Mac (`meetings import`). */
    imported?: true;
}

export interface Meeting extends MeetingSummary {
    summary: string;
    notes: string;
    participants: Participant[];
    transcript: TranscriptEntry[];
    /** True when a speaker rename exists on this Mac but the app has not sent it to the server yet. */
    speakerRenamePending?: boolean;
    /** Set when the app's refined transcript stops before the recording does; the rest is unrefined live text. */
    transcriptGap?: TranscriptGap;
    /** The refined lines that the app wrote on the clock of a sound file with lost sound, and that moved back. */
    lineShifts?: LineShift[];
    /**
     * True while the app has only its live lines, or has recorded more since it last refined them. Once it is done it
     * replaces them: another number of lines, and speakers where the live lines name only the channel.
     */
    transcriptDraft?: boolean;
}

export interface TranscriptGap {
    refinedUntilSec: number;
    liveUntilSec: number;
    appendedLines: number;
}

export interface Sourced<T> {
    source: SourceName;
    data: T;
    /** Why the other source did not answer, or where the two disagree. */
    notes: string[];
}

export interface ScratchpadNote {
    id: string;
    title: string;
    modifiedAt: string;
    content?: string;
    excerpt?: string;
}

export interface CalendarEvent {
    id: string;
    title: string;
    start: string;
    end: string;
    conferenceUrl?: string;
    attendees: string[];
    /** The attendees with their emails where the calendar gives them. */
    people?: CalendarPerson[];
}
