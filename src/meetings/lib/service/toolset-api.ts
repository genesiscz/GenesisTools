import { meetingCommentSchema } from "@app/meetings/lib/comment-schema";
import { answerActionSchema, unsetSpeakerFields } from "@app/meetings/lib/decision-actions";
import { FINDING_KINDS, findingSchema } from "@app/meetings/lib/findings";
import { lineDecisionSchema } from "@app/meetings/lib/from-decisions";
import { matchDraftSchema } from "@app/meetings/lib/match-preview";
import { MODEL_SETTING_KEYS } from "@app/meetings/lib/models/setting-keys";
import { MEETING_OUTPUT_NAMES, SCHEMA_FORMATS } from "@app/meetings/lib/output-types";
import { SUGGEST_RULES } from "@app/meetings/lib/suggest";
import { WORD_CHECKS } from "@app/meetings/lib/word-check";
import { defineApi, defineMethod } from "@genesiscz/utils/api-descriptor";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { OCR_BOX_LEVELS } from "@genesiscz/utils/macos/ocr-boxes";
import {
    EXPORT_IF_EDITED,
    MEETING_PLAYERS,
    MEETINGS_MODES,
    meetingsModeSchema,
} from "@genesiscz/utils/meetings/config";
import { ITEM_STATUSES } from "@genesiscz/utils/meetings/record";
import {
    RECORDER_SET_SETTINGS_DOC,
    RECORDER_SETTINGS_DOC,
    recorderSetSchema,
} from "@genesiscz/utils/repl/toolsets/recorder";
import { dictionaryEntrySchema } from "@genesiscz/utils/transcribe/dictionary";
import { DEFAULT_SPAN_GAP_SEC } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";
import { lineRepairSchema } from "../line-repair-schema";
import { meetingTimeRangeSchema } from "../moment-schema";
import { callWindowOptionsSchema } from "../own-recording/call-window-report";
import { QUEUE_LIMIT, questionQueueSchema } from "../queue/schema";
import { soundRecheckSchema } from "../sound-recheck";
import { sourceAudioPlanSchema } from "../source-audio-discovery";
import {
    itemsRecheck,
    itemsUndoRecheck,
    jobsCancel,
    jobsList,
    jobsLog,
    jobsSet,
    jobsSettings,
    jobsShow,
    jobsStart,
    listenPrepare,
    meetingFinish,
    meetingPeopleEdit,
    meetingSourcesRead,
    meetingSummaryMake,
    meetingSummaryPreview,
    meetingSummaryRead,
    meetingsMethod,
    meetingsSearch,
    meetingsSourcesCheck,
    meetingTranscribeMake,
    meetingTranscribePreview,
    meetingVoice,
    momentSave,
    voiceBackfill,
    voiceEnrol,
    voicesApart,
    voicesApply,
    voicesCorrections,
    voicesDedupe,
    voicesJobs,
    voicesJobsCancel,
    voicesList,
    voicesMove,
    voicesPreview,
    voicesQuality,
    voicesRecheck,
    voicesReject,
    voicesRemove,
    voicesRename,
    voicesSample,
    voicesUndo,
    voicesUnknown,
    voicesWithdraw,
} from "./api";

/**
 * The REPL `meetings` toolset's descriptor (src/node-repl/lib/toolsets/meetings.ts reads it), beside the Meetings
 * service's own (`api.ts`), so the two are edited in one place. It is a module of its own because its schemas load the
 * recorder's REPL settings: about 26 to 49 ms that every `tools meetings` read would pay if `api.ts` held it.
 */

import { meetingSeatsSchema } from "@genesiscz/utils/meetings/seats";
import { MEETING_SOURCE_IDS } from "@genesiscz/utils/meetings/sources";
import { byChannelOptionsSchema } from "../by-channel";

export const byChannel = defineMethod({
    name: "items.byChannel",
    params: byChannelOptionsSchema,
    result: z.unknown(),
    effect: "reversible",
    doc: "Read screen --at before attributing an idea shown on screen. Plan speaker ranges from microphone shares and explicit seats. dryRun defaults to true and writes nothing.",
});

export const ref = z.object({ ref: z.string().min(1) });
export const levels = defineMethod({
    name: "levels",
    params: z
        .object({ meeting: z.string().min(1).optional(), seconds: z.number().int().min(1).max(60).optional() })
        .strict()
        .refine(
            (input) => input.meeting === undefined || input.seconds === undefined,
            "seconds applies only to the live microphone test"
        ),
    result: z.unknown(),
    effect: "read",
    doc: `Read saved dBFS, share, calibration, devices and mute rows with {meeting} (${toolCommand("meetings evidence")} <meeting> --levels). Without a meeting, sample live inputs for 1–60 seconds (default 3) and return the final reading and warnings (${toolCommand("meetings levels")} --seconds <n>). No test audio is saved.`,
});
export const ids = z.array(z.string().min(1));
export const recordDoc =
    "{ id, title, start, project, labels, sources, speakers, items: { suggested, confirmed, rejected }, summary }";

export const list = defineMethod({
    name: "list",
    params: z.object({ project: z.string().optional() }).strict(),
    result: z.unknown(),
    resultName: "{ id, title, start, seconds, project, items, open }[]",
    effect: "read",
    doc: "The stored meetings, newest first, optionally of one project. `seconds` is the meeting's length (null while it has no end); `open` counts the suggested items nobody decided yet.",
});
export const search = defineMethod({
    ...meetingsSearch,
    name: "search",
    positional: ["words"],
    doc: `Find what was said, across meetings: meetings.search(["release", "friday"]) or {words, project?, person?, since?, until?, limit?, copies?}. Every word must be in one line; case and accents do not count. Each hit has the meeting, its time, the corrected speaker and line, and the command that plays it; a line that its source gave no time has no at, fromSec, toSec and play. CLI twin: ${toolCommand("meetings", "search")} <words...>.`,
});
export const queue = defineMethod({
    name: "queue",
    params: z.object({ project: z.string().min(1).optional(), limit: z.number().int().min(1).optional() }).strict(),
    result: questionQueueSchema,
    effect: "read",
    doc: `The open speaker questions of every meeting (or of one project), the one whose answer reaches the most open lines first: { total: { questions, settles, meetings }, questions: [{ key, meeting, title, question, label, text, choices, suggested?, confidence?, fromSec, toSec, settles, meetings }] }, ${QUEUE_LIMIT} questions unless limit says more. A voice that speaks in several meetings is one question, and its meetings lists them. It writes nothing. Only a person who hears the clip answers: give the user ${toolCommand("meetings", "listen")} --queue. An answer that the user gave in chat goes to meetings.open(meeting).items.answer. CLI twin: ${toolCommand("meetings", "queue")} [--project <p>] --json.`,
});
export const summary = defineMethod({
    ...meetingSummaryRead,
    name: "summary",
    doc: `The saved summary of a meeting, meetings.summary({ meeting: "last" }): decisions, asks and questions, each { text, lines } with the cited lines (line index, time, speaker, words). An ask can have an owner { name, guess }; guess: true means that no cited line shows the name, so never repeat it as a fact. state older means the transcript changed after it was made. It asks no model. CLI twin: ${toolCommand("meetings", "summary")} <meeting>.`,
});
export const summaryPreview = defineMethod({
    ...meetingSummaryPreview,
    name: "summaryPreview",
    doc: `What a new summary of a meeting would send and cost, meetings.summaryPreview({ meeting }): lines, account, model, estimated tokens, the highest list price, the summary it would replace, and refusal { code, text } when the settings do not allow it. It asks no model. CLI twin: ${toolCommand("meetings", "summary")} <meeting> --make, which shows it before it asks.`,
});
export const summaryMake = defineMethod({
    ...meetingSummaryMake,
    name: "summaryMake",
    doc: `Send a meeting's transcript to the model that the meetings model settings allow and save the summary, meetings.summaryMake({ meeting, replace? }). Only when the user asked for a summary; read summaryPreview first. Without replace: true a saved summary stays and nothing is sent. { made: false, code, text } says why there is none. CLI twin: ${toolCommand("meetings", "summary")} <meeting> --make --yes.`,
});
export const sources = defineMethod({
    ...meetingSourcesRead,
    name: "sources",
    doc: `What each source of a meeting gave, meetings.sources({ meeting: "last" }): sources [{ id, label, ownsWords, facts }] with the owner of the words first; each fact (words, channels, speaking, participants, sound) has state whole, part or none, coveredSec and a text that says how much of the meeting it covers or why it covers nothing. incomplete names what all sources together do not cover, and summary is one line. It measures nothing. CLI twin: ${toolCommand("meetings", "sources")} <meeting>.`,
});
export const sourcesCheck = defineMethod({
    ...meetingsSourcesCheck,
    name: "sourcesCheck",
    doc: `Whether our own recorder's speaker marks can be believed, meetings.sourcesCheck({ since: "2026-12-22" }) or ({ meeting: "last" }): summary counts the verdicts, the apps, the reasons of failed reads and lists the saved window shapes; checks has one entry for each recording with verdict (works, gaps, silent, unread, no-call), text, problems by code, numbers against the sound, compared against each other source, and shape.path (masked trees, to repair a parser from). It opens no window and writes nothing. CLI twin: ${toolCommand("meetings", "sources", "check")} [<meeting>] [--since <date>].`,
});
export const transcribePreview = defineMethod({
    ...meetingTranscribePreview,
    name: "transcribePreview",
    doc: `What writing our own recorder's sound down would do, meetings.transcribePreview({ meeting: "last" }): model, seconds of sound, usd (0 for a local model, null when unknown), use ("lines": the words become the transcript; "comparison": another source owns the lines and nothing changes), replaces, and refusal when nothing would run. It runs no model. CLI twin: ${toolCommand("meetings", "transcribe")} <meeting> --dry-run.`,
});
export const transcribe = defineMethod({
    ...meetingTranscribeMake,
    name: "transcribe",
    doc: `Write our own recorder's sound down with the local model, meetings.transcribe({ meeting, language? }): the transcript of a recording that no other source has. It takes minutes; a stopped run goes on where it was. Read transcribePreview first. Name a provider that is not local only when the user asked for it: the sound leaves this Mac and can cost money. Lines with answers on them are never replaced. CLI twin: ${toolCommand("meetings", "transcribe")} <meeting>.`,
});
export const open = defineMethod({
    name: "open",
    params: ref,
    positional: ["ref"],
    result: z.unknown(),
    resultName: "Meeting",
    effect: "read",
    doc: 'Open a stored meeting by id, a unique prefix, "last", or wisprflow:<id>. meetings.open("last").',
});
export const finish = defineMethod({
    ...meetingFinish,
    name: "finish",
    doc: `Finish a stored meeting with {ref, intent, mode?, review?}. Without mode it runs the meeting's saved mode, else its project's, else automatic (meetings.open(ref).mode() shows it). A saved legacy or guarded mode is refused with the command that changes it. Three-pass can return a blind review packet. Submit it with a new intent, the same ref, mode "three-pass" set explicitly, and review {packetId, sourceRevision, observations} copied from that packet. Return one {targetId, answer} per target. An unclear answer is {kind: "unclear"}. The result gives status (complete, partial, conflict, cancelled or review), reasons, committed, document {path, digest, version} or packet when available, and summary {state, text} when engine.afterFinish makes one. Reuse the intent with the same payload after an interruption. CLI twin: ${toolCommand("meetings", "finish")} <meeting> [--intent <id>] [--mode automatic|three-pass] [--review <file>] --json.`,
});
export const look = defineMethod({
    name: "look",
    params: meetingTimeRangeSchema,
    result: z.unknown(),
    resultName: "{ meeting, fromSec, toSec, lines, attendance, questions, items, screen }",
    effect: "read",
    doc: `Read the transcript lines, speaker and voice evidence, attendance stays, open questions, items and screen text changes within inclusive transcript times (seconds, MM:SS or H:MM:SS). Same result as ${toolCommand("meetings", "look")} <meeting> --from <time> --to <time> --json.`,
});
export const measure = defineMethod({
    name: "measure",
    params: z.strictObject({ meeting: ref.shape.ref }),
    result: z.unknown(),
    resultName: "RoomCallReport",
    effect: "read",
    doc: "Return the held-out room/call report with baseline and candidate speaker counts, per-line outcomes, cohort changes and quality targets. Read reference.json, holdout.json, baseline.json and candidate.json from the room-call/ folder beside the meeting record. CLI: bun scripts/benchmarks/meetings/room-call.ts --reference <dir>/reference.json --holdout <dir>/holdout.json --baseline <dir>/baseline.json --candidate <dir>/candidate.json --out <new-file>.",
});
export const info = defineMethod({
    name: "info",
    params: z.object({}),
    result: z.unknown(),
    resultName: recordDoc,
    effect: "read",
    doc: "The meeting as it is saved now: title, project, sources, speaker renames, item counts and a one-line summary.",
});
export const voice = defineMethod({
    ...meetingVoice,
    name: "voice",
    params: meetingVoice.params.omit({ meeting: true }),
});
export const editPerson = defineMethod({
    ...meetingPeopleEdit,
    name: "editPerson",
    params: meetingPeopleEdit.params.omit({ meeting: true }),
});
export const acousticCollect = defineMethod({
    name: "acousticCollect",
    params: z.object({}).strict(),
    result: z.unknown(),
    resultName: "{ blocks, layout }",
    effect: "reversible",
    doc: "Explicitly collect acoustic evidence into this meeting's sandbox/store.",
});
export const voiceCollect = defineMethod({
    name: "voiceCollect",
    params: z.object({}).strict(),
    result: z.unknown(),
    resultName: "{ lines, matched }",
    effect: "reversible",
    doc: "Explicitly collect voice scores from confirmed enrolments for attribution.",
});
export const voiceEnroll = defineMethod({
    name: "voiceEnroll",
    params: z
        .object({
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
    doc: `Enrol a confirmed single-speaker interval, retaining model and channel provenance. An agent's call asks the user in a confirmation window first and throws the FOR AGENTS block until the user confirmed there; the same call again then saves. CLI twin: ${toolCommand("meetings voices enroll")} <meeting> --from <s> --to <s> --channel <0|1> --person <name> --confirmed.`,
});
export const acousticInspect = defineMethod({
    name: "acousticInspect",
    params: z.object({ fromSec: z.number().nonnegative(), toSec: z.number().positive() }).strict(),
    result: z.unknown(),
    resultName: "{ quality, reason, layout?, metric? }",
    effect: "read",
    doc: "Read cached correlation, lag, raw and residual mic evidence for an interval.",
});
export const acousticClip = defineMethod({
    name: "acousticClip",
    params: acousticInspect.params,
    result: z.unknown(),
    resultName: "{ tracks, metric, quality }",
    effect: "reversible",
    doc: "Retain raw mic, isolated call and linear cleaned estimate for at most 60 seconds.",
});
export const voiceScore = defineMethod({
    name: "voiceScore",
    params: z
        .object({
            fromSec: z.number().nonnegative(),
            toSec: z.number().positive(),
            channel: z.union([z.literal(0), z.literal(1)]),
        })
        .strict(),
    result: z.unknown(),
    resultName: "VoiceMatch",
    effect: "read",
    doc: "Offline confirmed-enrolment speaker match; unknown without enough evidence. Never downloads a model.",
});

export const evidence = defineMethod({
    name: "evidence",
    params: z
        .object({
            table: z.boolean().optional(),
            raw: z.boolean().optional(),
            from: z.number().nonnegative().optional(),
            to: z.number().nonnegative().optional(),
            /** raw without from/to: the word check of the term part, as `--word-check`. */
            wordCheck: z.enum(WORD_CHECKS).optional(),
            /** raw without from/to: screen lines per term lead, as `--screen-lines` (0 = none). */
            screenLines: z.number().int().nonnegative().optional(),
        })
        .strict()
        .refine((options) => options.to === undefined || options.to >= (options.from ?? 0), {
            message: "to must be at or after from",
        })
        .refine(
            (options) =>
                (options.wordCheck === undefined && options.screenLines === undefined) ||
                (options.raw === true && options.from === undefined && options.to === undefined),
            { message: "wordCheck and screenLines go with raw without from/to; a window returns the per-line evidence" }
        ),
    result: z.unknown(),
    effect: "read",
    doc: `Read screen --at before attributing an idea shown on screen. Channel evidence; table (or raw with from/to) returns the per-line evidence of that window. raw without from/to is ${toolCommand("meetings", "evidence")} <meeting> --raw: seats, project roles, the terms (each unknown word, vocabulary run and spoken identifier with the screen OCR lines near it that sound like it: atSec, frame, form, text, score) and screen, the screen record they come from (or recorded false). wordCheck and screenLines are its --word-check and --screen-lines.`,
});
export const schemaMethod = defineMethod({
    name: "schema",
    params: z
        .object({
            name: z.enum(MEETING_OUTPUT_NAMES).optional(),
            format: z.enum(SCHEMA_FORMATS).optional(),
        })
        .strict(),
    result: z.string(),
    effect: "read",
    doc: `The declared types of a command's JSON output (${MEETING_OUTPUT_NAMES.join(", ")}), from the source types, never inferred: TypeScript declarations with each named part once, or JSON Schema with format "json-schema". Without a name, the names and the commands they describe. CLI twin: ${toolCommand("meetings", "schema")} [output] [--format ts|json-schema].`,
});
export const lineTable = defineMethod({
    name: "lineTable",
    params: z
        .object({
            from: z.number().nonnegative().optional(),
            to: z.number().nonnegative().optional(),
            /** Fill voice and next with the voice labeler's verdicts, as voices preview measures them (slow). */
            withVoices: z.boolean().optional(),
        })
        .strict()
        .refine((options) => options.to === undefined || options.to >= (options.from ?? 0), {
            message: "to must be at or after from",
        }),
    result: z.unknown(),
    resultName:
        "{ legend: { code, name, seat?, self?, person?, named? }[], rows: { idx, t, label, mic, spk, voice, next, text }[], voices, voiceCodes: { code, means }[] }",
    effect: "read",
    doc: `The line table for the speaker pass: one row per transcript line (or per line that starts between from and to, in seconds), keyed by its transcript index idx, with the label, the microphone share 0..100, who the speaking indicator showed ("+" joined, "?" unknown), the best voice with its score ("~" before the name of the line's whole voice when its own sound names nobody, "?" and a code of voiceCodes when nobody is named, "-" not read), the runner-up and the full text; every person is a legend code. withVoices measures the voices first. CLI twin: ${toolCommand("meetings", "evidence")} <meeting> --format tsv [--with-voices] [--from <t>] [--to <t>].`,
});
export const pack = defineMethod({
    name: "pack",
    params: z
        .object({
            out: z.string().min(1),
            chunkChars: z.number().int().min(1000).optional(),
            /** false skips the voice measurement, as --no-voices. */
            voices: z.boolean().optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ out, facts, chunks: { file, fromIdx, toIdx, rows, chars }[], rows, voices }",
    effect: "reversible",
    doc: `Write the line table into the new or empty folder out: lines-<n>.tsv chunks of about chunkChars characters (default 25000), cut at a change of label, each with the legend line and the header, and facts.md (seats, stays with their join and leave sources, devices, absent people, the legend, the lines per label). Reads the voices unless voices is false. Writes nothing into the meeting. CLI twin: ${toolCommand("meetings", "pack")} <meeting> --out <dir> [--chunk-chars <n>] [--no-voices].`,
});
export const transcript = defineMethod({
    name: "transcript",
    params: z.object({}),
    result: z.unknown(),
    resultName: "{ id?, startSec?, speakerId?, speaker, text }[]",
    effect: "read",
    doc: "The linked source transcript as recorded, before any correction. startSec is seconds from the recording's start, when the source has it. lines() is the corrected one.",
});
export const lines = defineMethod({
    name: "lines",
    params: z
        .object({
            withSuggested: z.boolean().optional(),
            dictionary: z.boolean().optional(),
            applyAbove: z.number().min(0).max(1).optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ lines: { at, speaker, text }[], voices, speakers, guesses, unattributed, notApplied }",
    effect: "read",
    doc: "The transcript with the speaker renames, the confirmed items and the dictionary applied, as the transcript command prints it. withSuggested: true also applies the suggested items (a preview); dictionary: false leaves the dictionary out. `speakers` counts the lines of each named person, `guesses` the lines shown as a guess `[Name: NN %]` per person guessed, `unattributed` the source labels nobody named. Each line can include band, speakerReviewOnly, nameSource, nameScore, questioned, unclear, voices and voiceGroup. The result's `voices` says why each anonymous voice (voiceGroup) shows its name: state (agreed, voice-only, words-only, conflict, neither), what the sound and the words say, the rules with up to three line numbers, and the open question (the CLI's evidence --raw prints the same list). A rule score is an estimate. A voice match score is a cosine. `notApplied` names each correction that found no line.",
});
export const voiceFeatures = defineMethod({
    name: "voiceFeatures",
    params: meetingVoice.params.omit({ meeting: true }),
    result: meetingVoice.result,
    effect: meetingVoice.effect,
    doc: meetingVoice.doc,
});
export const prepareListen = defineMethod({
    name: "prepareListen",
    params: listenPrepare.params.omit({ meeting: true }),
    result: listenPrepare.result,
    effect: listenPrepare.effect,
    doc: listenPrepare.doc,
});
export const enrolVoices = defineMethod({
    name: "enrolVoices",
    params: voiceEnrol.params.omit({ meeting: true }),
    result: voiceEnrol.result,
    effect: voiceEnrol.effect,
    doc: voiceEnrol.doc,
});

export const itemsList = defineMethod({
    name: "items.list",
    // An enum, as the CLI's --kind: a misspelt kind answered no rows (R2-MC11).
    params: z.object({ status: z.enum(ITEM_STATUSES).optional(), kind: z.enum(FINDING_KINDS).optional() }).strict(),
    result: z.unknown(),
    resultName: "{ id, question?, kind, status, confidence, what, rules }[]",
    effect: "read",
    doc: 'The meeting\'s items, optionally of one status ("suggested", "confirmed", "rejected") or kind ("speaker-range", "term", "question", "join", "label"). `what` is the one-line text the items command shows.',
});
export const itemsRows = defineMethod({
    name: "items.rows",
    params: z
        .object({ lowPriority: z.enum(["hide", "show"]).optional(), applyAbove: z.number().min(0).max(1).optional() })
        .strict(),
    result: z.unknown(),
    resultName:
        "{ meeting, rows: ReviewRow[], hidden, attendanceWarning?, attendanceDetail?, lineEvidence?, questionDetails? }",
    effect: "read",
    doc: `The review rows, as \`${toolCommand("meetings", "rows", "--json")}\` prints them: each item in the order listen asks, with its question as parts, its typed choices with confidence, its edit kind, sources, Moment and last decision. Optional attendanceWarning and attendanceDetail, lineEvidence (per source line) and questionDetails (per question); a missing field was not available, never a negative result. lowPriority: "show" keeps the open questions under the priority line.`,
});
export const add = defineMethod({
    name: "items.add",
    params: z.object({
        findings: z.array(findingSchema).min(1),
        allowDuplicates: z.boolean().optional(),
        force: z.boolean().optional(),
        /** Preview only, as `items add --plan`: each finding's status and lines; nothing is written. */
        plan: z.boolean().optional(),
    }),
    result: z.unknown(),
    resultName: "{ added: items.list rows, duplicates: string[], warnings } | plan: { warnings, findings }",
    effect: "reversible",
    doc: `Add validated findings under the meeting store lock. Equal open findings are retained and reported as duplicate ids; allowDuplicates appends deliberately. Answers added items.list rows, duplicate ids and warnings. An all-duplicate retry writes nothing. With plan: true, answers { warnings, findings: [{ finding, kind, status, lines }] } from the local transcript and writes nothing. CLI twin: ${toolCommand("meetings items add")} <meeting> --from-file <json> [--plan].`,
});
export const fromDecisions = defineMethod({
    name: "items.fromDecisions",
    params: z
        .object({
            /** One per transcript line: idx as evidence numbers the lines, speaker a name or "?" for nobody in particular. */
            decisions: z.array(lineDecisionSchema).min(1),
            /** Preview only, as `items from-decisions --plan`: the items.add plan of the findings; nothing is written. */
            dryRun: z.boolean().optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "items.add answer { added, duplicates, warnings, token } | dryRun: { warnings, findings }",
    effect: "reversible",
    doc: `Turn per-line speaker decisions ({ idx, speaker, confidence, reason }) into findings and add them as items.add does. A line decided to its label's own person adds nothing. The next lines of one label with one speaker and one reason become one speaker range at the lowest confidence; a line that shares its start second with another line gets its own range with "line"; "?" lines become a label finding with meaningless. Answers the items.add answer; with dryRun: true, the plan items.add answers with plan: true, from the local transcript, and writes nothing. CLI twin: ${toolCommand("meetings items from-decisions")} <meeting> --file <decisions.json> [--plan].`,
});
export const suggest = defineMethod({
    name: "items.suggest",
    params: z
        .object({
            rules: z.array(z.string()).optional(),
            attendance: z.string().min(1).optional(),
            attendanceId: z.string().trim().min(1).optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ fresh: items.list rows, retired: string[], warnings: string[], deviceOffers? }",
    effect: "reversible",
    doc: `Run ${toolCommand("meetings", "suggest")} with any of ${SUGGEST_RULES.join(", ")} (default all). Returns fresh items, retired item IDs and warnings, including an unavailable word check. With attendance "teams", a warning lists up to three matching chats by last call. Pass attendanceId to select one.`,
});
export const preview = defineMethod({
    name: "items.preview",
    params: z.object({ rules: z.array(z.enum(SUGGEST_RULES)).optional() }).strict(),
    result: z.unknown(),
    resultName: "{ changes: { meeting, fresh, updated, stays }, warnings }",
    effect: "read",
    doc: `Preview the next ${toolCommand("meetings", "suggest")} on saved evidence. Returns new items, existing item edits with before values, and participant stay edits. To save, call items.suggest with the same rules.`,
});
export const decide = {
    result: z.unknown(),
    resultName: "{ decided: string[], skipped: { id, reason, needs }[], token }",
    effect: "reversible" as const,
};
export const rejectParams = z
    .object({
        ids: ids.optional(),
        minConfidence: z.number().min(0).max(1).optional(),
        kind: z.enum(FINDING_KINDS).optional(),
        where: z.string().optional(),
        /** Why, kept in the decision journal; an agent relaying the user quotes the user's words here. */
        reason: z.string().min(1).optional(),
    })
    .strict();
export const confirm = defineMethod({
    name: "items.confirm",
    ...decide,
    // Only a confirm keeps a value; reject has its own schema, as in the CLI, so it refuses them (R2-MC12).
    params: rejectParams
        .omit({ kind: true, where: true })
        .extend({ speaker: z.string().optional(), proposed: z.string().optional() })
        .strict(),
    doc:
        'Confirm items (ids "i3", or a question\'s number "Q2"), or every suggested item at or above minConfidence (0..1). Transcripts apply confirmed items. A range nobody named needs `speaker`, a term with no spelling needs `proposed`; a question is answered by ear (' +
        toolCommand("meetings listen") +
        "). Those come back in `skipped` with the reason and what they need. `token` undoes it with items.reopen. `reason` is kept in the decision journal: to relay what the user said in chat, quote the user's words there, then call meetings.confirmRelayed({ meeting, items }), which asks the user in a window whether the decision is theirs. CLI twin: " +
        toolCommand("meetings confirm") +
        " <meeting> <items...> --reason <text> [--relayed] --json.",
});
export const reject = defineMethod({
    name: "items.reject",
    ...decide,
    params: rejectParams,
    doc:
        "Reject items by id, or every suggested item at or above minConfidence: they are never suggested again. `token` undoes it with items.reopen. `reason` is kept in the decision journal (quote the user's words when you relay them, then meetings.confirmRelayed). CLI twin: " +
        toolCommand("meetings reject") +
        " <meeting> <items...> --reason <text> [--relayed] --json.",
});
export const answer = defineMethod({
    name: "items.answer",
    params: answerActionSchema
        .pick({ question: true, answer: true, comment: true, newPerson: true, splitAtWords: true, replaces: true })
        .extend({ reason: z.string().min(1).optional() })
        .strict(),
    result: z.unknown(),
    resultName: "{ entry?, skipped, warnings?, check? }",
    effect: "reversible",
    doc:
        'Answer one question by its id or number ("Q12"), to relay what the user said in chat: a name of the choices, a full name, "A, then B", "several people", "I cannot tell" or "none of these". Other text stays a comment and the question stays open. It is your answer until the user confirms it (meetings.confirmRelayed). `check` asks back once: show its message and choices to the user, never choose yourself, then pass the picked action\'s answer, newPerson and replaces here. `entry.token` undoes it with items.reopen. CLI twin: ' +
        toolCommand("meetings listen") +
        " <meeting> --item Q12 --answer <text> [--new-person] [--replaces <token>] --json.",
});
export const reopen = defineMethod({
    name: "items.reopen",
    params: z
        .object({ ids: ids.optional(), token: z.string().min(1).optional() })
        .strict()
        .refine((params) => (params.ids?.length ?? 0) > 0 || params.token !== undefined, {
            message: "items.reopen needs ids, or the token of the decision to undo",
        }),
    result: z.unknown(),
    resultName: "{ reopened: string[], skipped: { id, reason }[] }",
    effect: "reversible",
    doc: "Undo a confirm, a reject or a speaker rename: each item gets back what the decision changed. Pass the `token` the decision answered; an item decided again since is refused, and nothing is reopened (NR20). A token with no ids undoes its whole decision, a rename's labels included.",
});
export const speakers = defineMethod({
    name: "speakers.stats",
    params: z.object({ gapSeconds: z.number().positive().optional() }).strict(),
    result: z.unknown(),
    effect: "read",
    doc: `Each speaker label's statistics: lines, talk time and spans (a gap of gapSeconds, ${DEFAULT_SPAN_GAP_SEC} by default, starts a new span), with who was present.`,
});
export const rename = defineMethod({
    name: "speakers.rename",
    params: z.object({ label: z.string().min(1), name: z.string().min(1) }).strict(),
    positional: ["label", "name"],
    result: z.unknown(),
    resultName: recordDoc,
    effect: "reversible",
    doc: 'Name a speaker label ("Speaker 2" → "Alice"): this meeting\'s transcripts use the name from now on. A label the linked transcript does not have is refused, with the labels it has.',
});
export const assignLines = defineMethod({
    name: "speakers.assign",
    params: z
        .object({
            person: z.string().min(1),
            /** The start time of each line, "12:34" or "1:02:03", with the line's index when two start together: "12:34#41". */
            lines: z.array(z.string().min(1)).min(1),
            reason: z.string().min(1).optional(),
        })
        .strict(),
    positional: ["person", "lines"],
    result: z.unknown(),
    resultName: "{ entry?, skipped, warnings? }",
    effect: "reversible",
    doc:
        'Name single transcript lines by their start times (`speakers.assign("Alice", ["12:34"])`). When two lines start within half a second, `skipped` names both, and "12:34#41" (time and line index) picks one. `entry.token` undoes it with items.reopen. CLI twin: ' +
        toolCommand("meetings people assign") +
        " <meeting> <person> --line <time> [--reason <text>] --json.",
});
export const severalVoices = defineMethod({
    name: "speakers.several",
    params: assignLines.params.omit({ person: true }).strict(),
    positional: ["lines"],
    result: z.unknown(),
    resultName: "{ entry?, skipped, warnings? }",
    effect: "reversible",
    doc:
        'Say that several people speak on single transcript lines, by their start times (`speakers.several(["12:34"])`). Each line then shows "several voices" instead of one name, and teaches no voice. A later answer about that line takes it back. `entry.token` undoes it with items.reopen. CLI twin: ' +
        toolCommand("meetings people assign") +
        " <meeting> --several --line <time> [--reason <text>] --json.",
});
export const set = defineMethod({
    name: "set",
    params: z
        .object({
            title: z.string().min(1).optional(),
            project: z.string().min(1).optional(),
            labels: z.array(z.string().min(1)).optional(),
            unlabel: z.array(z.string().min(1)).optional(),
            seats: meetingSeatsSchema.optional(),
            unset: unsetSpeakerFields.optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: recordDoc,
    effect: "reversible",
    doc: "Change the meeting's title, project, labels or seats. Room and remote seats accept names or half-open intervals {name, fromSec?, toSec?}. A new project or label joins the known ones. unlabel removes labels. unset accepts seats, speaker-labels or assignments. Undo restores those fields.",
});

export const meetingModeMethod = defineMethod({
    name: "mode",
    params: z.object({ mode: meetingsModeSchema.optional(), clear: z.literal(true).optional() }).strict(),
    result: z.unknown(),
    resultName:
        "{ meeting, project?, saved: { meeting?, project? }, commands: { suggest, finish }, choices, defaults }",
    effect: "reversible",
    doc: `The engine mode of this meeting. With no argument it only reads: what is saved on the meeting and on its project, and the mode suggest and finish run now, each with from (flag, meeting, project or default), every mode to pick from as choices (id, title, description) and each command's defaults. mode saves one on the meeting (it wins over the project's); clear removes it. CLI twin: ${toolCommand("meetings mode")} <meeting> [${MEETINGS_MODES.join("|")}] [--clear].`,
});
export const projectsMode = defineMethod({
    name: "projects.mode",
    params: z
        .object({ project: z.string().min(1), mode: meetingsModeSchema.optional(), clear: z.literal(true).optional() })
        .strict(),
    result: z.unknown(),
    resultName: "{ project, mode?, commands: { suggest, finish }, choices, defaults }",
    effect: "reversible",
    doc: `A project's engine mode: every step (suggest, finish, the voice refresh, enrolment) of its meetings runs it unless the meeting saves its own. With only project it reads; mode saves; clear removes it, so each command runs its default again (automatic for both). The answer lists every mode as choices (id, title, description) and the defaults. An unknown project is refused. CLI twin: ${toolCommand("meetings projects mode")} <project> [${MEETINGS_MODES.join("|")}] [--clear].`,
});

const modelSettingKey = z.enum(MODEL_SETTING_KEYS);
export const modelsSettings = defineMethod({
    name: "models.settings",
    params: z.object({ meeting: z.string().min(1).optional(), project: z.string().min(1).optional() }).strict(),
    result: z.unknown(),
    resultName:
        "{ project?, settings: { key, title, description, value?, from, unknown?, saved, fallback?, choices? }[] }",
    effect: "read",
    doc: `Which witness reads the words (words.witness), whether a line that the room and the call share is cut in two (words.cutLines), and how meetings may ask a model (models.access, account, name, runs, log): each value with the level it came from (project, global or default), what each level saves and the values to pick from. A meeting shows its project's; with no argument, the global level. CLI twin: ${toolCommand("meetings models show")} [meeting] [--project <name>] --json.`,
});
export const modelsSet = defineMethod({
    name: "models.set",
    params: z
        .object({
            key: modelSettingKey,
            value: z.string().min(1).optional(),
            clear: z.literal(true).optional(),
            project: z.string().min(1).optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ project?, settings }",
    effect: "reversible",
    doc: `Save one setting on a project, or on the global level without one; clear removes it. models.access all lets an API account be used, which can cost money: change it only when the user asks. CLI twin: ${toolCommand("meetings models set")} <key> [value] [--project <name>] [--clear].`,
});
export const modelsCalls = defineMethod({
    name: "models.calls",
    params: z.object({ meeting: z.string().min(1) }).strict(),
    result: z.unknown(),
    resultName: "{ meeting, calls, unreadable }",
    effect: "read",
    doc: `The model calls of a meeting, newest first, without their texts: at, runs, account, model, tokens, costUsd, sent and outcome. CLI twin: ${toolCommand("meetings models calls")} <meeting> --json.`,
});
export const modelsCall = defineMethod({
    name: "models.call",
    params: z.object({ meeting: z.string().min(1), id: z.string().min(1) }).strict(),
    result: z.unknown(),
    resultName: "{ …facts, texts?: { system, prompt, answer? } }",
    effect: "read",
    doc: `One model call with its whole system text, prompt and raw answer; id is the call's id, a unique start of it, or last. CLI twin: ${toolCommand("meetings models call")} <meeting> <id> --json.`,
});

export const person = z.object({ name: z.string().min(1), email: z.string().min(1).optional() });
export const projectsLabels = defineMethod({
    name: "projects.labels",
    params: z
        .object({
            project: z.string().min(1),
            add: z.array(z.string()).optional(),
            remove: z.array(z.string()).optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "string[]",
    effect: "reversible",
    doc: 'A project\'s known labels; add and remove change them. A project nobody knows is refused, unless add makes it. meetings.projects.labels({ project: "shop", add: ["Checkout 2.0"] }).',
});
export const projectsPair = defineMethod({
    name: "projects.pair",
    params: z
        .object({ project: z.string().min(1), people: z.array(person).min(1), note: z.string().optional() })
        .strict(),
    result: z.unknown(),
    resultName: "{ project, people }",
    effect: "reversible",
    doc: "Pair people with a project by hand (pairedBy manual). A later meeting with them proposes the project. One person can be in several projects.",
});
export const projectsUnpair = defineMethod({
    name: "projects.unpair",
    params: z
        .object({
            entryId: z.string().min(1).optional(),
            project: z.string().min(1).optional(),
            person: person.optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ project, name, email?, left }[] | { removed: boolean }",
    effect: "reversible",
    doc: "With entryId: remove the pairings that calendar entry made, in every project; a person another source still pairs stays. With project and person: remove that person from the project.",
});
export const projectsPeople = defineMethod({
    name: "projects.people",
    params: z.object({ project: z.string().min(1).optional() }).strict(),
    result: z.unknown(),
    resultName: "{ project, name, email?, pairedBy }[]",
    effect: "read",
    doc: "The people paired with each project, each with its sources (pairedBy: calendar entries and manual pairings).",
});
export const assignSweepMethod = defineMethod({
    name: "assign.sweep",
    params: z.object({}).strict(),
    result: z.unknown(),
    resultName: "{ asked: string[], advanced: { meeting, outcome }[] }",
    effect: "reversible",
    reaches: ["user"],
    doc: 'One "ask each time" pass, as the watcher runs it: read back answers and apply them, then post a decision-inbox question for each recent ended meeting without a project.',
});
export const assignProposals = defineMethod({
    name: "assign.proposals",
    params: z.object({}),
    result: z.unknown(),
    resultName: "{ proposals: { projects, likely?, labels, calendars, folder }, calendarNotes, skipped }",
    effect: "read",
    doc: "The ranked project proposals of this meeting, each with its reasons (folder rule, calendar name, title rule, paired people of an overlapping entry or among the recognised voices, people and title words of earlier meetings, words of its dictionary that were said), the project the meeting clearly looks like (likely: a guess, nothing is set), the overlapping calendar entries, label proposals and the Wispr folder step. calendarNotes names each calendar that could not be read.",
});
export const assignAsk = defineMethod({
    name: "assign.ask",
    params: z.object({ force: z.boolean().optional() }).strict(),
    result: z.unknown(),
    resultName: "{ formId?, skipped? }",
    effect: "reversible",
    reaches: ["user"],
    doc: "Post this meeting's project question to the decision inbox now (once per meeting; force asks again).",
});
export const assignApply = defineMethod({
    name: "assign.apply",
    params: z
        .object({
            project: z.string().min(1).nullable(),
            labels: z.array(z.string().min(1)).optional(),
            entryId: z.string().min(1).optional(),
            pairFolder: z.boolean().optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ project?, labels, paired, entry?, folderPaired?, waitsForFolder }",
    effect: "reversible",
    doc: "Apply an answer without the inbox: the project (null: none), labels, the overlapping calendar entry whose attendees get paired with the project, and whether to pair the source folder the meeting is in.",
});

export const locate = defineMethod({
    name: "locate",
    params: ref,
    positional: ["ref"],
    result: z.unknown(),
    resultName: "{ store, setting? } | { stopped: { folders, roots } } | null",
    effect: "read",
    doc: `Which meetings store holds this exact id: this one (no setting), the ordinary home or an agent scratch home (setting names the GENESIS_TOOLS_HOME to use). { stopped } means the scratch scan stopped at its folder bound before it found the id, so a store past it can still hold it: run it again with GENESIS_TOOLS_AGENT_SCRATCH_ROOT set to a smaller folder. null means that no store within the scan's reach holds it: a scratch store whose .genesis-tools folder is more than 8 levels below a scratch root is not read. A missing meeting never searches the other stores by itself. CLI: ${toolCommand("meetings", "locate")} <id>.`,
});
export const overview = defineMethod({
    name: "overview",
    params: z.object({ days: z.number().positive().optional() }).strict(),
    result: z.unknown(),
    resultName: "{ meetings: { id, title, day, project, badges }[], projects, needsYou }",
    effect: "read",
    doc: "The meetings of the last days (default 14) by day, each with its badges (no project, open questions, unclear speakers, recording only, transcript only, suggestions ready to confirm), and the meetings that wait for a person.",
});
export const projectsPreview = defineMethod({
    name: "projects.preview",
    params: z.object({ draft: matchDraftSchema.optional(), limit: z.number().int().positive().optional() }).strict(),
    result: z.unknown(),
    resultName: "{ id, title, project?, now: string[], draft: string[], changed }[]",
    effect: "read",
    doc: 'Which project each recent meeting matches by the saved rules, and with draft rules: { draft: { work: { titleWords: ["sync"], calendars: [], folders: { wisprflow: [] } } } }.',
});
const polishResult =
    "{ file, outPath, mode, outcome?, check: { verdict, message, diff? } | null, carried, warnings, parts: { record, lines, terms, questions }[] }";

export const polishBuild = defineMethod({
    name: "polish.build",
    params: z.object({ file: z.string().min(1), force: z.boolean().optional() }).strict(),
    positional: ["file", "force"],
    result: z.unknown(),
    resultName: polishResult,
    effect: "reversible",
    doc: `Write a meeting's polished markdown from its .polished.ts (export default defineMeetingsPolished({ … })) and the live records: each part's transcript with suggestions applied, speaker and term diffs, lines per person, open questions. Refuses (outcome "refused") when the markdown was edited by hand since the last build; force overwrites. Never writes the .ts or a record. Same as ${toolCommand("meetings polish build")} <file> [--force].`,
});
export const polishCheck = defineMethod({
    name: "polish.check",
    params: z.object({ file: z.string().min(1) }).strict(),
    positional: ["file"],
    result: z.unknown(),
    resultName: polishResult,
    effect: "read",
    doc: `Compare a polished markdown with what its .polished.ts and the records produce now, without writing: check.verdict is clean, stale, hand-edited or unstamped, with the diff. Same as ${toolCommand("meetings polish build")} <file> --check.`,
});
export const polishInit = defineMethod({
    name: "polish.init",
    params: z
        .object({
            from: z.string().min(1),
            out: z.string().min(1).optional(),
            records: z.array(z.string().min(1)).optional(),
            allLinks: z.boolean().optional(),
        })
        .strict(),
    positional: ["from", "out", "records", "allLinks"],
    result: z.unknown(),
    resultName: "{ path, report: { mapped, kept, notes }, unlinkedDir }",
    effect: "reversible",
    doc: `Write a NEW .polished.ts, once, from a draft polished JSON (every field becomes a config field or is kept under extras) or from a polished markdown that has none: its front matter and authored sections become config fields, its play links [[<token>:MM:SS]] tokens, and each section the build writes from the records keeps the markdown's text as an override, so the first build writes the same body. records names the parts of a markdown that names none; allLinks also makes tokens of the play links of an older meeting id or another time form (6:07), which the first build rewrites to the record id. Refuses an existing file. Same as ${toolCommand("meetings polish init")} --from <json|md> [--out <file>] [--record <id...>] [--all-links].`,
});

export const dictionaryTest = defineMethod({
    name: "dictionary.test",
    params: z
        .object({
            phrase: z.string().min(1),
            project: z.string().min(1).optional(),
            entry: dictionaryEntrySchema.optional(),
            meeting: z.string().min(1).optional(),
            limit: z.number().int().positive().optional(),
        })
        .strict(),
    positional: ["phrase", "project", "entry", "meeting", "limit"],
    result: z.unknown(),
    resultName: "{ text, fired: DictionaryEntry[], suggestions, counts, lines?, totalChanged?, truncated? }",
    effect: "read",
    doc: `What the dictionary (global, then the project) does to one phrase, and which entries fired, as ${toolCommand("meetings", "dictionary", "test")} --json prints it. With a draft entry and a meeting, also the first limit (default 200) lines of that meeting the entry would change, before and after, with totalChanged and truncated: true when more changed. Reads only.`,
});
export const audioPlan = defineMethod({
    name: "audio.plan",
    params: z.object({}).strict(),
    result: sourceAudioPlanSchema,
    effect: "read",
    doc: "Read-only reconciliation of permanent local audio, provider files and legacy archive files.",
});
export const audioApply = defineMethod({
    name: "audio.apply",
    params: z.object({ plan: sourceAudioPlanSchema }).strict(),
    positional: ["plan"],
    result: z.unknown(),
    effect: "reversible",
    doc: "Explicitly preserve a revalidated audio plan. Leaves originals untouched.",
});
export const audioClock = defineMethod({
    name: "audio.clock",
    params: z.object({ meeting: z.string().min(1).optional(), apply: z.boolean().optional() }).strict(),
    result: soundRecheckSchema,
    resultName:
        "{ checked, meetings: { meeting, before?, clock, moved: { mic?, system? } }[], skipped, applied, backup? }",
    effect: "reversible",
    doc: `Compares our own tracks with the sound of the source and returns the recordings where they play the wrong seconds: a track lies more than 0.1 s beside the source (moved: by how many seconds each track moves), or the source stopped and went on (clock.later: a correction after each step). Each has its saved clock (before) and the measured one (clock). Writes only with apply: true, after a backup of the old clock. Without a meeting it reads every recording, a few seconds each. CLI twin: ${toolCommand("meetings", "audio", "clock")} [<meeting>] [--apply] --json.`,
});
export const audioLines = defineMethod({
    name: "audio.lines",
    params: z.object({ meeting: z.string().min(1).optional(), apply: z.boolean().optional() }).strict(),
    result: lineRepairSchema,
    resultName:
        "{ checked, meetings: { meeting, shifts, lines, repeated, items, journal, sound, samples, backup? }[], skipped, applied }",
    effect: "reversible",
    doc: `Finds meetings whose source lost sound of one side in its own file and wrote the final lines of that side too early (shifts: channel, old times, shiftSec, number of lines). With apply: true it moves the lines, the items, the decision journal and the answers on them (moved, split, dropped, unplaced) and the sound of that side, after a backup of the folder. A finish does the same by itself before it names lines. Without a meeting it reads every one. CLI twin: ${toolCommand("meetings", "audio", "lines")} [<meeting>] [--apply] --json.`,
});

export const configGet = defineMethod({
    name: "config.get",
    params: z.object({ path: z.string().min(1).optional() }).strict(),
    positional: ["path"],
    result: z.unknown(),
    effect: "read",
    doc: 'The meetings settings with their defaults, or the value at one path ("global.capture.activeFps", or a JSON array of keys).',
});
export const configSet = defineMethod({
    name: "config.set",
    params: z.object({ path: z.string().min(1), value: z.unknown() }).strict(),
    positional: ["path", "value"],
    result: z.unknown(),
    effect: "reversible",
    doc: "Write one meetings setting; the whole config is validated first and nothing is written when it fails.",
});
export const recordStart = defineMethod({
    name: "recordStart",
    params: z
        .object({
            meeting: z.string().optional(),
            source: z.string().optional(),
            title: z.string().optional(),
            project: z.string().optional(),
            display: z.string().optional(),
            audio: z.string().optional(),
        })
        .strict(),
    result: z.unknown(),
    effect: "reversible",
    doc: `Start a recording (${toolCommand("meetings", "record", "start")}). Returns the meeting id, capturing identity, whether frames were omitted, and any partial-start reason.`,
});
export const watchOnceMethod = defineMethod({
    name: "watchOnce",
    params: z.object({}).strict(),
    result: z.string(),
    effect: "reversible",
    doc: `Run one ${toolCommand("meetings", "watch", "--once")} tick, including recording permission preflight, and return its outcome.`,
});
export const autostartMethod = defineMethod({
    name: "autostart",
    params: z
        .object({ mode: z.enum(["on", "off", "status"]).optional(), source: z.enum(MEETING_SOURCE_IDS).optional() })
        .strict(),
    positional: ["mode", "source"],
    result: z.unknown(),
    resultName: "{ enabled, sources: { id, label, enabled }[], running, lastFailure? }",
    effect: "reversible",
    doc: `Read or change what starts a recording by itself: meetings.autostart("on", "recorder") (CLI twin: ${toolCommand("meetings", "autostart")} on|off|status [--source <id>]). source "wisprflow" (the default) follows Wispr Flow's meetings; "recorder" follows a call in Teams or Google Meet by our own detection. Returns enabled (any source), each source with on or off, running and the last failed or partial start with its time and delivery receipts.`,
});
export const callWindow = defineMethod({
    name: "callWindow",
    params: callWindowOptionsSchema,
    result: z.unknown(),
    resultName:
        "{ platform, app?, pid?, microphone, readings: { atSec, facts: { speaking, muted, people, reason? } | null }[], windows, nodes?, ms?, cut?, changedClasses, dump? }",
    effect: "read",
    doc: `Who speaks, who is muted and who is in the running call, as its window shows it now: meetings.callWindow(). platform null: no app of a known call platform uses the microphone; facts null: the app shows no call. speaking null is not nobody: reason says why it was not read. {seconds} reads once a second and returns each change; {dump: "/abs/file.json"} writes the window's shape with private words replaced; {pid} reads that app. CLI twin: ${toolCommand("meetings", "call-window")} [--seconds <n>] [--dump <file>].`,
});
export const captureCostMethod = defineMethod({
    name: "captureCost",
    params: z.object({}).strict(),
    result: z.unknown(),
    resultName: "{ keptFrameCpuMs, observed?, displays, activeFps, idleFps, threshold, neverCapture }",
    effect: "read",
    doc: `The CPU each capture choice costs: the bench's cost per kept frame and the newest real recording's frame rate, and neverCapture: a fresh read of the never-capture windows (as captureBlockers()). CLI twin: ${toolCommand("meetings", "record", "cost")}.`,
});
export const captureBlockersMethod = defineMethod({
    name: "captureBlockers",
    params: z.object({}).strict(),
    result: z.unknown(),
    resultName:
        "{ listed, reason?, apps?: { pid, name, bundleId?, windows, displays, allowListed }[], action, quitApps, relaunch }",
    effect: "read",
    doc: `The apps that keep a never-capture window on a display (each capture stream there slows the whole screen), read fresh, and the capture.recorders.native.neverCapture setting. listed false: the recorder cannot list them, which is not none. CLI twin: ${toolCommand("meetings", "record", "blockers")}.`,
});
export const quitCaptureBlockersMethod = defineMethod({
    name: "quitCaptureBlockers",
    params: z.object({}).strict(),
    result: z.unknown(),
    resultName: "{ listed, reason?, quit, stayed, outside, configKey }",
    effect: "reversible",
    doc: `Quits the never-capture apps of the allow list (capture.recorders.native.neverCapture.quitApps) now; an app outside it is never quit and comes back in outside, with configKey naming the list. CLI twin: ${toolCommand("meetings", "record", "blockers", "--quit")}.`,
});
export const framesCompressMethod = defineMethod({
    name: "frames.compress",
    params: z
        .object({
            meetings: z.array(z.string().min(1)).min(1).optional(),
            due: z.boolean().optional(),
            dryRun: z.boolean().optional(),
            jobs: z.number().int().min(1).max(32).optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName:
        "{ busy?, dryRun, meetings: { meetingId, skip?, frames, encoded, cloned, copied, finished, dropped, over, failed, bytesBefore, bytesAfter, rows }[], plans: { meetingId, frames, bytes, skip? }[] }",
    effect: "destructive",
    doc: `Encode the JPEG frames of meetings as WebP, each at its own size in pixels, with capture.frameCompression.maxKb as the size target: a frame over it even at the lowest quality is still installed and counted in over. dropped counts the frames of a small change that took an earlier frame's picture instead of their own. The pass also points the rows of frames.jsonl, ocr.jsonl and recording.json at them and removes the JPEGs. A meeting is taken only once its recorder stopped, every kept frame has its OCR row and no failed read has a try left; skip says why one waits (no-frames, recording, ocr-running, ocr-pending, recent). meetings: ids or references (absent: every meeting); due: only meetings whose capture is capture.frameCompression.afterMinutes old; dryRun: plans only, nothing written. Needs cwebp (brew install webp). A JPEG that is gone does not come back. CLI twin: ${toolCommand("meetings", "frames", "compress")} [meetings...] [--due] [--all] [--dry-run].`,
});
export const screenTimelineMethod = defineMethod({
    name: "screenTimeline",
    params: z.object({ all: z.boolean().optional() }).strict(),
    result: z.unknown(),
    resultName:
        "{ displays, focusSpans?, frames: { file, path, meetingSec, inPause?, displayId, focusedDisplayId?, changed: OcrBox[] }[] }",
    effect: "read",
    doc: "Every frame in time order with changed OCR lines (all: every line too), the focused display when recorded, and its focusSpans. Older recordings have no focus history.",
});
export const saveClip = defineMethod({
    name: "saveClip",
    params: momentSave.params.omit({ meeting: true }),
    result: momentSave.result,
    resultName: momentSave.resultName,
    effect: "reversible",
    doc: "Save selected audio in this meeting's clips folder and Context, without playing. By default it has no tone or padding. Repeating the same cut returns its existing Context entry.",
});

export const exportMethod = defineMethod({
    name: "export",
    params: z
        .object({
            to: z.string().min(1).optional(),
            dryRun: z.boolean().optional(),
            ifEdited: z.enum(EXPORT_IF_EDITED).optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ path, folder, bytes, action, replaced, kept?, written }",
    effect: "reversible",
    doc: "Write the polished transcript (play links, dictionary, confirmed items) into the project's export folder, or into the folder `to` (a folder, never a file name: the file is written inside it). An edited note is kept: ifEdited beside (the config's default), refuse or replace.",
});

export const recordingSettings = defineMethod({
    name: "settings",
    params: z.object({}),
    result: z.unknown(),
    resultName: "{ settings, audio }",
    effect: "read",
    doc: `${RECORDER_SETTINGS_DOC} Only while this meeting is being recorded.`,
});
export const setRecordingSettings = defineMethod({
    name: "setSettings",
    params: recorderSetSchema,
    result: z.unknown(),
    resultName: "{ settings, audio, applied }",
    effect: "reversible",
    doc: `${RECORDER_SET_SETTINGS_DOC} Only while this meeting is being recorded.`,
});
export const recordingMark = defineMethod({
    name: "mark",
    params: z.object({ label: z.string().min(1).max(80) }),
    positional: ["label"],
    result: z.unknown(),
    resultName: "{ atMs, label }",
    effect: "reversible",
    doc: 'Marks this moment of the screen recording with a label ("demo starts"); the meeting\'s editor project lists it at its time in the movie. Only while this meeting is being recorded.',
});
export const screen = defineMethod({
    name: "screen",
    params: z
        .object({
            /** A transcript time: seconds, or "1:23:50" / "23:50". */
            at: z.union([z.number().nonnegative(), z.string().min(1)]).optional(),
            windowSec: z.number().positive().optional(),
            match: z.string().min(1).optional(),
            limit: z.number().int().positive().optional(),
            boxes: z
                .object({
                    level: z.enum(OCR_BOX_LEVELS).optional(),
                    outDir: z.string().min(1),
                    pad: z.number().int().nonnegative().optional(),
                    maxCrops: z.number().int().positive().optional(),
                })
                .strict()
                .optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName:
        "{ zeroMs, recorded, frames: { file, at, displayId, text, meetingSec? }[], boxes?: { file, selection, boxes: { text, x, y, width, height }[], annotated, crops }[] }",
    effect: "reversible",
    doc: 'The screen frames at a transcript time (at, windowSec) or that show a text (match, limit), from the recording\'s ocr.jsonl. With boxes: { outDir }, each frame\'s OCR boxes in frame pixels (level "block" default, or "line"): the ones holding match, or without match the ones that changed since the display\'s earlier frame, drawn numbered on the frame plus one PNG crop each in outDir. A frame taken while the source had stopped has no meetingSec.',
});
export const editorProject = defineMethod({
    name: "editorProject",
    params: z
        .object({
            /** "most-change" (default) or a display id. */
            display: z.union([z.literal("most-change"), z.number().int().nonnegative()]).optional(),
            windowSec: z.number().positive().optional(),
            /** Ranges in recording seconds that show a given display whatever the policy picks. */
            switches: z
                .array(
                    z.object({ from: z.number().nonnegative(), to: z.number().positive(), display: z.number().int() })
                )
                .optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ folder, proxy: { path, frames, plan }, transcript, captions }",
    effect: "reversible",
    doc: "Makes the meeting's screen recording an editor project in its folder: recording.json, proxy.mp4 (per 10 s window the display that changed most, or one display) and proxy.transcript.json, the transcript as captions with the speakers' names. Then movies.open(folder) edits it, and its findOnScreen(text) searches the OCR.",
});

export const commentsList = defineMethod({
    name: "comments",
    params: z.object({}).strict(),
    result: z.array(meetingCommentSchema),
    resultName: "MeetingComment[]",
    effect: "read",
    doc: "List this meeting's staged and sent comments, with read receipts and withdrawals.",
});
export const commentRead = defineMethod({
    name: "readComment",
    params: z.object({ id: z.string().min(1) }).strict(),
    positional: ["id"],
    result: meetingCommentSchema,
    resultName: "MeetingComment",
    effect: "destructive",
    doc: "Acknowledge a sent comment before acting on it. Refuses a comment withdrawn before acknowledgement.",
});
export const commentWithdraw = defineMethod({
    name: "withdrawComment",
    params: z.object({ id: z.string().min(1) }).strict(),
    positional: ["id"],
    result: meetingCommentSchema,
    resultName: "MeetingComment",
    effect: "destructive",
    doc: "Withdraw an unread comment. Refuses a comment the receiver has already acknowledged.",
});

const seatsRpc = meetingsMethod("meeting.seats.suggest");
export const roomDevices = defineMethod({
    ...meetingsMethod("people.devices.list"),
    name: "roomDevices",
    doc: `Return devices and, with {offers: true} or {meeting}, questions with their supporting meeting IDs and available titles. CLI: ${toolCommand("meetings people devices list")} [--offers] [--meeting <id>].`,
});
export const decideRoomDevice = defineMethod({
    ...meetingsMethod("people.devices.decide"),
    name: "decideRoomDevice",
    doc: `Return {changed, device, token?} for the owner's map, unmap, undo or yes/no answer. Answer with account, group and meetings from the offer, and the selected meeting when scoped. Undo sends {action: "undo", account, reverses: token}. Agent callers can read offers. CLI: ${toolCommand("meetings people devices")} map|unmap|answer.`,
});
const thresholdsRpc = meetingsMethod("meeting.thresholds.preview");
export const applySeats = defineMethod({
    name: "applySeats",
    params: seatsRpc.params.extend({
        replace: z.boolean().optional(),
        roomOnly: z.array(z.string().min(1)).min(1).optional(),
    }),
    result: seatsRpc.result.extend({ saved: z.boolean() }),
    effect: "reversible",
    doc: `Return the seat preview and saved flag. Accept names or timed room and remote entries. Save when seats are absent, or replace them with replace: true. roomOnly records just those microphone users from the preview, only when no seats exist. CLI: ${toolCommand("meetings", "seats")} <meeting> --apply --json, or --room-only <names...>.`,
});
export const voiceJobs = defineMethod({
    ...voicesJobs,
    name: "voiceJobs",
    doc: `Return current and recent voice jobs with progress, counts, errors and warnings (a naming pass that left a person with too few samples out of a split). CLI: ${toolCommand("meetings voices jobs")} [--project <p>] --json.`,
});
export const cancelVoiceJob = defineMethod({
    ...voicesJobsCancel,
    name: "cancelVoiceJob",
    positional: ["id"],
    doc: `Return the cancelled or terminal voice job, or null for an unknown id. CLI: ${toolCommand("meetings voices jobs cancel")} <id>.`,
});

export const backfillVoices = defineMethod({
    ...voiceBackfill,
    name: "backfillVoices",
    doc: `Return added, already-present and skipped counts for human-confirmed samples, by meeting and person. dryRun counts without saving. CLI: ${toolCommand("meetings", "voices", "backfill")} [meetings...] [--project <p>] [--dry-run] --json.`,
});
export const dedupeVoices = defineMethod({
    ...voicesDedupe,
    name: "dedupeVoices",
    doc: `Remove the voice samples that repeat a line the same person already holds (a backfill after a join learned it again under the joined record's id); the first saved sample of each line stays. Returns the rows, each with the id it keeps, and the token of the correction receipt that keeps the removed rows; undo is refused while the kept sample holds the line. dryRun lists them and saves nothing. The meetings service writes it, so an open Voices pane refreshes. CLI twin: ${toolCommand("meetings", "voices", "dedupe")} [--dry-run] --json.`,
});
export const seats = defineMethod({
    ...seatsRpc,
    name: "seats",
    doc: `Return the current seats, suggested seats and the reason and confidence for each person. Room and remote accept names or half-open stays { name, fromSec?, toSec? }. CLI: ${toolCommand("meetings", "seats")} <meeting> --json.`,
});
export const thresholds = defineMethod({
    name: "thresholds",
    params: thresholdsRpc.params.omit({ values: true }).extend({
        set: thresholdsRpc.params.shape.values.optional(),
        preview: z.boolean().optional(),
    }),
    result: thresholdsRpc.result,
    effect: "reversible",
    doc: `Return thresholds, changes, counts and warnings. Pass a meeting and set (name to number) to save globally, or preview: true to compare without saving. CLI: ${toolCommand("meetings", "thresholds")} [meeting] [--set name=value] [--preview] --json.`,
});
export const show = defineMethod({
    name: "show",
    params: seatsRpc.params.pick({ meeting: true }),
    result: z.unknown(),
    resultName: "ShowOutput",
    effect: "read",
    doc: `Return what ${toolCommand("meetings", "show")} <meeting> --json prints: the whole record with voice (readiness), screenPauses, lostSound (seconds of recorder sound lost per source, { mic?, system? }) and olderExports (exported and polished files written before a speaker's name last changed: { path, at, speakersChangedAt, missing? }). A field with nothing to say is absent.`,
});
export const voiceReadiness = defineMethod({
    name: "voiceReadiness",
    params: seatsRpc.params.pick({ meeting: true }),
    result: z.object({
        seats: z.boolean(),
        samples: z.number(),
        people: z.record(z.string(), z.number()),
        ready: z.boolean(),
        hints: z.array(z.string()),
    }),
    effect: "read",
    doc: `Return the voice field of ${toolCommand("meetings", "show")} <meeting> --json, including seat coverage, per-person sample counts, readiness and next commands.`,
});

const browsePerson = voicesList.params.pick({ person: true });
export const voices = defineMethod({
    ...voicesList,
    name: "voices",
    params: z.discriminatedUnion("scope", [
        browsePerson.extend({ scope: z.literal("meeting"), meeting: seatsRpc.params.shape.meeting }),
        browsePerson.extend({ scope: z.literal("project"), project: voicesList.params.shape.project.unwrap() }),
        browsePerson.extend({ scope: z.literal("global") }),
    ]),
    doc: `Return people, samples, learnt voice quality and conflicts for one meeting ID, project or the global library. CLI: ${toolCommand("meetings", "voices")} --json.`,
});

export const lineEligibility = defineMethod({
    name: "lineEligibility",
    params: seatsRpc.params.pick({ meeting: true }).extend({ line: z.number().int().nonnegative() }),
    result: z.object({
        channel: z.object({
            side: z.enum(["mic", "call", "mixed", "unknown"]),
            strong: z.boolean(),
            source: z.enum(["segments", "energy", "both", "none"]).optional(),
        }),
        choices: z.array(z.string()),
        excluded: z.array(z.object({ person: z.string(), reason: z.string() })),
        reviewOnly: z.boolean(),
    }),
    effect: "read",
    doc: `Return the channel, eligible people, exclusions with reasons and reviewOnly flag for a zero-based source transcript line. CLI: ${toolCommand("meetings", "evidence")} <meeting> --line-eligibility <index> --json.`,
});

export const play = defineMethod({
    name: "play",
    params: z
        .object({
            meeting: z.string().min(1),
            /** The transcript second to play from. */
            atSec: z.number().nonnegative(),
            /** With track: the range from atSec to here, as one cut, instead of on from atSec. */
            toSec: z.number().positive().optional(),
            /** Start this many seconds earlier; default playback.beforeSec, 0 for a range. */
            beforeSec: z.number().nonnegative().optional(),
            /** source-mic, source-call, mic-raw or system; absent: the best track of the line's seat. */
            track: z.string().min(1).optional(),
            player: z.enum(MEETING_PLAYERS).optional(),
            /** false: plan only; nothing is cut, written or started. */
            start: z.boolean().optional(),
            /** With track and toSec: cut exactly that range and return its file; nothing plays. */
            clip: z.boolean().optional(),
            /** As clip, and keep the file in the meeting's clips folder and Context. */
            save: z.boolean().optional(),
            title: z.string().optional(),
            quote: z.string().optional(),
        })
        .refine((params) => params.toSec === undefined || (params.track !== undefined && params.toSec > params.atSec), {
            message: "toSec needs track and must be after atSec; a range without a track is a Moment (play --to).",
        })
        .refine(
            (params) =>
                !(params.clip || params.save) ||
                (params.toSec !== undefined && params.beforeSec === undefined && params.player === undefined),
            { message: "A track clip needs an exact atSec to toSec range with track. Omit beforeSec and player." }
        ),
    result: z.unknown(),
    resultName:
        "{ track, path, channel?, fileFromSec, fileToSec, clock, fromSec, audioPath?, plannedCut?, startSec, cut, cutParts?, parts, list?, player, argv, pid? }",
    effect: "reversible",
    doc: `Play the meeting's sound from atSec (transcript seconds) in VLC or ffplay, on through the track's later pieces, or with toSec and track that range as one cut. Returns what plays (parts with their file seconds), the player's command line and, once started, its pid, and quiet when the chosen track is almost silent there; start: false plans only. A future WAV appears under plannedCut with audioPath and cutParts, and cut is false. CLI twin: ${toolCommand("meetings", "play")} <meeting> <time> [--to <time> --track <kind>] --json [--no-start]. clip: true cuts the exact range without playing and save: true keeps it (--clip, --save); start: false plans the cut and writes nothing.`,
});

export const diff = defineMethod({
    name: "diff",
    params: z.object({
        left: z.string().min(1),
        right: z.string().min(1),
        /** A third copy of the same source, or a .json file of ordered { i, level } rows. */
        reference: z.string().min(1).optional(),
    }),
    result: z.unknown(),
    effect: "read",
    doc: `Compare the suggested transcripts of two copies on the same saved source, line by line. Returns both readings, the counts and the reference checks. CLI twin: ${toolCommand("meetings", "diff")} <left> <right> [--reference <meeting-or-levels.json>] --json.`,
});

export const join = defineMethod({
    name: "join",
    params: z.object({
        /** The two records of one meeting that its source recorded as two, in any order. */
        meetings: z.array(z.string().min(1)).length(2),
        /** true: say what would join; nothing changes. */
        dryRun: z.boolean().optional(),
    }),
    result: z.unknown(),
    resultName:
        "{ into, dryRun, parts: [{ record, title, source, offsetMs, lines, items, renumbered, relabeled?, endSec }], gaps, rounded, sound, transcript: { lines, copied }, backup?, withdrawn? }",
    effect: "reversible",
    doc: `Join two recordings of one meeting into one record: the earlier one's id and clock, the later one's lines, items and journal at their own wall time, the gap between them kept empty, both folders cloned into a backup first (its README restores them). A speaker label both recordings use reads as "Speaker 1 (2)" on the later recording's lines, items, journal and seats (relabeled: own label to joined label). Each recording is read once and the joined transcript (joined line numbering and labels) is kept as the record's own copy (transcript.copied), so no later read asks the recordings' sources. Returns the parts, their place on the joined clock and the gaps. CLI twin: ${toolCommand("meetings", "join")} <meeting> <other> [--dry-run] --json.`,
});

export const joinRepair = defineMethod({
    name: "joinRepair",
    params: z.object({
        /** A joined meeting: its later recording's sound still in its own folder, or no own copy of its transcript yet. */
        meeting: z.string().min(1),
        /** true: say what would move; nothing changes. */
        dryRun: z.boolean().optional(),
    }),
    result: z.unknown(),
    resultName:
        "{ meeting, dryRun, repaired, reason?, slot?, sound?: { pieces, rows, levels, recordings: [{ record, offsetMs }] }, joinedFile?, transcript?: { lines }, lines?: { moved, unplaced, ambiguous }, journal?: { moved, unplaced, ambiguous }, retirements?: { restored, stayed }, retirementsLater?, backup? }",
    effect: "reversible",
    doc: `Bring a joined meeting to what join writes now. The later recording's sound of a meeting joined before 2026-11-25 moves into the joined record's folder: its recorder files and rows, its measured clock as its own entry, its source recording as a piece of one source file of the whole meeting (the gap silence). A meeting joined before its transcript was copied gets the joined transcript as its own copy (transcript.lines): each recording read once, so no later read asks the recordings' sources. It also moves the line addresses (an item's transcriptLine) that such a join left on the later recording's own lines onto the joined transcript's lines, each checked against the line it names, and writes each recording's firstLine (lines: { moved, unplaced, ambiguous }; an address that fits two lines counts as ambiguous and stays as it is). It checks the decision journal the same way on every run, also on a record repaired before: the line addresses of the item snapshots an Undo puts back, of the findings an add saved and of the lines an assign named (journal: { moved, unplaced, ambiguous }). When a naming pass ran between such a join and the address repair, it judged a later recording's range by the line its stale address named and set aside some for speaker-eligibility: the repair judges those again with a naming pass planned (never saved) on their own line, once, and makes the ones it keeps suggestions again (retirements: { restored, stayed }; a dry run judges them only on a meeting that keeps its copy, else retirementsLater says how many the real run judges); a range a person or an agent decided is never touched. Every folder it touches is cloned into a backup first; a second run changes nothing (repaired: false). CLI twin: ${toolCommand("meetings", "join")} <meeting> --repair [--dry-run] --json.`,
});

export const confirmRelayed = defineMethod({
    name: "confirmRelayed",
    params: z
        .object({
            meeting: z.string().min(1),
            /** Item ids (i42) or question labels (Q12) an agent answered from what the user said. */
            items: z.array(z.string().min(1)).min(1),
            /** Items of other meetings, shown in the same window. */
            also: z
                .array(z.object({ meeting: z.string().min(1), items: z.array(z.string().min(1)).min(1) }))
                .optional(),
            /** The user asked to see the window again after answering Not now: a new one is posted. */
            askAgain: z.boolean().optional(),
        })
        .strict(),
    result: z.unknown(),
    resultName: "{ request?, adopted: [{ meeting, items, token }], left, skipped }",
    effect: "reversible",
    doc: `Ask the user, in one confirmation window, whether answers an agent relayed from chat are the user's own: each row is the item with its decision, the user's quoted words, a Play button for its range and its own tick. Each ticked answer becomes the user's decision (journal actor request, relayedBy the agent), so voice samples and learning use it; Undo brings the agent's back. An agent's first call posts the window and throws the FOR AGENTS block; the window records the checked answers on confirmation. The same call again reports confirmed rows and recovers interrupted saves. A request that ended without the user's answer (withdrawn, timed out, unreachable) or whose window no longer shows it is posted again as a new attempt with the current rows; after the user's Not now it throws the block until askAgain: true says the user asked for the window again. CLI twin: ${toolCommand("meetings listen")} <meeting> --confirm-relayed <items...> [--ask-again] (another meeting's item as <meeting>:<item>) --json.`,
});

export const voiceLibraryMethods = {
    add: defineMethod({
        name: "voices.add",
        params: z
            .object({
                meeting: z.string().min(1),
                fromSec: z.number().nonnegative(),
                toSec: z.number().positive(),
                person: z.string().min(1),
                confirmed: z.boolean().optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: "{ samples, skipped?, confirmedBy }",
        effect: "reversible",
        doc: `Save the complete lines of the interval as the person's voice samples. Only the user confirms a sample: an agent's call with confirmed: true asks the user in a confirmation window and throws the FOR AGENTS block until the user confirmed there; the same call again then saves. Without confirmed it throws the block that says to ask the user first. CLI twin: ${toolCommand("meetings voices add")} <meeting> --from <time> --to <time> --person <name> --confirmed --json.`,
    }),
    list: defineMethod({
        ...voicesList,
        doc: `Return people, confirmed samples, learnt voices, conflicts and mergeHints (two owners that look like one person, with the command that merges them; maybe: true when one is a single word that only the other name has) in the requested scope, as in ${toolCommand("meetings voices")} [--project <p> | --meeting <id> | --all] --json.`,
    }),
    sample: defineMethod({
        ...voicesSample,
        doc: `Return a hash-verified track, file, channel and playback interval by stable ID or scoped sample number. CLI: ${toolCommand("meetings voices play")} <person> --sample <id|number> --no-start --json.`,
    }),
    samples: defineMethod({
        ...voicesList,
        name: "voices.samples",
        params: voicesList.params.required({ person: true }),
        doc: `Return the person's stable sample IDs and source details, as in ${toolCommand("meetings voices samples")} <person>.`,
    }),
    quality: defineMethod({
        ...voicesQuality,
        doc: `Return independent sample counts, neighbors and advisory outliers for each learnt voice, as in ${toolCommand("meetings voices quality")}.`,
    }),
    play: defineMethod({
        ...voicesSample,
        name: "voices.play",
        params: voicesSample.params.extend({ start: z.boolean().optional(), player: z.string().optional() }),
        effect: "reversible",
        doc: `Play the clip and return its verified path, track, channel and interval. Set start to false to resolve the clip as in ${toolCommand("meetings voices play")} <person> --sample <id> --no-start.`,
    }),
    move: defineMethod({
        ...voicesMove,
        doc: `Move a sample to the given owner and block the former owner from relearning it. Return the receipt or refusal from ${toolCommand("meetings voices move")}.`,
    }),
    reject: defineMethod({
        ...voicesReject,
        doc: `Reject the owner or source by sample ID. Return the receipt or refusal from ${toolCommand("meetings voices reject")}.`,
    }),
    remove: defineMethod({
        ...voicesRemove,
        doc: `Return the IDs and suggestions affected by ${toolCommand("meetings voices remove")}. Set preview to true for a planToken to pass when confirming.`,
    }),
    preview: defineMethod({
        ...voicesPreview,
        doc: `Read the voice labeler's proposal for each transcript line: index, times, text, current speaker, person, score, margin, the runner-up (next) and the refusal reason. Saves nothing. CLI twin: ${toolCommand("meetings voices preview")} <meeting> --json (--format tsv: one row per line).`,
    }),
    apply: defineMethod({
        ...voicesApply,
        doc: `Run the meeting's naming pass (its speaker suggestions from voices and seats) and return { meeting, added, warnings }. Names stay suggested; nothing is confirmed. One pass per meeting runs at a time in every process: this waits for one already running, then runs on what it left. A pass that a newer write overtook plans again from the record as it is now; a pass that changes nothing leaves the record as it was. CLI twin: ${toolCommand("meetings voices apply")} <meeting> --json.`,
    }),
    corrections: defineMethod({
        ...voicesCorrections,
        doc: `Return stale voice suggestions, unavailable items, a comparison key and the current private draft date if prepared. Reads only. CLI twin: ${toolCommand("meetings voices corrections")} <meeting> --json.`,
    }),
    withdraw: defineMethod({
        ...voicesWithdraw,
        doc: `A person can withdraw one stale voice suggestion. Agents are refused. Returns the decision receipt with entry.token for the meeting's items.reopen({ token }). CLI twin: ${toolCommand("meetings voices corrections")} <meeting> --item <id> --apply <key> --json.`,
    }),
    undo: defineMethod({
        ...voicesUndo,
        doc: `Undo a correction by token. Return the receipt or refusal from ${toolCommand("meetings voices undo")}.`,
    }),
    recheck: defineMethod({
        ...voicesRecheck,
        doc: `Return the names that agents confirmed from the voice alone and that rest on voice samples a correction took from the person since: { status, samples, affected, people, planToken }. Saves nothing; { apply: true } makes them suggestions again after a backup and returns the token for voices.undo. A name a person confirmed never changes. CLI: ${toolCommand("meetings voices recheck")} [--apply] --json.`,
    }),
    unknown: defineMethod({
        ...voicesUnknown,
        doc: `Return the unknown people who speak in several meetings: { setting, people: [{ seat, meetings, seconds, voices: [{ id, meeting, title, shownAs, seconds, lines, atSec, question?, state }] }], alone }. state says whether the question asks there (asks) or waits for the one of another meeting (waits). { meeting }: only the people of that meeting. CLI: ${toolCommand("meetings voices unknown")} [--meeting <id>] --json.`,
    }),
    apart: defineMethod({
        ...voicesApart,
        doc: `Say that the voice { voice: id } of voices.unknown is not the same person as in the other meetings, or with { from: [ids] } not as in these; it is kept, and the voice asks for itself again. { undo: true } takes it back. CLI: ${toolCommand("meetings voices apart")} <voice> [<other>...] [--undo] --json.`,
    }),
    rename: defineMethod({
        ...voicesRename,
        doc: `Name a person's voice samples again with no wrong-person refusal: a target the people list knows becomes a people merge (undo.method people.unmerge), a new name re-keys the samples (undo.method voices.undo). Set preview to true for the mechanism, sample IDs and planToken to pass when confirming. CLI: ${toolCommand("meetings voices rename")} <person> --to <person> [--yes] --json.`,
    }),
};

export const answerMethods = {
    recheck: defineMethod({
        ...itemsRecheck,
        doc: `Return what answers from before 2026-12-22 named outside the clip of their speaker question (a person can have heard some of it, because a clip was not cut then): { status, items, meetings, total: { lines, raised, questions, meetings, skipped }, skipped, planToken }. Every meeting, or { meeting }. Saves nothing; { apply: true } makes those lines guesses again after a backup and returns the token for items.undoRecheck. A line that a person decided in another way never changes. CLI: ${toolCommand("meetings items recheck")} [<meeting>] [--apply] --json.`,
    }),
    undoRecheck: defineMethod({
        ...itemsUndoRecheck,
        doc: `Give back every item that one items.recheck changed: { token, restored, refused }. CLI: ${toolCommand("meetings items recheck")} --undo <token> --json.`,
    }),
};

export const jobsMethods = {
    list: defineMethod({
        ...jobsList,
        doc: `Return the engine's own jobs after recordings, after a person's answers and for a changed voice, newest first: trigger, reason (why this meeting, for a changed voice), state, waitsFor.text, progress, result. { meeting?, active? }. CLI: ${toolCommand("meetings jobs list")} [--meeting <m>] [--active] --json.`,
    }),
    show: defineMethod({
        ...jobsShow,
        positional: ["id"],
        doc: `Return one engine job by id, or null. CLI: ${toolCommand("meetings jobs show")} <job> --json.`,
    }),
    log: defineMethod({
        ...jobsLog,
        positional: ["id"],
        doc: `Return what an engine job said as [{ n, at, text }]. CLI: ${toolCommand("meetings jobs log")} <job> [--after <n>] --json.`,
    }),
    start: defineMethod({
        ...jobsStart,
        doc: `Let the engine guess for { meeting } and return its job; a meeting with an active job returns that one. Guesses stay suggested. CLI: ${toolCommand("meetings jobs start")} <meeting> --json.`,
    }),
    cancel: defineMethod({
        ...jobsCancel,
        positional: ["id"],
        doc: `End an engine job that waits or runs and return it, or null for an unknown id. CLI: ${toolCommand("meetings jobs cancel")} <job> --json.`,
    }),
    settings: defineMethod({
        ...jobsSettings,
        doc: `Return what the engine does after a recording, with a recording that no other source wrote down, after a person's answers, in other meetings of a changed voice, on battery and after a finish, and what the facts of a meeting may do with its voices, as { project?, settings: [{ key, value, from, saved, choices, … }] }, for the global level, { project } or { meeting }. CLI: ${toolCommand("meetings jobs settings")} [--project <name>] --json.`,
    }),
    set: defineMethod({
        ...jobsSet,
        doc: `Save { key: "engine.afterRecording" | "sources.recorder.words.afterRecording" (when-missing or off, global only) | "engine.afterAnswers" | "engine.otherMeetings" | "engine.onBattery" | "engine.afterFinish" | "meetings.voices.witnesses" (teach, name or off, global only), value } or remove it with { key, clear: true }, globally or for { project }, and return the settings. CLI: ${toolCommand("meetings jobs set")} <key> [value] [--clear] [--project <name>] --json.`,
    }),
};

export const meetingsToolsetApi = defineApi({
    id: "meetings",
    global: "meetings",
    title: "Meetings",
    summary:
        "List and open meetings; read their corrected transcript, evidence and items; suggest, confirm and reject items; name speakers.",
    methods: [
        roomDevices,
        decideRoomDevice,
        applySeats,
        backfillVoices,
        dedupeVoices,
        voiceJobs,
        cancelVoiceJob,
        seats,
        thresholds,
        show,
        voiceReadiness,
        voices,
        lineEligibility,
        diff,
        play,
        join,
        joinRepair,
        confirmRelayed,
        ...Object.values(voiceLibraryMethods),
        ...Object.values(answerMethods),
        ...Object.values(jobsMethods),
        list,
        search,
        queue,
        summary,
        summaryPreview,
        summaryMake,
        sources,
        sourcesCheck,
        transcribePreview,
        transcribe,
        levels,
        schemaMethod,
        open,
        finish,
        look,
        measure,
        locate,
        overview,
        projectsLabels,
        projectsMode,
        modelsSettings,
        modelsSet,
        modelsCalls,
        modelsCall,
        projectsPair,
        projectsUnpair,
        projectsPeople,
        projectsPreview,
        dictionaryTest,
        polishBuild,
        polishCheck,
        polishInit,
        configGet,
        audioPlan,
        audioApply,
        audioClock,
        audioLines,
        configSet,
        captureCostMethod,
        captureBlockersMethod,
        quitCaptureBlockersMethod,
        framesCompressMethod,
        recordStart,
        autostartMethod,
        callWindow,
        watchOnceMethod,
        assignSweepMethod,
    ],
    handles: [
        {
            name: "Meeting",
            summary: "An opened meeting; `id` and `title` name it. Every call reads the meeting as saved now.",
            methods: [
                info,
                editPerson,
                voiceFeatures,
                prepareListen,
                enrolVoices,
                commentsList,
                commentRead,
                commentWithdraw,
                lines,
                transcript,
                evidence,
                lineTable,
                pack,
                voice,
                acousticInspect,
                acousticCollect,
                voiceCollect,
                voiceEnroll,
                acousticClip,
                voiceScore,
                itemsList,
                itemsRows,
                byChannel,
                add,
                fromDecisions,
                suggest,
                preview,
                confirm,
                reject,
                answer,
                reopen,
                speakers,
                rename,
                assignLines,
                severalVoices,
                set,
                meetingModeMethod,
                recordingSettings,
                setRecordingSettings,
                recordingMark,
                screen,
                editorProject,
                screenTimelineMethod,
                saveClip,
                exportMethod,
                assignProposals,
                assignAsk,
                assignApply,
            ],
        },
    ],
});
