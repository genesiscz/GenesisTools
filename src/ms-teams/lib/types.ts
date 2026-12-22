export type ConversationType = "meeting" | "chat" | "space" | "topic" | "other";

export interface Person {
    mri: string;
    displayName: string;
    email: string | null;
}

export interface Attachment {
    name: string;
    mimeHint: string | null;
    url: string | null;
    itemId: string | null;
    localPath: string | null;
}

export interface Reaction {
    emotion: string;
    count: number;
}

export interface Mention {
    id: string;
    name: string;
}

export interface ExportedMessage {
    id: string;
    sequenceId: number | null;
    time: string;
    from: Person;
    isFromMe: boolean;
    messageType: string;
    text: string;
    html: string | null;
    replyToId: string | null;
    replyTo: { id: string; from: string; excerpt: string } | null;
    reactions: Reaction[];
    mentions: Mention[];
    links: string[];
    attachments: Attachment[];
    call: { state: string; durationSec?: number } | null;
    system: string | null;
    deletedAt: string | null;
}

export interface ThreadExport {
    conversation: {
        id: string;
        type: ConversationType;
        title: string;
        topic: string | null;
        members: Person[];
        cachedFrom: string | null;
        cachedTo: string | null;
        messageCount: number;
        /** Messages the Teams client cache no longer holds, kept from earlier syncs. */
        retainedCount: number;
        completenessNote: string;
    };
    messages: ExportedMessage[];
}

export interface ConversationRow {
    id: string;
    type: ConversationType;
    title: string;
    topic: string | null;
    membersJson: string;
    lastMessageTime: number | null;
    lastPreview: string | null;
    memberCount: number;
}

export interface MessageRow {
    id: string;
    conversationId: string;
    sequenceId: number | null;
    clientMessageId: string | null;
    version: number | null;
    originalArrivalTime: number;
    fromMri: string | null;
    fromName: string | null;
    isFromMe: boolean;
    messageType: string;
    text: string;
    html: string | null;
    replyToId: string | null;
    reactionsJson: string;
    mentionsJson: string;
    linksJson: string;
    attachmentsJson: string;
    deletedAt: number | null;
    lastSeenAt: number | null;
}

export interface PeopleRow {
    mri: string;
    displayName: string;
    email: string | null;
    upn: string | null;
}

export interface CallRow {
    id: string;
    startTime: string | null;
    endTime: string | null;
    callType: string | null;
    callState: string | null;
    callDirection: string | null;
    threadId: string | null;
    summary: string;
}

export interface ActivityRow {
    id: string;
    activityType: string;
    activitySubtype: string | null;
    sourceThreadId: string | null;
    sourceMessageId: string | null;
    timestamp: number | null;
}

export interface ListConversationsOptions {
    type?: ConversationType | "group";
    withName?: string;
    topic?: string;
    from?: Date;
    to?: Date;
    limit?: number;
}

export interface ListMessagesOptions {
    from?: Date;
    to?: Date;
    /** Only messages of this Teams type, for example `Event/Call`. */
    messageType?: string;
    includeSystem?: boolean;
}

/** The stretch of time in which a call left a trace: its end message or a web-log thread link. */
export interface CallRange {
    fromMs: number;
    toMs: number;
}

export const COMPLETENESS_NOTE = "client cache of opened threads; not a server-complete history";

export interface TeamsDump {
    conversations: unknown[];
    replychains: unknown[];
    profiles: unknown[];
    calls: unknown[];
    activity: unknown[];
}

/** One attendance fact the Teams web client logged for a call. `at` is epoch ms. */
export type CallLogEvent =
    | { kind: "participant-added"; callId: string; at: number; mri: string }
    | { kind: "participant-removed"; callId: string; at: number; mri: string }
    | { kind: "self-state"; callId: string; at: number; state: string }
    | { kind: "thread-link"; callId: string; at: number; threadId: string };

/** Where an attendance row came from. */
export type AttendanceSource = "ms-teams:web-client-log" | "ms-teams:call-ended-message";

/**
 * One presence interval of one person in one call. Times are ISO 8601 with the local offset.
 * `joinedAtExact: false` means the person was already in the call when the observer joined, so the real join is
 * earlier. `leftAtExact: false` means the person was still in when the observer left, so the real leave is later.
 */
export interface AttendanceRow {
    name: string;
    email: string | null;
    id: string;
    self: boolean;
    joinedAt: string | null;
    leftAt: string | null;
    joinedAtExact: boolean;
    leftAtExact: boolean;
    source: AttendanceSource;
}

export interface MeetingAttendance {
    provider: "ms-teams";
    meeting: {
        id: string;
        title: string;
        callId: string;
        organizer: string | null;
        scheduledStart: string | null;
        scheduledEnd: string | null;
        startedAt: string | null;
        endedAt: string | null;
    };
    /** Join and leave times exist only while the call was on this Mac's Teams client, seen from its user. */
    observer: { id: string | null; joinedAt: string | null; leftAt: string | null };
    attendance: AttendanceRow[];
}
