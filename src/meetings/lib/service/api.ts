import { createHash } from "node:crypto";
import { callerRecordSchema } from "@genesiscz/utils/agent/identity/caller-record";
import { defineApi, defineMethod } from "@genesiscz/utils/api-descriptor";
import { genesisToolsSourceRoot as meetingsSourceRoot } from "@genesiscz/utils/genesis-tools/service/clients";
import { meetingsModeSchema, TONE_PRESET_NAMES, toneSoundSettingSchema } from "@genesiscz/utils/meetings/config";
import { MEETINGS_CONFLICT_CODES, MEETINGS_STATE_CODES } from "@genesiscz/utils/meetings/conflict";
import { echoMetricSchema } from "@genesiscz/utils/meetings/echo";
import { pairedBySchema, roomDeviceOfferSchema, roomDeviceSchema } from "@genesiscz/utils/meetings/people";
import {
    type KnownPeople,
    type KnownPerson,
    MEETING_ROLES,
    type MergePlan,
    PERSON_RANKS,
    PERSON_SOURCE_KINDS,
} from "@genesiscz/utils/meetings/people-directory";
import { meetingContextSchema, meetingRecordSchema, speakerAssignmentSchema } from "@genesiscz/utils/meetings/record";
import {
    meetingSeatsSchema,
    remoteSeatSchema,
    roomSeatSchema,
    storedMeetingSeatsSchema,
} from "@genesiscz/utils/meetings/seats";
import { lineVoiceSchema } from "@genesiscz/utils/meetings/voice-features";
import { idSchema, ownerSchema, sourceSchema } from "@genesiscz/utils/meetings/voice-library";
import {
    alignedWordSchema,
    wordTimingGenerateResultSchema,
    wordTimingMetadataSchema,
} from "@genesiscz/utils/meetings/word-timing-cache";
import { checkoutCodeStamp } from "@genesiscz/utils/rpc/code-stamp";
import { dictionaryEntrySchema } from "@genesiscz/utils/transcribe/dictionary";
import type { SpeakerHint, SpeakerLeave } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";
import { commentListenerSchema, meetingCommentSchema } from "../comment-schema";
import { answerCheckSchema, decisionActionSchema, journalEntrySchema, skipSchema } from "../decision-actions";
import { meetingModeReportSchema, projectModeReportSchema } from "../engine/modes/report-schema";
import { voiceReportSchema } from "../engine/words/report";
import { engineJobLineSchema, engineJobSchema } from "../engine-jobs/job";
import { ENGINE_SETTING_KEYS, engineSettingsReportSchema } from "../engine-jobs/settings-schema";
import { finishParamsSchema, finishResultSchema } from "../finish";
import {
    configEditSchema,
    dictionaryShowSchema,
    matchPreviewRowSchema,
    pairedFromMeetingsSchema,
    pairedPersonRefSchema,
    phraseTestSchema,
    projectMeetingPersonSchema,
    projectRemovalSchema,
    projectRenameSchema,
    projectRestoreSchema,
    projectSuggestionsSchema,
    unpairedSchema,
} from "../library-schema";
import { matchDraftSchema } from "../match-preview";
import { modelCallSchema, modelCallsSchema } from "../models/call-log";
import { modelSettingsReportSchema } from "../models/report-schema";
import { MODEL_SETTING_KEYS } from "../models/setting-keys";
import {
    MOMENT_ERROR_CODES,
    MOMENT_STATE_CODES,
    momentSchema,
    momentTargetSchema,
    toneSoundSchema,
} from "../moment-schema";
import type { MeetingsOverview } from "../overview";
import { marksCheckParamsSchema, marksCheckReportSchema } from "../own-recording/marks-check-schema";
import { ownWordsMadeSchema, ownWordsParamsSchema, ownWordsPlanSchema } from "../own-recording/words-schema";
import { QUEUE_LIMIT, questionQueueSchema } from "../queue/schema";
import { reviewRowSchema, reviewRowsPatchSchema, reviewRowsSchema } from "../review-row-schema";
import { meetingSearchParamsSchema, meetingSearchResultSchema } from "../search-schema";
import { LEAST_ID_LENGTH, unknownVoicesSchema } from "../shared-voices/report-schema";
import { TRACK_KINDS } from "../sound";
import { sourceAudioPlanSchema } from "../source-audio-discovery";
import { meetingSourcesReportSchema } from "../source-report-schema";
import { summaryMadeSchema, summaryPreviewSchema, summaryReadSchema } from "../summary-schema";
import { thresholdsResultSchema, thresholdValuesSchema } from "../threshold-schema";
import { learntVoiceSchema } from "../voice-quality";
import { wordTimingModelIdSchema } from "../word-timing-worker";

/**
 * The Meetings service's interface: one descriptor for the window, every `tools meetings` command, the REPL and an MCP
 * door (ArchitectureReview candidate 0). The service (`tools meetings serve`) answers it over newline-delimited
 * JSON-RPC 2.0 on a Unix socket; a command without a service answers the same methods in its own process
 * (`client.ts`). The protocol fixture `__fixtures__/meetings-protocol.json` holds one request and reply per method; the
 * Swift client decodes it, and `service.test.ts` checks it against these schemas.
 *
 * This module stays light (zod and the record schema): every `tools meetings` read imports it.
 */

/** The protocol number `hello` names; a client that speaks another one uses its in-process adapter. */
export const MEETINGS_PROTOCOL = 1;

/**
 * Who a connection is: the Meetings window, a `tools meetings` command, `tools meetings listen`, or an agent (the REPL,
 * an MCP door). A decision on the connection takes its actor from its `hello` (F5).
 */
export const MEETINGS_ROLES = ["window", "cli", "listen", "agent"] as const;
export type MeetingsRole = (typeof MEETINGS_ROLES)[number];

/** A meeting as a command names it: an id, a unique prefix, `last`, or `wisprflow:<id>`. */
const meetingRef = z.string().min(1);

/** Read, save or clear: `mode` saves one, `clear` removes the saved one, neither only reads. */
const modeChange = { mode: meetingsModeSchema.optional(), clear: z.literal(true).optional() };

export const helloParamsSchema = z.object({
    role: z.enum(MEETINGS_ROLES),
    /** The agent harness behind the caller (`claude-code`, `codex`), from `whoIsCalling`; absent for a person. */
    harness: z.string().min(1).optional(),
    /** The caller's agent session id, when it runs in one. */
    session: z.string().min(1).optional(),
    /** An agent caller's record (model, account, checkout, terminal, host thread), kept on each decision it makes. */
    caller: callerRecordSchema.optional().catch(undefined),
    protocol: z.number().int(),
    /**
     * The caller's code stamp (`meetingsCodeStamp()`): the checkout its code runs from. A service of another checkout,
     * or one whose code changed since it started, refuses it with `code-mismatch`, and a CLI answers in-process then.
     * The window, which runs no TypeScript, sends none.
     */
    code: z.string().min(1).optional(),
    pid: z.number().int().positive().optional(),
});
export type MeetingsHello = z.output<typeof helloParamsSchema>;

export const helloResultSchema = z.object({
    protocol: z.number().int(),
    /** The service's code stamp. */
    code: z.string(),
    /** Every method the service answers, `subscribe` included. */
    methods: z.array(z.string()),
    /** The events `subscribe` can name. */
    events: z.array(z.string()),
    /** A fingerprint of the protocol number and the method list. */
    version: z.string(),
});

/** One meeting as `list --json` prints it (`meetingListRow`, src/meetings/lib/list-rows.ts). */
export const meetingListRowSchema = z.object({
    id: z.string(),
    title: z.string(),
    start: z.string(),
    end: z.string().optional(),
    project: z.string().optional(),
    labels: z.array(z.string()),
    sources: z.array(z.string()),
    context: z.number().int().nonnegative(),
    sourceAudio: z.object({ sources: z.array(z.string()), bytes: z.number().int().nonnegative() }).optional(),
    items: z.object({
        suggested: z.number().int().nonnegative(),
        confirmed: z.number().int().nonnegative(),
        rejected: z.number().int().nonnegative(),
    }),
    recording: z
        .object({ status: z.string().optional(), frames: z.number().nonnegative(), bytes: z.number().nonnegative() })
        .optional(),
});

/**
 * One corrected transcript line, as `transcript --format json` prints it; the service adds `endSec` (the next timed
 * line's start, at least a moment after its own), so a player highlights the line it hears (G-TR-1).
 */
export const transcriptLineSchema = z.object({
    indicator: z
        .object({ names: z.array(z.string()), ignored: z.enum(["meeting-dominance", "stretch-stuck"]).optional() })
        .optional(),
    words: z.array(alignedWordSchema).optional(),
    confidence: z.number().optional(),
    suggestedSpeaker: z.string().optional(),
    /** Set only when the line's name comes from the voice model; the score is the match's cosine. */
    nameSource: z.literal("voice").optional(),
    nameScore: z.number().optional(),
    sourceIndex: z.number().int().nonnegative().optional(),
    questioned: z.boolean().optional(),
    speakerReviewOnly: z.boolean().optional(),
    /** The voice an open guess names the line by: its entry in the answer's `voices` says why. */
    voiceGroup: z.string().optional(),
    guess: z.boolean().optional(),
    band: z.enum(["confirmed", "applied", "guess", "open"]).optional(),
    /** Who stands behind the name shown; `agent` and `provider` are the names the documents mark as unconfirmed. */
    authority: z.enum(["direct", "agent", "derived", "automatic", "provider"]).optional(),
    /** An open speaker question: the label it is about and the answers on offer (the window draws "Who is this?"). */
    unclear: z.object({ label: z.string(), readings: z.array(z.string()) }).optional(),
    /** The voices a confirmed answer heard together on this line. */
    voices: z.array(z.string()).optional(),
    /** A person said that several people speak on this line, and nobody named them. */
    several: z.literal(true).optional(),
    id: z.string().optional(),
    startSec: z.number().optional(),
    endSec: z.number().optional(),
    speakerId: z.number().optional(),
    speaker: z.string(),
    text: z.string(),
});

/** The token per window part (`WindowRevisions`, window-reads.ts); null: the source cannot tell, read it again. */
export const revisionsResultSchema = z.object({
    meeting: z.string(),
    show: z.string(),
    transcript: z.string().nullable(),
    speakers: z.string().nullable(),
    timeline: z.string().nullable(),
});

const hello = defineMethod({
    name: "hello",
    params: helloParamsSchema,
    result: helloResultSchema,
    doc: "Says once who the connection is (role, harness, session). Another protocol is refused with `protocol-mismatch`, another checkout's code or a code change since the start with `code-mismatch`; a CLI then answers in its own process.",
    effect: "read",
});

const list = defineMethod({
    name: "meetings.list",
    params: z
        .object({
            /** Only this project's meetings. */
            project: z.string().min(1).optional(),
            /** Only the newest n, after `project`. */
            limit: z.number().int().positive().optional(),
            /** The whole records instead of the list rows. */
            full: z.boolean().optional(),
        })
        .strict(),
    result: z.union([z.array(meetingListRowSchema), z.array(meetingRecordSchema)]),
    resultName: "MeetingListRow[] | MeetingRecord[]",
    doc: "The meetings, newest first, as `list --json` prints them; full: true answers the whole records (`list --json --full`).",
    effect: "read",
});

export const meetingsSearch = defineMethod({
    name: "meetings.search",
    params: meetingSearchParamsSchema,
    result: meetingSearchResultSchema,
    resultName: "{ hits, total, searched, withoutTranscript, skippedCopies, unreadable }",
    doc: "Find the lines of every meeting that hold all the words, names and terms corrected; each hit has its meeting, time, speaker, text and the command that plays it. CLI twin: meetings search.",
    effect: "read",
});

export const meetingSummaryRead = defineMethod({
    name: "meeting.summary",
    params: z.object({ meeting: meetingRef }).strict(),
    result: summaryReadSchema,
    resultName: "{ meeting, title, state, note?, summary? }",
    doc: "The saved summary of one meeting: decisions, asks with their owner and open questions, each with the transcript lines that show it. state says whether the transcript still reads as it did (current), changed since (older), or cannot be read now (unknown); none is no summary yet. It asks no model. CLI twin: meetings summary.",
    effect: "read",
});

export const meetingSummaryPreview = defineMethod({
    name: "meeting.summary.preview",
    params: z.object({ meeting: meetingRef }).strict(),
    result: summaryPreviewSchema,
    resultName: "{ meeting, title, lines, runs, account?, model?, tokens, maxListPriceUsd?, replaces?, refusal? }",
    doc: "What a new summary would send and cost: the lines, the account and model of the meetings model settings, estimated tokens, the highest list price, the summary it would replace, and why the call would be refused. It asks no model. CLI twin: meetings summary --make, before it asks.",
    effect: "read",
    mcp: { openWorld: true },
});

export const meetingSummaryMake = defineMethod({
    name: "meeting.summary.make",
    params: z.object({ meeting: meetingRef, replace: z.boolean().optional() }).strict(),
    result: summaryMadeSchema,
    resultName: "{ made: true, summary } | { made: false, code, text, call? }",
    doc: "Send the meeting's transcript to the model that the meetings model settings allow, and save its summary. Call it only when the user asked for a summary. Without replace: true a saved summary stays and nothing is sent. A refusal is a value with its code. CLI twin: meetings summary --make.",
    effect: "destructive",
    mcp: { openWorld: true },
});

export const meetingSourcesRead = defineMethod({
    name: "meeting.sources",
    params: z.object({ meeting: meetingRef }).strict(),
    result: meetingSourcesReportSchema,
    resultName:
        "{ meeting, lengthSec, sources: { id, label, ownsWords, facts: { fact, label, state, coveredSec?, count?, text }[] }[], incomplete, marks?, summary }",
    doc: "What each source of a meeting gave: which one gave the words (ownsWords), and per fact (words, channels, speaking, participants, sound) how much of the meeting it covers, or why it covers nothing. incomplete names the facts that all sources together do not cover. marks says whether the speaker marks of our own recorder can be believed. It measures nothing and writes nothing. CLI twin: meetings sources.",
    effect: "read",
});

export const meetingsSourcesCheck = defineMethod({
    name: "meetings.sources.check",
    params: marksCheckParamsSchema,
    result: marksCheckReportSchema,
    resultName:
        "{ since?, summary: { recordings, verdicts, apps, failedReads, shapes, text }, checks: { meeting, start, verdict, text, problems: { code, text }[], platform?, app?, numbers?, compared, reader?, failures, shape?, saved? }[] }",
    doc: "Whether the marks that our own recorder read from the call windows (who speaks, who is muted) can be believed, for one meeting or for every recording since a day. verdict: works, gaps, silent (nobody was ever marked), unread (a call whose window gave nothing) or no-call. numbers compares the marks with the sound, compared with every other source; failures and reader say why ax-tool gave nothing; shape.path is the file with masked trees of the window, to repair a parser from. It opens no window and writes nothing. CLI twin: meetings sources check.",
    effect: "read",
});

export const meetingTranscribePreview = defineMethod({
    name: "meeting.transcribe.preview",
    params: ownWordsParamsSchema,
    result: ownWordsPlanSchema,
    resultName:
        "{ meeting, title, provider, model, remote, language, seconds, speechMeasured, usd, use, replaces?, refusal? }",
    doc: "What writing our own recorder's sound down would do: the model, the seconds of sound, the price (0 for a local model, null when unknown), whether the words become the lines (use: lines) or are only kept for comparison because another source owns the lines, what they replace, and why nothing would run. It runs no model and writes nothing. CLI twin: meetings transcribe --dry-run.",
    effect: "read",
});

export const meetingTranscribeMake = defineMethod({
    name: "meeting.transcribe",
    params: ownWordsParamsSchema,
    result: ownWordsMadeSchema,
    resultName: "{ meeting, use, lines, model, readSec, notes? }",
    doc: "Write our own recorder's sound down with the local model: a recording without another source gets its transcript, and then the engine's job. It takes minutes. A run that stopped goes on where it was. Name a provider that is not local only when the user asked for it: the sound goes to a server and can cost money. Lines with answers on them are never replaced. CLI twin: meetings transcribe.",
    effect: "destructive",
    mcp: { openWorld: true },
});

export const listenPrepare = defineMethod({
    name: "meeting.listen.prepare",
    params: z
        .object({
            meeting: meetingRef,
            group: z.enum(["spot-check", "long-stretch"]),
            count: z.number().int().min(1).max(500).optional(),
            words: z.number().int().min(1).optional(),
            /** long-stretch: a line below this confidence (0 to 1) is unsure enough to ask about; 0.7 by default. */
            below: z.number().min(0).max(1).optional(),
        })
        .strict(),
    result: z.object({ meeting: z.string(), questions: z.array(z.string()) }),
    resultName: "{meeting,questions}",
    doc: "Prepare a categorized listening round without playing audio. Keeps the questions on the record.",
    effect: "reversible",
});
export const voiceEnrol = defineMethod({
    name: "meeting.voice.enrol",
    params: z.object({ meeting: meetingRef }).strict(),
    result: z.object({ samples: z.number(), matched: z.number(), unknown: z.number() }),
    resultName: "{samples,matched,unknown}",
    doc: "Explicitly enrol and score isolated-call remote voice embeddings using a locally installed model and calibrated channels.",
    effect: "reversible",
});

const show = defineMethod({
    name: "meeting.show",
    params: z.object({ ref: meetingRef }).strict(),
    positional: ["ref"],
    result: meetingRecordSchema,
    resultName: "MeetingRecord",
    doc: "Read one stored meeting record. No meeting: `meeting-not-found`; a prefix of two: `meeting-ref`.",
    effect: "read",
});

const transcript = defineMethod({
    name: "meeting.transcript",
    params: z
        .object({
            ref: meetingRef,
            /** Also apply the suggested items at or above the apply bar (a preview). */
            withSuggested: z.boolean().optional(),
            previewThresholds: z.array(z.number().min(0).max(1)).max(12).optional(),
            applyAbove: z.number().min(0).max(1).optional(),
            /** False leaves the dictionary out. */
            dictionary: z.boolean().optional(),
        })
        .strict(),
    positional: ["ref"],
    result: z.object({
        meeting: z.string(),
        entries: z.array(transcriptLineSchema),
        previews: z.array(z.object({ threshold: z.number(), entries: z.array(transcriptLineSchema) })).optional(),
        wordTimings: wordTimingMetadataSchema.optional(),
        /** Why each anonymous voice shows its name: the state, what the sound and the words say, and the lines. */
        voices: z.array(voiceReportSchema).optional(),
        /** What the lines lack, in sentences: sound of our own recording that could not be read. */
        notes: z.array(z.string()).optional(),
    }),
    resultName: "{ meeting, entries: { id?, startSec?, speakerId?, speaker, text }[], voices?, notes? }",
    doc: "The corrected transcript, as `transcript <meeting> --format json` prints it. voices says why each anonymous voice shows its name. A meeting without a transcript source: `no-transcript-source`.",
    effect: "read",
});

const wordTimingsGenerate = defineMethod({
    name: "meeting.wordTimings.generate",
    params: z
        .object({
            ref: meetingRef,
            fromSec: z.number().finite().nonnegative(),
            toSec: z.number().finite().positive(),
            model: wordTimingModelIdSchema,
            language: z
                .string()
                .regex(/^[a-z]{2,3}$/)
                .optional(),
        })
        .strict()
        .refine(
            (value) => value.toSec > value.fromSec && value.toSec - value.fromSec <= 20,
            "Choose a positive window of at most 20 seconds"
        ),
    result: wordTimingGenerateResultSchema,
    doc: "Explicitly generate local ASR word timings for at most 20 seconds, using an already cached model. Saves only exact unambiguous matches; ordinary transcript reads and seeks never run inference.",
    effect: "reversible",
});

const revisions = defineMethod({
    name: "meeting.revisions",
    params: z.object({ ref: meetingRef }).strict(),
    positional: ["ref"],
    result: revisionsResultSchema,
    resultName: "{ meeting, show, transcript, speakers, timeline }",
    doc: "One token per window part, as `revisions <meeting> --json` prints it: an equal token means the part would read the same. Reads no transcript and no frame.",
    effect: "read",
});

/** A decision's request: the meeting, one action, and the reason kept with it (one word for a comment and a reason). */
const decisionParams = z
    .object({
        meeting: meetingRef,
        action: decisionActionSchema,
        /** Why: kept on the journal entry and on each item it decides (`decision.entry.reason`). */
        reason: z.string().optional(),
    })
    .strict();

/** What a decision did: its journal entry (absent when it changed nothing) and each named item it left, with why. */
const decidedSchema = z.object({
    entry: journalEntrySchema.optional(),
    skipped: z.array(skipSchema),
    /** Notes besides the skips: an added finding whose transcript anchor did not match. */
    warnings: z.array(z.string()).optional(),
    /** What a saved answer leaves to ask back, once: show it, and send the picked choice's action. */
    check: answerCheckSchema.optional(),
});

/** What a planned decision reaches beyond the items it names (`DecisionReach`, decision-journal.ts). */
export const decisionReachSchema = z.object({
    /**
     * `role`: `sets` (a target of the question outside the asked span), `look-alike` (settled the same way), `same`
     * (the same question over the same span, closed with it). Each carries its own row (quote, time, play target)
     * and its value before and after; `struck`: the answer this one replaces left it out.
     */
    items: z.array(
        z.object({
            id: z.string(),
            match: z.literal("same"),
            role: z.enum(["sets", "look-alike", "same"]),
            before: z.string().optional(),
            after: z.string().optional(),
            row: reviewRowSchema.optional(),
            struck: z.boolean().optional(),
        })
    ),
    lines: z.number().int().nonnegative().optional(),
    spelling: z
        .object({
            heard: z.string(),
            proposed: z.string(),
            occurrences: z.array(
                z.object({
                    line: z.number().int().nonnegative(),
                    atSec: z.number().nonnegative(),
                    speaker: z.string(),
                    text: z.string(),
                    selected: z.boolean(),
                    primary: z.boolean(),
                    /** Where the line says the heard words: UTF-16 offsets into `text`. */
                    ranges: z.array(
                        z.object({ location: z.number().int().nonnegative(), length: z.number().int().positive() })
                    ),
                })
            ),
            dictionary: z.boolean(),
        })
        .optional(),
    dictionary: z.array(
        z.object({
            project: z.string().optional(),
            heard: z.string(),
            fixed: z.string(),
            seenBefore: z.number().int().nonnegative(),
            teaches: z.boolean(),
            adds: z.literal(true).optional(),
        })
    ),
    /**
     * An `assign`'s other stretches (`AssignReachStretch`, speaker-assign.ts): the same label inside the hint range
     * around it (`hint-range`) or in the sections with the same people present (`present-set`), never "sounds the same".
     */
    stretches: z
        .array(
            z.object({
                label: z.string(),
                fromSec: z.number(),
                toSec: z.number(),
                lines: z.number().int().nonnegative(),
                why: z.enum(["hint-range", "present-set"]),
                /** Lines of it a person's answer already gave to someone else; absent at 0. */
                answered: z.number().int().positive().optional(),
            })
        )
        .optional(),
});

const decisionPlan = defineMethod({
    name: "decision.plan",
    params: decisionParams,
    result: decidedSchema.extend({ reach: decisionReachSchema }),
    resultName: "{ entry?, skipped, reach: { items, lines?, dictionary } }",
    doc: "The decision `decision.apply` would make now, and what it reaches beyond the named items (look-alikes it settles, the lines a spelling changes, the dictionary it teaches), without saving anything. The window asks it before an answer or a spelling with a reach (R22).",
    effect: "read",
});

const decisionApply = defineMethod({
    name: "decision.apply",
    params: decisionParams.extend({
        /**
         * `refuse`: an item someone else decided since the caller saw it refuses the call with `already-decided`, its
         * data naming the items and the entry that decided them (the window). `skip` (the default, the CLI's): such
         * an item is skipped with its reason.
         */
        onDecided: z.enum(["skip", "refuse"]).optional(),
        /** Match the caller's meeting.rows visibility when returning changed rows. */
        lowPriority: z.enum(["hide", "show"]).optional(),
        /**
         * The confirmation request in which the user confirmed an answer an agent relayed (`confirmRelayed`): the
         * decision is then the user's (`request` actor, `relayedBy` the agent), when the request is done with this
         * row ticked and the action decides the agent's entry again unchanged (`replaces`). Refused otherwise.
         */
        confirmedBy: z.object({ request: z.string().min(1) }).optional(),
    }),
    result: decidedSchema.extend({ rows: reviewRowsPatchSchema.optional() }),
    resultName: "{ entry?, skipped, warnings?, check?, rows? }",
    doc: "Makes one decision through the decision journal, as the connection's hello names the actor (window, listen, an agent and its session, or a command), and tells the subscribers `decision.applied` with the entry. Returns changed review rows from the locked before and after snapshots, including indirect choice changes; before values protect later client updates. Older services omit rows and clients reread. `check` asks back once about an answer that is saved: its comment agrees with the suggestion and the answer does not, or a one-word name is nobody known and stayed a comment. Show its message and choices to the person, and send the action of the picked choice; a choice without one needs nothing. Refused when an item is unknown (`failed`) or, with onDecided: refuse, decided already (`already-decided`).",
    effect: "reversible",
});

const decisionRevert = defineMethod({
    name: "decision.revert",
    params: z
        .object({
            meeting: meetingRef,
            /** The entry to undo: `decision.apply`'s entry token, `confirm --json`'s token, an item's `decision.token`. */
            token: z.string().min(1),
            /** Only these of its items (ids or Q12); all of them when absent. A question named brings back its whole answer. */
            items: z.array(z.string().min(1)).optional(),
            reason: z.string().optional(),
        })
        .strict(),
    result: decidedSchema,
    resultName: "{ entry?, skipped }",
    doc: "Undoes one journal entry, or only some of its items, and tells the subscribers `decision.reverted`. Refused with `item-changed` when a later decision changed one of them.",
    effect: "reversible",
});

const journalRead = defineMethod({
    name: "journal.read",
    params: z
        .object({
            meeting: meetingRef,
            /** Only the entries that changed this item (an id or Q12). */
            item: z.string().min(1).optional(),
            limit: z.number().int().positive().optional(),
        })
        .strict(),
    result: z.object({
        meeting: z.string(),
        entries: z.array(journalEntrySchema.extend({ revertedBy: z.string().optional() })),
    }),
    resultName: "{ meeting, entries: JournalEntry & { revertedBy? }[] }",
    doc: "A meeting's decision journal, newest first, as `journal <meeting> --json` prints it: who decided what, when and why, with every item before and after.",
    effect: "read",
});

/** A Moment's request: the meeting, what to play, and the pad around it (the setting's when absent). */
const momentParams = z
    .object({
        meeting: meetingRef,
        target: momentTargetSchema,
        /**
         * Seconds of audio before an item, a range or a selection, and after it unless `padAfterSec` is given;
         * `playback.listen.padBeforeSec` and `padAfterSec` when absent.
         */
        padSec: z.number().min(0).max(60).optional(),
        /** Seconds of audio after it. */
        padAfterSec: z.number().min(0).max(60).optional(),
        /**
         * This tone instead of `playback.listen.tone.sound`: a sine, a preset or a sound file (`play --tone`). It sounds
         * for this call even when `playback.listen.tone.enabled` is off.
         */
        toneSound: toneSoundSettingSchema.optional(),
        /** Overrides the saved tone for this call. False suppresses even an explicitly supplied toneSound. */
        tone: z.boolean().optional(),
        /** False skips the screen frames at the spot. */
        screen: z.boolean().optional(),
        /** At most this long from the span's start (the window's "Clip 5s" on a selection: 5); the pad stays. */
        lengthSec: z.number().positive().max(600).optional(),
    })
    .strict();

/** Why a Moment cannot play: the target's own refusal (then no Moment), or a state of this Mac or meeting. */
const momentCannotSchema = z.object({
    code: z.enum([...MOMENT_ERROR_CODES, ...MOMENT_STATE_CODES]),
    message: z.string(),
});

const momentPlan = defineMethod({
    name: "moment.plan",
    params: momentParams,
    result: z.object({ moment: momentSchema.optional(), cannot: momentCannotSchema.optional() }),
    resultName: "{ moment?: Moment, cannot?: { code, message } }",
    doc: "The Moment of a target (its span, pad, asked spot `spotSec`, tone at `tone.atSec`, and the screen frame with the OCR hit first), and why it cannot play when it cannot: a target refusal (unknown-item, too-long, past-the-end, …: no Moment) or a state (no-audio, recording, no-ffmpeg: the Moment stays). Cuts nothing.",
    effect: "read",
});

const momentClip = defineMethod({
    name: "moment.clip",
    params: momentParams,
    result: momentSchema.extend({ path: z.string() }),
    resultName: "Moment & { path }",
    doc: "The Moment cut to a WAV in the clip cache (a clip cut before for the same recording is used again). Reports `$/progress` while ffmpeg cuts and stops on `$/cancel`; a newer moment.clip on the same connection cancels the older cut (answered with 1013, cancelled). Refused with `unplayable` and data.reason (a moment.plan code). Writes only the cache.",
    effect: "read",
});

export const momentSave = defineMethod({
    name: "moment.save",
    params: momentParams.extend({ title: z.string().trim().min(1).optional(), quote: z.string().optional() }),
    result: z.object({
        entry: meetingContextSchema,
        clip: momentSchema.extend({ path: z.string() }),
        created: z.boolean(),
    }),
    resultName: "{ entry: MeetingContext, clip: Moment & { path }, created }",
    doc: "Saves a clip in the meeting's clips folder and lists it in Context. No tone or padding by default. Repeated saves of the same cut reuse its file and Context entry. Never starts playback.",
    effect: "reversible",
});

const tonePreview = defineMethod({
    name: "tone.preview",
    params: z
        .object({
            /**
             * The sound to hear: a sine `{ hz, sec, volume }`, a preset `{ preset, volume }` or a sound file
             * `{ file, volume }`; the meetings config's `playback.listen.tone.sound` when absent.
             */
            sound: toneSoundSettingSchema.optional(),
        })
        .strict(),
    result: z.object({ path: z.string(), sound: toneSoundSchema }),
    resultName: "{ path, sound: { hz, sec, volume, file?, preset? } }",
    doc: "The tone alone as a WAV in the clip cache, for a sound picker's Play button. A sound file answers hz 0, its file and its length (cut to 2 s).",
    effect: "read",
});

const tonePresets = defineMethod({
    name: "tone.presets",
    params: z.object({}).strict(),
    result: z.object({
        presets: z.array(
            z.object({
                name: z.enum(TONE_PRESET_NAMES),
                label: z.string(),
                kind: z.enum(["sine", "file"]),
                /** The volume it plays at when the setting names none. */
                volume: z.number(),
                /** A sine preset's pitch and length. */
                hz: z.number().optional(),
                sec: z.number().optional(),
                /** A file preset's sound file. */
                file: z.string().optional(),
                /** False when this Mac lacks the preset's file: a picker greys it out. */
                available: z.boolean(),
            })
        ),
    }),
    resultName: "{ presets: { name, label, kind, volume, hz?, sec?, file?, available }[] }",
    doc: "The named tones a sound picker offers: three sines and the Mac's own alert sounds. `config.set` of `global.playback.listen.tone.sound` to `{ preset }` picks one; `tone.preview` plays it.",
    effect: "read",
});

const rulesNames = defineMethod({
    name: "rules.names",
    params: z.object({}).strict(),
    result: z.object({ names: z.record(z.string(), z.string()) }),
    resultName: "{ names: { <rule id>: <sentence> } }",
    doc: "Every rule's one plain sentence by its id: the words a review row shows for its rules, for a window that shows an item's `rules`. An id the table lacks (an older record) has no sentence.",
    effect: "read",
});

const voicePrepare = defineMethod({
    name: "voice.prepare",
    params: z.object({ download: z.literal(true) }).strict(),
    result: z.object({ path: z.string() }),
    resultName: "{ path }",
    effect: "reversible",
    doc: "Explicit public model provisioning through the existing local artifact store. No credentials or paid API.",
});
const voiceEnroll = defineMethod({
    name: "voice.enroll",
    params: z
        .object({
            meeting: z.string().min(1),
            fromSec: z.number().nonnegative(),
            toSec: z.number().positive(),
            channel: z.union([z.literal(0), z.literal(1)]),
            person: z.string().min(1),
            confirmed: z.literal(true),
        })
        .strict(),
    result: z.unknown(),
    resultName: "VoiceMatch",
    effect: "reversible",
    doc: "Enrol this explicitly confirmed single-speaker interval in the meeting-local voice store. Keeps interval, physical channel and exact model identity. An agent caller's interval saves only when the user confirmed it in the confirmation window (its request in the person area's journal); otherwise refused with wrong-actor.",
});
const acousticCollect = defineMethod({
    name: "acoustic.collect",
    params: z.object({ meeting: z.string().min(1) }).strict(),
    result: z.object({ blocks: z.number().int().nonnegative(), layout: z.string() }),
    resultName: "{ blocks, layout }",
    effect: "reversible",
    doc: "Explicitly collect compact acoustic echo evidence. Source audio remains read-only.",
});
const voiceCollect = defineMethod({
    name: "voice.collect",
    params: z.object({ meeting: z.string().min(1) }).strict(),
    result: z.object({ lines: z.number().int().nonnegative(), matched: z.number().int().nonnegative() }),
    resultName: "{ lines, matched }",
    effect: "reversible",
    doc: "Explicitly collect model-matched voice evidence for attribution from confirmed enrolments. Unavailable and ambiguous voices remain unknown.",
});

const acousticParams = z
    .object({ meeting: z.string().min(1), fromSec: z.number().nonnegative(), toSec: z.number().positive() })
    .strict()
    .refine((p) => p.toSec > p.fromSec && p.toSec - p.fromSec <= 60, "Use a positive interval of at most 60 seconds");
const acousticInspect = defineMethod({
    name: "acoustic.inspect",
    params: acousticParams,
    result: z.object({
        quality: z.string(),
        reason: z.string(),
        layout: z.string().optional(),
        metric: echoMetricSchema.optional(),
    }),
    resultName: "{ quality, reason, layout?, metric? }",
    effect: "read",
    doc: "Cached acoustic correlation, lag, raw and residual microphone energy. Unknown means collect explicitly. Linear residual quality is unverified.",
});
const acousticClip = defineMethod({
    name: "acoustic.clip",
    params: acousticParams,
    result: z.object({
        tracks: z.object({ rawMic: z.string(), isolatedCall: z.string(), cleanMic: z.string() }),
        metric: echoMetricSchema,
        quality: z.literal("linear-estimate"),
    }),
    resultName: "{ tracks: { rawMic, isolatedCall, cleanMic }, metric, quality }",
    effect: "reversible",
    doc: "Cut all three derived tracks for a bounded interval. Retains raw microphone and call alongside the linear cleaned estimate; never edits source audio.",
});
const voiceScore = defineMethod({
    name: "voice.score",
    params: z
        .object({
            meeting: z.string().min(1),
            fromSec: z.number().nonnegative(),
            toSec: z.number().positive(),
            channel: z.union([z.literal(0), z.literal(1)]),
        })
        .strict(),
    result: z.object({
        candidates: z.array(z.object({ person: z.string(), score: z.number() })),
        person: z.string().optional(),
        quality: z.enum(["matched", "unknown"]),
        reason: z.string(),
        model: z.string(),
    }),
    resultName: "{ candidates, person?, quality, reason, model }",
    effect: "read",
    doc: "Local CAM++ scoring against confirmed enrolments. Missing model is unavailable, ambiguous identities stay unknown; cosine scores are not probabilities. Never downloads.",
});

const meetingAudio = defineMethod({
    name: "meeting.audio",
    params: z.object({ meeting: meetingRef }).strict(),
    result: z.object({
        path: z.string(),
        /** Audio streams: one plays as the file; more are mixed into rolling Moments. */
        tracks: z.number().int().nonnegative(),
        channels: z.number().int().nonnegative(),
        durationSec: z.number().nonnegative(),
    }),
    resultName: "{ path, tracks, channels, durationSec }",
    doc: "The meeting's recording on this Mac, from ffprobe: the window plays it directly when it has one track (an instant seek, R3, R4). Refused with `unplayable` (no-audio) when no source keeps it.",
    effect: "read",
});

const indicatorEvidenceSchema = z.object({ summary: z.array(z.string()), lines: z.string() });

const speakerSpanSchema = z.object({ fromSec: z.number(), toSec: z.number(), turns: z.number() });

const meetingSpeakers = defineMethod({
    name: "meeting.speakers",
    params: z
        .object({
            meeting: meetingRef,
            /** A silence this long ends a span (`speakers stats --gap`); 120 s when absent. */
            evidence: z.boolean().optional(),
            gapSec: z.number().positive().optional(),
            /** The attendance source (`zoom`, `meet`…); the record's when absent. */
            attendance: z.string().min(1).optional(),
        })
        .strict(),
    result: z.object({
        meeting: z.string(),
        gapSec: z.number(),
        /** False when no line has a time: then the lanes show nothing, only counts. */
        timed: z.boolean(),
        speakers: z.array(
            z.object({
                label: z.string(),
                speakerId: z.number().optional(),
                /** `recorder`: the `self` label of a meeting someone else recorded (an imported export). */
                origin: z.enum(["platform", "llm", "self", "recorder", "unknown"]),
                turns: z.number(),
                lines: z.number(),
                words: z.number(),
                spokenSec: z.number(),
                firstSec: z.number().optional(),
                lastSec: z.number().optional(),
                spans: z.array(speakerSpanSchema),
                /** Each turn by itself (what the talk-time lanes draw); `spans` join turns up to `gapSec` apart. */
                talk: z.array(speakerSpanSchema),
                leaves: z.array(z.custom<SpeakerLeave>((value) => typeof value === "object" && value !== null)),
            })
        ),
        /**
         * Hints (`SpeakerHint`, src/utils/transcribe/speakers.ts): each names its kind, label and strength; the
         * attendance hints carry ranges with fromSec, toSec and present.
         */
        hints: z.array(z.custom<SpeakerHint>((value) => typeof value === "object" && value !== null)),
        /** The stretches given to a person (`assign`), each a label's lines; absent when the meeting has none. */
        assignments: z.array(speakerAssignmentSchema).optional(),
        evidence: indicatorEvidenceSchema.optional(),
    }),
    resultName: "{ meeting, gapSec, timed, speakers: SpeakerStat[], hints: SpeakerHint[], assignments? }",
    doc: "Per label its turns, spoken time and spans, and the hints against labels with their ranges (fromSec, toSec, present), as `speakers stats --json` prints them: the Speakers tab's talk-time lanes and range chips.",
    effect: "read",
});

const captureIntervalSchema = z.object({ fromSec: z.number(), toSec: z.number() });
const screenCoverageShape = {
    /** Omitted is unknown coverage; [] is known no captured time. Uses the transcript clock, without frame inference. */
    recordingSpans: z.array(captureIntervalSchema).optional(),
    /** Intersected with recordingSpans; omitted if any recording interval lacks display evidence, including legacy history. */
    displaySpans: z.array(captureIntervalSchema.extend({ displayId: z.number() })).optional(),
};

const meetingScreen = defineMethod({
    name: "meeting.screen",
    params: z
        .object({
            meeting: meetingRef,
            fromSec: z.number().min(0).optional(),
            toSec: z.number().min(0).optional(),
            /** Only this display's frames. */
            display: z.number().int().optional(),
        })
        .strict(),
    result: z.object({
        meeting: z.string(),
        /** False without a screen recording: no pane, and the dock keeps its height (G-SCR-2). */
        recorded: z.boolean(),
        ...screenCoverageShape,
        displays: z.array(z.object({ id: z.number().optional(), name: z.string().optional(), frames: z.number() })),
        frames: z.array(
            z.object({
                file: z.string(),
                path: z.string(),
                meetingSec: z.number(),
                inPause: z.literal(true).optional(),
                displayId: z.number().optional(),
                focusedDisplayId: z.number().optional(),
                width: z.number(),
                height: z.number(),
                lineCount: z.number(),
            })
        ),
    }),
    resultName:
        "{ meeting, recorded, displays, frames, recordingSpans?: { fromSec, toSec }[], displaySpans?: { displayId, fromSec, toSec }[] }",
    doc: "Screen frames by time between fromSec and toSec (all without them), plus full saved capture intervals on the same transcript clock. Intervals are independent of frame spacing and are not clipped to the frame query. Omitted coverage is unknown; an empty array is known no captured time. Display intervals are intersected with recording intervals and omitted when any captured interval lacks display evidence.",
    effect: "read",
});

const ocrBoxSchema = z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    text: z.string(),
    confidence: z.number(),
});

const meetingTimeline = defineMethod({
    name: "meeting.timeline",
    params: z
        .object({
            meeting: meetingRef,
            all: z.boolean().optional(),
            frame: z.string().optional(),
        })
        .strict(),
    result: z.object({
        meeting: z.string(),
        folder: z.string(),
        ...screenCoverageShape,
        displays: z.array(z.object({ id: z.number().optional(), name: z.string().optional(), frames: z.number() })),
        frames: z.array(
            z.object({
                file: z.string(),
                path: z.string(),
                at: z.string(),
                meetingSec: z.number(),
                inPause: z.literal(true).optional(),
                displayId: z.number().optional(),
                focusedDisplayId: z.number().optional(),
                width: z.number(),
                height: z.number(),
                lineCount: z.number(),
                changed: z.array(ocrBoxSchema),
                lines: z.array(ocrBoxSchema).optional(),
                pending: z.literal(true).optional(),
            })
        ),
        pending: z.number(),
        focusSpans: z
            .array(z.object({ displayId: z.number(), fromSec: z.number(), toSec: z.number().optional() }))
            .optional(),
    }),
    resultName: "ScreenTimeline",
    doc: "Screen frames with changed OCR boxes, or every OCR line with all or a selected frame. Matches screen --timeline --json.",
    effect: "read",
});

const meetingWaveform = defineMethod({
    name: "meeting.waveform",
    params: z
        .object({
            meeting: meetingRef,
            fromSec: z.number().min(0).optional(),
            toSec: z.number().min(0).optional(),
            /** How many peaks the span is cut into. */
            buckets: z.number().int().min(1).max(4000),
        })
        .strict(),
    result: z.object({
        meeting: z.string(),
        fromSec: z.number(),
        toSec: z.number(),
        /** The loudest 100 ms of each bucket, 0 to 1 of the recording's loudest; empty when `cannot`. */
        peaks: z.array(z.number()),
        cannot: z.object({ code: z.enum(["no-audio", "no-ffmpeg", "mono"]), message: z.string() }).optional(),
    }),
    resultName: "{ meeting, fromSec, toSec, peaks: number[], cannot? }",
    doc: "Peaks of the recording for the whole-conversation strip and the zoomed timeline (R47), from the channel energy kept per meeting (rebuilt only when the recording is newer).",
    effect: "read",
});

const audioPlan = defineMethod({
    name: "sourceAudio.plan",
    params: z.object({}).strict(),
    result: sourceAudioPlanSchema,
    effect: "read",
    doc: "Read-only local provider/legacy/owned source audio reconciliation. Never fetches remote media.",
});
const audioApply = defineMethod({
    name: "sourceAudio.apply",
    params: z.object({ plan: sourceAudioPlanSchema }).strict(),
    result: z.array(
        z.object({ sourceId: z.string(), sourceMeetingId: z.string(), recordId: z.string(), status: z.string() })
    ),
    effect: "reversible",
    doc: "Explicitly apply a revalidated source audio preservation plan.",
});

const overview = defineMethod({
    name: "meetings.overview",
    params: z.object({ days: z.number().positive().optional() }).strict(),
    result: z.custom<MeetingsOverview>((value) => typeof value === "object" && value !== null),
    resultName: "MeetingsOverview",
    doc: "The meetings of the last days (14 when absent) with what each waits for, as `overview --json` prints it.",
    effect: "read",
});

export const questionsQueue = defineMethod({
    name: "questions.queue",
    params: z.object({ project: z.string().min(1).optional(), limit: z.number().int().min(1).optional() }).strict(),
    result: questionQueueSchema,
    doc: `The open speaker questions of every meeting, or the ones whose answer reaches a meeting of one project, as \`queue --json\` prints them: the one that reaches the most open lines first, ${QUEUE_LIMIT} unless limit says more, and total counts all of them. A project that no meeting has: \`no-project-meetings\`.`,
    effect: "read",
});

const configRead = defineMethod({
    name: "config.read",
    params: z.object({ path: z.string().min(1).optional() }).strict(),
    result: z.object({ path: z.string(), value: z.unknown() }),
    resultName: "{ path, value }",
    doc: "The meetings config file's path and the value at a dotted path (the whole config without one), as `config show --json` prints it. An unknown path is refused.",
    effect: "read",
});

const configChangeResult = z.object({ path: z.array(z.string()), value: z.unknown() });

const configSet = defineMethod({
    name: "config.set",
    params: z
        .object({
            path: z.string().min(1),
            value: z.unknown(),
            /** The value this change replaces; refused with `config-stale` when another editor changed it. */
            expect: z.unknown().optional(),
        })
        .strict(),
    result: configChangeResult,
    resultName: "{ path: string[], value }",
    doc: "Sets one meetings config value, as `config set --json` does; an engine value (pad, tone, longestClipSec) applies from the next clip.",
    effect: "reversible",
});

const configUnset = defineMethod({
    name: "config.unset",
    params: z.object({ path: z.string().min(1), expect: z.unknown().optional() }).strict(),
    result: configChangeResult,
    resultName: "{ path: string[], value }",
    doc: "Puts one meetings config value back to its default, as `config unset --json` does.",
    effect: "reversible",
});

const configEdit = defineMethod({
    name: "config.edit",
    params: z.object({ edits: z.array(configEditSchema).min(1) }).strict(),
    result: z.array(configChangeResult),
    resultName: "{ path: string[], value }[]",
    doc: "Several meetings config changes in one write, all or none, as `config edit --json` does (the settings page saves a project's match rules, its source folders among them, this way). An edit with `expect` is refused with `config-stale` when another editor changed its value.",
    effect: "reversible",
});

/** One source line of the transcript, uncut, as a window row shows it. */
const windowDecidedLineSchema = z.object({
    index: z.number().int().nonnegative(),
    startSec: z.number().optional(),
    endSec: z.number().optional(),
    speaker: z.string(),
    text: z.string(),
});

/** What the engine measured for one source line; a missing measurement is an absent field. */
const windowLineEvidenceSchema = z.object({
    index: z.number().int().nonnegative(),
    startSec: z.number(),
    endSec: z.number(),
    swapSkippedBy: z.array(z.string()).optional(),
    noRemotePresent: z.literal(true).optional(),
    micShare: z.number().min(0).max(1).optional(),
    callRms: z.number().nonnegative().optional(),
    echoOfCall: z.number().min(0).max(1).optional(),
    acousticQuality: z.enum(["linear-estimate", "quiet", "insufficient"]).optional(),
});

const meetingRows = defineMethod({
    name: "meeting.rows",
    params: z
        .object({
            meeting: meetingRef,
            /** `show` keeps the open questions under `playback.listen.minPriority`; `hide` (the default) counts them. */
            lowPriority: z.enum(["hide", "show"]).optional(),
            applyAbove: z.number().min(0).max(1).optional(),
        })
        .strict(),
    result: reviewRowsSchema.extend({
        /**
         * A failed attendance lookup in one short sentence; its full text with the fixing commands is the detail. Both
         * are absent when the attendance was read or never tried.
         */
        attendanceWarning: z.string().optional(),
        attendanceDetail: z.string().optional(),
        /** One entry per source line; absent when the transcript is unreadable or nothing was measured. */
        lineEvidence: z.array(windowLineEvidenceSchema).optional(),
        /** The decided lines and impact of each question row; absent without a readable transcript or questions. */
        questionDetails: z
            .array(
                z.object({
                    id: z.string(),
                    decidedLines: z.array(windowDecidedLineSchema),
                    impact: z.object({
                        lines: z.number().int().nonnegative(),
                        words: z.number().int().nonnegative(),
                        sameDoubtLines: z.number().int().nonnegative(),
                    }),
                    /** An open question's other lines, which its clip does not play: an answer leaves them as they are. */
                    notPlayedLines: z.array(windowDecidedLineSchema).optional(),
                    /** The lines whose guess the answer raised: the rest of the voice, when it was asked about a voice. */
                    raisedLines: z.array(windowDecidedLineSchema).optional(),
                })
            )
            .optional(),
    }),
    resultName: "{ meeting, rows: ReviewRow[], hidden, attendanceWarning?, lineEvidence?, questionDetails? }",
    doc: "The review rows (`meetings rows --json`): one per item in the order `listen` asks, each with its question as parts (who, said, when, asks, settles, reason), its typed choices with confidence, its edit kind, what it needs, its sources, its Moment and its last decision. A decided row keeps its place. Optional: `attendanceWarning` (why attendance could not be read), `lineEvidence` (per source line: swaps that skipped it, no remote present, microphone share, call level and echo) and `questionDetails` (per question: the lines its answer names, their impact, the lines its clip does not play and the lines whose guess the answer raised). A missing field or measurement was not available, never a negative result.",
    effect: "read",
});

const commentStage = defineMethod({
    name: "comment.stage",
    params: z
        .object({
            meeting: meetingRef,
            /** What the comment is on: the selected words (`selection`), or any Moment target. */
            target: momentTargetSchema,
            text: z.string().trim().min(1),
            /** The selected words as the window shows them; the listening agent reads them with the comment. */
            quote: z.string().trim().min(1).optional(),
        })
        .strict(),
    result: meetingCommentSchema,
    resultName: "MeetingComment",
    doc: "Stages a comment for the agent that listens to the meeting, kept in the meeting's comments.ndjson until it is sent or unstaged (a closed window loses none). Its id is `c1`, `c2`, … in the order comments were staged.",
    effect: "reversible",
});

const commentList = defineMethod({
    name: "comment.list",
    params: z.object({ meeting: meetingRef }).strict(),
    result: z.object({
        meeting: z.string(),
        comments: z.array(meetingCommentSchema),
        /** The `listen --subscribe-answers --with-comments` processes that run now: who a send reaches (G60). */
        listeners: z.array(commentListenerSchema),
    }),
    resultName: "{ meeting, comments, listeners }",
    doc: "The meeting's staged and sent comments, in the order they were staged, and who listens now.",
    effect: "read",
});

const commentUnstage = defineMethod({
    name: "comment.unstage",
    params: z.object({ meeting: meetingRef, id: z.string().min(1) }).strict(),
    result: meetingCommentSchema,
    resultName: "MeetingComment",
    doc: "Takes a staged comment back and answers it as it was. Refused with `unknown-comment`, or `already-sent` for a sent one (the listening agent has it).",
    effect: "reversible",
});

const commentRead = defineMethod({
    name: "comment.read",
    params: z.object({ meeting: meetingRef, id: z.string().min(1) }).strict(),
    result: meetingCommentSchema,
    resultName: "MeetingComment",
    doc: "Acknowledge a sent comment before acting on it. A delivery is not a read. Refuses a withdrawn comment.",
    effect: "destructive",
});

const commentWithdraw = defineMethod({
    name: "comment.withdraw",
    params: z.object({ meeting: meetingRef, id: z.string().min(1) }).strict(),
    result: meetingCommentSchema,
    resultName: "MeetingComment",
    doc: "Withdraw a comment until a receiver acknowledges it. Live followers receive a comment-withdrawn retraction.",
    effect: "destructive",
});

const commentSend = defineMethod({
    name: "comment.send",
    params: z
        .object({
            meeting: meetingRef,
            /** Only these staged comments; absent: every staged one. */
            ids: z.array(z.string().min(1)).min(1).optional(),
            reason: z.string().optional(),
            /** Keep them staged when the receiver disconnected before Send. */
            requireListener: z.boolean().optional(),
        })
        .strict(),
    result: z.object({
        sent: z.array(meetingCommentSchema),
        /** Who listened when they were sent; none: they wait in the file for the next listener with --from-start. */
        listeners: z.array(commentListenerSchema),
        /** The journal entry of the send (kind `comment`); absent when nothing was staged. */
        entry: journalEntrySchema.optional(),
    }),
    resultName: "{ sent, listeners, entry? }",
    doc: "Sends the staged comments to the listening agent: each `listen --subscribe-answers --with-comments` prints them, the journal keeps an entry of kind `comment` (it cannot be undone), and the subscribers hear `comment.sent`. Refused with `unknown-comment` or `already-sent` for an id it cannot send.",
    effect: "destructive",
});

/** A person of the people directory (`KnownPerson`, src/utils/meetings/people-directory.ts). */
export const knownPersonSchema = z.object({
    /** `email:<address>` or `name:<name tokens>`: what the other people methods take as a person. */
    id: z.string(),
    name: z.string(),
    email: z.string().optional(),
    self: z.literal(true).optional(),
    aliases: z.array(z.string()),
    sources: z.array(z.enum(PERSON_SOURCE_KINDS)),
    /** Why this place in the list: present at the moment, in the meeting, in other meetings, Contacts, own. */
    rank: z.enum(PERSON_RANKS),
    meetings: z.number().int().nonnegative(),
    lastSeen: z.string().optional(),
    projects: z.array(z.string()),
    organization: z.string().optional(),
    note: z.string().optional(),
    /** The merge it is made of: `people.unmerge` with this token splits it. */
    merge: z.string().optional(),
    hidden: z.literal(true).optional(),
}) satisfies z.ZodType<KnownPerson>;

/** A person as a people method names one: an id (`email:…`, `name:…`), an email, or a name. */
const personRef = z.string().trim().min(1);

const peopleKnown = defineMethod({
    name: "people.known",
    params: z
        .object({
            /** What was typed: case and accents do not matter. Empty lists everyone. */
            query: z.string().default(""),
            /** Rank for this meeting: its people first. */
            meeting: meetingRef.optional(),
            /** And for this moment of it: the people in the call then first of all. */
            atSec: z.number().min(0).optional(),
            limit: z.number().int().min(1).max(500).optional(),
            includeHidden: z.boolean().optional(),
        })
        .strict(),
    result: z.object({
        query: z.string(),
        people: z.array(knownPersonSchema),
        /** How many matched before the limit. */
        total: z.number().int().nonnegative(),
        /** Each source's state: `refused` and `off` carry the reason a picker shows (never an empty list). */
        sources: z.array(
            z.object({
                kind: z.enum(PERSON_SOURCE_KINDS),
                state: z.enum(["ok", "off", "refused", "failed"]),
                reason: z.string().optional(),
            })
        ),
    }) satisfies z.ZodType<KnownPeople>,
    resultName: "{ query, people: KnownPerson[], total, sources }",
    doc: "The people the directory knows from the meetings, the projects, Contacts and the people book, matching the query with case and accents folded, ranked: present at atSec in the meeting, then that meeting's people, then other meetings by count and recency, then Contacts, then own entries. Nothing is preselected. The person picker (R23, R44) and the Contacts view (R24) ask it.",
    effect: "read",
});

const peopleMeetings = defineMethod({
    name: "people.meetings",
    params: z.object({ person: personRef }).strict(),
    result: z.object({
        person: knownPersonSchema,
        meetings: z.array(
            z.object({
                meeting: z.string(),
                title: z.string(),
                start: z.string(),
                as: z.array(z.enum(MEETING_ROLES)),
                present: z.array(z.object({ fromSec: z.number(), toSec: z.number() })),
                labels: z.array(z.string()),
            })
        ),
    }),
    resultName: "{ person, meetings: MeetingAppearance[] }",
    doc: "Every meeting that names this person, newest first, with roles, speaker labels and attendance spans. Unlike the picker this is not limited to recent meetings.",
    effect: "read",
});

const ownEntryResultSchema = z.object({
    name: z.string(),
    email: z.string().optional(),
    note: z.string().optional(),
    addedAt: z.string(),
});

const peopleAdd = defineMethod({
    name: "people.add",
    params: z
        .object({
            name: z.string().trim().min(1),
            email: z.string().trim().min(1).optional(),
            note: z.string().optional(),
        })
        .strict(),
    result: z.object({
        person: knownPersonSchema,
        entry: ownEntryResultSchema,
        /** False when the book had them already: the email and note were added to their entry. */
        added: z.boolean(),
        /** True when they were hidden and adding showed them again. */
        shown: z.boolean(),
    }),
    resultName: "{ person, entry, added, shown }",
    doc: "Adds a person by hand to the people book (the picker's \"Add 'X' as new speaker\", `people add`). A person the book has gains the email and note instead.",
    effect: "reversible",
});

export const peopleDevices = defineMethod({
    name: "people.devices.list",
    params: z.object({ offers: z.boolean().optional(), meeting: meetingRef.optional() }).strict(),
    result: z.object({ devices: z.array(roomDeviceSchema), offers: z.array(roomDeviceOfferSchema) }),
    doc: "Return confirmed room devices. Request offers for their supporting meetings, optionally scoped to one meeting.",
    effect: "read",
});

export const decideRoomDevice = defineMethod({
    name: "people.devices.decide",
    params: z.discriminatedUnion("action", [
        roomDeviceSchema.extend({ action: z.literal("map"), reverses: z.uuid().optional() }).strict(),
        z.object({ action: z.literal("undo"), account: roomDeviceSchema.shape.account, reverses: z.uuid() }).strict(),
        roomDeviceSchema
            .pick({ account: true })
            .extend({ action: z.literal("unmap") })
            .strict(),
        roomDeviceOfferSchema
            .omit({ question: true, titles: true })
            .extend({
                action: z.literal("answer"),
                meeting: meetingRef.optional(),
                yes: z.boolean(),
            })
            .strict(),
    ]),
    result: z.object({ changed: z.boolean(), device: roomDeviceSchema.nullable(), token: z.uuid().optional() }),
    doc: "Record the owner's map, unmap or yes/no answer in the people book. Answers name the offer's group and supporting meetings. Undo reverses the current decision token.",
    effect: "reversible",
});

const peopleHide = defineMethod({
    name: "people.hide",
    params: z
        .object({
            person: personRef,
            /** False shows a hidden person again. */
            hidden: z.boolean().optional(),
        })
        .strict(),
    result: z.object({ person: knownPersonSchema, changed: z.boolean() }),
    resultName: "{ person, changed }",
    doc: "Hides a person from every list of the directory, or shows them again. Refused with `unknown-person` or `ambiguous-person`.",
    effect: "reversible",
});

const mergeParams = z
    .object({
        a: personRef,
        b: personRef,
        /** The name the merged person shows; the first person's when absent. */
        name: z.string().trim().min(1).optional(),
    })
    .strict();

const mergePlanSchema = z.object({
    people: z.tuple([knownPersonSchema, knownPersonSchema]),
    name: z.string(),
    /** The meetings that name either person; `people`: which of the two (0, 1) each names. */
    meetings: z.array(
        z.object({
            id: z.string(),
            title: z.string(),
            start: z.string(),
            people: z.array(z.union([z.literal(0), z.literal(1)])),
            as: z.array(z.enum(MEETING_ROLES)),
        })
    ),
    /** The speaker labels renamed to either person: they show as the merged person. */
    labels: z.array(z.object({ meeting: z.string(), label: z.string(), name: z.string() })),
}) satisfies z.ZodType<MergePlan>;

const peoplePlanMerge = defineMethod({
    name: "people.planMerge",
    params: mergeParams,
    result: mergePlanSchema,
    resultName: "{ people, name, meetings, labels }",
    doc: "What merging two people would do, without writing anything: the meetings that name either one and the speaker labels renamed to them (R24: a merge first asks, naming the meetings). No meeting record changes on a merge.",
    effect: "read",
});

const peopleMergeSchema = z.object({
    token: z.string(),
    people: z.tuple([
        z.object({ name: z.string(), email: z.string().optional() }),
        z.object({ name: z.string(), email: z.string().optional() }),
    ]),
    name: z.string(),
    at: z.string(),
});

const peopleMerge = defineMethod({
    name: "people.merge",
    params: mergeParams,
    result: z.object({ merge: peopleMergeSchema, plan: mergePlanSchema }),
    resultName: "{ merge: { token, people, name, at }, plan }",
    doc: "Merges two people into one in the people book: an alias every reader of the directory applies, so no meeting record changes. `people.unmerge` with its token splits them again.",
    effect: "reversible",
});

const peopleUnmerge = defineMethod({
    name: "people.unmerge",
    params: z.object({ token: z.string().trim().min(1) }).strict(),
    result: z.object({ merge: peopleMergeSchema }),
    resultName: "{ merge }",
    doc: "Splits a merge again by its token. Refused with `unknown-merge` for a token the book does not have.",
    effect: "reversible",
});

/**
 * A known project's name as a command takes it: the handler checks its letters with the config's schema, so a refusal
 * reads as the command's did.
 */
const projectName = z.string();

const projectsAdd = defineMethod({
    name: "projects.add",
    params: z.object({ name: projectName }).strict(),
    result: z.object({ name: z.string(), added: z.boolean() }),
    resultName: "{ name, added }",
    doc: "Adds a known project, as `projects add` does; added is false when it was known already.",
    effect: "reversible",
});

const projectsRename = defineMethod({
    name: "projects.rename",
    params: z.object({ from: projectName, to: projectName }).strict(),
    result: projectRenameSchema,
    resultName: "{ from, to, meetings }",
    doc: "Renames a project everywhere it is named (its settings, dictionary, source folder pairings and its meetings), as `projects rename --json` does. Renaming it back undoes it.",
    effect: "reversible",
});

const projectsRemove = defineMethod({
    name: "projects.remove",
    params: z
        .object({
            name: projectName,
            /** Leave the meetings that have it without a project; without it, such a project is refused. */
            unassign: z.boolean().optional(),
        })
        .strict(),
    result: projectRemovalSchema,
    resultName: "{ name, unassigned, backup }",
    doc: "Removes a project, kept in a backup file first, as `projects remove --json` does. Refused while meetings have it, unless unassign; a waiting folder question that names it is withdrawn from the decision inbox.",
    effect: "destructive",
    reaches: ["user"],
});

const projectsRestore = defineMethod({
    name: "projects.restore",
    params: z
        .object({
            /** The `backup` a `projects.remove` answered: a file in the removal backups folder, never another path. */
            backup: z.string().min(1),
        })
        .strict(),
    result: projectRestoreSchema,
    resultName: "{ name, meetings, sources }",
    doc: "The Undo of `projects.remove`, as `projects restore --json` does: the removed block, its source pairings and the project of the meetings it left without one come back from the backup. Refused while a project of that name exists; a meeting given another project since keeps it.",
    effect: "reversible",
});

const projectsLabels = defineMethod({
    name: "projects.labels",
    params: z
        .object({
            project: projectName,
            add: z.array(z.string()).optional(),
            remove: z.array(z.string()).optional(),
        })
        .strict(),
    result: z.object({ project: z.string(), labels: z.array(z.string()) }),
    resultName: "{ project, labels }",
    doc: "A project's known labels; add and remove change them, as `projects labels` does. A project nobody knows is refused, unless add makes it.",
    effect: "reversible",
});

const projectsMode = defineMethod({
    name: "projects.mode",
    params: z.object({ project: projectName, ...modeChange }).strict(),
    result: projectModeReportSchema,
    resultName: "{ project, mode?, commands: { suggest, finish }, choices, defaults }",
    doc: "A project's engine mode, as `projects mode --json` prints it: the saved mode, what each command runs on a meeting of the project that saves none, every mode to pick from (id, title, description) and each command's default. mode saves one; clear removes it. An unknown project is refused.",
    effect: "reversible",
});

const projectsUnpair = defineMethod({
    name: "projects.unpair",
    params: z
        .object({
            /** A calendar entry id: the pairings it made, in every project (another source's pairing stays). */
            entry: z.string().min(1).optional(),
            /** With person: this person leaves this project, whatever paired them. */
            project: projectName.optional(),
            person: pairedPersonRefSchema.optional(),
            /** With project and person: remove only this source, as returned by a pairing operation. */
            by: pairedBySchema.optional(),
        })
        .strict()
        .refine((value) => !value.by || (!!value.project && !!value.person && !value.entry), {
            message: "A source-specific unpair needs project and person, without entry.",
        }),
    result: z.object({ removed: z.array(unpairedSchema) }),
    resultName: "{ removed: { project, name, email?, left }[] }",
    doc: "Removes project pairings: the ones a calendar entry made (entry), or one person from one project (project and person). Optional by removes only that recorded source and preserves other sources. Refused without a target.",
    effect: "destructive",
});

const projectsPreview = defineMethod({
    name: "projects.preview",
    params: z
        .object({
            /** Match rules a person is editing, in place of the saved ones of the projects it names. */
            draft: matchDraftSchema.optional(),
            /** The newest meetings to check (20 when absent). */
            limit: z.number().int().min(1).optional(),
        })
        .strict(),
    result: z.array(matchPreviewRowSchema),
    resultName: "MatchPreviewRow[]",
    doc: "Which project each recent meeting matches by the saved rules and by a draft of them, as `projects preview --json` prints it. Reads only.",
    effect: "read",
});

const projectsSuggestions = defineMethod({
    name: "projects.suggestions",
    params: z.object({}).strict(),
    result: projectSuggestionsSchema,
    resultName: "{ folders, calendars, titleWords, labels }",
    doc: "The values the settings page offers while a project's rules are typed: each source's folders, the Calendar app's calendars, title words and labels already in use. A list that could not be read says why in its reason. Reads only.",
    effect: "read",
});

const projectsMeetingPeople = defineMethod({
    name: "projects.meetingPeople",
    params: z.object({ project: projectName }).strict(),
    result: z.array(projectMeetingPersonSchema),
    resultName: "{ name, email?, meetings, last }[]",
    doc: "The people of the meetings that have the project (their calendar entry, attendance and named speakers) who are not paired with it yet, most frequent first. Reads only.",
    effect: "read",
});

const projectsPairFromMeetings = defineMethod({
    name: "projects.pairFromMeetings",
    params: z
        .object({
            project: projectName,
            /** Only these people; absent pairs every person `projects.meetingPeople` lists. */
            people: z.array(pairedPersonRefSchema).optional(),
            /** Only people of this meeting, which must still have the named project. */
            meeting: z.string().min(1).optional(),
        })
        .strict(),
    result: pairedFromMeetingsSchema,
    resultName: "{ project, paired: { name, email?, by }[] }",
    doc: "Pairs previously unpaired people of the project's meetings in one write. Optional meeting limits the operation to that meeting. Returns only added pairings with their source; projects.unpair with project, person and by undoes just that source. Unknown projects or a meeting that changed project are refused.",
    effect: "reversible",
});

/** A dictionary level: a project's, or the global one when absent. */
const dictionaryProject = projectName.optional();

const dictionaryShow = defineMethod({
    name: "dictionary.show",
    params: z.object({ project: dictionaryProject }).strict(),
    result: dictionaryShowSchema,
    resultName: "{ project, abbrExpansion, entries }",
    doc: "The merged dictionary (the global one, then the project's), each entry with its level, as `dictionary show --json` prints it. An unknown project is refused.",
    effect: "read",
});

const dictionaryAdd = defineMethod({
    name: "dictionary.add",
    params: z
        .object({
            entry: dictionaryEntrySchema,
            /** The project's dictionary instead of the global one; a new name joins the known projects. */
            project: dictionaryProject,
            /** A rename: the entry with this value is replaced in one write, in its place. */
            replace: z.string().optional(),
            /** Only add it: an entry with that value in the level is refused with `dictionary-exists` (an Undo's add). */
            ifAbsent: z.boolean().optional(),
        })
        .strict(),
    result: z.object({
        entry: dictionaryEntrySchema,
        /** `global` or `project <name>`. */
        level: z.string(),
        /** The project joined the known projects with this entry. */
        projectAdded: z.boolean(),
        /** The value of the entry it replaced (a rename). */
        replaced: z.string().optional(),
    }),
    resultName: "{ entry, level, projectAdded, replaced? }",
    doc: "Adds or replaces a dictionary entry, as `dictionary add` does. A refused entry changes nothing.",
    effect: "reversible",
});

const dictionaryRemove = defineMethod({
    name: "dictionary.remove",
    params: z.object({ value: z.string(), project: dictionaryProject }).strict(),
    result: z.object({ value: z.string(), level: z.string(), removed: z.boolean() }),
    resultName: "{ value, level, removed }",
    doc: "Removes a dictionary entry by its value, as `dictionary remove` does; removed is false when the level did not have it.",
    effect: "reversible",
});

const dictionaryTest = defineMethod({
    name: "dictionary.test",
    params: z
        .object({
            phrase: z.string(),
            project: dictionaryProject,
            entry: dictionaryEntrySchema.optional(),
            /** With a meeting, the answer also lists the lines of that meeting the draft entry would change. */
            meeting: meetingRef.optional(),
            /** The most changed lines the answer lists (default 200); `totalChanged` still counts every one. */
            limit: z.number().int().positive().optional(),
        })
        .strict(),
    result: phraseTestSchema.extend({
        lines: z
            .array(windowDecidedLineSchema.omit({ text: true }).extend({ before: z.string(), after: z.string() }))
            .optional(),
        /** With `lines`: how many lines the draft changes in all. */
        totalChanged: z.number().int().nonnegative().optional(),
        /** True when `lines` stops at `limit` before `totalChanged`. */
        truncated: z.boolean().optional(),
    }),
    resultName: "{ phrase, text, fired, suggestions, counts, lines?, totalChanged?, truncated? }",
    doc: "What the scope's dictionary does to one phrase, with each entry that fired, as `dictionary test --json` prints it. With `meeting`, also the first `limit` (default 200) lines of that meeting the draft entry would change, before and after, with `totalChanged` and `truncated: true` when more changed. Reads only.",
    effect: "read",
});

const meetingSeatsSuggest = defineMethod({
    name: "meeting.seats.suggest",
    params: z
        .object({
            meeting: meetingRef,
            room: z.array(roomSeatSchema).optional(),
            remote: z.array(z.union([z.string().trim().min(1), remoteSeatSchema])).optional(),
        })
        .strict(),
    result: z.object({
        meeting: z.string(),
        current: storedMeetingSeatsSchema.nullable(),
        suggestion: z.object({
            seats: meetingSeatsSchema,
            deviceOffers: z.array(roomDeviceOfferSchema).optional(),
            people: z.array(
                z.object({
                    name: z.string(),
                    seat: z.enum(["room", "remote", "unsure"]),
                    reason: z.string(),
                    confidence: z.number().min(0).max(1),
                })
            ),
        }),
    }),
    resultName: "{ meeting, current, suggestion: { seats, people, deviceOffers? } }",
    doc: "Preview room and remote seats from decided speakers, channel energy and call attendance. Override a person by name or supply their room and remote stays. Unsure people have reasons.",
    effect: "read",
});

const meetingThresholdsPreview = defineMethod({
    name: "meeting.thresholds.preview",
    params: z.object({ meeting: meetingRef.optional(), values: thresholdValuesSchema }).strict(),
    result: thresholdsResultSchema,
    resultName: "{ thresholds, changes, counts, warnings }",
    doc: "Read the global settings and effective thresholds. With a meeting and draft values, compare its automatic proposals and transcript on in-memory copies.",
    effect: "read",
});

const meetingSuggest = defineMethod({
    name: "meeting.suggest",
    params: z.object({ meeting: meetingRef, attendance: z.string().optional() }).strict(),
    result: z.object({
        added: z.number().int().nonnegative(),
        warnings: z.array(z.string()),
        deviceOffers: z.array(roomDeviceOfferSchema).optional(),
    }),
    resultName: "{ added, warnings, deviceOffers? }",
    doc: "Run the normal suggestion rules and return recoverable attendance and word-check warnings to the window.",
    effect: "reversible",
});

const meetingMode = defineMethod({
    name: "meeting.mode",
    params: z.object({ meeting: meetingRef, ...modeChange }).strict(),
    result: meetingModeReportSchema,
    resultName:
        "{ meeting, project?, saved: { meeting?, project? }, commands: { suggest, finish }, choices, defaults }",
    doc: "The engine mode of one meeting, as `meetings mode --json` prints it: what the meeting and its project save, the mode suggest and finish run now with where it came from, every mode to pick from (id, title, description) and each command's default. mode saves one on the meeting; clear removes it, so its project's applies again. Nothing runs until the next suggest or finish.",
    effect: "reversible",
});

const modelsSettings = defineMethod({
    name: "models.settings",
    params: z.object({ meeting: meetingRef.optional(), project: projectName.optional() }).strict(),
    result: modelSettingsReportSchema,
    resultName:
        "{ project?, settings: { key, title, description, value?, from, unknown?, saved, fallback?, choices? }[] }",
    doc: "Which witness reads the words, and how meetings may ask a model, as `models show --json` prints it: each setting's words, the value that runs, the level it came from, what each level saves and the values to pick from. A meeting shows its project's; neither shows the global level.",
    effect: "read",
});
const modelsSet = defineMethod({
    name: "models.set",
    params: z
        .object({
            key: z.enum(MODEL_SETTING_KEYS),
            value: z.string().min(1).optional(),
            clear: z.literal(true).optional(),
            project: projectName.optional(),
        })
        .strict(),
    result: modelSettingsReportSchema,
    resultName: "{ project?, settings }",
    doc: "Save one setting on a project, or on the global level without one; clear removes it, so the next level applies. An account takes a name or an id. An API account is refused until models.access is all.",
    effect: "reversible",
});
const modelsCalls = defineMethod({
    name: "models.calls",
    params: z.object({ meeting: meetingRef }).strict(),
    result: modelCallsSchema,
    resultName: "{ meeting, calls, unreadable }",
    doc: "The model calls of one meeting, newest first, without their texts: when, where it ran, account id, model, tokens, cost and outcome.",
    effect: "read",
});
const modelsCall = defineMethod({
    name: "models.call",
    params: z.object({ meeting: meetingRef, id: z.string().min(1) }).strict(),
    result: modelCallSchema,
    resultName: "{ …facts, texts?: { system, prompt, answer? } }",
    doc: "One model call with its whole system text, prompt and raw answer. id is the call's id, a unique start of it, or last.",
    effect: "read",
});
const MODELS_METHODS = [modelsSettings, modelsSet, modelsCalls, modelsCall] as const;

/** Time to wait for a finish reply or service heartbeat. */
export const MEETINGS_FINISH_TIMEOUT_MS = 60_000;

export const meetingFinish = defineMethod({
    name: "meeting.finish",
    params: finishParamsSchema,
    result: finishResultSchema,
    resultName: "FinishResult",
    doc: "Finish a stored meeting from local evidence. Return the status, reasons, whether changes committed, and the local document or a blind review packet when available. Reuse the intent and payload to recover a lost reply.",
    effect: "reversible",
    mcp: { openWorld: false },
});

export const meetingPeopleEdit = defineMethod({
    name: "meeting.people.edit",
    params: z
        .object({
            meeting: meetingRef,
            name: z.string().trim().min(1),
            action: z.enum(["add", "remove"]),
            fromSec: z.number().finite().nonnegative().optional(),
            toSec: z.number().finite().nonnegative().optional(),
            atMic: z.boolean().optional(),
            via: z.string().trim().min(1).optional(),
        })
        .strict(),
    result: meetingRecordSchema,
    resultName: "MeetingRecord",
    doc: "Add/update or remove a meeting-local person, finite stay and canonical microphone/device group. Bounds are half-open. Does not edit the people book.",
    effect: "reversible",
});
export const meetingSourcesNear = defineMethod({
    name: "meeting.sources.near",
    params: z.object({ meeting: meetingRef, hours: z.number().positive().max(72).optional() }).strict(),
    result: z.object({
        meetings: z.array(
            z.object({
                /** What `meeting.link` takes: `<source>:<id>`. */
                ref: z.string(),
                /** The source's name ("Wispr Flow"). */
                source: z.string(),
                title: z.string(),
                start: z.string(),
                end: z.string().optional(),
                hasTranscript: z.boolean(),
                /** The record this source meeting is linked to already. */
                linkedTo: z.object({ id: z.string(), title: z.string() }).optional(),
            })
        ),
        /** The sources that keep no list on this Mac, by name. */
        unavailable: z.array(z.string()),
    }),
    resultName: "{ meetings: { ref, source, title, start, end?, hasTranscript, linkedTo? }[], unavailable: string[] }",
    doc: "The source meetings that started within `hours` (default 3) of the record's start, nearest first, with the record each one is linked to already: what a window offers to link.",
    effect: "read",
});
export const meetingLink = defineMethod({
    name: "meeting.link",
    params: z.object({ meeting: meetingRef, source: z.string().min(1) }).strict(),
    result: meetingRecordSchema,
    resultName: "MeetingRecord",
    doc: "Link a source's meeting (`<source>:<id>`) to the record: its transcript, people, times and calendar entry, as the CLI's link command does, without asking for a project.",
    effect: "reversible",
});
export const meetingVoice = defineMethod({
    name: "meeting.voice",
    params: z
        .object({
            meeting: meetingRef,
            voices: z.number().int().min(1).max(16).optional(),
            channel: z.number().int().min(0).max(1).optional(),
        })
        .strict(),
    result: z.array(lineVoiceSchema),
    resultName: "LineVoice[]",
    doc: "Read-only stereo RMS, low-band share, tilt and pitch per line; optional anchored N-voice clustering. One bounded streaming decode, no durable cache or downloads.",
    effect: "read",
});

const voiceScopeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("all") }).strict(),
    z.object({ kind: z.literal("project"), project: z.string().min(1) }).strict(),
    z.object({ kind: z.literal("meeting"), meeting: meetingRef }).strict(),
]);
const voiceBrowseSchema = z
    .object({
        project: z.string().min(1).optional(),
        scope: voiceScopeSchema.optional(),
        person: z.string().min(1).optional(),
    })
    .strict();
const voiceSampleRowSchema = z.object({
    id: idSchema,
    owner: ownerSchema,
    project: z.string(),
    title: z.string().optional(),
    transferred: z.boolean(),
    origin: z.enum(["answer", "confirm", "enrol", "assign", "legacy"]),
    acquiredBy: z.enum(["live", "backfill", "migration", "manual"]),
    source: sourceSchema,
    /** The journal entry and the item or assignment that taught the sample, from its learn receipt. */
    decision: z.object({ token: z.string(), item: z.string() }).optional(),
    /** The other person this sample sounds like: it supports no name until a person corrects it. */
    soundsLike: z.string().optional(),
    /** Its answer was about other lines: it supports no name. */
    otherLine: z.literal(true).optional(),
    /** A person heard several voices on the sample's line, so it is not used for names. */
    severalVoices: z.literal(true).optional(),
    /** How many samples that a person played it was compared with: those of `soundsLike`, else those of its own person. */
    nearHeard: z.number().int().positive().optional(),
    /** A person played it and named its owner. */
    heard: z.literal(true).optional(),
    sample: z.number().int().positive(),
    meeting: z.string(),
    seat: z.enum(["mic", "call"]),
    track: z.enum(TRACK_KINDS),
    fromSec: z.number(),
    toSec: z.number(),
    confirmedAt: z.string(),
    words: z.string(),
    available: z.boolean(),
});
const voiceSelectionSchema = z
    .object({
        project: z.string().min(1).optional(),
        scope: voiceScopeSchema.optional(),
        id: idSchema.optional(),
        person: z.string().trim().min(1).optional(),
        sample: z.number().int().positive().optional(),
    })
    .strict();
const voiceAffectedSchema = z.array(
    z.object({
        meeting: z.string(),
        item: z.string(),
        fromSec: z.number(),
        toSec: z.number(),
        /** An agent confirmed this name from the voice alone: it becomes a suggestion again. Absent: the suggestion goes. */
        confirmed: z.literal(true).optional(),
    })
);
const voiceRemovalSchema = z.object({
    ids: z.array(idSchema).optional(),
    token: z.string().optional(),
    revision: z.number().int().optional(),
    planToken: z.string().optional(),
    project: z.string(),
    person: z.string(),
    removed: z.number().int().nonnegative(),
    affected: voiceAffectedSchema,
});

/**
 * Two listed owners whose names have the same words while no people merge joins their voice samples. `command` is the
 * merge that joins them. `maybe`: one of them is a single word that only the other one's name has.
 */
const voiceMergeHintSchema = z.object({
    owners: z.tuple([ownerSchema, ownerSchema]),
    command: z.string(),
    maybe: z.literal(true).optional(),
});
export const voicesList = defineMethod({
    name: "voices.list",
    params: voiceBrowseSchema,
    result: z.object({
        learnt: z.array(learntVoiceSchema),
        conflicts: z.array(z.object({ project: z.string(), file: z.string(), message: z.string() })),
        mergeHints: z.array(voiceMergeHintSchema),
        people: z.array(
            z.object({
                project: z.string(),
                person: z.string(),
                meetings: z.array(z.string()),
                samples: z.array(voiceSampleRowSchema),
                owner: ownerSchema,
                projects: z.array(z.string()),
            })
        ),
    }),
    doc: "Read project voice samples, their meeting, seat, track, transcript times and words. An attended person without a sample has an empty samples array. mergeHints names two listed owners the people list joins by name while their samples stay apart, with the merge command that joins them. soundsLike and otherLine mark a sample that supports no name; nearHeard counts the samples a person played that decided it. Saves nothing.",
    effect: "read",
});
export const voicesUnknown = defineMethod({
    name: "voices.unknown",
    params: z.object({ meeting: meetingRef.optional() }).strict(),
    result: unknownVoicesSchema,
    doc: "List the unknown people who speak in several meetings: in each meeting the voice's id, what its lines show, how long it speaks and whether its question asks here or waits for another meeting. meeting: only the people of that one. alone counts the unknown voices of one meeting. Saves nothing.",
    effect: "read",
});
export const voicesApart = defineMethod({
    name: "voices.apart",
    params: z
        .object({
            voice: z.string().min(LEAST_ID_LENGTH),
            from: z.array(z.string().min(LEAST_ID_LENGTH)).min(1).optional(),
            undo: z.boolean().optional(),
        })
        .strict(),
    result: z.object({ voice: z.string(), from: z.array(z.string()), changed: z.number().int() }),
    doc: "Say that a voice of voices.unknown is not the same person as in the other meetings (from: only as in these voices). It is kept, and the voice asks for itself again. undo: true takes it back. changed counts the statements that this added or removed.",
    effect: "reversible",
});
export const voicesPreview = defineMethod({
    name: "voices.preview",
    params: z.object({ meeting: meetingRef }).strict(),
    result: z.object({
        meeting: z.string(),
        project: z.string().optional(),
        refused: z.object({ reason: z.string(), hints: z.array(z.string()) }).optional(),
        lines: z.array(
            z.object({
                labeler: z.literal("voice"),
                index: z.number().int(),
                seat: z.enum(["mic", "call"]),
                fromSec: z.number(),
                toSec: z.number(),
                text: z.string(),
                current: z.string(),
                person: z.string().optional(),
                score: z.number().optional(),
                margin: z.number().optional(),
                next: z.object({ person: z.string(), score: z.number() }).optional(),
                reason: z.enum([
                    "named",
                    "exclusion",
                    "exclusion-not-one-voice",
                    "exclusion-too-few-lines",
                    "below-gate",
                    "no-rival-sample",
                    "unsampled-present",
                    "few-samples",
                    "not-the-seat-person",
                    "no-voice",
                    "seat-of-one",
                    "seat-shared",
                    "seat-unknown",
                ]),
            })
        ),
    }),
    doc: "Read the voice labeler's proposals, scores, current names and refusal reasons. Clock measurements stay in memory; no record, sample or cache is written.",
    effect: "read",
});
export const voicesApply = defineMethod({
    name: "voices.apply",
    params: z.object({ meeting: meetingRef }).strict(),
    result: z.object({ meeting: z.string(), added: z.number().int().nonnegative(), warnings: z.array(z.string()) }),
    doc: "Run the meeting's existing suggestion pass for speaker rules. Names stay suggested and keep the voice score; confirms no speaker. One pass per meeting runs at a time in every process: this waits for one already running. A pass that a newer write overtook plans again; one that changes nothing writes nothing.",
    effect: "reversible",
});
const comparisonKey = z.string().regex(/^[0-9a-f]{64}$/);
export const voicesCorrections = defineMethod({
    name: "voices.corrections",
    params: z.object({ meeting: meetingRef }).strict(),
    result: z.object({
        meeting: z.string(),
        key: comparisonKey,
        changes: z.array(
            z.object({
                item: z.string(),
                before: z.string(),
                after: z.null(),
                reason: z.literal("Voice support changed"),
            })
        ),
        unavailable: z.array(z.string()),
        prepared: z.boolean(),
        preparedAt: z.string().datetime().optional(),
    }),
    doc: "Compare tentative speakers with their recorded support. Return possible withdrawals, unavailable items, the comparison key and any current private draft date. Writes nothing.",
    effect: "read",
});
export const voicesWithdraw = defineMethod({
    name: "voices.withdraw",
    params: z.object({ meeting: meetingRef, item: z.string().min(1), key: comparisonKey }).strict(),
    result: decidedSchema,
    resultName: "{ entry?, skipped, warnings? }",
    doc: "Withdraw one stale speaker suggestion selected directly by a person. Rechecks the comparison key under the meeting lock. Undo with decision.revert and entry.token.",
    effect: "reversible",
});
export const voicesRemove = defineMethod({
    name: "voices.remove",
    params: voiceSelectionSchema.extend({ preview: z.boolean().optional(), planToken: z.string().optional() }).strict(),
    result: voiceRemovalSchema,
    doc: "With preview, read which suggested lines rest on the samples without writing. Otherwise open those suggestions again (they stay as guesses until a run compares the voice) before removing the person's samples, or one numbered sample. Human-confirmed names remain.",
    effect: "reversible",
});
export const voicesSample = defineMethod({
    name: "voices.sample",
    params: voiceSelectionSchema,
    result: z.object({
        meeting: z.string(),
        fromSec: z.number(),
        toSec: z.number(),
        track: z.enum(TRACK_KINDS),
        path: z.string(),
        channel: z.union([z.literal(0), z.literal(1)]).optional(),
        fileFromSec: z.number(),
        fileToSec: z.number(),
        clock: z.enum(["source", "measured", "stamp"]),
    }),
    doc: "Resolve a confirmed sample through MeetingSound.slice at its original rate. Returns the track file, channel and file seconds for playback; verifies the confirmed file's hash and saves nothing.",
    effect: "read",
});

const correctionParams = z.object({
    preview: z.boolean().optional(),
    token: z.string().min(1).optional(),
    planToken: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
});
const correctionResult = z.union([
    z.object({
        status: z.enum(["preview", "applied"]),
        token: z.string(),
        revision: z.number(),
        planToken: z.string(),
        ids: z.array(idSchema),
        affected: voiceAffectedSchema,
        /** After an undo: the meetings whose voice suggestions the journal put back as they were. */
        restored: z.array(z.string()).optional(),
    }),
    z.object({ status: z.enum(["stale", "refused"]), reason: z.string() }),
]);
export const voicesMove = defineMethod({
    name: "voices.move",
    params: correctionParams.extend({ id: idSchema, person: z.string().optional(), to: ownerSchema }).strict(),
    result: correctionResult,
    effect: "reversible",
    doc: "Transfer one stable sample ID and refuse its former owner. Preview reports affected proposals.",
});
export const voicesReject = defineMethod({
    name: "voices.reject",
    params: correctionParams
        .extend({
            id: idSchema,
            person: z.string().optional(),
            reason: z.enum(["wrong-person", "bad-audio", "several-voices"]),
        })
        .strict(),
    result: correctionResult,
    effect: "reversible",
    doc: "Refuse one owner or reject bad or mixed audio for all owners. Undo uses the returned token.",
});
export const voicesUndo = defineMethod({
    name: "voices.undo",
    params: z
        .object({
            token: z.string().min(1),
            requestToken: z.string().min(1).optional(),
            preview: z.boolean().optional(),
            planToken: z.string().optional(),
            expectedRevision: z.number().int().nonnegative().optional(),
        })
        .strict(),
    result: correctionResult,
    effect: "reversible",
    doc: "Revert a library correction by token while it still owns the affected bindings.",
});
export const voicesRecheck = defineMethod({
    name: "voices.recheck",
    params: z.object({ apply: z.boolean().optional(), planToken: z.string().optional() }).strict(),
    result: z.object({
        status: z.enum(["preview", "applied"]),
        /** The samples that a correction took from the person they had. */
        samples: z.number().int().nonnegative(),
        affected: voiceAffectedSchema,
        people: z.array(z.object({ person: z.string(), ranges: z.number().int(), meetings: z.number().int() })),
        planToken: z.string(),
        /** Set after `apply` changed something: `voices.undo` takes it. */
        token: z.string().optional(),
        backup: z.string().optional(),
    }),
    effect: "reversible",
    doc: "Find the names that agents confirmed from the voice alone and that rest on samples a correction took from the person since. With apply they become suggestions again, after a backup; voices.undo takes the token. A name a person confirmed never changes.",
});
const renameOutcome = {
    planToken: z.string(),
    /** The samples that change: a merge moves them under the target's name, a re-key renames them. */
    ids: z.array(idSchema),
    affected: voiceAffectedSchema,
    from: ownerSchema,
    to: ownerSchema,
};
export const voicesRename = defineMethod({
    name: "voices.rename",
    params: z
        .object({
            from: ownerSchema,
            to: ownerSchema,
            preview: z.boolean().optional(),
            planToken: z.string().optional(),
            token: z.string().min(1).optional(),
        })
        .strict(),
    result: z.union([
        z.object({
            status: z.enum(["preview", "applied"]),
            mechanism: z.literal("merge"),
            ...renameOutcome,
            undo: z.object({ method: z.literal("people.unmerge"), token: z.string() }).optional(),
        }),
        z.object({
            status: z.enum(["preview", "applied"]),
            mechanism: z.literal("rekey"),
            ...renameOutcome,
            undo: z.object({ method: z.literal("voices.undo"), token: z.string() }).optional(),
        }),
        z.object({ status: z.enum(["stale", "refused"]), reason: z.string() }),
    ]),
    effect: "reversible",
    doc: "Name a person's voice samples again, with no wrong-person refusal. A target the people list knows becomes a people merge of the two (undo: people.unmerge); a new name re-keys the samples (undo: voices.undo). Preview reports the mechanism, the samples and the suggestions it reconsiders.",
});
export const voicesQuality = defineMethod({
    name: "voices.quality",
    params: voiceBrowseSchema,
    result: z.object({ learnt: z.array(learntVoiceSchema) }),
    effect: "read",
    doc: "Report independent voice evidence, compatible neighbors and advisory outliers in the selected scope.",
});

export const voicesWorkers = defineMethod({
    name: "voices.workers",
    params: z.object({}).strict(),
    result: z.object({
        /** The worker count a voice pass starting now takes under `workers: "auto"` (1 to 4). */
        auto: z.number().int().min(1),
        performanceCores: z.number(),
        /** The cores a one-second CPU sample found idle (a fraction: 12 cores at 78 % busy is 2.64). */
        idleCores: z.number(),
    }),
    doc: "What `auto` voice workers means on this Mac now: the idle cores of a one-second CPU sample, no more than the performance cores, 1 to 4 (`voiceWorkerCount`). Takes about a second; saves nothing.",
    effect: "read",
});

const count = z.number().int().nonnegative();
export const voiceJobSchema = z.object({
    id: z.string(),
    kind: z.enum(["answer-samples", "backfill"]),
    project: z.string(),
    meeting: z.string().optional(),
    state: z.enum(["queued", "running", "done", "cancelled", "failed"]),
    progress: z.object({ done: count, total: count, step: z.string() }),
    added: count,
    skipped: count,
    error: z.string().optional(),
    /** What a naming pass refused or left open, in sentences (a person with too few samples to share a seat). */
    warnings: z.array(z.string()).optional(),
});
export type VoiceJob = z.output<typeof voiceJobSchema>;

export const voicesJobs = defineMethod({
    name: "voices.jobs",
    params: z.object({ project: z.string().min(1).optional() }).strict(),
    result: z.array(voiceJobSchema),
    doc: "List current and recent voice learning jobs and their line counts, optionally for one project.",
    effect: "read",
});
export const voicesJobsCancel = defineMethod({
    name: "voices.jobs.cancel",
    params: z.object({ id: z.string().min(1) }).strict(),
    result: voiceJobSchema.nullable(),
    doc: "Cancel a queued or running voice job and return its state. An unknown id returns null.",
    effect: "reversible",
});

export const voiceBackfill = defineMethod({
    name: "voice.backfill",
    params: z
        .object({
            meetings: z.array(meetingRef).min(1).optional(),
            project: z.string().min(1).optional(),
            dryRun: z.boolean().optional(),
        })
        .strict()
        .refine(
            (input) => (input.meetings !== undefined) !== (input.project !== undefined),
            "Choose meetings or a project"
        ),
    result: z.object({
        dryRun: z.boolean(),
        added: z.number().int().nonnegative(),
        present: z.number().int().nonnegative(),
        rows: z.array(
            z.object({
                meeting: z.string(),
                person: z.string().nullable(),
                added: z.number().int().nonnegative(),
                present: z.number().int().nonnegative(),
                skipped: z.record(z.string(), z.number().int().nonnegative()),
            })
        ),
    }),
    doc: "Recover samples from active human speaker decisions, oldest first. dryRun returns the same counts without publishing samples.",
    effect: "reversible",
});

export const voicesDedupe = defineMethod({
    name: "voices.dedupe",
    params: z
        .object({
            /** true: list the repeated samples; nothing is saved. */
            dryRun: z.boolean().optional(),
        })
        .strict(),
    result: z.object({
        dryRun: z.boolean(),
        /** Each removed sample with the sample of the same line and owner that stays (the first one saved). */
        rows: z.array(
            z.object({
                id: idSchema,
                keeps: idSchema,
                owner: ownerSchema,
                project: z.string(),
                meeting: z.string(),
                fromSec: z.number(),
                toSec: z.number(),
            })
        ),
        revision: z.number().int().nonnegative(),
        /** The correction receipt that keeps the removed rows; absent on a dry run or when nothing repeats. */
        token: z.string().optional(),
    }),
    doc: "Remove the samples that repeat a line their owner already holds (a backfill after a join learned it again under the joined record's id); the first saved sample of each line stays, and one correction receipt keeps the removed rows. Undo is refused while the kept sample holds the line. dryRun lists them and saves nothing.",
    effect: "destructive",
});

const recheckCount = {
    /** Lines that lose the name of an answer: a guess again, or what somebody had decided before that answer. */
    lines: z.number().int().nonnegative(),
    /** Ranges that an answer had raised, back in their state before it. */
    raised: z.number().int().nonnegative(),
    /** Questions that are open again: an answer had settled them, or its own clip plays none of their lines. */
    questions: z.number().int().nonnegative(),
};
const meetingReason = z.object({ meeting: z.string(), reason: z.string() });
export const itemsRecheck = defineMethod({
    name: "items.recheck",
    params: z
        .object({
            /** One meeting; every meeting when absent. */
            meeting: meetingRef.optional(),
            apply: z.boolean().optional(),
            planToken: z.string().optional(),
        })
        .strict(),
    result: z.object({
        status: z.enum(["preview", "applied"]),
        items: z.array(
            z.object({
                meeting: z.string(),
                change: z.enum(["opened", "lowered", "asked"]),
                item: z.string(),
                question: z.string(),
                fromSec: z.number(),
                toSec: z.number(),
                lines: z.number().int().positive().optional(),
            })
        ),
        meetings: z.array(z.object({ meeting: z.string(), ...recheckCount })),
        total: z.object({
            ...recheckCount,
            meetings: z.number().int().nonnegative(),
            skipped: z.number().int().nonnegative(),
        }),
        /** The meetings with such answers whose transcript does not read: not checked, so not "nothing to do". */
        skipped: z.array(meetingReason),
        planToken: z.string(),
        /** Set after `apply` changed something: `items.undoRecheck` takes it. */
        token: z.string().optional(),
        backup: z.string().optional(),
    }),
    effect: "reversible",
    doc: "Find the lines that answers from before 2026-12-22 named outside the clip of their question, the guesses they raised and the questions they settled. That clip was not cut then, so a person can have heard some of these lines. With apply the lines are guesses again, after a backup; items.undoRecheck takes the token. A line that a person decided in another way never changes.",
});
export const itemsUndoRecheck = defineMethod({
    name: "items.undoRecheck",
    params: z.object({ token: z.string().min(1) }).strict(),
    result: z.object({ token: z.string(), restored: z.array(z.string()), refused: z.array(meetingReason) }),
    effect: "reversible",
    doc: "Give back every item that one items.recheck changed, in every meeting. A meeting whose items were decided again since keeps them and is in `refused`.",
});

export const VOICES_METHODS = [
    voicesList,
    voicesPreview,
    voicesApply,
    voicesCorrections,
    voicesWithdraw,
    voicesRemove,
    voicesSample,
    voicesWorkers,
    voicesMove,
    voicesReject,
    voicesUndo,
    voicesRecheck,
    voicesUnknown,
    voicesApart,
    voicesRename,
    voicesQuality,
    voiceBackfill,
    voicesDedupe,
    voicesJobs,
    voicesJobsCancel,
] as const;
export type VoicesMethod = (typeof VOICES_METHODS)[number]["name"];
type VoiceMethodNamed<M extends VoicesMethod> = Extract<(typeof VOICES_METHODS)[number], { name: M }>;
export type VoicesParams<M extends VoicesMethod> = z.output<VoiceMethodNamed<M>["params"]>;
export type VoicesResult<M extends VoicesMethod> = z.output<VoiceMethodNamed<M>["result"]>;

/** The engine's own runs after a recording (ADR 0087); the queue and each log are on disk, so a read needs no service. */
export const jobsList = defineMethod({
    name: "jobs.list",
    params: z.object({ meeting: meetingRef.optional(), active: z.boolean().optional() }).strict(),
    result: z.array(engineJobSchema),
    doc: "List the engine's jobs, newest first: what each one waits for as a sentence, how far a running one is, and what a finished one left. active: true lists only the ones that wait or run.",
    effect: "read",
});
export const jobsShow = defineMethod({
    name: "jobs.show",
    params: z.object({ id: z.string().min(1) }).strict(),
    result: engineJobSchema.nullable(),
    doc: "One engine job by its id; an unknown id returns null.",
    effect: "read",
});
export const jobsLog = defineMethod({
    name: "jobs.log",
    params: z.object({ id: z.string().min(1), after: z.number().int().nonnegative().default(0) }).strict(),
    result: z.array(engineJobLineSchema),
    doc: "What an engine job said, one numbered line each. after: only the lines behind that number.",
    effect: "read",
});
export const jobsStart = defineMethod({
    name: "jobs.start",
    params: z.object({ meeting: meetingRef, onPower: z.boolean().optional() }).strict(),
    result: engineJobSchema,
    doc: "Let the engine guess for a meeting: it adds suggested items and applies none. A meeting with an active job returns that job. It still waits for a running recording. onPower: for many meetings at once; the job runs only on power, after every other job. CLI: tools meetings jobs start <meeting> --on-power.",
    effect: "reversible",
});
export const jobsCancel = defineMethod({
    name: "jobs.cancel",
    params: z.object({ id: z.string().min(1) }).strict(),
    result: engineJobSchema.nullable(),
    doc: "End an engine job that waits or runs and return it. A finished one returns unchanged, an unknown id null.",
    effect: "reversible",
});
export const jobsSettings = defineMethod({
    name: "jobs.settings",
    params: z.object({ meeting: meetingRef.optional(), project: projectName.optional() }).strict(),
    result: engineSettingsReportSchema,
    resultName:
        "{ project?, settings: { key, title, description, value?, from, unknown?, saved, fallback?, choices? }[] }",
    doc: "What the engine does after a recording and on battery: each setting's words, the value that runs, the level it came from, what each level saves and the values to pick from. A meeting shows its project's; neither shows the global level. A project leaves out sources.recorder.words.afterRecording, which is one value for every meeting.",
    effect: "read",
});
export const jobsSet = defineMethod({
    name: "jobs.set",
    params: z
        .object({
            key: z.enum(ENGINE_SETTING_KEYS),
            value: z.string().min(1).optional(),
            clear: z.literal(true).optional(),
            project: projectName.optional(),
        })
        .strict(),
    result: engineSettingsReportSchema,
    resultName: "{ project?, settings }",
    doc: "Save one setting on a project, or on the global level without one (sources.recorder.words.afterRecording has only that one); clear removes it, so the next level applies. Waiting jobs follow it at once: off ends the ones a recording asked for.",
    effect: "reversible",
});
export const JOBS_METHODS = [jobsList, jobsShow, jobsLog, jobsStart, jobsCancel, jobsSettings, jobsSet] as const;

export const meetingsApi = defineApi({
    id: "meetings-service",
    global: "meetings",
    title: "Meetings service",
    summary:
        "The one owner of the meetings store while it runs: typed reads for the Meetings window, the CLI and agents, and events for the open meeting.",
    methods: [
        hello,
        list,
        meetingsSearch,
        meetingSummaryRead,
        meetingSummaryPreview,
        meetingSummaryMake,
        show,
        listenPrepare,
        voiceEnrol,
        meetingPeopleEdit,
        meetingSourcesNear,
        meetingLink,
        meetingVoice,
        meetingSuggest,
        meetingFinish,
        meetingMode,
        meetingSeatsSuggest,
        meetingThresholdsPreview,
        transcript,
        meetingSourcesRead,
        meetingsSourcesCheck,
        meetingTranscribePreview,
        meetingTranscribeMake,
        wordTimingsGenerate,
        revisions,
        decisionPlan,
        decisionApply,
        decisionRevert,
        journalRead,
        itemsRecheck,
        itemsUndoRecheck,
        momentPlan,
        momentClip,
        momentSave,
        tonePreview,
        tonePresets,
        rulesNames,
        meetingAudio,
        acousticInspect,
        acousticClip,
        voiceScore,
        voicePrepare,
        voiceEnroll,
        acousticCollect,
        voiceCollect,
        meetingSpeakers,
        meetingScreen,
        meetingTimeline,
        meetingWaveform,
        overview,
        questionsQueue,
        audioPlan,
        audioApply,
        configRead,
        configSet,
        configUnset,
        configEdit,
        meetingRows,
        commentStage,
        commentList,
        commentUnstage,
        commentRead,
        commentWithdraw,
        commentSend,
        peopleKnown,
        peopleMeetings,
        peopleAdd,
        peopleDevices,
        decideRoomDevice,
        peopleHide,
        peoplePlanMerge,
        peopleMerge,
        peopleUnmerge,
        projectsAdd,
        projectsRename,
        projectsRemove,
        projectsRestore,
        projectsLabels,
        projectsMode,
        projectsUnpair,
        projectsPreview,
        projectsSuggestions,
        projectsMeetingPeople,
        projectsPairFromMeetings,
        dictionaryShow,
        dictionaryAdd,
        dictionaryRemove,
        dictionaryTest,
        ...MODELS_METHODS,
        ...VOICES_METHODS,
        ...JOBS_METHODS,
    ],
    notes: [
        "`subscribe { meeting?, events? }` (answered by the transport) starts the notifications; no events: all of them, no meeting: every meeting's.",
        "A refusal is JSON-RPC error 1100 with `data.code` naming why (MEETINGS_ERROR_CODES).",
    ],
});

export type MeetingsMethod = (typeof meetingsApi)["methods"][number]["name"];
type MethodNamed<M extends MeetingsMethod> = Extract<(typeof meetingsApi)["methods"][number], { name: M }>;
export type MeetingsParams<M extends MeetingsMethod> = z.input<MethodNamed<M>["params"]>;
/** A method's params as its handler gets them: parsed by the descriptor (defaults filled, times as seconds). */
export type MeetingsParsedParams<M extends MeetingsMethod> = z.output<MethodNamed<M>["params"]>;
export type MeetingsResult<M extends MeetingsMethod> = z.output<MethodNamed<M>["result"]>;

/** The method a name names. */
export function meetingsMethod<M extends MeetingsMethod>(name: M): MethodNamed<M> {
    const method = meetingsApi.methods.find((each) => each.name === name);

    if (!method) {
        throw new Error(`the meetings service has no method ${name}`);
    }

    return method as MethodNamed<M>;
}

/** The transport's subscription method, which every Meetings service answers besides its descriptor's methods. */
export const SUBSCRIBE = "subscribe";

/** The transport's end of a subscription: the connection hears no event until it subscribes again. */
export const UNSUBSCRIBE = "unsubscribe";

/** The window parts of `meeting.revisions`: what a change of the record can change. */
export const MEETING_PARTS = ["show", "transcript", "speakers", "timeline"] as const;

/**
 * The parts of a meeting a `meeting.changed` names, so a subscriber reads again only those. `summary` is the saved
 * summary (`meeting.summary`): it is made from the transcript, so a new one changes no other part.
 */
export const CHANGED_PARTS = [...MEETING_PARTS, "summary"] as const;

/**
 * The events a subscriber can name. A decision through the service tells `decision.applied` or `decision.reverted`
 * with its journal entry; a write by anyone else (the recorder, an import, a hand edit) tells `meeting.changed`.
 */
export const MEETINGS_EVENTS = [
    "meeting.changed",
    "meeting.wordTimings.changed",
    "decision.applied",
    "decision.reverted",
    "comment.sent",
    "comment.changed",
    "people.changed",
    "voices.job",
    "job.changed",
] as const;
export type MeetingsEvent = (typeof MEETINGS_EVENTS)[number];

export const subscribeParamsSchema = z.object({
    /** Restrict voice-job notifications to this project. */
    project: z.string().min(1).optional(),
    /** Only this meeting's events (an exact id); absent: every meeting's. Anything else is refused (-32602). */
    meeting: z.string().min(1).optional(),
    /** Only these events; absent or empty: all of them. */
    events: z.array(z.string()).optional(),
});
export const subscribeResultSchema = z.object({ events: z.array(z.string()) });

export const NOTIFICATION_SCHEMAS = {
    "voices.job": voiceJobSchema,
    /** An engine job was added or changed, by whoever: the whole row. */
    "job.changed": engineJobSchema,
    "meeting.wordTimings.changed": z.object({ meeting: z.string(), revision: z.string() }),
    "people.changed": z.object({}),
    "comment.changed": z.object({ meeting: z.string(), comment: meetingCommentSchema.optional() }),
    /** A meeting's files changed: the parts whose `meeting.revisions` token would differ now, and the summary. */
    "meeting.changed": z.object({ meeting: z.string(), parts: z.array(z.enum(CHANGED_PARTS)).min(1) }),
    /** A decision was made through the service: its journal entry, with its actor, reason and every item it changed. */
    "decision.applied": z.object({ meeting: z.string(), entry: journalEntrySchema }),
    /** An entry was undone (`token`), whole or in part: the revert's own entry. */
    "decision.reverted": z.object({ meeting: z.string(), token: z.string(), entry: journalEntrySchema }),
    /** Comments went to the listening agent: the journal entry's token, the comments, and who listened (G61). */
    "comment.sent": z.object({
        meeting: z.string(),
        token: z.string(),
        comments: z.array(meetingCommentSchema),
        listeners: z.array(commentListenerSchema),
    }),
} satisfies Record<MeetingsEvent, z.ZodType>;
export type MeetingsNotification<E extends MeetingsEvent> = z.output<(typeof NOTIFICATION_SCHEMAS)[E]>;

/** The JSON-RPC error code of every refusal of the Meetings service; `data.code` says which one. */
export const MEETINGS_REFUSED = 1100;

/**
 * Why the service refused a call, as `data.code` carries it. A conflict or a meeting state keeps its code from
 * `@genesiscz/utils/meetings/conflict`, so the CLI prints the same `[code] sentence` and the window shows its empty
 * state or its reload offer by the code.
 */
export const MEETINGS_ERROR_CODES = [
    ...MEETINGS_CONFLICT_CODES,
    ...MEETINGS_STATE_CODES,
    /** No meeting has that id, prefix or source. */
    "meeting-not-found",
    /** The reference names no meeting it can read: a prefix of two meetings, a source the store cannot reach. */
    "meeting-ref",
    /** Suggestions need a project so they can use its dictionary. */
    "project-required",
    /** The engine writes the same items now: data `{ code, job }`, the running job. */
    "job-running",
    /** `hello` named another protocol number. */
    "protocol-mismatch",
    /** `hello` named another checkout's code, or the service's code changed since it started. */
    "code-mismatch",
    /**
     * `decision.apply` with onDecided: refuse named an item someone decided since: data `{ code, items, entry? }`,
     * the entry that decided the first of them.
     */
    "already-decided",
    /** A Moment cannot be cut or the recording read: data `{ code, reason }`, reason a `moment.plan` code. */
    "unplayable",
    /** No staged comment has that id. */
    "unknown-comment",
    /** The comment was sent: it cannot be unstaged or sent again. */
    "already-sent",
    "already-read",
    "withdrawn-comment",
    /** A sender cannot acknowledge itself, and a receiving agent cannot retract another actor's comment. */
    "wrong-actor",
    /** A people method's person names nobody the directory knows. */
    "unknown-person",
    /** A people method's person names several people: data `{ code, candidates }`, each a KnownPerson. */
    "ambiguous-person",
    /** `people.unmerge` named a token the people book does not have. */
    "unknown-merge",
    /** The first call on the connection was not `hello`. */
    "no-hello",
    /** Anything else: the message says what. */
    "failed",
] as const;
export type MeetingsErrorCode = (typeof MEETINGS_ERROR_CODES)[number];

export const meetingsErrorDataSchema = z.object({ code: z.enum(MEETINGS_ERROR_CODES) });

/** Every method `hello` lists: the descriptor's and the transport's `subscribe` and `unsubscribe`. */
export const MEETINGS_METHODS: readonly string[] = [
    ...meetingsApi.methods.map((method) => method.name),
    SUBSCRIBE,
    UNSUBSCRIBE,
];

/** The protocol's fingerprint, which `hello` answers: a change of the method or event list is a new version. */
export function meetingsProtocolVersion(): string {
    const text = `${MEETINGS_PROTOCOL}\n${[...MEETINGS_METHODS].sort().join("\n")}\n${[...MEETINGS_EVENTS].sort().join("\n")}`;
    return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

export { meetingsSourceRoot };

/**
 * The code stamp `hello` compares: the checkout this code runs from. A worktree's CLI and the main checkout's service
 * differ, so the worktree answers in its own process with its own code; a change of the code inside one checkout is
 * the service's own check (it refuses and exits, `service.ts`).
 */
export function meetingsCodeStamp(root = meetingsSourceRoot()): string {
    return checkoutCodeStamp(root);
}
