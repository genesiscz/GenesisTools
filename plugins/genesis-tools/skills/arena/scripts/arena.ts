#!/usr/bin/env bun
/**
 * Bookkeeping for a consensus arena: seat files, an event log, frozen round snapshots, cache-aware resume
 * advice, and token usage per seat, role and phase, read from the agents' own transcripts.
 *
 *   arena.ts init     --dir <d> --topic <T> --seats "opus:xhigh,fable:xhigh" [--start blind|case] [--case <name>] [--session <id>]
 *   arena.ts track    --dir <d> --topic <T> --event spawn|resume|fresh|done|note --seat <n|role>
 *                     --phase <p> [--agent <id>] [--model <m>] [--note <text>]
 *   arena.ts track    --dir <d> --topic <T> --event session --note <main session id>
 *   arena.ts track    --dir <d> --topic <T> --event end
 *   arena.ts advise   --dir <d> --topic <T> --seat <n> [--warm-seconds 240] [--fresh-start 66000]
 *   arena.ts snapshot --dir <d> --topic <T> --round <R> [--force]
 *   arena.ts status   --dir <d> --topic <T>
 *   arena.ts wait     --dir <d> --topic <T> --seat <n|main> --until <field>=<value> [--hold] [--max 170] [--give-up 1800] [--min-gap 2]
 *   arena.ts usage    --dir <d> --topic <T> [--json] [--write] [--record] [--warm-seconds 240]
 *   arena.ts blocks   --dir <d> --topic <T> --seat <n> [--round <R> | --file <path>] [--json]
 *
 * The event log (<T>.track.jsonl) is the only state this script owns. A seat is a number; a role that is
 * not a seat (a judge) is a word; the orchestrator's own session is the `session` event. `advise` answers
 * "resume this seat or start a fresh one": a resumed agent re-reads its whole context, which is cheap only
 * while the prompt cache (5 minutes for Claude subagents) is warm, and idle time is measured from the
 * agent's last API call in its transcript. `usage` reads Claude Code transcripts (subagents under
 * ~/.claude/projects/<p>/<session>/subagents/agent-<id>.jsonl, the orchestrator in <p>/<session>.jsonl
 * limited to the arena's time window) and, when `tools` is on PATH, prices them with
 * `tools ai sessions report`; a report whose output tokens differ from this script's own count is flagged.
 *
 * Exit codes: 0 ok · 1 a lookup failed (no seat, no transcript, a frozen snapshot) · 2 usage. `wait` adds
 * 3 not yet, run it again · 4 refused, the seat's own field is not set · 5 gave up, the seat ends its turn ·
 * 6 refused, a loop runs it without a model call in between.
 */

import {
    appendFileSync,
    closeSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    rmSync,
    statSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Glob } from "bun";

type EventKind = "seat" | "session" | "spawn" | "resume" | "fresh" | "done" | "note" | "end";
type SeatKey = number | string;

interface TrackEvent {
    ts: string;
    event: EventKind;
    seat: SeatKey;
    phase?: string;
    agent?: string;
    model?: string;
    effort?: string;
    /** On seat rows: the start mode the arena was created with. */
    start?: ArenaStart;
    note?: string;
}

interface Call {
    t: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    context: number;
    model?: string;
    /** Set when the call wrote to the 1-hour cache instead of the default 5-minute one. */
    cacheTtlSeconds?: number;
    /** The part of cacheWrite written to the 1-hour cache. */
    cacheWriteHour?: number;
}

interface Transcript {
    calls: Call[];
    prompts: number[];
}

interface CacheBreak {
    at: string;
    gapSeconds: number;
    contextBefore: number;
    rewritten: number;
    cause: "ttl" | "other";
    phase?: string;
}

/** The resume cutoff: a safety margin under the cache lifetime, for advice only. */
const WARM_SECONDS = 240;
/** The default prompt-cache lifetime, used to classify a cache break as expiry. */
const CACHE_TTL_SECONDS = 300;
/** Under the 180 s after which Claude Code moves a subagent's foreground command to the background. */
const WAIT_MAX_SECONDS = 170;
const WAIT_STEP_MS = 5000;
/**
 * A seat stops waiting after this long. One wake costs about a tenth of the seat's context, so 30 minutes of
 * wakes cost about the one cold resume the wait exists to avoid; past that, waiting loses.
 */
const WAIT_GIVE_UP_SECONDS = 1800;
/** A wait record that no call touched for this long belongs to a run that stopped; the next call starts a new wait. */
const WAIT_STALE_SECONDS = 600;
/** The orchestrator logs a seat's next start right before it sends the message; the message gets this long to arrive. */
const RELEASE_GRACE_SECONDS = 8;
/** The orchestrator's own wait runs in the background, so one call may block this long. */
const MAIN_WAIT_MAX_SECONDS = 2700;
/**
 * A model call between two wait calls takes longer than this. A call that starts sooner was started by a script
 * or a shell loop, which keeps the process waiting but makes no model call, so the prompt cache expires anyway.
 */
const WAIT_MIN_GAP_SECONDS = 2;
const ANCHOR_MS = 120_000;
const MAIN = "main";
const ARENA = "arena";
const START_EVENTS: EventKind[] = ["spawn", "resume", "fresh"];
const BRIEF1_BODY = "## Task\n\n## Rubric\n\n1. \n\n## Output\n\nWrite section 1 of your seat file only.\n";
const BRIEF2_BODY = "Read this only after section 1 of your seat file is written.\n";
const BRIEF1_CASE_BODY =
    "## Task\n\n## Rubric\n\n1. \n\n## Output\n\nRead brief 2 too, then write section 2 of your seat file only.\n";
const BRIEF2_CASE_BODY = "Read this together with brief 1, before you design anything.\n";

/** "blind": a draft from the bare task comes first. "case": the seats see the real case from the start. */
const ARENA_STARTS = ["blind", "case"] as const;
type ArenaStart = (typeof ARENA_STARTS)[number];

const USAGE = `usage:
  arena.ts init     --dir <d> --topic <T> --seats "opus:xhigh,fable:xhigh" [--start blind|case] [--case <name>] [--session <main session id>]
  arena.ts track    --dir <d> --topic <T> --event spawn|resume|fresh|done|note --seat <n|role> --phase <p> [--agent <id>] [--model <m>] [--note <text>]
  arena.ts track    --dir <d> --topic <T> --event session --note <main session id>
  arena.ts track    --dir <d> --topic <T> --event end
  arena.ts advise   --dir <d> --topic <T> --seat <n> [--warm-seconds ${WARM_SECONDS}] [--fresh-start 66000]
  arena.ts snapshot --dir <d> --topic <T> --round <R> [--force]
  arena.ts status   --dir <d> --topic <T>
  arena.ts wait     --dir <d> --topic <T> --seat <n|main> --until <field>=<value> [--hold] [--max ${WAIT_MAX_SECONDS}] [--give-up ${WAIT_GIVE_UP_SECONDS}] [--grace ${RELEASE_GRACE_SECONDS}] [--min-gap ${WAIT_MIN_GAP_SECONDS}]
  arena.ts usage    --dir <d> --topic <T> [--json] [--write] [--record] [--warm-seconds ${WARM_SECONDS}]
  arena.ts blocks   --dir <d> --topic <T> --seat <n> [--round <R> | --file <path>] [--json]
`;

function fail(message: string, code = 2): never {
    process.stderr.write(`${message}\n`);
    process.exit(code);
}

/** Flags that take no operand; every other flag needs one. */
const BOOLEAN_FLAGS = new Set(["json", "write", "record", "force", "hold"]);

function parseArgs(argv: string[]): { command: string; flags: Map<string, string> } {
    const [command = "", ...rest] = argv;
    const flags = new Map<string, string>();

    for (let i = 0; i < rest.length; i++) {
        const key = rest[i];

        if (!key.startsWith("--")) {
            fail(`unexpected argument ${key}\n${USAGE}`);
        }

        const name = key.slice(2);

        if (BOOLEAN_FLAGS.has(name)) {
            flags.set(name, "true");
            continue;
        }

        const next = rest[i + 1];

        if (next === undefined || next.startsWith("--")) {
            fail(`--${name} needs a value\n${USAGE}`);
        }

        flags.set(name, next);
        i++;
    }

    return { command, flags };
}

function need(flags: Map<string, string>, name: string): string {
    const value = flags.get(name);

    if (!value) {
        fail(`missing --${name}\n${USAGE}`);
    }

    return value;
}

/** A positive finite number from a flag, or the default when the flag is absent. */
function positiveNumber(flags: Map<string, string>, name: string, fallback: number): number {
    const raw = flags.get(name);

    if (raw === undefined) {
        return fallback;
    }

    const value = Number(raw);

    if (!Number.isFinite(value) || value <= 0) {
        fail(`--${name} must be a positive number, got ${raw}`);
    }

    return value;
}

/** The --round operand: a whole number, 0 or more. */
function roundFlag(flags: Map<string, string>): number {
    const round = Number(need(flags, "round"));

    if (!Number.isInteger(round) || round < 0) {
        fail("--round must be a whole number, 0 or more");
    }

    return round;
}

/** A seat is a number; any other word is a role (judge, builder). */
function parseSeat(value: string): SeatKey {
    return /^\d+$/.test(value) ? Number(value) : value;
}

function paths(dir: string, topic: string) {
    const unsafe = [...topic].some((c) => c === "/" || c === "\\" || c.charCodeAt(0) < 32);

    if (!topic || unsafe || topic === "." || topic === "..") {
        fail(`--topic must be one file name part, without / or \\ or control characters: ${JSON.stringify(topic)}`);
    }

    return {
        brief1: join(dir, `${topic}.brief.1.md`),
        brief2: join(dir, `${topic}.brief.2.md`),
        ledger: join(dir, `${topic}.ledger.md`),
        master: join(dir, `${topic}.master.arena.md`),
        track: join(dir, `${topic}.track.jsonl`),
        usage: join(dir, `${topic}.usage.md`),
        rounds: join(dir, "rounds"),
        seat: (n: number) => join(dir, `${topic}.${n}.arena.md`),
        snapshot: (n: number, round: number) => join(dir, "rounds", `${topic}.${n}.r${round}.md`),
        code: (n: number) => join(dir, "code", `seat-${n}`),
        final: (n: number) => join(dir, "code", `seat-${n}`, "final.ts"),
        codeSnapshot: (n: number, round: number) => join(dir, "rounds", `${topic}.${n}.r${round}.final.ts`),
        wait: (n: number) => join(dir, "waits", `${topic}.${n}.json`),
    };
}

export function readTrack(file: string): TrackEvent[] {
    if (!existsSync(file)) {
        return [];
    }

    return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as TrackEvent);
}

function seatNumbers(events: TrackEvent[]): number[] {
    return events.filter((e) => e.event === "seat").map((e) => Number(e.seat));
}

/** Roles that are not seats but ran an agent in the arena (a judge, a builder). */
function roleKeys(events: TrackEvent[]): string[] {
    const roles = events
        .filter((e) => typeof e.seat === "string" && e.seat !== MAIN && e.seat !== ARENA && e.agent)
        .map((e) => e.seat as string);

    return [...new Set(roles)];
}

/** True when a brief still holds only the text `init` wrote under its heading. */
export function isTemplate(text: string, body: string): boolean {
    return text.replace(/^#[^\n]*\n/, "").trim() === body.trim();
}

export function seatFile(
    topic: string,
    n: number,
    model: string,
    effort: string,
    caseName: string,
    start: ArenaStart = "blind"
): string {
    const original =
        start === "case"
            ? "Skipped: this arena started with the case in view, so there is no blind draft."
            : `<!-- Written from ${topic}.brief.1.md only, before reading brief 2 or any peer. Frozen after phase 1. -->`;
    const grounded =
        start === "case"
            ? "<!-- The first draft, written from both briefs, before reading any peer. Frozen after phase 2. -->"
            : `<!-- Written after reading ${topic}.brief.2.md. Name what the real case changed in section 1 and why. Frozen after phase 2. -->`;

    return `---
seat: ${n}
model: ${model}
effort: ${effort}
topic: ${topic}
start: ${start}
round: 0
status: waiting
---

# ${topic}: seat ${n} (${model}, ${effort})

## 1. Original design

${original}

## 2. Design with ${caseName} in consideration

${grounded}

## 3. Current design

<!-- Rewritten in full at the end of every review round. Peers read the frozen copy in rounds/, never this live section. -->

## 4. Round log

<!-- One "### Round R" per review round: for each peer, agree / disagree (with evidence) / adopt, then your position on every open ledger row. -->

## 5. Sign-off

<!-- Phase 4 only. First line: "confirmed" or "dissent". Then: do you agree with the master as THE design to build, and does it hold every settled ledger row? Reasons for a dissent. -->
`;
}

/**
 * The start mode an arena already has, or undefined for a new one. The seat rows of the track carry it; an arena made
 * before they did shows it in its seat files, where a file without the field is a blind one.
 */
function recordedStart(declared: TrackEvent[], seatFiles: string[]): ArenaStart | undefined {
    const tracked = declared.find((e) => e.start)?.start;

    if (tracked) {
        return tracked;
    }

    const existing = seatFiles.find((file) => existsSync(file));

    if (!existing) {
        return undefined;
    }

    return frontmatterField(existing, "start") === "case" ? "case" : "blind";
}

function cmdInit(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const caseName = flags.get("case") ?? "the real case";
    const startFlag = flags.get("start");
    const asked = ARENA_STARTS.find((known) => known === startFlag);

    if (startFlag !== undefined && !asked) {
        fail(`--start must be ${ARENA_STARTS.join(" or ")}, got ${startFlag}`);
    }

    const sessionFlag = flags.get("session");
    const session = sessionFlag === undefined ? undefined : literalId(sessionFlag, "--session");
    const seats = need(flags, "seats")
        .split(",")
        .map((spec) => spec.trim())
        .filter(Boolean)
        .map((spec) => {
            const [model, effort = "default"] = spec.split(":");
            return { model, effort };
        });

    if (seats.length < 2 || seats.length > 5) {
        fail(`an arena needs two to five seats, got ${seats.length}`);
    }

    const p = paths(dir, topic);
    const existing = readTrack(p.track);
    const declared = existing.filter((e) => e.event === "seat");
    const sameRoster =
        declared.length === seats.length &&
        declared.every((e, i) => e.model === seats[i].model && (e.effort ?? "default") === seats[i].effort);

    if (declared.length > 0 && !sameRoster) {
        fail(`${p.track} already declares other seats: ${declared.map((e) => `${e.model}:${e.effort}`).join(",")}`, 1);
    }

    const recorded = recordedStart(
        declared,
        seats.map((_, i) => p.seat(i + 1))
    );

    if (asked && recorded && asked !== recorded) {
        fail(`${p.track} already started as ${recorded}, not ${asked}`, 1);
    }

    const start = asked ?? recorded ?? "blind";

    mkdirSync(dir, { recursive: true });
    const created: string[] = [];
    const writeIfMissing = (file: string, body: string) => {
        if (!existsSync(file)) {
            writeFileSync(file, body);
            created.push(file);
        }
    };

    const withCase = start === "case";
    writeIfMissing(
        p.brief1,
        withCase
            ? `# ${topic}: brief 1 (the task)\n\n${BRIEF1_CASE_BODY}`
            : `# ${topic}: brief 1 (the task, no project context)\n\n${BRIEF1_BODY}`
    );
    writeIfMissing(
        p.brief2,
        `# ${topic}: brief 2 (grounding in ${caseName})\n\n${withCase ? BRIEF2_CASE_BODY : BRIEF2_BODY}`
    );

    const seatHeader = seats.map((_, i) => `Seat ${i + 1}`).join(" | ");
    const seatRule = seats.map(() => "---").join("|");
    writeIfMissing(
        p.ledger,
        `# ${topic}: ledger\n\nOne row per question the seats answered differently. Status: open, settled, decided, dropped.\n\n| Id | Question | ${seatHeader} | Status | Settled in |\n|---|---|${seatRule}|---|---|\n`
    );

    for (const [i, seat] of seats.entries()) {
        writeIfMissing(p.seat(i + 1), seatFile(topic, i + 1, seat.model, seat.effort, caseName, start));
        mkdirSync(join(p.code(i + 1), "probes"), { recursive: true });
    }

    const now = new Date().toISOString();

    if (declared.length === 0) {
        const rows = seats.map((seat, i) =>
            JSON.stringify({ ts: now, event: "seat", seat: i + 1, model: seat.model, effort: seat.effort, start })
        );
        appendFileSync(p.track, `${rows.join("\n")}\n`);
        created.push(p.track);
    }

    if (session && !existing.some((e) => e.event === "session")) {
        appendFileSync(p.track, `${JSON.stringify({ ts: now, event: "session", seat: MAIN, note: session })}\n`);
        created.push(`${p.track} (session ${session})`);
    }

    process.stdout.write(
        created.length ? `created:\n${created.map((f) => `  ${f}`).join("\n")}\n` : "nothing to create\n"
    );
}

function cmdTrack(flags: Map<string, string>): void {
    const p = paths(need(flags, "dir"), need(flags, "topic"));
    const event = need(flags, "event") as EventKind;

    if (!["session", "spawn", "resume", "fresh", "done", "note", "end"].includes(event)) {
        fail(`unknown --event ${event}`);
    }

    const ts = new Date().toISOString();

    if (event === "session") {
        const id = flags.get("note") ?? flags.get("agent");

        if (!id) {
            fail("--event session needs --note <main session id>");
        }

        const row: TrackEvent = { ts, event, seat: MAIN, note: literalId(id, "--note") };
        appendFileSync(p.track, `${JSON.stringify(row)}\n`);
        process.stdout.write(`${JSON.stringify(row)}\n`);
        return;
    }

    if (event === "end") {
        const row: TrackEvent = { ts, event, seat: ARENA };
        appendFileSync(p.track, `${JSON.stringify(row)}\n`);
        process.stdout.write(`${JSON.stringify(row)}\n`);
        return;
    }

    const seat = parseSeat(need(flags, "seat"));

    if (seat === MAIN || seat === ARENA) {
        fail(`--seat ${seat} is reserved; the orchestrator's session is --event session --note <id>`);
    }

    if (typeof seat === "number" && !seatNumbers(readTrack(p.track)).includes(seat)) {
        fail(`seat ${seat} was not declared by init`, 1);
    }

    const row: TrackEvent = { ts, event, seat, phase: need(flags, "phase") };

    for (const key of ["agent", "model", "note"] as const) {
        const value = flags.get(key);

        if (value) {
            row[key] = value;
        }
    }

    if (row.agent) {
        literalId(row.agent, "--agent");
    }

    if ((event === "spawn" || event === "fresh") && !row.agent) {
        fail(`--event ${event} needs --agent <id>: usage reads that agent's transcript`);
    }

    appendFileSync(p.track, `${JSON.stringify(row)}\n`);
    process.stdout.write(`${JSON.stringify(row)}\n`);
}

/** Claude Code's project folders: `$CLAUDE_CONFIG_DIR/projects` when set, else both default homes. */
function claudeProjectRoots(): string[] {
    const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();

    return configDir
        ? [join(configDir, "projects")]
        : [join(homedir(), ".claude", "projects"), join(homedir(), ".config", "claude", "projects")];
}

function bestMatch(pattern: string, prefer: "newest" | "largest"): string | undefined {
    let best: { file: string; key: number } | undefined;

    for (const root of claudeProjectRoots()) {
        if (!existsSync(root)) {
            continue;
        }

        for (const rel of new Glob(pattern).scanSync({ cwd: root, onlyFiles: true })) {
            const file = join(root, rel);
            const stats = statSync(file);
            const key = prefer === "newest" ? stats.mtimeMs : stats.size;

            if (!best || key > best.key) {
                best = { file, key };
            }
        }
    }

    return best?.file;
}

/** An agent or session id is one literal file name part: no glob characters, separators or dots. */
function isLiteralId(id: string): boolean {
    return /^[A-Za-z0-9_-]+$/.test(id);
}

function literalId(value: string, flag: string): string {
    if (!isLiteralId(value)) {
        fail(`${flag} must be an id of letters, digits, - and _: ${JSON.stringify(value)}`);
    }

    return value;
}

export function findTranscript(agentId: string): string | undefined {
    const id = agentId.replace(/^agent-/, "");

    return isLiteralId(id) ? bestMatch(`*/*/subagents/agent-${id}.jsonl`, "newest") : undefined;
}

/** The largest copy: a cwd move can leave a newer, title-only stub of the session in another project folder. */
export function findSessionTranscript(sessionId: string): string | undefined {
    return isLiteralId(sessionId) ? bestMatch(`*/${sessionId}.jsonl`, "largest") : undefined;
}

interface Row {
    type?: string;
    timestamp?: string;
    isSidechain?: boolean;
    isMeta?: boolean;
    origin?: unknown;
    sourceToolUseID?: string;
    message?: { id?: string; model?: string; usage?: Usage; content?: unknown };
}

interface Usage {
    input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens?: number;
    cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number };
}

/** An assistant row can hold its message as a JSON string (the report reader decodes it too): decode it here. */
function parseRow(line: string): Row | undefined {
    try {
        const row: unknown = JSON.parse(line);

        if (typeof row !== "object" || row === null) {
            return undefined;
        }

        const raw = row as { type?: unknown; message?: unknown };

        if (raw.type === "assistant" && typeof raw.message === "string") {
            return { ...(row as Row), message: JSON.parse(raw.message) };
        }

        return row as Row;
    } catch {
        return undefined;
    }
}

/** A row that hands the agent work: its first prompt or an orchestrator message. Not a tool result, not a loaded skill. */
function isPrompt(row: Row): boolean {
    if (row.type !== "user" || row.sourceToolUseID || (row.isMeta && row.origin === undefined)) {
        return false;
    }

    const content = row.message?.content;

    if (typeof content === "string") {
        return true;
    }

    return (
        Array.isArray(content) &&
        !content.some((block) => typeof block === "object" && block !== null && block.type === "tool_result")
    );
}

/** The lines of a file, read 1 MB at a time: a transcript of hundreds of MB is never one string in memory. */
function* linesOf(file: string): Generator<string> {
    const fd = openSync(file, "r");
    const buffer = Buffer.alloc(1 << 20);
    // A character can be split between two reads: the decoder keeps its first bytes for the next one.
    const decoder = new StringDecoder("utf8");
    let rest = "";

    try {
        for (;;) {
            const read = readSync(fd, buffer, 0, buffer.length, null);

            if (read === 0) {
                break;
            }

            const text = rest + decoder.write(buffer.subarray(0, read));
            const lines = text.split("\n");
            rest = lines.pop() ?? "";
            yield* lines;
        }

        rest += decoder.end();

        if (rest) {
            yield rest;
        }
    } finally {
        closeSync(fd);
    }
}

/**
 * One call per API response: a response split over several transcript rows shares one message id, and the
 * output count grows while it streams, so the usage of the last row of an id wins. The time stays the first
 * row's: that is when the request started, and when the prompt-cache window starts. `mainOnly` skips sidechain rows;
 * `from` and `to` (ms) keep the prompts and the whole calls that started inside a time window.
 */
export function readTranscript(
    file: string,
    opts: { mainOnly?: boolean; from?: number; to?: number } = {}
): Transcript {
    const byId = new Map<string, Call>();
    const prompts: number[] = [];
    const inWindow = (t: number) =>
        (opts.from === undefined || t >= opts.from) && (opts.to === undefined || t <= opts.to);

    for (const line of linesOf(file)) {
        if (!line.includes('"assistant"') && !line.includes('"user"')) {
            continue;
        }

        const row = parseRow(line);

        if (!row?.timestamp || (opts.mainOnly && row.isSidechain)) {
            continue;
        }

        const t = Date.parse(row.timestamp);

        if (isPrompt(row)) {
            if (inWindow(t)) {
                prompts.push(t);
            }

            continue;
        }

        const message = row.message;

        if (row.type !== "assistant" || !message?.usage || message.model === "<synthetic>") {
            continue;
        }

        const u = message.usage;
        const input = u.input_tokens ?? 0;
        const cacheRead = u.cache_read_input_tokens ?? 0;
        const nested = u.cache_creation;
        // The larger of the aggregate and the split: an empty or partial split never hides the aggregate's writes.
        const cacheWrite = Math.max(
            u.cache_creation_input_tokens ?? 0,
            nested ? (nested.ephemeral_5m_input_tokens ?? 0) + (nested.ephemeral_1h_input_tokens ?? 0) : 0
        );
        const id = message.id ?? `${row.timestamp}-${byId.size}`;
        byId.set(id, {
            t: Math.min(byId.get(id)?.t ?? t, t),
            input,
            cacheRead,
            cacheWrite,
            output: u.output_tokens ?? 0,
            context: input + cacheRead + cacheWrite,
            model: message.model,
            ...(nested ? { cacheWriteHour: nested.ephemeral_1h_input_tokens ?? 0 } : {}),
            // Only a write wholly to the 1-hour cache lasts an hour; a mixed write keeps the 5-minute lifetime.
            ...((u.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 && !u.cache_creation?.ephemeral_5m_input_tokens
                ? { cacheTtlSeconds: 3600 }
                : {}),
        });
    }

    const calls = [...byId.values()].filter((call) => inWindow(call.t)).sort((a, b) => a.t - b.t);

    return { calls, prompts: prompts.sort((a, b) => a - b) };
}

export function readCalls(file: string): Call[] {
    return readTranscript(file).calls;
}

/**
 * A call that re-wrote most of the context the previous call had cached. `ttl` when the gap reached the cache
 * lifetime (the lifetime of the last call that wrote the cache, carried across read-only calls: one hour after a
 * 1-hour write, else `ttlSeconds`, default 300 s);
 * `other` when the cache broke sooner (a context edit, a changed system prompt or tool list).
 */
export function cacheBreaks(calls: Call[], opts: { minContext?: number; ttlSeconds?: number } = {}): CacheBreak[] {
    const minContext = opts.minContext ?? 20_000;
    const ttlSeconds = opts.ttlSeconds ?? CACHE_TTL_SECONDS;
    const breaks: CacheBreak[] = [];
    // The tokens held in the 1-hour cache: what a call wrote there, kept while later calls read at least that much.
    // A mixed write (99k for an hour, 1k for 5 minutes) loses only the 1k at 5 minutes, so a near-total miss then is
    // no expiry.
    let hourTokens = calls[0] ? hourTokensAfter(calls[0], 0) : 0;

    for (let i = 1; i < calls.length; i++) {
        const before = calls[i - 1];
        const now = calls[i];

        if (
            before.context >= minContext &&
            now.cacheRead < before.context * 0.5 &&
            now.cacheWrite >= before.context * 0.5
        ) {
            const gapSeconds = Math.round((now.t - before.t) / 1000);
            breaks.push({
                at: new Date(now.t).toISOString(),
                gapSeconds,
                contextBefore: before.context,
                rewritten: now.cacheWrite,
                cause:
                    gapSeconds >= HOUR_SECONDS || (gapSeconds >= ttlSeconds && hourTokens < before.context * 0.5)
                        ? "ttl"
                        : "other",
            });
        }

        hourTokens = hourTokensAfter(now, hourTokens);
    }

    return breaks;
}

const HOUR_SECONDS = 3600;

/**
 * The tokens in the 1-hour cache after a call: what it read of them plus what it wrote there. A call that names no
 * 1-hour part but has a 1-hour lifetime keeps its whole context for an hour.
 */
function hourTokensAfter(call: Call, before: number): number {
    if (call.cacheWriteHour === undefined && call.cacheTtlSeconds === HOUR_SECONDS) {
        return call.context;
    }

    return Math.min(before, call.cacheRead) + (call.cacheWriteHour ?? 0);
}

export interface Advice {
    seat: SeatKey;
    agent?: string;
    idleSeconds: number | null;
    idleFrom: "transcript" | "done" | "unknown";
    warmUntil?: string;
    contextTokens: number;
    freshTokens: number;
    advice: "resume" | "fresh";
    why: string;
}

/** Idle time runs from the agent's last API call; the `done` event is only the fallback when no transcript exists. */
export function advise(opts: {
    seat: SeatKey;
    lastCallAt?: number;
    lastDone?: TrackEvent;
    agent?: string;
    contextTokens: number;
    stateTokens: number;
    now: number;
    warmSeconds: number;
    freshStart: number;
}): Advice {
    const anchor = opts.lastCallAt ?? (opts.lastDone ? Date.parse(opts.lastDone.ts) : undefined);
    const idleFrom: Advice["idleFrom"] =
        opts.lastCallAt !== undefined ? "transcript" : opts.lastDone ? "done" : "unknown";
    const idleSeconds = anchor === undefined ? null : Math.round((opts.now - anchor) / 1000);
    const freshTokens = opts.freshStart + opts.stateTokens;
    const base = {
        seat: opts.seat,
        agent: opts.agent,
        idleSeconds,
        idleFrom,
        warmUntil: anchor === undefined ? undefined : new Date(anchor + opts.warmSeconds * 1000).toISOString(),
        contextTokens: opts.contextTokens,
        freshTokens,
    };

    if (idleSeconds === null) {
        return { ...base, advice: "resume", why: "idle unknown: no transcript and no done event for this seat" };
    }

    if (idleSeconds <= opts.warmSeconds) {
        return { ...base, advice: "resume", why: `cache still warm (idle ${idleSeconds}s of ${opts.warmSeconds}s)` };
    }

    if (opts.contextTokens > freshTokens * 1.5) {
        return {
            ...base,
            advice: "fresh",
            why: `cache cold (idle ${idleSeconds}s); a resume re-writes ${opts.contextTokens} tokens, a fresh seat reads about ${freshTokens}`,
        };
    }

    return {
        ...base,
        advice: "resume",
        why: `cache cold (idle ${idleSeconds}s), but the context (${opts.contextTokens}) is not much larger than a fresh start (${freshTokens})`,
    };
}

/** The agent a seat runs now: its latest spawn, fresh or resume that names one. A resume without an id and any other event keep it. */
export function activeAgent(events: TrackEvent[], seat: SeatKey): string | undefined {
    let current: string | undefined;

    for (const e of events) {
        if (e.seat === seat && e.agent && (e.event === "spawn" || e.event === "fresh" || e.event === "resume")) {
            current = e.agent;
        }
    }

    return current;
}

function seatAgents(events: TrackEvent[], seat: SeatKey): string[] {
    return [...new Set(events.filter((e) => e.seat === seat && e.agent).map((e) => e.agent as string))];
}

function arenaStateTokens(dir: string, topic: string, seats: number[]): number {
    const p = paths(dir, topic);
    const files = [p.brief1, p.brief2, p.ledger, p.master, ...seats.map((n) => p.seat(n))];

    return Math.round(files.filter(existsSync).reduce((sum, f) => sum + statSync(f).size, 0) / 4);
}

function cmdAdvise(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const seat = parseSeat(need(flags, "seat"));
    const events = readTrack(paths(dir, topic).track);

    if (!events.some((e) => e.seat === seat)) {
        fail(`seat ${seat} is not in the track`, 1);
    }

    const agent = activeAgent(events, seat);
    const transcript = agent ? findTranscript(agent) : undefined;
    const calls = transcript ? readCalls(transcript) : [];
    const result = advise({
        seat,
        lastCallAt: calls.at(-1)?.t,
        lastDone: events.filter((e) => e.seat === seat && e.event === "done").at(-1),
        agent,
        contextTokens: calls.at(-1)?.context ?? 0,
        stateTokens: arenaStateTokens(dir, topic, seatNumbers(events)),
        now: Date.now(),
        warmSeconds: positiveNumber(flags, "warm-seconds", WARM_SECONDS),
        freshStart: positiveNumber(flags, "fresh-start", 66_000),
    });

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function cmdSnapshot(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const round = roundFlag(flags);
    const p = paths(dir, topic);
    const seats = seatNumbers(readTrack(p.track));

    if (seats.length === 0) {
        fail(`no seats in ${p.track}; run init first`, 1);
    }

    for (const n of seats) {
        if (!existsSync(p.seat(n))) {
            fail(`seat file ${p.seat(n)} is missing`, 1);
        }

        for (const file of [p.snapshot(n, round), p.codeSnapshot(n, round)]) {
            if (existsSync(file) && !flags.has("force")) {
                fail(`${file} exists; a snapshot is frozen (--force replaces it)`, 1);
            }
        }
    }

    mkdirSync(p.rounds, { recursive: true });
    const frozen: string[] = [];

    // A seat file cites its code as code/seat-<n>/final.ts#<name>, so the code freezes at the same moment.
    for (const n of seats) {
        copyFileSync(p.seat(n), p.snapshot(n, round));
        frozen.push(p.snapshot(n, round));

        if (existsSync(p.final(n))) {
            copyFileSync(p.final(n), p.codeSnapshot(n, round));
            frozen.push(p.codeSnapshot(n, round));
        } else if (existsSync(p.codeSnapshot(n, round))) {
            rmSync(p.codeSnapshot(n, round));
        }
    }

    const row: TrackEvent = {
        ts: new Date().toISOString(),
        event: "note",
        seat: ARENA,
        phase: `round-${round}`,
        note: `snapshot r${round}`,
    };
    appendFileSync(p.track, `${JSON.stringify(row)}\n`);
    process.stdout.write(`froze round ${round}:\n${frozen.map((f) => `  ${f}`).join("\n")}\n`);
}

/** The body under a `## ` heading, up to the next `## `, with HTML comments removed. */
function sectionBody(text: string, heading: string): string | undefined {
    const start = text.indexOf(heading);

    if (start < 0) {
        return undefined;
    }

    const afterHeadingLine = text.slice(start).replace(/^[^\n]*\n?/, "");
    const end = afterHeadingLine.search(/^## /m);
    const body = end < 0 ? afterHeadingLine : afterHeadingLine.slice(0, end);

    return body.replace(/<!--[\s\S]*?-->/g, "").trim();
}

/** A seat's verdict: the first line of "## 5. Sign-off" in its own file, else the old master section. */
export function signOff(seatText: string, masterText: string, seat: number): string | undefined {
    const own = sectionBody(seatText, "## 5. Sign-off");

    if (own) {
        return own.split("\n")[0].slice(0, 60);
    }

    const m = masterText.match(new RegExp(`^## Sign-off seat ${seat}[^\\n]*\\n+([^\\n]*)`, "m"));

    return m ? m[1].slice(0, 60) : undefined;
}

function ledgerCounts(file: string): Record<"rows" | "open" | "settled" | "decided" | "dropped", number> | undefined {
    if (!existsSync(file)) {
        return undefined;
    }

    const lines = readFileSync(file, "utf8").split("\n");
    // Cells split on unescaped pipes only; the Status column is found by its header, else the second to last.
    const cellsOf = (line: string) =>
        line
            .split(/(?<!\\)\|/)
            .slice(1, -1)
            .map((cell) => cell.trim());
    const header = lines.find((l) => /^\|\s*Id\s*\|/i.test(l));
    const statusAt = header ? cellsOf(header).findIndex((cell) => /^status$/i.test(cell)) : -1;
    const rows = lines.filter((l) => /^\|\s*[A-Z]*\d+\s*\|/.test(l));
    const statusOf = (line: string) => {
        const cells = cellsOf(line);
        const cell = statusAt >= 0 ? cells[statusAt] : cells.at(-2);

        return (cell ?? "").toLowerCase().split(/\s+/)[0];
    };
    const count = (status: string) => rows.filter((l) => statusOf(l) === status).length;

    return {
        rows: rows.length,
        open: count("open"),
        settled: count("settled"),
        decided: count("decided"),
        dropped: count("dropped"),
    };
}

function roundsDone(p: ReturnType<typeof paths>, seats: number[]): number {
    const counts = seats.map((n) =>
        existsSync(p.seat(n)) ? (readFileSync(p.seat(n), "utf8").match(/^### Round \d+/gm) ?? []).length : 0
    );

    return Math.max(0, ...counts);
}

function snapshotRounds(p: ReturnType<typeof paths>, topic: string): number[] {
    if (!existsSync(p.rounds)) {
        return [];
    }

    const prefix = `${topic}.`;
    const rounds = readdirSync(p.rounds)
        .filter((f) => f.startsWith(prefix))
        .map((f) => f.slice(prefix.length).match(/^\d+\.r(\d+)\.md$/))
        .filter((m): m is RegExpMatchArray => m !== null)
        .map((m) => Number(m[1]));

    return [...new Set(rounds)].sort((a, b) => a - b);
}

/** A frontmatter field of a seat file, or undefined when the file or the field is missing. */
export function frontmatterField(file: string, key: string): string | undefined {
    if (!existsSync(file)) {
        return undefined;
    }

    const match = /^---\n([\s\S]*?)\n---/.exec(readFileSync(file, "utf8"));
    const line = match?.[1].split("\n").find((l) => l.startsWith(`${key}:`));

    return line?.slice(key.length + 1).trim();
}

/** Peers whose seat file does not show `key: value` yet; a numeric value counts as reached at or above it. */
export function pendingPeers(opts: { files: Map<number, string>; seat: number; key: string; value: string }): {
    seat: number;
    has: string | undefined;
}[] {
    const target = Number(opts.value);
    const numeric = opts.value.trim() !== "" && Number.isFinite(target);
    const pending: { seat: number; has: string | undefined }[] = [];

    for (const [n, file] of opts.files) {
        if (n === opts.seat) {
            continue;
        }

        const has = frontmatterField(file, opts.key);
        const reached = numeric ? Number(has) >= target : has === opts.value;

        if (!reached) {
            pending.push({ seat: n, has });
        }
    }

    return pending;
}

/** One `wait` call of a seat blocks at most WAIT_MAX_SECONDS, whatever --max asks, so it stays a foreground command. */
export function waitSeconds(requested: number): number {
    return Math.min(requested, WAIT_MAX_SECONDS);
}

type WaitEnd = "ready" | "released";
export type WaitStep = WaitEnd | "gave-up" | "waiting" | "holding";

/** What a seat's wait keeps between its calls (`waits/<T>.<n>.json`), so the limit counts all of them. */
export interface WaitRecord {
    until: string;
    /** When the first call of this wait began; the give-up limit counts from here. */
    firstAt: string;
    /** When the last call ended; a record that no call touched for WAIT_STALE_SECONDS belongs to a stopped run. */
    lastAt: string;
    /** The seat's latest start in the track when the wait began; a newer one is the orchestrator's release. */
    startAt: string;
    ended?: WaitEnd;
}

/** The time of the seat's latest start (spawn, resume, fresh) in the track, or "" when it has none. */
export function latestStart(events: TrackEvent[], seat: SeatKey): string {
    let latest = "";

    for (const e of events) {
        if (e.seat === seat && START_EVENTS.includes(e.event) && e.ts > latest) {
            latest = e.ts;
        }
    }

    return latest;
}

/** The record this call works with: the stored one while the same wait goes on, else a new one that starts now. */
export function waitRecord(
    prev: WaitRecord | undefined,
    opts: { until: string; now: number; startAt: string }
): WaitRecord {
    if (
        prev &&
        prev.until === opts.until &&
        !prev.ended &&
        opts.now - Date.parse(prev.lastAt) <= WAIT_STALE_SECONDS * 1000
    ) {
        return prev;
    }

    const at = new Date(opts.now).toISOString();

    return { until: opts.until, firstAt: at, lastAt: at, startAt: opts.startAt };
}

/**
 * True when this call starts right after an earlier call of the same wait ended: no model call fits into the gap,
 * so a loop in a script or a shell runs the command, and the seat's cache gets no read while it loops.
 */
export function calledByLoop(record: WaitRecord, now: number, minGapSeconds: number): boolean {
    return record.lastAt !== record.firstAt && now - Date.parse(record.lastAt) < minGapSeconds * 1000;
}

/**
 * What one look at the arena means for a waiting seat. A newer start of the seat in the track is the
 * orchestrator's word and wins over everything, so the orchestrator can end any wait. The limit ends the rest:
 * a peer that stopped, or an orchestrator that never comes. Two seats cannot wait for each other, because a
 * seat waits only after its own field is set (exit 4 before that).
 */
export function waitStep(opts: {
    record: WaitRecord;
    now: number;
    startAt: string;
    pending: number;
    hold: boolean;
    giveUpSeconds: number;
}): WaitStep {
    if (opts.startAt > opts.record.startAt) {
        return "released";
    }

    if (opts.pending === 0 && !opts.hold) {
        return "ready";
    }

    if (opts.now - Date.parse(opts.record.firstAt) >= opts.giveUpSeconds * 1000) {
        return "gave-up";
    }

    return opts.pending > 0 ? "waiting" : "holding";
}

function readWaitRecord(file: string): WaitRecord | undefined {
    if (!existsSync(file)) {
        return undefined;
    }

    let data: unknown;

    try {
        data = JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return undefined;
    }

    if (
        !isRecord(data) ||
        typeof data.until !== "string" ||
        typeof data.startAt !== "string" ||
        typeof data.firstAt !== "string" ||
        typeof data.lastAt !== "string" ||
        Number.isNaN(Date.parse(data.firstAt)) ||
        Number.isNaN(Date.parse(data.lastAt))
    ) {
        return undefined;
    }

    const ended = data.ended === "ready" || data.ended === "released" ? data.ended : undefined;

    return { until: data.until, firstAt: data.firstAt, lastAt: data.lastAt, startAt: data.startAt, ended };
}

function writeWaitRecord(file: string, record: WaitRecord): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(record)}\n`);
}

function pendingList(pending: { seat: number; has: string | undefined }[], key: string): string {
    return pending.map((s) => `seat ${s.seat} has ${key}: ${s.has ?? "(none)"}`).join(", ");
}

/** The orchestrator's own wait: it ends when every seat shows the value, and its exit is the orchestrator's signal. */
async function waitAsMain(opts: {
    files: Map<number, string>;
    key: string;
    value: string;
    until: string;
    maxSeconds: number;
}): Promise<void> {
    const all = { files: opts.files, seat: -1, key: opts.key, value: opts.value };
    const deadline = Date.now() + opts.maxSeconds * 1000;
    let pending = pendingPeers(all);

    while (pending.length > 0 && Date.now() < deadline) {
        await Bun.sleep(Math.min(WAIT_STEP_MS, Math.max(0, deadline - Date.now())));
        pending = pendingPeers(all);
    }

    if (pending.length === 0) {
        process.stdout.write(`ready: every seat shows ${opts.until}\n`);
        return;
    }

    process.stdout.write(`waiting: ${pendingList(pending, opts.key)}. Run the same command again now.\n`);
    process.exit(3);
}

async function cmdWait(flags: Map<string, string>): Promise<void> {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const seatArg = need(flags, "seat");
    const until = need(flags, "until");
    const eq = until.indexOf("=");

    if (eq <= 0) {
        fail("--until must be <field>=<value>, e.g. round=1 or status=grounded");
    }

    const p = paths(dir, topic);
    const seats = seatNumbers(readTrack(p.track));
    const files = new Map(seats.map((n) => [n, p.seat(n)] as [number, string]));
    const key = until.slice(0, eq);
    const value = until.slice(eq + 1);
    const hold = flags.has("hold");

    if (seatArg === MAIN) {
        if (hold) {
            fail("--hold is for a seat: the orchestrator's own wait ends when every seat shows the value");
        }

        const maxSeconds = positiveNumber(flags, "max", MAIN_WAIT_MAX_SECONDS);
        await waitAsMain({ files, key, value, until, maxSeconds });
        return;
    }

    const seat = Number(seatArg);
    const maxSeconds = waitSeconds(positiveNumber(flags, "max", WAIT_MAX_SECONDS));
    const giveUpSeconds = positiveNumber(flags, "give-up", WAIT_GIVE_UP_SECONDS);
    const graceSeconds = positiveNumber(flags, "grace", RELEASE_GRACE_SECONDS);
    const minGapSeconds = positiveNumber(flags, "min-gap", WAIT_MIN_GAP_SECONDS);
    const opts = { files, seat, key, value };
    const self = pendingPeers({ ...opts, files: new Map([[0, p.seat(seat)]]), seat: -1 });

    if (self.length > 0) {
        process.stdout.write(
            `refused: your own seat file has ${opts.key}: ${self[0].has ?? "(none)"}. Finish your step and set ${until} first; waiting before that can deadlock the seats.\n`
        );
        process.exit(4);
    }

    const deadline = Date.now() + maxSeconds * 1000;
    const look = () => ({ pending: pendingPeers(opts), startAt: latestStart(readTrack(p.track), seat) });
    let seen = look();
    const stored = readWaitRecord(p.wait(seat));
    const record = waitRecord(stored, { until, now: Date.now(), startAt: seen.startAt });

    if (stored && record === stored && calledByLoop(stored, Date.now(), minGapSeconds)) {
        process.stdout.write(
            "refused: this command started right after its last exit, so a script or a shell loop runs it. A loop keeps the process waiting, not your prompt cache: only a new model call reads the cache. Run the command once in one tool call, and start the next call yourself each time it exits 3.\n"
        );
        process.exit(6);
    }

    if (record !== stored) {
        writeWaitRecord(p.wait(seat), record);
    }

    const stepNow = () =>
        waitStep({ record, now: Date.now(), startAt: seen.startAt, pending: seen.pending.length, hold, giveUpSeconds });
    let step = stepNow();

    while ((step === "waiting" || step === "holding") && Date.now() < deadline) {
        await Bun.sleep(Math.min(WAIT_STEP_MS, Math.max(0, deadline - Date.now())));
        seen = look();
        step = stepNow();
    }

    const ended = step === "ready" || step === "released" ? step : undefined;
    writeWaitRecord(p.wait(seat), { ...record, lastAt: new Date().toISOString(), ended });

    if (step === "ready") {
        process.stdout.write(`ready: every other seat shows ${until}\n`);
        return;
    }

    if (step === "released") {
        await Bun.sleep(graceSeconds * 1000);
        process.stdout.write(
            "released: the orchestrator logged your next step. If its message is in front of you, do that step now. If not, end your turn with your report: the message resumes you.\n"
        );
        return;
    }

    const spent = `${((Date.now() - Date.parse(record.firstAt)) / 60_000).toFixed(1)} of ${Math.round(giveUpSeconds / 60)} min`;

    if (step === "gave-up") {
        const missing =
            seen.pending.length > 0 ? pendingList(seen.pending, key) : "no next step came from the orchestrator";
        process.stdout.write(
            `gave up after ${spent}: ${missing}. Do not run this command again. End your turn now with your report, and name what you waited for.\n`
        );
        process.exit(5);
    }

    const state =
        step === "waiting"
            ? `waiting: ${pendingList(seen.pending, key)}`
            : `holding: every seat shows ${until}, and the orchestrator prepares your next step`;
    process.stdout.write(`${state} (${spent}). Run the same command again now.\n`);
    process.exit(3);
}

export interface CodeBlock {
    name: string;
    target: string | undefined;
    start: number;
    end: number;
    sha256: string;
}

/** Blocks between `// @arena-block <name> [-> <repo path>]` and `// @arena-end`; the lines are 1-based and exclude the markers. */
export function codeBlocks(text: string): CodeBlock[] {
    const lines = text.split("\n");
    const blocks: CodeBlock[] = [];
    let open: { name: string; target: string | undefined; start: number } | undefined;

    for (const [i, line] of lines.entries()) {
        const begin = /^\s*\/\/\s*@arena-block\s+(\S+)(?:\s*->\s*(\S+))?\s*$/.exec(line);

        if (begin) {
            if (open) {
                fail(`block "${open.name}" (line ${open.start - 1}) has no @arena-end before line ${i + 1}`, 1);
            }

            open = { name: begin[1], target: begin[2], start: i + 2 };
            continue;
        }

        if (/^\s*\/\/\s*@arena-end\s*$/.test(line) && open) {
            // An empty block has no line range a caller could copy.
            if (i < open.start) {
                fail(`block "${open.name}" (line ${open.start - 1}) is empty`, 1);
            }

            const body = lines.slice(open.start - 1, i).join("\n");
            const sha256 = new Bun.CryptoHasher("sha256").update(body).digest("hex");
            blocks.push({ name: open.name, target: open.target, start: open.start, end: i, sha256 });
            open = undefined;
        }
    }

    if (open) {
        fail(`block "${open.name}" (line ${open.start - 1}) has no @arena-end`, 1);
    }

    return blocks;
}

function cmdBlocks(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const seat = Number(need(flags, "seat"));
    const p = paths(dir, topic);

    if (flags.has("file") && flags.has("round")) {
        fail("--file and --round name two different files; pass one of them");
    }

    const round = flags.has("round") ? roundFlag(flags) : undefined;
    const file = flags.get("file") ?? (round === undefined ? p.final(seat) : p.codeSnapshot(seat, round));

    if (!existsSync(file)) {
        const why =
            round === undefined
                ? "a seat keeps its compiled design there"
                : `seat ${seat} had no final.ts when round ${round} was frozen`;
        fail(`${file} is missing; ${why}`, 1);
    }

    const blocks = codeBlocks(readFileSync(file, "utf8"));

    if (flags.has("json")) {
        process.stdout.write(`${JSON.stringify({ file, blocks }, null, 2)}\n`);
        return;
    }

    const rows = blocks.map(
        (b) => `  ${b.name}  L${b.start}-L${b.end}  sha256=${b.sha256.slice(0, 16)}  -> ${b.target ?? "(no target)"}`
    );
    process.stdout.write(`${file}\n${rows.join("\n") || "  (no @arena-block markers)"}\n`);
}

function cmdStatus(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const p = paths(dir, topic);
    const events = readTrack(p.track);
    const seats = events.filter((e) => e.event === "seat");
    const lines: string[] = [`arena ${topic} in ${dir}`];
    const has = (file: string, ...templates: string[]) => {
        if (!existsSync(file)) {
            return "NO";
        }

        const text = readFileSync(file, "utf8");
        return templates.some((body) => isTemplate(text, body)) ? "template only" : "yes";
    };

    lines.push(
        `brief 1: ${has(p.brief1, BRIEF1_BODY, BRIEF1_CASE_BODY)} · brief 2: ${has(p.brief2, BRIEF2_BODY, BRIEF2_CASE_BODY)} · master: ${has(p.master)}`
    );

    const session = events.filter((e) => e.event === "session").at(-1);

    if (session) {
        lines.push(`orchestrator session: ${session.note}`);
    }

    const filled = (text: string, heading: string) => ((sectionBody(text, heading) ?? "").length > 0 ? "yes" : "no");
    const masterText = existsSync(p.master) ? readFileSync(p.master, "utf8") : "";
    const verdicts: string[] = [];

    for (const s of seats) {
        const n = Number(s.seat);
        const file = p.seat(n);
        const text = existsSync(file) ? readFileSync(file, "utf8") : "";
        const rounds = (text.match(/^### Round \d+/gm) ?? []).length;
        const original = frontmatterField(file, "start") === "case" ? "skipped" : filled(text, "## 1. Original design");
        const last = events.filter((e) => e.seat === s.seat && e.event !== "seat").at(-1);
        lines.push(
            `seat ${n} (${s.model}, ${s.effort}): original ${original} · grounded ${filled(text, "## 2. Design with")} · current ${filled(text, "## 3. Current design")} · rounds ${rounds} · last ${last ? `${last.event} ${last.phase ?? ""} ${last.ts}` : "none"}`
        );
        verdicts.push(`seat ${n}: ${signOff(text, masterText, n) ?? "missing"}`);
    }

    for (const role of roleKeys(events)) {
        const last = events.filter((e) => e.seat === role).at(-1);
        lines.push(`${role}: last ${last ? `${last.event} ${last.phase ?? ""} ${last.ts}` : "none"}`);
    }

    const snapshots = snapshotRounds(p, topic);
    lines.push(`snapshots: ${snapshots.length ? snapshots.map((r) => `r${r}`).join(" ") : "none"}`);

    const ledger = ledgerCounts(p.ledger);

    if (ledger) {
        lines.push(
            `ledger: ${ledger.rows} rows · open ${ledger.open} · settled ${ledger.settled} · decided ${ledger.decided} · dropped ${ledger.dropped}`
        );
    }

    if (masterText || verdicts.some((v) => !v.endsWith("missing"))) {
        lines.push(`sign-off: ${verdicts.join(" · ")}`);
    }

    process.stdout.write(`${lines.join("\n")}\n`);
}

interface Priced {
    costUsd?: number;
    output?: number;
    /** Models the report could not price: their calls are in the output count but not in the dollars. */
    unpricedModels?: string[];
}

/**
 * The `tools` launcher of the GenesisTools checkout this script runs from, so a worktree prices with its own code;
 * a copied plugin has no checkout above it and uses the `tools` on PATH.
 */
function toolsLauncher(): { cmd: string; cwd?: string } | undefined {
    let dir = import.meta.dir;

    for (let i = 0; i < 8; i++) {
        if (existsSync(join(dir, "tools")) && existsSync(join(dir, "src", "utils"))) {
            return { cmd: join(dir, "tools"), cwd: dir };
        }

        const parent = dirname(dir);

        if (parent === dir) {
            break;
        }

        dir = parent;
    }

    const onPath = Bun.which("tools");

    return onPath ? { cmd: onPath } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function recordOf(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}

function isUsd(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isCount(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNames(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((name) => typeof name === "string");
}

/** The cost and output count of a usage report; empty (printed as n/a) when it is not shaped as documented. */
function readPricedReport(data: unknown, file: string): Priced {
    const { report } = recordOf(data);
    const { cost, tokens, models } = recordOf(report);
    const { totalUsd, unpricedModels: unpriced = [] } = recordOf(cost);
    const { output } = recordOf(tokens);
    const invalid = [
        totalUsd !== undefined && !isUsd(totalUsd) ? "cost.totalUsd" : undefined,
        output !== undefined && !isCount(output) ? "tokens.output" : undefined,
        isNames(unpriced) ? undefined : "cost.unpricedModels",
    ].find(Boolean);

    if (invalid) {
        process.stderr.write(`arena: ignoring the usage report of ${file}: ${invalid} is not valid\n`);
        return {};
    }

    const unpricedModels = isNames(unpriced) ? unpriced : [];
    const modelCount = Array.isArray(models) ? models.length : 0;
    // Every call is unpriced: the dollars say nothing, so the cost is n/a.
    const allUnpriced = unpricedModels.length > 0 && unpricedModels.length >= modelCount;

    return {
        costUsd: isUsd(totalUsd) && !allUnpriced ? totalUsd : undefined,
        output: isCount(output) ? output : undefined,
        unpricedModels,
    };
}

/** Cost from `tools ai sessions report`; empty (printed as n/a) when `tools` is missing, fails or hangs. */
function priceWithTools(file: string): Priced {
    const launcher = toolsLauncher();

    if (!launcher) {
        return {};
    }

    let run: ReturnType<typeof Bun.spawnSync>;

    try {
        run = Bun.spawnSync([launcher.cmd, "ai", "sessions", "report", file, "--provider", "claude", "--json"], {
            cwd: launcher.cwd,
            stderr: "pipe",
            timeout: 120_000,
        });
    } catch {
        return {};
    }

    if (run.exitCode !== 0) {
        return {};
    }

    try {
        return readPricedReport(JSON.parse(run.stdout?.toString() ?? ""), file);
    } catch {
        return {};
    }
}

/**
 * Prices only the main-loop calls that started inside the window: a copy of their rows goes to a temporary file.
 * Every row of a streamed response goes with its first row, so a call is priced whole or not at all.
 */
function priceWindow(file: string, sessionId: string, from: number, to: number): Priced {
    const dir = mkdtempSync(join(tmpdir(), "arena-main-"));
    const copy = join(dir, `${sessionId}.jsonl`);
    // Two passes over the file, so no parsed row and no copy of the file is kept: the first indexes each message id's
    // first time, the second writes the selected rows straight to the copy.
    const firstAt = new Map<string, number>();

    for (const line of linesOf(file)) {
        const row = line.trim() ? parseRow(line) : undefined;
        const t = row?.timestamp ? Date.parse(row.timestamp) : Number.NaN;
        const id = row?.message?.id;

        if (id !== undefined && !Number.isNaN(t)) {
            firstAt.set(id, Math.min(firstAt.get(id) ?? t, t));
        }
    }

    const selected = (line: string): boolean => {
        const row = line.trim() ? parseRow(line) : undefined;
        const t = row?.timestamp ? Date.parse(row.timestamp) : Number.NaN;
        const id = row?.message?.id;
        const at = id !== undefined ? (firstAt.get(id) ?? t) : t;

        return row !== undefined && !row.isSidechain && at >= from && at <= to;
    };

    try {
        const out = openSync(copy, "w");

        try {
            for (const line of linesOf(file)) {
                if (selected(line)) {
                    writeSync(out, `${line}\n`);
                }
            }
        } finally {
            closeSync(out);
        }

        return priceWithTools(copy);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

interface LoadedAgent {
    calls: Call[];
    prompts?: number[];
    priced: Priced;
}

interface Start {
    event: EventKind;
    phase?: string;
    agent?: string;
    t: number;
    anchored: boolean;
}

/**
 * The seat's start events (spawn, resume, fresh) in log order, each moved to the prompt row of its agent's
 * transcript nearest the logged time, within 120 s either side. Anchors keep the log order: a start takes no
 * prompt before its agent's previous anchor, and no prompt nearer to its agent's next start; such a start stays
 * unanchored. A resume without --agent belongs to the seat's latest agent. Unmatched starts keep their logged time.
 */
export function anchorStarts(events: TrackEvent[], seat: SeatKey, promptsOf: (agent: string) => number[]): Start[] {
    const used = new Set<string>();
    const lastAnchor = new Map<string, number>();
    const starts: Start[] = [];
    const list = events.filter((x) => x.seat === seat && START_EVENTS.includes(x.event));
    let current: string | undefined;
    const agentOf = list.map((e) => {
        current = e.agent ?? current;
        return current;
    });
    // The next start of the same agent, for each start: one reverse pass.
    const nextOf: (number | undefined)[] = [];
    const nextSeen = new Map<string | undefined, number>();

    for (let i = list.length - 1; i >= 0; i--) {
        nextOf[i] = nextSeen.get(agentOf[i]);
        nextSeen.set(agentOf[i], i);
    }

    for (const [i, e] of list.entries()) {
        const logged = Date.parse(e.ts);
        const agent = agentOf[i];
        const nextIndex = nextOf[i];
        const nextLogged = nextIndex !== undefined ? Date.parse(list[nextIndex].ts) : undefined;
        const after = agent ? (lastAnchor.get(agent) ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY;
        let best: number | undefined;

        for (const t of agent ? promptsOf(agent) : []) {
            const distance = Math.abs(t - logged);
            const nearerNext = nextLogged !== undefined && Math.abs(t - nextLogged) < distance;

            if (distance > ANCHOR_MS || t <= after || nearerNext || used.has(`${agent}@${t}`)) {
                continue;
            }

            if (best === undefined || distance < Math.abs(best - logged)) {
                best = t;
            }
        }

        if (best !== undefined && agent) {
            used.add(`${agent}@${best}`);
            lastAnchor.set(agent, best);
        }

        starts.push({ event: e.event, phase: e.phase, agent, t: best ?? logged, anchored: best !== undefined });
    }

    return starts.sort((a, b) => a.t - b.t);
}

function phaseAt(starts: Start[], agent: string, t: number): string {
    return starts.filter((s) => s.t <= t && (!s.agent || s.agent === agent)).at(-1)?.phase ?? "unknown";
}

interface PhaseTotals {
    calls: number;
    cacheWrite: number;
    cacheRead: number;
    output: number;
}

export interface Resume {
    phase?: string;
    idleSeconds: number | null;
    warm: boolean;
    brokeCache: boolean;
    anchored: boolean;
}

export interface SeatUsage {
    seat: SeatKey;
    declaredModel?: string;
    models: string[];
    modelMismatch: boolean;
    agents: string[];
    missing: string[];
    calls: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    costUsd?: number;
    costNote?: string;
    phases: Record<string, PhaseTotals>;
    breaks: CacheBreak[];
    resumes: Resume[];
    fresh: number;
}

export function seatUsage(
    events: TrackEvent[],
    seat: SeatKey,
    load: (agent: string) => LoadedAgent | undefined,
    opts: { warmSeconds?: number } = {}
): SeatUsage {
    const warmSeconds = opts.warmSeconds ?? WARM_SECONDS;
    const declaredModel = events.find((e) => e.seat === seat && e.model)?.model;
    const agents = seatAgents(events, seat);
    const usage: SeatUsage = {
        seat,
        declaredModel,
        models: [],
        modelMismatch: false,
        agents,
        missing: [],
        calls: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        // No prototype: a phase is free CLI text, and "constructor" must not resolve to an inherited value.
        phases: Object.create(null),
        breaks: [],
        resumes: [],
        fresh: events.filter((e) => e.seat === seat && e.event === "fresh").length,
    };
    const loaded = new Map<string, LoadedAgent>();

    for (const agent of agents) {
        const one = load(agent);

        if (one) {
            loaded.set(agent, one);
        } else {
            usage.missing.push(agent);
        }
    }

    const starts = anchorStarts(events, seat, (agent) => loaded.get(agent)?.prompts ?? []);
    const models = new Set<string>();
    const notes: string[] = [];
    let priced = 0;

    for (const [agent, one] of loaded) {
        const output = one.calls.reduce((sum, call) => sum + call.output, 0);

        if (one.priced.costUsd !== undefined) {
            usage.costUsd = (usage.costUsd ?? 0) + one.priced.costUsd;
            priced++;
        }

        if (one.priced.costUsd !== undefined && one.priced.unpricedModels?.length) {
            notes.push(`cost leaves out the unpriced ${one.priced.unpricedModels.join(", ")} for ${agent}`);
        }

        if (one.priced.output !== undefined && Math.abs(one.priced.output - output) > Math.max(100, output * 0.01)) {
            notes.push(`report counts ${one.priced.output} output tokens for ${agent}, the transcript ${output}`);
        }

        usage.breaks.push(
            ...cacheBreaks(one.calls).map((b) => ({ ...b, phase: phaseAt(starts, agent, Date.parse(b.at)) }))
        );

        for (const call of one.calls) {
            usage.calls++;
            usage.input += call.input;
            usage.cacheRead += call.cacheRead;
            usage.cacheWrite += call.cacheWrite;
            usage.output += call.output;

            if (call.model) {
                models.add(call.model);
            }

            const phase = phaseAt(starts, agent, call.t);
            usage.phases[phase] ??= { calls: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
            const bucket = usage.phases[phase];
            bucket.calls++;
            bucket.cacheWrite += call.cacheWrite;
            bucket.cacheRead += call.cacheRead;
            bucket.output += call.output;
        }
    }

    if (priced > 0 && priced < loaded.size) {
        notes.push(`cost covers ${priced} of ${loaded.size} transcripts`);
    }

    if (usage.costUsd !== undefined && notes.length) {
        usage.costNote = notes.join("; ");
    }

    usage.models = [...models];
    usage.modelMismatch = Boolean(
        declaredModel &&
            usage.models.length > 0 &&
            usage.models.some((m) => !m.toLowerCase().includes(declaredModel.toLowerCase()))
    );

    for (const start of starts.filter((s) => s.event === "resume")) {
        const calls = start.agent ? (loaded.get(start.agent)?.calls ?? []) : [];
        const before = calls.filter((c) => c.t < start.t).at(-1);
        const after = calls.find((c) => c.t > start.t);
        const done = events.filter((e) => e.seat === seat && e.event === "done" && Date.parse(e.ts) <= start.t).at(-1);
        const idleFrom = before?.t ?? (done ? Date.parse(done.ts) : undefined);
        const idleSeconds = idleFrom === undefined ? null : Math.round((start.t - idleFrom) / 1000);
        usage.resumes.push({
            phase: start.phase,
            idleSeconds,
            warm: idleSeconds !== null && idleSeconds <= warmSeconds,
            brokeCache: Boolean(before && after && after.cacheRead < before.context * 0.5),
            anchored: start.anchored,
        });
    }

    return usage;
}

/** The orchestrator's own calls inside the arena window, as one row with phase "orchestrator". */
export function mainUsage(
    sessionId: string,
    window: { from: number; to: number },
    load: () => LoadedAgent | undefined,
    opts: { warmSeconds?: number } = {}
): SeatUsage {
    const spawn: TrackEvent = {
        ts: new Date(window.from).toISOString(),
        event: "spawn",
        seat: MAIN,
        phase: "orchestrator",
        agent: sessionId,
    };

    return seatUsage([spawn], MAIN, load, opts);
}

function fmt(n: number): string {
    return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function label(seat: SeatKey): string {
    return typeof seat === "number" ? `seat ${seat}` : seat;
}

function modelCell(s: SeatUsage): string {
    if (s.models.length === 0) {
        return s.declaredModel ? `${s.declaredModel} (declared)` : "?";
    }

    const seen = s.models.join(", ");

    return s.modelMismatch ? `${seen} (declared ${s.declaredModel}: MISMATCH)` : seen;
}

interface Totals {
    calls: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    /** Absent when no transcript was priced. */
    costUsd?: number;
    costComplete: boolean;
    breaksTtl: number;
    breaksOther: number;
}

function totalsOf(rows: SeatUsage[]): Totals {
    return rows.reduce<Totals>(
        (acc, s) => ({
            calls: acc.calls + s.calls,
            cacheRead: acc.cacheRead + s.cacheRead,
            cacheWrite: acc.cacheWrite + s.cacheWrite,
            output: acc.output + s.output,
            costUsd: s.costUsd === undefined ? acc.costUsd : (acc.costUsd ?? 0) + s.costUsd,
            costComplete:
                acc.costComplete &&
                s.missing.length === 0 &&
                (s.calls === 0 || (s.costUsd !== undefined && !s.costNote)),
            breaksTtl: acc.breaksTtl + s.breaks.filter((b) => b.cause === "ttl").length,
            breaksOther: acc.breaksOther + s.breaks.filter((b) => b.cause === "other").length,
        }),
        {
            calls: 0,
            cacheRead: 0,
            cacheWrite: 0,
            output: 0,
            costComplete: true,
            breaksTtl: 0,
            breaksOther: 0,
        }
    );
}

function renderUsage(topic: string, rows: SeatUsage[], window: { from: number; to: number }): string {
    const minutes = Math.round((window.to - window.from) / 60_000);
    const out: string[] = [
        `# ${topic}: arena usage`,
        "",
        `Generated ${new Date().toISOString()} by arena.ts usage. Arena window ${new Date(window.from).toISOString()} to ${new Date(window.to).toISOString()} (${minutes} min).`,
        "",
        "| Who | Model (transcript) | Agents | Calls | Cache read | Cache write | Output | Cost | Breaks ttl / other | Resumes warm / cold / unknown | Fresh |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
    ];

    for (const s of rows) {
        const warm = s.resumes.filter((r) => r.warm).length;
        const unknown = s.resumes.filter((r) => r.idleSeconds === null).length;
        const ttl = s.breaks.filter((b) => b.cause === "ttl").length;
        const cost = s.costUsd === undefined ? "n/a" : `$${s.costUsd.toFixed(2)}${s.costNote ? " (see notes)" : ""}`;
        out.push(
            `| ${label(s.seat)} | ${modelCell(s)} | ${s.agents.length}${s.missing.length ? ` (${s.missing.length} missing)` : ""} | ${s.calls} | ${fmt(s.cacheRead)} | ${fmt(s.cacheWrite)} | ${fmt(s.output)} | ${cost} | ${ttl} / ${s.breaks.length - ttl} | ${warm} / ${s.resumes.length - warm - unknown} / ${unknown} | ${s.fresh} |`
        );
    }

    const total = totalsOf(rows);
    out.push(
        "",
        `Total: ${total.calls} calls · cache read ${fmt(total.cacheRead)} · cache written ${fmt(total.cacheWrite)} · output ${fmt(total.output)} · cost ${total.costUsd === undefined ? "n/a" : `$${total.costUsd.toFixed(2)}`}${total.costComplete ? "" : " (incomplete: see notes)"} · cache breaks ${total.breaksTtl} ttl / ${total.breaksOther} other`,
        ""
    );

    const notes = rows.flatMap((s) => {
        const why = [
            s.costNote,
            s.missing.length ? `no transcript for ${s.missing.join(", ")}` : undefined,
            s.agents.length > s.missing.length && s.calls === 0 ? "no calls in the transcript" : undefined,
            s.calls > 0 && s.costUsd === undefined
                ? "not priced: `tools ai sessions report` failed or is not on PATH"
                : undefined,
        ].filter(Boolean);

        return why.length ? [`- ${label(s.seat)}: ${why.join("; ")}`] : [];
    });

    if (notes.length) {
        out.push("## Notes", "", ...notes, "");
    }

    out.push(
        "## By phase",
        "",
        "Cost is priced per transcript, so it is per seat and role above, not per phase.",
        "",
        "| Who | Phase | Calls | Cache read | Cache write | Output | Breaks ttl / other |",
        "|---|---|---|---|---|---|---|"
    );

    for (const s of rows) {
        for (const [phase, b] of Object.entries(s.phases)) {
            const breaks = s.breaks.filter((br) => br.phase === phase);
            const ttl = breaks.filter((br) => br.cause === "ttl").length;
            out.push(
                `| ${label(s.seat)} | ${phase} | ${b.calls} | ${fmt(b.cacheRead)} | ${fmt(b.cacheWrite)} | ${fmt(b.output)} | ${ttl} / ${breaks.length - ttl} |`
            );
        }
    }

    out.push("", "## Resumes and cache breaks", "");

    for (const s of rows) {
        for (const r of s.resumes) {
            const idle = r.idleSeconds === null ? "idle unknown" : `idle ${r.idleSeconds}s`;
            out.push(
                `- ${label(s.seat)}, ${r.phase ?? "?"}: ${idle}, ${r.idleSeconds === null ? "warmth unknown" : r.warm ? "warm" : "COLD"}${r.brokeCache ? ", cache broke" : ""}${r.anchored ? "" : ", no prompt row found (logged time used)"}`
            );
        }

        for (const b of s.breaks) {
            out.push(
                `- ${label(s.seat)}: cache break (${b.cause}) at ${b.at} after ${b.gapSeconds}s, ${fmt(b.contextBefore)} context, ${fmt(b.rewritten)} re-written`
            );
        }
    }

    return `${out.join("\n")}\n`;
}

function cmdUsage(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const p = paths(dir, topic);
    const events = readTrack(p.track);
    const seats = seatNumbers(events);

    if (seats.length === 0) {
        fail(`no seats in ${p.track}; run init first`, 1);
    }

    const warmSeconds = positiveNumber(flags, "warm-seconds", WARM_SECONDS);
    const times = events.map((e) => Date.parse(e.ts));
    // An `end` event closes the window after the orchestrator's last work; without one, the newest event does.
    const end = events.filter((e) => e.event === "end").at(-1);
    const window = { from: Math.min(...times), to: end ? Date.parse(end.ts) : Math.max(...times) };
    const load = (agent: string): LoadedAgent | undefined => {
        const file = findTranscript(agent);
        return file ? { ...readTranscript(file), priced: priceWithTools(file) } : undefined;
    };
    const rows = [...seats, ...roleKeys(events)].map((seat) => seatUsage(events, seat, load, { warmSeconds }));
    const session = events.filter((e) => e.event === "session").at(-1)?.note;

    if (session) {
        const loadMain = (): LoadedAgent | undefined => {
            const file = findSessionTranscript(session);

            if (!file) {
                return undefined;
            }

            const { calls } = readTranscript(file, { mainOnly: true, ...window });
            return { calls, priced: priceWindow(file, session, window.from, window.to) };
        };
        rows.push(mainUsage(session, window, loadMain, { warmSeconds }));
    }

    const totals = totalsOf(rows);

    const text = renderUsage(topic, rows, window);

    if (flags.has("write")) {
        writeFileSync(p.usage, text);
        process.stderr.write(`wrote ${p.usage}\n`);
    }

    if (flags.has("json")) {
        process.stdout.write(
            `${JSON.stringify({ schema: "arena.usage@2", topic, dir, window, rows, totals }, null, 2)}\n`
        );
    } else {
        process.stdout.write(text);
    }

    if (flags.has("record")) {
        const logDir = join(homedir(), ".genesis-tools", "arena");
        mkdirSync(logDir, { recursive: true });
        const summary = {
            schema: "arena.run@3",
            ts: new Date().toISOString(),
            topic,
            dir,
            wallSeconds: Math.round((window.to - window.from) / 1000),
            rounds: roundsDone(p, seats),
            ledger: ledgerCounts(p.ledger),
            totals,
            seats: rows.map((s) => ({
                seat: s.seat,
                model: s.models.join(", ") || s.declaredModel,
                calls: s.calls,
                costUsd: s.costUsd,
                cacheWrite: s.cacheWrite,
                output: s.output,
                breaksTtl: s.breaks.filter((b) => b.cause === "ttl").length,
                breaksOther: s.breaks.filter((b) => b.cause === "other").length,
                resumesWarm: s.resumes.filter((r) => r.warm).length,
                resumesCold: s.resumes.filter((r) => !r.warm && r.idleSeconds !== null).length,
                resumesUnknown: s.resumes.filter((r) => r.idleSeconds === null).length,
                fresh: s.fresh,
            })),
        };
        appendFileSync(join(logDir, "runs.jsonl"), `${JSON.stringify(summary)}\n`);
        process.stderr.write(`recorded in ${join(logDir, "runs.jsonl")}\n`);
    }
}

if (import.meta.main) {
    const { command, flags } = parseArgs(process.argv.slice(2));
    const commands: Record<string, (f: Map<string, string>) => void | Promise<void>> = {
        init: cmdInit,
        track: cmdTrack,
        advise: cmdAdvise,
        snapshot: cmdSnapshot,
        status: cmdStatus,
        wait: cmdWait,
        blocks: cmdBlocks,
        usage: cmdUsage,
    };
    const run = Object.hasOwn(commands, command) ? commands[command] : undefined;

    if (!run) {
        fail(USAGE);
    }

    await run(flags);
}
