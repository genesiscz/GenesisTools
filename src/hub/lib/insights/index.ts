import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    type AgentSessionRow,
    listAgentSessionRows,
    POLLED_LISTING_REUSE_MS,
} from "@app/ai/lib/sessions/agent-session-rows";
import { DASHBOARD_ACTOR, type HandoffDeps, type PostHandoffResponse, postHandoff } from "@app/handoff/executor";
import { resumeCommandLine } from "@genesiscz/utils/agent-sessions";
import { readCachedHistoryTitle } from "@genesiscz/utils/agent-sessions/cached-title";
import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import { cleanSessionTitle } from "@genesiscz/utils/agent-sessions/user-text";
import type { FleetStuckCheck } from "@genesiscz/utils/ai/live-sessions/fleet";
import { PROVIDER_ALIASES } from "@genesiscz/utils/ai/providers/aliases";
import {
    type ResolvedTranscript,
    resolveTranscript,
    resolveTranscripts,
    type TranscriptTurn,
    transcriptEnvelope,
} from "@genesiscz/utils/ai/transcripts";
import type { NativeScan } from "@genesiscz/utils/ai/transcripts/insights-types";
import { transcriptParser, transcriptTurnPage, transcriptTurnPages } from "@genesiscz/utils/ai/transcripts/load";
import { readTail } from "@genesiscz/utils/ai/transcripts/native-scan";
import { type CallPricer, ToolStatsFold, TurnCostFold } from "@genesiscz/utils/ai/transcripts/turn-cost";
import type { AgentId } from "@genesiscz/utils/ai/usage/spend/drivers";
import { priceUsage } from "@genesiscz/utils/ai/usage/spend/priced-usage";
import { concurrentMap } from "@genesiscz/utils/async";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { readLastLines, readLinesSync } from "@genesiscz/utils/fs/read-lines";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage";
import { cached } from "@genesiscz/utils/storage/cache-flag";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/storage";
import { openAgentSessionIds } from "../procs/sources";
import {
    composeHandoff,
    firstWorkPrompt,
    type HandoffDraft,
    type HandoffMeta,
    type HandoffRange,
    handoffWindowHolds,
} from "./handoff";
import { readStuckThresholds, stuckVerdict } from "./stuck";
import type { SessionInsights, SessionStuck, StuckThresholds } from "./types";

export { composeHandoff, DEFAULT_HANDOFF_PROMPTS, HandoffRangeError } from "./handoff";
export {
    defaultStuckThresholds,
    parseThresholdFlag,
    readStuckThresholds,
    STUCK_LIMITS,
    stuckConfigPath,
    updateStuckThresholds,
} from "./stuck";
export type * from "./types";

const log = logger.child({ component: "hub/insights" });

/** Transcripts the stuck scan reads at once. */
const STUCK_SCAN_CONCURRENCY = 4;

/**
 * Bump when the cached JSON's shape, the cache key or the pricing behind its costs changes. 4: a Claude fast-mode
 * call got its fast-tier rates and Fable 5.2 got catalog prices, so a v3 entry holds standard-rate and $0 costs.
 * 5: the hub prices through `priceUsage`, which adds one-hour writes and the recorded-cost rule.
 * 6: refresh costs for missing GPT-6.2/6.3 prices and the expired GPT-5.6 Sol discount.
 */
const CACHE_VERSION = 6;
/** How old a heavy part a library caller gets when it does not say; the key already names the file state. */
const CACHE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
/** The stuck detector reads this much of the file's end for full tool inputs. */
const TAIL_BYTES = 2 * 1024 * 1024;
/** Turns the stuck detector reads: enough for a long loop inside one prompt. */
const STUCK_TURNS = 120;

// The header's cost (tools ai-spend session) adds the sub-agents: for one session it read $1862 beside $548 here.
export const INSIGHTS_PRICING_NOTE = `Priced per model call of this transcript as ${toolCommand("ai-spend")} prices it: the cost the agent recorded where it records list prices, otherwise the model catalog's list price; sub-agent transcripts are not included (the header's cost includes them); an estimate, not a bill`;

/**
 * List price per call, priced as the spend reports price it (`priceUsage`): the harness's candidate ladder, the
 * catalog's dated, context-banded and service-tier rules, one-hour cache writes and the recorded-cost rule.
 */
export function catalogPricer(agent: AgentId): CallPricer {
    return (call) => {
        if (!call.model) {
            return null;
        }

        return priceUsage({
            source: agent,
            model: call.model,
            at: call.at ?? undefined,
            tokens: {
                input: call.input,
                output: call.output,
                cacheWrite: call.cacheWrite,
                cacheRead: call.cacheRead,
                cacheWrite1h: call.cacheWrite1h,
            },
            aggregate: call.aggregate,
            serviceTier: call.serviceTier,
            recordedCostUsd: call.recordedCostUsd,
        }).costUSD;
    };
}

/**
 * The provider's native scan of a session file, folded over its lines as they stream off the disk (a `.jsonl.zst`
 * rollout reads decompressed). The file is never one string: a 2.2 GB session could not be read whole at all.
 */
function nativeOf(resolved: ResolvedTranscript): { native: NativeScan | null; defaultModel: string | null } {
    const scan = resolveHistoryProvider(resolved.provider).reader.scanInsights;

    if (!scan || resolved.source !== "native") {
        return { native: null, defaultModel: null };
    }

    try {
        return scan(readLinesSync(resolved.filePath));
    } catch (err) {
        log.warn({ err, path: resolved.filePath }, "session file unreadable");
        return { native: null, defaultModel: null };
    }
}

/**
 * The cache file for one transcript: its provider, a hash of its file paths, and each file's inode, size
 * and mtime. Another provider's transcript with the same session id, a moved file, or a same-sized file
 * put in its place therefore never answers from this transcript's entry.
 */
export function insightsCacheKey(resolved: ResolvedTranscript): string {
    const files = [...(resolved.extraFiles ?? []), resolved.filePath].map((file) => resolve(file));
    const where = createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 16);
    const stamp = files
        .map((file) => {
            const stat = statSync(file);
            return `${stat.ino}-${stat.size}-${Math.round(stat.mtimeMs)}`;
        })
        .join("_");
    return `insights/${resolved.provider}-${resolved.sessionId}-${where}-${stamp}-v${CACHE_VERSION}.json`;
}

/** A cached entry serves only the transcript it was computed from (a check beside the key, not instead of it). */
export function cachedInsightsFit(
    hit: Pick<SessionInsights, "provider" | "sessionId" | "filePath">,
    resolved: ResolvedTranscript
): boolean {
    return (
        hit.provider === resolved.provider && hit.sessionId === resolved.sessionId && hit.filePath === resolved.filePath
    );
}

/** The verdict for one resolved transcript, from its tail only (cheap even for a huge file). */
async function stuckOf(resolved: ResolvedTranscript, thresholds: StuckThresholds, now: number) {
    const envelope = await transcriptEnvelope(resolved, { limit: STUCK_TURNS }, { boundedTail: true });
    let inputKeys: Map<string, string> | undefined;

    try {
        inputKeys = (await transcriptParser(resolved.provider)).toolInputKeys(readTail(resolved.filePath, TAIL_BYTES));
    } catch (err) {
        log.debug({ err, path: resolved.filePath }, "stuck: no tail for full tool inputs; comparing key arguments");
    }

    return stuckVerdict({
        turns: envelope.turns,
        turnOffset: envelope.nextOffset - envelope.turns.length,
        now,
        thresholds,
        ...(inputKeys ? { inputKeys } : {}),
        terminated: envelope.terminated === "end" || envelope.terminated === "error",
    });
}

/**
 * The stuck verdict as the fleet view's check, with the saved thresholds:
 * `readFleetView({ stuck: fleetStuckCheck })` (`@genesiscz/utils/ai/live-sessions/fleet`).
 */
export const fleetStuckCheck: FleetStuckCheck = async ({ transcript }) => {
    const verdict = await stuckOf(transcript, readStuckThresholds(), Date.now());
    return verdict ? { kind: verdict.kind, detail: verdict.detail } : null;
};

export interface InsightsOptions {
    sessionId: string;
    /** Serve the heavy part from its cache at most this old (a week when unset); 0 recomputes it. */
    maxCacheAgeSeconds?: number;
    now?: number;
    storage?: Storage;
}

/**
 * Timeline, tool analytics and the stuck verdict of one session. The heavy part (every turn and the
 * native scan) is cached per file size and mtime, so an unchanged session answers from disk; the
 * stuck verdict depends on the clock and is always computed fresh from the tail.
 */
export async function sessionInsights(options: InsightsOptions): Promise<SessionInsights> {
    const now = options.now ?? Date.now();
    const storage = options.storage ?? new Storage("hub");
    const resolved = await resolveTranscript(options.sessionId);
    const thresholds = readStuckThresholds();
    const key = insightsCacheKey(resolved);
    const { value, hit } = await cached<SessionInsights>({
        storage,
        key,
        maxAgeSeconds: options.maxCacheAgeSeconds ?? CACHE_MAX_AGE_SECONDS,
        isValid: (stored) => {
            if (cachedInsightsFit(stored, resolved)) {
                return true;
            }

            log.warn(
                { key, cached: { provider: stored.provider, filePath: stored.filePath }, filePath: resolved.filePath },
                "insights cache entry belongs to another transcript; recomputing"
            );
            return false;
        },
        fetch: () => computeInsights({ resolved, thresholds, now }),
    });
    // The same tail read as `tools hub stuck`, so both print one verdict; it depends on the clock, so never cached.
    const stuck = await stuckOf(resolved, thresholds, now);
    log.debug({ key, hit, stuck: stuck?.kind ?? null }, "insights");
    // The note is fixed text, so a cached entry from before a rewording still shows today's wording.
    return {
        ...value,
        pricingNote: INSIGHTS_PRICING_NOTE,
        stuck,
        thresholds,
        generatedAt: new Date(now).toISOString(),
    };
}

/** The cacheable part of `sessionInsights`: everything but the stuck verdict. */
async function computeInsights({
    resolved,
    thresholds,
    now,
}: {
    resolved: ResolvedTranscript;
    thresholds: StuckThresholds;
    now: number;
}): Promise<SessionInsights> {
    // Folded a page of turns at a time: a 2.2 GB session held every turn and the whole file, 15 GB (2026-12-09).
    const { native, defaultModel } = nativeOf(resolved);
    const costFold = new TurnCostFold({ native, defaultModel, price: catalogPricer(resolved.provider) });
    const toolFold = new ToolStatsFold(native);
    let firstPrompt: TranscriptTurn | undefined;
    let turnCount = 0;

    for await (const page of transcriptTurnPages(resolved)) {
        for (const turn of page) {
            costFold.add(turn);
            toolFold.add(turn);
            turnCount += 1;

            if (!firstPrompt && turn.role === "user") {
                firstPrompt = turn;
            }
        }
    }

    const costs = costFold.result();
    const tools = toolFold.result();
    const result: SessionInsights = {
        sessionId: resolved.sessionId,
        provider: resolved.provider,
        filePath: resolved.filePath,
        title: firstPrompt ? firstPrompt.text.split("\n", 1)[0]?.trim().slice(0, 120) || null : null,
        cwd: native?.cwd ?? null,
        branch: native?.branch ?? null,
        turnCount,
        priced: costs.priced,
        pricingNote: INSIGHTS_PRICING_NOTE,
        totals: costs.totals,
        turns: costs.turns,
        tools,
        stuck: null,
        thresholds,
        generatedAt: new Date(now).toISOString(),
    };
    log.debug(
        {
            sessionId: resolved.sessionId,
            turns: result.turnCount,
            sections: result.turns.length,
            tools: result.tools.length,
            priced: result.priced,
        },
        "insights computed"
    );
    return result;
}

export interface StuckOptions {
    /** Check these sessions; none discovers every session active within `maxAgeHours`. */
    sessionIds?: string[];
    thresholds?: StuckThresholds;
    now?: number;
    /** The recently active sessions to check when `sessionIds` is empty; tests pass their own rows. */
    rows?: (hours: number) => Promise<AgentSessionRow[]>;
    /** Session ids a live agent process holds, read once per discovery; tests pass their own. */
    liveSessions?: () => Promise<Set<string>>;
}

/** Session and error pairs this process has already warned about. */
const unreadableWarned = new Set<string>();

/**
 * The hub asks for the same sessions' verdicts on every refresh, so a transcript that stays unreadable warned
 * on each one: 155 lines for two Grok sessions from 2026-10-06 to 2026-10-12 (one never wrote `updates.jsonl`,
 * the other was deleted while the history index still listed it). The first failure per session and error
 * warns; a repeat in the same process logs at debug. The verdict carries the error either way.
 */
function reportUnreadable(sessionId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const key = `${sessionId}\n${message}`;

    if (unreadableWarned.has(key)) {
        log.debug({ sessionId, error: message }, "stuck: transcript still unreadable (warned once already)");
        return;
    }

    unreadableWarned.add(key);
    log.warn({ err, sessionId }, "stuck: transcript unreadable");
}

/** Verdicts for the given sessions, or for every recently active one. A session that fails to read carries `error`. */
export async function stuckSessions(options: StuckOptions = {}): Promise<SessionStuck[]> {
    const now = options.now ?? Date.now();
    const thresholds = options.thresholds ?? readStuckThresholds();
    const targets: {
        resolved: () => Promise<ResolvedTranscript>;
        id: string;
        title: string | null;
        /** Known before the transcript is read for a listed session; null for a bare id. */
        provider: ResolvedTranscript["provider"] | null;
    }[] = [];

    if (options.sessionIds && options.sessionIds.length > 0) {
        // One read of the session folders for every watched id: each lookup alone reads all of them.
        const found = await resolveTranscripts(options.sessionIds);

        for (const [id, answer] of found) {
            targets.push({
                id,
                title: null,
                provider: null,
                resolved: async () => {
                    if (answer instanceof Error) {
                        throw answer;
                    }

                    return answer;
                },
            });
        }
    } else {
        const listRows =
            options.rows ??
            ((hours: number) =>
                listAgentSessionRows({ hours, withUsage: false, maxDiscoveryAgeMs: POLLED_LISTING_REUSE_MS }));
        const rows = await listRows(thresholds.maxAgeHours);
        log.debug({ rows: rows.length, hours: thresholds.maxAgeHours }, "stuck: discovered sessions");

        for (const row of rows.filter((candidate) => !candidate.archived)) {
            targets.push({
                id: row.sessionId,
                title: row.title,
                provider: row.provider,
                resolved: async () => ({
                    provider: row.provider,
                    source: "native",
                    sessionId: row.sessionId,
                    filePath: row.filePath,
                }),
            });
        }
    }

    // Bounded: each target opens its transcript and reads a tail of up to 2 MB, and the list is every
    // recently active session on the machine.
    const results = await concurrentMap({
        items: targets,
        concurrency: STUCK_SCAN_CONCURRENCY,
        fn: async (target): Promise<SessionStuck> => {
            let provider = target.provider;

            try {
                const resolved = await target.resolved();
                provider = resolved.provider;
                return {
                    sessionId: resolved.sessionId,
                    provider: resolved.provider,
                    title: target.title,
                    verdict: await stuckOf(resolved, thresholds, now),
                };
            } catch (err) {
                reportUnreadable(target.id, err);
                return {
                    sessionId: target.id,
                    // A bare id whose transcript was never found has no provider to name.
                    provider: provider ?? "claude",
                    title: target.title,
                    verdict: null,
                    error: err instanceof Error ? err.message : String(err),
                };
            }
        },
    });

    const found = targets.map((target) => results.get(target)).filter((entry) => entry !== undefined);

    if (options.sessionIds && options.sessionIds.length > 0) {
        return found;
    }

    // Discovered from history, so a transcript alone does not prove an agent is still running it.
    let live: Set<string> | null = null;

    try {
        live = await (options.liveSessions ?? openAgentSessionIds)();
    } catch (err) {
        log.warn({ err }, "stuck: the process table could not be read; running is unknown");
    }

    return found.map((entry) => ({ ...entry, running: live ? live.has(entry.sessionId) : null }));
}

export interface HandoffOptions {
    sessionId: string;
    range: HandoffRange;
    /** Overrides for what the transcript cannot say (the hub knows the session's title). */
    title?: string | null;
    cwd?: string | null;
    branch?: string | null;
    account?: string | null;
}

export interface HandoffResult extends HandoffDraft {
    sessionId: string;
    provider: string;
}

/**
 * The session's name as the history index keeps it (a `/rename` title, else its summary). Without
 * it a handoff was named after the session's first prompt, 5,000 turns before the range.
 */
function indexedTitle(provider: string, sessionId: string): string | null {
    const providerId = PROVIDER_ALIASES[provider];

    if (!providerId) {
        return null;
    }

    try {
        const cached = readCachedHistoryTitle({ providerId, sessionId });
        return cleanSessionTitle(cached?.customTitle ?? cached?.summary);
    } catch (error) {
        log.debug({ error, sessionId }, "handoff: the history index has no title for this session");
        return null;
    }
}

/** The windows of a transcript's end that `nativePlace` scans before it reads the whole file. */
const PLACE_WINDOWS = [256 * 1024, 4 * 1024 * 1024, 32 * 1024 * 1024] as const;

/**
 * The session's folder and branch: the last ones a line recorded (`NativeScan`), so a window of the file's end that
 * holds a line with each gives the same answer as the whole file. The whole file is read only when no window does.
 */
function nativePlace(resolved: ResolvedTranscript): { cwd: string | null; branch: string | null } {
    const scan = resolveHistoryProvider(resolved.provider).reader.scanInsights;

    if (!scan || resolved.source !== "native") {
        return { cwd: null, branch: null };
    }

    for (const maxBytes of PLACE_WINDOWS) {
        try {
            const read = readLastLines(resolved.filePath, { maxBytes });
            const { native } = scan(read.lines);

            if (read.wholeFile || (native?.cwd && native.branch)) {
                return { cwd: native?.cwd ?? null, branch: native?.branch ?? null };
            }
        } catch (err) {
            log.warn({ err, path: resolved.filePath }, "handoff: the end of the session file is unreadable");
            return { cwd: null, branch: null };
        }
    }

    log.debug({ path: resolved.filePath }, "handoff: no window of the file's end names both folder and branch");
    const { native } = nativeOf(resolved);
    return { cwd: native?.cwd ?? null, branch: native?.branch ?? null };
}

/** The turns a handoff reads around its range at first; a range that needs more widens it (four times each step). */
const HANDOFF_PAGE_TURNS = 400;

/** The page of turns a handoff of `range` reads with `pad` turns around it: the newest for `last`, around `from`-`to`. */
function handoffPage(resolved: ResolvedTranscript, range: HandoffRange, pad: number) {
    if ("last" in range) {
        return transcriptTurnPage(resolved, { limit: pad });
    }

    const offset = Math.max(0, range.from - 1 - pad);
    return transcriptTurnPage(resolved, { offset, limit: Math.max(0, range.to - offset) + pad });
}

/**
 * The turns a handoff of `range` needs: the smallest page around the range that `handoffWindowHolds` accepts, read
 * through the turn index of a large session, and the session's first work prompt when a draft without a title is named
 * by it.
 */
async function handoffTurns(
    resolved: ResolvedTranscript,
    range: HandoffRange,
    named: boolean
): Promise<{ turns: TranscriptTurn[]; offset: number; firstWorkPrompt?: TranscriptTurn | null }> {
    let pad = HANDOFF_PAGE_TURNS;
    let page = await handoffPage(resolved, range, pad);

    while (!handoffWindowHolds({ ...page, range })) {
        pad *= 4;
        page = await handoffPage(resolved, range, pad);
    }

    log.debug(
        { sessionId: resolved.sessionId, offset: page.offset, turns: page.turns.length, total: page.total },
        "handoff: turns read"
    );

    const inPage = page.offset === 0 ? firstWorkPrompt(page.turns) : undefined;

    if (named || inPage) {
        return { turns: page.turns, offset: page.offset };
    }

    for (let offset = 0; offset < page.total; offset += HANDOFF_PAGE_TURNS) {
        const head = await transcriptTurnPage(resolved, { offset, limit: HANDOFF_PAGE_TURNS });
        const found = firstWorkPrompt(head.turns);

        if (found) {
            return { turns: page.turns, offset: page.offset, firstWorkPrompt: found };
        }
    }

    return { turns: page.turns, offset: page.offset, firstWorkPrompt: null };
}

/**
 * The handoff markdown for a range of one session's prompts. A large session reads its newest turns back to the
 * range, not every turn, and its folder and branch from the end of its file.
 */
export async function sessionHandoff(options: HandoffOptions): Promise<HandoffResult> {
    const resolved = await resolveTranscript(options.sessionId);
    const title = options.title ?? indexedTitle(resolved.provider, resolved.sessionId);
    const read = await handoffTurns(resolved, options.range, Boolean(title?.trim()));
    // The hub passes the folder and branch; only a caller without them reads the file's end for them.
    const place = options.cwd && options.branch ? null : nativePlace(resolved);
    const cwd = options.cwd ?? place?.cwd ?? null;
    const meta: HandoffMeta = {
        sessionId: resolved.sessionId,
        provider: resolved.provider,
        title,
        cwd,
        branch: options.branch ?? place?.branch ?? null,
        resumeCommand: resumeCommandLine(resolved.provider, resolved.sessionId, { account: options.account ?? null }),
    };
    const draft = composeHandoff({ ...read, meta, range: options.range });
    log.debug(
        { sessionId: resolved.sessionId, from: draft.fromNumber, to: draft.toNumber, open: draft.openItems.length },
        "handoff composed"
    );
    return { ...draft, sessionId: resolved.sessionId, provider: resolved.provider };
}

/**
 * `handoff-<session id>-p<from>-<to>.md` inside `dir`, written atomically; `-2`, `-3`… when that name is
 * taken, so a revised draft never replaces an earlier one. Returns the absolute path.
 */
export function saveHandoff(draft: HandoffResult, dir: string): string {
    const folder = resolve(dir);
    mkdirSync(folder, { recursive: true });
    // The id comes from a transcript; a separator in it must not name a folder outside `dir`.
    const id = draft.sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
    const path = reserveHandoffPath(folder, `handoff-${id}-p${draft.fromNumber}-${draft.toNumber}`);
    atomicWriteFileSync(path, draft.markdown);
    log.debug({ path }, "handoff saved");
    return path;
}

/**
 * Claims the first free `<stem>.md`, `<stem>-2.md`… by exclusive creation. Checking for the name and then
 * writing let two composers of the same range pick one name, and the second write replaced the first draft.
 */
export function reserveHandoffPath(folder: string, stem: string): string {
    for (let copy = 1; ; copy++) {
        const path = join(folder, copy === 1 ? `${stem}.md` : `${stem}-${copy}.md`);

        try {
            closeSync(openSync(path, "wx"));
            return path;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
                throw error;
            }
        }
    }
}

/**
 * Posts the draft to the handoff store (`handoff_post`): the markdown is the description, each open
 * item a task. `owner` posts as the human owner (the hub), in the session's folder, instead of as
 * the calling agent.
 */
export function postSessionHandoff(
    draft: HandoffResult,
    options: {
        owner?: boolean;
        cwd?: string | null;
        branch?: string | null;
        /** The project the handoff is for: a name or a repository path (handoff_post `project`). */
        project?: string;
        /** The handoff log and database (tests). */
        store?: Pick<HandoffDeps, "base" | "dbPath">;
    } = {}
): PostHandoffResponse {
    const tasks =
        draft.openItems.length > 0
            ? draft.openItems.map((text) => ({ text }))
            : [{ text: "Continue the session's work from the handoff notes", acceptanceCriteria: "The goal is met" }];
    const response = postHandoff(
        {
            title: draft.title,
            description: draft.markdown,
            tasks,
            refs: [draft.sessionId],
            ...(options.project !== undefined ? { project: options.project } : {}),
        },
        {
            ...options.store,
            ...(options.owner
                ? {
                      by: {
                          ...DASHBOARD_ACTOR,
                          sessionTitle: "hub handoff composer",
                          cwd: options.cwd ?? null,
                          branch: options.branch ?? null,
                      },
                  }
                : {}),
        }
    );
    log.debug({ handoff: response.handoff.id, sessionId: draft.sessionId }, "handoff posted from a session draft");
    return response;
}
