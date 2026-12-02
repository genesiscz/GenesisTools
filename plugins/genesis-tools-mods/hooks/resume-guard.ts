// The resume guard (`mods.resumeGuard`, off by default). An agent's prompt cache lives 5 minutes after its last call,
// so a SendMessage to an agent of this session that is idle for longer makes it write its whole context again at the
// cache-write price, and carry it on every later call. The guard refuses such a send once, with the cost and the two
// ways on; the same send again goes through, until the agent has run again. Over 75 days on one Mac, 687 of 764 such
// resumes missed the cache (README.md, "The resume guard").
//
// An agent that finished is no longer in the engine's list, and a message to it is the common resume: it is found by
// its transcript in this session's folder (seen live on 2026-11-11: the first send to a finished agent was skipped
// as "not-an-agent").
//
// The idle time is the age of the agent's cache: the time since its last answered model request, from the session's
// agent clock (`agent-clock.ts`), or from the last usage row of its transcript when the clock has not seen it (a reload
// of the mods). A session that lost its whole cache (the main loop's own warm request read nothing) makes every agent
// called before that cold, whatever its idle time. The context is the agent's last model call, input plus cache
// read plus cache write plus output, as its `turn.step` stop chunk reported it, or the last usage in its transcript's end. When either
// stays unknown the send goes through: an unknown size is no reason to block.
//
// Each decision on a known size is one `agent-context / agent.resume` event with the exact numbers in its context. A
// message that went through is remembered per agent until that agent's next model response, whose usage becomes one
// `agent-context / agent.resume.result` event: what the resume really wrote to the cache, and whether the cache held.
import type { AgentInfo, ModelUsage, ToolCallInput, TurnUsage } from "claude-code";
import { agentActiveAt, agentCallAt, agentClockTime } from "./agent-clock";
import { sessionDirOf } from "./agents-band";
import { loopModel, loopModelOf, noteLoopModel } from "./loop-model";
import {
    METRICS_SPOOL_VERSION,
    type MetricDefinition,
    RESUME_DEFINITION,
    RESUME_RESULT_DEFINITION,
    type SpoolEvent,
    spoolEvents,
} from "./metrics";
import {
    appendJsonl,
    type Feature,
    type Host,
    isRecord,
    jsonOf,
    logMod,
    type ModsSettings,
    serialByKey,
    sessionMessages,
    settingsOf,
} from "./shared";

export type ResumeSettings = ModsSettings["resumeGuard"];

/** Each agent's context at its last model call, from `turn.step`'s usage, by agent id. */
const contexts = new Map<string, number>();
/**
 * The refusals the agent has not yet answered by running: when, the size the refusal named, and how many messages of
 * the person the session held then (to tell whether the person asked for the resend), by agent id.
 */
const refusals = new Map<string, { at: number; tokens: number; idleMs: number; personMessages: number | undefined }>();

/** Whether a send is the first try at an agent or the one after a refusal the agent has not answered by running. */
export type ResumeAttempt = "first" | "after-refusal";
/** Who decided a send after a refusal: the person, by a message since the refusal, or the model on its own. */
export type ResumeBy = "user" | "model";

/** The main loop's request in flight and its last answered one: when each was sent, and the context it held. */
const mainLoop: { stepAt?: number; lastCall?: { at: number; tokens: number } } = {};
/**
 * When a request of the main loop, sent while its own cache was still warm, read none of its context from the cache:
 * the session lost its prompt cache then (measured 2026-11-30: a usage-limit stop and a switch to another account,
 * after which 18 of 26 "warm" agent resumes read nothing; the API named the reason `previous_message_not_found`). An
 * agent whose last call came before it is cold, however short its idle time.
 */
let cacheLostAt: number | undefined;
/** How long a prompt cache lives after the request that last read or wrote it. */
const CACHE_LIFE_MS = 300_000;

/** A message the guard let through, waiting for the agent's next model response to show what the resume cost. */
interface PassedResume {
    agent: ResumeTarget;
    outcome: Exclude<ResumeOutcome, "refused">;
    attempt: ResumeAttempt;
    by: ResumeBy | undefined;
    idleMs: number;
    /** The context at the agent's last call before the pause. */
    contextBefore: number;
}

/** The passed messages whose result is not recorded yet, by agent id: one result per passed message. */
const passed = new Map<string, PassedResume>();

/** A loop in these states makes its calls now, so its cache is warm. */
const RUNNING = new Set(["pending", "running"]);
/** How much of a transcript's end is searched for the last usage; the engine cuts a run's output at 4 MiB. */
const TAIL_BYTES = 1_048_576;
/** What a fresh general-purpose agent's first call held, measured over 75 days (README.md). */
const FRESH_START_K = 66;

/** The tokens a call's context held: what it read uncached, read from the cache, wrote to it, and produced. */
export function contextTokens(usage: ModelUsage): number {
    return usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens + usage.output_tokens;
}

/** SendMessage's `to` without the ` [ref]` a listing may append to a name; undefined when it is no text. */
export function recipientOf(to: unknown): string | undefined {
    if (typeof to !== "string") {
        return undefined;
    }

    const bare = to.replace(/\s*\[[^\]]*\]\s*$/, "").trim();

    return bare || undefined;
}

/** The agents of the session `to` names: by name, else by id, else a teammate by the name part of its address. */
export function agentsNamed(agents: readonly AgentInfo[], to: string): AgentInfo[] {
    const byName = agents.filter((agent) => agent.name === to);

    if (byName.length > 0) {
        return byName;
    }

    const byId = agents.filter((agent) => agent.id === to);

    if (byId.length > 0) {
        return byId;
    }

    return agents.filter((agent) => agent.teammateId?.split("@")[0] === to);
}

const USAGE_FIELDS = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"];

function countOf(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * The context of the last model call in a transcript's end, or undefined when that end holds none. A compaction after
 * that call ends the search: the agent holds the compacted context now, which the boundary row states
 * (`compactMetadata.postTokens`, as the readers' `claude-tail-usage.ts` reads it), else it is unknown. The usage
 * before the boundary is the old, larger context and would refuse an agent that is small now.
 */
export function lastContextOf(tail: string): number | undefined {
    return lastCallOf(tail)?.tokens;
}

/**
 * The last model call in a transcript's end: its context, and when it was answered (the row's `timestamp`, when it
 * has one). A compaction boundary gives the compacted size and no time.
 */
export function lastCallOf(tail: string): { tokens: number | undefined; at?: number } | undefined {
    const lines = tail.split("\n");

    for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index] ?? "";

        if (line.includes('"compact_boundary"')) {
            const boundary = jsonOf(line);

            if (isRecord(boundary) && boundary.subtype === "compact_boundary") {
                const post = isRecord(boundary.compactMetadata) ? boundary.compactMetadata.postTokens : undefined;

                return { tokens: typeof post === "number" && post > 0 ? post : undefined };
            }
        }

        if (!line.includes('"usage"')) {
            continue;
        }

        // The first line of a byte-cut end is half a row, which reads as none.
        const row = jsonOf(line);
        const message = isRecord(row) && isRecord(row.message) ? row.message : undefined;
        const usage = message && isRecord(message.usage) ? message.usage : undefined;
        const tokens = usage ? USAGE_FIELDS.reduce((sum, field) => sum + countOf(usage[field]), 0) : 0;

        if (tokens > 0) {
            const at = isRecord(row) && typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;

            return Number.isFinite(at) ? { tokens, at } : { tokens };
        }
    }

    return undefined;
}

/** The agent a message goes to: one the engine lists, or a finished one known by its transcript. */
export type ResumeTarget = Pick<AgentInfo, "id" | "status" | "type"> & { name?: string; teammateId?: string };

export type ResumeOutcome = "refused" | "resent" | "passed-warm" | "passed-small";

/** What the guard knows of the agent a message goes to. */
export interface ResumeFacts {
    status: string;
    isTeammate: boolean;
    idleMs: number | undefined;
    tokens: number | undefined;
    /** A refusal for this agent that it has not answered by running since. */
    isRefused: boolean;
    /** The session lost its prompt cache after the agent's last call (`cacheLostAt`). */
    isCacheLost: boolean;
}

/** Why the guard decided as it did; `idle-unknown` and `size-unknown` ask the transcript before they stand. */
export type ResumeReason =
    | "teammates-off"
    | "running"
    | "sent-again"
    | "idle-unknown"
    | "warm"
    | "size-unknown"
    | "small"
    | "cold-and-large"
    | "cache-lost";

export interface ResumeDecision {
    refuse: boolean;
    reason: ResumeReason;
    /** The metric's outcome; undefined for a skip the metric does not count. */
    outcome: ResumeOutcome | undefined;
}

/** Whether a message to an agent with these facts is refused. Unknown facts never refuse. */
export function decideResume(settings: ResumeSettings, facts: ResumeFacts): ResumeDecision {
    const pass = (reason: ResumeReason, outcome: ResumeOutcome | undefined): ResumeDecision => ({
        refuse: false,
        reason,
        outcome,
    });

    if (facts.isTeammate && !settings.teammates) {
        return pass("teammates-off", undefined);
    }

    if (RUNNING.has(facts.status)) {
        return pass("running", "passed-warm");
    }

    if (facts.isRefused) {
        return pass("sent-again", "resent");
    }

    if (facts.idleMs === undefined) {
        return pass("idle-unknown", undefined);
    }

    const isIdleShort = facts.idleMs < settings.idleSeconds * 1000;

    if (isIdleShort && !facts.isCacheLost) {
        return pass("warm", "passed-warm");
    }

    if (facts.tokens === undefined) {
        return pass("size-unknown", undefined);
    }

    if (facts.tokens < settings.minTokens) {
        return pass("small", "passed-small");
    }

    return { refuse: true, reason: isIdleShort ? "cache-lost" : "cold-and-large", outcome: "refused" };
}

/** Share of the context before the pause that the next call read from the cache: a hit at 90% or more, a miss at 10% or less. */
const HIT_SHARE = 0.9;
const MISS_SHARE = 0.1;

/** How much of `expected` tokens the cache held (`hit`, `partial`, `miss`); the session-analyzer's `agent-resumes.ts` rule. */
export function cacheOutcome(expected: number, cacheRead: number): "hit" | "partial" | "miss" {
    if (expected <= 0) {
        return "miss";
    }

    const share = cacheRead / expected;

    if (share >= HIT_SHARE) {
        return "hit";
    }

    return share <= MISS_SHARE ? "miss" : "partial";
}

/** The `idleSeconds` dim: `<5m`, `5-15m`, `15-60m` or `60m+`. */
export function idleBucket(idleMs: number): string {
    const minutes = idleMs / 60_000;

    if (minutes < 5) {
        return "<5m";
    }

    if (minutes < 15) {
        return "5-15m";
    }

    return minutes < 60 ? "15-60m" : "60m+";
}

/** The text the model reads as the refused call's error. No price: the plugin holds no price table. */
export function refusalText({
    name,
    idleMs,
    tokens,
    settings,
    cacheLostMsAgo,
}: {
    name: string;
    idleMs: number;
    tokens: number;
    settings: ResumeSettings;
    /** Set when the refusal is for a cache the session lost, not for the idle time: how long ago it was lost. */
    cacheLostMsAgo?: number;
}): string {
    const k = `${Math.round(tokens / 1000)}k`;
    const first =
        cacheLostMsAgo === undefined
            ? `Not sent (resume guard, once): ${name} is idle for ${minSec(idleMs)} and holds about ${k} tokens of context. An agent's prompt cache lives 5 minutes, so this message makes it write all ${k} tokens again (cache-write price), then carry them on every later call. A fresh agent starts at about ${FRESH_START_K}k tokens.`
            : `Not sent (resume guard, once): ${name} is idle for only ${minSec(idleMs)}, but this session lost its prompt cache ${minSec(cacheLostMsAgo)} ago, after that agent's last call: the main loop's own next request read none of its context from the cache (a usage-limit stop or a switch to another account does that). ${name} holds about ${k} tokens of context, so this message makes it write all ${k} tokens again (cache-write price), then carry them on every later call. A fresh agent starts at about ${FRESH_START_K}k tokens.`;

    return [
        first,
        `- If the follow-up needs most of what ${name} already knows, send the same message again: it goes through.`,
        "- If it needs less than about half of it, start a new agent and put what it needs in the brief (files, findings, commit SHAs).",
        `Thresholds: mods.resumeGuard.idleSeconds=${settings.idleSeconds}, mods.resumeGuard.minTokens=${settings.minTokens}.`,
    ].join("\n");
}

/** `7 min 0 s`. */
function minSec(ms: number): string {
    const seconds = Math.floor(ms / 1000);

    return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** The agent's transcript: `subagents/agent-<id>.jsonl`, or a workflow agent's one folder further down. */
async function transcriptOf(host: Host, agentId: string): Promise<string | undefined> {
    const dir = await sessionDirOf(host);

    if (!dir) {
        return undefined;
    }

    const direct = `${dir}/subagents/agent-${agentId}.jsonl`;

    if (await host.exists(direct).catch(() => false)) {
        return direct;
    }

    const runs = (await host.list(`${dir}/subagents/workflows`).catch(() => [])).filter((run) => run.kind === "dir");
    const paths = runs.map((run) => `${dir}/subagents/workflows/${run.name}/agent-${agentId}.jsonl`);
    const held = await Promise.all(paths.map((path) => host.exists(path).catch(() => false)));

    return paths.find((_, index) => held[index]);
}

/** An agent id as Claude Code makes them; a session name or a sentence is none. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,79}$/;

/** A finished agent of this session the engine no longer lists, by the transcript its id names; else undefined. */
async function finishedAgent(host: Host, id: string): Promise<ResumeTarget | undefined> {
    if (!AGENT_ID.test(id)) {
        return undefined;
    }

    const path = await transcriptOf(host, id);

    if (!path) {
        return undefined;
    }

    const meta = jsonOf(await host.read(path.replace(/\.jsonl$/, ".meta.json")).catch(() => undefined));
    const type = isRecord(meta) && typeof meta.agentType === "string" ? meta.agentType : "unknown";
    const team = isRecord(meta) && typeof meta.teamName === "string" ? meta.teamName : undefined;

    return { id, status: "completed", type, ...(team ? { teammateId: `${id}@${team}` } : {}) };
}

/** What the agent's transcript says of its last activity and its last call's context, for the facts not known. */
async function readTranscript(
    host: Host,
    agentId: string,
    want: { idle: boolean; tokens: boolean }
): Promise<{
    path: string | undefined;
    mtimeMs?: number;
    tokens?: number;
    /** When the last usage row in the end was written: the agent's last answered call. */
    callAt?: number;
    tail?: string;
    /** The bytes searched for the last usage, and the transcript's size when the cap left its start unread. */
    searched?: { capBytes: number; sizeBytes: number | null; isCapped: boolean };
}> {
    const path = await transcriptOf(host, agentId);

    if (!path) {
        return { path };
    }

    const stat = want.idle || want.tokens ? await host.stat(path).catch(() => undefined) : undefined;
    const done =
        want.tokens || want.idle
            ? await host.run(["tail", "-c", String(TAIL_BYTES), path], { timeoutMs: 5_000 }).catch(() => undefined)
            : undefined;
    const tail =
        done === undefined ? undefined : done.exitCode !== 0 ? "failed" : done.isStdoutTruncated ? "cut" : "read";
    const last = tail === "read" && done ? lastCallOf(done.stdout) : undefined;
    const tokens = last?.tokens;
    const sizeBytes = stat?.size ?? null;
    // `tail -c` read the last TAIL_BYTES only: a usage row before them, or cut at their start, is not seen.
    const isCapped = sizeBytes === null || sizeBytes > TAIL_BYTES;
    const searched = done === undefined ? undefined : { capBytes: TAIL_BYTES, sizeBytes, isCapped };

    return {
        path,
        mtimeMs: stat?.mtimeMs,
        tokens,
        callAt: last?.at,
        tail: tail === "read" && isCapped ? "read-capped" : tail,
        searched,
    };
}

/** One event of `definition` in the `tools metrics` spool. */
async function spool(
    host: Host,
    definition: MetricDefinition,
    event: Omit<SpoolEvent, "v" | "project" | "metric">
): Promise<void> {
    const home = (await host.env("GENESIS_TOOLS_HOME")) ?? (await host.env("HOME"));

    if (!home) {
        return;
    }

    await spoolEvents({
        append: (path, record) => appendJsonl(host, path, record),
        report: ({ error, ...failure }) =>
            logMod(host, "resume-guard", { event: "metrics-failed", ...failure, error: String(error) }),
        home,
        definition,
        events: [
            {
                v: METRICS_SPOOL_VERSION,
                project: definition.define.project,
                metric: definition.define.metric,
                ...event,
            },
        ],
        at: event.at,
    });
}

function kindOf(agent: ResumeTarget): "subagent" | "teammate" {
    return agent.teammateId === undefined ? "subagent" : "teammate";
}

/** One `agent-context / agent.resume` event, the exact numbers in its context; a failure never reaches the call. */
async function report(
    host: Host,
    facts: {
        agent: ResumeTarget;
        outcome: ResumeOutcome;
        reason: ResumeReason;
        attempt: ResumeAttempt;
        by: ResumeBy | undefined;
        tokens: number;
        idleMs: number;
        at: number;
        settings: ResumeSettings;
        /** The refusal this send follows: when it was made. */
        refusedAt: number | undefined;
    }
): Promise<void> {
    await spool(host, RESUME_DEFINITION, {
        at: facts.at,
        value: facts.tokens,
        dims: {
            session: await host.sessionId(),
            agent: facts.agent.id,
            agentType: facts.agent.type,
            kind: kindOf(facts.agent),
            idleSeconds: idleBucket(facts.idleMs),
            outcome: facts.outcome,
            model: await loopModel(host, facts.agent.id),
            ...(facts.agent.name ? { name: facts.agent.name } : {}),
            attempt: facts.attempt,
            ...(facts.by ? { by: facts.by } : {}),
        },
        context: {
            idleSeconds: Math.round(facts.idleMs / 1000),
            contextTokens: facts.tokens,
            thresholds: { idleSeconds: facts.settings.idleSeconds, minTokens: facts.settings.minTokens },
            reason: facts.reason,
            ...(facts.refusedAt === undefined
                ? {}
                : { refusedSecondsBefore: Math.round((facts.at - facts.refusedAt) / 1000) }),
            ...(cacheLostAt === undefined
                ? {}
                : { cacheLostSecondsBefore: Math.round((facts.at - cacheLostAt) / 1000) }),
        },
    });
}

/** The `agent-context / agent.resume.result` event of a passed message: the agent's next response's real cost. */
async function reportResult(host: Host, resume: PassedResume, usage: TurnUsage, at: number): Promise<void> {
    await spool(host, RESUME_RESULT_DEFINITION, {
        at,
        value: usage.cache_creation_input_tokens,
        dims: {
            session: await host.sessionId(),
            agent: resume.agent.id,
            agentType: resume.agent.type,
            kind: kindOf(resume.agent),
            model: usage.model || loopModelOf(resume.agent.id),
            idleSeconds: idleBucket(resume.idleMs),
            decision: resume.outcome,
            cache: cacheOutcome(resume.contextBefore, usage.cache_read_input_tokens),
            attempt: resume.attempt,
            ...(resume.by ? { by: resume.by } : {}),
        },
        context: {
            idleSeconds: Math.round(resume.idleMs / 1000),
            contextBefore: resume.contextBefore,
            input: usage.input_tokens,
            cacheRead: usage.cache_read_input_tokens,
            cacheWrite: usage.cache_creation_input_tokens,
            output: usage.output_tokens,
        },
    });
}

/**
 * The guard on a tool call: the refusal text for a SendMessage that would resume a cold, large agent the first time,
 * else undefined. Any other tool, and every call while the mod is off, costs one test and at most one cached read.
 */
export async function guardResume(host: Host, e: ToolCallInput): Promise<string | undefined> {
    if (e.tool !== "SendMessage") {
        return undefined;
    }

    const settings = (await settingsOf(host)).resumeGuard;

    if (!settings.enabled) {
        return undefined;
    }

    const to = recipientOf(e.to);
    const log = (record: Record<string, unknown>) =>
        logMod(host, "resume-guard", { to: to ?? null, ...record }).catch(() => undefined);

    if (typeof e.message !== "string") {
        await log({ decision: "skipped", reason: e.message === undefined ? "subscription" : "structured" });
        return undefined;
    }

    const matches = to ? agentsNamed(await host.agents().catch(() => []), to) : [];
    const agent: ResumeTarget | undefined =
        matches.length === 1 ? matches[0] : matches.length === 0 && to ? await finishedAgent(host, to) : undefined;

    if (!agent) {
        const dir = await sessionDirOf(host).catch(() => undefined);
        const direct = dir && to ? `${dir}/subagents/agent-${to}.jsonl` : undefined;
        await log({
            decision: "skipped",
            reason: matches.length > 1 ? "ambiguous" : "not-an-agent",
            // Why a finished agent's transcript was not found, when the name looked like an agent id.
            looked: direct ?? null,
            found: direct ? await host.exists(direct).catch((error) => String(error)) : null,
        });
        return undefined;
    }

    return deciding.run(agent.id, () => decideFor(host, { agent, to, settings, log }));
}

/**
 * Each agent's decision still running: a second send to the same agent waits for it, so it sees that refusal. The
 * refusal is published after several awaits (the transcript, the log, the report); two sends at once both read no
 * refusal and both refused, and a retry made while the first refusal was still being written was refused again.
 */
const deciding = serialByKey<string>();

/** The decision on one send to `agent`: the refusal text, or undefined to let it through. */
async function decideFor(
    host: Host,
    {
        agent,
        to,
        settings,
        log,
    }: {
        agent: ResumeTarget;
        to: string | undefined;
        settings: ResumeSettings;
        log: (record: Record<string, unknown>) => Promise<unknown>;
    }
): Promise<string | undefined> {
    const now = agentClockTime.now();
    const activeAt = agentActiveAt(agent.id);
    const callAt = agentCallAt(agent.id);
    const held = refusals.get(agent.id);
    const isRefused = held !== undefined && (activeAt === undefined || activeAt <= held.at);

    if (held && !isRefused) {
        refusals.delete(agent.id);
    }

    // The cache's age is the time since the agent's last answered request, not since a tool call or a turn end.
    const cacheLost = (idleMs: number | undefined) =>
        idleMs !== undefined && cacheLostAt !== undefined && now - idleMs < cacheLostAt;
    let facts: ResumeFacts = {
        status: agent.status,
        isTeammate: agent.teammateId !== undefined,
        idleMs: callAt === undefined ? undefined : now - callAt,
        tokens: contexts.get(agent.id),
        isRefused,
        isCacheLost: false,
    };
    facts.isCacheLost = cacheLost(facts.idleMs);
    let decision = decideResume(settings, facts);
    const sources: Record<string, unknown> = {
        idleFrom: facts.idleMs === undefined ? null : "clock-call",
        tokensFrom: facts.tokens === undefined ? null : "step",
    };

    if (decision.reason === "idle-unknown" || decision.reason === "size-unknown") {
        const read = await readTranscript(host, agent.id, {
            idle: facts.idleMs === undefined,
            tokens: facts.tokens === undefined,
        });
        // After a reload: the transcript's last answered call, else the clock's last activity, else the file's age.
        const idleFrom =
            facts.idleMs !== undefined
                ? undefined
                : read.callAt !== undefined
                  ? { ms: now - read.callAt, from: "transcript-call" }
                  : activeAt !== undefined
                    ? { ms: now - activeAt, from: "clock-activity" }
                    : read.mtimeMs !== undefined
                      ? { ms: now - read.mtimeMs, from: "transcript-mtime" }
                      : undefined;
        facts = {
            ...facts,
            idleMs: facts.idleMs ?? (idleFrom === undefined ? undefined : Math.max(0, idleFrom.ms)),
            tokens: facts.tokens ?? read.tokens,
        };
        facts.isCacheLost = cacheLost(facts.idleMs);
        sources.idleFrom ??= idleFrom?.from ?? null;
        sources.tokensFrom ??= read.tokens === undefined ? null : "transcript";
        sources.transcript = read.path ?? null;
        sources.tail = read.tail ?? null;

        // A capped read that found no usage may have missed it: the log says how much was searched of how much.
        if (read.searched && read.tokens === undefined && facts.tokens === undefined) {
            sources.searched = read.searched;
        }

        decision = decideResume(settings, facts);
    }

    const tokens = facts.tokens ?? held?.tokens;
    // A send after a refusal passes before its idle time is asked for: it is the refusal's, plus the time since.
    const idleMs =
        facts.idleMs ?? (isRefused && held ? held.idleMs + (now - held.at) : RUNNING.has(agent.status) ? 0 : undefined);
    const attempt: ResumeAttempt = isRefused ? "after-refusal" : "first";
    const by = isRefused && held ? await resentBy(host, held.personMessages) : undefined;
    await log({
        decision: decision.refuse ? "refused" : decision.outcome === "resent" ? "passed-after-refusal" : "skipped",
        reason: decision.reason,
        agent: agent.id,
        name: agent.name ?? null,
        status: agent.status,
        kind: facts.isTeammate ? "teammate" : "subagent",
        idleSeconds: idleMs === undefined ? null : Math.round(idleMs / 1000),
        tokens: tokens ?? null,
        attempt,
        by: by ?? null,
        cacheLostSecondsAgo: cacheLostAt === undefined ? null : Math.round((now - cacheLostAt) / 1000),
        ...sources,
    });

    if (decision.outcome !== undefined && tokens !== undefined && idleMs !== undefined) {
        await report(host, {
            agent,
            outcome: decision.outcome,
            reason: decision.reason,
            attempt,
            by,
            tokens,
            idleMs,
            at: now,
            settings,
            refusedAt: isRefused ? held?.at : undefined,
        }).catch(() => undefined);

        // The first passed message waits for the agent's next response; a second one before it adds nothing.
        if (decision.outcome !== "refused" && !passed.has(agent.id)) {
            passed.set(agent.id, { agent, outcome: decision.outcome, attempt, by, idleMs, contextBefore: tokens });
        }
    }

    if (!decision.refuse || facts.tokens === undefined || facts.idleMs === undefined) {
        return undefined;
    }

    refusals.set(agent.id, {
        at: now,
        tokens: facts.tokens,
        idleMs: facts.idleMs,
        personMessages: await personMessageCount(host),
    });

    return refusalText({
        name: agent.name ?? to ?? agent.id,
        idleMs: facts.idleMs,
        tokens: facts.tokens,
        settings,
        cacheLostMsAgo: decision.reason === "cache-lost" && cacheLostAt !== undefined ? now - cacheLostAt : undefined,
    });
}

/**
 * A message of the session that is not the person's: an engine or harness note (`<task-notification>`,
 * `<system-reminder>`, `<command-name>`, `[Request interrupted ...]`) or a note a mod appended as a user message.
 */
const NOT_A_PERSON = /^\s*(?:<|\[|The genesis-tools-mods )/;

/** How many messages the person wrote in this session so far; undefined when the session's messages cannot be read. */
async function personMessageCount(host: Host): Promise<number | undefined> {
    const messages = await sessionMessages(host).catch(() => undefined);

    if (!messages) {
        return undefined;
    }

    return messages.filter(
        (message) => message.role === "user" && message.text.trim() && !NOT_A_PERSON.test(message.text)
    ).length;
}

/**
 * Who decided a send that follows a refusal: `user` when the person wrote a message since the refusal (the model then
 * resends because it was told to), else `model` (it judged the follow-up needs the agent's context). Undefined when
 * the messages could not be counted at either end.
 */
async function resentBy(host: Host, before: number | undefined): Promise<ResumeBy | undefined> {
    if (before === undefined) {
        return undefined;
    }

    const now = await personMessageCount(host);

    if (now === undefined) {
        return undefined;
    }

    return now > before ? "user" : "model";
}

/**
 * The main loop's answered request: when its own cache was warm (its previous request less than 5 minutes before) and
 * it read 10% or less of its previous context from the cache, the session lost its cache at this request's start.
 */
export function noteMainStep(usage: TurnUsage | null, sentAt: number): { isCacheLost: boolean } {
    if (!usage || contextTokens(usage) - usage.output_tokens <= 0) {
        return { isCacheLost: false };
    }

    const previous = mainLoop.lastCall;
    mainLoop.lastCall = { at: sentAt, tokens: contextTokens(usage) };
    const isCacheLost =
        previous !== undefined &&
        sentAt - previous.at < CACHE_LIFE_MS &&
        cacheOutcome(previous.tokens, usage.cache_read_input_tokens) === "miss";

    if (isCacheLost) {
        cacheLostAt = sentAt;
    }

    return { isCacheLost };
}

export const resumeGuard: Feature = {
    guardTool: guardResume,
    async beforeStep(_host, e) {
        if (e.agentId === undefined) {
            mainLoop.stepAt = agentClockTime.now();
        }
    },
    afterMainStep(host, usage) {
        const sentAt = mainLoop.stepAt ?? agentClockTime.now();
        mainLoop.stepAt = undefined;
        const before = mainLoop.lastCall;

        if (noteMainStep(usage, sentAt).isCacheLost && usage) {
            void logMod(host, "resume-guard", {
                decision: "cache-lost",
                previousCallSecondsBefore: before ? Math.round((sentAt - before.at) / 1000) : null,
                contextBefore: before?.tokens ?? null,
                cacheRead: usage.cache_read_input_tokens,
                cacheWrite: usage.cache_creation_input_tokens,
                model: usage.model,
            }).catch(() => undefined);
        }
    },
    afterStep(host, e, usage) {
        if (!usage) {
            return;
        }

        contexts.set(e.agentId, contextTokens(usage));
        noteLoopModel(e.agentId, usage.model);
        const resume = passed.get(e.agentId);

        if (resume) {
            passed.delete(e.agentId);
            void reportResult(host, resume, usage, agentClockTime.now()).catch(() => undefined);
        }
    },
    // A compacted agent holds a new, smaller context: a refusal after it reads the size again.
    compacted(_host, agentId) {
        if (agentId !== undefined) {
            contexts.delete(agentId);
        }
    },
};

/** A test starts a different session. */
export function forgetResumeGuard(): void {
    contexts.clear();
    refusals.clear();
    passed.clear();
    deciding.clear();
    mainLoop.stepAt = undefined;
    mainLoop.lastCall = undefined;
    cacheLostAt = undefined;
}
