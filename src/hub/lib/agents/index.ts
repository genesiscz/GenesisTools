import { statSync } from "node:fs";
import {
    type AgentSessionRow,
    listAgentSessionRows,
    POLLED_LISTING_REUSE_MS,
} from "@app/ai/lib/sessions/agent-session-rows";
import { teamsRoot } from "@app/claude/lib/teams/discover";
import { toSessionMetadataRecord } from "@genesiscz/utils/agent-sessions/cache-repository";
import type { SessionMetadataRecord } from "@genesiscz/utils/agent-sessions/cache-types";
import { catalogHistory } from "@genesiscz/utils/agent-sessions/open-service";
import { claudeSubagentLead } from "@genesiscz/utils/agent-sessions/readers/claude-paths";
import { type ResolvedTranscript, resolveTranscripts } from "@genesiscz/utils/ai/transcripts/resolve";
import { isFunctionPart, toolParts } from "@genesiscz/utils/harness/tool-parts";
import { logger } from "@genesiscz/utils/logger";
import { cpuMeta, profiler } from "@genesiscz/utils/profile";
import { openAgentSessionIds } from "../procs/sources";
import { attachCodexAgents, type CodexAgentRecord, recentCodexAgentRecords } from "./codex-agents";
import type { ParentBuilder, ParentContext } from "./parent";
import { buildParent, type ParentRow, sortNodes, sortParents, withoutFullPrompts } from "./tree";
import {
    AGENT_HARNESSES,
    type AgentHarness,
    type AgentNode,
    type AgentParent,
    type AgentsTree,
    DEFAULT_AGENTS_LIMIT,
    DEFAULT_AGENTS_SINCE_HOURS,
} from "./types";

export { DEFAULT_AGENTS_LIMIT, DEFAULT_AGENTS_SINCE_HOURS } from "./types";

import { listWorkers, type WorkerAgent } from "./workers";

export type { AgentMail, AgentNode, AgentParent, AgentsTree } from "./types";

const prof = profiler.scope("hub-agents");

/**
 * How each harness's session becomes a parent of the tree: `parents/<harness id>.ts` exports it as `parentPart`
 * (`toolParts`). A new harness adds its module there and edits no table.
 */
const PARENT_BUILDERS = toolParts<ParentBuilder>({
    meta: import.meta,
    folder: "parents",
    exportName: "parentPart",
    isPart: isFunctionPart,
});

/** The harness of a parent row that predates the `provider` field: only Claude sessions were listed then. */
const DEFAULT_PARENT_HARNESS: AgentHarness = "claude";

export interface HubAgentsOptions {
    /** False for diagnostics; intentional background refreshes may update the shared index and memo. */
    refresh?: boolean;
    /** The window in hours. Default 24. */
    hours?: number;
    /** At most this many parents. Default 50. */
    limit?: number;
    /** One parent session (id or id prefix), whatever its age. */
    session?: string;
    /**
     * With `session`: that session with its codex and grok workers only. No transcript is scanned and no index is read,
     * so a timer may ask for it: the mods' agents band asked for the whole tree to see one session's workers, and on a
     * session of 2.86 GB with 1,010 sub-agents each ask scanned 5.3 GB, about 290 times a day (2026-12-30).
     */
    workersOnly?: boolean;
    now?: number;
    /** Override the teams root (tests). */
    teamsRoot?: string;
    /** Spawn prompt characters read per agent; the list keeps listSubagents' default. */
    promptChars?: number;
    /** Session ids a live agent process holds (tests pass their own; the default reads the process table). */
    openSessions?: () => Promise<Set<string>>;
}

/** The process table changes slowly next to the hub's refresh bursts, so a burst shares one read. */
const OPEN_SESSIONS_REUSE_MS = 3_000;
/** A read is kept for this many times its own length, so a slow process table is asked less often. */
const OPEN_SESSIONS_PACE = 10;
/** The longest a slow read is kept: a new session shows as not open for at most this long. */
const OPEN_SESSIONS_REUSE_MAX_MS = 60_000;

/**
 * `--session` asks about one parent, and its `open` flag is not worth a long wait: on 2026-11-02 a stalled `ps` held
 * 84 `tools hub agents --session` calls for its whole 10 s timeout, and the mods band killed each at 15 s. A table cut
 * at 3 s marks fewer sessions open; it never fails the call.
 */
const SESSION_PS_TIMEOUT_MS = 3_000;

/**
 * One reader of the open sessions for the whole process. Callers that ask while a read with their timeout runs get
 * that read, and a finished read, a failed one too, is kept for `OPEN_SESSIONS_REUSE_MS`, or for ten times its own length when that is
 * longer (at most a minute).
 *
 * On 2026-11-10, at a load average of 550, the hub server's refreshes each started a `ps` of their own: five reports
 * ended in one second after 6 to 192 s, 244 `ps` were killed at their timeout in six hours, and a read that took
 * longer than the reuse window was stale the moment it ended, so the next refresh started another.
 */
export function openSessionsReader(
    read: (psTimeoutMs?: number) => Promise<Set<string>>,
    clock: () => number = Date.now
): (psTimeoutMs?: number) => Promise<Set<string>> {
    const successes = new Map<number | undefined, { until: number; ids: Set<string> }>();
    /** A failed read, kept per timeout like `running`: a one-session read cut at 3 s says nothing about the whole table. */
    const failures = new Map<number | undefined, { until: number; error: unknown }>();
    const running = new Map<number | undefined, Promise<Set<string>>>();
    const keptFor = (startedAt: number, finishedAt: number) =>
        finishedAt +
        Math.max(
            OPEN_SESSIONS_REUSE_MS,
            Math.min((finishedAt - startedAt) * OPEN_SESSIONS_PACE, OPEN_SESSIONS_REUSE_MAX_MS)
        );

    return (psTimeoutMs) => {
        const memo = successes.get(psTimeoutMs);
        if (memo && clock() < memo.until) {
            return Promise.resolve(memo.ids);
        }

        const failed = failures.get(psTimeoutMs);

        if (failed && clock() < failed.until) {
            return Promise.reject(failed.error);
        }

        const shared = running.get(psTimeoutMs);

        if (shared) {
            return shared;
        }

        const startedAt = clock();
        const started = read(psTimeoutMs)
            .then(
                (ids) => {
                    failures.delete(psTimeoutMs);
                    // From the finish: a read that lasted longer than its own reuse window must still be shared.
                    successes.set(psTimeoutMs, { until: keptFor(startedAt, clock()), ids });

                    return ids;
                },
                (error) => {
                    failures.set(psTimeoutMs, { until: keptFor(startedAt, clock()), error });
                    throw error;
                }
            )
            .finally(() => {
                running.delete(psTimeoutMs);
            });
        running.set(psTimeoutMs, started);

        return started;
    };
}

const recentOpenSessionIds = openSessionsReader((psTimeoutMs) => openAgentSessionIds(undefined, { psTimeoutMs }));

/** A failed process listing leaves every parent to its transcript clock: nothing is marked open. */
export async function readOpenSessions(
    options: Pick<HubAgentsOptions, "session" | "openSessions"> & { psTimeoutMs?: number }
): Promise<Set<string>> {
    try {
        if (options.openSessions) {
            return await options.openSessions();
        }

        return await recentOpenSessionIds(options.psTimeoutMs ?? (options.session ? SESSION_PS_TIMEOUT_MS : undefined));
    } catch (error) {
        logger.warn({ error }, "[hub agents] the process list is unavailable; no session is marked open");
        return new Set();
    }
}

/**
 * The file's own mtime when it is newer than the index row's. The session index can lag a large transcript that is
 * being written by many minutes: on 2026-10-07 a running 128 MB session showed "18m ago" and not live while its
 * file had changed seconds before. One stat per parent, and a missing file keeps the row's value.
 */
export function freshMtime(row: Pick<AgentSessionRow, "filePath" | "mtime">): number {
    try {
        const onDisk = statSync(row.filePath).mtimeMs;
        return Math.max(row.mtime, onDisk);
    } catch (error) {
        logger.debug(
            { error, filePath: row.filePath },
            "[hub agents] parent file not readable; keeping the index mtime"
        );
        return row.mtime;
    }
}

function parentRow(row: AgentSessionRow): ParentRow {
    return {
        provider: row.provider,
        sessionId: row.sessionId,
        title: row.title,
        project: row.project,
        cwd: row.cwd,
        filePath: row.filePath,
        model: row.model,
        account: row.account,
        mtime: freshMtime(row),
    };
}

/**
 * A parent that no transcript backs (deleted, or on another machine) stays missing. The widget roster asks again
 * every few seconds, and on 2026-10-21 that searched both providers 21,000 times for the same few ids.
 */
const PARENT_MISS_REUSE_MS = 10 * 60_000;
const parentMisses = new Map<string, number>();

/** The session's row from its file alone: title, project and account are what the session index would add. */
function rowOfTranscript(transcript: ResolvedTranscript): ParentRow {
    return {
        provider: transcript.provider,
        sessionId: transcript.sessionId,
        filePath: transcript.filePath,
        title: null,
        project: null,
        cwd: "",
        model: null,
        account: null,
        mtime: Bun.file(transcript.filePath).lastModified,
    };
}

/** Missing parents share folder reads and one metadata listing, bounded to their transcript paths. */
async function parentsByIds({
    ids,
    rows,
    refresh,
    retryMisses,
}: {
    ids: Iterable<string>;
    rows: AgentSessionRow[];
    refresh?: boolean;
    /** An explicit `--session` lookup has no listing row to fall back on, so it never trusts a cached miss. */
    retryMisses?: boolean;
}): Promise<Map<string, ParentRow>> {
    const parents = new Map<string, ParentRow>();
    const missing = new Set<string>();
    for (const id of ids) {
        const listed = rows.find((row) => row.sessionId === id || row.sessionId.startsWith(id));
        if (listed) {
            parents.set(id, parentRow(listed));
        } else {
            missing.add(id);
        }
    }

    const now = Date.now();
    for (const id of missing) {
        const missedAt = parentMisses.get(id);

        if (!retryMisses && missedAt !== undefined && now - missedAt < PARENT_MISS_REUSE_MS) {
            missing.delete(id);
        }
    }

    const resolved = new Map<string, ParentRow>();
    // Only "no session file" is a stable absence; a read error may clear on the next poll, so it is never cached.
    const unstable = new Set<string>();
    for (const provider of AGENT_HARNESSES) {
        if (missing.size === 0) {
            break;
        }

        const transcripts = await resolveTranscripts([...missing], {}, provider);
        for (const [id, transcript] of transcripts) {
            if (transcript instanceof Error) {
                if (!transcript.message.startsWith("No session file found")) {
                    unstable.add(id);
                }

                continue;
            }

            unstable.delete(id);
            resolved.set(id, rowOfTranscript(transcript));
            missing.delete(id);
        }
    }

    for (const id of missing) {
        logger.debug({ id, unstable: unstable.has(id) }, "[hub agents] parent session not found");

        if (!unstable.has(id)) {
            parentMisses.set(id, now);
        }
    }

    if (resolved.size > 0) {
        const candidates = [...resolved.values()];
        const metadata = await listAgentSessionRows({
            providers: [...new Set(candidates.map((row) => row.provider ?? "claude"))],
            filePaths: [...new Set(candidates.map((row) => row.filePath))],
            refresh,
            maxDiscoveryAgeMs: POLLED_LISTING_REUSE_MS,
        });
        for (const [id, fallback] of resolved) {
            const row = metadata.find(
                (row) => row.sessionId === fallback.sessionId && row.provider === fallback.provider
            );
            parents.set(id, row ? parentRow(row) : fallback);
        }
    }

    return parents;
}

async function parentById(options: {
    id: string;
    rows: AgentSessionRow[];
    now: number;
    refresh?: boolean;
}): Promise<ParentRow | null> {
    return (
        (
            await parentsByIds({ ids: [options.id], rows: options.rows, refresh: options.refresh, retryMisses: true })
        ).get(options.id) ?? null
    );
}

/** Sub-agent transcripts the session index saw written at or after `since` (the window is in the SQL). */
async function recentAgentRecords({
    since,
    refresh,
}: {
    since: number;
    refresh?: boolean;
}): Promise<SessionMetadataRecord[]> {
    const { metadata } = await catalogHistory({
        provider: "claude",
        filters: { agentsOnly: true, mtimeFrom: since },
        refresh,
        maxDiscoveryAgeMs: POLLED_LISTING_REUSE_MS,
    });
    return metadata.map(toSessionMetadataRecord);
}

/**
 * Parents whose own file is older than the window but one of whose Claude agents wrote inside it.
 * Read from the session index's sub-agent rows with the window in the query (`mtimeFrom`), not by
 * walking old sessions. The index row of a sub-agent names its lead session; that lead gets a row
 * from its file alone (title unknown), since the listing did not return it.
 */
export async function parentsOfRecentAgents(
    since: number,
    listed: Set<string>,
    listAgents: (since: number) => Promise<SessionMetadataRecord[]> = (since) => recentAgentRecords({ since })
): Promise<ParentRow[]> {
    let children: SessionMetadataRecord[];
    try {
        children = (await listAgents(since)).filter((child) => child.mtime >= since);
    } catch (error) {
        logger.warn({ error }, "[hub agents] sub-agent listing unavailable; parents come from their own mtime only");
        return [];
    }

    const extra = new Map<string, ParentRow>();
    for (const child of children) {
        const lead = claudeSubagentLead(child.filePath);
        if (!lead || listed.has(lead.sessionId) || extra.has(lead.sessionId)) {
            continue;
        }

        const { sessionId: leadId, transcript: filePath } = lead;
        let mtime: number;
        try {
            mtime = statSync(filePath).mtimeMs;
        } catch (error) {
            logger.debug({ error, filePath }, "[hub agents] a recent agent's lead transcript is gone");
            continue;
        }

        extra.set(leadId, {
            sessionId: leadId,
            title: null,
            project: child.project,
            cwd: child.cwd ?? "",
            filePath,
            model: null,
            account: null,
            mtime,
        });
    }

    logger.debug({ children: children.length, extraParents: extra.size }, "[hub agents] parents of recent agents");
    return [...extra.values()];
}

/** How far back a one-session lookup reaches for that session's Codex sub-agents. */
const SESSION_AGENTS_LOOKBACK_MS = 14 * 24 * 3_600_000;

/** Codex sub-agents from the session index; an index that cannot answer leaves the Codex rows without any. */
async function codexAgentRecords({
    since,
    refresh,
    parentNativeIds,
}: {
    since: number;
    refresh?: boolean;
    parentNativeIds?: string[];
}): Promise<CodexAgentRecord[]> {
    try {
        return await recentCodexAgentRecords({ since, refresh, parentNativeIds });
    } catch (error) {
        logger.warn({ error }, "[hub agents] codex sub-agent listing unavailable; codex sessions list without agents");
        return [];
    }
}

/** The full tree: every node carries its whole spawn prompt (the list strips it, `hubAgent` keeps it). */
interface TreeListing {
    parents: () => Promise<AgentSessionRow[]>;
    /** Rebuild just these already-listed parents, with their current children and workers. */
    exact?: boolean;
    workers?: () => Promise<WorkerAgent[]>;
    progress?: (tree: AgentsTree) => void | Promise<void>;
}

async function buildTree(options: HubAgentsOptions, listing?: TreeListing): Promise<AgentsTree> {
    const now = options.now ?? Date.now();
    const hours = options.hours ?? DEFAULT_AGENTS_SINCE_HOURS;
    const limit = options.limit ?? DEFAULT_AGENTS_LIMIT;
    const root = options.teamsRoot ?? teamsRoot();
    const since = now - hours * 3_600_000;
    const openSessions = readOpenSessions(options);

    const parentsJob = prof.measureAsync(
        "parents",
        () =>
            listing
                ? listing.parents()
                : options.session
                  ? Promise.resolve([])
                  : listAgentSessionRows({
                        providers: AGENT_HARNESSES,
                        refresh: options.refresh,
                        hours,
                        limit,
                        maxDiscoveryAgeMs: POLLED_LISTING_REUSE_MS,
                    }),
        cpuMeta()
    );
    const [rows, workers, codexRecords] = await Promise.all([
        parentsJob,
        prof.measureAsync(
            "workers",
            () => listing?.workers?.() ?? listWorkers({ now, since, promptChars: options.promptChars })
        ),
        prof.measureAsync("codex-agents", async () => {
            const ids = listing?.exact ? (await parentsJob).map((row) => row.sessionId) : undefined;
            return ids?.length === 0
                ? []
                : codexAgentRecords({
                      since: options.session ? now - SESSION_AGENTS_LOOKBACK_MS : since,
                      refresh: options.refresh,
                      parentNativeIds: ids,
                  });
        }),
    ]);
    const codexTops = await prof.measureAsync("codex-tree", () =>
        attachCodexAgents(codexRecords, { now, model: null, readOnly: options.refresh === false })
    );
    const open = await openSessions;

    let parentRows: ParentRow[];
    if (options.session) {
        const one = await parentById({ id: options.session, rows, now, refresh: options.refresh });
        parentRows = one ? [one] : [];
    } else if (listing?.exact) {
        parentRows = rows.map(parentRow);
    } else {
        parentRows = rows.map(parentRow);
        const listed = new Set(parentRows.map((row) => row.sessionId));
        const missingIds = new Set(
            [
                ...open,
                ...codexTops.keys(),
                ...workers.flatMap((worker) =>
                    worker.node.status === "running" && worker.rendezvousSession ? [worker.rendezvousSession] : []
                ),
            ].filter((id) => !listed.has(id))
        );
        const missingParents = await parentsByIds({ ids: missingIds, rows, refresh: options.refresh });
        for (const id of open) {
            if (listed.has(id)) {
                continue;
            }

            const held = missingParents.get(id);
            if (held) {
                parentRows.push(held);
                listed.add(held.sessionId);
            }
        }
        // A parent is in the window when any of its agents is, like a worker's rendezvous session.
        const byChild = await prof.measureAsync("agent-parents", () =>
            parentsOfRecentAgents(since, listed, (since) => recentAgentRecords({ since, refresh: options.refresh }))
        );
        for (const row of byChild) {
            parentRows.push(row);
            listed.add(row.sessionId);
        }

        // A Codex session older than the window whose sub-agent wrote inside it, like a Claude lead.
        for (const id of codexTops.keys()) {
            if (listed.has(id)) {
                continue;
            }

            const lead = missingParents.get(id);
            if (lead) {
                parentRows.push(lead);
                listed.add(lead.sessionId);
            }
        }

        const waiting = new Set(
            workers
                .filter((worker) => worker.node.status === "running" && worker.rendezvousSession)
                .map((worker) => worker.rendezvousSession as string)
                .filter((id) => !listed.has(id))
        );
        for (const id of waiting) {
            const extra = missingParents.get(id);
            if (extra) {
                parentRows.push(extra);
            }
        }
    }

    const bySession = new Map<string, WorkerAgent[]>();
    for (const worker of workers) {
        if (worker.rendezvousSession) {
            bySession.set(worker.rendezvousSession, [...(bySession.get(worker.rendezvousSession) ?? []), worker]);
        }
    }

    const context: ParentContext = {
        now,
        root,
        promptChars: options.promptChars,
        workersOf: (sessionId) => bySession.get(sessionId) ?? [],
        codexAgentsOf: (sessionId) => codexTops.get(sessionId) ?? [],
    };
    // A row with no provider predates the field and is a Claude session.
    const generatedAt = new Date(now).toISOString();
    const parents = await prof.measureAsync(
        "tree",
        async () => {
            const built: AgentParent[] = [];
            let nextPage = 32;
            for (const row of parentRows) {
                const parent = PARENT_BUILDERS.of(row.provider ?? DEFAULT_PARENT_HARNESS)(row, context);
                built.push({ ...parent, open: open.has(parent.sessionId) });
                if (listing?.progress && built.length === nextPage && built.length < parentRows.length) {
                    await listing.progress(
                        listTree({ generatedAt, parents: rankedParents([...built], limit), orphans: [] })
                    );
                    nextPage *= 2;
                }
            }
            return rankedParents(built, limit);
        },
        cpuMeta()
    );
    // From the parents returned, after the limit: a worker whose parent was cut is an orphan, never dropped.
    const attached = new Set(parents.map((parent) => parent.sessionId));
    const orphans = options.session
        ? []
        : workers
              .filter((worker) => !worker.rendezvousSession || !attached.has(worker.rendezvousSession))
              .map((worker) => worker.node);

    logger.debug(
        { parents: parents.length, orphans: orphans.length, hours, session: options.session ?? null },
        "[hub agents] tree built"
    );
    return {
        generatedAt,
        parents,
        orphans: sortNodes(orphans),
    };
}

export function rankedParents(parents: AgentParent[], limit: number): AgentParent[] {
    return sortParents(parents)
        .sort((left, right) => Number(right.open) - Number(left.open))
        .slice(0, limit);
}

/**
 * Every Claude and Codex session in the window with its agents: a Claude session's sub-agents and
 * teammates from its `subagents/` folder, a Codex session's sub-agents from the rollouts that name
 * it as their spawner, and codex and grok workers from their rendezvous session. A session is in the
 * window when it or any of its agents wrote inside it. A worker whose rendezvous session is not
 * listed is an orphan; a RUNNING one pulls its session in whatever that session's age.
 *
 * The list carries `spawnPromptPreview` only (`spawnPrompt` is null); `hubAgent` returns one
 * agent with its whole prompt.
 */
export async function hubAgents(options: HubAgentsOptions = {}, listing?: TreeListing): Promise<AgentsTree> {
    return listTree(
        options.workersOnly && options.session
            ? await workersTree({ ...options, session: options.session })
            : await buildTree(options, listing)
    );
}

/** `workersOnly`: the session is found by its file name, and only the logs of its own workers are read. */
async function workersTree(options: HubAgentsOptions & { session: string }): Promise<AgentsTree> {
    const now = options.now ?? Date.now();
    const generatedAt = new Date(now).toISOString();

    for (const provider of AGENT_HARNESSES) {
        const found = (await resolveTranscripts([options.session], {}, provider)).get(options.session);
        if (!found || found instanceof Error) {
            continue;
        }

        const workers = await listWorkers({
            now,
            since: now - (options.hours ?? DEFAULT_AGENTS_SINCE_HOURS) * 3_600_000,
            promptChars: options.promptChars,
            session: found.sessionId,
        });
        const row = rowOfTranscript(found);
        const parent = buildParent(
            { row, startedAt: null, subagents: [], notifications: new Map(), team: null, unread: new Map(), workers },
            now
        );
        return { generatedAt, parents: [parent], orphans: [] };
    }

    return { generatedAt, parents: [], orphans: [] };
}

function listTree(tree: AgentsTree): AgentsTree {
    return {
        ...tree,
        parents: tree.parents.map((parent) => ({ ...parent, children: withoutFullPrompts(parent.children) })),
        orphans: withoutFullPrompts(tree.orphans),
    };
}

export interface AgentDetail {
    generatedAt: string;
    /** The lead session the agent belongs to; null for an orphan worker. */
    sessionId: string | null;
    /** The agent with its whole `spawnPrompt`; its children carry previews only. */
    agent: AgentNode;
}

function findNode(nodes: AgentNode[], id: string): AgentNode | undefined {
    for (const node of nodes) {
        if (node.id === id || node.id === id.replace(/^agent-/, "") || node.name === id) {
            return node;
        }

        const inner = findNode(node.children, id);
        if (inner) {
            return inner;
        }
    }

    return undefined;
}

/**
 * One agent of a parent (`session`), or of any listed parent when `session` is absent, with its
 * whole spawn prompt. Null when no such agent is found.
 */
export async function hubAgent(options: HubAgentsOptions & { agent: string }): Promise<AgentDetail | null> {
    const tree = await buildTree({ ...options, promptChars: Number.POSITIVE_INFINITY });
    for (const parent of tree.parents) {
        const node = findNode(parent.children, options.agent);
        if (node) {
            return {
                generatedAt: tree.generatedAt,
                sessionId: parent.sessionId,
                agent: { ...node, children: withoutFullPrompts(node.children) },
            };
        }
    }

    const orphan = findNode(tree.orphans, options.agent);
    return orphan ? { generatedAt: tree.generatedAt, sessionId: null, agent: orphan } : null;
}

export { agentMail } from "./mail";
