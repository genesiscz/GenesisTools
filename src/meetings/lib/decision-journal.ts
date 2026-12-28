import { randomUUID } from "node:crypto";
import { existsSync, statSync, truncateSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { callerRecordHere, whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import type { AgentIdentity } from "@genesiscz/utils/agent/identity";
import { callerRecordLine, callerRecordOf } from "@genesiscz/utils/agent/identity/caller-record";
import { AgentInstructionsError } from "@genesiscz/utils/ai/agent-instructions";
import { harnessLabel, harnessOfRuntimeAgent } from "@genesiscz/utils/ai/providers/harness-index";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    type DictionaryScope,
    type MeetingsConfig,
    MeetingsConfigStore,
    mergeLabels,
    resolveDictionary,
} from "@genesiscz/utils/meetings/config";
import { MeetingsConflictError } from "@genesiscz/utils/meetings/conflict";
import { appendCorrections, type Correction, teachesDictionary } from "@genesiscz/utils/meetings/corrections";
import { isRosterControl, joinsTwoPeople } from "@genesiscz/utils/meetings/people";
import { RangeStrength, rangeStrength } from "@genesiscz/utils/meetings/range-strength";
import {
    type AgentActor,
    type DecisionActor,
    isPersonActor,
    MEETING_UNCHANGED,
    type MeetingChange,
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
    meetingItemSchema,
    nextId,
    type SpeakerAssignment,
    type SpellingReach,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule, meetingRuleNames } from "@genesiscz/utils/meetings/rules";
import { type MeetingSeats, remoteSeatNames, roomSeatNames, seatsFingerprint } from "@genesiscz/utils/meetings/seats";
import {
    idSchema,
    ownerKey,
    readVoiceLibrary,
    type SampleId,
    sameLine,
    sourceForVoicePrint,
    voicePrintSchema,
} from "@genesiscz/utils/meetings/voice-library";
import { atomicWriteFileSync, readFileIfExistsSync } from "@genesiscz/utils/storage/atomic-file";
import { heardLineAt } from "@genesiscz/utils/transcribe/apply";
import type { DictionaryEntry } from "@genesiscz/utils/transcribe/dictionary";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";
import { heardIn, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { prepareFindings } from "./add-findings";
import { answerCheck } from "./answer-checks";
import { ANSWER_LOG_FILE, type AnswerEvent, appendAnswerEvent, appendAnswerEvents, roundRunning } from "./answer-log";
import {
    type AnswerCheck,
    type AnswerRecheckAction,
    type CommentAction,
    type Decided,
    type DecisionAction,
    type DecisionSkip,
    type DictionaryChange,
    type FieldChange,
    type ItemChange,
    JOURNAL_FILE,
    type JournalAction,
    type JournalEntry,
    type JournalReadEntry,
    journalEntrySchema,
    type LabelChange,
    MEETING_FIELDS,
    type VoiceCorrectionAction,
} from "./decision-actions";
import { type Finding, findingItems } from "./findings";
import { appendLines, parseJsonLine } from "./ndjson-lines";
import { owedFollows } from "./owed-follows";
import { DEFAULT_LONGEST_CLIP_SEC } from "./played-part";
import { projectRequired } from "./project";
import {
    AnswerWithoutLineError,
    answerQuestion,
    dictionaryQuestion,
    learnedEntry,
    settleLookAlikes,
    siblingChoices,
    skipQuestion,
    splitQuestion,
} from "./question-answers";
import {
    heardTimes,
    inputNeeded,
    NONE_OF_THESE,
    namedSinceAskedReason,
    openQuestions,
    type QuestionItem,
    questionIdOf,
    questionLabel,
    reviewEvidenceOf,
} from "./questions";
import { type RejectFilter, rejectFilterIds } from "./reject-filter";
import type { ReviewRow } from "./review-row-schema";
import { type TermFix, termFixKey, termScreenWarnings } from "./screen-leads";
import { TOOL } from "./shared";
import { copiedMeeting } from "./sources";
import {
    type AssignReachStretch,
    assignConflictText,
    assignedTo,
    assignmentChanges,
    assignmentConflicts,
    assignmentsOf,
    assignmentText,
    assignNamesMoment,
    assignNeedsTranscript,
    putAssignments,
    renameJoinsWarning,
    revertAssignments,
    withdrawSeveral,
} from "./speaker-assign";
import { needsSpeakerReview } from "./speaker-scores";
import { decisionLedger, ledgerEntryFor, lineOf, type NameDeciders, renameKey } from "./transcript-corrections";
import {
    publishVoiceChanges,
    transitionAnsweredVoiceSamples,
    type VoicePrintChange,
    type VoiceTransition,
} from "./voice-samples";

const { log } = logger.scoped("meetings-journal");
const backfilledEntry = journalEntrySchema.pick({ meeting: true, token: true, voices: true });
const namingReceipt = z.object({
    meeting: z.string(),
    project: z.string(),
    nameSamples: z.array(idSchema).optional(),
    namedSamples: z.array(idSchema).optional(),
});

export {
    type Decided,
    type DecisionAction,
    type DecisionSkip,
    decisionActionSchema,
    type FieldChange,
    type ItemChange,
    JOURNAL_FILE,
    type JournalEntry,
    type JournalReadEntry,
    journalEntrySchema,
    type LabelChange,
    SKIP_NEEDS,
} from "./decision-actions";

/** The actions that change the record; a `comment` entry is history only (`note`). */
// The others are noted (`note`), never run: their writers changed the record themselves.
type RecordAction = Exclude<JournalAction, { kind: "comment" | "voice-correction" | "answer-recheck" }>;
type JournalActionKind = RecordAction["kind"];
type ActionOf<K extends JournalActionKind> = Extract<RecordAction, { kind: K }>;

export type MicShare = (fromSec: number, toSec: number) => number | undefined;

/** What "Several voices" needs to cut a question: the transcript, and the microphone's share when it is known. */
export interface SplitInputs {
    transcript(record: MeetingRecord): Promise<TranscriptEntry[]>;
    micShare?(record: MeetingRecord): Promise<MicShare | undefined>;
    /** What the recorder wrote down on each channel, for the word where the voices change over. */
    segments?(record: MeetingRecord): Promise<readonly EvidenceSegment[]>;
    people?(record: MeetingRecord): Promise<string[]>;
    /** A person's name as the meeting shows it (`meetingNamer`): an answer may use it, and stores it. */
    names?(record: MeetingRecord): (name: string) => string;
}

export interface DecisionRequest {
    /** A receipt lookup after a lost response. An unknown token never starts a new decision. */
    retryToken?: string;
    meeting: string;
    action: DecisionAction;
    actor: DecisionActor;
    reason?: string;
}

export interface RevertRequest {
    meeting: string;
    /** The token of the entry to undo: `Decided.entry.token`, `confirm --json`'s token, an item's `decision.token`. */
    token: string;
    /** Only these of its items (ids or `Q12`); all of them when absent. */
    items?: string[];
    actor: DecisionActor;
    reason?: string;
}

export interface DecisionJournalOptions {
    store: MeetingStore;
    /** Validate a local proposal against the locked record immediately before applying its action. */
    beforeDecision?: (record: MeetingRecord) => void;
    /** Internal observer of one committed mutation, with both snapshots taken under the record lock. */
    onApplied?: (snapshot: { before: MeetingRecord; after: MeetingRecord }) => void;
    /** The longest stretch a question plays (`global.playback.listen.longestClipSec`): an answer names no line outside it. */
    longestClipSec?: number;
    /** Where the corrections a decision confirms or withdraws go; the corrections ledger by default. */
    ledger?: (corrections: Correction[]) => void;
    /** The transcript and microphone share a split needs; an `add` anchors its findings to the same transcript. */
    split?: SplitInputs;
    now?: () => Date;
    /**
     * An answer, a skip or a split made while no listen round runs writes its own one-question round around its answer
     * log line (round-start, the line, round-end in one append), as `listen --answer` does, so a subscriber that waits
     * for a round's end hears it. The Meetings service sets it; a listen round writes its own round lines.
     */
    ownRound?: boolean;
    /**
     * Where a word a person adds to the dictionary goes, and what the dictionary question reads (the settings, the
     * dictionaries). The meetings config beside the store by default.
     */
    config?: MeetingsConfigStore;
}

/** What one action did to the record, besides the item and label changes the journal measures itself. */
interface ActionOutcome {
    history: MeetingChange;
    skipped?: DecisionSkip[];
    settled?: string[];
    corrections?: Correction[];
    /** The question this decision was about (answer, skip, split): the items it decided name it. */
    question?: string;
    /** False for an action that puts items back (reopen, revert): it stamps no decision on them. */
    stamps: boolean;
    /** Notes besides the skips (an added finding whose transcript anchor did not match). */
    warnings?: string[];
    /** What an answer leaves to ask back (`answerCheck`). */
    check?: AnswerCheck;
}

/** Read before the record's lock, for the actions that need more than the record (a split's transcript). */
interface Prepared {
    transcript?: TranscriptEntry[];
    people?: string[];
    /** A person's name as the meeting shows it (`SplitInputs.names`). */
    name?: (name: string) => string;
    micShare?: MicShare;
    segments?: readonly EvidenceSegment[];
    /** An `add`'s term fixes the screen near them spells otherwise, keyed by `termFixKey`. */
    screenWarnings?: Map<string, string>;
}

type FieldValues = Record<(typeof MEETING_FIELDS)[number], FieldChange["before"]>;

/** The meeting's own fields as a `set` and its Undo see them. */
function fieldValues(record: MeetingRecord): FieldValues {
    return { project: record.project, title: record.title, labels: [...record.labels], seats: record.seats };
}

function fieldChanges(was: FieldValues, now: FieldValues): FieldChange[] {
    return MEETING_FIELDS.flatMap((field) =>
        same(was[field], now[field])
            ? []
            : [
                  {
                      field,
                      ...(was[field] !== undefined ? { before: was[field] } : {}),
                      ...(now[field] !== undefined ? { after: now[field] } : {}),
                  },
              ]
    );
}

/** Puts one field of the record back to `value` (absent: no value). */
function putField(record: MeetingRecord, field: FieldChange["field"], value: FieldChange["before"]): void {
    if (field === "seats") {
        record.seats = value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
        return;
    }
    if (field === "labels") {
        record.labels = Array.isArray(value) ? [...value] : [];
        return;
    }

    const text = typeof value === "string" ? value : undefined;

    if (field === "project") {
        if (text === undefined) {
            delete record.project;
        } else {
            record.project = text;
        }

        return;
    }

    record.title = text ?? record.title;
}

interface ActionContext {
    now: string;
    /** The token that the entry of this decision gets. */
    token: string;
    longestClipSec: number;
    prepared: Prepared;
    /** A saved entry of this meeting by its token, for reopen and revert. */
    entryOf(token: string | undefined): JournalEntry | undefined;
    /**
     * Set when a person decides: whether this saved assignment is not yet a person's own. Giving it again, unchanged,
     * then makes it the person's (voice seeds and learning read only a person's assignments).
     */
    adopts?(assignment: SpeakerAssignment): boolean;
}

function renameOf(token: string, label: string): string {
    return SafeJSON.stringify([token, label]);
}

/**
 * The renames that an Undo took back and that nothing put back since, one key per decision and label (`renameOf`). An
 * Undo of an Undo brings the rename back. `entries` are in the order they were made.
 */
function undoneRenames(entries: readonly JournalEntry[]): ReadonlySet<string> {
    const undone = new Set<string>();
    /** What each Undo did: the decision it is about in the end, and whether that decision stands after it. */
    const undos = new Map<string, { decision: string; stands: boolean }>();
    for (const { action, token, labels } of entries) {
        if (action.kind !== "revert") {
            continue;
        }

        const earlier = undos.get(action.token);
        const undo = earlier ? { ...earlier, stands: !earlier.stands } : { decision: action.token, stands: false };
        undos.set(token, undo);
        for (const { label } of labels) {
            const key = renameOf(undo.decision, label);
            if (undo.stands) {
                undone.delete(key);
            } else {
                undone.add(key);
            }
        }
    }

    return undone;
}

/** The items a decision names one by one: the lines of an answered question, a respelled range, a confirm of one item. */
function directlyNamed(record: MeetingRecord, action: RecordAction): MeetingItem[] {
    const byRef = (ref: string) => record.items.find((item) => item.id === itemIdOf(record, ref));

    if (action.kind === "respell" || (action.kind === "confirm" && action.items.length === 1)) {
        const item = byRef(action.kind === "respell" ? action.item : action.items[0]!);
        return item ? [item] : [];
    }

    const question = action.kind === "answer" ? byRef(action.question) : undefined;
    // The range of a split line stays open until each part has its answer, so one part never names the line.
    return question?.kind === "question" && question.status === "confirmed"
        ? record.items.filter((item) => question.decides.includes(item.id) && item.status !== "suggested")
        : [];
}

interface ActionHandler<K extends JournalActionKind> {
    prepare?(
        record: MeetingRecord,
        action: ActionOf<K>,
        inputs: SplitInputs | undefined,
        store: MeetingStore
    ): Promise<Prepared>;
    /** Mutates `record`; returns what it did, or `skipped` alone when it changed nothing. */
    mutate(record: MeetingRecord, action: ActionOf<K>, context: ActionContext): ActionOutcome;
}

/** The value as it is stored: a key set to undefined is no key, since the record is written as JSON. */
function stored(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(stored);
    }

    if (typeof value === "object" && value !== null) {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([, entry]) => entry !== undefined)
                .map(([key, entry]) => [key, stored(entry)])
        );
    }

    return value;
}

/** Whether two values are the same once they are stored. */
export function same(a: unknown, b: unknown): boolean {
    return isDeepStrictEqual(stored(a), stored(b));
}

/** The items `after` differs from `before` in, each with both states; an item gone from `after` has no `after`. */
export function itemChanges(before: MeetingItem[], after: MeetingItem[]): ItemChange[] {
    const old = new Map(before.map((item) => [item.id, item]));
    const kept = new Set(after.map((item) => item.id));
    const changed = after.flatMap((item) => {
        const was = old.get(item.id);

        if (was && same(was, item)) {
            return [];
        }

        return [{ id: item.id, ...(was ? { before: was } : {}), after: structuredClone(item) }];
    });
    const removed = before.filter((item) => !kept.has(item.id)).map((item) => ({ id: item.id, before: item }));
    return [...changed, ...removed];
}

/** What a guess says and what it rests on. A run writes these together, so an Undo takes them back together. */
const GUESS_FIELDS = ["speaker", "candidates", "confidence", "rules", "evidence", "voices", "segments"] as const;

/**
 * Whether an answer changed the guess of a line that nobody heard, and only runs of the engine changed it since. What
 * the runs wrote rests on that answer, so none of it stays under the name from before.
 */
function lentGuess(item: MeetingItem, before: MeetingItem, after: MeetingItem | undefined): boolean {
    return (
        item.kind === "speaker-range" &&
        before.kind === "speaker-range" &&
        after?.kind === "speaker-range" &&
        after.evidence?.notPlayedBy !== undefined &&
        [item, before, after].every((one) => one.status === "suggested" && !one.decision) &&
        rangeStrength(item) === RangeStrength.Automatic
    );
}

function revertFields(item: MeetingItem, before: MeetingItem, after: MeetingItem | undefined): MeetingItem {
    if (lentGuess(item, before, after)) {
        const guess: Record<string, unknown> = { ...item };
        const was: Record<string, unknown> = before;

        for (const field of GUESS_FIELDS) {
            delete guess[field];

            if (was[field] !== undefined) {
                guess[field] = was[field];
            }
        }

        return meetingItemSchema.parse(guess);
    }

    const next: Record<string, unknown> = { ...item };
    const was: Record<string, unknown> = before;
    const changed: Record<string, unknown> = after ?? {};

    for (const key of new Set([...Object.keys(was), ...Object.keys(changed)])) {
        // A field someone changed since keeps its newer value.
        if (!same(next[key], changed[key])) {
            continue;
        }

        if (was[key] === undefined) {
            delete next[key];
        } else {
            next[key] = was[key];
        }
    }

    return meetingItemSchema.parse(next);
}

/** A piece that an answer cut from a range, and that only runs of the engine changed since. The range takes it back. */
function lentPiece(item: MeetingItem, made: MeetingItem | undefined): boolean {
    return (
        item.kind === "speaker-range" &&
        made?.kind === "speaker-range" &&
        made.evidence?.notPlayedBy !== undefined &&
        [item, made].every((one) => one.status === "suggested" && !one.decision) &&
        rangeStrength(item) === RangeStrength.Automatic
    );
}

/**
 * The inverse of `changes`: each field a decision set goes back to its value before, an item it made goes away (unless
 * changed since), and an item it removed comes back. Items and fields changed by anyone else since (an `items add`
 * during a round) stay as they are.
 */
export function revertChanges(items: MeetingItem[], changes: ItemChange[]): MeetingItem[] {
    const byId = new Map(changes.map((change) => [change.id, change]));
    const kept = items.flatMap((item) => {
        const change = byId.get(item.id);

        if (!change) {
            return [item];
        }

        if (!change.before) {
            return same(item, change.after) || lentPiece(item, change.after) ? [] : [item];
        }

        return [revertFields(item, change.before, change.after)];
    });
    const present = new Set(items.map((item) => item.id));
    const restored = changes.flatMap((change) =>
        !change.after && change.before && !present.has(change.id) ? [change.before] : []
    );
    return [...kept, ...restored];
}

/** The item id a reference names: `Q12` is the record's twelfth question, anything else is the id itself. */
export function itemIdOf(record: MeetingRecord, ref: string): string {
    return /^q\d+$/i.test(ref.trim()) ? questionIdOf(record, ref) : ref;
}

/** Picks the items a decision names: ids, or every suggested item at or above a confidence. */
function pickItems(record: MeetingRecord, ids: string[], minConfidence?: number): MeetingItem[] {
    if (minConfidence !== undefined) {
        return record.items.filter((item) => item.status === "suggested" && (item.confidence ?? 0) >= minConfidence);
    }

    const missing = ids.filter((id) => !record.items.some((item) => item.id === id));

    if (missing.length > 0) {
        throw new Error(`${record.id} has no item ${missing.join(", ")} (${TOOL} items ${record.id})`);
    }

    return record.items.filter((item) => ids.includes(item.id));
}

/**
 * The open question a reference names, or a skip that says why it is not one. `replaces`: the caller changes an earlier
 * answer to this question, so a name its lines got meanwhile does not close it.
 */
function openQuestion(
    record: MeetingRecord,
    ref: string,
    options: { replaces?: boolean; name?: (name: string) => string } = {}
): { question?: QuestionItem; skip?: DecisionSkip } {
    const id = itemIdOf(record, ref);
    const item = record.items.find((one) => one.id === id);

    if (item?.kind !== "question") {
        throw new Error(`${record.id} has no question ${ref} (${TOOL} items ${record.id} --kind question)`);
    }

    const named = options.replaces ? undefined : namedSinceAskedReason(record, item.id, options.name);
    return item.status === "suggested" && !named
        ? { question: item }
        : {
              skip: {
                  id,
                  reason: named ?? `${questionLabel(record, id)} is ${item.status} already`,
                  needs: "nothing",
              },
          };
}

/** A confirm or a reject of items, the CLI's `confirm` and `reject`. */
/**
 * A confirm or reject; with `replaces`, the earlier entry is undone for these items first and they are decided again
 * in the same entry (a person adopting an agent's decision), so the entry's Undo brings the earlier one back.
 */
function decideAgain(
    record: MeetingRecord,
    status: "confirmed" | "rejected",
    action: ActionOf<"confirm"> | ActionOf<"reject">,
    context: ActionContext
): ActionOutcome {
    if (!action.replaces) {
        return decideItems(record, status, action, context.now);
    }

    const earlier = context.entryOf(action.replaces);

    if (earlier?.action.kind !== action.kind) {
        throw new Error(`The replacement token must name an earlier ${action.kind} of these items`);
    }

    const items = action.items.map((ref) => itemIdOf(record, ref));
    const undone = ACTIONS.revert.mutate(record, { kind: "revert", token: earlier.token, items }, context);
    const decided = decideItems(record, status, { ...action, items }, context.now);
    return {
        ...decided,
        skipped: [...(undone.skipped ?? []), ...(decided.skipped ?? [])],
        corrections: [...(undone.corrections ?? []), ...(decided.corrections ?? [])],
    };
}

function decideItems(
    record: MeetingRecord,
    status: "confirmed" | "rejected",
    action: {
        items: string[];
        minConfidence?: number;
        speaker?: string;
        proposed?: string;
        reach?: SpellingReach;
        filter?: RejectFilter;
    },
    now: string
): ActionOutcome {
    const { minConfidence, speaker, proposed, reach } = action;

    if (minConfidence !== undefined && !(minConfidence >= 0 && minConfidence <= 1)) {
        throw new Error(`minConfidence ${minConfidence} must be between 0 and 1 (0.8 = 80 %)`);
    }

    if (action.items.length === 0 && minConfidence === undefined) {
        throw new Error("Name the items (i1 i2 …) or give a minimum confidence (0..1)");
    }

    const picked = pickItems(
        record,
        action.items.map((ref) => itemIdOf(record, ref)),
        minConfidence
    );
    const skipped: DecisionSkip[] = [];
    if (reach && (picked.length !== 1 || picked[0]?.kind !== "term")) {
        throw new Error("Spelling reach needs exactly one term item");
    }

    // Deciding an item the same way again changes nothing, so it mints no token that would void the first Undo (MC16).
    for (const item of picked) {
        const changes =
            status === "confirmed" &&
            ((item.kind === "speaker-range" && speaker !== undefined && speaker !== item.speaker) ||
                (item.kind === "term" &&
                    ((proposed !== undefined && proposed !== item.proposed) ||
                        (reach !== undefined && !same(reach, item.reach)))));

        if (item.status === status && !changes) {
            skipped.push({ id: item.id, reason: `it is ${status} already`, needs: "nothing" });
        }
    }

    if (action.filter) {
        // The ids were picked by a filter before the lock: an item that no longer matches it (confirmed, or its
        // confidence changed, in between) keeps its newer state.
        const matching = new Set(rejectFilterIds(record.items, action.filter));
        for (const item of picked.filter((one) => !skipped.some((skip) => skip.id === one.id))) {
            if (!matching.has(item.id)) {
                skipped.push({ id: item.id, reason: "it no longer matches the filter", needs: "nothing" });
            }
        }
    }

    if (status === "confirmed") {
        for (const item of picked.filter((one) => !skipped.some((skip) => skip.id === one.id))) {
            if (item.kind === "question") {
                const label = questionLabel(record, item.id);
                skipped.push({
                    id: item.id,
                    reason: `${label} is a question; answer it by ear: ${TOOL} listen ${record.id} --item ${label}`,
                    needs: "listen",
                });
            } else if (
                item.kind === "speaker-range" &&
                needsSpeakerReview(item) &&
                (minConfidence !== undefined || action.items.length !== 1)
            ) {
                skipped.push({
                    id: item.id,
                    reason: "An exclusion needs an individual speaker decision.",
                    needs: "listen",
                });
            } else if (item.kind === "speaker-range" && inputNeeded(item) === "speaker" && !speaker) {
                const candidates = item.candidates?.length ? ` Candidates: ${item.candidates.join(", ")}.` : "";
                skipped.push({ id: item.id, reason: `it has no speaker yet.${candidates}`, needs: "speaker" });
            } else if (item.kind === "term" && inputNeeded(item) === "proposed" && !proposed) {
                skipped.push({ id: item.id, reason: `"${item.heard}" has no spelling yet.`, needs: "proposed" });
            }
        }
    }

    const deciding = picked.filter((item) => !skipped.some((skip) => skip.id === item.id));
    const corrections: Correction[] = [];

    for (const item of deciding) {
        const prior = ledgerEntryFor(record, item, now);
        item.status = status;
        item.decidedAt = now;

        if (status === "confirmed" && item.kind === "speaker-range" && speaker) {
            item.speaker = speaker;
        }

        if (status === "confirmed" && item.kind === "term") {
            if (proposed) {
                spellTerm(item, proposed);
            }
            if (reach !== undefined) {
                item.reach = structuredClone(reach);
            }
        }

        corrections.push(...decisionLedger(prior, ledgerEntryFor(record, item, now)));
    }

    return {
        history: {
            command: status === "confirmed" ? "confirm" : "reject",
            change: deciding.map((item) => item.id).join(" "),
        },
        skipped,
        corrections,
        stamps: true,
    };
}

/** An agent's open suggestion that a replacement takes back: its kind, and its label when the replacement names one. */
function replaces(
    record: MeetingRecord,
    item: MeetingItem,
    replace: { kinds: readonly MeetingItem["kind"][]; label?: string }
): boolean {
    if (!replace.kinds.includes(item.kind) || item.status !== "suggested" || !item.rules.includes(MeetingRule.Agent)) {
        return false;
    }

    return replace.label === undefined || itemLabels(record, item).includes(replace.label);
}

/** The transcript labels an item is about: its own, or for a question the labels of what it decides. */
function itemLabels(record: MeetingRecord, item: MeetingItem): string[] {
    if (item.kind === "speaker-range" || item.kind === "label") {
        return [item.label];
    }

    if (item.kind !== "question") {
        return [];
    }

    const decided = record.items.flatMap((target) =>
        item.decides.includes(target.id) && (target.kind === "speaker-range" || target.kind === "label")
            ? [target.label]
            : []
    );
    const evidence = Array.isArray(item.evidence?.labels)
        ? item.evidence.labels.filter((label): label is string => typeof label === "string")
        : [];
    return [...decided, ...evidence];
}

/** A term's new spelling; a stem term's replacement stem follows it, or the transcript would keep the old one. */
function spellTerm(item: Extract<MeetingItem, { kind: "term" }>, text: string): void {
    item.proposed = text;
    if (item.heardStem) {
        item.proposedStem = text;
    }
}

/** The value a respelling sets, per kind: a refusal for a kind that has no text to edit. */
function respellItem(record: MeetingRecord, item: MeetingItem, text: string): DecisionSkip | undefined {
    switch (item.kind) {
        case "term":
            if (item.status === "confirmed" && item.proposed === text) {
                return { id: item.id, reason: `it is confirmed as "${text}" already`, needs: "nothing" };
            }

            spellTerm(item, text);
            delete item.quote;
            delete item.meaning;
            return undefined;
        case "speaker-range":
            if (item.status === "confirmed" && item.speaker === text) {
                return { id: item.id, reason: `it is confirmed as ${text} already`, needs: "nothing" };
            }

            item.speaker = text;
            return undefined;
        case "join":
            if (item.status === "confirmed" && item.joined === text) {
                return { id: item.id, reason: `it is confirmed as "${text}" already`, needs: "nothing" };
            }

            item.joined = text;
            return undefined;
        case "question": {
            const label = questionLabel(record, item.id);
            return {
                id: item.id,
                reason: `${label} is a question; answer it: ${toolCommand("meetings listen", record.id, "--item", label, "--answer", text)}`,
                needs: "listen",
            };
        }
        case "removal":
        case "label":
            return {
                id: item.id,
                reason: "a label that tracks no one person has no text to respell",
                needs: "nothing",
            };
    }
}

/** The item as it was before its decision, from what the item itself kept (`decision.previous`, else suggested). */
function restorePrevious(item: MeetingItem): void {
    const previous = item.decision?.previous;
    item.status = previous?.status ?? "suggested";

    if (previous?.decidedAt) {
        item.decidedAt = previous.decidedAt;
    } else {
        delete item.decidedAt;
    }

    if (previous && item.kind === "speaker-range") {
        if (previous.speaker) {
            item.speaker = previous.speaker;
        } else {
            delete item.speaker;
        }
    }

    if (previous && item.kind === "term") {
        if (previous.proposed) {
            item.proposed = previous.proposed;
        } else {
            delete item.proposed;
        }
        if (previous.reach) {
            item.reach = structuredClone(previous.reach);
        } else {
            delete item.reach;
        }
    }

    delete item.decision;
}

function reopenSkips(record: MeetingRecord, picked: MeetingItem[]): DecisionSkip[] {
    return picked.flatMap((item): DecisionSkip[] => {
        if (item.kind === "question") {
            const label = questionLabel(record, item.id);
            const token = item.decision?.token;
            return [
                {
                    id: item.id,
                    reason: token
                        ? `${label} is a question; take its answer back: ${TOOL} reopen ${record.id} ${label} --token ${token}`
                        : `${label} is a question; its answer is undone in listen`,
                    needs: "nothing",
                },
            ];
        }

        return item.status === "suggested" ? [{ id: item.id, reason: "it is not decided", needs: "nothing" }] : [];
    });
}

/** Writes `items` (changed in place or replaced) back into the record, and the ledger lines their change makes. */
function putBack(record: MeetingRecord, restore: Map<string, (item: MeetingItem) => MeetingItem>, now: string) {
    const corrections: Correction[] = [];
    record.items = record.items.map((item) => {
        const back = restore.get(item.id);

        if (!back) {
            return item;
        }

        const confirmation = ledgerEntryFor(record, item, now);
        const restored = back(item);
        // The Undo of a reject or a respelling brings the earlier confirmation back, so the ledger confirms it again.
        corrections.push(...decisionLedger(confirmation, ledgerEntryFor(record, restored, now)));
        return restored;
    });
    return corrections;
}

/** A revert of a token the journal never wrote: a decision made before the journal, undone from `decision.previous`. */
function revertUnjournaled(record: MeetingRecord, token: string, refs: string[] | undefined, now: string) {
    const ids = refs
        ? refs.map((ref) => itemIdOf(record, ref))
        : record.items.filter((item) => item.decision?.token === token).map((item) => item.id);
    const picked = pickItems(record, ids);
    const skipped = reopenSkips(record, picked);
    const reopening = picked.filter((item) => !skipped.some((skip) => skip.id === item.id));
    const changed = reopening.filter((item) => item.decision?.token !== token);

    if (changed.length > 0) {
        throw new MeetingsConflictError(
            "item-changed",
            `${changed.map((item) => `${item.id} (${item.status} now)`).join(", ")} was decided again after the decision this Undo names; nothing was reopened`
        );
    }

    const restore = new Map(
        reopening.map((item) => [
            item.id,
            (current: MeetingItem) => {
                restorePrevious(current);
                return current;
            },
        ])
    );
    return { skipped, corrections: putBack(record, restore, now), ids: reopening.map((item) => item.id) };
}

/** The changes of `entry` a revert of `refs` covers: a question named brings back its whole answer. */
function revertScope(
    record: MeetingRecord,
    entry: JournalEntry,
    refs: string[] | undefined
): { scope: ItemChange[]; skipped: DecisionSkip[] } {
    if (!refs) {
        return { scope: entry.changes, skipped: [] };
    }

    const ids = refs.map((ref) => itemIdOf(record, ref));
    const touched = new Set(entry.changes.map((change) => change.id));
    const whole = ids.some(
        (id) => touched.has(id) && entry.changes.find((change) => change.id === id)?.after?.kind === "question"
    );
    const outside = ids.filter((id) => !touched.has(id));
    const named = pickItems(record, outside);
    const skipped = reopenSkips(record, named);
    const decidedElsewhere = named.filter((item) => !skipped.some((skip) => skip.id === item.id));

    if (decidedElsewhere.length > 0) {
        throw new MeetingsConflictError(
            "item-changed",
            `${decidedElsewhere.map((item) => `${item.id} (${item.status} now)`).join(", ")} was decided by another decision than the one this Undo names; nothing was reopened`
        );
    }

    return { scope: whole ? entry.changes : entry.changes.filter((change) => ids.includes(change.id)), skipped };
}

function replacementScope(options: {
    record: MeetingRecord;
    earlier: JournalEntry;
    question: string;
    except: string[];
}): { entry: JournalEntry; except: string[]; skipped: DecisionSkip[] } {
    const { record, earlier, question } = options;
    const except = new Set(options.except.filter((id) => id !== question));
    const current = new Map(record.items.map((item) => [item.id, item]));
    const changes = new Map(earlier.changes.map((change) => [change.id, change]));
    const skipped: DecisionSkip[] = [];

    for (const change of earlier.changes) {
        if (
            change.id !== question &&
            !except.has(change.id) &&
            current.get(change.id)?.decision?.token !== change.after?.decision?.token
        ) {
            except.add(change.id);
            skipped.push({ id: change.id, reason: "its decision changed since the earlier answer", needs: "nothing" });
        }
    }

    const restoredTargets = earlier.changes.flatMap((change) =>
        change.before?.kind === "question" ? change.before.decides : []
    );
    for (const id of restoredTargets) {
        const item = current.get(id);
        if (id !== question && !changes.has(id) && item && item.status !== "suggested" && !except.has(id)) {
            except.add(id);
            skipped.push({ id, reason: "its decision changed since the earlier answer", needs: "nothing" });
        }
    }

    // Keeping a look-alike question also keeps the targets its answer set.
    for (const id of except) {
        const item = changes.get(id)?.after;
        if (item?.kind === "question") {
            for (const target of item.decides) {
                if (target !== question) {
                    except.add(target);
                }
            }
        }
    }

    return {
        entry: { ...earlier, changes: earlier.changes.filter((change) => !except.has(change.id)) },
        except: [...except],
        skipped,
    };
}

/** A term item's fix as the screen check reads it: a time, the heard words and the proposed spelling. */
function termFixOf(item: Extract<MeetingItem, { kind: "term" }>): TermFix | undefined {
    // An unclear mark (`[nejasné: …]`) asks; it spells nothing the screen could contradict.
    return item.atSec !== undefined && item.proposed && !item.proposed.startsWith("[")
        ? { atSec: item.atSec, heard: item.heard, proposed: item.proposed }
        : undefined;
}

/** The term fixes of a batch of findings, read as the items they become. */
function termFixesOf(findings: Finding[]): TermFix[] {
    return findingItems(findings, [], new Date().toISOString()).flatMap((item) => {
        const fix = item.kind === "term" ? termFixOf(item) : undefined;
        return fix ? [fix] : [];
    });
}

/** A seat is one person. A name that the record already has in a seat stays, so its other seats can still be edited. */
function refuseNoPerson(record: MeetingRecord, seats: MeetingSeats | undefined): void {
    const namesOf = (one: MeetingSeats | undefined) => [
        ...roomSeatNames(one),
        ...remoteSeatNames(one),
        ...(one?.microphones ?? []).flatMap((group) => group.people),
    ];
    const names = namesOf(seats);
    const known = [...names, ...record.participants.map((person) => person.name)];
    const saved = new Set(namesOf(record.seats));
    const wrong = names.find((name) => !saved.has(name) && (isRosterControl(name) || joinsTwoPeople(name, known)));

    if (wrong !== undefined) {
        throw new Error(
            isRosterControl(wrong)
                ? `"${wrong}" is a text of the call window and no person. Choose a person for the seat.`
                : `"${wrong}" names more than one person. Give each person a seat of their own.`
        );
    }
}

const ACTIONS: { [K in JournalActionKind]: ActionHandler<K> } = {
    confirm: { mutate: (record, action, context) => decideAgain(record, "confirmed", action, context) },
    reject: { mutate: (record, action, context) => decideAgain(record, "rejected", action, context) },
    respell: {
        mutate: (record, action, { now }) => {
            const id = itemIdOf(record, action.item);
            const item = pickItems(record, [id])[0]!;
            const text = action.text.trim();

            if (!text) {
                throw new Error(`A respelling of ${action.item} needs the new text`);
            }

            if (action.reach && item.kind !== "term") {
                throw new Error("Spelling reach needs a term item");
            }
            const prior = ledgerEntryFor(record, item, now);
            const reachChanged = item.kind === "term" && action.reach !== undefined && !same(action.reach, item.reach);
            const skip = respellItem(record, item, text);

            if (skip && !reachChanged) {
                return { history: { command: "respell", change: "" }, skipped: [skip], stamps: true };
            }

            if (item.kind === "term" && action.reach !== undefined) {
                item.reach = structuredClone(action.reach);
            }
            item.status = "confirmed";
            item.decidedAt = now;
            return {
                history: { command: "respell", change: `${id} → ${text}` },
                corrections: decisionLedger(prior, ledgerEntryFor(record, item, now)),
                stamps: true,
            };
        },
    },
    rephrase: {
        mutate: (record, action) => {
            const id = itemIdOf(record, action.question);
            const item = pickItems(record, [id])[0]!;
            if (item.kind !== "question") {
                throw new Error(`${action.question} is not a question`);
            }
            if (action.expectedText !== undefined && item.question !== action.expectedText) {
                throw new MeetingsConflictError(
                    "item-changed",
                    "The question wording changed since this draft opened; reload it before saving"
                );
            }
            item.question = action.text.trim();
            return { history: { command: "rephrase", change: `${id}: ${item.question}` }, stamps: false };
        },
    },
    answer: {
        prepare: async (record, action, inputs) => {
            const question = record.items.find(
                (item) => item.kind === "question" && item.id === itemIdOf(record, action.question)
            );
            if (question?.kind !== "question" || question.about !== "speaker") {
                return {};
            }
            const transcript = await inputs?.transcript(record).catch((error: unknown) => {
                log.debug({ error, meeting: record.id }, "answer without source words; voices remain unsplit");
                return undefined;
            });
            const name = inputs?.names?.(record);
            return { transcript, people: await inputs?.people?.(record), ...(name ? { name } : {}) };
        },
        mutate: (record, action, context) => {
            const { now, longestClipSec } = context;
            let except = (action.except ?? []).map((ref) => itemIdOf(record, ref));
            let undone: Correction[] = [];
            const skipped: DecisionSkip[] = [];

            if (action.replaces) {
                const id = itemIdOf(record, action.question);
                const earlier = context.entryOf(action.replaces);
                if (earlier?.action.kind !== "answer" || (earlier.question !== id && !earlier.settled.includes(id))) {
                    throw new Error("The replacement token must name an earlier answer to this question");
                }

                if (action.lookAlikes === "leave") {
                    const otherQuestions = [earlier.question, ...earlier.settled].filter(
                        (other): other is string => other !== undefined && other !== id
                    );
                    except.push(...otherQuestions);
                }

                const scope = replacementScope({ record, earlier, question: id, except });
                except = scope.except;
                skipped.push(...scope.skipped);
                undone =
                    ACTIONS.revert.mutate(
                        record,
                        { kind: "revert", token: earlier.token },
                        {
                            ...context,
                            entryOf: (token) => (token === earlier.token ? scope.entry : context.entryOf(token)),
                        }
                    ).corrections ?? [];

                // Undoing a replacement can restore a confirmed older answer. Only the questions in this
                // replacement's scope reopen so the new answer can update them and their look-alikes.
                const questions = new Set(
                    scope.entry.changes.filter((change) => change.after?.kind === "question").map((change) => change.id)
                );
                for (const item of record.items) {
                    if (item.kind === "question" && questions.has(item.id)) {
                        item.status = "suggested";
                    }
                }
            }

            const { question, skip } = openQuestion(record, action.question, {
                replaces: action.replaces !== undefined,
                ...(context.prepared.name ? { name: context.prepared.name } : {}),
            });
            if (!question) {
                return {
                    history: { command: "listen", change: "" },
                    skipped: [...skipped, ...(skip ? [skip] : [])],
                    stamps: true,
                };
            }

            const asked = structuredClone(question);
            // The suggestion is read before the answer changes the items it decides.
            const before = { ...record, items: structuredClone(record.items) };
            let corrections: Correction[];
            try {
                corrections = answerQuestion(record, question.id, {
                    answer: action.answer,
                    knownSpeaker: action.knownAnswer !== undefined,
                    newPerson: action.newPerson,
                    transcript: context.prepared.transcript,
                    longestClipSec,
                    people: context.prepared.people,
                    ...(context.prepared.name ? { name: context.prepared.name } : {}),
                    segments: action.segments,
                    ...(action.splitAtWords ? { splitAtWords: action.splitAtWords } : {}),
                    ...(action.comment ? { comment: action.comment } : {}),
                    now,
                    except,
                });
            } catch (error) {
                // A replacement has undone the earlier answer in this draft: only a throw keeps that answer.
                if (!(error instanceof AnswerWithoutLineError) || action.replaces) {
                    throw error;
                }

                return {
                    history: { command: "listen", change: "" },
                    skipped: [...skipped, { id: question.id, reason: error.message, needs: "listen" }],
                    stamps: true,
                };
            }
            const review = question.about === "speaker" ? reviewEvidenceOf(question) : undefined;
            const correctedInput =
                review?.inputChoices !== undefined && !review.inputChoices.includes(question.answer ?? action.answer);
            // A comment leaves the question open: nothing was corrected yet, so the clip stays usable.
            if (question.status === "confirmed" && question.evidence && correctedInput) {
                // Correcting the transcript contradicts the selected physical sample.
                question.evidence.cleanWindow = false;
            }
            if (question.status === "confirmed" && question.evidence && review?.voice) {
                // A related guess is calculated by the reader. It never writes to the other ranges.
                if (
                    !correctedInput &&
                    action.lookAlikes !== "leave" &&
                    !action.knownAnswer &&
                    !action.segments &&
                    !except.length
                ) {
                    question.evidence.offerRelated = true;
                } else {
                    delete question.evidence.offerRelated;
                }
            }
            if (question.group === "words" && question.about === "term" && question.status === "confirmed") {
                siblingChoices(record, question, question.answer ?? action.answer);
            }

            const alike =
                action.lookAlikes === "leave" || question.status !== "confirmed"
                    ? { settled: [], corrections: [] }
                    : settleLookAlikes(record, asked, { answer: question.answer ?? action.answer, now, except });
            const check = action.knownAnswer
                ? undefined
                : answerCheck({
                      before,
                      asked,
                      question,
                      action,
                      token: context.token,
                      people: context.prepared.people,
                      ...(context.prepared.name ? { name: context.prepared.name } : {}),
                  });
            return {
                ...(check ? { check } : {}),
                history: { command: "listen", change: `${question.id} → ${action.answer}` },
                settled: alike.settled,
                corrections: [...undone, ...corrections, ...alike.corrections],
                skipped,
                question: question.id,
                stamps: true,
            };
        },
    },
    skip: {
        mutate: (record, action, { now }) => {
            const { question, skip } = openQuestion(record, action.question);

            if (!question) {
                return { history: { command: "listen", change: "" }, skipped: skip ? [skip] : [], stamps: true };
            }

            skipQuestion(record, question.id, now);
            return {
                history: { command: "listen", change: `${question.id} skipped` },
                question: question.id,
                stamps: true,
            };
        },
    },
    split: {
        prepare: async (record, _action, inputs) => {
            if (!inputs) {
                throw new Error("A split needs the meeting's transcript; this journal was made without it");
            }

            const micShare = await inputs.micShare?.(record);
            const segments = micShare && (await inputs.segments?.(record));
            return {
                transcript: await inputs.transcript(record),
                ...(micShare ? { micShare } : {}),
                ...(segments ? { segments } : {}),
            };
        },
        mutate: (record, action, { now, prepared }) => {
            const { question, skip } = openQuestion(record, action.question);

            if (!question || !prepared.transcript) {
                return { history: { command: "listen", change: "" }, skipped: skip ? [skip] : [], stamps: true };
            }

            splitQuestion(record, question.id, {
                transcript: prepared.transcript,
                now,
                ...(prepared.micShare ? { micShare: prepared.micShare } : {}),
                ...(prepared.segments ? { segments: prepared.segments } : {}),
            });
            return {
                history: { command: "listen", change: `${question.id} split per line and voice` },
                question: question.id,
                stamps: true,
            };
        },
    },
    rename: {
        mutate: (record, action) => {
            const name = action.name.trim();

            if (!name) {
                throw new Error(`a rename of ${action.label} needs a name`);
            }

            const joins = renameJoinsWarning(record, action.label, name);

            if (name === action.label) {
                delete record.speakers.labels[action.label];
            } else {
                record.speakers.labels[action.label] = name;
            }

            return {
                history: { command: "speakers rename", change: `${action.label} → ${name}` },
                ...(joins ? { warnings: [joins] } : {}),
                stamps: false,
            };
        },
    },
    assign: {
        prepare: async (record, action, inputs) => {
            // A stretch with its label needs no transcript; a stretch of every voice, or a line by its start, does. A
            // stretch of one moment reads it when it can, because two lines can fit.
            if (!assignNeedsTranscript(action)) {
                return assignNamesMoment(action) && inputs
                    ? {
                          transcript: await inputs.transcript(record).catch((error: unknown) => {
                              log.debug({ error, meeting: record.id }, "an assignment of one moment without its line");
                              return undefined;
                          }),
                      }
                    : {};
            }

            if (!inputs) {
                throw new Error(
                    "An assignment of lines needs the meeting's transcript; this journal was made without it"
                );
            }

            return { transcript: await inputs.transcript(record) };
        },
        mutate: (record, action, { now, prepared, adopts }) => {
            const { assigned, skipped } = assignmentsOf(action, prepared.transcript);
            // Said with the plan and with the saved decision, so no door gives a person's answer away unseen.
            const warnings = assignmentConflicts({ record, transcript: prepared.transcript, assigned }).map(
                (conflict) => assignConflictText(conflict, action.person)
            );
            putAssignments(record, assigned, now, adopts);
            const change = assigned.map((one) => `${assignmentText(one)} → ${assignedTo(one)}`).join(", ");
            return {
                history: { command: "speakers assign", change },
                skipped,
                stamps: false,
                ...(warnings.length > 0 ? { warnings } : {}),
            };
        },
    },
    reopen: {
        mutate: (record, action, { now, entryOf }) => {
            const picked = pickItems(
                record,
                action.items.map((ref) => itemIdOf(record, ref))
            );
            const skipped = reopenSkips(record, picked);
            const reopening = picked.filter((item) => !skipped.some((skip) => skip.id === item.id));
            // Each item goes back to the state before its own last decision: the journal's snapshot when it has
            // one, else what the item kept (a decision older than the journal).
            const restore = new Map(
                reopening.map((item) => {
                    const change = entryOf(item.decision?.token)?.changes.find((one) => one.id === item.id);
                    const back = (current: MeetingItem): MeetingItem => {
                        if (change?.before) {
                            return revertFields(current, change.before, change.after);
                        }

                        restorePrevious(current);
                        return current;
                    };
                    return [item.id, back] as const;
                })
            );
            return {
                history: { command: "reopen", change: reopening.map((item) => item.id).join(" ") },
                skipped,
                corrections: putBack(record, restore, now),
                stamps: false,
            };
        },
    },
    add: {
        prepare: async (record, action, inputs, store) => {
            // The transcript anchors each join and line-bound term to one line; with none at hand, items go in as given.
            const transcript = await inputs?.transcript(record).catch((error: unknown) => {
                log.debug({ error, meeting: record.id }, "no transcript to check the anchors against");
                return undefined;
            });
            // What the screen showed near a term fix wins over a guess (polishing D7): a fix it spells otherwise warns.
            const fixes = termFixesOf(action.findings);
            const screenWarnings = await termScreenWarnings({ store, record, fixes }).catch((error: unknown) => {
                log.debug({ error, meeting: record.id }, "no screen record to check the term fixes against");
                return undefined;
            });
            return {
                ...(transcript ? { transcript } : {}),
                ...(screenWarnings?.size ? { screenWarnings } : {}),
            };
        },
        mutate: (record, action, { prepared, now }) => {
            if (action.findings.length === 0 && !action.replace) {
                throw new Error("An add needs at least one finding, or a replace that takes old suggestions back");
            }

            if (action.fence && seatsFingerprint(record.seats) !== action.fence.seats) {
                throw new MeetingsConflictError(
                    "item-changed",
                    `The seats of ${record.id} changed while these findings were planned; plan them again.`
                );
            }

            const { replace } = action;
            for (const item of record.items) {
                if (replace && replaces(record, item, replace)) {
                    item.status = "rejected";
                    item.decidedAt = now;
                }
            }
            const { added, warnings } = prepareFindings({
                findings: action.findings,
                items: record.items,
                allowDuplicates: action.allowDuplicates,
                force: action.force,
                ...(prepared.transcript ? { transcript: prepared.transcript } : {}),
            });
            record.items.push(...added);
            const screen = prepared.screenWarnings;
            const screenWarnings = screen
                ? added.flatMap((item) => {
                      const fix = item.kind === "term" ? termFixOf(item) : undefined;
                      const warning = fix ? screen.get(termFixKey(fix)) : undefined;
                      return warning ? [`${item.id}: ${warning}`] : [];
                  })
                : [];
            return {
                history: { command: "items add", change: `${added.length} finding${added.length === 1 ? "" : "s"}` },
                warnings: [...warnings, ...screenWarnings],
                // The suggestions a replacement rejected carry its token, so a later decision on them fences its Undo;
                // the added items have no earlier state and take no stamp.
                stamps: replace !== undefined,
            };
        },
    },
    set: {
        mutate: (record, action) => {
            if (action.seats && action.seatsIfAbsent && record.seats) {
                throw new Error(
                    `Seats are already set. To replace them: ${toolCommand("meetings seats", record.id, "--replace")}`
                );
            }
            refuseNoPerson(record, action.seats);
            const labels = action.labels ?? [];
            const unlabel = action.unlabel ?? [];
            const removed = new Set(unlabel.map((label) => label.toLowerCase()));
            record.project = action.project ?? record.project;
            record.title = action.title ?? record.title;
            if (action.unset?.includes("seats")) {
                if (action.seats || action.seatsIfAbsent) {
                    throw new Error("Cannot both set and unset seats.");
                }
                delete record.seats;
            } else if (action.seats) {
                record.seats = action.seats;
            }
            if (action.unset?.includes("speaker-labels")) {
                record.speakers.labels = {};
            }
            if (action.unset?.includes("assignments")) {
                delete record.speakers.assignments;
            }
            record.labels = mergeLabels(record.labels, labels).filter((label) => !removed.has(label.toLowerCase()));
            const change = [
                action.project ? `project ${action.project}` : "",
                action.title ? `title "${action.title}"` : "",
                action.seats ? "seats and microphone groups" : "",
                ...(action.unset ?? []).map((field) => `unset ${field}`),
                labels.length > 0 ? `labels + ${labels.join(", ")}` : "",
                unlabel.length > 0 ? `labels - ${unlabel.join(", ")}` : "",
            ].filter(Boolean);
            return { history: { command: "set", change: change.join(", ") }, stamps: false };
        },
    },
    revert: {
        mutate: (record, action, { now, entryOf }) => {
            const target = entryOf(action.token);

            if (!target) {
                const legacy = revertUnjournaled(record, action.token, action.items, now);
                return {
                    history: { command: "reopen", change: legacy.ids.join(" ") },
                    skipped: legacy.skipped,
                    corrections: legacy.corrections,
                    stamps: false,
                };
            }

            const { scope, skipped } = revertScope(record, target, action.items);
            const current = new Map(record.items.map((item) => [item.id, item]));
            const pending = scope.filter((change) => {
                const item = current.get(change.id);

                if (!item) {
                    return change.after === undefined;
                }

                if (change.before && same(item, change.before)) {
                    const reason =
                        item.status === "suggested"
                            ? "it is not decided"
                            : "it is as it was before that decision already";
                    skipped.push({ id: change.id, reason, needs: "nothing" });
                    return false;
                }

                return true;
            });
            const changedSince = pending.filter((change) => {
                const item = current.get(change.id);
                return (
                    item !== undefined &&
                    (item.decision?.token !== change.after?.decision?.token ||
                        (target.action.kind === "rephrase" && !same(item, change.after)))
                );
            });

            if (changedSince.length > 0) {
                throw new MeetingsConflictError(
                    "item-changed",
                    `${changedSince.map((change) => `${change.id} (${current.get(change.id)?.status} now)`).join(", ")} was decided again after the decision this Undo names; nothing was reopened`
                );
            }

            // A label already back to its name before needs nothing; one renamed again since refuses the Undo.
            const labels = action.items
                ? []
                : target.labels.filter((label) => record.speakers.labels[label.label] !== label.before);
            const labelsSince = labels.filter((label) => record.speakers.labels[label.label] !== label.after);

            if (labelsSince.length > 0) {
                throw new MeetingsConflictError(
                    "item-changed",
                    `${labelsSince.map((label) => label.label).join(", ")} was renamed again after the decision this Undo names; nothing was undone`
                );
            }

            // A meeting field already back needs nothing; one changed again since refuses the Undo, as an item does.
            const values = fieldValues(record);
            const fields = action.items
                ? []
                : (target.fields ?? []).filter((field) => !same(values[field.field], field.before));
            const fieldsSince = fields.filter((field) => !same(values[field.field], field.after));

            if (fieldsSince.length > 0) {
                throw new MeetingsConflictError(
                    "item-changed",
                    `the ${fieldsSince.map((field) => field.field).join(" and ")} of ${record.id} changed again after the decision this Undo names; nothing was undone`
                );
            }

            for (const field of fields) {
                putField(record, field.field, field.before);
            }

            if (!action.items) {
                revertAssignments(record, target.assignments ?? []);
            }

            const corrections: Correction[] = [];
            const before = new Map(record.items.map((item) => [item.id, ledgerEntryFor(record, item, now)]));
            record.items = revertChanges(record.items, pending);

            for (const change of pending) {
                const item = record.items.find((one) => one.id === change.id);
                corrections.push(
                    ...decisionLedger(before.get(change.id), item ? ledgerEntryFor(record, item, now) : undefined)
                );
            }

            for (const label of labels) {
                if (label.before === undefined) {
                    delete record.speakers.labels[label.label];
                } else {
                    record.speakers.labels[label.label] = label.before;
                }
            }

            const unassigned = action.items ? [] : (target.assignments ?? []).map((change) => change.id);
            return {
                history: {
                    command: "reopen",
                    change: [...pending.map((change) => change.id), ...unassigned].join(" "),
                },
                skipped,
                corrections,
                ...(target.question && pending.some((change) => change.id === target.question)
                    ? { question: target.question }
                    : {}),
                stamps: false,
            };
        },
    },
};

/** Validate the entire selected sequence on a draft before any token is sent.
 * Journal order is authoritative when several writes have the same timestamp.
 * Copied history and another person's later decision never belong to this operation. */
export function planAgentReverts(record: MeetingRecord, newestFirst: readonly JournalReadEntry[], since: Date) {
    if (!Number.isFinite(since.getTime())) {
        throw new Error("Invalid start of the journal interval.");
    }
    const draft = structuredClone(record);
    const targets = [];
    for (const entry of newestFirst) {
        if (
            entry.actor.kind !== "agent" ||
            entry.copiedFrom ||
            entry.revertedBy ||
            entry.action.kind === "revert" ||
            entry.action.kind === "comment" ||
            entry.action.kind === "voice-correction" ||
            entry.action.kind === "answer-recheck"
        ) {
            continue;
        }
        if (entry.meeting !== record.id || !Number.isFinite(Date.parse(entry.at))) {
            throw new Error("Unbound agent journal entry. No Undo attempted.");
        }
        if (Date.parse(entry.at) < since.getTime()) {
            continue;
        }
        if (entry.action.kind === "unsupported") {
            throw new Error("Unknown agent action. No Undo attempted.");
        }
        const existing = new Map(draft.items.map((item) => [item.id, item]));
        for (const change of entry.changes) {
            const current = existing.get(change.id);
            if (!same(current, change.after) && !same(current, change.before)) {
                throw new MeetingsConflictError(
                    "item-changed",
                    `Item ${change.id} changed since the selected action. No Undo attempted.`
                );
            }
        }
        ACTIONS.revert.mutate(
            draft,
            { kind: "revert", token: entry.token },
            {
                now: entry.at,
                token: entry.token,
                entryOf: () => entry,
                prepared: {},
                longestClipSec: DEFAULT_LONGEST_CLIP_SEC,
            }
        );
        targets.push({ token: entry.token, at: entry.at, kind: entry.action.kind });
    }
    return targets;
}

/** Runs one action's handler; the kind and the action travel together so the table entry and its action agree. */
function handlerOf<K extends JournalActionKind>(kind: K): ActionHandler<K> {
    return ACTIONS[kind];
}

function labelChanges(before: Record<string, string>, after: Record<string, string>): LabelChange[] {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((label) =>
        before[label] === after[label]
            ? []
            : [
                  {
                      label,
                      ...(before[label] !== undefined ? { before: before[label] } : {}),
                      ...(after[label] !== undefined ? { after: after[label] } : {}),
                  },
              ]
    );
}

/**
 * The answer log's line for an entry, the one `--subscribe-answers` prints: an answer, a skip, a split, or the Undo
 * of one of them (`reopened`). Other decisions are not part of a listening round and write none.
 */
function answerEventOf(entry: JournalEntry, reverted: JournalEntry | undefined): AnswerEvent | undefined {
    const { action, at } = entry;
    // A replacing add rejects open questions as a rejection does: a listener hears the round end the same way.
    if (action.kind === "reject" || action.kind === "add") {
        const items = entry.changes
            .filter(
                (change) =>
                    change.before?.kind === "question" &&
                    change.before.status === "suggested" &&
                    change.after?.status === "rejected"
            )
            .map((change) => change.id);
        if (items.length > 0) {
            return { event: "questions-rejected", at, items, open: -1 };
        }
    }

    if (action.kind === "revert") {
        const item = entry.question;

        if (!reverted || !item) {
            return undefined;
        }

        return { event: "reopened", at, item, ...(reverted.settled.length > 0 ? { also: reverted.settled } : {}) };
    }

    const item = entry.question;
    const question = entry.changes.find((change) => change.id === item)?.after;

    if (!item || question?.kind !== "question") {
        return undefined;
    }

    if (action.kind === "skip") {
        return { event: "skipped", at, item };
    }

    if (action.kind === "split") {
        const into = entry.changes.filter((change) => !change.before && change.after?.kind === "question").length;
        return { event: "split", at, item, into };
    }

    if (action.kind !== "answer") {
        return undefined;
    }

    // "I cannot tell" is a skip in words. "Several people" also closes the question, and says something of its lines.
    // The removal of an earlier answer's assignment says nothing of a line: only an added one does.
    if (question.status === "rejected" && !entry.assignments?.some((change) => change.after)) {
        return { event: "skipped", at, item };
    }

    return {
        event: "answered",
        at,
        item,
        about: question.about,
        fromSec: question.fromSec,
        toSec: question.toSec,
        question: question.question,
        ...(question.heard ? { heard: question.heard } : {}),
        answer: action.answer,
        ...(action.comment ? { comment: action.comment } : {}),
        settled: entry.settled,
        decided: entry.changes.flatMap((change) =>
            change.id !== item && change.after && change.before?.status !== change.after.status
                ? [{ item: change.id, status: change.after.status }]
                : []
        ),
    };
}

/**
 * Who is calling this process, as a decision's actor: an agent with its harness, its session and the record of the
 * call (`caller`: model, account, checkout, terminal, host thread), else a person at the command line. Without an
 * identity it reads this process (the record's facets only for an agent, so a person's command reads nothing more); a
 * given identity is used as it is, with no read. The Meetings service takes it from a connection's hello instead.
 */
export function callerActor(
    identity?: Pick<AgentIdentity, "agent" | "sessionId" | "isInAgent"> & Partial<AgentIdentity>
): DecisionActor {
    const who = identity ?? whoIsCallingHere();

    if (!who.isInAgent || who.agent === "unknown") {
        return { kind: "cli" };
    }

    const caller = identity ? callerRecordOf(identity) : callerRecordHere();
    return { kind: "agent", harness: who.agent, session: who.sessionId, caller };
}

/** Who decided an item last; a decision older than the journal reads as `unknown`. */
export function actorOf(item: MeetingItem): DecisionActor {
    return item.decision?.actor ?? { kind: "unknown" };
}

/**
 * How a reached item stands to the decision. `sets`: a target of the decided question outside the span it asks
 * about, which the answer also sets ("This answer also sets"); `look-alike`: another question or item the engine
 * settles the same way; `same`: the same question again (a target inside the asked span, a look-alike over the same
 * span), closed with it and never asked twice (genesiscz.md 9).
 */
export type ReachRole = "sets" | "look-alike" | "same";

/** One item a decision reaches beyond the ones it names, with the evidence a person judges it by. */
export interface ReachItem {
    id: string;
    match: "same";
    role: ReachRole;
    /** What a person sees the item as before the decision and after it: a speaker, a spelling, an answer. */
    before?: string;
    after?: string;
    /** The item's own review row (`reviewRow`): its quote, its time and its play target, as the row list shows them. */
    row?: ReviewRow;
    /** The answer this one replaces left it out: the sheet shows it struck, and one click puts it back. */
    struck?: boolean;
}

/**
 * What a planned decision reaches beyond the items it names, for the window's "This also affects" sheet (R22, G9,
 * G26, G27): the other items it changes, the transcript lines a spelling changes, and the dictionary it teaches.
 */
export interface DecisionReach {
    /**
     * Items besides the named ones: the targets an answer also sets, the look-alikes it settles, and the same question
     * over the same span (closed with it). A look-alike question's own targets go with it and are not listed apart.
     */
    items: ReachItem[];
    /**
     * A spelling's reach (U12): the words as heard and as they become, and each line that says them, with where it
     * says them (`ranges`, UTF-16 offsets into `text`, as the window's NSRange counts).
     */
    spelling?: {
        heard: string;
        /** What the heard words become; the heard words themselves when the term only marks them (a quote, a meaning). */
        proposed: string;
        occurrences: Array<{
            line: number;
            atSec: number;
            speaker: string;
            text: string;
            selected: boolean;
            primary: boolean;
            ranges: Array<{ location: number; length: number }>;
        }>;
        dictionary: boolean;
    };
    /** Transcript lines whose heard words a confirmed spelling fixes (a term fixed everywhere); absent without a transcript. */
    lines?: number;
    /**
     * Spellings fixed everywhere also teach the dictionary: `dictionary suggest` proposes a fix confirmed in
     * `CORRECTION_REPEATS` meetings. `seenBefore`: other confirmed sightings in the ledger (this project's); `teaches`:
     * this decision makes it a suggestion; `adds`: this decision writes the entry itself (an answer with `learn: "add"`).
     */
    dictionary: Array<{
        project?: string;
        heard: string;
        fixed: string;
        seenBefore: number;
        teaches: boolean;
        adds?: true;
    }>;
    /**
     * An assignment's other stretches (`assign`): the same label inside the hint range that holds the assigned
     * stretch, or in the sections with the same people present; absent for other actions.
     */
    stretches?: AssignReachStretch[];
}

/** Where an item sits in the meeting: a range, or one point for a word. */
export function spanOf(item: MeetingItem): { fromSec: number; toSec: number } | undefined {
    if (item.kind === "term" || item.kind === "join") {
        return item.atSec === undefined ? undefined : { fromSec: item.atSec, toSec: item.atSec };
    }

    return { fromSec: item.fromSec, toSec: item.toSec };
}

/** What a person sees an item as: a range's speaker, a word's spelling, a question's answer. */
export function shownValue(item: MeetingItem | undefined): string | undefined {
    switch (item?.kind) {
        case "speaker-range":
            return item.speaker ?? item.label;
        case "term":
            return item.proposed ?? item.heard;
        case "question":
            return item.answer;
        default:
            return undefined;
    }
}

/** A tolerance for "the same span": the engine's times are rounded to tenths, a hand-made range to seconds. */
const SAME_SPAN_SEC = 0.5;

/** The reach of a planned entry, from the record it was planned on, its transcript (when read) and the ledger. */
export function decisionReach(options: {
    entry: JournalEntry;
    /** The items the action names, which are not reach. */
    named: string[];
    /** The record the decision was planned on (before it): the decided question's targets and each item's span. */
    record?: MeetingRecord;
    /** The review row of a reached item, built from the record before the decision (its quote, time and target). */
    rowOf?: (item: MeetingItem) => ReviewRow | undefined;
    /** Items the answer this one replaces left out: shown struck. */
    struck?: readonly string[];
    transcript?: readonly TranscriptEntry[];
    ledger: readonly Correction[];
    repeats: number;
}): DecisionReach {
    const { entry } = options;
    const named = new Set([...options.named, ...(entry.question ? [entry.question] : [])]);
    const before = new Map((options.record?.items ?? []).map((item) => [item.id, item]));
    const changeOf = new Map(entry.changes.map((change) => [change.id, change]));
    const itemOf = (id: string) => before.get(id) ?? changeOf.get(id)?.before ?? changeOf.get(id)?.after;
    const decidesOf = (id: string): string[] => {
        const versions = [before.get(id), changeOf.get(id)?.before, changeOf.get(id)?.after];
        return versions.flatMap((item) => (item?.kind === "question" ? item.decides : []));
    };
    const asked = entry.question ? itemOf(entry.question) : undefined;
    const askedSpan = asked ? spanOf(asked) : undefined;
    const targets = new Set(entry.question ? decidesOf(entry.question) : []);
    const namedSpans = [...named].flatMap((id) => {
        const item = itemOf(id);
        const span = item ? spanOf(item) : undefined;
        return span ? [span] : [];
    });
    // A look-alike question carries its own targets; they are judged with it, not one by one.
    const carried = new Set(entry.settled.flatMap((id) => decidesOf(id)));
    const struck = new Set(options.struck ?? []);
    const sameSpan = (span: { fromSec: number; toSec: number }) =>
        namedSpans.some(
            (one) =>
                Math.abs(one.fromSec - span.fromSec) <= SAME_SPAN_SEC &&
                Math.abs(one.toSec - span.toSec) <= SAME_SPAN_SEC
        );
    const insideAsked = (span: { fromSec: number; toSec: number }) =>
        askedSpan !== undefined &&
        span.fromSec >= askedSpan.fromSec - SAME_SPAN_SEC &&
        span.toSec <= askedSpan.toSec + SAME_SPAN_SEC;
    const items = [...new Set([...entry.settled, ...entry.decided, ...[...struck].filter((id) => targets.has(id))])]
        .filter((id) => !named.has(id) && !(carried.has(id) && !targets.has(id)))
        .map((id): ReachItem => {
            const item = itemOf(id);
            const span = item ? spanOf(item) : undefined;
            const role: ReachRole = targets.has(id)
                ? span && insideAsked(span)
                    ? "same"
                    : "sets"
                : span && sameSpan(span)
                  ? "same"
                  : "look-alike";
            const was = shownValue(changeOf.get(id)?.before ?? before.get(id));
            const will = shownValue(changeOf.get(id)?.after);
            const row = item ? options.rowOf?.(item) : undefined;
            return {
                id,
                match: "same",
                role,
                ...(was ? { before: was } : {}),
                ...(will ? { after: will } : {}),
                ...(row ? { row } : {}),
                ...(struck.has(id) ? { struck: true } : {}),
            };
        });
    const taught = entry.corrections.filter((correction) => teachesDictionary(correction) && !correction.retracted);
    const lines = options.transcript
        ? options.transcript.filter((line) => {
              const text = line.text.toLowerCase();
              return taught.some((correction) => text.includes(correction.heard.toLowerCase()));
          }).length
        : undefined;
    const dictionary = taught.map((correction) => {
        // One live confirmation per other meeting item, as `dictionary suggest` counts them (an Undo withdraws one).
        const live = new Map<string, boolean>();

        for (const line of options.ledger) {
            if (
                teachesDictionary(line) &&
                line.project === correction.project &&
                line.heard === correction.heard &&
                line.fixed === correction.fixed &&
                !(line.meeting === correction.meeting && line.item === correction.item)
            ) {
                live.set(`${line.meeting}\n${line.item}`, !line.retracted);
            }
        }

        const seenBefore = [...live.values()].filter(Boolean).length;
        return {
            ...(correction.project ? { project: correction.project } : {}),
            heard: correction.heard,
            fixed: correction.fixed,
            seenBefore,
            teaches: seenBefore + 1 >= options.repeats,
            ...(entry.action.kind === "answer" &&
            entry.action.learn === "add" &&
            entry.dictionary?.some((change) => change.after?.value === correction.heard)
                ? { adds: true as const }
                : {}),
        };
    });
    const changedTerms = entry.changes.flatMap((change) => (change.after?.kind === "term" ? [change.after] : []));
    const term =
        (entry.action.kind === "confirm" || entry.action.kind === "respell") && changedTerms.length === 1
            ? changedTerms[0]
            : undefined;
    let spelling: DecisionReach["spelling"];
    if (term) {
        const transcript = options.transcript ?? [];
        const source = new TranscriptLines(transcript);
        const at = term.atSec;
        const anchor =
            at === undefined ? undefined : heardLineAt(source, { atSec: at, line: lineOf(term) }, term.heard);
        const primary = anchor?.kind === "found" ? anchor.index : undefined;
        const selectedLines = term.reach?.lines
            ? new Set(
                  term.reach.lines.flatMap((point) => {
                      const found = heardLineAt(source, point, term.heard);
                      return found.kind === "found" ? [found.index] : [];
                  })
              )
            : undefined;
        const occurrences = transcript.flatMap((line, index) => {
            const heard = heardIn(line.text, term.heard);
            if (line.startSec === undefined || heard.length === 0) {
                return [];
            }
            const selected = selectedLines
                ? selectedLines.has(index)
                : term.scope === "line"
                  ? index === primary
                  : true;
            return [
                {
                    line: index,
                    atSec: line.startSec,
                    speaker: options.record?.speakers.labels[line.speaker] ?? line.speaker,
                    text: line.text,
                    selected,
                    primary: index === primary,
                    ranges: heard.map((match) => ({ location: match.at, length: match.text.length })),
                },
            ];
        });
        spelling = {
            heard: term.heard,
            proposed: term.proposed ?? term.heard,
            occurrences,
            dictionary: term.reach?.dictionary ?? (term.reach?.lines === undefined && term.scope !== "line"),
        };
    }
    return {
        items,
        ...(taught.length > 0 && lines !== undefined ? { lines } : {}),
        dictionary,
        ...(spelling ? { spelling } : {}),
    };
}

/** An agent's harness by the name a person knows it by (its driver's label); an agent no driver claims shows its id. */
function harnessText(agent: string): string {
    const harness = harnessOfRuntimeAgent(agent);
    return harness ? harnessLabel(harness) : agent;
}

/** "an agent (Claude Code, session 3f98b772)", and with the call's record its model, checkout and terminal too. */
function agentText(actor: AgentActor): string {
    if (actor.caller) {
        return `an agent (${callerRecordLine(actor.caller, harnessText)})`;
    }

    const session = actor.session ? `, session ${actor.session.slice(0, 8)}` : "";
    return `an agent (${harnessText(actor.harness)}${session})`;
}

/** A rule after "by": its sentence from the rule table, else only "a rule" for an id this build has no words for. */
function ruleText(rule: string): string {
    const [sentence] = meetingRuleNames([rule]);

    if (!sentence) {
        return "a rule";
    }

    return `a rule (${sentence.charAt(0).toLowerCase()}${sentence.slice(1).replace(/\.$/u, "")})`;
}

/**
 * An actor in words, after "by" on a row or a journal line (GLOSSARY.md, "Decision journal"): "by you" (the window),
 * "by you in the terminal" (listen), "by you at the command line", "by an agent (Claude Code, session 3f98b772)",
 * "by a rule (the attendance record shows who was there)", and "by someone, before the history existed" for a
 * decision older than the journal (never "unknown"). A rule reads as what it looked at, never as its id ("RA", "E2"):
 * the window shows these words, and the saved actor keeps the id.
 */
export function actorText(actor: DecisionActor): string {
    switch (actor.kind) {
        case "window":
            return "you";
        case "listen":
            return "you in the terminal";
        case "cli":
            return "you at the command line";
        case "agent":
            return agentText(actor);
        case "request":
            return actor.relayedBy
                ? `you, confirming what ${agentText(actor.relayedBy)} relayed`
                : "you, in a confirmation window";
        case "rule":
            return ruleText(actor.rule);
        case "unknown":
            return "someone, before the history existed";
    }
}

/**
 * What a decision does to the dictionary, read before the record's lock: the entry an answer writes, the entries an
 * Undo takes back, and what a corrected word needs before it gets a dictionary question (the owner's answer to M5:
 * the tool asks, it never adds an entry on its own).
 */
interface DictionaryPlan {
    write?: { scope: DictionaryScope; entry: DictionaryEntry };
    /** Each as the change this decision makes: `before` alone takes an entry back, `after` alone puts it back. */
    undo: DictionaryChange[];
    warnings: string[];
    ask?: { minOccurrences: number; known: Set<string>; project: string };
}

const NO_DICTIONARY_PLAN: DictionaryPlan = { undo: [], warnings: [] };

/** The actions that read the dictionary: the ones that correct a word, and an Undo. */
const DICTIONARY_ACTIONS = new Set<JournalActionKind>(["answer", "confirm", "respell", "revert"]);

const AGENT_ADDS =
    "Only a person adds a word to the dictionary (the owner's rule), so this decision was refused. An agent, a rule or an unrecorded actor leaves the dictionary question open for the user: answer the word without learn, and leave a dictionary question to the user.";

function scopeName(scope: DictionaryScope): string {
    return scope.kind === "global" ? "global" : scope.project;
}

function levelEntries(config: MeetingsConfig, scope: DictionaryScope): DictionaryEntry[] {
    return scope.kind === "global"
        ? config.global.dictionary.entries
        : (config.projects[scope.project]?.dictionary?.entries ?? []);
}

function dictionaryPlan(options: {
    record: MeetingRecord;
    action: RecordAction;
    actor: DecisionActor;
    config: MeetingsConfig | undefined;
    entryOf: (token: string | undefined) => JournalEntry | undefined;
}): DictionaryPlan {
    const { record, action, actor, config } = options;
    const plan: DictionaryPlan = { undo: [], warnings: [] };

    if (action.kind === "answer") {
        const id = itemIdOf(record, action.question);
        const question = record.items.find((item): item is QuestionItem => item.kind === "question" && item.id === id);

        if (action.learn !== undefined && question && question.about !== "term") {
            throw new Error("learn needs a question about a word");
        }

        const fixed = question?.about === "dictionary" ? question.evidence?.fixed : action.answer.trim();
        const yes =
            question?.about === "dictionary" ? action.answer.trim().toLowerCase() === "add" : action.learn === "add";

        if (yes && question?.heard && typeof fixed === "string" && fixed && fixed.toLowerCase() !== NONE_OF_THESE) {
            if (!isPersonActor(actor.kind)) {
                throw new AgentInstructionsError({ text: AGENT_ADDS, severity: "error", stop: false });
            }

            if (!config) {
                throw new Error("The meetings config cannot be read, so no word can go into a dictionary now.");
            }

            const refusal = projectRequired(record, config);

            if (refusal || !record.project) {
                throw new Error(refusal);
            }

            plan.write = {
                scope: { kind: "project", project: record.project },
                entry: learnedEntry(question.heard, fixed),
            };
        }
    }

    const reversed =
        action.kind === "revert"
            ? options.entryOf(action.token)
            : action.kind === "answer" && action.replaces
              ? options.entryOf(action.replaces)
              : undefined;
    const whole =
        action.kind !== "revert" ||
        !action.items ||
        action.items.some((ref) => reversed?.question !== undefined && itemIdOf(record, ref) === reversed.question);

    for (const change of whole ? (reversed?.dictionary ?? []) : []) {
        const value = (change.after ?? change.before)?.value;
        const current = config ? levelEntries(config, change.scope).find((entry) => entry.value === value) : undefined;

        if (!config) {
            plan.warnings.push(`The meetings config cannot be read; the dictionary entry "${value}" stays.`);
        } else if (change.after && !change.before) {
            if (current && same(current, change.after)) {
                plan.undo.push({ scope: change.scope, before: change.after });
            } else if (current) {
                plan.warnings.push(
                    `The ${scopeName(change.scope)} dictionary entry "${value}" changed since this answer; it stays.`
                );
            }
        } else if (change.before && !change.after && !current) {
            plan.undo.push({ scope: change.scope, after: change.before });
        } else if (change.before && change.after && current) {
            // A changed answer replaced the earlier answer's entry: its Undo puts that entry back.
            if (same(current, change.after)) {
                plan.undo.push({ scope: change.scope, before: change.after, after: change.before });
            } else {
                plan.warnings.push(
                    `The ${scopeName(change.scope)} dictionary entry "${value}" changed since this answer; it stays.`
                );
            }
        }
    }

    if (
        config &&
        record.project &&
        !plan.write &&
        (action.kind === "confirm" || action.kind === "respell" || (action.kind === "answer" && !action.learn))
    ) {
        plan.ask = {
            minOccurrences: config.global.suggest.words.minOccurrences,
            known: new Set(
                resolveDictionary(config, { project: record.project, meeting: record.dictionary }).entries.map(
                    (entry) => entry.value.toLowerCase()
                )
            ),
            project: record.project,
        };
    }

    return plan;
}

/**
 * One dictionary question for each word this decision corrected (a term newly confirmed with a spelling for every
 * place) that is heard `minOccurrences` times or more and that no dictionary or open dictionary question holds yet.
 * Mutates `record`.
 */
function askDictionary(
    record: MeetingRecord,
    before: MeetingItem[],
    ask: NonNullable<DictionaryPlan["ask"]>,
    now: string
): void {
    const was = new Map(before.map((item) => [item.id, item]));
    const asked = new Set(
        record.items.flatMap((item) =>
            item.kind === "question" && item.about === "dictionary" && item.status === "suggested" && item.heard
                ? [item.heard.toLowerCase()]
                : []
        )
    );

    for (const item of [...record.items]) {
        if (item.kind !== "term" || item.status !== "confirmed" || !item.proposed || item.scope === "line") {
            continue;
        }

        const prior = was.get(item.id);
        const heard = item.heard.toLowerCase();

        if (
            (prior?.kind === "term" && prior.status === "confirmed" && prior.proposed === item.proposed) ||
            item.reach?.dictionary === false ||
            heardTimes(item) < ask.minOccurrences ||
            ask.known.has(heard) ||
            asked.has(heard)
        ) {
            continue;
        }

        asked.add(heard);
        record.items.push(
            meetingItemSchema.parse({
                ...dictionaryQuestion({ term: item, fixed: item.proposed, project: ask.project }),
                id: nextId("i", record.items),
                suggestedAt: now,
            })
        );
    }
}

/**
 * The dictionary changes a decision makes, in order. The answer's own entry comes first; when the answer it replaces
 * added an entry for the same word, the two become one replacement, so the revised entry is not refused as present
 * and then removed by the earlier answer's Undo.
 */
function plannedDictionaryChanges(plan: DictionaryPlan): DictionaryChange[] {
    if (!plan.write) {
        return plan.undo;
    }

    const { scope, entry } = plan.write;
    const earlier = plan.undo.find((change) => change.before?.value === entry.value && same(change.scope, scope));
    const rest = plan.undo.filter((change) => change !== earlier);
    return [{ scope, ...(earlier?.before ? { before: earlier.before } : {}), after: entry }, ...rest];
}

/**
 * Writes one dictionary change while the level still holds what it starts from (`before`, or no entry), compared
 * under the config lock: `after` alone adds the entry, `before` alone removes it, both replace it. A change that
 * found something else leaves the entry as it is and returns a note.
 */
async function applyDictionaryChange(
    config: MeetingsConfigStore,
    change: DictionaryChange
): Promise<{ applied: boolean; note?: string }> {
    const outcome = await config.changeDictionaryEntryIfSame(change.scope, {
        expected: change.before,
        next: change.after,
    });

    if (outcome === "written") {
        return { applied: true };
    }

    const value = (change.before ?? change.after)?.value;

    if (change.after && !change.before) {
        return { applied: false, note: `The ${scopeName(change.scope)} dictionary already has "${value}".` };
    }

    if (outcome === "conflict") {
        return {
            applied: false,
            note: `The ${scopeName(change.scope)} dictionary entry "${value}" changed since this answer; it stays.`,
        };
    }

    return { applied: false };
}

/** Takes back changes `applyDictionaryChange` made, newest first; one that cannot go back is logged, not thrown. */
async function revertDictionaryChanges(
    config: MeetingsConfigStore,
    changes: DictionaryChange[],
    meeting: string
): Promise<void> {
    for (const change of [...changes].reverse()) {
        const back = { scope: change.scope, before: change.after, after: change.before };

        try {
            const { applied, note } = await applyDictionaryChange(config, back);

            if (!applied && note) {
                log.warn({ meeting, change }, `dictionary change not taken back: ${note}`);
            }
        } catch (error) {
            log.warn({ error, meeting, change }, "dictionary change not taken back");
        }
    }
}

/**
 * The decision journal of the meetings store: every decision on a meeting goes through it. `apply` makes one decision
 * (a confirm, a reject, a respelling, an answer with its comment, a skip, a split, a speaker rename, a reopen), records
 * its actor and reason, and keeps the before and after of every item it changed under one token; `plan` answers the
 * same entry without saving anything (the look-alikes an answer would settle); `revert` undoes exactly one entry and is
 * refused with `item-changed` once a later decision changed one of its items; `read` lists a meeting's entries, newest
 * first. It is the one writer of the journal file, of the answer log's decision lines and of the corrections ledger,
 * all under the record's lock, so they keep the record's order.
 */
export class DecisionJournal {
    constructor(private readonly options: DecisionJournalOptions) {}

    /** Makes one decision and saves it. `entry` is absent when it changed nothing (`skipped` says why). */
    async apply(request: DecisionRequest): Promise<Decided> {
        if (request.retryToken !== undefined) {
            // The journal line drops `undefined` properties, so the request is compared as it would be written.
            const written = <T>(value: T): T =>
                SafeJSON.parse(SafeJSON.stringify(value, { jsonl: true }), { jsonl: true });
            // The journal append can still roll back until the record lock is released.
            const receipt = await this.options.store.withRecords({
                ids: [request.meeting],
                fn: async () => {
                    const matches = this.entries(request.meeting).filter((entry) => entry.token === request.retryToken);
                    const [entry] = matches;
                    if (
                        matches.length !== 1 ||
                        !entry ||
                        entry.meeting !== request.meeting ||
                        !isDeepStrictEqual(written(request.action), entry.action) ||
                        !isDeepStrictEqual(written(request.actor), entry.actor) ||
                        (request.reason?.trim() || undefined) !== entry.reason
                    ) {
                        throw new Error("No matching decision receipt for this token and payload.");
                    }

                    return { entry, skipped: entry.skipped };
                },
            });
            await this.payFollows();
            return receipt;
        }

        return this.run(request.meeting, request.action, request, true);
    }

    /** The decision `apply` would make now, without saving anything: no record, journal, log or ledger write. */
    async plan(request: DecisionRequest): Promise<Decided> {
        return this.run(request.meeting, request.action, request, false);
    }

    /**
     * Undoes the entry `token` names, or only `items` of it. Refused (`item-changed`) when a later decision changed one,
     * and for comments sent to the listening agent: it has them.
     */
    async revert(request: RevertRequest): Promise<Decided> {
        const target = this.entries(request.meeting).find((entry) => entry.token === request.token);
        if (target?.action.kind === "unsupported") {
            throw new Error(
                `This decision was made by a newer build (${target.action.name}). Open it in that build to undo it; nothing was changed.`
            );
        }

        if (target?.action.kind === "comment") {
            throw new Error(
                `${request.token} sent comments to the listening agent; a sent comment cannot be taken back.`
            );
        }

        const action: RecordAction = {
            kind: "revert",
            token: request.token,
            ...(request.items ? { items: request.items } : {}),
        };
        return this.run(request.meeting, action, request, true);
    }

    /**
     * An entry that changes nothing in the record, so the history shows it (comments sent to the listening agent,
     * G63). Appended alone: no record write, answer log line or ledger line.
     */
    note(request: {
        meeting: string;
        action: CommentAction | VoiceCorrectionAction | AnswerRecheckAction;
        actor: DecisionActor;
        reason?: string;
        /** The entry's token when the caller owns one (a voice correction's), so its Undo finds the entry. */
        token?: string;
        /** What the caller already wrote into the record under its own lock, kept so `revert` puts it back. */
        changes?: ItemChange[];
    }): JournalEntry {
        const entry: JournalEntry = {
            token: request.token ?? randomUUID(),
            at: (this.options.now?.() ?? new Date()).toISOString(),
            meeting: request.meeting,
            actor: request.actor,
            ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}),
            action: request.action,
            decided: [],
            settled: [],
            skipped: [],
            changes: request.changes ?? [],
            labels: [],
            corrections: [],
        };
        appendLines(this.path(request.meeting), [SafeJSON.stringify(entry, { jsonl: true })], { mode: 0o600 });
        log.debug({ meeting: entry.meeting, action: entry.action.kind, token: entry.token }, "note journaled");
        return entry;
    }

    /** Who made the assignments and renames a record holds; reads nothing when it holds neither. */
    nameDeciders(record: Pick<MeetingRecord, "id" | "speakers">): NameDeciders {
        const assignments = new Map<string, DecisionActor["kind"]>();
        const renames = new Map<string, DecisionActor["kind"]>();
        const wanted = record.speakers.assignments?.length || Object.keys(record.speakers.labels).length;
        const entries = wanted ? this.entries(record.id) : [];
        const undone = undoneRenames(entries);
        for (const entry of entries.toReversed()) {
            // An Undo puts back what an earlier decision made; that decision stays the one behind it.
            if (entry.action.kind === "revert") {
                continue;
            }

            for (const { after } of entry.assignments ?? []) {
                if (after && !assignments.has(after.at)) {
                    assignments.set(after.at, entry.actor.kind);
                }
            }

            for (const { label, after } of entry.labels) {
                if (
                    after !== undefined &&
                    !undone.has(renameOf(entry.token, label)) &&
                    !renames.has(renameKey(label, after))
                ) {
                    renames.set(renameKey(label, after), entry.actor.kind);
                }
            }
        }

        return { assignments, renames };
    }

    /** A meeting's entries, newest first; `item`: only those that changed it. */
    read(meeting: string, filter: { item?: string; limit?: number } = {}): JournalReadEntry[] {
        const entries = this.entries(meeting);
        const byToken = new Map(entries.map((entry) => [entry.token, entry]));
        const revertedBy = new Map<string, string>();

        // An Undo that gave back every item its entry decided (the window and `reopen --token` name them) undid it whole.
        for (const entry of entries.toReversed()) {
            if (revertedBy.has(entry.token)) {
                continue;
            }

            const target = entry.action.kind === "revert" ? byToken.get(entry.action.token) : undefined;
            const undone = new Set(entry.changes.map((change) => change.id));
            const decided = target?.decided.length ? target.decided : target?.changes.map((change) => change.id);

            if (target && (decided ?? []).every((id) => undone.has(id))) {
                revertedBy.set(target.token, entry.token);
            }
        }

        for (const entry of entries) {
            if (
                entry.action.kind === "answer" &&
                entry.action.replaces &&
                byToken.has(entry.action.replaces) &&
                !revertedBy.has(entry.token)
            ) {
                const target = byToken.get(entry.action.replaces)!;
                const changed = new Set(entry.changes.map((change) => change.id));
                if (target.changes.every((change) => changed.has(change.id))) {
                    revertedBy.set(entry.action.replaces, entry.token);
                }
            }
        }

        const listed = entries
            .filter((entry) => !filter.item || entry.changes.some((change) => change.id === filter.item))
            .reverse()
            .map((entry) => {
                const by = revertedBy.get(entry.token);
                return by ? { ...entry, revertedBy: by } : entry;
            });
        return filter.limit === undefined ? listed : listed.slice(0, filter.limit);
    }

    /** The journal file of a meeting. */
    path(meeting: string): string {
        return join(this.options.store.folder(meeting), JOURNAL_FILE);
    }

    /** Called under the record lock. Keep late embeddings with their original decision for Undo and replay. */
    publishBackfilledVoices(meeting: string, changes: VoicePrintChange[], dryRun: boolean) {
        if (dryRun || !changes.length) {
            return publishVoiceChanges(changes, dryRun).results;
        }

        this.repairVoiceReceipts(meeting);
        if (changes.every((change) => change.id)) {
            const preview = publishVoiceChanges(changes, true).results;
            if (preview.every((row) => row.status !== "added")) {
                return preview;
            }
        }
        const pending = this.pendingPath(meeting);
        // The meeting lock serializes this intent with Undo. The library atomically records
        // the sample AND its learn receipt. Only that receipt grants ownership to the journal.
        atomicWriteFileSync(pending, SafeJSON.stringify(changes), { mode: 0o600 });
        const batch = publishVoiceChanges(changes);
        try {
            this.appendVoiceReceipts(
                meeting,
                changes.flatMap((change, i) => {
                    const result = batch.results[i];
                    return result?.status === "added" ? [{ ...change, id: result.id }] : [];
                })
            );
        } catch (error) {
            batch.rollback();
            throw error;
        }
        unlinkSync(pending);
        return batch.results;
    }

    private pendingPath(meeting: string): string {
        return join(this.options.store.folder(meeting), "voice-learning-pending.json");
    }

    /** Visible for Undo even if the service stopped after the library write and before its journal append. */
    private committedPending(meeting: string): VoicePrintChange[] {
        const bytes = readFileIfExistsSync(this.pendingPath(meeting));
        if (!bytes) {
            return [];
        }
        const candidates = journalEntrySchema.shape.voices
            .unwrap()
            .parse(SafeJSON.parse(Buffer.from(bytes).toString("utf8")));
        const { library } = readVoiceLibrary();
        // A correction between the two file writes may already have moved or removed the sample.
        const versions = [
            ...library.samples,
            ...library.receipts.flatMap((r) => (r.kind === "correct" ? r.before : [])),
        ];
        return candidates.flatMap((change) => {
            const source = change.source ?? sourceForVoicePrint(change.after);
            const receipt = library.receipts.find(
                (r) =>
                    r.kind === "learn" &&
                    r.token === change.token &&
                    r.item === (change.item ?? change.after.question) &&
                    r.project === change.project &&
                    ownerKey(r.owner) === ownerKey(change.owner ?? { name: change.person }) &&
                    sameLine(r.source, source)
            );
            if (receipt?.kind !== "learn" || receipt.active === false || change.after.meeting !== meeting) {
                return [];
            }
            const ownsVersion = versions.some(
                (sample) =>
                    sample.id === receipt.id &&
                    ownerKey(sample.owner) === ownerKey(receipt.owner) &&
                    isDeepStrictEqual(voicePrintSchema.parse(sample), change.after)
            );
            return ownsVersion ? [{ ...change, id: receipt.id }] : [];
        });
    }

    /** Caller holds the meeting lock. An uncommitted intent gives no Undo rights. */
    repairVoiceReceipts(meeting: string): void {
        const path = this.pendingPath(meeting);
        if (existsSync(path)) {
            const owned = this.committedPending(meeting);
            const saved = this.backfilledVoices(meeting);
            this.appendVoiceReceipts(
                meeting,
                owned.filter((change) => !saved.get(change.token!)?.some((row) => row.id === change.id))
            );
            unlinkSync(path);
        }
    }

    protected appendVoiceReceipts(meeting: string, changes: VoicePrintChange[]): void {
        if (!changes.length) {
            return;
        }
        const groups = Map.groupBy(
            changes.filter((change) => change.token),
            (change) => change.token!
        );
        const path = this.backfillPath(meeting);
        undoableAppend(path, () =>
            appendLines(
                path,
                Array.from(groups, ([token, voices]) =>
                    SafeJSON.stringify(
                        { meeting, token, voices, project: voices[0]!.project, nameSamples: voices.map((v) => v.id) },
                        { jsonl: true }
                    )
                ),
                { mode: 0o600 }
            )
        );
    }

    /** P6 receipt lines carry the naming intent beside the committed print. Older rows have no outstanding pass. */
    pendingNaming(meeting: string, project: string): SampleId[] {
        const path = this.backfillPath(meeting);
        if (!existsSync(path)) {
            return [];
        }
        const ids = new Set<SampleId>();
        for (const line of readLinesSync(path, { containing: ['"nameSamples"', '"namedSamples"'] })) {
            const parsed = namingReceipt.safeParse(parseJsonLine(line, path));
            if (parsed.success && parsed.data.meeting === meeting && parsed.data.project === project) {
                for (const id of parsed.data.nameSamples ?? []) {
                    ids.add(id);
                }
                for (const id of parsed.data.namedSamples ?? []) {
                    ids.delete(id);
                }
            }
        }
        return ids.size
            ? readVoiceLibrary()
                  .library.samples.filter(
                      (sample) => sample.meeting === meeting && sample.project === project && ids.has(sample.id)
                  )
                  .map((sample) => sample.id)
            : [];
    }

    async finishNaming(meeting: string, project: string, ids: SampleId[]): Promise<void> {
        const path = this.backfillPath(meeting);
        await this.options.store.withRecords({
            ids: [meeting],
            fn: async () => {
                appendLines(path, [SafeJSON.stringify({ meeting, project, namedSamples: ids }, { jsonl: true })], {
                    mode: 0o600,
                });
            },
        });
    }

    private backfillPath(meeting: string): string {
        return join(this.options.store.folder(meeting), "voice-backfill.ndjson");
    }

    private backfilledVoices(meeting: string) {
        const recovered = new Map<string, VoicePrintChange[]>();
        const backfill = this.backfillPath(meeting);
        if (existsSync(backfill)) {
            for (const line of readLinesSync(backfill)) {
                const extra = backfilledEntry.safeParse(parseJsonLine(line, backfill));
                if (extra.success && extra.data.meeting === meeting && extra.data.voices) {
                    const known = recovered.get(extra.data.token) ?? [];
                    known.push(...extra.data.voices);
                    recovered.set(extra.data.token, known);
                }
            }
        }
        return recovered;
    }

    private entries(meeting: string): JournalEntry[] {
        const path = this.path(meeting);

        if (!existsSync(path)) {
            return [];
        }

        const recovered = this.backfilledVoices(meeting);
        for (const change of this.committedPending(meeting)) {
            const group = recovered.get(change.token!) ?? [];
            group.push(change);
            recovered.set(change.token!, group);
        }
        return Array.from(readLinesSync(path))
            .filter((line) => line.trim())
            .flatMap((line) => {
                let value: unknown;

                try {
                    value = SafeJSON.parse(line, { jsonl: true });
                } catch (error) {
                    // A torn line (a crash or a full disk during the append, a hand edit) loses only itself, so the
                    // other entries still read and their tokens still revert.
                    log.warn({ path, error }, "decision journal line is not JSON; skipped");
                    return [];
                }

                const parsed = journalEntrySchema.safeParse(value);

                if (!parsed.success) {
                    log.warn({ path, error: parsed.error.message }, "decision journal line does not parse; skipped");
                    return [];
                }

                const entry = parsed.data;
                // A copied journal may carry the source meeting's embeddings. Its Undo owns only its own prints.
                if (entry.copiedFrom && entry.voices) {
                    entry.voices = entry.voices.filter((change) => change.after.meeting === meeting);
                }
                const extra = recovered.get(entry.token);
                if (extra) {
                    const changes = [...(entry.voices ?? [])];
                    for (const change of extra) {
                        const previous = changes.findIndex(
                            (c) =>
                                c.project === change.project &&
                                c.person === change.person &&
                                c.after.question === change.after.question &&
                                c.after.track === change.after.track &&
                                c.after.sourceSha === change.after.sourceSha &&
                                c.after.fromSec === change.after.fromSec &&
                                c.after.toSec === change.after.toSec
                        );
                        if (previous < 0) {
                            changes.push(change);
                        } else {
                            changes[previous] = change;
                        }
                    }
                    entry.voices = changes;
                }
                return [entry];
            });
    }

    private async run(
        meeting: string,
        action: RecordAction,
        request: { actor: DecisionActor; reason?: string },
        save: boolean
    ): Promise<Decided> {
        const { store } = this.options;
        const handler = handlerOf(action.kind);
        const saved = store.read(meeting);

        if (!saved) {
            throw new Error(`No meeting ${meeting} (or its record does not validate): ${store.path(meeting)}`);
        }

        const prepared = handler.prepare ? await handler.prepare(saved, action, this.options.split, store) : {};
        const replay = action.kind === "answer" ? action.knownAnswer : undefined;
        if (replay && request.actor.kind !== "listen") {
            throw new Error("Only a Listen round can replay a known speaker answer.");
        }
        const at = (this.options.now?.() ?? new Date()).toISOString();
        const token = randomUUID();
        // One lazy snapshot per decision, read under the record lock. Reopening many independently confirmed
        // items must not read and parse the whole journal again for each distinct token.
        let known: Map<string, JournalEntry> | undefined;
        const context: ActionContext = {
            now: at,
            token,
            longestClipSec: this.options.longestClipSec ?? DEFAULT_LONGEST_CLIP_SEC,
            prepared,
            entryOf: (wanted) => {
                if (!wanted) {
                    return undefined;
                }

                known ??= new Map(this.entries(meeting).map((entry) => [entry.token, entry]));
                const entry = known.get(wanted);
                if (entry && entry.meeting !== meeting) {
                    throw new Error(
                        `Journal entry ${entry.token} belongs to ${entry.meeting}, not ${meeting}; refusing cross-record Undo.`
                    );
                }
                if (entry?.action.kind === "unsupported") {
                    throw new Error(
                        `This decision was made by a newer build (${entry.action.name}). Open it in that build to undo it; nothing was changed.`
                    );
                }
                return entry;
            },
            ...(action.kind === "assign" && isPersonActor(request.actor.kind)
                ? {
                      adopts: (assignment) =>
                          // A sample that was heard needs its entry in the journal, also when the line had this name.
                          !!action.samples ||
                          !this.read(meeting).some(
                              (entry) =>
                                  !entry.revertedBy &&
                                  entry.action.kind === "assign" &&
                                  isPersonActor(entry.actor.kind) &&
                                  entry.assignments?.some(
                                      ({ after }) => after?.id === assignment.id && after?.at === assignment.at
                                  )
                          ),
                  }
                : {}),
        };
        const plan = DICTIONARY_ACTIONS.has(action.kind)
            ? dictionaryPlan({
                  record: saved,
                  action,
                  actor: request.actor,
                  config: await this.dictionaryConfig()
                      .read()
                      .catch((error: unknown) => {
                          log.warn(
                              { error, meeting },
                              "meetings config unreadable; the decision leaves the dictionary alone"
                          );
                          return undefined;
                      }),
                  entryOf: context.entryOf,
              })
            : NO_DICTIONARY_PLAN;
        const notes = [...plan.warnings];
        const planned = plannedDictionaryChanges(plan);
        /**
         * The dictionary changes are written before the record, each only while its entry is as planned, and taken
         * back when the record does not take the decision; the entry lists the ones that were written.
         */
        const dictionary: DictionaryChange[] = save ? [] : planned;

        if (save) {
            try {
                for (const change of planned) {
                    const { applied, note } = await applyDictionaryChange(this.dictionaryConfig(), change);

                    if (applied) {
                        dictionary.push(change);
                    }

                    notes.push(...(note ? [note] : []));
                }
            } catch (error) {
                await revertDictionaryChanges(this.dictionaryConfig(), dictionary, meeting);
                throw error;
            }
        }

        let result: Decided = { skipped: [] };
        /** Open questions once the decision is made: the round-end of a round it writes itself says it. */
        let openAfter = 0;
        // Filled in by the handler: the store reads it after the change, for the record's history line.
        const history: MeetingChange = { command: action.kind, change: "" };
        let before: MeetingRecord | undefined;
        const decide = (record: MeetingRecord): typeof MEETING_UNCHANGED | undefined => {
            if (
                replay &&
                (record.history.length !== replay.revision ||
                    (replay.source && store.read(replay.source.id)?.history.length !== replay.source.revision))
            ) {
                return MEETING_UNCHANGED;
            }
            if (this.options.onApplied) {
                before = structuredClone(record);
            }
            const items = structuredClone(record.items);
            const labels = { ...record.speakers.labels };
            const fieldsBefore = fieldValues(record);
            const assignmentsBefore = structuredClone(record.speakers.assignments ?? []);
            const outcome = handler.mutate(record, action, context);
            Object.assign(history, outcome.history);

            if (plan.ask) {
                askDictionary(record, items, plan.ask, at);
            }

            let changes = itemChanges(items, record.items);

            if (isPersonActor(request.actor.kind)) {
                const changed = new Set(changes.map((change) => change.id));
                withdrawSeveral(
                    record,
                    directlyNamed(record, action).filter((item) => changed.has(item.id))
                );
            }

            const labelled = labelChanges(labels, record.speakers.labels);
            const fielded = fieldChanges(fieldsBefore, fieldValues(record));
            const assigned = assignmentChanges(assignmentsBefore, record.speakers.assignments ?? []);
            const said = [...(outcome.warnings ?? []), ...notes];
            const warnings = said.length > 0 ? { warnings: said } : {};

            if (changes.length === 0 && labelled.length === 0 && fielded.length === 0 && assigned.length === 0) {
                result = { skipped: outcome.skipped ?? [], ...warnings };
                return MEETING_UNCHANGED;
            }

            openAfter = openQuestions(record).length;

            const decided = changes
                .filter(
                    (change) =>
                        change.before &&
                        change.after &&
                        // An item a changed answer gave back and left open is not decided by it.
                        change.after.status !== "suggested" &&
                        (change.before.status !== change.after.status ||
                            change.before.decidedAt !== change.after.decidedAt ||
                            // A changed answer took the earlier decision off it and made this one.
                            change.before.decision?.token !== change.after.decision?.token ||
                            (change.before.kind === "term" &&
                                change.after.kind === "term" &&
                                !same(change.before.reach, change.after.reach)))
                )
                .map((change) => change.id);

            if (outcome.stamps) {
                this.stamp(record, decided, items, { token, action, request, question: outcome.question });
                changes = itemChanges(items, record.items);
            }

            result = {
                entry: {
                    token,
                    at,
                    meeting,
                    actor: request.actor,
                    ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}),
                    action,
                    ...(outcome.question ? { question: outcome.question } : {}),
                    decided: outcome.stamps ? decided : [],
                    settled: outcome.settled ?? [],
                    skipped: outcome.skipped ?? [],
                    changes,
                    labels: labelled,
                    ...(fielded.length > 0 ? { fields: fielded } : {}),
                    ...(assigned.length > 0 ? { assignments: assigned } : {}),
                    corrections: outcome.corrections ?? [],
                    ...(dictionary.length > 0 ? { dictionary } : {}),
                },
                skipped: outcome.skipped ?? [],
                ...warnings,
                // A plan saves no entry, so there is nothing that a choice could replace.
                ...(save && outcome.check ? { check: outcome.check } : {}),
            };
            return undefined;
        };

        if (!save) {
            decide(structuredClone(saved));
            return result;
        }

        let takeBack = (): void => {};
        let moved: Pick<VoiceTransition, "removed" | "added" | "notRestored"> | undefined;
        let stayOut: string[] = [];
        const unwrite = () => revertDictionaryChanges(this.dictionaryConfig(), dictionary, meeting);

        try {
            await store.update(
                meeting,
                history,
                (record) => {
                    // A worker may have committed while the dictionary and action inputs were loading.
                    this.options.beforeDecision?.(record);
                    this.repairVoiceReceipts(meeting);
                    known = undefined;
                    return decide(record);
                },
                {
                    write: (current) => {
                        if (result.entry) {
                            const voices = transitionAnsweredVoiceSamples({
                                entry: result.entry,
                                entryOf: context.entryOf,
                                journal: () => this.entries(meeting).toReversed(),
                                project: current.project ?? "",
                                meeting: () => copiedMeeting(current, this.options.store),
                            });
                            const undoVoices = () => {
                                stayOut = voices.rollback();
                            };
                            moved = voices;
                            const people = [...new Set(voices.notRestored.map((change) => change.person))];
                            if (people.length) {
                                result.warnings = [
                                    ...(result.warnings ?? []),
                                    `A voice sample this withdrawal would put back stays out for ${people.join(", ")}: the confirmation that saved it is no longer live in the journal.`,
                                ];
                            }
                            try {
                                const undoLines = this.writeLines(result.entry, {
                                    reverted: action.kind === "revert" ? context.entryOf(action.token) : undefined,
                                    openAfter,
                                });
                                takeBack = () => {
                                    undoLines();
                                    undoVoices();
                                };
                            } catch (error) {
                                undoVoices();
                                throw error;
                            }
                        }
                    },
                    undo: () => takeBack(),
                    saved: (record) => {
                        if (result.entry) {
                            this.writeLedger(result.entry);
                            if (before) {
                                this.options.onApplied?.({ before, after: structuredClone(record) });
                            }
                        }
                    },
                }
            );
        } catch (error) {
            await unwrite();

            if (stayOut.length > 0 && error instanceof Error) {
                // The same error, so a caller still knows its kind.
                error.message += ` Nothing was decided, but older voice samples of ${stayOut.join(", ")} could not be put back, because the voice library now uses another model. Cut them again: ${toolCommand("meetings voices backfill", meeting)}`;
            }

            throw error;
        }

        if (!result.entry) {
            await unwrite();
        }

        if (result.entry && moved && (moved.removed.length > 0 || (moved.added > 0 && action.kind === "revert"))) {
            // Loaded here: the voice library's doors import this module.
            const { followSamples } = await import("./voices");
            const { removed, added } = moved;
            const config = () => this.dictionaryConfig().read();
            await followSamples({ store, config, entry: result.entry, removed, added, absent: moved.notRestored });
        } else if (save && result.entry) {
            await this.payFollows();
        }

        return result;
    }

    /** A retry of a decision and every later decision do the follow-ups that failed before. */
    private async payFollows(): Promise<void> {
        if (owedFollows().length > 0) {
            // Loaded here: the voice library's doors import this module.
            const { payOwedFollows } = await import("./voices");
            await payOwedFollows({ store: this.options.store, config: () => this.dictionaryConfig().read() });
        }
    }

    private configStore?: MeetingsConfigStore;

    /** The config the dictionary changes go to: the option, else the one beside the record store. */
    private dictionaryConfig(): MeetingsConfigStore {
        this.configStore ??= this.options.config ?? new MeetingsConfigStore(this.options.store.storage);
        return this.configStore;
    }

    /** Puts who decided, how and why on each item a decision decided, with the fields it changed as they were. */
    private stamp(
        record: MeetingRecord,
        decided: string[],
        before: MeetingItem[],
        stamp: {
            token: string;
            action: RecordAction;
            request: { actor: DecisionActor; reason?: string };
            question?: string;
        }
    ): void {
        const was = new Map(before.map((item) => [item.id, item]));
        const reason = stamp.request.reason?.trim();

        for (const item of record.items) {
            const old = was.get(item.id);

            if (!old || !decided.includes(item.id)) {
                continue;
            }

            item.decision = {
                token: stamp.token,
                previous: {
                    status: old.status,
                    ...(old.decidedAt ? { decidedAt: old.decidedAt } : {}),
                    ...(old.kind === "speaker-range" && old.speaker ? { speaker: old.speaker } : {}),
                    ...(old.kind === "term" && old.proposed ? { proposed: old.proposed } : {}),
                    ...(old.kind === "term" && old.reach ? { reach: structuredClone(old.reach) } : {}),
                },
                actor: stamp.request.actor,
                entry: {
                    action: stamp.action.kind,
                    ...(reason ? { reason } : {}),
                    ...(stamp.question ? { question: stamp.question } : {}),
                },
            };
        }
    }

    /**
     * The entry's line and its answer log line, under the record's lock before the record is saved. Answers what takes
     * both back: the store runs it when the record is not saved, so neither file holds a decision the record lacks. A
     * failed append takes back what it already wrote before it throws.
     */
    private writeLines(
        entry: JournalEntry,
        after: { reverted: JournalEntry | undefined; openAfter: number }
    ): () => void {
        const { store } = this.options;
        const journalPath = this.path(entry.meeting);
        const undo = [
            undoableAppend(journalPath, () =>
                appendLines(journalPath, [SafeJSON.stringify(entry, { jsonl: true })], { mode: 0o600 })
            ),
        ];
        const event = answerEventOf(entry, after.reverted);
        if (event?.event === "questions-rejected") {
            event.open = after.openAfter;
        }

        if (event) {
            const logPath = join(store.folder(entry.meeting), ANSWER_LOG_FILE);

            try {
                undo.push(
                    undoableAppend(logPath, () => {
                        // One append for the three lines, so a subscriber reads the round's start and end together.
                        if (this.options.ownRound && event.event !== "reopened" && !roundRunning(logPath)) {
                            appendAnswerEvents(logPath, [
                                { event: "round-start", at: entry.at, pid: process.pid, open: 1 },
                                event,
                                {
                                    event: "round-end",
                                    at: entry.at,
                                    reason: "done",
                                    asked: event.event === "split" ? 0 : 1,
                                    open: after.openAfter,
                                },
                            ]);
                        } else {
                            appendAnswerEvent(logPath, event);
                        }
                    })
                );
            } catch (error) {
                undo[0]!();
                throw error;
            }
        }

        log.debug(
            { meeting: entry.meeting, action: entry.action.kind, token: entry.token, changed: entry.changes.length },
            "decision journaled"
        );
        return () => {
            for (const each of undo.reverse()) {
                each();
            }
        };
    }

    /**
     * The entry's ledger lines, once the record is saved, still under its lock (an Undo's retraction never lands before
     * the line it retracts). The ledger is shared by every meeting, so it cannot be cut back: a failure here fails the
     * command, and the decision stays saved and journaled, so its token still reverts it.
     */
    private writeLedger(entry: JournalEntry): void {
        (this.options.ledger ?? appendCorrections)(entry.corrections);
    }
}

/**
 * Runs `append` on `path` and answers how to take it back: the file cut to the length it had (empty when the append
 * made it). An append that throws is taken back before the error goes on. Cutting a file needs no free disk space,
 * so a full disk that failed a write cannot also fail its undo.
 */
function undoableAppend(path: string, append: () => void): () => void {
    const size = existsSync(path) ? statSync(path).size : 0;
    const undo = (): void => {
        if (existsSync(path) && statSync(path).size > size) {
            truncateSync(path, size);
        }
    };

    try {
        append();
    } catch (error) {
        undo();
        throw error;
    }

    return undo;
}
