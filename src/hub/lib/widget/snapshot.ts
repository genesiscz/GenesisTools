import { type WidgetTask, widgetTask } from "@app/question/lib/decisions/todo-view";
import {
    cleanVisibleContext,
    EXTERNAL_SESSION_ID,
    externalMessageOrigin,
    externalProject,
    inboxReply,
    MESSAGE_PREVIEW_CHARS,
    type RecentlyReadEntry,
    readInboxData,
    readInboxGroupEntries,
    readRecentlyReadEntries,
    type WidgetInboxData,
    type WidgetInboxWindow,
} from "@app/question/lib/inbox/unread";

export type { WidgetInboxData, WidgetInboxGroup, WidgetInboxWindow } from "@app/question/lib/inbox/unread";

import { existsSync, statSync } from "node:fs";
import { type AgentSessionRow, listAgentSessionRows } from "@app/ai/lib/sessions/agent-session-rows";
import { turnStateOf } from "@app/ai/lib/sessions/watch/active";
import { decisionOptionLabels, shownDecisionText, takesSeveral } from "@app/question/lib/decisions/option-labels";
import { decisionFiles } from "@app/question/lib/decisions/read";
import {
    type AnsweredVia,
    awaitsAnswer,
    type DecisionRecord,
    decisionAskedIn,
    kindOf,
    readDecisionsWithIntegrity,
} from "@app/question/lib/decisions/store";
import { type InboxDeliveryView, type InboxRef, fromRecord as inboxDecisionOf } from "@app/question/lib/inbox/build";
import { cachingReadDeps, shownExcerpts } from "@app/question/lib/inbox/excerpts";
import { DEFAULT_INBOX_KINDS, type InboxKinds, inboxKind, readInboxKinds } from "@app/question/lib/inbox/kinds";
import type { WidgetInboxGroup } from "@app/question/lib/inbox/unread";
import { renderFormAnswer } from "@app/question/lib/pending/render";
import { listFormsSnapshot, listPendingFormHeadsSnapshot, type PendingFormHead } from "@app/question/lib/pending/store";
import type { AskForm, AskItem } from "@app/question/lib/pending/types";
import { type QaRow, queryEntriesOfSessionsSnapshot, queryEntriesSnapshot } from "@app/question/lib/read-model";
import { type ShownRef, shownRefs } from "@app/question/lib/ref-links";
import { askedAtOf, INBOX_STALE_MS, waitingSet, waitsOnHuman } from "@app/question/lib/waiting/set";
import { type CallerBrief, type CallerRecord, callerBrief } from "@genesiscz/utils/agent/identity/caller-record";
import type { TranscriptAnchor } from "@genesiscz/utils/agent/source-anchor";
import { changeLogPath, readChangeLogFile } from "@genesiscz/utils/agents/change-log";
import { openQuestions, sessionsWithDialogRecords } from "@genesiscz/utils/agents/dialogs/store";
import { type DialogProvider, type OpenQuestion, openQuestionKey } from "@genesiscz/utils/agents/dialogs/types";
import { isAccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { harnessOfRuntimeAgent } from "@genesiscz/utils/ai/providers/harness-index";
import {
    type ResolvedTranscript,
    resolveTranscript,
    transcriptEnvelope,
    transcriptParser,
} from "@genesiscz/utils/ai/transcripts";
import { readTailBytes } from "@genesiscz/utils/claude/session.utils";
import { isZstdPath, zstdContentBytes } from "@genesiscz/utils/compress/zstd";
import type { ImageAttachment } from "@genesiscz/utils/image/attachments";
import { SafeJSON } from "@genesiscz/utils/json";
import { readJsonlRows } from "@genesiscz/utils/jsonl";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { sliceWhole } from "@genesiscz/utils/string";
import { workerSourceHome } from "@genesiscz/utils/worker/delivery";
import { hubAgents } from "../agents";
import type { AgentNode, AgentParent, AgentsTree } from "../agents/types";
import { readAssetManifest } from "../composer/serialize";
import { ImageLiftBudget, liftCardImages } from "./card-images";
import { WIDGET_DISCOVERY_REUSE_MS, WIDGET_ROSTER_HOURS, WIDGET_ROSTER_LIMIT } from "./roster-index";
import { readWidgetState } from "./storage";
import {
    canonicalWidgetTarget,
    parseWidgetSessionKey,
    shownOutgoing,
    type WidgetTarget,
    widgetSessionKey,
} from "./types";

const prof = profiler.scope("widget");
/** A step of a snapshot shorter than this is not logged: at one snapshot a second they were 40% of the widget's lines. */
const STEP_LOG_MS = 1;

/** How long a quiet session's items keep counting in the badges: the hub's Inbox uses the same rule. */
export { INBOX_STALE_MS };

/**
 * Epoch milliseconds of a stored ISO time, or 0 when it is empty or malformed. A NaN here serializes as `null`, which
 * the native widget cannot decode into its `Double` fields, and it breaks the session and card sort.
 */
function timeOf(value: string | null | undefined): number {
    const at = value ? Date.parse(value) : Number.NaN;
    return Number.isFinite(at) ? at : 0;
}

/**
 * The unsent pick and note of a `drafted` decision, each only when present, and when they were staged: the store's
 * `draftedTs`, else the row's last write for a row staged before the store kept a stage time.
 */
function stagedOf(row: Pick<DecisionRecord, "state" | "draftOption" | "draft" | "draftedTs" | "updatedTs">): {
    draftOption?: string;
    draft?: string;
    draftedAt?: number;
} {
    if (row.state !== "drafted") {
        return {};
    }

    const staged = {
        ...(row.draftOption ? { draftOption: row.draftOption } : {}),
        ...(row.draft?.trim() ? { draft: row.draft } : {}),
    };
    if (!staged.draftOption && !staged.draft) {
        return staged;
    }

    return { ...staged, draftedAt: timeOf(row.draftedTs ?? row.updatedTs) };
}

export interface WidgetSession {
    key: string;
    target: WidgetTarget;
    title: string;
    project: string;
    activityAt: number;
    status: "working" | "waiting" | "finished" | "recent";
    pinned: boolean;
    visible: boolean;
    hiddenByFilter: boolean;
    parentSessionId?: string;
    agentId?: string;
    transcriptPath?: string;
    parentKey?: string;
    role?: string;
    model?: string;
    account?: string;
    startedAt?: number;
    toolCalls?: number;
    agentStatus?: string;
}
export interface WidgetCard {
    messageOrigin?: string;
    hiddenFromInbox?: true;
    task?: WidgetTask;
    transcriptAnchor?: TranscriptAnchor;
    sourceContext?: {
        project?: string;
        cwd?: string;
        repoRoot?: string;
        branch?: string | null;
        commitSha?: string | null;
        isWorktree?: boolean;
        worktreePath?: string | null;
        sessionId: string;
        agent?: string;
        agentLabel?: string | null;
        aiAgent?: string | null;
    };
    id: string;
    kind: "decision" | "dialog" | "todo" | "form" | "answer" | "result";
    sessionKey: string;
    sourceId: string;
    at: number;
    title: string;
    body: string;
    status: string;
    revision?: number;
    number?: number;
    /** `rationale`: a decision option's reason, when the agent gave one (the hub's `InboxChoice.rationale`). */
    choices: { id: string; title: string; recommended: boolean; rationale?: string }[];
    /** Decision cards that take any set of the options (`takesSeveral`): check boxes, a click toggles, one Send. */
    multiple?: true;
    /** Decision cards: what the hub's Inbox card shows besides the question, from the same source (`fromRecord`). */
    decision?: WidgetDecisionDetails;
    formItems?: AskItem[];
    formAnswers?: AskForm["answers"];
    attachments: ImageAttachment[];
    /** The refs listed under the card's buttons, each with the link or file a click opens (`shownRefs`). */
    refs: ShownRef[];
    read: boolean;
    entryId?: string;
    /** Decision cards: the chosen option letters and the answer text, however they were stored. */
    option?: string;
    answer?: string;
    /**
     * Decision cards: the user's unsent pick and note (state `drafted`). A staged decision has either; the widget
     * sends staged decisions together, one message per session.
     */
    draftOption?: string;
    draft?: string;
    /** Decision cards: when the unsent pick or note was staged (epoch ms); a comment or another write does not move it. */
    draftedAt?: number;
    /** Decision cards: every comment, oldest first (a supersede reason, progress notes). */
    comments?: string[];
    /** Decision cards: who stored the answer, the user in an inbox (`inbox`) or an agent copying a chat answer. */
    answeredVia?: AnsweredVia;
    /** Decision cards: the agent that stored the answer (`answeredBy` of the row), so the card names it. */
    answeredBy?: WidgetAnsweredBy;
    /** A superseded decision: the decision that replaced it, with the widget key of its session when known. */
    supersededBy?: WidgetSupersededBy;
}
/**
 * The agent that stored a decision's answer (`callerBrief` of the row's `answeredBy`), with the widget key of its
 * session when the roster lists that session, so the agent's name opens it.
 */
export interface WidgetAnsweredBy extends CallerBrief {
    sessionKey?: string;
}
export interface WidgetSupersededBy {
    id: string;
    number: number;
    sessionKey?: string;
    /** The replacing decision's title, else its prompt, at most 160 characters. */
    title?: string;
}
/**
 * A decision card's details, in the shape of the hub's Inbox decision (`InboxDecision`): every field is absent when
 * the decision has none, and the card's `body` keeps only the question's own text.
 */
export interface WidgetDecisionDetails {
    /**
     * The findings that lead to the decision, markdown: the reply text before its block. A posted decision's reasoning
     * is never here; it is part of `proposal`.
     */
    context?: string;
    /** Text under the options about this decision. */
    notes?: string;
    /**
     * The agent's pick with its reason ("a): it matches both of your instructions"): the posted proposal, then the
     * posted reasoning (`decisionPick` in src/question/lib/inbox/build.ts).
     */
    proposal?: string;
    confidence?: "high" | "medium" | "low";
    /** The recommended option's letter. */
    recommended?: string;
    blocking?: boolean;
    /**
     * The asking session, when another agent's thread started it ("Review of the cache PR, a sub-agent of Overnight
     * lead"; `decisionAskedIn`), so a sub-agent's DECISION 1 reads apart from its lead's.
     */
    askedIn?: string;
    /** The `file:line` refs the card shows: the lines read from disk, or a file that could not be found. */
    refs?: InboxRef[];
    /** Where the last send took the answer ("Sent 18:31 to …"). */
    delivery?: InboxDeliveryView;
}

/**
 * A card's options as one text: "Options:", then a line per option ("a) words", the recommended one marked, its reason
 * under it); "" for a card without options. GenesisKit's `WidgetCard.wholeText` writes the same lines.
 */
function widgetChoicesText(choices: WidgetCard["choices"]): string {
    if (choices.length === 0) {
        return "";
    }

    const lines = choices.map((choice) => {
        const line = `${choice.id}) ${choice.title}${choice.recommended ? " (recommended)" : ""}`;
        const why = choice.rationale?.trim();
        return why ? `${line}\n   Why: ${why}` : line;
    });
    return ["Options:", ...lines].join("\n");
}

/**
 * A card as one text, for a reader that takes it whole (a handoff): the body, then a decision's context, proposal and
 * notes, then its options. A decision's body leaves out the "a) …" lines that only repeat its buttons
 * (`shownDecisionText`), so the options are written here, or a reader would get the question without them.
 */
export function widgetCardText(card: Pick<WidgetCard, "body" | "decision" | "choices">): string {
    return [
        card.body,
        card.decision?.context,
        card.decision?.proposal,
        card.decision?.notes,
        widgetChoicesText(card.choices),
    ]
        .filter((text): text is string => Boolean(text?.trim()))
        .join("\n\n");
}
/** The longest inbox or link title the snapshot carries. */
export const WIDGET_TITLE_MAX = 160;
/** One line of at most {@link WIDGET_TITLE_MAX} characters, or undefined for an empty text. */
export function widgetTitle(text: string | null | undefined): string | undefined {
    const line = text?.replace(/\s+/g, " ").trim();
    if (!line) {
        return undefined;
    }

    return line.length > WIDGET_TITLE_MAX ? `${sliceWhole(line, WIDGET_TITLE_MAX - 1)}…` : line;
}
export interface WidgetSources {
    sessions(refresh: boolean): Promise<AgentSessionRow[]>;
    decisions(): DecisionRecord[] | { rows: DecisionRecord[]; complete: boolean; missing?: boolean };
    /** Without a session: the newest {@link WIDGET_FORMS_LIMIT} pending forms, for their cards. */
    forms(session?: string): AskForm[];
    /**
     * Every pending form's head, with no limit: the badge counts each one, also past the cards' limit. Without it the
     * badge counts the forms `forms()` read.
     */
    formHeads?(): PendingFormHead[];
    dialogs?(provider: DialogProvider, session: string): OpenQuestion[];
    /** The sessions of `provider` that have dialog records; `dialogs` is read only for them. Without it, for all. */
    dialogSessions?(provider: DialogProvider): Set<string>;
    answers(session?: string): QaRow[];
    /** The newest `limit` answers of each session in one read (the warm sessions); else `answers` per session. */
    answersOf?(sessions: string[], limit: number): QaRow[];
    agents(refresh?: boolean): Promise<AgentsTree>;
    /** The parent's own turn is over: its transcript is young because it just wrote its last reply. */
    turnEnded?(parent: Pick<AgentParent, "provider" | "filePath">, now: number): boolean;
    events?(ids: string[]): WidgetActivityEvent[];
    inboxKinds?(): Promise<InboxKinds>;
    inboxData?(window: WidgetInboxWindow): WidgetInboxData;
    /** The answers and messages read and recorded at or after `since` (epoch ms), newest first, bounded in SQL. */
    recentlyRead?(since: number, enabled: { answer: boolean; message: boolean }): RecentlyReadEntry[];
    rosterStatus?(): { loading: boolean; error?: string };
    /** The lines a decision card's refs cite, for a card the snapshot publishes; else `widgetExcerpts` reads them. */
    excerpts?(refs: readonly InboxRef[], cwd: string | undefined): InboxRef[];
    /**
     * Called once per snapshot, before the published cards' refs are read: the excerpt reader keeps what the snapshot
     * before read, for this one, and forgets everything else.
     */
    excerptRound?(): void;
}
/** How many of a group's item times fall in the window: the per-item counts a source without SQL reports. */
export function inboxWindowCounts(
    times: number[],
    window: WidgetInboxWindow
): Pick<WidgetInboxGroup, "afterClear" | "recentAfterClear"> {
    const afterClear = times.filter((at) => at > window.clearedAt);
    return {
        afterClear: afterClear.length,
        recentAfterClear: afterClear.filter((at) => at >= window.staleBefore).length,
    };
}
export interface WidgetInboxItem {
    id: string;
    sourceId: string;
    kind: "answer" | "result" | "decision" | "dialog" | "form" | "todo";
    key: string;
    at: number;
    needsAnswer: boolean;
    /** The item's own title, at most 160 characters: a decision's title or prompt, a question, a form's prompt. */
    title?: string;
    /** A decision's number. */
    number?: number;
    /** An open decision's context, the prompt under its title, at most 600 characters: the alert popup shows it. */
    summary?: string;
    /** How many inbox items this entry stands for: an answers group lists only its newest item. */
    count?: number;
    /** `message` when the newest answer is an agent message rather than an answer, so the popup says so. */
    tag?: "message";
    /** The overview carries a bounded body. Expanding a longer message reads the stored receipt by sourceId. */
    message?: { text: string; more?: true; origin?: string };
    /** The bounded question and answer. The detail reads the full receipt when either was cut. */
    reply?: ReturnType<typeof inboxReply> & { origin?: string };
    /** A decision: its options, so the inbox of every session can stage a pick without opening the session. */
    options?: string[];
    recommended?: string;
    /** A decision that takes any set of its options (`takesSeveral`): a click toggles a letter, one Send answers. */
    multiple?: true;
    /** The asking session, when another agent's thread started it (`decisionAskedIn`, DECISION 46 b). */
    askedIn?: string;
    revision?: number;
    /**
     * A decision row's last write (epoch ms): the widget drops its optimistic pick once the row changed after the
     * pick was asked for, whatever the row now holds (another surface's pick, a revision).
     */
    updatedAt?: number;
    /** A decision's unsent pick and note (`drafted`); see `WidgetCard.draftOption`. */
    draftOption?: string;
    draft?: string;
    /** When the pick or note was staged (epoch ms); see `WidgetCard.draftedAt`. */
    draftedAt?: number;
    /** A decision answered outside the widget (`answeredElsewhere`): the chosen letters, the answer and who stored it. */
    option?: string;
    answer?: string;
    answeredVia?: AnsweredVia;
    /** The agent that stored that answer (`answeredBy` of the row): its harness, session and model. */
    answeredBy?: WidgetAnsweredBy;
    /** An answer or message already read (`WidgetInboxSummary.recentlyRead`): drawn dimmed, never counted. */
    read?: true;
}
export interface WidgetInboxSession {
    key: string;
    unread: number;
    needsAnswer: number;
    latest?: WidgetInboxItem;
    unreadItem?: WidgetInboxItem;
    pendingItem?: WidgetInboxItem;
    /** The session's listed entries, the ones waiting for an answer first, then newest first; at most `INBOX_ITEMS_PER_SESSION`. */
    items?: WidgetInboxItem[];
    /**
     * The entries `items` leaves out for the per-session limit, counted as the overview counts listed ones (a row
     * that stands for several entries counts each); absent when it lists them all.
     */
    hiddenItems?: number;
}

/** How far back, and how many, decisions answered outside the widget the snapshot carries. */
export const ANSWERED_ELSEWHERE_DAYS = 7;
export const ANSWERED_ELSEWHERE_MAX = 20;

/** The entries one session lists in the widget's inbox overview; its counts still cover every item. */
export const INBOX_ITEMS_PER_SESSION = 8;

/** The newest counted unread entries a session keeps listed however many entries wait. */
export const INBOX_UNREAD_KEPT_PER_SESSION = 3;

/**
 * A session's entries for the overview: the ones waiting for an answer first, then newest first, capped. The newest
 * unread entries keep their places, so a session with many waiting decisions still shows its newest answer in the
 * newest-first feed.
 */
/** How many entries some rows stand for: a row with `count` stands for that many, the overview's `representedCount`. */
function representedEntries(items: readonly WidgetInboxItem[]): number {
    return items.reduce((total, item) => total + Math.max(1, item.count ?? 1), 0);
}

export function listedInboxItems(items: WidgetInboxItem[]): WidgetInboxItem[] {
    const newest = (a: WidgetInboxItem, b: WidgetInboxItem) => b.at - a.at;
    const waiting = items.filter((item) => item.needsAnswer).sort(newest);
    const other = items.filter((item) => !item.needsAnswer).sort(newest);
    const reserved = other
        .filter((item) => item.kind === "answer" || item.kind === "result")
        .slice(0, INBOX_UNREAD_KEPT_PER_SESSION);
    const listedWaiting = waiting.slice(0, INBOX_ITEMS_PER_SESSION - reserved.length);
    const remaining = other
        .filter((item) => !reserved.includes(item))
        .slice(0, INBOX_ITEMS_PER_SESSION - listedWaiting.length - reserved.length);
    return [...listedWaiting, ...[...reserved, ...remaining].sort(newest)];
}
export interface WidgetInboxSummary {
    badgeCount?: number;
    unread: number;
    needsAnswer: number;
    complete: boolean;
    truncated: boolean;
    sessions: WidgetInboxSession[];
    /** Every staged decision, uncapped: the widget sends from this list, not from a session's capped `items`. */
    staged: WidgetInboxItem[];
    /**
     * Decisions answered outside the widget (an agent recorded the user's chat answer, or the Stop hook read it from
     * the chat) in the last {@link ANSWERED_ELSEWHERE_DAYS} days, newest first, at most {@link ANSWERED_ELSEWHERE_MAX}.
     * The widget shows each new one, and its settings list them (Automatic decisions).
     */
    answeredElsewhere: WidgetInboxItem[];
    /**
     * The answers and messages already read in the last `previewReadHours` hours, newest first, at most
     * `RECENTLY_READ_MAX`; empty while that setting is 0. The Items list shows them dimmed below the unread entries,
     * and no count, badge or alert includes them.
     */
    recentlyRead: WidgetInboxItem[];
    /** Uncapped open or drafted decision IDs; optional for older producers. Authoritative only when complete. */
    pendingDecisionIDs?: string[];
    profile?: { hostId: "local" };
}

export interface WidgetActivityEvent {
    id: string;
    sourceId: string;
    at: number;
    title: string;
    body: string;
}
export function readWidgetDecisionEvents({
    ids,
    file = decisionFiles().events,
}: {
    ids: string[];
    file?: string;
}): WidgetActivityEvent[] {
    if (!ids.length || !existsSync(file)) {
        return [];
    }
    if (statSync(file).size > 16 * 1024 * 1024) {
        throw new Error("The Decision event ledger is too large for the widget; open the full ledger in Hub.");
    }
    const selected = new Set(ids);
    return readJsonlRows<unknown>(file)
        .rows.flatMap((row, index) => {
            if (
                typeof row !== "object" ||
                !row ||
                !("id" in row) ||
                typeof row.id !== "string" ||
                !selected.has(row.id) ||
                !("ts" in row) ||
                typeof row.ts !== "string" ||
                !("ev" in row) ||
                typeof row.ev !== "string"
            ) {
                return [];
            }
            const at = Date.parse(row.ts);
            if (!Number.isFinite(at)) {
                return [];
            }
            return [
                {
                    id: `${row.id}:${row.ts}:${index}`,
                    sourceId: row.id,
                    at,
                    title: `Decision ${row.ev}`,
                    body: ["state" in row ? String(row.state) : "", "route" in row ? String(row.route) : ""]
                        .filter(Boolean)
                        .join(" · "),
                },
            ];
        })
        .slice(-100);
}
let cachedAgents: { at: number; refreshed: boolean; promise: Promise<AgentsTree> } | undefined;
export function widgetAgents({ refresh = false }: { refresh?: boolean } = {}): Promise<AgentsTree> {
    if (!cachedAgents || Date.now() - cachedAgents.at > 15_000 || (refresh && !cachedAgents.refreshed)) {
        const promise = hubAgents({ hours: WIDGET_ROSTER_HOURS, limit: WIDGET_ROSTER_LIMIT, refresh });
        cachedAgents = { at: Date.now(), refreshed: refresh, promise };
        promise.catch((error) => {
            if (cachedAgents?.promise === promise) {
                cachedAgents = undefined;
            }
            logger.debug({ error }, "Widget roster cache could not refresh");
        });
    }
    return cachedAgents.promise;
}

/** The text blocks of one Claude JSONL line when it is an assistant message, else undefined. */
export function claudeAssistantText(line: string): string | undefined {
    let parsed: unknown;
    try {
        parsed = SafeJSON.parse(line, { strict: true });
    } catch (error) {
        logger.debug({ error }, "Widget result: skipped an unreadable transcript line");
        return undefined;
    }

    if (!parsed || typeof parsed !== "object" || !("type" in parsed) || parsed.type !== "assistant") {
        return undefined;
    }

    const message = "message" in parsed ? parsed.message : undefined;
    const content = message && typeof message === "object" && "content" in message ? message.content : undefined;
    if (typeof content === "string") {
        return content.trim() || undefined;
    }

    if (!Array.isArray(content)) {
        return undefined;
    }

    const texts = content.flatMap((block: unknown) =>
        block &&
        typeof block === "object" &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
            ? [block.text]
            : []
    );
    return texts.join("\n").trim() || undefined;
}

/** The windows a large transcript's end is read in, smallest first, until one holds an assistant text. */
const RESULT_TAIL_WINDOWS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024];

/** Runs `find` on growing windows of the file's end until it answers or the window covers the whole file. */
async function fromTail(
    filePath: string,
    size: number,
    find: (lines: string[]) => string | undefined
): Promise<string> {
    for (const bytes of RESULT_TAIL_WINDOWS) {
        const text = find(await readTailBytes(filePath, bytes));
        if (text) {
            return text;
        }

        if (bytes >= size) {
            break;
        }
    }

    return "";
}

/**
 * The last assistant text of a Claude transcript, read from the end of the file: the result of a 300 MB lead costs a
 * few hundred KB instead of a whole parse. Grows the window until it finds one or has read the whole file.
 */
export function lastClaudeAssistantText(filePath: string, size: number): Promise<string> {
    return fromTail(filePath, size, (lines) => {
        for (let index = lines.length - 1; index >= 0; index--) {
            const text = claudeAssistantText(lines[index]);
            if (text) {
                return text;
            }
        }

        return undefined;
    });
}

/**
 * The same for a Codex or Grok transcript (a native session or a worker's turn file), parsed by the turn parsers a
 * whole file gets, so a large one shows the result a small one does.
 */
export async function lastAssistantTextOf(resolved: ResolvedTranscript, size: number): Promise<string> {
    const parser = await transcriptParser(resolved.provider);

    return fromTail(
        resolved.filePath,
        size,
        (lines) =>
            parser.fromLines(resolved, lines).findLast((turn) => turn.role === "assistant" && turn.text.trim())?.text
    );
}

const resultCache = new Map<string, { mtime: number; text: string }>();
async function widgetResult(node: AgentNode): Promise<string> {
    if (!node.filePath || !existsSync(node.filePath)) {
        return "";
    }
    const stat = statSync(node.filePath);
    const cached = resultCache.get(node.filePath);
    if (cached?.mtime === stat.mtimeMs) {
        return cached.text;
    }
    // A `.jsonl.zst` rollout's size on disk is not its text's: the gate and the tail windows count decompressed bytes,
    // or every window is tried when the frame headers do not say.
    const size = isZstdPath(node.filePath) ? (zstdContentBytes(node.filePath) ?? Number.POSITIVE_INFINITY) : stat.size;
    // A large transcript used to show "open Conversation or Hub": the widget must show the result itself.
    let text: string;
    if (size > 8 * 1024 * 1024) {
        // The last reply of a transcript too large to parse whole, from its tail, through the turn parser of its
        // harness (`TranscriptParser.fromLines`), so a large file shows the reply a small one does.
        const resolved = await resolveTranscript(node.filePath, {}, node.harness);
        text = await lastAssistantTextOf(resolved, size);
    } else {
        const resolved = await resolveTranscript(node.filePath, {}, node.harness);
        const envelope = await transcriptEnvelope(resolved, { limit: 20 });
        text = envelope.turns.findLast((turn) => turn.role === "assistant" && turn.text.trim())?.text ?? "";
    }
    text = sliceWhole(text, 32_000);
    if (resultCache.size >= 100) {
        resultCache.clear();
    }
    resultCache.set(node.filePath, { mtime: stat.mtimeMs, text });
    return text;
}
/** The newest pending forms the roster reads in full, for their cards. The badge counts every pending form. */
export const WIDGET_FORMS_LIMIT = 250;
/**
 * Pending forms for the roster, or one session's form timeline. An unhinted form is its own session, keyed by its
 * form id, so selecting that session must find the form by id as well as by session hint.
 */
export function widgetForms({ dbPath, sessionHint }: { dbPath: string; sessionHint?: string }): AskForm[] {
    return listFormsSnapshot({
        dbPath,
        opts: sessionHint
            ? { sessionHint, includeUnhintedFormId: true, limit: 80 }
            : { status: "pending", limit: WIDGET_FORMS_LIMIT },
    });
}
/** The widget's excerpt reads: a cited file is read again only when it changed (`cachingReadDeps`). */
const widgetExcerptReads = cachingReadDeps();

/** The refs a published decision card draws, with their lines; every snapshot cites the same files again. */
function widgetExcerpts(refs: readonly InboxRef[], cwd: string | undefined): InboxRef[] {
    return shownExcerpts(refs, cwd, widgetExcerptReads);
}
export const realWidgetSources: WidgetSources = {
    sessions: (refresh) =>
        listAgentSessionRows({
            hours: WIDGET_ROSTER_HOURS,
            withUsage: false,
            refresh,
            maxDiscoveryAgeMs: WIDGET_DISCOVERY_REUSE_MS,
            failClosed: true,
        }),
    decisions: () => readDecisionsWithIntegrity(decisionFiles().file),
    dialogs: (provider, session) => openQuestions(provider, session),
    dialogSessions: (provider) => sessionsWithDialogRecords(provider),
    forms: (sessionHint) => widgetForms({ dbPath: toolDataDir("question", "qa.db"), sessionHint }),
    formHeads: () => listPendingFormHeadsSnapshot({ dbPath: toolDataDir("question", "qa.db") }),
    answers: (sessionId) =>
        queryEntriesSnapshot({
            dbPath: toolDataDir("question", "qa.db"),
            // The notified answer can sit behind 80 newer read ones; opening it must still find its card.
            opts: sessionId ? { sessionId, limit: 80, includeNewestUnread: true } : { limit: 100 },
        }),
    answersOf: (sessionIds, limit) =>
        queryEntriesOfSessionsSnapshot({ dbPath: toolDataDir("question", "qa.db"), sessionIds, limit }),
    agents: (refresh) => widgetAgents({ refresh }),
    turnEnded: ({ provider, filePath }, now) => {
        const turn = turnStateOf({ provider, filePath, now });
        return !!turn && (turn.turnEnded || turn.interrupted || turn.state === "AWAITING-INPUT");
    },
    inboxKinds: readInboxKinds,
    inboxData: readInboxData,
    recentlyRead: (since, enabled) => readRecentlyReadEntries({ since, enabled }),
    events: (ids) => readWidgetDecisionEvents({ ids }),
    excerpts: widgetExcerpts,
    excerptRound: () => widgetExcerptReads.nextRound(),
};

/** Refreshes both catalogs the Widget reads: indexed sessions and the agent roster, which the sessions scope excludes. */
export async function discoverWidgetCatalog(
    sources: Pick<WidgetSources, "agents" | "sessions"> = realWidgetSources
): Promise<{ sessions: number; agents: number }> {
    const [sessions, tree] = await Promise.all([sources.sessions(true), sources.agents(true)]);
    return { sessions: sessions.length, agents: tree.parents.length + tree.orphans.length };
}

/** The provider name a Widget session key carries: unsupported agents become "unknown". */
export function widgetProvider(value: string | null | undefined): WidgetTarget["provider"] {
    if (!value) {
        return "unknown";
    }

    // A harness id, or a runtime agent name (`claude-code`) its host part reports.
    return isAccountProviderAlias(value) ? value : (harnessOfRuntimeAgent(value) ?? "unknown");
}
function formProvider(form: AskForm): string | undefined {
    if (form.poster?.agent && form.poster.agent !== "unknown") {
        return form.poster.agent;
    }
    return form.transcriptAnchor && form.transcriptAnchor.kind !== "unanchored"
        ? form.transcriptAnchor.provider
        : undefined;
}

function targetOf(
    row: { provider?: string | null; sessionId?: string | null; sourceHome?: string; cwd?: string | null },
    fallback: string
): WidgetTarget {
    return {
        hostId: "local",
        provider: widgetProvider(row.provider),
        sessionId: row.sessionId || fallback,
        sourceHome: row.sourceHome ?? "",
        cwd: row.cwd ?? "",
    };
}
export function widgetInboxWindow(clearedAt: number | undefined, now: number): WidgetInboxWindow {
    return { clearedAt: clearedAt ?? 0, staleBefore: now - INBOX_STALE_MS };
}

/** A card title after its images were lifted out: a title that was only an image is named by that image. */
function liftedTitle(title: string, attachments: readonly { label?: string }[]): string {
    if (title.trim() || attachments.length === 0) {
        return title;
    }

    return attachments[0]?.label?.trim() || "Screenshot";
}

/** `body` without its first line when that line is the card title, so a message does not repeat its own title. */
function withoutLeadingLine(body: string, title: string): string {
    const [first = "", ...rest] = body.split("\n");

    if (first.replace(/^#{1,6}\s+/, "").trim() !== title.trim()) {
        return body;
    }

    return rest.join("\n").trim();
}

export function widgetMessageBody(body: string, title: string): string {
    return withoutLeadingLine(cleanVisibleContext(body), title);
}

/** An answer or message of the Q→A log as an inbox item: its title, and its message text or its reply preview. */
function answerInboxItem(row: RecentlyReadEntry, key: string): WidgetInboxItem {
    const title = widgetTitle(row.itemTitle);
    // A script or a daemon has no session: its sender heads the entry, and no surface offers to open one.
    const origin =
        row.sessionId === EXTERNAL_SESSION_ID ? { origin: externalMessageOrigin(row.project, row.sender) } : {};
    const message =
        row.itemTag === "message"
            ? {
                  text: widgetMessageBody(
                      sliceWhole(row.messageText ?? "", MESSAGE_PREVIEW_CHARS),
                      row.itemTitle ?? ""
                  ),
                  ...((row.messageText?.length ?? 0) > MESSAGE_PREVIEW_CHARS ? { more: true as const } : {}),
                  ...origin,
              }
            : undefined;
    return {
        id: `answer:${row.id}`,
        sourceId: row.id,
        kind: "answer",
        key,
        at: row.at,
        needsAnswer: false,
        ...(title ? { title } : {}),
        ...(message ? { tag: "message" as const, message } : {}),
        ...(!message && row.reply ? { reply: { ...row.reply, ...origin } } : {}),
    };
}

function flattenAgents(nodes: AgentNode[]): AgentNode[] {
    return nodes.flatMap((node) => [node, ...flattenAgents(node.children)]);
}

/** Only a finished agent has a result; an idle teammate or a ready worker is still part of the work. */
function hasResult(node: AgentNode): boolean {
    return node.status === "completed" || node.status === "failed" || node.status === "killed";
}

/**
 * The finished agent an inbox read names, when it still belongs to that Widget session: either the
 * session is the agent's own (`sessionId` is the agent id or its native session id), or it is the indexed session whose
 * transcript is the agent's file, which is how the snapshot maps a worker onto an indexed row.
 */
export async function widgetResultNode({
    target,
    agentId,
    sources = realWidgetSources,
}: {
    target: WidgetTarget;
    agentId: string;
    sources?: Pick<WidgetSources, "agents" | "sessions">;
}): Promise<AgentNode | undefined> {
    const tree = await sources.agents(false);
    const node = [...tree.parents.flatMap((parent) => flattenAgents(parent.children)), ...flattenAgents(tree.orphans)]
        .filter(
            (entry) => entry.id === agentId && widgetProvider(entry.harness) === target.provider && hasResult(entry)
        )
        .sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt))[0];
    const ownNative =
        node?.nativeSessionId === target.sessionId &&
        (!node.sourceHome || workerSourceHome(node.sourceHome) === workerSourceHome(target.sourceHome));
    if (!node || node.id === target.sessionId || ownNative) {
        return node;
    }

    if (!node.filePath) {
        return undefined;
    }

    const rows = await sources.sessions(false);
    const owned = rows.some(
        (row) =>
            row.sessionId === target.sessionId &&
            widgetProvider(row.provider) === target.provider &&
            row.filePath === node.filePath
    );
    return owned ? node : undefined;
}

type WidgetChanges = { available: boolean; files: { path: string; at: string; source: string }[] };

/**
 * The last parse of each change ledger, by path, with the file identity it was read at. The widget refreshes every
 * five seconds; an unchanged ledger is answered from here instead of being parsed again.
 */
const changesCache = new Map<string, { identity: string; sessionId: string; result: WidgetChanges }>();
const CHANGES_CACHE_LIMIT = 16;
/**
 * The end of the ledger that the list of the newest 100 files is made from. A long session writes 15 to 32 MB; its last
 * 2 MB named over 1,600 files and parse in 2 to 11 ms (2026-12-31). A ledger over 16 MiB was refused before, which put
 * a permanent "Some sources are unavailable" into the panel.
 */
const CHANGES_READ_BYTES = 2 * 1024 * 1024;

export function readWidgetChanges({
    target,
    path = changeLogPath(target.sessionId),
}: {
    target: WidgetTarget;
    path?: string;
}): WidgetChanges {
    if (!existsSync(path)) {
        changesCache.delete(path);
        return { available: false, files: [] };
    }
    const stat = statSync(path, { bigint: true });
    const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const cached = changesCache.get(path);
    if (cached && cached.identity === identity && cached.sessionId === target.sessionId) {
        return cached.result;
    }

    const result = parseWidgetChanges(path, target);
    changesCache.delete(path);
    changesCache.set(path, { identity, sessionId: target.sessionId, result });
    if (changesCache.size > CHANGES_CACHE_LIMIT) {
        const oldest = changesCache.keys().next().value;
        if (oldest !== undefined) {
            changesCache.delete(oldest);
        }
    }

    return result;
}

function parseWidgetChanges(path: string, target: WidgetTarget): WidgetChanges {
    const files = new Map<string, { path: string; at: string; source: string }>();
    for (const row of readChangeLogFile(path, { lastBytes: CHANGES_READ_BYTES }).rows) {
        if (row.session === target.sessionId) {
            files.set(row.path, { path: row.path, at: row.ts, source: row.source });
        }
    }
    return { available: true, files: [...files.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100) };
}

/** An inbox item's `title`, when the decision has text to show: its title, else its prompt as cards show it. */
function decisionTitle(row: DecisionRecord): { title?: string } {
    const title = widgetTitle(row.title ?? shownDecisionText(row).prompt);
    return title ? { title } : {};
}

/**
 * The prompt under a titled decision, cut at a word near 600 characters; none when the title is the prompt. It is the
 * prompt as cards show it (`shownDecisionText`): "a) …" lines that only repeat the option buttons under it are left out.
 */
export function decisionSummary(row: DecisionRecord): { summary?: string } {
    const prompt = shownDecisionText(row).prompt.trim();
    if (!prompt || !row.title) {
        return {};
    }

    if (prompt.length <= SUMMARY_LIMIT) {
        return { summary: prompt };
    }

    const cut = sliceWhole(prompt, SUMMARY_LIMIT);
    const space = cut.lastIndexOf(" ");
    return { summary: `${(space > SUMMARY_LIMIT / 2 ? cut.slice(0, space) : cut).trimEnd()}…` };
}

const SUMMARY_LIMIT = 600;
const HOUR_MS = 3_600_000;
/** The last logged failure of each source: one that fails in every snapshot is logged when it starts, not six times a minute. */
const loggedFailures = new Map<string, string>();

export async function widgetSnapshot({
    root,
    selectedKey,
    refresh = false,
    sources = realWidgetSources,
    now = Date.now(),
    onImagesDeferred,
    warm = 0,
    decisionLookup,
    answerGroup,
}: {
    root?: string;
    answerGroup?: { id: string; limit: number };
    selectedKey?: string;
    decisionLookup?: { id: string; token: string };
    refresh?: boolean;
    sources?: WidgetSources;
    /** The clock the inbox ages items against; tests pass a fixed one. */
    now?: number;
    /**
     * Up to this many other inbox sessions (waiting for an answer first, then unread, newest first) get their newest
     * cards in the snapshot too, named in `warmKeys`, so the widget opens one of them with its cards at once.
     */
    warm?: number;
    /** This snapshot left card images unread (its read budget was spent); the watch loop takes another one. */
    onImagesDeferred?: () => void;
}) {
    const [state, kinds] = await Promise.all([readWidgetState(root), sources.inboxKinds?.() ?? DEFAULT_INBOX_KINDS]);
    const imageBudget = new ImageLiftBudget();
    selectedKey ??= state.selectedKey ?? undefined;
    /**
     * Sessions with a running agent, taken from the roster before any question turns a status into "waiting": a
     * running agent that asks something is still live, and its older items still count.
     */
    const live = new Set<string>();
    /**
     * An agent result still matters while it is recent or its session worked lately; a live session can have old
     * ones. The waiting items (decisions, forms, dialogs) count by the waiting set's rule instead.
     */
    const inboxFresh = (session: WidgetSession, at: number) =>
        live.has(session.key) || Math.max(at, session.activityAt) >= now - INBOX_STALE_MS;
    /** An unread result counts: fresh, and newer than the user's last "Mark all read". */
    const inboxCounted = (session: WidgetSession, at: number) =>
        at > (state.inboxClearedAt ?? 0) && inboxFresh(session, at);
    const errors: string[] = [];
    const rosterStatus = sources.rosterStatus?.();
    if (rosterStatus?.error) {
        errors.push(`Agent list: ${rosterStatus.error}. Showing the last completed list.`);
    }
    async function read<T>(name: string, fn: () => T | Promise<T>, fallback: T, timed = true): Promise<T> {
        const stop = timed ? prof.start(name, undefined, STEP_LOG_MS) : undefined;
        try {
            const answer = fn();
            const value = answer instanceof Promise ? await answer : answer;
            loggedFailures.delete(name);
            return value;
        } catch (error) {
            const words = error instanceof Error ? error.message : String(error);
            if (loggedFailures.get(name) !== words) {
                loggedFailures.set(name, words);
                logger.warn({ error, name }, "Widget source unavailable");
            }

            errors.push(`${name}: ${words}`);
            return fallback;
        } finally {
            stop?.();
        }
    }
    const formHeadsSource = sources.formHeads;
    const [rows, decisionRead, waitingForms, formHeads, agents, answerRoster] = await Promise.all([
        read("sessions", () => sources.sessions(refresh), []),
        read("decisions", sources.decisions, []),
        read("questions", () => sources.forms(), []),
        formHeadsSource ? read<PendingFormHead[] | null>("question count", formHeadsSource, null) : null,
        read("agents", () => sources.agents(refresh), { generatedAt: "", parents: [], orphans: [] }),
        read("answer sessions", () => sources.answers(), []),
    ]);
    // Older injected sources return only rows and cannot attest to read integrity.
    // An answered decision no session asked can reach nobody: it stood under "No session" as "Waiting to send" for seven
    // weeks. One that still waits stays, because reading and answering it is the user's to do.
    const decisions = (Array.isArray(decisionRead) ? decisionRead : decisionRead.rows).filter(
        (row) => row.sessionId !== EXTERNAL_SESSION_ID || kindOf(row) !== "decision" || waitsOnHuman(row)
    );
    const decisionsComplete = !Array.isArray(decisionRead) && decisionRead.complete;
    const inboxWindow = widgetInboxWindow(state.inboxClearedAt, now);
    const inboxSource = sources.inboxData;
    const rosterUnread = inboxSource ? [] : answerRoster.filter((row) => row.readAt === null);
    const rosterRecent = (message: boolean) =>
        inboxWindowCounts(
            rosterUnread.filter((row) => (row.tag === "message") === message).map((row) => row.ts),
            inboxWindow
        ).recentAfterClear;
    const recentAnswers = rosterRecent(false);
    const recentMessages = rosterRecent(true);
    const inboxData: WidgetInboxData = inboxSource
        ? await read("inbox metadata", () => inboxSource(inboxWindow), {
              answers: [],
              complete: false,
              truncated: false,
          })
        : {
              answers: rosterUnread.map((row) => ({
                  id: row.id,
                  sessionId: row.sessionId,
                  provider: widgetProvider(row.agent),
                  title: row.sessionTitle ?? row.sessionId,
                  project: row.project,
                  cwd: row.cwd,
                  at: row.ts,
                  count: 1,
                  itemTitle: row.question,
                  itemTag: row.tag,
                  ...(row.tag !== "message" ? { reply: inboxReply(row.question, row.answerMd) } : {}),
                  messageText: row.tag === "message" ? row.answerMd : undefined,
                  sender: row.agentLabel?.trim() || row.source,
                  ...inboxWindowCounts([row.ts], inboxWindow),
                  recentAfterClearTotal: row.tag === "message" ? recentMessages : recentAnswers,
              })),
              complete: false,
              truncated: true,
          };
    const readHours = state.preferences.previewReadHours;
    const recentlyReadSource = sources.recentlyRead;
    const readRows =
        readHours > 0 && recentlyReadSource
            ? await read(
                  "read inbox items",
                  () =>
                      recentlyReadSource(now - readHours * HOUR_MS, {
                          answer: kinds.answer.show,
                          message: kinds.message.show,
                      }),
                  []
              )
            : [];
    const sessions = new Map<string, WidgetSession>();
    // The sessions by the fields the lookups below match on. Each lookup copied and scanned every session, for every
    // agent node and inbox row: about 85 ms of a 168 ms warm snapshot with 1,450 sessions (2026-11-05). A session's
    // id and provider are fixed when it is added; its agent id and transcript path change only through `setAgent`
    // and `setTranscript`. `order` is the insertion order, so a lookup that took the first match still does.
    const order = new Map<WidgetSession, number>();
    const byId = new Map<string, WidgetSession[]>();
    const byAgent = new Map<string, WidgetSession[]>();
    const byTranscript = new Map<string, WidgetSession[]>();
    const indexAdd = (index: Map<string, WidgetSession[]>, key: string | undefined, session: WidgetSession) => {
        if (key === undefined) {
            return;
        }

        const list = index.get(key);
        if (list) {
            list.push(session);
        } else {
            index.set(key, [session]);
        }
    };
    const indexRemove = (index: Map<string, WidgetSession[]>, key: string | undefined, session: WidgetSession) => {
        const list = key === undefined ? undefined : index.get(key);
        const at = list?.indexOf(session) ?? -1;
        if (list && at >= 0) {
            list.splice(at, 1);
        }
    };
    const setAgent = (session: WidgetSession, agentId: string) => {
        indexRemove(byAgent, session.agentId, session);
        session.agentId = agentId;
        indexAdd(byAgent, agentId, session);
    };
    const setTranscript = (session: WidgetSession, path: string | undefined) => {
        indexRemove(byTranscript, session.transcriptPath, session);
        session.transcriptPath = path;
        indexAdd(byTranscript, path, session);
    };
    const earliest = (list: readonly WidgetSession[]): WidgetSession | undefined => {
        let found: WidgetSession | undefined;
        for (const session of list) {
            if (!found || (order.get(session) ?? 0) < (order.get(found) ?? 0)) {
                found = session;
            }
        }

        return found;
    };
    const addSession = (given: WidgetTarget, title: string, project: string, activityAt: number): WidgetSession => {
        // Every post without a session shares one row, whatever harness or folder it came from: three rows, each named
        // "No session", stood in the session list.
        const target = canonicalWidgetTarget(given);
        const key = widgetSessionKey(target);
        const existing = sessions.get(key);
        if (existing) {
            return existing;
        }
        // The item stores of `tools question` file a poster without a session under "unknown". That is no session,
        // and its items come from many folders, so the first item's project (Rewind for five projects, 2026-11-05)
        // must not name it.
        const unnamed = target.sessionId === EXTERNAL_SESSION_ID;
        const hiddenByFilter =
            (state.preferences.projects.length > 0 && !state.preferences.projects.includes(target.cwd)) ||
            (state.preferences.sessions.length > 0 && !state.preferences.sessions.includes(key)) ||
            (state.preferences.providers.length > 0 && !state.preferences.providers.includes(target.provider));
        const pinned = !state.preferences.excludedKeys.includes(key);
        const entry: WidgetSession = {
            key,
            target,
            title: unnamed ? "No session" : title,
            project: unnamed ? "" : project,
            activityAt,
            status: "recent",
            pinned,
            visible: pinned && !hiddenByFilter,
            hiddenByFilter,
        };
        sessions.set(key, entry);
        order.set(entry, order.size);
        indexAdd(byId, target.sessionId, entry);
        return entry;
    };
    for (const row of rows) {
        if (!row.archived) {
            const session = addSession(
                targetOf(row, row.sessionId),
                row.title ?? row.sessionId,
                row.project ?? row.cwd,
                row.mtime
            );
            setTranscript(session, row.filePath);
            session.model = row.model ?? undefined;
            session.account = row.account ?? undefined;
        }
    }
    const findSession = (id: string, hint?: string | null) => {
        const provider = hint ? widgetProvider(hint) : undefined;
        const matches = (byId.get(id) ?? []).filter(
            (entry) => provider === undefined || entry.target.provider === provider
        );
        return matches.length === 1 ? matches[0] : undefined;
    };
    /** The agent that stored an answer, with the widget key of its session when the roster knows it. */
    const answeredByOf = (record: CallerRecord | undefined): { answeredBy?: WidgetAnsweredBy } => {
        if (!record) {
            return {};
        }

        const brief = callerBrief(record);
        const sessionKey = brief.session ? findSession(brief.session, brief.harness)?.key : undefined;
        return { answeredBy: { ...brief, ...(sessionKey ? { sessionKey } : {}) } };
    };
    const findInboxSession = (row: { sessionId: string; provider: string; cwd: string }) =>
        findSession(row.sessionId, row.provider === "unknown" ? undefined : row.provider) ??
        sessions.get(widgetSessionKey(targetOf(row, row.sessionId)));
    const sessionIsFresh = (session: WidgetSession) =>
        live.has(session.key) || session.activityAt >= inboxWindow.staleBefore;
    // A worker reusing an indexed session keeps that session's id; `agentId` is what names the worker then.
    const findResultSession = (node: AgentNode) => {
        const provider = widgetProvider(node.harness);
        return (
            earliest((byAgent.get(node.id) ?? []).filter((entry) => entry.target.provider === provider)) ??
            findSession(node.id, node.harness)
        );
    };
    const addWorker = (node: AgentNode, parent?: WidgetSession) => {
        // A codex/grok worker's id is its name; replies reach it only through its native session and home.
        const sessionId = node.nativeSessionId || node.id;
        // The same session id is indexed once per home; only the copy in the worker's own home is the worker.
        const home = node.sourceHome ? workerSourceHome(node.sourceHome) : undefined;
        const candidates = node.nativeSessionId
            ? byId.get(node.nativeSessionId)
            : node.filePath
              ? byTranscript.get(node.filePath)
              : byId.get(node.id);
        const indexed = (candidates ?? []).filter(
            (entry) =>
                entry.target.provider === node.harness &&
                (!node.nativeSessionId || !home || workerSourceHome(entry.target.sourceHome) === home)
        );
        const target = targetOf(
            {
                provider: node.harness,
                sessionId,
                cwd: parent?.target.cwd,
                sourceHome:
                    node.sourceHome ||
                    (parent?.target.provider === node.harness ? parent.target.sourceHome : undefined),
            },
            sessionId
        );
        const session =
            indexed.length === 1
                ? indexed[0]
                : addSession(
                      target,
                      node.name ?? node.description ?? node.id,
                      parent?.project ?? "Agent",
                      timeOf(node.lastAt)
                  );
        session.title = node.name ?? node.description ?? session.title;
        session.status = node.status === "running" ? "working" : node.status === "completed" ? "finished" : "recent";
        setAgent(session, node.id);
        session.parentSessionId = parent?.target.sessionId;
        session.parentKey = parent?.key;
        setTranscript(session, node.filePath ?? undefined);
        session.role = node.kind;
        session.model = node.model ?? session.model;
        session.account = node.account ?? session.account;
        session.toolCalls = node.toolCalls;
        session.agentStatus = node.status;
        const startedAt = Date.parse(node.startedAt ?? "");
        if (Number.isFinite(startedAt)) {
            session.startedAt = startedAt;
        }
        for (const child of node.children) {
            addWorker(child, session);
        }
        return session;
    };
    for (const parent of agents.parents) {
        const session =
            findSession(parent.sessionId, parent.provider) ??
            addSession(
                targetOf(parent, parent.sessionId),
                parent.title ?? parent.sessionId,
                parent.project ?? parent.cwd,
                timeOf(parent.lastAt)
            );
        if (!session.transcriptPath) {
            setTranscript(session, parent.filePath ?? undefined);
        }
        session.role = "lead";
        session.model = parent.model ?? session.model;
        session.account = parent.account ?? session.account;
        const nodes = flattenAgents(parent.children);
        const childRuns = nodes.some((node) => node.status === "running");
        const works =
            childRuns ||
            (parent.live && !(await read("turn state", () => sources.turnEnded?.(parent, now) ?? false, false, false)));
        session.agentStatus = works ? "running" : "idle";
        const startedAt = Date.parse(parent.startedAt ?? "");
        if (Number.isFinite(startedAt)) {
            session.startedAt = startedAt;
        }
        for (const node of parent.children) {
            addWorker(node, session);
        }
        if (works) {
            session.status = "working";
        }
    }
    for (const node of agents.orphans) {
        addWorker(node);
    }
    /**
     * Per session id, what the waiting set's freshness reads: the roster's last activity, and whether its agent runs.
     * Taken here, before the item loops add sessions whose "activity" is only an item's own time.
     */
    const rosterActivity = new Map<string, number>();
    const liveIds = new Set<string>();
    for (const session of sessions.values()) {
        const id = session.target.sessionId;
        rosterActivity.set(id, Math.max(rosterActivity.get(id) ?? 0, session.activityAt));
        if (session.status === "working") {
            live.add(session.key);
            liveIds.add(id);
        }
    }
    /** The sessions with a waiting decision: they show "waiting" while the waiting set calls them fresh. */
    const waitingIn = new Set<WidgetSession>();
    /**
     * Each decision's session, so its card lands in the row this loop gave it. A second `findSession` finds no row for
     * an id that several rows share ("unknown" from several folders), and the badge would count a card no row shows.
     */
    const decisionSessions = new Map<string, WidgetSession>();
    for (const decision of decisions) {
        const session =
            findSession(decision.sessionId, decision.provider) ??
            addSession(
                targetOf({ ...decision, sessionId: decision.sessionId }, decision.id),
                decision.sessionTitle ?? decision.sessionId,
                decision.project ?? decision.cwd ?? "",
                // A session outside the roster has no known activity: its decision's ask stands for it, as in the
                // hub. Its last update would let a stage on an old decision count the session as active again.
                askedAtOf(decision)
            );
        decisionSessions.set(decision.id, session);
        if (kindOf(decision) === "decision" && waitsOnHuman(decision)) {
            waitingIn.add(session);
        }
    }
    /** Each pending form's session, so its card lands where its session row is. */
    const formSessions = new Map<string, WidgetSession>();
    for (const form of waitingForms) {
        const session = form.sessionHint ? findSession(form.sessionHint, formProvider(form)) : undefined;
        const current =
            session ??
            addSession(
                targetOf({ sessionId: form.sessionHint, cwd: form.cwd, provider: formProvider(form) }, form.id),
                form.source ?? "Agent question",
                form.projectPath,
                form.createdAt
            );
        current.status = "waiting";
        formSessions.set(form.id, current);
    }
    for (const row of answerRoster) {
        if (!findSession(row.sessionId, row.agent === "unknown" ? undefined : row.agent)) {
            addSession(
                targetOf({ sessionId: row.sessionId, provider: row.agent, cwd: row.cwd }, row.id),
                row.sessionTitle ?? row.sessionId,
                row.project,
                row.ts
            );
        }
    }
    for (const message of state.outgoing) {
        addSession(message.target, message.target.sessionId, message.target.cwd, message.createdAt);
    }
    for (const [key, draft] of Object.entries(state.drafts)) {
        const target = parseWidgetSessionKey(key);
        if (target && (draft.text || draft.assetIds.length)) {
            addSession(target, target.sessionId, target.cwd, 0);
        }
    }
    const groupEntries =
        answerGroup &&
        readInboxGroupEntries({
            ...answerGroup,
            window: inboxWindow,
            sessionIsFresh: (anchor) => {
                const session = findInboxSession(anchor);
                return session !== undefined && sessionIsFresh(session);
            },
        });
    const inboxSessions = new Map<string, WidgetInboxSession>();
    const putInbox = (session: WidgetSession, item: WidgetInboxItem, count: number) => {
        const kind = item.kind === "answer" && item.tag === "message" ? "message" : item.kind;
        if (kind !== "result" && kind !== "todo" && !inboxKind(kinds, kind).show) {
            return;
        }
        const entry = inboxSessions.get(session.key) ?? { key: session.key, unread: 0, needsAnswer: 0 };
        if (item.needsAnswer) {
            entry.needsAnswer += count;
        } else {
            entry.unread += count;
        }
        if (
            !entry.latest ||
            (item.needsAnswer && !entry.latest.needsAnswer) ||
            (item.needsAnswer === entry.latest.needsAnswer && item.at > entry.latest.at)
        ) {
            entry.latest = item;
        }
        const target = item.needsAnswer ? "pendingItem" : "unreadItem";
        if (count > 0 && (!entry[target] || item.at > entry[target].at)) {
            entry[target] = item;
        }

        const listed = count > 1 ? { ...item, count } : item;
        if (entry.items) {
            entry.items.push(listed);
        } else {
            entry.items = [listed];
        }
        inboxSessions.set(session.key, entry);
    };
    const dialogBySession = new Map<string, OpenQuestion[]>();
    if (sources.dialogs) {
        // One timer for the loop, not one per session: 1,450 lines per snapshot were most of the profiling log.
        const stopDialogs = prof.start("dialogs", undefined, STEP_LOG_MS);
        const recorded = new Map<DialogProvider, Set<string> | undefined>();
        for (const session of sessions.values()) {
            const provider = session.target.provider;
            if (provider === "unknown") {
                continue;
            }
            if (!recorded.has(provider)) {
                recorded.set(
                    provider,
                    await read("dialogSessions", () => sources.dialogSessions?.(provider), undefined, false)
                );
            }
            if (recorded.get(provider)?.has(session.target.sessionId) === false) {
                dialogBySession.set(session.key, []);
                continue;
            }
            const dialogs = await read(
                "dialogs",
                () => sources.dialogs?.(provider, session.target.sessionId) ?? [],
                [],
                false
            );
            dialogBySession.set(session.key, dialogs);
            if (dialogs.length > 0) {
                session.status = "waiting";
            }
        }
        stopDialogs();
    }
    // The badge and every session's count are the waiting set's, the rule the hub inbox and the phone queue ask: per
    // session by its newest ask, a running agent's old items count, nothing asked at or before "Mark all read" counts.
    // Todos are not cards here, so only decision rows go in, as the phone queue lists only decisions. Every pending
    // form counts, also one past the cards' limit (`formHeads`).
    const waiting = waitingSet({
        rows: decisions.filter((row) => kindOf(row) === "decision"),
        forms: formHeads ?? waitingForms,
        dialogs: [...dialogBySession.values()].flat(),
        activityAt: (id) => rosterActivity.get(id),
        live: liveIds,
        clearedAt: state.inboxClearedAt ?? 0,
        now,
    });
    const countedKeys = new Set(waiting.items.filter((item) => item.counted).map((item) => `${item.kind}:${item.key}`));
    const freshIds = new Set(
        waiting.sessions.flatMap((entry) => (entry.fresh && entry.session ? [entry.session] : []))
    );
    for (const session of waitingIn) {
        if (freshIds.has(session.target.sessionId)) {
            session.status = "waiting";
        }
    }
    for (const [key, dialogs] of dialogBySession) {
        const session = sessions.get(key);
        for (const dialog of session ? dialogs : []) {
            const sourceId = openQuestionKey(dialog);
            if (!session || !countedKeys.has(`dialog:${sourceId}`)) {
                continue;
            }
            putInbox(
                session,
                {
                    id: `dialog:${sourceId}`,
                    sourceId,
                    kind: "dialog",
                    key: session.key,
                    at: timeOf(dialog.askedAt),
                    needsAnswer: true,
                    title: widgetTitle(dialog.question),
                    options: dialog.options ?? [],
                },
                1
            );
        }
    }
    // One entry per session for its counted forms: the newest one stands for them, with their count.
    const formGroups = new Map<WidgetSession, { newest: AskForm; count: number }>();
    for (const form of waitingForms) {
        const session = formSessions.get(form.id);
        if (!session || !countedKeys.has(`form:${form.id}`)) {
            continue;
        }
        const group = formGroups.get(session);
        if (!group) {
            formGroups.set(session, { newest: form, count: 1 });
            continue;
        }
        group.count += 1;
        if (form.createdAt > group.newest.createdAt) {
            group.newest = form;
        }
    }
    // The full forms stop at the cards' limit; the heads do not. A listed session's count is its counted heads, so it
    // agrees with `waiting.total`, and the newest full form still stands for the group's details.
    const headCounts = new Map<WidgetSession, number>();
    for (const head of formHeads ?? []) {
        const session = formSessions.get(head.id) ?? (head.sessionHint ? findSession(head.sessionHint) : undefined);
        if (session && formGroups.has(session) && countedKeys.has(`form:${head.id}`)) {
            headCounts.set(session, (headCounts.get(session) ?? 0) + 1);
        }
    }
    for (const [session, { newest, count }] of formGroups) {
        const title = widgetTitle(newest.items[0]?.promptMarkdown);
        putInbox(
            session,
            {
                id: `form:${newest.id}`,
                sourceId: newest.id,
                kind: "form",
                key: session.key,
                at: newest.createdAt,
                needsAnswer: true,
                ...(title ? { title } : {}),
            },
            Math.max(count, headCounts.get(session) ?? 0)
        );
    }
    // Unread answers are not waiting items: each SQL group carries its session's newest answer and how many of its
    // answers fall after the clear watermark and after the stale cut-off. A listed group counts by its session's
    // freshness; the groups past the row limit count by the session-blind rule (`recentAfterClearTotal` minus what
    // the listed groups hold).
    let countedAnswers = 0;
    let badgeAnswers = 0;
    const answerTails = new Map<string, { total: number; listed: number }>();
    for (const key of ["answer", "message"] as const) {
        if (inboxData.recentByKind && kinds[key].show) {
            answerTails.set(key, { total: inboxData.recentByKind[key], listed: 0 });
        }
    }
    for (const row of inboxData.answers) {
        // "unknown" is the SQL fallback, not evidence: match by session id alone, as the card loops do.
        const session =
            findInboxSession(row) ??
            addSession(
                targetOf({ sessionId: row.sessionId, provider: row.provider, cwd: row.cwd }, row.id),
                row.title,
                row.project,
                row.at
            );
        // A working or lately active session counts every answer after the watermark, a quiet one only its recent ones.
        const items = sessionIsFresh(session) ? row.afterClear : row.recentAfterClear;
        const key = row.itemTag === "message" ? "message" : "answer";
        const policy = kinds[key];
        if (!policy.show) {
            continue;
        }
        countedAnswers += items;
        if (policy.countInBadge) {
            badgeAnswers += items;
        }
        const tail = answerTails.get(key) ?? { total: row.recentAfterClearTotal, listed: 0 };
        tail.listed += row.recentAfterClear;
        answerTails.set(key, tail);
        if (items === 0) {
            continue;
        }
        putInbox(session, answerInboxItem(row, session.key), items);
    }
    // The answers and messages already read in the Items list's window. They take no session of their own: a row whose
    // session the roster does not hold keeps its key and shows without one, as an external sender's message does.
    const unreadAnswerIds = new Set(
        [...inboxSessions.values()].flatMap((session) => session.items ?? []).map((item) => item.sourceId)
    );
    const recentlyRead: WidgetInboxItem[] = [];
    for (const row of readRows) {
        if (unreadAnswerIds.has(row.id)) {
            continue;
        }
        if (!kinds[row.itemTag === "message" ? "message" : "answer"].show) {
            continue;
        }

        const key =
            findInboxSession(row)?.key ??
            widgetSessionKey(targetOf({ sessionId: row.sessionId, provider: row.provider, cwd: row.cwd }, row.id));
        recentlyRead.push({ ...answerInboxItem(row, key), read: true });
    }
    /** What the listed answer groups counted, plus the recent answers of the groups past the row limit. */
    let unreadAnswers = countedAnswers;
    for (const [key, tail] of answerTails) {
        const missing = Math.max(0, tail.total - tail.listed);
        unreadAnswers += missing;
        if ((key === "message" ? kinds.message : kinds.answer).countInBadge) {
            badgeAnswers += missing;
        }
    }
    let badgeTodos = 0;
    for (const row of decisions) {
        if (kindOf(row) !== "todo" || (row.state !== "open" && row.state !== "acknowledged")) {
            continue;
        }
        const session = decisionSessions.get(row.id);
        const policy = inboxKind(kinds, "todo", row.for);
        if (session && policy.show) {
            const at = askedAtOf(row);
            putInbox(
                session,
                {
                    id: `decision:${row.id}`,
                    sourceId: row.id,
                    kind: "todo",
                    key: session.key,
                    at,
                    needsAnswer: false,
                    title: widgetTitle(row.title || row.prompt),
                },
                0
            );
            if (policy.countInBadge && inboxCounted(session, at)) {
                badgeTodos++;
            }
        }
    }
    const staged: WidgetInboxItem[] = [];
    for (const row of decisions) {
        if (kindOf(row) !== "decision" || !waitsOnHuman(row)) {
            continue;
        }
        const session = decisionSessions.get(row.id);
        if (!session) {
            continue;
        }
        const item: WidgetInboxItem = {
            id: `decision:${row.id}`,
            sourceId: row.id,
            kind: "decision",
            key: session.key,
            at: askedAtOf(row),
            needsAnswer: true,
            number: row.number,
            ...decisionTitle(row),
            ...decisionSummary(row),
            // A bare letter ("a") takes the words of its line in the prompt, as the session's card shows it.
            options: decisionOptionLabels(row.prompt, row.options),
            ...(row.recommended ? { recommended: row.recommended } : {}),
            ...(takesSeveral({ ...row, options: decisionOptionLabels(row.prompt, row.options) })
                ? { multiple: true as const }
                : {}),
            ...(decisionAskedIn(row) ? { askedIn: decisionAskedIn(row) ?? undefined } : {}),
            revision: row.revision ?? 1,
            updatedAt: timeOf(row.updatedTs),
            ...stagedOf(row),
        };
        // A staged pick is unsent input: it stays in `staged` after "Mark all read" and in a quiet session.
        if (kinds.decision.show && (item.draftOption || item.draft)) {
            staged.push(item);
        }
        // The waiting set decides: its session is fresh or live, and it was asked after "Mark all read" (the ask, so
        // staging an older decision, which updates the row, does not count it as new again).
        if (countedKeys.has(`decision:${row.id}`)) {
            putInbox(session, item, 1);
        }
    }
    const answeredSince = now - ANSWERED_ELSEWHERE_DAYS * 86_400_000;
    const answeredElsewhere: WidgetInboxItem[] = [];
    for (const row of decisions) {
        const via = row.answeredVia;
        if (
            !kinds.decision.show ||
            kindOf(row) !== "decision" ||
            (via !== "agent" && via !== "automatic_heuristic") ||
            !["acknowledged", "implemented"].includes(row.state)
        ) {
            continue;
        }

        const at = timeOf(row.answeredTs ?? row.updatedTs);
        const session = at >= answeredSince ? decisionSessions.get(row.id) : undefined;
        if (!session) {
            continue;
        }

        const answer = row.answer?.trim();
        // The card's id, so a click on the entry opens this decision's card in its session.
        answeredElsewhere.push({
            id: `decision:${row.id}`,
            sourceId: row.id,
            kind: "decision",
            key: session.key,
            at,
            needsAnswer: false,
            number: row.number,
            ...decisionTitle(row),
            options: decisionOptionLabels(row.prompt, row.options),
            ...(row.option ? { option: row.option } : {}),
            ...(answer ? { answer: sliceWhole(answer, 300) } : {}),
            answeredVia: via,
            ...answeredByOf(row.answeredBy),
        });
    }
    answeredElsewhere.sort((a, b) => b.at - a.at);
    let unreadResults = 0;
    const resultNodes = new Map<string, AgentNode>();
    for (const node of [
        ...agents.parents.flatMap((parent) => flattenAgents(parent.children)),
        ...flattenAgents(agents.orphans),
    ]) {
        const id = `${node.harness}:${node.id}`;
        const previous = resultNodes.get(id);
        if (!previous || Date.parse(node.lastAt) > Date.parse(previous.lastAt)) {
            resultNodes.set(id, node);
        }
    }
    for (const node of resultNodes.values()) {
        if (!hasResult(node)) {
            continue;
        }
        const session = findResultSession(node);
        const at = Date.parse(node.lastAt);
        if (!session || !Number.isFinite(at)) {
            continue;
        }
        const id = `result:${node.harness}:${node.id}`;
        if ((state.inboxRead[`${session.key}|${id}`] ?? -1) >= at || !inboxCounted(session, at)) {
            continue;
        }
        unreadResults += 1;
        const title = widgetTitle(node.name ?? node.description);
        putInbox(
            session,
            {
                id,
                sourceId: node.id,
                kind: "result",
                key: session.key,
                at,
                needsAnswer: false,
                ...(title ? { title } : {}),
            },
            1
        );
    }
    // A full read of the cards' forms can have left older ones out: their cards are missing, and without the heads
    // their count is missing too.
    const formsCut =
        waitingForms.length >= WIDGET_FORMS_LIMIT && (formHeads === null || formHeads.length > waitingForms.length);
    const notifications: WidgetInboxSummary = {
        unread: unreadAnswers + unreadResults,
        needsAnswer: waiting.items.filter((item) => item.counted && inboxKind(kinds, item.kind).show).length,
        badgeCount:
            badgeAnswers +
            badgeTodos +
            waiting.items.filter((item) => {
                const policy = inboxKind(kinds, item.kind);
                return item.counted && policy.show && policy.countInBadge;
            }).length,
        complete: inboxData.complete && errors.length === 0,
        truncated: inboxData.truncated || inboxSessions.size > 512 || formsCut,
        sessions: [...inboxSessions.values()]
            .sort((a, b) => b.needsAnswer - a.needsAnswer || b.unread - a.unread)
            .slice(0, 512)
            .map((entry) => {
                const all = entry.items ?? [];
                const items = listedInboxItems(all);
                const hiddenItems = representedEntries(all) - representedEntries(items);
                return { ...entry, items, ...(hiddenItems > 0 ? { hiddenItems } : {}) };
            }),
        staged,
        recentlyRead,
        ...(decisionsComplete
            ? {
                  pendingDecisionIDs: decisions
                      .filter((row) => kindOf(row) === "decision" && awaitsAnswer(row))
                      .map((row) => row.id),
              }
            : {}),
        answeredElsewhere: answeredElsewhere.slice(0, ANSWERED_ELSEWHERE_MAX),
        ...(prof.enabled ? { profile: { hostId: "local" as const } } : {}),
    };
    const inboxMetadata: { notifications?: WidgetInboxSummary } = { notifications };
    const selected = selectedKey ? sessions.get(selectedKey) : undefined;
    const persistedTarget = selectedKey ? parseWidgetSessionKey(selectedKey) : undefined;
    const selectedId = selected?.target.sessionId ?? persistedTarget?.sessionId;
    // A switch to a session used to show "Loading this session's inbox…" until a snapshot named it, every time
    // (Martin, 2026-10-24: "can't it just be cached and be prepared at all times"). The sessions that need you come
    // along, so the hover list and the rail open them with their cards.
    const warmKeys =
        selectedKey && warm > 0 ? warmInboxKeys({ notifications, sessions, selectedKey, limit: warm }) : [];
    const cardKeys = selectedKey ? new Set([selectedKey, ...warmKeys]) : undefined;
    const warmIds = [...new Set(warmKeys.flatMap((key) => sessions.get(key)?.target.sessionId ?? []))].filter(
        (id) => id !== selectedId
    );
    // The warm sessions read images from their own small budget, so the selected session's never wait for theirs.
    const warmImageBudget = new ImageLiftBudget({ files: 2, paths: 32 });
    const budgetFor = (key: string) => (key === selectedKey ? imageBudget : warmImageBudget);
    const [answers, forms, warmAnswers, warmForms] = await Promise.all([
        selectedId ? read("answers", () => sources.answers(selectedId), []) : Promise.resolve(answerRoster),
        selectedId ? read("question timeline", () => sources.forms(selectedId), []) : Promise.resolve(waitingForms),
        read(
            "warm answers",
            () =>
                sources.answersOf
                    ? sources.answersOf(warmIds, WARM_CARD_WINDOW)
                    : warmIds.flatMap((id) => sources.answers(id)),
            []
        ),
        read("warm questions", () => warmIds.flatMap((id) => sources.forms(id)), []),
    ]);
    for (const form of forms) {
        const id = form.sessionHint || form.id;
        const sourceProvider = formProvider(form);
        if (!findSession(id, sourceProvider)) {
            const identity =
                persistedTarget?.sessionId === id &&
                (!sourceProvider || persistedTarget.provider === widgetProvider(sourceProvider))
                    ? persistedTarget
                    : targetOf({ sessionId: id, provider: sourceProvider }, form.id);
            const session = addSession(
                { ...identity, cwd: form.cwd },
                form.source ?? id,
                form.projectPath,
                form.resolvedAt ?? form.createdAt
            );
            session.status = form.status === "pending" ? "waiting" : "recent";
        }
    }
    const cards: WidgetCard[] = [];
    for (const key of cardKeys ?? []) {
        for (const dialog of dialogBySession.get(key) ?? []) {
            const id = openQuestionKey(dialog);
            cards.push({
                id: `dialog:${id}`,
                kind: "dialog",
                ...(!kinds.form.show ? { hiddenFromInbox: true as const } : {}),
                sessionKey: key,
                sourceId: id,
                at: timeOf(dialog.askedAt),
                title: dialog.question || "Question",
                body: "",
                status: "waiting",
                choices: (dialog.options ?? []).map((title, index) => ({
                    id: String.fromCharCode(97 + index),
                    title,
                    recommended: false,
                })),
                attachments: [],
                refs: [],
                read: false,
            });
        }
    }
    const selectedAnswers = new Set(answers.map((row) => row.id));
    const selectedForms = new Set(forms.map((form) => form.id));
    const cardForms = [...forms, ...warmForms.filter((form) => !selectedForms.has(form.id))];
    const formEntries = new Set(cardForms.flatMap((form) => (form.entryId ? [form.entryId] : [])));
    for (const row of [...answers, ...warmAnswers.filter((entry) => !selectedAnswers.has(entry.id))]) {
        if (formEntries.has(row.id)) {
            continue;
        }
        const known = findSession(row.sessionId, row.agent === "unknown" ? undefined : row.agent);
        // A warm session's answer joins a session already listed; only the selected session's may add one.
        if (!known && !selectedAnswers.has(row.id)) {
            continue;
        }
        const session =
            known ??
            addSession(
                targetOf({ sessionId: row.sessionId, provider: row.agent, cwd: row.cwd }, row.id),
                row.sessionTitle ?? row.sessionId,
                row.project,
                row.ts
            );
        const answerImages = await liftCardImages([row.question, cleanVisibleContext(row.answerMd)], {
            existing: row.attachments ?? [],
            budget: budgetFor(session.key),
        });
        const answerTitle = liftedTitle(answerImages.texts[0], answerImages.attachments);
        const answerBody = answerImages.texts[1];
        cards.push({
            id: `answer:${row.id}`,
            kind: "answer",
            ...(row.sessionId === EXTERNAL_SESSION_ID
                ? { messageOrigin: externalMessageOrigin(externalProject(row), row.agentLabel?.trim() || row.source) }
                : {}),
            ...(!inboxKind(kinds, row.tag === "message" ? "message" : "answer").show
                ? { hiddenFromInbox: true as const }
                : {}),
            transcriptAnchor: row.transcriptAnchor,
            sourceContext: {
                sessionId: row.sessionId,
                agent: row.agent,
                agentLabel: row.agentLabel,
                aiAgent: row.aiAgent,
                project: row.project,
                cwd: row.cwd,
                repoRoot: row.repoRoot,
                branch: row.branch,
                commitSha: row.commitSha,
                isWorktree: row.isWorktree,
                worktreePath: row.worktreePath,
            },
            sessionKey: session.key,
            sourceId: row.id,
            at: row.ts,
            title: answerTitle,
            // A message's title is usually its own first line (src/question/lib/message.ts); it is not repeated.
            body: row.tag === "message" ? withoutLeadingLine(answerBody, answerTitle) : answerBody,
            status: row.tag === "message" ? "message" : "answered",
            choices: [],
            attachments: answerImages.attachments,
            refs: row.refs,
            read: row.readAt !== null,
        });
    }
    const decisionsById = new Map(decisions.map((row) => [row.id, row]));
    /** The refs each decision card cites; their lines are read only for a card in the window (`visibleCards`). */
    const citedRefs = new Map<string, { refs: InboxRef[]; cwd: string | undefined }>();
    /** The decision that replaced `row`, with the widget key of its session when the roster knows it. */
    const supersededBy = (row: DecisionRecord): { supersededBy?: WidgetSupersededBy } => {
        if (!row.supersededBy) {
            return {};
        }

        const target = decisionsById.get(row.supersededBy);
        const number = target?.number ?? Number(/^d_(\d+)_/.exec(row.supersededBy)?.[1] ?? 0);
        const sessionKey = target ? decisionSessions.get(target.id)?.key : undefined;
        const title = target ? widgetTitle(target.title ?? target.prompt) : undefined;
        return {
            supersededBy: {
                id: row.supersededBy,
                number,
                ...(sessionKey ? { sessionKey } : {}),
                ...(title ? { title } : {}),
            },
        };
    };
    for (const row of decisions) {
        const session = decisionSessions.get(row.id);
        if (!session || (cardKeys && !cardKeys.has(session.key))) {
            continue;
        }
        // What the hub's Inbox card shows, read the same way: context, notes, proposal, the options' reasons, the
        // delivery and the code the text cites. The answer is not here: the card carries it as `answer`.
        const inbox = inboxDecisionOf(row);
        // The prompt is lifted too: an item's attachments are embedded there. With a title (a task's short name) the
        // prompt holds the details and is the body; the context, proposal and notes are their own fields, in the
        // order the body held them before, so the attachments keep their order. The prompt is the Inbox's
        // (`inbox.prompt`): without the "a) …" lines that only repeat the option buttons.
        const decisionImages = await liftCardImages(
            [
                row.title ?? inbox.prompt,
                cleanVisibleContext(inbox.context ?? ""),
                cleanVisibleContext(inbox.proposal ?? ""),
                cleanVisibleContext(inbox.notes ?? ""),
                row.title ? cleanVisibleContext(inbox.prompt) : "",
            ],
            { budget: budgetFor(session.key) }
        );
        const [titleText = "", context, proposal, notes, decisionBody = ""] = decisionImages.texts;
        const decisionTitle = liftedTitle(titleText, decisionImages.attachments);
        const details: WidgetDecisionDetails = {
            ...(context?.trim() ? { context } : {}),
            ...(notes?.trim() ? { notes } : {}),
            ...(proposal?.trim() ? { proposal } : {}),
            ...(inbox.confidence ? { confidence: inbox.confidence } : {}),
            ...(inbox.recommended ? { recommended: inbox.recommended } : {}),
            ...(inbox.blocking ? { blocking: true } : {}),
            ...(inbox.askedIn ? { askedIn: inbox.askedIn } : {}),
            ...(inbox.delivery ? { delivery: inbox.delivery } : {}),
        };
        if (inbox.refs.length > 0) {
            citedRefs.set(`decision:${row.id}`, {
                refs: inbox.refs,
                cwd: row.cwd ?? (session.target.cwd || undefined),
            });
        }

        cards.push({
            id: `decision:${row.id}`,
            kind: kindOf(row),
            ...(kindOf(row) === "todo" ? { task: widgetTask(row) } : {}),
            ...(!inboxKind(kinds, kindOf(row), row.for).show ? { hiddenFromInbox: true as const } : {}),
            transcriptAnchor: row.transcriptAnchor,
            sourceContext: {
                sessionId: row.sessionId,
                agent: row.provider,
                aiAgent: row.aiAgent,
                project: row.project,
                cwd: row.cwd,
                repoRoot: row.repoRoot,
                branch: row.branch,
                commitSha: row.commitSha,
                isWorktree: row.isWorktree,
                worktreePath: row.worktreePath,
            },
            sessionKey: session.key,
            sourceId: row.id,
            at: askedAtOf(row),
            title: decisionTitle,
            body: decisionBody.trim() ? decisionBody : "",
            status: row.delivery?.uncertain ? "delivery unknown" : row.state,
            number: row.number,
            revision: row.revision ?? 1,
            choices: inbox.choices.map((choice) => ({
                id: choice.id,
                title: choice.label,
                recommended: choice.recommended,
                ...(choice.rationale?.trim() ? { rationale: choice.rationale } : {}),
            })),
            ...(inbox.multiple ? { multiple: true as const } : {}),
            ...(Object.keys(details).length > 0 ? { decision: details } : {}),
            attachments: decisionImages.attachments,
            refs: (row.refs ?? []).map((ref) => ({ type: "file", value: ref.path })),
            read: true,
            ...(row.option ? { option: row.option } : {}),
            ...(row.answer?.trim() ? { answer: row.answer } : {}),
            ...stagedOf(row),
            ...(row.comments?.length ? { comments: row.comments } : {}),
            ...(row.answeredVia ? { answeredVia: row.answeredVia } : {}),
            ...answeredByOf(row.answeredBy),
            ...supersededBy(row),
        });
    }
    for (const form of cardForms) {
        const session =
            (form.sessionHint ? findSession(form.sessionHint, formProvider(form)) : undefined) ??
            byId.get(form.id)?.[0];
        if (!session || (cardKeys && !cardKeys.has(session.key))) {
            continue;
        }
        // Each item's prompt is drawn by the form view, so the lifted images leave the prompts the widget receives.
        const formImages = await liftCardImages(
            [
                form.status === "answered" ? cleanVisibleContext(renderFormAnswer(form, form.answers ?? {})) : "",
                ...form.items.map((item) => item.promptMarkdown),
            ],
            { budget: budgetFor(session.key) }
        );
        const [formAnswer, ...formPrompts] = formImages.texts;
        const formItems = form.items.map((item, index) => ({ ...item, promptMarkdown: formPrompts[index] ?? "" }));
        cards.push({
            id: `form:${form.id}`,
            kind: "form",
            ...(!kinds.form.show ? { hiddenFromInbox: true as const } : {}),
            transcriptAnchor: form.transcriptAnchor,
            sourceContext: form.poster
                ? {
                      ...form.poster,
                      sessionId: form.sessionHint ?? form.poster.sessionId ?? "unknown",
                  }
                : undefined,
            sessionKey: session.key,
            sourceId: form.id,
            at: form.resolvedAt ?? form.createdAt,
            title: formItems[0]?.promptMarkdown || "Question",
            body:
                form.status === "answered"
                    ? formAnswer
                    : form.items.length > 1
                      ? `${String(form.items.length)} questions`
                      : "",
            status: form.status,
            choices: [],
            formItems,
            formAnswers: form.answers,
            attachments: formImages.attachments,
            refs: [],
            read: form.status !== "pending",
            entryId: form.entryId,
        });
    }
    for (const node of [
        ...agents.parents.flatMap((parent) => flattenAgents(parent.children)),
        ...flattenAgents(agents.orphans),
    ]) {
        const session = findResultSession(node);
        if (!session || !hasResult(node) || (cardKeys && !cardKeys.has(session.key))) {
            continue;
        }
        const result = cardKeys ? await read("agent result", () => widgetResult(node), "") : "";
        const resultImages = await liftCardImages(
            [
                result ||
                    `Task context: ${node.spawnPromptPreview ?? node.description ?? "Open the conversation to read the agent's result."}`,
            ],
            { budget: budgetFor(session.key) }
        );
        cards.push({
            id: `result:${node.harness}:${node.id}`,
            kind: "result",
            sessionKey: session.key,
            sourceId: node.id,
            at: timeOf(node.lastAt),
            title: node.name ?? node.description ?? node.id,
            body: resultImages.texts[0],
            status: node.status,
            choices: [],
            attachments: resultImages.attachments,
            refs: node.filePath ? [{ type: "file", value: node.filePath }] : [],
            read:
                Math.max(
                    state.inboxRead[`${session.key}|result:${node.harness}:${node.id}`] ?? -1,
                    state.inboxClearedAt ?? -1
                ) >= Date.parse(node.lastAt),
        });
    }
    // Only the videos the widget can show: those in a draft, and those of the selected session's shown outgoing
    // messages (the list WidgetModel.outgoing draws). Every ready video ever imported stays in state, and each
    // manifest holds up to 2,400 frames, so reading them all made every five-second refresh grow with history.
    const shown = new Set(Object.values(state.drafts).flatMap((draft) => draft.assetIds));
    const recent = selected
        ? shownOutgoing(state.outgoing.filter((message) => widgetSessionKey(message.target) === selected.key))
        : [];
    for (const message of recent) {
        for (const id of message.assetIds) {
            shown.add(id);
        }
    }
    const manifests: Record<string, unknown> = {};
    for (const asset of Object.values(state.assets)) {
        if (asset.type === "video" && asset.status === "ready" && shown.has(asset.id)) {
            const manifest = await read(`video ${asset.id}`, () => readAssetManifest(asset), null);
            if (manifest) {
                manifests[asset.id] = manifest;
            }
        }
    }
    const changes =
        selected && state.preferences.showChanges
            ? await read("changes", () => readWidgetChanges({ target: selected.target }), {
                  available: false,
                  files: [],
              })
            : null;
    // The window keeps the newest cards plus each card a notification names, so opening it can acknowledge it. A warm
    // session keeps fewer, and every card that waits for an answer; opening it brings the rest a moment later.
    const selectedCards = cards
        .filter((card) => !cardKeys || cardKeys.has(card.sessionKey))
        .sort((a, b) => a.at - b.at);
    const notified = new Set(
        notifications.sessions.flatMap((session) => [session.unreadItem?.id, session.pendingItem?.id])
    );
    const left = new Map<string, number>();
    sources.excerptRound?.();
    const visibleCards = selectedCards
        .reverse()
        .filter((card) => {
            const bucket = cardKeys ? card.sessionKey : "";
            const remaining = left.get(bucket) ?? (bucket === "" || bucket === selectedKey ? 100 : WARM_CARD_WINDOW);
            left.set(bucket, remaining - 1);
            return (
                remaining > 0 ||
                notified.has(card.id) ||
                cardWaits(card) ||
                (card.id === `decision:${decisionLookup?.id}` && card.sessionKey === selectedKey)
            );
        })
        .reverse()
        .map((card) => {
            const cited = citedRefs.get(card.id);
            const shown = withExcerpts({ card, cited, excerpts: sources.excerpts ?? widgetExcerpts });
            return withShownRefs(shown, cited?.cwd);
        });
    const activity =
        selectedId && sources.events
            ? await read(
                  "Decision activity",
                  () => sources.events!(decisions.filter((row) => row.sessionId === selectedId).map((row) => row.id)),
                  []
              )
            : [];

    if (imageBudget.deferred > 0) {
        logger.debug({ deferred: imageBudget.deferred }, "Widget card images left to the next snapshot");
        onImagesDeferred?.();
    }

    return {
        version: 1,
        state,
        ...inboxMetadata,
        ...(groupEntries ? { groupEntries } : {}),
        ...(rosterStatus ? { rosterLoading: rosterStatus.loading } : {}),
        activity,
        sessions: [...sessions.values()].sort(
            (a, b) => Number(b.status === "waiting") - Number(a.status === "waiting") || b.activityAt - a.activityAt
        ),
        cards: visibleCards,
        manifests,
        changes,
        errors,
        selectedKey: selectedKey ?? null,
        ...(decisionLookup &&
        !Array.isArray(decisionRead) &&
        (decisionRead.complete || decisionRead.missing === true) &&
        !errors.some((error) => error.startsWith("decisions:"))
            ? { decisionLookup: decisionLookup.token }
            : {}),
        ...(warmKeys.length > 0 ? { warmKeys } : {}),
    };
}

/**
 * A published decision card with the lines its refs cite. A card the window drops is never read for: a long decision
 * history cites files on every card, and a snapshot runs on each state change.
 */
function withExcerpts({
    card,
    cited,
    excerpts,
}: {
    card: WidgetCard;
    cited: { refs: InboxRef[]; cwd: string | undefined } | undefined;
    excerpts: (refs: readonly InboxRef[], cwd: string | undefined) => InboxRef[];
}): WidgetCard {
    if (!cited) {
        return card;
    }

    const refs = excerpts(cited.refs, cited.cwd);
    return refs.length > 0 ? { ...card, decision: { ...card.decision, refs } } : card;
}

/** A shown card's refs with their targets: only cards in the window pay for the file lookups and the link gate. */
function withShownRefs(card: WidgetCard, citedCwd: string | undefined): WidgetCard {
    if (card.refs.length === 0) {
        return card;
    }

    const context = { repoRoot: card.sourceContext?.repoRoot, cwd: card.sourceContext?.cwd ?? citedCwd };
    return { ...card, refs: shownRefs({ refs: card.refs, context }) };
}

/** The newest cards a warm session brings; those that wait for an answer come on top of these. */
export const WARM_CARD_WINDOW = 12;

/** A card that waits for the user: an open or drafted decision, a pending form (GenesisKit `WidgetCard.needsAnswer`). */
function cardWaits(card: WidgetCard): boolean {
    return (
        (card.kind === "decision" && (card.status === "open" || card.status === "drafted")) ||
        (card.kind === "dialog" && card.status === "waiting") ||
        (card.kind === "form" && card.status === "pending")
    );
}

/** The inbox sessions to keep warm: those waiting for an answer, then those with unread items, each newest first. */
export function warmInboxKeys({
    notifications,
    sessions,
    selectedKey,
    limit,
}: {
    notifications: WidgetInboxSummary;
    sessions: Map<string, WidgetSession>;
    selectedKey: string;
    limit: number;
}): string[] {
    return notifications.sessions
        .filter((entry) => entry.key !== selectedKey && entry.needsAnswer + entry.unread > 0 && sessions.has(entry.key))
        .sort(
            (a, b) => Number(b.needsAnswer > 0) - Number(a.needsAnswer > 0) || (b.latest?.at ?? 0) - (a.latest?.at ?? 0)
        )
        .slice(0, limit)
        .map((entry) => entry.key);
}
