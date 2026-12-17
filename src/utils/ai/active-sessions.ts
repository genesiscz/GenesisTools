import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import type { AgentSessionAdapter } from "@genesiscz/utils/agent-sessions/types";
import { type ActiveAgentProcess, listActiveAgentProcesses } from "@genesiscz/utils/ai/active-processes";
import type { AccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { readSessionCmuxRecords, type SessionCmuxRefs } from "@genesiscz/utils/cmux/session-refs";
import { cmuxDidNotAnswer, cmuxTreeFromJson, type ParsedCmuxTree, readCmuxTree } from "@genesiscz/utils/cmux/tree-read";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { truncateText } from "@genesiscz/utils/string";

/**
 * `tools <agent> who` for every coding agent: live processes, the account each bills, the session each runs, the
 * cmux tab it shows in, and (where the agent's plugin can read it) the session's name and last message.
 *
 * What differs per agent is an {@link AgentWhoSource}, declared beside the agent's own code (its process
 * classifier, how its argv names a resumed session, its transcript reader). Everything else here is shared: the
 * process scan, the cmux join by surface UUID, and the session assignment. A DIAGNOSTIC: it reads the process
 * table, cmux and the transcripts, and writes nothing.
 */

/** A live session's name and transcript clock, as the agent's plugin reads them. */
export interface AgentSessionFacts {
    sessionId: string;
    cwd: string | null;
    title?: string | null;
    /** The transcript, for `tail`. */
    filePath?: string;
    /** Eligible for cwd inference: recent and from a catalog known not to be truncated. Default true. */
    active?: boolean;
    /** When the transcript was last written (epoch ms): the last-turn clock where no `tail` reads one. */
    mtimeMs?: number;
}

export interface AgentSessionTail {
    lastUserMessage: string | null;
    lastActivityAt: number | null;
}

/** What one coding agent contributes to `who`. */
export interface AgentWhoSource {
    alias: AccountProviderAlias;
    /** The process kind, or null when this `ps` line is not this agent. */
    classify(args: string): string | null;
    /** Kinds that are machinery rather than billable sessions; hidden unless `--all`. */
    helperKinds?: readonly string[];
    /** Kinds that each hold one session, for the "open twice" count. Default: `tui` only. */
    sessionKinds?: readonly string[];
    /** A helper decided from the whole table (Claude: a launcher whose claude child is listed). */
    isHelper?(process: Omit<ActiveAgentProcess, "args">, all: readonly Omit<ActiveAgentProcess, "args">[]): boolean;
    /** The session id the process names on its own argv (`--resume <id>`, `-r <id>`, `resume <id>`), or null. */
    resumeIdFromArgs?(args: string): string | null;
    /** The explicitly selected launch model, when the agent exposes one. */
    modelFromArgs?(args: string): string | null;
    /** Known sessions with their folder and name; those marked `active` take part in the cwd rung. */
    activeSessions?(): Promise<AgentSessionFacts[]>;
    /** The last user message and the last activity of one session. */
    tail?(session: AgentSessionFacts): Promise<AgentSessionTail>;
}

/** How long after its last write a session still counts as live for the cwd rung. */
const ACTIVE_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * The longest `lastUserMessage` `who` reports, in characters; a longer one is cut and ends in "...". Measured on
 * 2026-12-17 over 26 live Claude sessions: the typed prompts were 14 to 480 characters long, while a pasted log or a
 * transcript can be any size (10 rows then held a compaction summary of 11,000 to 24,000 characters, and
 * `who --json` was 166 KB). 1,000 keeps every typed prompt measured whole for a script that matches on it and bounds
 * the JSON at about 1 KB per session. The table shows the first 38 characters either way.
 */
export const LAST_USER_MESSAGE_MAX_CHARS = 1_000;

/**
 * An agent's sessions from its history adapter (the shared index, read only): each name, folder and transcript
 * clock. The default `activeSessions` for an agent whose plugin has no richer reader.
 */
export async function sessionsFromAdapter(
    adapter: Pick<AgentSessionAdapter, "list" | "listCached">,
    now: number = Date.now()
): Promise<AgentSessionFacts[]> {
    const filters = { all: true, since: new Date(now - 7 * 24 * 60 * 60 * 1000), limit: 500 };
    const sessions = (await adapter.listCached?.(filters)) ?? (await adapter.list(filters));
    // A full page may omit a second active session in the same cwd; only stronger evidence can name its rows.
    const complete = sessions.length < filters.limit;

    return sessions.map((session) => ({
        sessionId: session.sessionId,
        cwd: session.cwd || null,
        title: session.title || null,
        filePath: session.filePath,
        mtimeMs: session.mtime.getTime(),
        active: complete && now - session.mtime.getTime() < ACTIVE_WINDOW_MS,
    }));
}

export interface ActiveAgentSession extends Omit<ActiveAgentProcess, "args"> {
    resumeId: string | null;
    /**
     * The model the session's newest turn ran, from its transcript (`NativeSessionReader.currentModel`, a bounded
     * tail read), so a `/model` switch shows; the launch model when the transcript names none or is not read.
     */
    model: string | null;
    /**
     * The model the process was launched with (`--model`). A `/model` switch inside the session does not change it,
     * and it keeps a suffix the transcript drops (`[1m]`).
     */
    launchModel: string | null;
    /** Resolved session id, or null when it cannot be told without guessing. */
    sessionId: string | null;
    /** How many active sessions were candidates (for the "? (n)" cell). */
    sessionCandidates: number;
    sessionSource: SessionIdSource;
    /** The cmux surface (tab) this process runs in, by tty: its UUID, and its `surface:N` for display. */
    surfaceId: string | null;
    surfaceRef: string | null;
    /** How many live processes resolved to the same session (two panes on one session). */
    sessionInstances: number;
    sessionTitle: string | null;
    /** What the user last typed, at most {@link LAST_USER_MESSAGE_MAX_CHARS} characters. */
    lastUserMessage: string | null;
    lastActivityAt: number | null;
}

export type SessionIdSource = "resume-arg" | "hook-tty" | "cwd-unique" | "none";

export interface SessionIdAssignment {
    sessionId: string | null;
    candidates: number;
    source: SessionIdSource;
}

/** The live terminal surfaces, from the one cmux tree read (`tree-read.ts`): tty by surface UUID, and each one's ref. */
export interface CmuxSurfaceTtys {
    /** Surface UUID (lower case) → tty. The journal records the UUID; a ref is renumbered at each relaunch. */
    ttyBySurfaceId: Map<string, string>;
    /** Surface UUID (lower case) → `surface:N`, for display. */
    refBySurfaceId: Map<string, string>;
}

/**
 * The link the hook journal is missing: it records which cmux SURFACE a session runs on, but a
 * surface means nothing to `ps`. The tty is the shared key.
 */
export function cmuxSurfaceTtys(tree: ParsedCmuxTree): CmuxSurfaceTtys {
    const ttyBySurfaceId = new Map<string, string>();
    const refBySurfaceId = new Map<string, string>();

    for (const window of tree.windows) {
        for (const workspace of window.workspaces) {
            for (const pane of workspace.panes) {
                for (const { id, ref, tty } of pane.surfaces ?? []) {
                    if (id === null || !tty) {
                        continue;
                    }

                    ttyBySurfaceId.set(id.toLowerCase(), tty);

                    if (ref !== null) {
                        refBySurfaceId.set(id.toLowerCase(), ref);
                    }
                }
            }
        }
    }

    return { ttyBySurfaceId, refBySurfaceId };
}

/** `cmuxSurfaceTtys` over the stdout of `cmux --json --id-format both tree --all`; a fixture's way in. */
export function parseCmuxTreeTtys(json: string): CmuxSurfaceTtys {
    return cmuxSurfaceTtys(cmuxTreeFromJson(SafeJSON.parse(json, { strict: true })) ?? { caller: null, windows: [] });
}

/**
 * The cmux tree read failed, so it is unknown which agent sessions run in a tab. Not the same as "none runs": a
 * guard that refuses a second copy of a running session must not let this through as an empty list.
 */
export class CmuxDidNotAnswerError extends Error {
    constructor(readonly detail: string) {
        super(`cmux did not answer, so it is unknown which sessions run in a cmux tab: ${detail}`);
        this.name = "CmuxDidNotAnswerError";
    }
}

export interface SessionHint {
    sessionId: string;
    tty: string;
    cwd: string | null;
    /** When the journal line behind this hint was written (epoch ms). */
    at?: number;
}

/**
 * Tab → the session it runs now, by joining the hook journal to the live cmux surfaces by surface UUID.
 *
 * A tab runs the session of its NEWEST line. Only the tab's interactive occupant writes lines (the hook's `ownsTab`),
 * and a `/resume` inside a running TUI writes the resumed session's line into the same tab. Reading the newest line
 * per SESSION instead left the session the tab started with on the tab forever (2026-11-03: a fresh session with no
 * transcript stood for the tab that ran "mac-bottleneck", so the resume guard missed it and a second process opened
 * on the session). A tab whose newest line ended its session (`/exit`) runs none.
 *
 * Only the UUID: a surface REF is renumbered when cmux restarts, so a journal line's ref can
 * name a tab another session owns now. `assignSessionIds` additionally requires the cwd to agree.
 */
export function buildSessionHints(
    records: Iterable<SessionCmuxRefs>,
    ttyBySurfaceId: Map<string, string>
): SessionHint[] {
    const newestBySurface = new Map<string, SessionCmuxRefs>();

    for (const entry of records) {
        const surface = entry.surfaceId?.toLowerCase();
        const newest = surface ? newestBySurface.get(surface) : undefined;

        if (surface && (!newest || (entry.at ?? 0) >= (newest.at ?? 0))) {
            newestBySurface.set(surface, entry);
        }
    }

    const hints: SessionHint[] = [];

    for (const [surface, entry] of newestBySurface) {
        const tty = ttyBySurfaceId.get(surface);

        if (tty && !entry.ended) {
            hints.push({ sessionId: entry.sessionId, tty, cwd: entry.cwd, at: entry.at });
        }
    }

    return hints;
}

/**
 * Pin each process to a session id, strongest evidence first:
 *
 * 1. `--resume <id>` in argv — the process says so itself.
 * 2. The SessionStart hook's journal, joined to the live cmux surface list by tty. This is
 *    the only source that knows a fresh, never-resumed session's id, which is why `who`
 *    used to print "—" for exactly the panes you most wanted to identify.
 * 3. A cwd with exactly one unclaimed active session and one unresolved process.
 *
 * A hook hint may name a session another process already claimed by argv only when its line was written after this
 * process started: then this process wrote it, and two processes really run one session (a `--resume` of a session
 * that was already open in another tab). An older line belongs to an earlier occupant of the tab.
 *
 * Anything else stays null with the candidate count, because guessing here would point
 * `cmux focus` at the wrong pane.
 */
export function assignSessionIds(
    procs: Array<{ pid: number; cwd: string | null; resumeId: string | null; tty?: string; startedAt?: number | null }>,
    activeSessions: Array<{ sessionId: string; cwd: string | null }>,
    hints: SessionHint[] = []
): Map<number, SessionIdAssignment> {
    const result = new Map<number, SessionIdAssignment>();
    const claimed = new Set<string>();

    for (const proc of procs) {
        if (proc.resumeId) {
            result.set(proc.pid, { sessionId: proc.resumeId, candidates: 1, source: "resume-arg" });
            claimed.add(proc.resumeId);
        }
    }

    // A tty hosts one interactive session at a time, so a tty shared by two hints means the
    // journal is stale for at least one of them. Dropping both beats picking the wrong one.
    const ttyCounts = new Map<string, number>();

    for (const hint of hints) {
        ttyCounts.set(hint.tty, (ttyCounts.get(hint.tty) ?? 0) + 1);
    }

    const hintByTty = new Map<string, SessionHint>();

    for (const hint of hints) {
        if (ttyCounts.get(hint.tty) === 1) {
            hintByTty.set(hint.tty, hint);
        }
    }

    for (const proc of procs) {
        if (result.has(proc.pid) || !proc.tty) {
            continue;
        }

        const hint = hintByTty.get(proc.tty);

        if (!hint || (claimed.has(hint.sessionId) && !writtenSince(hint, proc.startedAt))) {
            continue;
        }

        // Corroboration: a renumbered surface ref can name the wrong session, and a wrong
        // id here sends `focus` to someone else's pane. Matching cwds makes that a
        // two-signal agreement rather than a lookup.
        if (hint.cwd && proc.cwd && hint.cwd !== proc.cwd) {
            continue;
        }

        result.set(proc.pid, { sessionId: hint.sessionId, candidates: 1, source: "hook-tty" });
        claimed.add(hint.sessionId);
    }

    const byCwd = new Map<string, string[]>();

    for (const session of activeSessions) {
        if (!session.cwd || claimed.has(session.sessionId)) {
            continue;
        }

        const list = byCwd.get(session.cwd) ?? [];
        list.push(session.sessionId);
        byCwd.set(session.cwd, list);
    }

    const unresolved = procs.filter((proc) => !result.has(proc.pid));

    for (const proc of unresolved) {
        const candidates = proc.cwd ? (byCwd.get(proc.cwd) ?? []) : [];
        const siblings = unresolved.filter((other) => other.cwd === proc.cwd).length;

        if (candidates.length === 1 && siblings === 1) {
            result.set(proc.pid, { sessionId: candidates[0], candidates: 1, source: "cwd-unique" });
        } else {
            result.set(proc.pid, { sessionId: null, candidates: candidates.length, source: "none" });
        }
    }

    return result;
}

/** The hint's line was written after the process started (`ps` start times are whole seconds, rounded down). */
function writtenSince(hint: SessionHint, startedAt: number | null | undefined): boolean {
    return hint.at !== undefined && typeof startedAt === "number" && hint.at >= startedAt;
}

/** tty → the surface's display ref (`surface:N`), from the UUID-keyed maps. */
export function invertSurfaceTtys(surfaces: CmuxSurfaceTtys): Map<string, string> {
    const surfaceByTty = new Map<string, string>();

    for (const [surfaceId, tty] of surfaces.ttyBySurfaceId) {
        const surfaceRef = surfaces.refBySurfaceId.get(surfaceId) ?? surfaceId;
        // A tty belongs to exactly one surface; a duplicate means the listing is mid-change,
        // and naming either one would be a guess.
        if (surfaceByTty.has(tty)) {
            surfaceByTty.set(tty, "");
            continue;
        }

        surfaceByTty.set(tty, surfaceRef);
    }

    return surfaceByTty;
}

/** Count of live processes per session id, so a twice-opened session is visible. */
export function countSessionInstances(sessionIds: Array<string | null>): Map<string, number> {
    const counts = new Map<string, number>();

    for (const id of sessionIds) {
        if (id) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }

    return counts;
}

/**
 * This agent's journal lines. A record carries its `provider`; an untagged one predates the tag and is Claude's.
 * A Codex or Grok session started inside a Claude tab inherits the tab, so reading another agent's line as this
 * agent's would name the tab after the wrong agent's session.
 */
function journalOf(alias: AccountProviderAlias): SessionCmuxRefs[] {
    return readSessionCmuxRecords().filter((entry) => (entry.provider ?? "claude") === alias);
}

interface CmuxContext {
    /** Why cmux did not answer the tree read (timed out, backed off, hung), or null. Not running is an answer. */
    unanswered: string | null;
    hints: SessionHint[];
    surfaces: CmuxSurfaceTtys;
    surfaceByTty: Map<string, string>;
}

/**
 * Journal + live cmux surfaces. Both are optional: a failed tree read means no hints (logged with its reason), and
 * the processes still answer. `runner` is the tree read's runner, given the whole command line (`cmux ...`).
 */
async function readCmuxContext(
    alias: AccountProviderAlias,
    runner: ((cmd: string[]) => Promise<string>) | undefined
): Promise<CmuxContext> {
    const empty: Omit<CmuxContext, "unanswered"> = {
        hints: [],
        surfaces: { ttyBySurfaceId: new Map(), refBySurfaceId: new Map() },
        surfaceByTty: new Map(),
    };

    const read = await readCmuxTree(
        runner
            ? { run: async (args) => SafeJSON.parse(await runner(["cmux", "--json", ...args]), { strict: true }) }
            : {}
    );

    if (!read.ok) {
        logger.debug({ reason: read.reason, error: read.error, alias }, "[who] cmux session hints unavailable");
        return { ...empty, unanswered: cmuxDidNotAnswer(read) ? read.error : null };
    }

    const surfaces = cmuxSurfaceTtys(read.tree);
    return {
        unanswered: null,
        hints: buildSessionHints(journalOf(alias), surfaces.ttyBySurfaceId),
        surfaces,
        surfaceByTty: invertSurfaceTtys(surfaces),
    };
}

export async function listActiveAgentSessions(
    source: AgentWhoSource,
    /**
     * `tails: false` skips the transcript reads (each session's last message, turn clock and current model), for a
     * caller that shows none of them.
     * `onCmuxUnanswered` hears why cmux did not answer the tree read: every surface is then unknown, not absent.
     */
    deps: {
        runner?: (cmd: string[]) => Promise<string>;
        tails?: boolean;
        onCmuxUnanswered?: (error: string) => void;
    } = {}
): Promise<ActiveAgentSession[]> {
    const scanned = await listActiveAgentProcesses({ alias: source.alias, classify: source.classify });

    if (scanned.length === 0) {
        return [];
    }

    const procs = scanned.map((row) => ({
        ...row,
        resumeId: source.resumeIdFromArgs?.(row.args) ?? null,
        launchModel: source.modelFromArgs?.(row.args) ?? null,
    }));
    let active: AgentSessionFacts[] = [];

    try {
        active = (await source.activeSessions?.()) ?? [];
    } catch (error) {
        logger.debug({ error, alias: source.alias }, "[who] active session listing failed; ids limited to argv");
    }

    const factsById = new Map(active.map((session) => [session.sessionId, session]));
    const cmux = await readCmuxContext(source.alias, deps.runner);

    if (cmux.unanswered !== null) {
        deps.onCmuxUnanswered?.(cmux.unanswered);
    }
    const assignments = assignSessionIds(
        withoutHelpers(source, procs),
        active.filter((session) => session.active !== false),
        cmux.hints
    );
    // Only session-holding processes count: a helper shares its parent's tty, and counting it would report
    // every ordinary session as "open twice".
    const sessionKinds = new Set(source.sessionKinds ?? ["tui"]);
    const instances = countSessionInstances(
        procs.filter((proc) => sessionKinds.has(proc.kind)).map((proc) => assignments.get(proc.pid)?.sessionId ?? null)
    );

    // Only resolved sessions get a tail read: an unresolved pid has no single transcript to quote,
    // and guessing one would attribute another session's prompt to this process.
    const tails = new Map<string, AgentSessionTail>();
    const models = new Map<string, string>();
    const resolved = [...new Set([...assignments.values()].map((a) => a.sessionId))].filter(
        (id): id is string => id !== null
    );
    await Promise.all(
        (deps.tails === false ? [] : resolved).map(async (sessionId) => {
            const facts = factsById.get(sessionId);
            const model = facts?.filePath ? currentModelOf(source.alias, facts.filePath) : null;

            if (model) {
                models.set(sessionId, model);
            }

            if (facts && source.tail) {
                tails.set(sessionId, capTail(sessionId, await source.tail(facts)));
            } else if (facts?.mtimeMs !== undefined) {
                tails.set(sessionId, { lastUserMessage: null, lastActivityAt: facts.mtimeMs });
            }
        })
    );
    const surfaceIdByTty = new Map(
        [...cmux.surfaces.ttyBySurfaceId].map(([surfaceId, tty]) => [tty, surfaceId] as const)
    );

    return procs.map((proc) => {
        const assignment: SessionIdAssignment = assignments.get(proc.pid) ?? {
            sessionId: null,
            candidates: 0,
            source: "none",
        };
        const tail = assignment.sessionId ? tails.get(assignment.sessionId) : undefined;
        const surfaceRef = cmux.surfaceByTty.get(proc.tty) || null;

        return {
            pid: proc.pid,
            ppid: proc.ppid,
            tty: proc.tty,
            startedAt: proc.startedAt,
            cpuTime: proc.cpuTime,
            kind: proc.kind,
            account: proc.account,
            proxyTarget: proc.proxyTarget,
            cwd: proc.cwd,
            host: proc.host,
            resumeId: proc.resumeId,
            model: (assignment.sessionId ? models.get(assignment.sessionId) : undefined) ?? proc.launchModel,
            launchModel: proc.launchModel,
            sessionId: assignment.sessionId,
            sessionCandidates: assignment.candidates,
            sessionSource: assignment.source,
            surfaceId: surfaceRef ? (surfaceIdByTty.get(proc.tty) ?? null) : null,
            surfaceRef,
            sessionInstances: assignment.sessionId ? (instances.get(assignment.sessionId) ?? 1) : 0,
            sessionTitle: assignment.sessionId ? (factsById.get(assignment.sessionId)?.title ?? null) : null,
            lastUserMessage: tail?.lastUserMessage ?? null,
            lastActivityAt: tail?.lastActivityAt ?? null,
        };
    });
}

/** The model a session's newest turn ran, through its provider's transcript reader, or null when it names none. */
function currentModelOf(alias: AccountProviderAlias, transcriptPath: string): string | null {
    try {
        return resolveHistoryProvider(alias).reader.currentModel(transcriptPath);
    } catch (error) {
        logger.debug({ error, alias, transcriptPath }, "[who] current model read failed; the launch model stands");
        return null;
    }
}

/** The tail with its last message cut to {@link LAST_USER_MESSAGE_MAX_CHARS}; the cut copy does not keep the long text. */
function capTail(sessionId: string, tail: AgentSessionTail): AgentSessionTail {
    const message = tail.lastUserMessage;

    if (message === null || message.length <= LAST_USER_MESSAGE_MAX_CHARS) {
        return tail;
    }

    logger.debug(
        { sessionId, chars: message.length, cap: LAST_USER_MESSAGE_MAX_CHARS },
        "[who] last user message cut to the cap"
    );
    return { ...tail, lastUserMessage: truncateText(message, LAST_USER_MESSAGE_MAX_CHARS) };
}

/** A session of this agent that runs right now in a cmux tab: what the resume picker offers to focus. */
export interface RunningCmuxSession {
    sessionId: string;
    title: string | null;
    cwd: string | null;
    pid: number;
    /** The tab, by UUID, and its `surface:N` for display. */
    surfaceId: string;
    surfaceRef: string | null;
}

/**
 * This agent's processes that run in a cmux tab now. A process whose session is not resolved, or that runs
 * outside cmux, is left out: there is no tab to focus for it. A `cwd-unique` session is a guess (one unclaimed
 * session and one unresolved process in a folder), so it is left out too: on 2026-10-29 the resumed session's
 * process was stopped, and the guess gave its id to an idle session in another tab, which "Focus" then raised.
 * Keep duplicate session IDs until the caller filters processes that have stopped, exited, or run in the caller's tab.
 * Throws `CmuxDidNotAnswerError` when agent processes run but the cmux tree read failed: which of them runs in a tab
 * is then unknown, and a duplicate-start guard must not read that as "none".
 */
export async function listRunningCmuxSessions(
    source: AgentWhoSource,
    deps: { runner?: (cmd: string[]) => Promise<string> } = {}
): Promise<RunningCmuxSession[]> {
    const failures: string[] = [];
    const all = await listActiveAgentSessions(source, {
        ...deps,
        tails: false,
        onCmuxUnanswered: (error) => failures.push(error),
    });

    // With no tree, no process has a tab: an empty answer would claim that nothing runs.
    if (failures.length > 0) {
        throw new CmuxDidNotAnswerError(failures[0]);
    }

    const entries = withoutHelpers(source, all);
    const running: RunningCmuxSession[] = [];

    for (const entry of entries) {
        if (!entry.sessionId || !entry.surfaceId || entry.sessionSource === "cwd-unique") {
            continue;
        }

        running.push({
            sessionId: entry.sessionId,
            title: entry.sessionTitle,
            cwd: entry.cwd,
            pid: entry.pid,
            surfaceId: entry.surfaceId,
            surfaceRef: entry.surfaceRef,
        });
    }

    logger.debug(
        { alias: source.alias, processes: entries.length, running: running.length },
        "[who] running cmux sessions"
    );
    return running;
}

/** The processes `who` lists without `--all`: no helper kinds and no table-decided helpers. */
export function withoutHelpers<T extends Omit<ActiveAgentProcess, "args">>(source: AgentWhoSource, all: T[]): T[] {
    const helperKinds = new Set(source.helperKinds ?? []);
    return all.filter((entry) => !helperKinds.has(entry.kind) && !source.isHelper?.(entry, all));
}
