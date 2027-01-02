import { statSync } from "node:fs";
import type { AgentNode, AgentParent } from "@app/hub/lib/agents/types";
import { shownDecisionText } from "@app/question/lib/decisions/option-labels";
import { decisionFiles } from "@app/question/lib/decisions/paths";
import { type DecisionRecord, kindOf, readDecisions } from "@app/question/lib/decisions/store";
import { waitsOnHuman } from "@app/question/lib/waiting/set";
import type { AccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { LIVE_STALL_MS, readTurnState, type TurnSnapshot } from "@genesiscz/utils/ai/transcripts/turn-state";
import { logger } from "@genesiscz/utils/logger";
import type { AgentSessionRow } from "../agent-session-rows";
import { registryDialog, registryIdle } from "./dialog";
import type { WatchSource } from "./source";
import type {
    WatchAgentView,
    WatchDecisionOutcome,
    WatchDecisionView,
    WatchSessionState,
    WatchSessionView,
} from "./types";

const log = logger.child({ component: "ai:sessions-watch" });

export interface SelectOptions {
    /** A session is in when its newest record of any kind is this recent, or when its process still runs. */
    sinceMs: number;
    now: number;
    providers?: readonly AccountProviderAlias[];
    /** Host kinds to leave out (`t3`). A session no app hosts has no kind and is never left out by this. */
    excludeHosts?: readonly string[];
    /** Only these host kinds; `none` names a session no app hosts (a terminal, cmux, an IDE). */
    includeHosts?: readonly string[];
    excludeSessions?: readonly string[];
}

export interface SelectedSession {
    row: AgentSessionRow;
    parent: AgentParent | undefined;
}

/**
 * Whether the session's process runs. Two readers answer: Claude's process registry (`row.alive`, null for other
 * providers) and the hub's process scan (`parent.open`). One yes is enough: on 2026-12-29 the scan missed 4 of 16
 * running sessions, and the watch called a working session closed.
 */
export function isRunning({ row, parent }: SelectedSession): boolean {
    return row.alive === true || parent?.open === true;
}

function startsWithAny(id: string, prefixes: readonly string[]): boolean {
    return prefixes.some((prefix) => prefix.length >= 6 && id.startsWith(prefix));
}

/**
 * The sessions to show. The window applies to the newest record of any kind (a tool result counts), never to the last
 * agent message alone, and a session whose process still runs is in whatever its age.
 */
export function selectSessions(source: WatchSource, options: SelectOptions): SelectedSession[] {
    const parents = new Map(source.tree.parents.map((parent) => [parent.sessionId, parent]));
    const cutoff = options.now - options.sinceMs;

    return source.rows
        .filter((row) => !row.archived && row.filePath)
        .filter((row) => !options.providers || options.providers.includes(row.provider))
        .filter((row) => {
            const host = row.host?.kind ?? null;

            if (host && options.excludeHosts?.includes(host)) {
                return false;
            }

            return !options.includeHosts || options.includeHosts.includes(host ?? "none");
        })
        .filter((row) => !startsWithAny(row.sessionId, options.excludeSessions ?? []))
        .map((row) => ({ row, parent: parents.get(row.sessionId) }))
        .filter((selected) => selected.row.mtime >= cutoff || isRunning(selected))
        .sort((a, b) => b.row.mtime - a.row.mtime);
}

/** Least recently used first (each use moves an entry to the end), so a session that left the window drops out. */
const turnCache = new Map<string, { mtime: number; size: number; readAt: number; snapshot: TurnSnapshot | null }>();
/** An unchanged file is read again after this, so a turn that went quiet can turn into "stalled". */
const TURN_REREAD_MS = 30_000;
/** Transcripts whose turn state is kept: far above the sessions one watch shows at a time. */
const TURN_CACHE_MAX = 256;

/** The turn state of a transcript, read again only when the file changed or the last read is 30 s old. */
export function turnStateOf({
    provider,
    filePath,
    now,
}: {
    provider: AccountProviderAlias;
    filePath: string;
    now: number;
}): TurnSnapshot | null {
    let stat: { mtimeMs: number; size: number };
    try {
        stat = statSync(filePath);
    } catch (err) {
        log.debug({ err, filePath }, "transcript gone");
        return null;
    }

    const cached = turnCache.get(filePath);
    if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size && now - cached.readAt < TURN_REREAD_MS) {
        turnCache.delete(filePath);
        turnCache.set(filePath, cached);
        return cached.snapshot;
    }

    const snapshot = readTurnState(provider, filePath, { now, stallTimeoutMs: LIVE_STALL_MS });
    turnCache.delete(filePath);
    turnCache.set(filePath, { mtime: stat.mtimeMs, size: stat.size, readAt: now, snapshot });

    for (const oldest of turnCache.keys()) {
        if (turnCache.size <= TURN_CACHE_MAX) {
            break;
        }

        turnCache.delete(oldest);
    }

    return snapshot;
}

function stateOf(snapshot: TurnSnapshot | null): WatchSessionState {
    if (!snapshot) {
        return "unknown";
    }

    if (snapshot.asksQuestion) {
        return snapshot.questionCall?.kind === "permission" ? "permission" : "question";
    }

    // AWAITING-INPUT is also a turn that ended and sits at the prompt: only a question tool makes it a question.
    if (snapshot.turnEnded || snapshot.state === "FINISHED" || snapshot.state === "AWAITING-INPUT") {
        return "waiting-for-you";
    }

    return snapshot.state === "STALLED" ? "stalled" : "working";
}

/** A turn needs its process: with none, a running or stalled turn was cut off (observed: a session at its usage limit kept reading "stalled" after its pane closed). */
export function withProcess(state: WatchSessionState, live: boolean): WatchSessionState {
    return !live && (state === "working" || state === "stalled") ? "closed" : state;
}

function agentViews(nodes: readonly AgentNode[]): WatchAgentView[] {
    return nodes.flatMap((node) => [
        {
            id: node.id,
            name: node.name,
            description: node.description,
            agentType: node.agentType,
            model: node.model,
            status: node.status,
            startedAt: node.startedAt,
            lastAt: node.lastAt,
            filePath: node.filePath,
            provider: node.harness,
        },
        ...agentViews(node.children),
    ]);
}

export function sessionView({
    selected,
    decisions,
    now,
}: {
    selected: SelectedSession;
    decisions: ReadonlyMap<string, WatchDecisionView[]>;
    now: number;
}): WatchSessionView {
    const { row, parent } = selected;
    const snapshot = turnStateOf({ provider: row.provider, filePath: row.filePath, now });
    const live = isRunning(selected);
    const fromTranscript = withProcess(stateOf(snapshot), live);
    // A permission prompt shows in the transcript only as a tool call with no result ("working", then "stalled");
    // Claude Code's registry names it at once.
    const waitsOn =
        live && (fromTranscript === "working" || fromTranscript === "stalled")
            ? registryDialog(row.sessionId, now)
            : null;
    const cutOff =
        !waitsOn &&
        live &&
        (fromTranscript === "working" || fromTranscript === "stalled") &&
        registryIdle(row.sessionId, now) === true;
    const state: WatchSessionState = waitsOn
        ? waitsOn.kind === "permission"
            ? "permission"
            : "question"
        : cutOff
          ? "idle"
          : fromTranscript;
    const asking = state === "question" || state === "permission";
    const registryKey = waitsOn ? `registry:${waitsOn.kind}:${snapshot?.lastEventAt ?? row.mtime}` : null;

    return {
        sessionId: row.sessionId,
        provider: row.provider,
        title: row.title,
        project: row.project,
        branch: row.gitBranch ?? null,
        account: row.account,
        cwd: row.cwd,
        filePath: row.filePath,
        host: row.host?.kind ?? null,
        live,
        // A file can be touched without a new record (its mtime moved two hours after its last record on 2026-12-10).
        lastAt: snapshot?.lastEventAt ?? row.mtime,
        turnStartedAt: snapshot?.turnStartedAt ?? null,
        state,
        lastText: snapshot?.lastText ?? "",
        question: waitsOn ? null : asking ? (snapshot?.question ?? null) : null,
        questionKey: registryKey ?? (asking ? (snapshot?.questionCall?.callId ?? snapshot?.question ?? state) : null),
        decisions: decisions.get(row.sessionId) ?? [],
        agents: agentViews(parent?.children ?? []),
    };
}

/** The last message of a sub-agent, for its end event. */
export function agentLastText(agent: WatchAgentView, now: number): string {
    if (!agent.filePath) {
        return "";
    }

    return turnStateOf({ provider: agent.provider, filePath: agent.filePath, now })?.lastText ?? "";
}

interface DecisionCache {
    file: string;
    mtime: number;
    size: number;
    bySession: Map<string, WatchDecisionView[]>;
    /** Every decision of the log by id, so one that stopped waiting can say how. */
    byId: Map<string, { decision: WatchDecisionView; outcome: WatchDecisionOutcome }>;
}

let decisionCache: DecisionCache | undefined;

function decisionView(row: DecisionRecord): WatchDecisionView {
    const shown = shownDecisionText({ prompt: row.prompt, options: row.options, type: kindOf(row) });
    return {
        id: row.id,
        number: row.number,
        title: row.title ?? null,
        recommended: row.recommended ?? null,
        options: shown.options,
    };
}

/** The decision log, read again only when it changed. */
function readDecisionCache(file: string): DecisionCache | undefined {
    let stat: { mtimeMs: number; size: number };
    try {
        stat = statSync(file);
    } catch (err) {
        log.debug({ err, file }, "no decision log");
        return undefined;
    }

    if (
        decisionCache &&
        decisionCache.file === file &&
        decisionCache.mtime === stat.mtimeMs &&
        decisionCache.size === stat.size
    ) {
        return decisionCache;
    }

    const bySession = new Map<string, WatchDecisionView[]>();
    const byId: DecisionCache["byId"] = new Map();
    for (const row of readDecisions(file)) {
        if (kindOf(row) !== "decision") {
            continue;
        }

        const decision = decisionView(row);
        byId.set(row.id, {
            decision,
            outcome: {
                state: row.state,
                option: row.option ?? null,
                answer: row.answer ?? null,
                via: row.answeredVia ?? null,
            },
        });

        if (!waitsOnHuman(row)) {
            continue;
        }

        const list = bySession.get(row.sessionId) ?? [];
        list.push(decision);
        bySession.set(row.sessionId, list);
    }

    decisionCache = { file, mtime: stat.mtimeMs, size: stat.size, bySession, byId };
    return decisionCache;
}

/** A decision of the log by id, with how it stands now; undefined for an id the log does not hold. */
export function decisionOutcome(
    id: string,
    file = decisionFiles().file
): { decision: WatchDecisionView; outcome: WatchDecisionOutcome } | undefined {
    return readDecisionCache(file)?.byId.get(id);
}

/** The decisions that wait for the human, by session; read again only when the decision log changed. */
export function openDecisionsBySession(file = decisionFiles().file): Map<string, WatchDecisionView[]> {
    return readDecisionCache(file)?.bySession ?? new Map();
}

export interface ActiveSessionsOptions extends Omit<SelectOptions, "now"> {
    now?: number;
    source: WatchSource;
}

/**
 * The selected sessions with their state, last reply, open decisions and sub-agents. The file's mtime only picks the
 * candidates (`selectSessions`); the time of the newest record decides, because a file can be touched without a new
 * record (one session's file moved two hours after its last record on 2026-12-10). A live process keeps a session in.
 */
export function activeSessions({ source, now = Date.now(), ...options }: ActiveSessionsOptions): WatchSessionView[] {
    const decisions = openDecisionsBySession();
    const cutoff = now - options.sinceMs;
    return selectSessions(source, { ...options, now })
        .map((selected) => sessionView({ selected, decisions, now }))
        .filter((view) => view.live || view.lastAt >= cutoff);
}

/**
 * The sessions of `sessionIds` whose process ended, whatever their age: a session an old transcript kept in only while
 * its process ran leaves the window with that process, and the watch still tells its end. Only a session the roster
 * lists, that passes the filters and that no process holds now counts: one the roster lost is no proof of an exit.
 */
export function closedSessions({
    source,
    now = Date.now(),
    sessionIds,
    ...options
}: ActiveSessionsOptions & { sessionIds: readonly string[] }): WatchSessionView[] {
    if (sessionIds.length === 0) {
        return [];
    }

    const wanted = new Set(sessionIds);
    const decisions = openDecisionsBySession();
    return (
        selectSessions(source, { ...options, sinceMs: Number.POSITIVE_INFINITY, now })
            // Only an entry the roster holds and marks not open proves the exit: a missing entry proves nothing.
            .filter(
                (selected) =>
                    wanted.has(selected.row.sessionId) && selected.parent?.open === false && !isRunning(selected)
            )
            .map((selected) => sessionView({ selected, decisions, now }))
    );
}
