// The live agents band: the working subagents with their model, what they are for, how long they have run, how long
// since their last tool call, and how many tool calls they made. The engine's agents panel shows none of the first
// three, and a subagent past `mods.agentsBand.warnMinutes` turns red. Up to three agents show as rows; more fold
// into one `▸ 8 agents` line that a press opens. A press on an agent opens the Agents sidebar on it: its recent tool
// calls, what it said last, and actions (message it, ask about it, stop it, copy its id or transcript path).
//
// The model and start come from `agent.spawn`'s answer; for an agent spawned before this module loaded (a reload, or
// a resumed session) from the `agent-<id>.meta.json` Claude Code writes beside its transcript. The tool calls come
// from the subagent's own `tool.call`s, and its idle time from the session's agent clock (`agent-clock.ts`), which the
// resume guard reads too.
//
// The session's codex and grok workers (`tools codex spawn`, `tools grok spawn`) are not Claude Code subagents, so
// `$.agent.list()` never has them. They come from `tools hub agents --session <id> --workers --json` on the band's timer, at
// most every 30 s, and show as rows of their own. Only a session that ran `tools codex spawn` or `tools grok spawn`
// (its transcript says so, or a Bash call did it since) asks at all: on 2026-10-27 every open session asked, and 40
// sessions started 14 `tools hub` processes per 10 s on a Mac already at load 300.
import type { AgentInfo, AgentSpawnInput, AgentSpawnResult, ElementTable, RenderElement } from "claude-code";
import type { SpawnedAgents } from "../types";
import { agentActiveAt, forgetAgentClock } from "./agent-clock";
import { genesisProbe } from "./genesis";
import { liveAgo, liveSince } from "./live";
import { bareDescription, modelLabel } from "./model-label";
import { type Feature, type Host, isRecord, jsonOf, logMod, paceAfter, settingsOf } from "./shared";
import { cliLacks } from "./shared-run";
import {
    actionRow,
    dimNote,
    divider,
    headerRow,
    type Kit,
    listRow,
    plural,
    sectionTitle,
    sidebarFrame,
} from "./sidebar";
import { toolLabel } from "./spinner";

export const AGENTS_PANE = "mods-agents";

export let spawned: SpawnedAgents = {};
const activity = new Map<string, { lastTool: string; tools: number; recent: Recent[] }>();
/** What `agent-<id>.meta.json` said; null once read and found without a model. */
export const metas = new Map<string, { model: string; at?: number } | null>();
const pendingMetas = new Map<string, Promise<void>>();
const transcripts = new Map<string, string>();
let refreshing: Promise<void> | undefined;
/** The end of each agent's transcript: its last words, read at most every 5 s. */
/** What the selected agent said last, with the transcript's size and mtime the tail was read at. */
const tails = new Map<string, { at: number; said: string; mark?: string }>();
const BUSY = new Set(["pending", "running", "waiting"]);
const MAX_ROWS = 6;
const FOLD_OVER = 3;
/** The session's transcript folder, `<projects>/<encoded cwd>/<session id>`, from a classic hook's `transcript_path`. */
let sessionDir: string | undefined;
/** When the projects folder was last searched for the session's transcript, so a session without one is searched once a minute. */
let sessionDirSearchedAt = 0;
/** The person's fold of the band; null folds it past `FOLD_OVER` agents. */
let expanded: boolean | null = null;
let selected: string | undefined;

/** A running codex or grok worker this session started, as `tools hub agents` reported it. */
export interface SessionWorker {
    name: string;
    harness: string;
    model: string | undefined;
    startedAt: number | undefined;
    lastAt: number | undefined;
    toolCalls: number;
}

let workers: SessionWorker[] = [];
/** When the workers may be read again; 0 asks at the next tick. */
let workersAt = 0;
const WORKERS_EVERY_MS = 30_000;
/** With no worker running, a new spawn is seen by `beforeTool` at once, so the timer only catches one started elsewhere. */
const NO_WORKERS_EVERY_MS = 5 * 60_000;
/** Failed or timed-out reads in a row; each doubles the wait before the next (`workersRetryMs`). */
let workersFailures = 0;
/** The installed CLI is older than `tools hub agents --workers`: the whole tree is asked, as before. */
let workersFlagMissing = false;

/**
 * The wait after `failures` failed reads in a row: 30 s, 60 s, 120 s ... at most 5 minutes. On 2026-11-02 a stalled
 * `ps` made every read run into its 15 s timeout, and the next tick started the same read about 15 s after the kill:
 * 84 killed `tools hub agents` processes in two sessions in an hour, on a Mac that was already stalled.
 */
export function workersRetryMs(failures: number): number {
    return Math.min(WORKERS_EVERY_MS * 2 ** Math.max(0, failures - 1), NO_WORKERS_EVERY_MS);
}
const SPAWNS_WORKERS = /\btools (codex|grok) spawn\b/;
/** Whether this session started a worker; undefined until its transcript was read. */
let startsWorkers: boolean | undefined;

interface Recent {
    label: string;
    at: number;
}

/** Discover metadata and transcript tails from session start, a timer or a press, never a render. */
export function refreshAgentDetails(host: Host): Promise<void> {
    refreshing ??= (async () => {
        if (!(await settingsOf(host)).agentsBand.enabled) {
            return;
        }

        await loadWorkers(host);
        const list = (await host.agents().catch(() => [])).filter((agent) => !agent.teammateId);
        await Promise.all(
            list.map(async (agent) => {
                const path = await transcriptOf(host, agent.id);

                if (path) {
                    transcripts.set(agent.id, path);
                }

                if (!spawned[agent.id]?.model) {
                    await loadMeta(host, agent.id).catch(() => undefined);
                }
            })
        );
        const chosen = list.find((agent) => agent.id === selected) ?? list[0];

        if (chosen) {
            await loadTail(host, chosen.id).catch(() => undefined);
            host.redraw("agents-band");
        }
    })()
        .catch((error: unknown) => logMod(host, "agents", { event: "details-failed", error: String(error) }))
        .finally(() => {
            refreshing = undefined;
        });

    return refreshing;
}

export const agentsBand: Feature = {
    panelOnly: true,
    async start(host) {
        host.every(10_000, () => {
            void refreshAgentDetails(host);
        });
        await refreshAgentDetails(host);
    },
    beforeTool(host, e) {
        const command = "command" in e ? e.command : undefined;

        if (!startsWorkers && typeof command === "string" && SPAWNS_WORKERS.test(command)) {
            startsWorkers = true;
            workersAt = 0;
            void rememberStartsWorkers(host, true);
        }

        if (e.agentId !== undefined) {
            const before = activity.get(e.agentId);
            const now = Date.now();
            activity.set(e.agentId, {
                lastTool: e.tool,
                tools: (before?.tools ?? 0) + 1,
                recent: [...(before?.recent ?? []), { label: toolLabel(e.tool, e), at: now }].slice(-12),
            });
        }

        return undefined;
    },
    sidebars: [{ id: AGENTS_PANE, title: "Agents", draw: agentsPane }],
    commands: [
        {
            name: "mod-agents",
            description: "The Agents sidebar: every subagent with its model, recent tools, last words and actions",
            async run(host) {
                await host.togglePane(AGENTS_PANE, "Agents", "command");
                await refreshAgentDetails(host);

                return {};
            },
        },
    ],
};

function timeOf(value: unknown): number | undefined {
    const at = typeof value === "string" ? Date.parse(value) : Number.NaN;

    return Number.isFinite(at) ? at : undefined;
}

/** The running workers of one session in `tools hub agents --json` output; [] for output it cannot read. */
export function workersOf(stdout: string, sessionId: string): SessionWorker[] {
    const parsed = jsonOf(stdout);
    const parents = isRecord(parsed) && Array.isArray(parsed.parents) ? parsed.parents : [];
    const parent = parents.find((entry) => isRecord(entry) && entry.sessionId === sessionId);
    const children = isRecord(parent) && Array.isArray(parent.children) ? parent.children : [];

    return children.flatMap((child) =>
        isRecord(child) && child.kind === "worker" && child.status === "running" && typeof child.name === "string"
            ? [
                  {
                      name: child.name,
                      harness: typeof child.harness === "string" ? child.harness : "worker",
                      model: typeof child.model === "string" ? child.model : undefined,
                      startedAt: timeOf(child.startedAt),
                      lastAt: timeOf(child.lastAt),
                      toolCalls: typeof child.toolCalls === "number" ? child.toolCalls : 0,
                  },
              ]
            : []
    );
}

/**
 * Whether a session started a worker, kept across reloads in `$.store` under one key for the last 200 sessions: every
 * reload of the mods grepped the whole transcript again (113 greps in 53 sessions on 2026-10-27).
 */
const STARTS_WORKERS_KEY = "agents.startsWorkers";

async function rememberedStartsWorkers(host: Host): Promise<boolean | undefined> {
    const held = await host.storeGet(STARTS_WORKERS_KEY).catch(() => undefined);
    const value = isRecord(held) ? held[await host.sessionId()] : undefined;

    return typeof value === "boolean" ? value : undefined;
}

async function rememberStartsWorkers(host: Host, value: boolean): Promise<void> {
    const held = await host.storeGet(STARTS_WORKERS_KEY).catch(() => undefined);
    const sessionId = await host.sessionId();
    const others = Object.entries(isRecord(held) ? held : {}).filter(([id]) => id !== sessionId);
    const next = Object.fromEntries([...others.slice(-199), [sessionId, value]]);
    await host.storeSet(STARTS_WORKERS_KEY, next).catch(() => undefined);
}

/** Reads the session's workers from a timer; a failed or timed-out read keeps the last list. */
async function loadWorkers(host: Host): Promise<void> {
    const startedAt = Date.now();

    if (startedAt < workersAt) {
        return;
    }

    // Until the read below answers, no other tick starts one.
    workersAt = startedAt + WORKERS_EVERY_MS;

    if (startsWorkers === undefined) {
        startsWorkers = await rememberedStartsWorkers(host);
    }

    if (startsWorkers === undefined) {
        const dir = await sessionDirOf(host);
        // A Bash call's own `command` field, not a skill or a reply that only names the command. grep exits 0 on a
        // match and 1 on none; anything else (a timeout, no transcript yet) asks again later.
        const found = dir
            ? await host
                  .run(["grep", "-qE", '"command":"[^"]*tools (codex|grok) spawn', `${dir}.jsonl`], {
                      timeoutMs: 10_000,
                  })
                  .catch(() => undefined)
            : undefined;

        if (found?.exitCode === 0 || found?.exitCode === 1) {
            startsWorkers = found.exitCode === 0;
            await rememberStartsWorkers(host, startsWorkers);
        } else {
            // A grep cut at its limit read gigabytes: the next one waits ten times as long as this one took.
            workersAt = paceAfter(WORKERS_EVERY_MS, startedAt);
        }
    }

    if (!startsWorkers) {
        return;
    }

    if (!(await genesisProbe(host)).tools) {
        workers = [];
        return;
    }

    const sessionId = await host.sessionId();
    // `--workers` reads no transcript. Without it one ask scanned the whole session and every sub-agent of it: 5.3 GB for
    // the longest session, about 290 times a day (2026-12-30).
    const ask = (narrow: string[]) =>
        host
            .run(["tools", "hub", "agents", "--session", sessionId, ...narrow, "--json"], { timeoutMs: 15_000 })
            .catch(() => undefined);
    let run = await ask(workersFlagMissing ? [] : ["--workers"]);

    if (!workersFlagMissing && cliLacks(run)) {
        workersFlagMissing = true;
        run = await ask([]);
    }

    if (run?.exitCode !== 0) {
        // A read that failed or was killed waits ten times its own length, and longer with each failure in a row.
        workersFailures++;
        workersAt = paceAfter(workersRetryMs(workersFailures), startedAt);
        await logMod(host, "agents", {
            event: "workers-read-failed",
            exitCode: run?.exitCode ?? null,
            failures: workersFailures,
            ms: Date.now() - startedAt,
            nextInMs: workersAt - Date.now(),
        }).catch(() => undefined);
        return;
    }

    workersFailures = 0;
    const next = workersOf(run.stdout, sessionId);
    // `tools hub agents` took 4.6 s a run on a loaded Mac (2026-10-27, 1216 runs in 6 sessions): a slow read waits ten
    // times its length, and a session with no worker running asks every 5 minutes.
    workersAt = paceAfter(next.length > 0 ? WORKERS_EVERY_MS : NO_WORKERS_EVERY_MS, startedAt);

    if (JSON.stringify(next) !== JSON.stringify(workers)) {
        workers = next;
        host.redraw("agents-band");
    }
}

/** Keeps the model and start of a spawned subagent, as `agent.spawn` answered. */
export function recordSpawn(host: Host, e: AgentSpawnInput, result: AgentSpawnResult): void {
    const agentId = result.agentId;

    if (!agentId) {
        return;
    }

    const model = result.model || e.model || e.parentModel;
    spawned = { ...spawned, [agentId]: { model, description: bareDescription(e.description), at: Date.now() } };
    host.redraw("agents-band");
}

/** Remembers where the session's transcripts are, from any classic hook input. */
export function noteTranscript(input: unknown): void {
    if (isRecord(input) && typeof input.transcript_path === "string" && !input.agent_id) {
        sessionDir = input.transcript_path.replace(/\.jsonl$/, "");
    }
}

export async function sessionDirOf(host: Host): Promise<string | undefined> {
    if (sessionDir) {
        return sessionDir;
    }

    const home = await host.env("HOME");

    if (!home) {
        return undefined;
    }

    const cwd = await host.cwd();
    const session = await host.sessionId();
    const projects = `${home}/.claude/projects`;
    const guess = `${projects}/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${session}`;

    if (await host.exists(`${guess}.jsonl`).catch(() => false)) {
        sessionDir = guess;
        return guess;
    }

    // A session that changed its folder (a `cd` into a subfolder) keeps its transcript under the folder it started in:
    // on 2026-10-30 one such session asked `tail` for a transcript under the wrong project folder every 10 s. The
    // folder that holds `<session>.jsonl` is searched for at most once a minute.
    if (Date.now() - sessionDirSearchedAt < 60_000) {
        return guess;
    }

    sessionDirSearchedAt = Date.now();
    // Every project folder in one round instead of one engine call after another.
    const folders = (await host.list(projects).catch(() => [])).filter((entry) => entry.kind === "dir");
    const holds = await Promise.all(
        folders.map((entry) => host.exists(`${projects}/${entry.name}/${session}.jsonl`).catch(() => false))
    );
    const found = folders.find((_, index) => holds[index]);

    if (found) {
        sessionDir = `${projects}/${found.name}/${session}`;
        return sessionDir;
    }

    return guess;
}

async function transcriptOf(host: Host, agentId: string): Promise<string | undefined> {
    const dir = await sessionDirOf(host);

    return dir ? `${dir}/subagents/agent-${agentId}.jsonl` : undefined;
}

/** Only completed reads are cached; an aborted or failed read can be tried by the next background refresh. */
function loadMeta(host: Host, agentId: string): Promise<void> {
    if (metas.has(agentId)) {
        return Promise.resolve();
    }

    const pending = pendingMetas.get(agentId);

    if (pending) {
        return pending;
    }

    const work = (async () => {
        const transcript = transcripts.get(agentId) ?? (await transcriptOf(host, agentId));

        if (!transcript) {
            return;
        }

        const path = transcript.replace(/\.jsonl$/, ".meta.json");
        const text = await host.read(path);
        const parsed: unknown = text ? JSON.parse(text) : undefined;

        if (isRecord(parsed) && typeof parsed.model === "string") {
            const stat = await host.stat(path);
            metas.set(agentId, { model: parsed.model, at: stat.mtimeMs });
        } else {
            metas.set(agentId, null);
        }
    })().finally(() => {
        pendingMetas.delete(agentId);
    });
    pendingMetas.set(agentId, work);

    return work;
}

/** The text of the last assistant message in a transcript's end, or "" without one. */
export function lastSaidOf(tail: string): string {
    const lines = tail.split("\n").reverse();

    for (const line of lines) {
        if (!line.includes('"assistant"')) {
            continue;
        }

        // The first line of a byte-cut tail is half a row, which reads as none.
        const row = jsonOf(line);
        const message = isRecord(row) && isRecord(row.message) ? row.message : undefined;
        const content = message && Array.isArray(message.content) ? message.content : [];
        const text = content
            .flatMap((part) =>
                isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []
            )
            .join("\n")
            .trim();

        if (text) {
            return text;
        }
    }

    return "";
}

async function loadTail(host: Host, agentId: string): Promise<void> {
    const held = tails.get(agentId);

    if (held && Date.now() - held.at < 5_000) {
        return;
    }

    const path = transcripts.get(agentId);
    // A transcript that did not change since the last read keeps its tail: the selected agent is read every 10 s,
    // and a finished agent's transcript never changes again (one session read 128 KB of one 1,024 times in a quiet
    // 3 hours on 2026-10-30).
    // Null: no such transcript (the folder was guessed wrong, or the agent has not written yet): nothing to tail.
    const stat = path ? await host.stat(path).catch(() => null) : undefined;
    const mark = stat ? `${stat.mtimeMs}:${stat.size}` : stat === null ? "missing" : undefined;

    if ((held && mark !== undefined && held.mark === mark) || stat === null) {
        tails.set(agentId, { at: Date.now(), said: held?.said ?? "", mark });
        return;
    }

    tails.set(agentId, { at: Date.now(), said: held?.said ?? "", mark: held?.mark });
    const done = path ? await host.run(["tail", "-c", "131072", path], { timeoutMs: 5_000 }) : undefined;
    // A failed or cut-off read keeps the last words and the mark they were read at, so the next refresh reads again.
    if (done?.exitCode !== 0 || done.isStdoutTruncated) {
        return;
    }
    const said = lastSaidOf(done.stdout);
    tails.set(agentId, { at: Date.now(), said, mark });

    if (said !== held?.said) {
        host.redraw("agents-band");
    }
}

interface AgentFacts {
    agent: AgentInfo;
    model: string | undefined;
    description: string;
    age: number | undefined;
    /** When it started, for its live run time. */
    startedAt: number | undefined;
    late: boolean;
    seen: ReturnType<typeof activity.get>;
    /** When it last did anything, by the session's agent clock. */
    activeAt: number | undefined;
}

export async function factsOf(host: Host, list: readonly AgentInfo[]): Promise<AgentFacts[]> {
    const all = await settingsOf(host);
    const now = Date.now();

    return list.map((agent) => {
        const known = spawned[agent.id];

        const meta = metas.get(agent.id);
        const model = known?.model ?? meta?.model;
        const at = known?.at ?? meta?.at;
        const age = at === undefined ? undefined : now - at;

        return {
            agent,
            model: model ? modelLabel(model, all.agentModel.format) : undefined,
            description: known?.description ?? bareDescription(agent.description),
            age,
            startedAt: at,
            // "waiting" is an agent parked on its own background work; Claude Code can leave a finished agent in it
            // (2026-10-27: an agent done for 40 minutes stayed red), so only a working agent can be late.
            late:
                agent.status !== "waiting" &&
                BUSY.has(agent.status) &&
                age !== undefined &&
                age > all.agentsBand.warnMinutes * 60_000,
            seen: activity.get(agent.id),
            activeAt: agentActiveAt(agent.id),
        };
    });
}

function nameOf(facts: AgentFacts): string {
    return `${facts.model ? `(${facts.model}) ` : ""}${facts.description}`;
}

function tailOf(facts: AgentFacts, now: number): string {
    const parts = [facts.startedAt === undefined ? "" : liveSince(facts.startedAt, now)];

    if (facts.activeAt !== undefined) {
        parts.push(`idle ${liveSince(facts.activeAt, now)}`);
    }

    if (facts.seen) {
        parts.push(plural(facts.seen.tools, "tool"));
    }

    return parts.filter(Boolean).join(" · ");
}

function cut(text: string, width: number): string {
    return text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text;
}

function openOn(host: Host, agentId: string | undefined): void {
    selected = agentId;
    void host.openPane(AGENTS_PANE, "Agents");
}

function workerNameOf(worker: SessionWorker, format: Parameters<typeof modelLabel>[1]): string {
    return `${worker.model ? `(${modelLabel(worker.model, format)}) ` : ""}${worker.name}`;
}

/** How long a worker has run, how long since its last tool call, and its tool calls. */
function workerTail(worker: SessionWorker, now: number): string {
    return [
        worker.startedAt === undefined ? "" : liveSince(worker.startedAt, now),
        worker.lastAt === undefined ? "" : `idle ${liveSince(worker.lastAt, now)}`,
        plural(worker.toolCalls, "tool"),
    ]
        .filter(Boolean)
        .join(" · ");
}

/** A press on a worker puts a question about it in the prompt: it is no subagent, so it has no detail of its own. */
function askAboutWorker(host: Host, worker: SessionWorker): void {
    const ask = `What is the ${worker.harness} worker ${worker.name} doing now? Read it with \`tools hub agents --agent ${worker.name}\`.`;
    void host.fill({ text: ask, mode: "replace" });
}

/** The band's agents rows, or null when no subagent works. */
export async function agentsRow(host: Host, ui: ElementTable, columns: number): Promise<RenderElement | null> {
    const settings = (await settingsOf(host)).agentsBand;

    if (!settings.enabled) {
        return null;
    }

    const list = (await host.agents().catch(() => [])).filter((agent) => BUSY.has(agent.status) && !agent.teammateId);
    const count = list.length + workers.length;

    if (count === 0) {
        return null;
    }

    const { Box, Button, Text } = ui;
    const now = Date.now();
    const all = await factsOf(host, list);
    const format = (await settingsOf(host)).agentModel.format;
    const isOpen = expanded ?? count <= FOLD_OVER;
    const late = all.filter((facts) => facts.late).length;
    const toggle = () => {
        expanded = !isOpen;
        host.redraw("agents-band");
    };
    const row = (facts: AgentFacts) => {
        const tail = tailOf(facts, now);
        const label = cut(`${facts.late ? "⚠" : "●"} ${nameOf(facts)}`, Math.max(20, columns - tail.length - 3));

        return (
            <Box key={`agent-${facts.agent.id}`} flexDirection="row">
                <Button key={`agent-${facts.agent.id}`} plain onPress={() => openOn(host, facts.agent.id)}>
                    {facts.late ? <Text color="red">{label}</Text> : <Text dimColor>{label}</Text>}
                </Button>
                <Box flexGrow={1} />
                <Text dimColor>{tail}</Text>
            </Box>
        );
    };
    const workerName = (worker: SessionWorker) => workerNameOf(worker, format);
    const workerRow = (worker: SessionWorker) => {
        const tail = workerTail(worker, now);
        const label = cut(`◆ ${workerName(worker)} · ${worker.harness}`, Math.max(20, columns - tail.length - 3));

        return (
            <Box key={`worker-${worker.name}`} flexDirection="row">
                <Button key={`worker-${worker.name}`} plain onPress={() => askAboutWorker(host, worker)}>
                    <Text dimColor>{label}</Text>
                </Button>
                <Box flexGrow={1} />
                <Text dimColor>{tail}</Text>
            </Box>
        );
    };
    const header =
        count > FOLD_OVER || expanded === true ? (
            <Box key="agents-head" flexDirection="row" gap={1}>
                <Button key="agents-toggle" plain onPress={toggle}>
                    <Text bold>{`${isOpen ? "▾" : "▸"} ${count} agents`}</Text>
                </Button>
                {late ? <Text color="red">{`${late} past ${settings.warnMinutes}m`}</Text> : null}
                {isOpen ? null : (
                    <Text dimColor wrap="truncate-end">
                        {[...all.map(nameOf), ...workers.map(workerName)].join(" · ")}
                    </Text>
                )}
                <Box flexGrow={1} />
                <Button key="agents-open" plain dimColor onPress={() => openOn(host, selected)}>
                    details
                </Button>
            </Box>
        ) : null;
    const shown = isOpen ? all.slice(0, MAX_ROWS) : [];
    const shownWorkers = isOpen ? workers.slice(0, Math.max(0, MAX_ROWS - shown.length)) : [];
    // The agents and the workers past the rows; the sidebar lists both.
    const more = all.length - shown.length + workers.length - shownWorkers.length;

    return (
        <Box key="agents-band" flexDirection="column">
            {header}
            {shown.map(row)}
            {shownWorkers.map(workerRow)}
            {isOpen && more > 0 ? (
                <Button key="agents-more" plain dimColor onPress={() => openOn(host, all[MAX_ROWS]?.agent.id)}>
                    {`+${more} more in the sidebar`}
                </Button>
            ) : null}
        </Box>
    );
}

/** The Agents sidebar: every agent of the session, the working ones first, and the chosen one in detail. */
async function agentsPane(host: Host, kit: Kit): Promise<RenderElement> {
    const { Box, Text } = kit.ui;
    const list = (await host.agents().catch(() => [])).filter((agent) => !agent.teammateId);
    const ordered = [...list.filter((agent) => BUSY.has(agent.status)), ...list.filter((a) => !BUSY.has(a.status))];
    const all = await factsOf(host, ordered);
    const now = Date.now();
    const chosen = all.find((facts) => facts.agent.id === selected) ?? all[0];
    const busy = all.filter((facts) => BUSY.has(facts.agent.status)).length;
    const refresh = {
        key: "agents-refresh",
        label: "refresh",
        isDim: true,
        onPress: () => {
            workersAt = 0;
            void refreshAgentDetails(host);
        },
    };

    if (all.length === 0 && workers.length === 0) {
        return sidebarFrame(kit, dimNote(kit, "No agents in this session yet."));
    }

    const format = (await settingsOf(host)).agentModel.format;
    const workerRows = workers.map((worker) => {
        const status = workerTail(worker, now);

        return listRow(
            kit,
            {
                key: `worker-${worker.name}`,
                label: cut(`◆ ${workerNameOf(worker, format)} · ${worker.harness}`, kit.columns - status.length - 2),
                isDim: true,
                onPress: () => askAboutWorker(host, worker),
            },
            <Text dimColor>{status}</Text>
        );
    });

    const rows = all.map((facts) => {
        const isChosen = facts === chosen;
        const status = BUSY.has(facts.agent.status) ? tailOf(facts, now) : facts.agent.status;

        return listRow(
            kit,
            {
                key: `pick-${facts.agent.id}`,
                label: cut(
                    `${isChosen ? "▸" : facts.late ? "⚠" : " "} ${nameOf(facts)}`,
                    kit.columns - status.length - 2
                ),
                isDim: !isChosen,
                onPress: () => {
                    selected = facts.agent.id;
                    host.redraw("agents-band");
                },
            },
            <Text dimColor={!facts.late} color={facts.late ? "red" : undefined}>
                {status}
            </Text>
        );
    });

    return sidebarFrame(
        kit,
        <Box flexDirection="column">
            {headerRow(
                kit,
                <Text wrap="truncate-end">
                    <Text bold>{`${all.length} agents`}</Text>
                    <Text dimColor>{` · ${busy} working`}</Text>
                </Text>,
                [refresh]
            )}
            <Box flexDirection="column" marginTop={1} marginBottom={1}>
                {rows}
            </Box>
            {workerRows.length > 0 ? (
                <Box flexDirection="column" marginBottom={1}>
                    {sectionTitle(kit, plural(workers.length, "worker"))}
                    {workerRows}
                </Box>
            ) : null}
            {chosen ? await detailOf(host, kit, chosen, now) : null}
        </Box>
    );
}

async function detailOf(host: Host, kit: Kit, facts: AgentFacts, now: number): Promise<RenderElement> {
    const { Box, Text } = kit.ui;
    const { agent, seen } = facts;
    const transcript = transcripts.get(agent.id) ?? "";
    const said = tails.get(agent.id)?.said ?? "";
    const address = agent.name ?? agent.id;
    const quoted = `"${facts.description}" (${agent.id})`;
    const facts1 = [agent.type, agent.status, agent.name, agent.id].filter(Boolean).join(" · ");
    const facts2 = [
        facts.startedAt === undefined ? "" : `ran ${liveSince(facts.startedAt, now)}`,
        seen ? plural(seen.tools, "tool call") : "",
        seen ? `last ${seen.lastTool} ${liveAgo(seen.recent.at(-1)?.at ?? now, { now })}` : "",
    ]
        .filter(Boolean)
        .join(" · ");
    const fill = (text: string) => void host.fill({ text, mode: "replace" });

    return (
        <Box flexDirection="column">
            {divider(kit)}
            {sectionTitle(kit, nameOf(facts))}
            {dimNote(kit, facts1, "facts1")}
            {facts2 ? dimNote(kit, facts2, "facts2") : null}
            <Box marginTop={1}>
                {actionRow(kit, [
                    {
                        key: "agent-message",
                        label: "message",
                        isPrimary: true,
                        onPress: () => fill(`SendMessage to ${address}: `),
                    },
                    {
                        key: "agent-ask",
                        label: "ask about it",
                        onPress: () => fill(`What is the agent ${quoted} doing now? Its transcript: ${transcript}`),
                    },
                    {
                        key: "agent-stop",
                        label: "stop",
                        onPress: () => fill(`Stop the agent ${quoted} with TaskStop, then tell me what it finished.`),
                    },
                    { key: "agent-copy-id", label: "copy id", isDim: true, onPress: () => void host.copy(agent.id) },
                    {
                        key: "agent-copy-path",
                        label: "copy transcript path",
                        isDim: true,
                        onPress: () => void host.copy(transcript),
                    },
                ])}
            </Box>
            {seen?.recent.length ? (
                <Box flexDirection="column" marginTop={1}>
                    {sectionTitle(kit, "Recent tools")}
                    {[...seen.recent].reverse().map((call, index) => (
                        <Box key={`recent-${index}`} flexDirection="row">
                            <Text dimColor wrap="truncate-end">
                                {call.label}
                            </Text>
                            <Box flexGrow={1} />
                            <Text dimColor>{liveSince(call.at, now)}</Text>
                        </Box>
                    ))}
                </Box>
            ) : null}
            {said ? (
                <Box flexDirection="column" marginTop={1}>
                    {sectionTitle(kit, "Said last")}
                    <Text dimColor italic wrap="wrap">
                        {said.split("\n").slice(-8).join("\n").slice(-900)}
                    </Text>
                </Box>
            ) : null}
        </Box>
    );
}

/** A test starts a different session. */
export function forgetAgentDetails(): void {
    spawned = {};
    activity.clear();
    forgetAgentClock();
    metas.clear();
    pendingMetas.clear();
    transcripts.clear();
    tails.clear();
    refreshing = undefined;
    workers = [];
    workersAt = 0;
    workersFailures = 0;
    workersFlagMissing = false;
    startsWorkers = undefined;
    sessionDir = undefined;
    expanded = null;
    selected = undefined;
}
