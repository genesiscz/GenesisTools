import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { callerRecordSchema } from "@genesiscz/utils/agent/identity/caller-record";
import { env } from "@genesiscz/utils/env";
import { parseJSON, SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { recordedMicrophoneSchema } from "@genesiscz/utils/screen-recorder/microphone";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { Storage } from "@genesiscz/utils/storage/storage";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { dictionaryLevelSchema } from "@genesiscz/utils/transcribe/dictionary";
import { z } from "zod";
import { calendarEntrySchema, calendarPersonSchema } from "./calendar-entry";
import { meetingsModeSchema, projectNameSchema } from "./config";
import { CHANNEL_LAYOUTS } from "./energy";
import { restoreItemIds } from "./join-items";
import { MEETING_PLATFORM_IDS } from "./platform";
import { storedMeetingSeatsSchema } from "./seats";
import { voiceEvidenceSchema } from "./voice";

const { log } = logger.scoped("meetings-record");

export const JOURNAL_FILE = "decisions.ndjson";
const copyParentSchema = z.object({ meeting: z.string(), copiedFrom: z.string().optional() });
export const MEETING_FILE = "meeting.json";
/**
 * The folder in a meeting's folder that holds its cut Moment clips (src/meetings/lib/moment.ts): a cache of WAVs cut
 * from the recording, never screen data, so the window's revision tokens do not count it.
 */
export const MOMENTS_FOLDER = "moments";
/**
 * The folder in a meeting's folder that holds the record's own copy of what its source answered (the transcript, the
 * evidence, the clock; src/meetings/lib/source-copy.ts), so the record still reads when the source cannot.
 */
export const SOURCE_COPY_FOLDER = "source-copy";
/**
 * What a `MeetingStore.update` mutate returns when it found nothing to change: the record stays as it was, with no
 * history line. A symbol, so no value a mutate returns by accident (an assignment's `false`) skips a change.
 */
export const MEETING_UNCHANGED: unique symbol = Symbol("meetings.unchanged");

/**
 * Files a record keeps beside it that must agree with it (the decision journal, the answer log), written by
 * `MeetingStore.update` under the record's lock. `write` runs once the changed record validates and before it is
 * saved; it takes back any partial write before throwing. `undo` takes that write back when the record is not saved.
 * Journal companions undo by truncation, which needs no free disk space. Creation companions own their new files
 * and retain a recovery claim if cleanup fails. `saved` runs once the record is saved; its failure leaves the record
 * and the files as written.
 */
export interface CompanionWrite {
    write(record: MeetingRecord): void;
    undo(): void;
    saved?(record: MeetingRecord): void;
}

/** A meeting folder name: no separator and no leading dot, so it names a folder of the store and nothing else. */
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Who created the record. */
export const MEETING_CREATORS = ["new", "link", "record", "autostart"] as const;
export type MeetingCreator = (typeof MEETING_CREATORS)[number];

const isoTime = z.string().min(1);

const staySourceSchema = z.enum([
    "attendance",
    "indicator",
    "platform-roster",
    "greeting",
    "goodbye",
    "silence",
    "phone",
    "hand",
]);

const participantSchema = z.object({
    name: z.string().min(1),
    /**
     * Other names of the same person in this meeting: the roster account beside the name the source's own label
     * gives. Readers resolve them to `name` (`participantNamer`).
     */
    aliases: z.array(z.string().min(1)).optional(),
    self: z.boolean().optional(),
    firstSeenSec: z.number().nonnegative().optional(),
    stays: z
        .array(
            z.object({
                fromSec: z.number().nonnegative(),
                toSec: z.number().nonnegative().optional(),
                source: staySourceSchema,
                leaveSource: staySourceSchema.optional(),
                /** Evidence binding for a provisional sign-off that needs a recording to reproduce. */
                recordingProof: z
                    .string()
                    .regex(/^[a-f0-9]{64}$/)
                    .optional(),
                confidence: z.number().min(0).max(1).optional(),
            })
        )
        .optional(),
    /** Where the name came from: a source id, "calendar", or "user". */
    from: z.array(z.string()).default([]),
});

/** Who recorded the meeting when it was not the user: an export imported from another Mac. */
export const recordedBySchema = z.object({
    owner: z.literal(false),
    /** The person at the recording microphone, the participant marked `self`. */
    person: z.string().optional(),
    /** The source that said so. */
    from: z.string(),
});

export const calendarSchema = z.object({
    /** "apple-calendar", or the id of the source that named the event. */
    from: z.string(),
    eventId: z.string().optional(),
    calendar: z.string().optional(),
    title: z.string().optional(),
    start: isoTime.optional(),
    end: isoTime.optional(),
    attendees: z.array(z.string()).default([]),
    /** The attendees with their emails, when the calendar gives them. `attendees` keeps the names for older readers. */
    people: z.array(calendarPersonSchema).optional(),
    conferenceUrl: z.string().optional(),
});

export const CONTEXT_KINDS = ["file", "url", "note"] as const;

const contextSchema = z.object({
    id: z.string().regex(/^c\d+$/),
    kind: z.enum(CONTEXT_KINDS),
    /** An absolute path, a URL, or the note text itself. */
    ref: z.string().min(1),
    /** Explicit file revision selection. Absent on legacy and ordinary path references. */
    file: z
        .object({
            revision: z.object({ commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), text: z.string() }),
        })
        .optional(),
    title: z.string().optional(),
    note: z.string().optional(),
    addedAt: isoTime,
    addedBy: z.enum(["user", "record", "source"]),
});

export const ITEM_STATUSES = ["suggested", "confirmed", "rejected"] as const;

/**
 * What a question asks about: whose voice, which word, what was said, or whether a corrected word goes into the
 * project dictionary (a person answers it; the tool never adds an entry on its own).
 */
export const QUESTION_TOPICS = ["speaker", "term", "text", "dictionary"] as const;
export type QuestionTopic = (typeof QUESTION_TOPICS)[number];

/** The groups `listen --group` and the window's picker show. */
export const QUESTION_GROUPS = ["rules", "spot-check", "long-stretch", "words"] as const;
export type QuestionGroup = (typeof QUESTION_GROUPS)[number];

/** What a person reads for a question of the two quality groups. The group's name is a rule name, never the text. */
export const QUALITY_QUESTION_TEXT = {
    "spot-check": "Who speaks in this line? It is a random check.",
    "long-stretch": "Who speaks in this long passage?",
} as const satisfies Partial<Record<QuestionGroup, string>>;

/** Records written before 2026-12-22 hold the group's name in the text; it reads as the sentence above. */
function plainQuestion(text: string): string {
    const group = (["spot-check", "long-stretch"] as const).find((name) => text === `Who speaks in this ${name}?`);
    return group ? QUALITY_QUESTION_TEXT[group] : text;
}

const itemIdSchema = z.string().regex(/^i\d+$/);

/**
 * An agent as a decider: its harness and session, and since 2026-11-24 the whole record of the call (`caller`: model,
 * account, checkout, terminal, host thread). A malformed `caller` reads as none, so the decision keeps its actor.
 */
export const agentActorSchema = z.object({
    kind: z.literal("agent"),
    harness: z.string().min(1),
    session: z.string().nullable(),
    caller: callerRecordSchema.optional().catch(undefined),
});
export type AgentActor = z.infer<typeof agentActorSchema>;

/**
 * Who made a decision, one variant per kind of decider: a person in the Meetings window, in a `listen` round or at a
 * `tools meetings` command; a person who confirmed in a confirmation request what an agent relayed (`request`: the
 * request's id, how the person answered, and the relaying agent); an agent with its harness and session; a rule of the
 * suggest pipeline. `unknown` is a decision made before decisions kept their actor.
 */
export const decisionActorSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("window") }),
    z.object({ kind: z.literal("listen") }),
    z.object({ kind: z.literal("cli") }),
    z.object({
        kind: z.literal("request"),
        request: z.string().min(1),
        via: z.string().nullable().optional(),
        relayedBy: agentActorSchema.optional(),
    }),
    agentActorSchema,
    z.object({ kind: z.literal("rule"), rule: z.string().min(1) }),
    z.object({ kind: z.literal("unknown") }),
]);
export type DecisionActor = z.infer<typeof decisionActorSchema>;

/**
 * The actors that are a person: the window, the terminal listening session, the command line, and a confirmation
 * request the person answered.
 */
const PERSON_ACTORS: ReadonlySet<string> = new Set<DecisionActor["kind"]>(["window", "listen", "cli", "request"]);

/** Whether a decision came from a person; an agent, a rule and an unrecorded actor (`unknown`) are not one. */
export function isPersonActor(kind: string | undefined): boolean {
    return kind !== undefined && PERSON_ACTORS.has(kind);
}

/** What a decision did, as the decision journal names its actions (src/meetings/lib/decision-journal.ts). */
export const DECISION_ACTIONS = [
    "confirm",
    "reject",
    "respell",
    "rephrase",
    "answer",
    "skip",
    "split",
    "rename",
    "assign",
    "reopen",
    "revert",
    "add",
    "set",
] as const;
export type DecisionActionKind = (typeof DECISION_ACTIONS)[number];

/**
 * An actor as a saved record reads it: a kind a newer build wrote (one this build does not know) reads as `unknown`,
 * so the record still loads here instead of failing whole (WaveB-Plan decision 17).
 */
export const savedDecisionActorSchema = decisionActorSchema.catch({ kind: "unknown" });

/** A decision's action as a saved record reads it: an action a newer build added reads as `unknown`. */
export const savedDecisionActionSchema = z.enum([...DECISION_ACTIONS, "unknown"]).catch("unknown");

/** A spelling's selected source lines and independent contribution to dictionary suggestions. */
export const spellingReachSchema = z.object({
    lines: z
        .array(z.object({ atSec: z.number().nonnegative(), line: z.number().int().nonnegative().optional() }))
        .min(1)
        .optional(),
    dictionary: z.boolean().optional(),
});
export type SpellingReach = z.infer<typeof spellingReachSchema>;

const itemBase = {
    id: itemIdSchema,
    status: z.enum(ITEM_STATUSES),
    /** 0 to 1. */
    confidence: z.number().min(0).max(1).optional(),
    /** The rules that produced or scored the item, so a person can see why. */
    rules: z.array(z.string()).default([]),
    evidence: z.record(z.string(), z.unknown()).optional(),
    suggestedAt: isoTime,
    decidedAt: isoTime.optional(),
    /**
     * The decision that decided the item last: its token, which names its decision journal entry and which an Undo
     * names (`reopen --token`), and the fields it changed as they were before (`previous`, also what a decision made
     * before the journal puts back). `actor` and `entry` say who decided and how, so a row can say "Confirmed by an
     * agent" without reading the journal; a decision older than them reads as by `unknown`.
     */
    decision: z
        .object({
            token: z.string().min(1),
            previous: z.object({
                status: z.enum(ITEM_STATUSES),
                decidedAt: isoTime.optional(),
                speaker: z.string().optional(),
                proposed: z.string().optional(),
                reach: spellingReachSchema.optional(),
            }),
            actor: savedDecisionActorSchema.optional(),
            entry: z
                .object({
                    action: savedDecisionActionSchema,
                    reason: z.string().optional(),
                    /** The question whose answer, skip or split decided this item. */
                    question: itemIdSchema.optional(),
                })
                .optional(),
        })
        .optional(),
};

/**
 * The lines of one source label from `fromSec` to `toSec` (inclusive, transcript seconds) given to a person for this
 * meeting (R21, R44): the corrected transcript, its speaker list and the speaker stats show them as `person`. A later
 * assignment over the same lines wins; the decision journal keeps each one's before and after, so its Undo removes it.
 */
const assignmentBase = z.object({
    id: z.string().regex(/^a\d+$/),
    label: z.string().min(1),
    fromSec: z.number().min(0),
    toSec: z.number().min(0),
    at: isoTime,
});
export const speakerAssignmentSchema = z.union([
    assignmentBase.extend({
        person: z.string().trim().min(1),
        email: z.string().trim().min(1).optional(),
        several: z.never().optional(),
        /** The source line index of one line whose neighbour of the same label starts within half a second. */
        transcriptLine: z.number().int().nonnegative().optional(),
    }),
    /** One line that several people speak, and nobody said who (ADR 0115). `transcriptLine`: its source line index. */
    assignmentBase.extend({
        several: z.literal(true),
        transcriptLine: z.number().int().nonnegative().optional(),
        person: z.never().optional(),
        email: z.never().optional(),
    }),
]);
export type SpeakerAssignment = z.infer<typeof speakerAssignmentSchema>;

/** What a line shows when a person said that several people speak on it, and nobody named them. */
export const SEVERAL_VOICES = "several voices";

/** A line that several people speak stores them in order, joined like this, as its `speaker` and its question's answer. */
export const VOICE_JOIN = " + ";

/** The people a stored speaker value names: the one person, or each voice of a joined value once, in order. */
export function speakerVoices(name: string): string[] {
    return [
        ...new Set(
            name
                .split(VOICE_JOIN)
                .map((part) => part.trim())
                .filter(Boolean)
        ),
    ];
}

/** A suggestion a rule made and a person decides: confirm or reject. */
export const meetingItemSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("removal"), fromSec: z.number(), toSec: z.number(), heard: z.string(), ...itemBase }),
    /** A time range of one label that belongs to someone else. */
    z.object({
        kind: z.literal("speaker-range"),
        label: z.string(),
        fromSec: z.number(),
        toSec: z.number(),
        /** Whose voice it is. Empty until a rule or a person knows; confirming needs it. */
        speaker: z.string().optional(),
        segments: z
            .array(z.object({ fromWord: z.number().int().nonnegative(), speaker: z.string().min(1) }))
            .optional(),
        voices: z.array(z.string()).optional(),
        /** Who could it be: the people in the call during the range. */
        candidates: z.array(z.string()).optional(),
        ...itemBase,
    }),
    /**
     * A label that does not track one person over a stretch: diarization put several voices under it there. Its lines
     * in the stretch count as unlabeled: the rules take no hint from the label, and the transcript marks each one no
     * range or join gives a voice as unclear. One item stands for what would otherwise be a range per line.
     */
    z.object({
        kind: z.literal("label"),
        label: z.string(),
        fromSec: z.number(),
        toSec: z.number(),
        meaningless: z.literal(true),
        ...itemBase,
    }),
    /** Two lines that are one sentence cut by diarization. */
    z.object({
        kind: z.literal("join"),
        atSec: z.number(),
        speaker: z.string().optional(),
        joined: z.string().optional(),
        ...itemBase,
    }),
    /** A misheard term and its proposed spelling. */
    z.object({
        kind: z.literal("term"),
        atSec: z.number().optional(),
        heard: z.string(),
        heardStem: z.string().min(1).optional(),
        proposedStem: z.string().min(1).optional(),
        /** The right spelling. Absent for a word no dictionary layer accepts and no term resembles: asked by ear. */
        proposed: z.string().optional(),
        /** `line`: the spelling fixes only the line at `atSec`. Absent, it fixes the words wherever they are heard. */
        scope: z.enum(["everywhere", "line"]).optional(),
        reach: spellingReachSchema.optional(),
        /** Shown after the heard words, which stay as said: `lomeno type` means `/{type}`. */
        meaning: z.string().min(1).optional(),
        /** The heard words read a document line aloud: its exact text replaces them, with the source. */
        quote: z.object({ text: z.string().min(1), source: z.string().min(1) }).optional(),
        ...itemBase,
    }),
    /**
     * A question a person answers by ear (`tools meetings listen`). Open while suggested; confirmed once answered,
     * rejected when skipped. The answer confirms or rejects the items in `decides`.
     */
    z.object({
        kind: z.literal("question"),
        about: z.enum(QUESTION_TOPICS),
        fromSec: z.number(),
        toSec: z.number(),
        question: z.string().min(1).overwrite(plainQuestion),
        /** `words`: a repeated unknown word or its dictionary question, asked after every other group. */
        group: z.enum(QUESTION_GROUPS).optional(),
        /** The words in question (about a term or text), as the transcript shows them; marked until answered. */
        heard: z.string().min(1).optional(),
        choices: z.array(z.string()).default([]),
        /**
         * The asker's own proposed answer (`items add`): a name, or people in order for a line with several voices
         * ("Ann Lee, then Bob Roe"), then `from`: the words of the line where the second voice starts. The rows and
         * `listen` show it first as the suggested choice; the voice model's pick is then a candidate.
         */
        proposed: z.object({ answer: z.string().min(1), from: z.string().min(1).optional() }).optional(),
        decides: z.array(itemIdSchema).default([]),
        answer: z.string().optional(),
        comment: z.string().optional(),
        /** Representative sample (the longest line for a speaker). Playback resolves the question's decided lines. */
        clip: z.object({ fromSec: z.number(), toSec: z.number() }).optional(),
        /** Value of information, (1 − confidence) × impact × reach: `listen` asks the highest first. */
        priority: z.number().optional(),
        /** The evidence shape (top choices and who was present): one answer settles every question that shares it. */
        signature: z.string().optional(),
        ...itemBase,
    }),
]);
export type MeetingItem = z.infer<typeof meetingItemSchema>;

/**
 * Why a recorded span ended: asked for (`record stop`, a stop command, a signal), a pause, failed captures, an error,
 * or `interrupted`: the recorder process died without a stop (a reinstall, a crash, a kill), and the next start closed
 * its span.
 */
export const RECORDING_STOP_REASONS = ["requested", "paused", "failed", "error", "interrupted"] as const;
export type RecordingStopReason = (typeof RECORDING_STOP_REASONS)[number];

const recordingSpanSchema = z
    .object({
        from: isoTime,
        to: isoTime.optional(),
        /** Unknown future reasons must not hide the meeting. */
        stopReason: z.string().min(1).optional(),
        /** Reported by the pause caller. An older gap has no reliable attribution. */
        pauseCause: z.string().optional(),
        /** Interrupted runs keep the legacy error reason and this detail for current readers. */
        interrupted: z.literal(true).optional(),
    })
    .loose();
export type RecordingSpan = z.infer<typeof recordingSpanSchema>;
/** One stretch a display was captured: a live switch or a follow-focus frame on another display starts the next. */
export const recordingDisplaySpanSchema = recordingSpanSchema.extend({ displayId: z.number() }).strip();
export type RecordingDisplaySpan = z.infer<typeof recordingDisplaySpanSchema>;

const quietSpanSchema = z.object({
    from: isoTime,
    to: isoTime,
    /** How far under the usual level the speech was, in dB. */
    dropDb: z.number(),
    /** The microphone, by name. */
    microphone: z.string().optional(),
});
export type QuietSpan = z.infer<typeof quietSpanSchema>;

/**
 * The screen recording of a meeting, owned by the recorder. Every key is optional and unknown keys stay, because records
 * written before this schema hold a subset of it (`display`, one index, instead of `displays`).
 */
export const recordingBlockSchema = z
    .object({
        startedAt: isoTime.optional(),
        stoppedAt: isoTime.optional(),
        status: z.enum(["recording", "paused", "stopped"]).optional(),
        stopReason: z.string().min(1).optional(),
        backend: z.string().optional(),
        /** The display policy of the last start: `all`, `follow-focus`, `main` or an index. */
        displayPolicy: z.union([z.string(), z.number()]).optional(),
        /** The screen index of a recording made before `displays`. */
        display: z.number().optional(),
        displays: z.array(z.object({ id: z.number(), name: z.string(), frames: z.number().default(0) })).optional(),
        framesDir: z.string().optional(),
        ocr: z.string().optional(),
        frames: z.number().optional(),
        bytes: z.number().optional(),
        /** Each stretch the recorder ran, over all its starts. */
        spans: z.array(recordingSpanSchema).optional(),
        /** Capture intervals for each display; absent in older recordings. */
        displaySpans: z.array(recordingDisplaySpanSchema).optional(),
        warning: z.string().optional(),
        /**
         * What the OCR worker found wrong with this run's frames (a first frame with almost no text). Its own key: the
         * recorder rewrites `warning` from its notes at the stop.
         */
        ocrWarning: z.string().optional(),
        clock: z.object({ source: z.string(), startedAt: isoTime }).optional(),
        /** The microphones it recorded from: one row at each start and one for each change, over all its starts. */
        microphones: z.array(recordedMicrophoneSchema.loose()).optional(),
        /** Where the speech at the microphone was far under the microphone's own usual level (`capture.quietMicrophone`). */
        quietSpans: z.array(quietSpanSchema).optional(),
        /** When the failure notice of the current failure episode was posted; cleared by a piece that recorded. */
        failureNotifiedAt: isoTime.optional(),
        /**
         * The moments marked while it recorded (`marker.add`), over all its starts, at their wall-clock time; the
         * meeting's recording.json gets them at their movie time.
         */
        markers: z.array(z.object({ at: isoTime, label: z.string() })).optional(),
    })
    .loose();
export type RecordingBlock = z.infer<typeof recordingBlockSchema>;

const historySchema = z.object({ at: isoTime, command: z.string(), change: z.string() });

/** The states of one question in the decision inbox. */
export const ASK_OUTCOMES = ["pending", "applied", "cancelled", "timeout", "failed"] as const;

/**
 * How the meeting got its project: the one question asked for it in the decision inbox, with what it offered, and the
 * Wispr folder step after the answer. Only `src/meetings/lib/assign.ts` writes it.
 */
const assignSchema = z.object({
    ask: z
        .object({
            formId: z.string().min(1),
            askedAt: isoTime,
            outcome: z.enum(ASK_OUTCOMES).default("pending"),
            answeredAt: isoTime.optional(),
            /** Why posting failed; the next sweep after ten minutes asks again. */
            error: z.string().optional(),
            /** The ranked proposals the question listed, each with its reasons as text. */
            proposals: z.array(z.object({ project: z.string(), score: z.number(), reasons: z.array(z.string()) })),
            /** The calendar entries that overlapped the meeting; the answer picks one by its place here. */
            calendars: z.array(calendarEntrySchema).default([]),
            /** The source folder the meeting was in that no project had; the answer may pair it. */
            folder: z.object({ source: z.string(), folder: z.string() }).optional(),
        })
        .optional(),
    /**
     * The meeting's project has a folder in the source and the meeting is in none: the owner moves it by hand (no
     * source can be changed from here), and the next sync that sees it in a folder asks to pair that folder.
     */
    folder: z
        .object({
            source: z.string(),
            project: z.string(),
            state: z.enum(["waiting", "asked", "paired", "declined"]),
            since: isoTime,
            folder: z.string().optional(),
            formId: z.string().optional(),
        })
        .optional(),
});
export type MeetingAssign = z.infer<typeof assignSchema>;

/** One source audio file kept in the meeting's folder: its source meeting, where it is, and what it holds. */
const sourceAudioFileSchema = z.object({
    sourceMeetingId: z.string().min(1),
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
    savedAt: isoTime,
});

/** One recording a joined record's source sound was put together from, at its place on the record's clock. */
export const sourceAudioPieceSchema = sourceAudioFileSchema.extend({
    /** Where the recording's second 0 sits on the record's clock, in whole milliseconds. */
    offsetMs: z.number().int().nonnegative(),
    /** Which channel the recording's microphone is on, as it was calibrated before the join; absent: not calibrated. */
    layout: z.enum(CHANNEL_LAYOUTS).optional(),
});
export type SourceAudioPiece = z.infer<typeof sourceAudioPieceSchema>;

/** Lines of one channel that a source wrote too early, because its sound file had lost sound (`LineShift`). */
export const lineShiftSchema = z.object({
    channel: z.enum(["mic", "system"]),
    fromSec: z.number(),
    toSec: z.number(),
    shiftSec: z.number().positive(),
    lines: z.number().int().nonnegative(),
});

/** Source audio kept independently of expiring screen captures. Stored paths are repointed with meeting copies. */
export const preservedSourceAudioSchema = sourceAudioFileSchema.extend({
    /**
     * The recordings this file was put together from (`meetings join`), in time order: the file is all of them on the
     * record's clock, the time between them silence. Listening and clips cut the recording that holds a span; a reader
     * of one whole file reads this file. Absent: the file is the recording.
     */
    pieces: z.array(sourceAudioPieceSchema).min(1).optional(),
    /**
     * The source's file had lost a piece of one channel. This file has the rest of that channel at the time of the
     * recording, with silence where the sound is lost. The source's own file lies beside it, under its hash.
     */
    placed: z
        .object({ fromSha256: z.string().regex(/^[a-f0-9]{64}$/), shifts: z.array(lineShiftSchema).min(1) })
        .optional(),
});
export type PreservedSourceAudio = z.infer<typeof preservedSourceAudioSchema>;

/** Which audio channel is the user's microphone, calibrated on one recording's tagged segments. */
export const channelCalibrationSchema = z.object({
    layout: z.enum(CHANNEL_LAYOUTS),
    micMedian: z.number().optional(),
    systemMedian: z.number().optional(),
    segments: z.object({ mic: z.number(), system: z.number() }),
    reason: z.string().optional(),
    /**
     * The stretches of 5 min or more where the call's channel stayed silent while the microphone heard speech
     * (`silentCallSpans`): the call played through the room, so E1 says nothing there. Absent in records calibrated
     * before it was stored.
     */
    callSilent: z.array(z.object({ fromSec: z.number(), toSec: z.number() })).optional(),
});
export type StoredChannelCalibration = z.infer<typeof channelCalibrationSchema>;

const joinMarkerSchema = z.object({ joinedInto: z.string().min(1) });

/** The record version a joined record is written with: an older build refuses it instead of dropping `join`. */
export const JOINED_RECORD_VERSION = 2;

/**
 * One recording of a joined meeting (`meetings join`): the record it was, its source meeting, and where its own
 * transcript second 0 sits on the joined clock.
 */
export const joinPartSchema = z.object({
    /** The id of the record this part was before the join; its folder is in the join's backup. */
    record: z.string().min(1),
    title: z.string(),
    sourceId: z.string().min(1),
    sourceMeetingId: z.string().min(1),
    /** The wall time of the part's own transcript second 0 (its source's recording clock), to the millisecond. */
    zeroAt: isoTime,
    /** Where that second 0 sits on the joined clock, in whole milliseconds; the earliest part has 0. */
    offsetMs: z.number().int().nonnegative(),
    /** The end of the part's last line on the joined clock: the gap to the next part starts here. */
    endSec: z.number().nonnegative(),
    /**
     * The index of the part's first line in the joined transcript (the count of the lines of the parts before it). A
     * line address (an item's `transcriptLine`) counts from the joined transcript's first line, so a reading of this
     * part alone subtracts it. Absent on a record joined before line addresses moved with the join: its later
     * recording's addresses may still count from that recording's own first line until `meetings join --repair`.
     */
    firstLine: z.number().int().nonnegative().optional(),
    /** The part's preserved source audio as the part kept it; since `JOIN_SOUND_MERGED`, a piece of `audio.sources`. */
    audio: sourceAudioFileSchema.optional(),
    /** The part's own channel calibration, as the record it was stored it. */
    channels: channelCalibrationSchema.optional(),
    /** The seats of the record it was, on its own clock: a reading of this recording alone sees them as they were. */
    seats: storedMeetingSeatsSchema.optional(),
    /**
     * The source speaker labels this part's lines carry under another label on the joined record, its own label to the
     * joined one (`Speaker 1` to `Speaker 1 (2)`): the earlier recording used the same label, maybe for another person.
     */
    speakerLabels: z.record(z.string().min(1), z.string().min(1)).optional(),
    /**
     * The ids this part's items and line assignments had to the ids the join gave them (`i3` to `i1470`), on the one
     * part that was renumbered. A voice sample keeps the old id of its question. A record joined before 2026-12-22 gets
     * the map from the join's backup when it is read (`restoreItemIds`).
     */
    itemIds: z.record(z.string().min(1), z.string().min(1)).optional(),
});
export type JoinPart = z.infer<typeof joinPartSchema>;

/**
 * The join version whose record holds the sound of every recording in its own folder (2026-11-25): the recorder pieces
 * and rows, the source recordings as pieces of one source file, one sound clock. A version-1 join left the later
 * recording's sound in that recording's folder; `meetings join <id> --repair` moves it.
 */
export const JOIN_SOUND_MERGED = 2;

export const meetingJoinSchema = z.object({
    version: z.union([z.literal(1), z.literal(JOIN_SOUND_MERGED)]),
    at: isoTime,
    /** The folder that holds both records as they were before the join, with the restore steps. */
    backup: z.string().min(1),
    /** In time order, at least two. */
    parts: z.array(joinPartSchema).min(2),
});
export type MeetingJoin = z.infer<typeof meetingJoinSchema>;

/** The marker a joined recording's folder carries: which record holds it now. */
export const JOIN_PART_FILE = "joined-into.json";

/**
 * A second on a part's own transcript clock, on the joined clock. Both directions round to the microsecond, so a
 * second the record holds to the millisecond (or the microsecond) comes back through `toPartSec` bit-identical, and a
 * sound cut on the part's file gets the same ffmpeg arguments as before the join.
 */
export function toJoinedSec(partSec: number, offsetMs: number): number {
    return Math.round(partSec * 1e6 + offsetMs * 1e3) / 1e6;
}

/**
 * The milliseconds a saved print's seconds move by on the clock of `at.meeting`, whose `aliases` are the recordings a
 * join absorbed into it: 0 for its own seconds, the part's offset for a print saved under an absorbed recording's id,
 * undefined for another meeting. `root` is the print's voice root, which names the joined record for both kinds of
 * print, so the clock follows `meeting`, the id the print was saved under.
 */
export function printOffsetMs(
    print: { root: string; meeting: string },
    at: { meeting?: string; aliases?: ReadonlyMap<string, number> }
): number | undefined {
    return print.root === at.meeting ? (at.aliases?.get(print.meeting) ?? 0) : at.aliases?.get(print.root);
}

/** A second on the joined clock, on the part's own clock (`toJoinedSec` the other way). */
export function toPartSec(joinedSec: number, offsetMs: number): number {
    return Math.round(joinedSec * 1e6 - offsetMs * 1e3) / 1e6;
}

/** The old ids a joined record answers to (its later recordings'), each with the milliseconds its seconds move by. */
export function joinAliases(record: Pick<MeetingRecord, "id" | "join">): Map<string, number> {
    return new Map(
        (record.join?.parts ?? [])
            .filter((part) => part.record !== record.id)
            .map((part) => [part.record, part.offsetMs])
    );
}

/**
 * Until 2026-12-20 an answer that named several voices took the joined name of an earlier such line for one more
 * person. Each new answer then held every earlier one, and the stored names doubled with each line (megabytes in one
 * item). A read counts each voice once; the next write of the record stores the repaired values.
 */
function repairJoinedVoices(record: { items: MeetingItem[] }): void {
    const once = (value: string) => {
        const voices = speakerVoices(value).join(VOICE_JOIN);
        return voices.length < value.length ? voices : value;
    };

    for (const item of record.items) {
        if (item.kind === "speaker-range") {
            if (item.voices?.some((voice) => voice.includes(VOICE_JOIN))) {
                item.voices = [...new Set(item.voices.flatMap(speakerVoices))];
            }

            if (item.speaker?.includes(VOICE_JOIN)) {
                item.speaker = once(item.speaker);
            }
        } else if (item.kind === "question" && item.about === "speaker" && item.answer?.includes(VOICE_JOIN)) {
            item.answer = once(item.answer);
        }
    }
}

export const meetingRecordSchema = z.object({
    version: z.union([z.literal(1), z.literal(JOINED_RECORD_VERSION)]).default(1),
    id: z.string().min(1),
    title: z.string(),
    project: projectNameSchema.optional(),
    /** The engine mode saved for this meeting. It wins over the project's mode; a call's own flag wins over both. */
    mode: meetingsModeSchema.optional(),
    /** Root record whose recording this duplicate shares, retained even when journal items are omitted. */
    voiceRootMeeting: z.string().min(1).optional(),
    /** Labels inside the project ("Checkout 2.0"): a meeting has one project and any labels. */
    labels: z.array(z.string().trim().min(1)).default([]),
    start: isoTime,
    end: isoTime.optional(),
    createdAt: isoTime,
    createdBy: z.enum(MEETING_CREATORS),
    /** One block per source, written by that source. Only that source reads its keys. */
    sources: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
    /** Original source media has a permanent lifetime; recording.audio remains expiring capture data. */
    audio: z.object({ sources: z.record(z.string().min(1), preservedSourceAudioSchema) }).optional(),
    calendar: calendarSchema.optional(),
    participants: z.array(participantSchema).default([]),
    /**
     * Absent when the user recorded the meeting. Set when someone else did (an imported export): the participant marked
     * `self` is then the person at that microphone, which channel attribution needs, but not the user.
     */
    recordedBy: recordedBySchema.optional(),
    seats: storedMeetingSeatsSchema.optional(),
    review: z
        .object({
            listen: z
                .object({
                    spotChecks: z
                        .array(
                            z.object({
                                at: z.string(),
                                answered: z.number().int(),
                                changed: z.number().int(),
                                known: z.object({ answered: z.number().int(), changed: z.number().int() }).optional(),
                                asked: z.object({ answered: z.number().int(), changed: z.number().int() }).optional(),
                                questionIds: z.array(z.string()),
                            })
                        )
                        .optional(),
                })
                .optional(),
        })
        .optional(),
    context: z.array(contextSchema).default([]),
    /**
     * Renames for this meeting, and stretches given to a person (the decision journal's `assign`). Both are a
     * person's act, so they have no status. `assignments` is absent until the first one, so older records write as
     * they were.
     */
    speakers: z
        .object({
            labels: z.record(z.string(), z.string()).default({}),
            assignments: z.array(speakerAssignmentSchema).optional(),
        })
        .prefault({}),
    /** The meeting's own dictionary level, over the project's and the global one. */
    dictionary: dictionaryLevelSchema.optional(),
    items: z.array(meetingItemSchema).default([]),
    /** Who was in the call and when (Teams), on the transcript clock. The user is stored under their own name. */
    attendance: z
        .object({
            from: z.string(),
            people: z.array(
                z.object({
                    name: z.string(),
                    self: z.boolean().optional(),
                    fromSec: z.number(),
                    toSec: z.number(),
                    joinedAtExact: z.boolean().optional(),
                    leftAtExact: z.boolean().optional(),
                })
            ),
        })
        .optional(),
    /** One section per interval between two joins or leaves, derived from `attendance`: who is present then. */
    sections: z.array(z.object({ fromSec: z.number(), toSec: z.number(), present: z.array(z.string()) })).optional(),
    /** The call platform: set from the source (Wispr's `meta.platform`) or by hand; it picks the attendance reader. */
    platform: z.enum(MEETING_PLATFORM_IDS).optional(),
    /** What was measured about the recording itself. */
    evidence: z
        .object({
            voice: voiceEvidenceSchema.optional(),
            indicator: z
                .array(
                    z.object({
                        tSec: z.number(),
                        speaking: z.array(z.string()),
                        muted: z.array(z.string()).optional(),
                        speakingUnknown: z.boolean().optional(),
                        reason: z.string().optional(),
                        validUntilSec: z.number().optional(),
                    })
                )
                .optional(),
            /** Which audio channel is the user's microphone, calibrated on this recording's tagged segments. */
            channels: channelCalibrationSchema.optional(),
        })
        .optional(),
    recording: recordingBlockSchema.optional(),
    assign: assignSchema.optional(),
    /**
     * The files that hold this meeting's names as they were at `at`, one entry per file, with the sha256 of what was
     * written. `by` is the command that wrote it: absent for `meetings export`, whose next run replaces its own note
     * only while nobody edited it.
     */
    exports: z
        .array(
            z.object({
                path: z.string().min(1),
                sha256: z.string().min(1),
                at: isoTime,
                by: z.enum(["polish"]).optional(),
            })
        )
        .optional(),
    /** The recordings this meeting was split into, on one clock (`meetings join`); absent on a single recording. */
    join: meetingJoinSchema.optional(),
    /** One line per command that changed the record. Never rewritten. */
    history: z.array(historySchema).default([]),
});
export type MeetingRecord = z.infer<typeof meetingRecordSchema>;

/** The words after the `self` participant's name: the user, or the person who recorded an imported meeting. */
export function selfMark(record: Pick<MeetingRecord, "recordedBy">): string {
    return record.recordedBy ? " (recorded the call)" : " (you)";
}

/** How a sentence names the person at a recording's microphone, to the user who reads it. */
export interface MicrophoneOwner {
    /** `you`, or the person who recorded an imported meeting: by name, else `the recorder`. */
    who: string;
    /** `your`, or the same person's: `Alice Example's`, `the recorder's`. */
    whose: string;
}

/** The user of this Mac, or the person who recorded an imported meeting (`recordedBy`). */
export function microphoneOwner(record: Pick<MeetingRecord, "recordedBy"> = {}): MicrophoneOwner {
    if (!record.recordedBy) {
        return { who: "you", whose: "your" };
    }

    const who = record.recordedBy.person ?? "the recorder";
    return { who, whose: `${who}'s` };
}

/**
 * The participants with `self` on the user alone. In a meeting that somebody else recorded the mark is on the person at
 * that microphone: right for the lines of the meeting, wrong for every question about who the user is.
 */
export function participantsForUser(
    record: Pick<MeetingRecord, "participants" | "recordedBy">
): Array<{ name: string; self?: true }> {
    return record.participants.map(({ name, self }) => ({
        name,
        ...(self && !record.recordedBy ? { self: true as const } : {}),
    }));
}

export type MeetingCalendar = z.infer<typeof calendarSchema>;
export type MeetingParticipant = z.infer<typeof participantSchema>;
export type MeetingContext = z.infer<typeof contextSchema>;
export { contextSchema as meetingContextSchema };

const SLUG_MAX = 40;

function pad(n: number): string {
    return String(n).padStart(2, "0");
}

/** `my meeting – Změny` becomes `my-meeting-zmeny`: no diacritics, lower case, whole words up to 40 characters. */
export function titleSlug(title: string): string {
    return titleSlugParts(title).slug;
}

/** Preserve existing IDs and expose the portion shortened by the folder limit. */
export function titleSlugParts(title: string): { slug: string; omittedFromId?: string } {
    const slug = title
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");

    if (slug.length <= SLUG_MAX) {
        return { slug: slug || "meeting" };
    }

    const cut = slug.slice(0, SLUG_MAX + 1);
    const lastBreak = cut.lastIndexOf("-");
    const kept = lastBreak > 0 ? cut.slice(0, lastBreak) : slug.slice(0, SLUG_MAX);
    return { slug: kept, omittedFromId: slug.slice(kept.length).replace(/^-/u, "") };
}

/** The folder name and id: local start time, then the title slug. */
export function meetingId(start: string, title: string): string {
    const d = new Date(start);
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
    return `${stamp}-${titleSlug(title)}`;
}

/** A source reference: `wisprflow:1a2b3c4d`. */
/**
 * Every source meeting a record holds: its linked one (`sources.<source>.meetingId`) and, on a joined record, the
 * source meeting of each part. A lookup of "which record holds this source meeting" reads this, so a joined part is
 * never taken for a meeting without a record.
 */
export function heldSourceMeetings(record: MeetingRecord): Array<{ sourceId: string; sourceMeetingId: string }> {
    const held = Object.entries(record.sources).flatMap(([sourceId, block]) =>
        typeof block.meetingId === "string" ? [{ sourceId, sourceMeetingId: block.meetingId }] : []
    );

    for (const part of record.join?.parts ?? []) {
        if (!held.some((one) => one.sourceId === part.sourceId && one.sourceMeetingId === part.sourceMeetingId)) {
            held.push({ sourceId: part.sourceId, sourceMeetingId: part.sourceMeetingId });
        }
    }

    return held;
}

/** The joined record a part folder's marker names. Undefined for a marker that is missing, unreadable or not JSON. */
function markedJoin(marker: string): string | undefined {
    if (!existsSync(marker)) {
        return undefined;
    }

    try {
        return joinMarkerSchema.safeParse(SafeJSON.parse(readFileSync(marker, "utf8"))).data?.joinedInto;
    } catch (error) {
        log.warn({ marker, error }, "join marker cannot be read; the records' join blocks are searched instead");
        return undefined;
    }
}

/**
 * The joined record that absorbed the recording `id` (a later recording's old id), with that recording's part: read
 * from the marker its folder keeps, else (also when the marker is unreadable, or names a record that is gone or does
 * not claim the part) from the records' join blocks. `records` lists them: a caller that resolves many ids passes one
 * list for all of them. Undefined for any other id.
 */
export function joinedAway(
    store: MeetingStore,
    id: string,
    records: () => readonly MeetingRecord[] = () => store.list()
): { record: MeetingRecord; part: JoinPart } | undefined {
    if (!FOLDER_NAME.test(id)) {
        return undefined;
    }

    const claiming = (record: MeetingRecord | undefined) => {
        const part = record?.join?.parts.find((one) => one.record === id);
        return record && part && record.id !== id ? { record, part } : undefined;
    };
    const named = markedJoin(join(store.folder(id), JOIN_PART_FILE));
    const marked = named ? claiming(store.read(named)) : undefined;

    if (marked) {
        return marked;
    }

    for (const record of records()) {
        const found = claiming(record);

        if (found) {
            return found;
        }
    }

    return undefined;
}

/**
 * Where a meeting id and the seconds saved with it live now: the record itself (offset 0), or, for a later recording's
 * old id that a join absorbed (in a voice sample, a ledger line, a link, a polished file), the joined record and the
 * milliseconds that recording's seconds move by. The one resolver every reader of a saved meeting id uses.
 */
export function meetingAddress(
    store: MeetingStore,
    ref: string
): { record: MeetingRecord; offsetMs: number; joinedFrom?: string } | undefined {
    const direct = store.resolve(ref);

    if (direct) {
        return { record: direct, offsetMs: 0 };
    }

    const away = joinedAway(store, ref);
    return away ? { record: away.record, offsetMs: away.part.offsetMs, joinedFrom: ref } : undefined;
}

/**
 * What to say when no record fits `ref`. A later recording's old id that a join absorbed names the joined record and the
 * clock its times now start at, and says to use that id. It never resolves the old id by itself: an item id of the
 * absorbed recording can differ in the joined record, so the caller has to name the joined id on purpose. Any other ref
 * gets `plain`, the text the caller printed before.
 */
export function missingMeetingText(store: MeetingStore, ref: string, plain = `No meeting "${ref}".`): string {
    const away = joinedAway(store, ref);

    if (!away) {
        return plain;
    }

    return `"${ref}" was joined into ${away.record.id} (its times now start at ${formatClock(away.part.offsetMs / 1000)}); use ${away.record.id}.`;
}

export function parseSourceRef(ref: string): { source: string; id: string } | undefined {
    const match = /^([a-z][a-z0-9-]*):(.+)$/.exec(ref);
    return match ? { source: match[1]!, id: match[2]! } : undefined;
}

export interface MeetingChange {
    command: string;
    change: string;
}

/** Old duplicates carry their immediate parent in the creation event or in copied journal entries. */
export function voiceRootMeeting(store: MeetingStore, record: MeetingRecord): string {
    let current = record;
    const visited = new Set<string>();
    while (!visited.has(current.id)) {
        visited.add(current.id);
        if (current.voiceRootMeeting) {
            return current.voiceRootMeeting;
        }
        const created = current.history.find((event) => event.command === "duplicate");
        let parent = created && /^duplicated from (.+?)(?: without items)?$/.exec(created.change)?.[1];
        if (!parent && !current.history.some((event) => event.command === "new")) {
            const file = join(store.folder(current.id), JOURNAL_FILE);
            if (existsSync(file)) {
                const parents = new Set<string>();
                for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
                    const entry = copyParentSchema.safeParse(parseJSON(line));
                    if (entry.success && entry.data.meeting === current.id && entry.data.copiedFrom) {
                        parents.add(entry.data.copiedFrom);
                    }
                }
                if (parents.size > 1) {
                    throw new Error("Ambiguous recording lineage in the copied journal.");
                }
                parent = [...parents][0];
            }
        }
        if (!parent) {
            return current.id;
        }
        if (!FOLDER_NAME.test(parent)) {
            throw new Error("Invalid recording lineage.");
        }
        const previous = store.read(parent);
        if (!previous) {
            return parent;
        }
        current = previous;
    }
    throw new Error("Cycle in copied recording lineage.");
}

/**
 * The meeting records under `~/.genesis-tools/meetings/<id>/meeting.json`. Every write goes through `update()`: under
 * the meeting's lock, validated, with one history line.
 */
export class MeetingStore {
    readonly storage: Storage;

    constructor(storage = new Storage("meetings")) {
        this.storage = storage;
    }

    get root(): string {
        return this.storage.getBaseDir();
    }

    folder(id: string): string {
        return join(this.root, id);
    }

    path(id: string): string {
        return join(this.folder(id), MEETING_FILE);
    }

    /** Every readable record, newest first. A record that does not parse is logged and left out. */
    list(): MeetingRecord[] {
        return this.listBounded({}).records;
    }

    /** Folder dates bound discovery before JSON hydration. A record whose start is edited after creation keeps
     * its folder date for this bound. One day of margin covers local/UTC time-zone differences. Undated folders
     * are treated as today and read. `olderMeetings` counts excluded record folders without parsing their JSON. */
    listBounded({
        since,
        limit,
        where,
    }: {
        since?: Date;
        limit?: number;
        where?: (record: MeetingRecord) => boolean;
    }): {
        records: MeetingRecord[];
        olderMeetings: number;
    } {
        const records: MeetingRecord[] = [];
        let olderMeetings = 0;
        if (!existsSync(this.root)) {
            return { records, olderMeetings };
        }
        const cutoff = since ? new Date(since.getTime() - 86_400_000).toISOString().slice(0, 10) : undefined;
        const folders = readdirSync(this.root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && existsSync(this.path(entry.name)))
            .map((entry) => ({
                id: entry.name,
                day: /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}/.test(entry.name) ? entry.name.slice(0, 10) : undefined,
            }))
            .sort((a, b) => (b.day ?? "9999").localeCompare(a.day ?? "9999") || b.id.localeCompare(a.id));
        for (const folder of folders) {
            if (cutoff && folder.day && folder.day < cutoff) {
                olderMeetings++;
                continue;
            }
            if (limit !== undefined && records.length >= Math.max(0, limit)) {
                continue;
            }
            const record = this.read(folder.id);
            if (record && (!where || where(record))) {
                records.push(record);
            }
        }
        return { records: records.sort((a, b) => b.start.localeCompare(a.start)), olderMeetings };
    }

    /** quiet: a record that is left out says nothing in the log, for a caller that counts it by itself. */
    read(id: string, { quiet = false }: { quiet?: boolean } = {}): MeetingRecord | undefined {
        const path = this.path(id);

        if (!existsSync(path)) {
            return undefined;
        }

        const raw: unknown = SafeJSON.parse(readFileSync(path, "utf8"));
        if (raw && typeof raw === "object" && "recording" in raw) {
            const recording = raw.recording;
            if (recording && typeof recording === "object" && "status" in recording && recording.status === "failed") {
                raw.recording = { ...recording, status: "stopped", stopReason: "error" };
            }
        }
        const parsed = meetingRecordSchema.safeParse(raw);

        if (!parsed.success) {
            if (!quiet) {
                log.warn({ path, issues: parsed.error.issues }, "meeting record does not validate; left out");
            }

            return undefined;
        }

        // Version 2 exists for the join: a version-2 record without one, or a join on version 1, is not one we wrote.
        if ((parsed.data.version === JOINED_RECORD_VERSION) !== (parsed.data.join !== undefined)) {
            if (!quiet) {
                log.warn(
                    { path, version: parsed.data.version },
                    "meeting record's version and join disagree; left out"
                );
            }

            return undefined;
        }

        repairJoinedVoices(parsed.data);
        if (parsed.data.join) {
            restoreItemIds(parsed.data.join);
        }

        return parsed.data;
    }

    /**
     * What to change when `GENESIS_TOOLS_HOME` points one level too deep: the records sit in `<home>/meetings/`,
     * while the tool reads `<home>/.genesis-tools/meetings/`. Undefined for any other layout.
     */
    layoutHint(): string | undefined {
        if (!env.tools.hasExplicitHome()) {
            return undefined;
        }

        const home = env.tools.getHome();
        const misplaced = join(home, basename(this.root));

        if (resolve(misplaced) === resolve(this.root) || !existsSync(misplaced)) {
            return undefined;
        }

        const holdsRecords = readdirSync(misplaced, { withFileTypes: true }).some(
            (entry) => entry.isDirectory() && existsSync(join(misplaced, entry.name, MEETING_FILE))
        );

        if (!holdsRecords) {
            return undefined;
        }

        const parent = basename(home) === ".genesis-tools" ? dirname(home) : "the folder that holds .genesis-tools";
        return `GENESIS_TOOLS_HOME is ${home}, so meetings are read from ${this.root}, but the records are in ${misplaced}. GENESIS_TOOLS_HOME names the folder above .genesis-tools: set it to ${parent}, or unset it.`;
    }

    /**
     * Finds a meeting by its id, a unique prefix of it, `last`, or a source reference (`wisprflow:1a2b3c4d`, matched
     * on the start of `sources.<source>.meetingId`). Throws when a prefix fits several, and with `layoutHint` when
     * nothing fits and the records sit one level off.
     */
    resolve(ref: string): MeetingRecord | undefined {
        // An exact id is one folder: read it alone before listing the store, which read every record (3.6 against
        // 0.25 ms of CPU a call with 10 meetings, warm, 2026-11-06; it grows with the store). A ref that could name
        // another folder (a separator, a leading dot) never reaches the disk this way.
        if (ref !== "last" && FOLDER_NAME.test(ref)) {
            const direct = this.read(ref);

            if (direct?.id === ref) {
                return direct;
            }
        }

        const records = this.list();

        if (ref === "last") {
            return records[0] ?? this.noMatch(ref);
        }

        const source = parseSourceRef(ref);
        const matches = source
            ? records.filter((record) =>
                  heldSourceMeetings(record).some(
                      (held) => held.sourceId === source.source && held.sourceMeetingId.startsWith(source.id)
                  )
              )
            : records.filter((record) => record.id === ref || record.id.startsWith(ref));
        const exact = matches.find((record) => record.id === ref);

        if (exact) {
            return exact;
        }

        if (matches.length > 1) {
            throw new Error(
                `"${ref}" fits ${matches.length} meetings: ${matches.map((record) => record.id).join(", ")}`
            );
        }

        return matches[0] ?? this.noMatch(ref);
    }

    /** Nothing fits `ref`: undefined, or the `layoutHint` as an error when the records sit one level off. */
    private noMatch(ref: string): undefined {
        const hint = this.layoutHint();

        if (hint) {
            throw new Error(missingMeetingText(this, ref, `No meeting "${ref}" in ${this.root}. ${hint}`));
        }

        return undefined;
    }

    /** Creates a record. A second meeting with the same start and title gets `-2`, `-3` … on its id. */
    async create(
        fields: Pick<MeetingRecord, "title" | "start" | "createdBy"> & Partial<MeetingRecord>,
        change: MeetingChange
    ): Promise<MeetingRecord> {
        return this.createWithFiles({ fields, change });
    }

    /** Reserves a private folder, writes its companion files, then publishes the record. A failed companion write
     * takes back its own files; a failed record write calls undo, as update does. Until publication list/read cannot
     * see the new record. Existing create callers use the same path with no companion work. */
    async createWithFiles({
        fields,
        change,
        beside,
    }: {
        fields: Pick<MeetingRecord, "title" | "start" | "createdBy"> & Partial<MeetingRecord>;
        change: MeetingChange;
        beside?: CompanionWrite;
    }): Promise<MeetingRecord> {
        const base = meetingId(fields.start, fields.title);
        let id = base;
        const now = new Date().toISOString();
        const record = meetingRecordSchema.parse({
            ...fields,
            id,
            createdAt: now,
            history: [{ at: now, command: change.command, change: change.change }],
        });

        // The folder is the reservation: a plain mkdir fails with EEXIST when another process took the id first.
        // Meetings hold screen captures and transcripts, so only the owner may read them.
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        chmodSync(this.root, 0o700);

        for (let n = 2; ; n += 1) {
            try {
                mkdirSync(this.folder(id), { mode: 0o700 });
                break;
            } catch (err) {
                if (!(err instanceof Error) || !("code" in err) || err.code !== "EEXIST") {
                    throw err;
                }

                id = `${base}-${n}`;
            }
        }

        record.id = id;
        await this.storage.withFileLock({ file: this.path(id), fn: async () => this.save(record, beside) });
        log.debug({ id, createdBy: record.createdBy }, "meeting created");
        return record;
    }

    /**
     * Changes one record under its lock. The result must validate, or nothing is written. `mutate` returns
     * `MEETING_UNCHANGED` when it found nothing to change: the record stays as it was, with no history line. Any other
     * return value (an assignment's value, a count) is no answer, so the change is saved. `change` is read after
     * `mutate`, so `mutate` may fill in its words. `beside` writes the files kept beside the record (the decision
     * journal, the answer log) under the same lock, so they follow the order of the record's writes, and keeps them
     * in agreement with the record (`CompanionWrite`).
     */
    async update(
        id: string,
        change: MeetingChange,
        mutate: (record: MeetingRecord) => unknown,
        beside?: CompanionWrite
    ): Promise<MeetingRecord> {
        return this.locked(id, (current) => {
            if (mutate(current) === MEETING_UNCHANGED) {
                return current;
            }

            return this.commit(current, change, beside);
        });
    }

    /**
     * Like `update`, but writes only when `mutate` answers true; false leaves the record and its history as they were
     * and answers undefined. A command that picked records from an earlier `list()` rechecks each one here, under its
     * lock, so a change another process made meanwhile is never overwritten.
     */
    async updateIf(
        id: string,
        change: MeetingChange,
        mutate: (record: MeetingRecord) => boolean
    ): Promise<MeetingRecord | undefined> {
        return this.locked(id, (current) => (mutate(current) ? this.commit(current, change) : undefined));
    }

    /**
     * Holds all selected record locks in ID order, then reads their current versions. Use the supplied update
     * inside `fn`: ordinary `update` would acquire the same non-reentrant lock again. Locks stay held until `fn`
     * finishes, including file moves. Updates to an ID outside this selection are refused.
     */
    async withRecords<T>({
        ids,
        fn,
    }: {
        ids: readonly string[];
        fn: (records: ReadonlyMap<string, MeetingRecord>, update: MeetingStore["update"]) => Promise<T>;
    }): Promise<T> {
        const ordered = [...new Set(ids)].sort();
        const run = async (index: number): Promise<T> => {
            const id = ordered[index];

            if (id !== undefined) {
                return this.storage.withFileLock({ file: this.path(id), fn: () => run(index + 1) });
            }

            const records = new Map<string, MeetingRecord>();
            for (const selected of ordered) {
                const current = this.read(selected);

                if (!current) {
                    throw new Error(
                        `No meeting ${selected} (or its ${MEETING_FILE} does not validate): ${this.path(selected)}`
                    );
                }

                records.set(selected, current);
            }

            return fn(records, async (selected, change, mutate, beside) => {
                const current = records.get(selected);

                if (!current) {
                    throw new Error(`Meeting ${selected} is not locked by this operation.`);
                }

                const result = mutate(current) === MEETING_UNCHANGED ? current : this.commit(current, change, beside);
                records.set(selected, result);
                return result;
            });
        };

        return run(0);
    }

    /** Runs `fn` on the record as it is on disk, under its lock. */
    private locked<T>(id: string, fn: (current: MeetingRecord) => T): Promise<T> {
        return this.storage.withFileLock({
            file: this.path(id),
            fn: async () => {
                const current = this.read(id);

                if (!current) {
                    throw new Error(`No meeting ${id} (or its ${MEETING_FILE} does not validate): ${this.path(id)}`);
                }

                return fn(current);
            },
        });
    }

    /**
     * Writes a changed record with its history line. The result must validate, or nothing is written. `beside`
     * writes its files before the record and takes them back when the record is not saved (`CompanionWrite`).
     */
    private commit(current: MeetingRecord, change: MeetingChange, beside?: CompanionWrite): MeetingRecord {
        current.history.push({ at: new Date().toISOString(), command: change.command, change: change.change });
        const record = meetingRecordSchema.parse(current);
        this.save(record, beside);
        log.debug({ id: record.id, command: change.command }, "meeting updated");
        return record;
    }

    private save(record: MeetingRecord, beside?: CompanionWrite): void {
        beside?.write(record);

        try {
            this.write(record);
        } catch (error) {
            try {
                beside?.undo();
            } catch (undoError) {
                log.error({ id: record.id, error: undoError }, "the files beside the record could not be put back");
            }

            throw error;
        }

        beside?.saved?.(record);
    }

    /**
     * Names a diarization label for this meeting. The label's own name removes the rename, so the transcript shows
     * the source label again.
     */
    async renameSpeaker(id: string, label: string, name: string): Promise<MeetingRecord> {
        const trimmed = name.trim();

        if (!trimmed) {
            throw new Error(`a rename of ${label} needs a name`);
        }

        return this.update(id, { command: "speakers rename", change: `${label} → ${trimmed}` }, (current) => {
            if (trimmed === label) {
                delete current.speakers.labels[label];
            } else {
                current.speakers.labels[label] = trimmed;
            }
        });
    }

    private write(record: MeetingRecord): void {
        const recording = record.recording;
        if (recording) {
            for (const span of [recording, ...(recording.spans ?? []), ...(recording.displaySpans ?? [])]) {
                if (span.stopReason === "interrupted") {
                    span.stopReason = "error";
                    span.interrupted = true;
                }
            }
        }

        // A store made before the owner-only rule is tightened at its next write.
        chmodSync(this.root, 0o700);
        chmodSync(this.folder(record.id), 0o700);
        atomicWriteFileSync(this.path(record.id), `${SafeJSON.stringify(record, null, 4)}\n`, { mode: 0o600 });
    }
}

/** The next free id in a list: `c1`, `c2` …, `i1`, `i2` … or (speaker assignments) `a1`, `a2` …. */
export function nextId(prefix: "a" | "c" | "i", taken: Array<{ id: string }>): string {
    const highest = taken.reduce((max, entry) => Math.max(max, Number(entry.id.slice(1)) || 0), 0);
    return `${prefix}${highest + 1}`;
}
