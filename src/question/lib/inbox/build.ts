import { type CallerBrief, callerBrief } from "@genesiscz/utils/agent/identity/caller-record";
import { type OpenQuestion, openQuestionKey } from "@genesiscz/utils/agents/dialogs/types";
import { isTaskReport } from "@genesiscz/utils/ai/transcripts/prompt-parts";
import type { TranscriptTurn } from "@genesiscz/utils/ai/transcripts/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { looksLikeDump, whySentence } from "../decisions/delivery-text";
import { recommendedLetters, shownDecisionText, takesSeveral } from "../decisions/option-labels";
import { parseDecisionBlocks } from "../decisions/read";
import { findRefs } from "../decisions/reply-text";
import {
    type AnsweredVia,
    type DecisionDelivery,
    type DecisionRecord,
    decisionAskedIn,
    type HarvestedDecision,
    kindOf,
} from "../decisions/store";
import { type WidgetTask, widgetTask } from "../decisions/todo-view";
import type { AskForm } from "../pending/types";
import { INBOX_STALE_MS, inboxSessionFresh, waitsOnHuman } from "../waiting/set";
import { DEFAULT_INBOX_KINDS, type InboxKinds, inboxKind } from "./kinds";
import { EXTERNAL_SESSION_ID, externalMessageOrigin, type WidgetInboxGroup } from "./unread";

/**
 * The "Waiting for you" inbox: every session whose last reply asks a ❓ DECISION, every open or
 * drafted decision in the store, every structural question an agent still waits on (its own question
 * tool, a plan approval or a permission prompt, from the dialog records), and every pending question
 * form, grouped by session. Pure: the
 * loader (load.ts) gathers the inputs, the hub renders the result, `drafts.ts` and `answer.ts`
 * write back.
 */

export type InboxStatus =
    | "waiting"
    | "drafted"
    | "answered"
    | "sent"
    | "acknowledged"
    | "implemented"
    | "dismissed"
    | "superseded";

export interface InboxChoice {
    /** The option letter for a decision, the choice id for a form. */
    id: string;
    label: string;
    /** Why this option, when the reply says (a parenthetical, an indented line under it). */
    rationale: string | null;
    recommended: boolean;
}

export interface InboxRef {
    /** As written in the reply. */
    path: string;
    line: number | null;
    endLine: number | null;
    /** The file the path names (`locateRef` in excerpts.ts); null when it could not be located. */
    absolute: string | null;
    /** The real lines, read by the loader; null when the file could not be read. */
    excerpt: string | null;
    /** The 1-based line the excerpt starts at. */
    startLine: number | null;
    /** For syntax highlighting; null when the extension is unknown. */
    language: string | null;
    missing: boolean;
    /** The folders a relative path was looked up in (session folder, its checkout, the main checkout). */
    searched?: string[];
    /** Files the path matched by suffix: 1 when found, more when it is ambiguous, 0 when it is nowhere. */
    matches?: number;
    /** Where the reference was found: the context, an option (`option:a`), or the posted refs. */
    from: string;
}

export interface InboxDecision {
    kind: "decision";
    id: string;
    number: number;
    title: string | null;
    prompt: string;
    choices: InboxChoice[];
    recommended: string | null;
    /**
     * The user may pick any set of the options (`takesSeveral`): every surface shows check boxes, a click adds or
     * removes a letter, and one Send answers the set ("ac").
     */
    multiple: boolean;
    /**
     * The asking session for a reader outside it, when another agent's thread started that session ("Review of the
     * cache PR, a sub-agent of Overnight lead"; `decisionAskedIn`). Null for a session no other thread started.
     */
    askedIn: string | null;
    blocking: boolean;
    status: InboxStatus;
    /** The chosen letters once answered. */
    option: string | null;
    answer: string | null;
    /**
     * Who stored the answer: `inbox` (the user's send), `agent` (the agent recorded the user's chat answer) or
     * `automatic_heuristic` (the decision Stop hook read it from the chat). The decision log is the one place that
     * says a decision was answered in chat; every surface reads it from here.
     */
    answeredVia: AnsweredVia | null;
    /** The agent that stored the answer (`answeredBy` of the row): its harness, session and model; null when none did. */
    answeredBy: CallerBrief | null;
    /** `transcript`: read from the session's last reply only. `store`: a posted or harvested row. */
    /**
     * Where the item comes from: the last reply's `❓ DECISION` block, the decision log, or a dialog record (an
     * agent's own question tool, plan approval or permission prompt; `number` is 0, and `id` is the record's
     * `provider:sessionId:toolCallId`).
     */
    source: "transcript" | "store" | "dialog";
    at: string;
    /**
     * The reply text that leads to this decision (markdown): the findings for the first block, the lead-in for the rest.
     * Only that: a posted decision's reasoning is part of `proposal`, never its context.
     */
    context: string | null;
    /** Text under the options about this decision: a recommendation line, the why. */
    notes: string | null;
    /**
     * The agent's pick as the lightbulb line shows it: the posted proposal, then the posted reasoning (`decisionPick`).
     * `reasoning` stays on its own for the readers that name it apart (refs, the CLI).
     */
    proposal: string | null;
    reasoning: string | null;
    confidence: "high" | "medium" | "low" | null;
    excerpt: string | null;
    refs: InboxRef[];
    /** The user's unsent pick (letters) and note. */
    draftOption: string | null;
    draft: string | null;
    /** Where the last send took the answer: cmux pane, codex worker, resume, or queued (with why). */
    delivery: InboxDeliveryView | null;
    /**
     * The posted text's revision (1 until the agent re-posts it with `supersedes`). A pick sends it back as
     * `--expected-revision`, so a pick made on text the agent has since changed is refused, as in the widget.
     */
    revision: number;
    /**
     * Milliseconds since 1970 of the stored row's last change (a pick, a note or an answer, from any client). Absent
     * for a decision only the transcript shows. The hub's staging engine reads it: a row written after its own pick
     * landed is another client's answer, and that answer shows on the next load.
     */
    updatedAt?: number;
}

export interface InboxQuestion {
    itemId: string;
    prompt: string;
    choices: InboxChoice[];
    multiple: boolean;
    freeText: boolean;
    required: boolean;
    /** Whether this item accepts an `@file` tag. */
    fileTags: boolean;
    /** Whether this item accepts a pasted/attached image. */
    imagePaste: boolean;
}

export interface InboxForm {
    kind: "form";
    id: string;
    source: string | null;
    /** Resolved form cwd; `@file` tags and a Hub file browser both root here. */
    cwd: string;
    questions: InboxQuestion[];
    status: "waiting";
    at: string;
}

export interface InboxDialog {
    kind: "dialog";
    id: string;
    title: string;
    prompt: string;
    choices: InboxChoice[];
    status: "waiting";
    source: "dialog";
    at: string;
}

export interface InboxTodo {
    kind: "todo";
    id: string;
    number: number;
    title: string;
    at: string;
    status: InboxStatus;
    task: WidgetTask;
}
export interface InboxMessage {
    kind: "answer" | "message";
    id: string;
    title: string;
    at: string;
    status: "sent";
    count: number;
}
export type InboxItem = InboxDecision | InboxForm | InboxDialog | InboxTodo | InboxMessage;

/** A delivery as the inbox shows it: the stored record, plus the raw dump an old row kept, behind `raw`. */
export type InboxDeliveryView = DecisionDelivery & { raw?: string };

/**
 * Rows stored before the rework put the raw cmux error in `target` of a queued delivery (a JSON dump
 * next to a green check, 2026-09-24). They are read through the same sentence rules as a live send:
 * `error` is one sentence, `target` is dropped (it was never a place), the dump goes behind `raw`.
 */
export function inboxDelivery(delivery: DecisionDelivery | undefined): InboxDeliveryView | null {
    if (!delivery) {
        return null;
    }

    if (delivery.route !== "queued" || delivery.error || !delivery.target) {
        return delivery;
    }

    const { target, ...rest } = delivery;
    return { ...rest, error: whySentence(target), ...(looksLikeDump(target) ? { raw: target } : {}) };
}

/** The last reply of a session, when its decisions come from the transcript. */
export interface InboxReply {
    at: string | null;
    /** The whole assistant message, markdown. */
    markdown: string;
    /** The user prompt that led to it: the first line, and the whole text. */
    ask: string | null;
    askFull: string | null;
    /** 0-based position of the reply in the transcript; null when not known. */
    turnIndex: number | null;
}

export interface InboxSession {
    /**
     * The group's own id, unique in one inbox: a session's id, `form:<project path>` for forms no session posted, and
     * one id per external sender. Messages no session sent share the session id `EXTERNAL_SESSION_ID`, and their shown
     * origin (`project · sender`) can be the same text for two senders, so a list keys its rows by this, never by those.
     */
    groupId: string;
    /** Null for forms that no session posted. */
    sessionId: string | null;
    provider: string | null;
    title: string | null;
    project: string | null;
    cwd: string | null;
    branch: string | null;
    account: string | null;
    /** The account home the session runs under (`AgentSessionRow.sourceHome`); null when the list does not know it. */
    sourceHome: string | null;
    /** When the newest item was asked. */
    lastAt: string;
    /** Items still needing an answer (waiting or drafted). */
    waiting: number;
    /** Items with an unsent pick or note. */
    drafted: number;
    /** Answered decisions no send has delivered yet: they ride the session's next prompt. */
    queued: number;
    /**
     * Quiet for longer than `INBOX_STALE_MS`: neither an item nor the session moved in three days. Its items stay
     * listed and answerable; they stop counting as "waiting" in the badges, as in the widget.
     */
    stale: boolean;
    reply: InboxReply | null;
    items: InboxItem[];
}

/** The freshness rule lives in the waiting set (`../waiting/set.ts`); re-exported for the old import path. */
export { INBOX_STALE_MS, inboxSessionFresh };

/** The session fields the inbox shows; a subset of `AgentSessionRow`. */
export interface InboxSessionInfo {
    provider: string;
    sessionId: string;
    title: string | null;
    cwd: string;
    project: string | null;
    gitBranch?: string | null;
    account: string | null;
    sourceHome?: string;
    mtime: number;
}

/** What the last reply of a session asks, when no user turn came after it. */
export interface TranscriptScan {
    at: string | null;
    blocks: HarvestedDecision[];
    reply?: InboxReply;
}

const MARKER = /❓\s*\**\s*DECISION\s+\d+/;
const ASK_LINE_MAX = 200;

function firstLine(text: string): string {
    const line = text
        .split("\n")
        .map((part) => part.trim())
        .find((part) => part.length > 0);
    return line && line.length > ASK_LINE_MAX ? `${line.slice(0, ASK_LINE_MAX - 1)}…` : (line ?? "");
}

/**
 * The decisions the session is waiting on: the last text turn is the agent's, and it carries at
 * least one `❓ DECISION N` block. A user turn after it means the question was answered in chat.
 * `firstIndex` is the 0-based transcript position of `turns[0]`, so the reply's own index is known.
 */
export function scanTurns(turns: readonly TranscriptTurn[], firstIndex: number | null = null): TranscriptScan | null {
    for (let index = turns.length - 1; index >= 0; index--) {
        const turn = turns[index];

        if (!turn || turn.role === "system" || turn.text.trim().length === 0) {
            continue;
        }

        // A task result that arrived after the question does not answer it. A peer's message can:
        // a worker's decision is answered by its lead.
        if (turn.role === "user" && isTaskReport(turn.parts)) {
            continue;
        }

        if (turn.role === "user" || !MARKER.test(turn.text)) {
            return null;
        }

        const blocks = parseDecisionBlocks(turn.text);

        if (blocks.length === 0) {
            return null;
        }

        const asked = turns
            .slice(0, index)
            .reverse()
            .find(
                (earlier) => earlier.role === "user" && earlier.text.trim().length > 0 && !isTaskReport(earlier.parts)
            );

        return {
            at: turn.at,
            blocks,
            reply: {
                at: turn.at,
                markdown: turn.text,
                ask: asked ? firstLine(asked.text) : null,
                askFull: asked?.text.trim() ?? null,
                turnIndex: firstIndex === null ? null : firstIndex + index,
            },
        };
    }

    return null;
}

function letter(index: number): string {
    return String.fromCharCode(97 + index);
}

function choicesOf(
    options: readonly string[],
    rationales: readonly (string | null)[] | undefined,
    recommended: string | null
): InboxChoice[] {
    const picks = recommendedLetters(recommended);
    return options.map((label, index) => ({
        id: letter(index),
        label,
        rationale: rationales?.[index] ?? null,
        recommended: picks.has(letter(index)),
    }));
}

/** The references a decision's text names: its context, notes and options; each path once. */
function refsOf(
    parts: Array<{ text: string | null | undefined; from: string }>,
    posted: DecisionRecord["refs"] | undefined
): InboxRef[] {
    const refs: InboxRef[] = [];
    const seen = new Set<string>();
    const push = (ref: Omit<InboxRef, "absolute" | "excerpt" | "startLine" | "language" | "missing">) => {
        const key = `${ref.path}:${ref.line}`;

        if (seen.has(key)) {
            return;
        }

        seen.add(key);
        refs.push({ ...ref, absolute: null, excerpt: null, startLine: null, language: null, missing: false });
    };

    for (const ref of posted ?? []) {
        push({ path: ref.path, line: ref.line ?? null, endLine: ref.endLine ?? null, from: "posted" });
    }

    for (const part of parts) {
        for (const ref of findRefs(part.text ?? "")) {
            push({ path: ref.path, line: ref.line, endLine: ref.endLine, from: part.from });
        }
    }

    return refs;
}

function optionParts(options: readonly string[], rationales?: readonly (string | null)[]) {
    return options.map((label, index) => ({
        text: [label, rationales?.[index]].filter(Boolean).join("\n"),
        from: `option:${letter(index)}`,
    }));
}

const STATUS: Record<DecisionRecord["state"], InboxStatus> = {
    open: "waiting",
    drafted: "drafted",
    answered: "answered",
    sent: "sent",
    acknowledged: "acknowledged",
    implemented: "implemented",
    dismissed: "dismissed",
    superseded: "superseded",
};

function isOpen(status: InboxStatus): boolean {
    return status === "waiting" || status === "drafted";
}

function hasDraft(item: InboxDecision): boolean {
    return isOpen(item.status) && (Boolean(item.draftOption) || Boolean(item.draft?.trim()));
}

export function decisionItemId(sessionId: string, number: number): string {
    return `d_${number}_${sessionId}`;
}

/**
 * The agent's pick as a card shows it behind a lightbulb (the hub's card above the options, the widget's under the
 * recommended one by default): the posted proposal, then the reasoning. The reasoning says why the agent recommends its
 * option, so it belongs to the pick and never to Context, which is the reply text that leads to the decision. Posted
 * reasoning read as Context in the hub and the widget until 2026-11-01 ("One day is enough to notice anything missing"
 * under the Context label of decision 31).
 */
export function decisionPick(row: Pick<DecisionRecord, "proposal" | "reasoning">): string | null {
    const parts = [row.proposal, row.reasoning].map((part) => part?.trim()).filter((part): part is string => !!part);
    return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * A stored decision as the Inbox shows it: its context, notes, the agent's pick (`decisionPick`), confidence, the
 * options with their reasons, the delivery line and the `file:line` refs its text names (not read yet: `fillExcerpts`
 * in excerpts.ts reads them). The prompt and the options are `shownDecisionText`: a bare letter takes the words of its
 * line in the prompt, and lines that only repeat the buttons leave the prompt. The widget's decision cards take their
 * details from here too, so both surfaces show the same things.
 */
export function fromRecord(row: DecisionRecord): InboxDecision {
    const shown = shownDecisionText(row);
    const updatedAt = Date.parse(row.updatedTs);
    return {
        kind: "decision",
        id: row.id,
        number: row.number,
        title: row.title ?? null,
        prompt: shown.prompt,
        choices: choicesOf(shown.options, row.rationales, row.recommended ?? null),
        recommended: row.recommended ?? null,
        multiple: takesSeveral({ ...row, options: shown.options }),
        askedIn: decisionAskedIn(row),
        blocking: row.blocking === true,
        status: STATUS[row.state],
        option: row.option ?? null,
        answer: row.answer ?? null,
        answeredVia: row.answeredVia ?? null,
        answeredBy: row.answeredBy ? callerBrief(row.answeredBy) : null,
        source: "store",
        at: row.createdTs ?? row.updatedTs,
        context: row.context ?? null,
        notes: row.notes ?? null,
        proposal: decisionPick(row),
        reasoning: row.reasoning ?? null,
        confidence: row.confidence ?? null,
        excerpt: row.excerpt ?? null,
        refs: refsOf(
            [
                { text: row.context, from: "context" },
                { text: row.notes, from: "notes" },
                { text: row.reasoning, from: "reasoning" },
                { text: row.proposal, from: "proposal" },
                ...optionParts(shown.options, row.rationales),
            ],
            row.refs
        ),
        draftOption: row.draftOption || null,
        draft: row.draft || null,
        delivery: inboxDelivery(row.delivery),
        revision: row.revision ?? 1,
        ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
    };
}

const DIALOG_TITLES: Record<OpenQuestion["kind"], string> = {
    decision: "Question",
    plan: "Plan approval",
    permission: "Permission prompt",
};

/**
 * An open dialog record as a non-answerable inbox item under its own key. The agent asked through its harness,
 * not with a numbered decision; the session itself handles the answer.
 */
export function fromDialog(question: OpenQuestion): InboxDialog {
    return {
        kind: "dialog",
        id: openQuestionKey(question),
        title: DIALOG_TITLES[question.kind],
        prompt: question.question || DIALOG_TITLES[question.kind],
        choices: choicesOf(question.options ?? [], undefined, null),
        status: "waiting",
        source: "dialog",
        at: question.askedAt,
    };
}

function fromBlock(sessionId: string, block: HarvestedDecision, at: string): InboxDecision {
    const shown = shownDecisionText(block);
    return {
        kind: "decision",
        id: decisionItemId(sessionId, block.number),
        number: block.number,
        title: block.title ?? null,
        prompt: shown.prompt,
        choices: choicesOf(shown.options, block.rationales, block.recommended ?? null),
        recommended: block.recommended ?? null,
        multiple: takesSeveral({
            recommended: block.recommended,
            prompt: [block.prompt, block.notes].filter(Boolean).join("\n"),
            options: block.options,
        }),
        askedIn: null,
        blocking: false,
        status: "waiting",
        option: null,
        answer: null,
        answeredVia: null,
        answeredBy: null,
        source: "transcript",
        at,
        context: block.context ?? null,
        notes: block.notes ?? null,
        proposal: null,
        reasoning: null,
        confidence: null,
        excerpt: null,
        refs: refsOf(
            [
                { text: block.context, from: "context" },
                { text: block.notes, from: "notes" },
                ...optionParts(shown.options, block.rationales),
            ],
            undefined
        ),
        draftOption: null,
        draft: null,
        delivery: null,
        revision: 1,
    };
}

/**
 * A stored row for a decision the transcript still shows, with the reply's text merged in: the
 * store keeps the answer state, the transcript keeps the freshest context. A harvested row of an
 * older parser has no context; the reply fills it.
 */
function merged(row: DecisionRecord, block: HarvestedDecision): InboxDecision {
    const item = fromRecord(row);
    const fresh = fromBlock(row.sessionId, block, item.at);

    return {
        ...item,
        context: item.context ?? fresh.context,
        notes: item.notes ?? fresh.notes,
        recommended: item.recommended ?? fresh.recommended,
        multiple: item.multiple || fresh.multiple,
        choices: item.choices.map((choice, index) => ({
            ...choice,
            rationale: choice.rationale ?? fresh.choices[index]?.rationale ?? null,
            recommended:
                choice.recommended || (item.recommended === null && fresh.choices[index]?.recommended === true),
        })),
        refs: item.refs.length > 0 ? item.refs : fresh.refs,
    };
}

/** A pending ask form as an inbox item. */
export function inboxForm(form: AskForm): InboxForm {
    return {
        kind: "form",
        id: form.id,
        source: form.source ?? null,
        cwd: form.cwd,
        questions: form.items.map((item) => ({
            itemId: item.id,
            prompt: item.promptMarkdown,
            choices: (item.choices ?? []).map((choice) => ({
                id: choice.id,
                label: choice.label,
                rationale: null,
                recommended: false,
            })),
            multiple: item.allowMultiple === true,
            freeText: item.allowFreeText !== false,
            required: item.required !== false,
            fileTags: item.allowFileTags === true,
            imagePaste: item.allowImagePaste === true,
        })),
        status: "waiting",
        at: new Date(form.createdAt).toISOString(),
    };
}

export interface BuildInboxInput {
    kinds?: InboxKinds;
    unread?: readonly WidgetInboxGroup[];
    sessions: readonly InboxSessionInfo[];
    /** Transcript scans by session id; a session without an entry asks nothing in its last reply. */
    scans: ReadonlyMap<string, TranscriptScan>;
    rows: readonly DecisionRecord[];
    /**
     * Every decision row, when `rows` is only a window of them: a block a recent reply repeats takes its stored state
     * from here, so an old dismissed or answered decision does not come back as new. Defaults to `rows`.
     */
    storedRows?: readonly DecisionRecord[];
    forms: readonly AskForm[];
    /** The open dialog records of the listed sessions (`~/.genesis-tools/agents/dialogs/`); a closed one is skipped. */
    dialogs?: readonly OpenQuestion[];
    /** The clock items age against (`stale`); tests pass a fixed one. */
    now?: number;
    /**
     * Only items asked at or after this time (ms), and only the sessions that still have one: `question inbox --hours
     * 20m` from the CLI. Unset for the widget and the hub, which list everything still waiting.
     */
    itemsSince?: number;
}

interface Group {
    key: string;
    sessionId: string | null;
    info: Partial<Omit<InboxSession, "items" | "waiting" | "drafted" | "queued" | "lastAt" | "reply" | "stale">>;
    /** When the session last wrote its transcript (epoch ms); 0 for a form no session posted. */
    activityAt: number;
    reply: InboxReply | null;
    items: InboxItem[];
}

/**
 * One entry per session with something waiting. A decision the store knows wins over the same
 * number read from the transcript (it carries the answer state). An answered or sent decision
 * stays listed only while the transcript still ends on it, so the row shows the delivery until
 * the agent replies. A dismissed decision is never listed. Sessions are ordered newest first; the
 * hub re-sorts on the user's choice.
 */
export function buildInbox({
    sessions,
    scans,
    rows,
    storedRows = rows,
    forms,
    kinds = DEFAULT_INBOX_KINDS,
    unread = [],
    dialogs = [],
    now = Date.now(),
    itemsSince,
}: BuildInboxInput): InboxSession[] {
    const known = new Map(sessions.map((session) => [session.sessionId, session]));
    const groups = new Map<string, Group>();

    const group = (key: string, sessionId: string | null): Group => {
        let found = groups.get(key);

        if (!found) {
            const info = sessionId ? known.get(sessionId) : undefined;
            found = {
                key,
                sessionId,
                info: info
                    ? {
                          provider: info.provider,
                          title: info.title,
                          project: info.project,
                          cwd: info.cwd || null,
                          branch: info.gitBranch ?? null,
                          account: info.account,
                          sourceHome: info.sourceHome ?? null,
                      }
                    : {},
                activityAt: info?.mtime ?? 0,
                reply: null,
                items: [],
            };
            groups.set(key, found);
        }

        return found;
    };

    const decisions = rows.filter((row) => kindOf(row) === "decision");
    const everyDecision = storedRows.filter((row) => kindOf(row) === "decision");
    const stored = new Map(everyDecision.map((row) => [decisionItemId(row.sessionId, row.number), row]));
    /** Open rows the waiting set does not count: addressed to an agent, or a send that ended uncertain. */
    const notWaiting = new Set(
        everyDecision.filter((row) => isOpen(STATUS[row.state]) && !waitsOnHuman(row)).map((row) => row.id)
    );

    for (const [sessionId, scan] of scans) {
        const at = scan.at ?? new Date(known.get(sessionId)?.mtime ?? 0).toISOString();
        const target = group(sessionId, sessionId);
        target.reply = scan.reply ?? null;

        for (const block of scan.blocks) {
            const row = stored.get(decisionItemId(sessionId, block.number));

            if (row?.state === "dismissed") {
                continue;
            }

            target.items.push(row ? merged(row, block) : fromBlock(sessionId, block, at));
        }
    }

    for (const row of decisions) {
        const item = fromRecord(row);
        const target = group(row.sessionId, row.sessionId);

        if (!isOpen(item.status) || target.items.some((existing) => existing.id === item.id)) {
            continue;
        }

        target.items.push(item);
        target.info.provider ??= row.provider ?? null;
        target.info.title ??= row.sessionTitle ?? null;
        target.info.cwd ??= row.cwd ?? null;
        target.info.project ??= row.project ?? null;
        target.info.branch ??= row.branch ?? null;
    }

    for (const row of rows) {
        if (kindOf(row) !== "todo" || (row.state !== "open" && row.state !== "acknowledged")) {
            continue;
        }
        const target = group(row.sessionId, row.sessionId);
        target.info.provider ??= row.provider ?? null;
        target.info.title ??= row.sessionTitle ?? null;
        target.info.project ??= row.project ?? null;
        target.info.cwd ??= row.cwd ?? null;
        const task = widgetTask(row);
        target.items.push({
            kind: "todo",
            id: row.id,
            number: row.number,
            title: task.title,
            task,
            status: STATUS[row.state],
            at: row.createdTs ?? row.updatedTs,
        });
    }
    for (const entry of unread) {
        const kind = entry.itemTag === "message" ? "message" : "answer";
        // Messages no session sent share one session id; each sender keeps its own group, named by its origin, so
        // one sender's metadata never heads another's messages (the widget splits them the same way).
        const external = kind === "message" && entry.sessionId === EXTERNAL_SESSION_ID;
        const origin = external ? externalMessageOrigin(entry.project, entry.sender) : null;
        // The key holds the project and the sender apart (a JSON pair), since their joined origin text can collide.
        const key = external
            ? `${EXTERNAL_SESSION_ID}:${SafeJSON.stringify([entry.project, entry.sender ?? null])}`
            : null;
        const target = group(key ?? entry.sessionId, entry.sessionId);
        target.info.provider ??= entry.provider;
        target.info.title ??= origin ?? entry.title;
        target.info.cwd ??= entry.cwd;
        target.info.project ??= entry.project;
        target.items.push({
            kind,
            id: `${kind}:${entry.id}`,
            title: entry.itemTitle || kind,
            at: new Date(entry.at).toISOString(),
            status: "sent",
            count: entry.count,
        });
    }

    for (const question of dialogs) {
        if (question.closedAt !== undefined) {
            continue;
        }

        const item = fromDialog(question);
        const target = group(question.sessionId, question.sessionId);

        if (target.items.some((existing) => existing.id === item.id)) {
            continue;
        }

        target.items.push(item);
        target.info.provider ??= question.provider;
    }

    for (const form of forms) {
        if (form.status !== "pending") {
            continue;
        }

        const sessionId = form.sessionHint ?? null;
        const target = group(sessionId ?? `form:${form.projectPath}`, sessionId);
        target.items.push(inboxForm(form));
        target.info.cwd ??= form.cwd || form.projectPath;
        target.info.project ??= form.projectPath.split("/").filter(Boolean).pop() ?? null;
    }

    const result: InboxSession[] = [];

    for (const entry of groups.values()) {
        const policy = (item: InboxItem) =>
            inboxKind(kinds, item.kind, item.kind === "todo" ? item.task.owner : undefined);
        entry.items = entry.items.filter(
            (item) => policy(item).show && (itemsSince === undefined || (Date.parse(item.at) || 0) >= itemsSince)
        );
        if (entry.items.length === 0) {
            continue;
        }

        entry.items.sort((a, b) => a.at.localeCompare(b.at));
        const lastAt = entry.items.reduce((latest, item) => (item.at > latest ? item.at : latest), "");
        result.push({
            groupId: entry.key,
            sessionId: entry.sessionId,
            provider: entry.info.provider ?? null,
            title: entry.info.title ?? null,
            project: entry.info.project ?? null,
            cwd: entry.info.cwd ?? null,
            branch: entry.info.branch ?? null,
            account: entry.info.account ?? null,
            sourceHome: entry.info.sourceHome ?? null,
            lastAt,
            waiting: entry.items.reduce((count, item) => {
                if (!policy(item).countInBadge) {
                    return count;
                }
                if (item.kind === "message" || item.kind === "answer") {
                    return count + item.count;
                }
                return count + Number(item.kind === "todo" || (isOpen(item.status) && !notWaiting.has(item.id)));
            }, 0),
            drafted: entry.items.filter((item) => item.kind === "decision" && hasDraft(item)).length,
            queued: entry.items.filter((item) => item.kind === "decision" && item.status === "answered").length,
            stale: !inboxSessionFresh({ activityAt: entry.activityAt, newestAskAt: Date.parse(lastAt) || 0, now }),
            reply: entry.reply,
            items: entry.items,
        });
    }

    return result.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

/**
 * Every decision of one session, in every state, for the hub's Decisions pane: the stored rows,
 * plus the blocks of the last reply that the store does not have yet. Numbered order.
 */
export function sessionDecisions({
    sessionId,
    rows,
    scan,
}: {
    sessionId: string;
    rows: readonly DecisionRecord[];
    scan: TranscriptScan | null;
}): InboxDecision[] {
    const blocks = new Map((scan?.blocks ?? []).map((block) => [block.number, block]));
    const stored = rows
        .filter((row) => row.sessionId === sessionId && kindOf(row) === "decision")
        .map((row) => {
            const block = blocks.get(row.number);
            return block ? merged(row, block) : fromRecord(row);
        });
    const numbers = new Set(stored.map((item) => item.number));
    const fresh = [...blocks.values()]
        .filter((block) => !numbers.has(block.number))
        .map((block) => fromBlock(sessionId, block, scan?.at ?? new Date().toISOString()));

    return [...stored, ...fresh].sort((a, b) => a.number - b.number);
}
