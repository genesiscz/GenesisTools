#!/usr/bin/env bun
/**
 * Bookkeeping for a consensus arena: seat files, an event log, cache-aware resume advice,
 * and token usage per seat and phase, read from the seats' own transcripts.
 *
 *   arena.ts init   --dir <d> --topic <T> --seats "opus:xhigh,fable:xhigh" [--case <name>]
 *   arena.ts track  --dir <d> --topic <T> --event spawn|resume|fresh|done|note --seat <n>
 *                   --phase <p> [--agent <id>] [--note <text>]
 *   arena.ts advise --dir <d> --topic <T> --seat <n> [--warm-seconds 270] [--fresh-start 66000]
 *   arena.ts status --dir <d> --topic <T>
 *   arena.ts usage  --dir <d> --topic <T> [--json] [--write] [--record]
 *
 * The event log (<T>.track.jsonl) is the only state this script owns. `advise` answers
 * "resume this seat or start a fresh one": a resumed agent re-reads its whole context, which
 * is cheap only while the prompt cache (5 minutes for Claude subagents) is warm. `usage`
 * reads Claude Code subagent transcripts (~/.claude/projects/<p>/<session>/subagents/
 * agent-<id>.jsonl) and, when `tools` is on PATH, prices them with `tools ai sessions report`.
 *
 * Exit codes: 0 ok · 1 a lookup failed (no seat, no transcript) · 2 usage.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";

type EventKind = "seat" | "spawn" | "resume" | "fresh" | "done" | "note";

interface TrackEvent {
    ts: string;
    event: EventKind;
    seat: number;
    phase?: string;
    agent?: string;
    model?: string;
    effort?: string;
    note?: string;
}

interface Call {
    t: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    context: number;
}

interface CacheBreak {
    at: string;
    gapSeconds: number;
    contextBefore: number;
    rewritten: number;
}

const USAGE = `usage:
  arena.ts init   --dir <d> --topic <T> --seats "opus:xhigh,fable:xhigh" [--case <name>]
  arena.ts track  --dir <d> --topic <T> --event spawn|resume|fresh|done|note --seat <n> --phase <p> [--agent <id>] [--note <text>]
  arena.ts advise --dir <d> --topic <T> --seat <n> [--warm-seconds 270] [--fresh-start 66000]
  arena.ts status --dir <d> --topic <T>
  arena.ts usage  --dir <d> --topic <T> [--json] [--write] [--record]
`;

function fail(message: string, code = 2): never {
    process.stderr.write(`${message}\n`);
    process.exit(code);
}

function parseArgs(argv: string[]): { command: string; flags: Map<string, string> } {
    const [command = "", ...rest] = argv;
    const flags = new Map<string, string>();

    for (let i = 0; i < rest.length; i++) {
        const key = rest[i];

        if (!key.startsWith("--")) {
            fail(`unexpected argument ${key}\n${USAGE}`);
        }

        const next = rest[i + 1];

        if (next === undefined || next.startsWith("--")) {
            flags.set(key.slice(2), "true");
        } else {
            flags.set(key.slice(2), next);
            i++;
        }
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

function paths(dir: string, topic: string) {
    return {
        brief1: join(dir, `${topic}.brief.1.md`),
        brief2: join(dir, `${topic}.brief.2.md`),
        ledger: join(dir, `${topic}.ledger.md`),
        master: join(dir, `${topic}.master.arena.md`),
        track: join(dir, `${topic}.track.jsonl`),
        usage: join(dir, `${topic}.usage.md`),
        seat: (n: number) => join(dir, `${topic}.${n}.arena.md`),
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

function seatFile(topic: string, n: number, model: string, effort: string, caseName: string): string {
    return `---
seat: ${n}
model: ${model}
effort: ${effort}
topic: ${topic}
round: 0
status: waiting
---

# ${topic}: seat ${n} (${model}, ${effort})

## 1. Original design

<!-- Written from ${topic}.brief.1.md only, before reading brief 2 or any peer. Frozen after phase 1. -->

## 2. Design with ${caseName} in consideration

<!-- Written after reading ${topic}.brief.2.md. Name what the real case changed in section 1 and why. Frozen after phase 2. -->

## 3. Current design

<!-- Rewritten in full at the end of every review round. This is what peers and the master read. -->

## 4. Round log

<!-- One "### Round R" per review round: for each peer, agree / disagree (with evidence) / adopt, then your position on every open ledger row. -->
`;
}

function cmdInit(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const caseName = flags.get("case") ?? "the real case";
    const seats = need(flags, "seats")
        .split(",")
        .map((spec) => spec.trim())
        .filter(Boolean)
        .map((spec) => {
            const [model, effort = "default"] = spec.split(":");
            return { model, effort };
        });

    if (seats.length < 2) {
        fail("an arena needs at least two seats");
    }

    mkdirSync(dir, { recursive: true });
    const p = paths(dir, topic);
    const created: string[] = [];
    const writeIfMissing = (file: string, body: string) => {
        if (!existsSync(file)) {
            writeFileSync(file, body);
            created.push(file);
        }
    };

    writeIfMissing(
        p.brief1,
        `# ${topic}: brief 1 (the task, no project context)\n\n## Task\n\n## Rubric\n\n1. \n\n## Output\n\nWrite section 1 of your seat file only.\n`
    );
    writeIfMissing(
        p.brief2,
        `# ${topic}: brief 2 (grounding in ${caseName})\n\nRead this only after section 1 of your seat file is written.\n`
    );

    const seatHeader = seats.map((_, i) => `Seat ${i + 1}`).join(" | ");
    const seatRule = seats.map(() => "---").join("|");
    writeIfMissing(
        p.ledger,
        `# ${topic}: ledger\n\nOne row per question the seats answered differently. Status: open, settled, decided, dropped.\n\n| Id | Question | ${seatHeader} | Status | Settled in |\n|---|---|${seatRule}|---|---|\n`
    );

    for (const [i, seat] of seats.entries()) {
        writeIfMissing(p.seat(i + 1), seatFile(topic, i + 1, seat.model, seat.effort, caseName));
    }

    if (readTrack(p.track).length === 0) {
        const now = new Date().toISOString();
        const rows = seats.map((seat, i) =>
            JSON.stringify({ ts: now, event: "seat", seat: i + 1, model: seat.model, effort: seat.effort })
        );
        appendFileSync(p.track, `${rows.join("\n")}\n`);
        created.push(p.track);
    }

    process.stdout.write(
        created.length ? `created:\n${created.map((f) => `  ${f}`).join("\n")}\n` : "nothing to create\n"
    );
}

function cmdTrack(flags: Map<string, string>): void {
    const p = paths(need(flags, "dir"), need(flags, "topic"));
    const event = need(flags, "event") as EventKind;

    if (!["spawn", "resume", "fresh", "done", "note"].includes(event)) {
        fail(`unknown --event ${event}`);
    }

    const row: TrackEvent = {
        ts: new Date().toISOString(),
        event,
        seat: Number(need(flags, "seat")),
        phase: need(flags, "phase"),
    };
    const agent = flags.get("agent");
    const note = flags.get("note");

    if (agent) {
        row.agent = agent;
    }

    if (note) {
        row.note = note;
    }

    if ((event === "spawn" || event === "fresh") && !agent) {
        fail(`--event ${event} needs --agent <id>: usage reads that agent's transcript`);
    }

    appendFileSync(p.track, `${JSON.stringify(row)}\n`);
    process.stdout.write(`${JSON.stringify(row)}\n`);
}

export function findTranscript(agentId: string): string | undefined {
    const root = join(homedir(), ".claude", "projects");

    if (!existsSync(root)) {
        return undefined;
    }

    const id = agentId.replace(/^agent-/, "");
    const glob = new Glob(`*/*/subagents/agent-${id}.jsonl`);
    let newest: { file: string; mtime: number } | undefined;

    for (const rel of glob.scanSync({ cwd: root, onlyFiles: true })) {
        const file = join(root, rel);
        const mtime = statSync(file).mtimeMs;

        if (!newest || mtime > newest.mtime) {
            newest = { file, mtime };
        }
    }

    return newest?.file;
}

/** One row per API response: a response split over several transcript rows shares one message id. */
export function readCalls(file: string): Call[] {
    const byId = new Map<string, Call>();

    for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.includes('"assistant"')) {
            continue;
        }

        let row: unknown;

        try {
            row = JSON.parse(line);
        } catch {
            continue;
        }

        if (typeof row !== "object" || row === null) {
            continue;
        }

        const r = row as {
            type?: string;
            timestamp?: string;
            message?: { id?: string; usage?: Record<string, number> };
        };

        if (r.type !== "assistant" || !r.message?.usage || !r.timestamp) {
            continue;
        }

        const u = r.message.usage;
        const input = u.input_tokens ?? 0;
        const cacheRead = u.cache_read_input_tokens ?? 0;
        const cacheWrite = u.cache_creation_input_tokens ?? 0;
        byId.set(r.message.id ?? `${r.timestamp}-${byId.size}`, {
            t: Date.parse(r.timestamp),
            input,
            cacheRead,
            cacheWrite,
            output: u.output_tokens ?? 0,
            context: input + cacheRead + cacheWrite,
        });
    }

    return [...byId.values()].sort((a, b) => a.t - b.t);
}

/** A call that re-wrote most of the context the previous call had cached. */
export function cacheBreaks(calls: Call[], minContext = 20_000): CacheBreak[] {
    const breaks: CacheBreak[] = [];

    for (let i = 1; i < calls.length; i++) {
        const before = calls[i - 1];
        const now = calls[i];

        if (before.context >= minContext && now.cacheRead < before.context * 0.5) {
            breaks.push({
                at: new Date(now.t).toISOString(),
                gapSeconds: Math.round((now.t - before.t) / 1000),
                contextBefore: before.context,
                rewritten: now.cacheWrite,
            });
        }
    }

    return breaks;
}

export interface Advice {
    seat: number;
    agent?: string;
    idleSeconds: number;
    warmUntil?: string;
    contextTokens: number;
    freshTokens: number;
    advice: "resume" | "fresh";
    why: string;
}

export function advise(opts: {
    seat: number;
    lastDone?: TrackEvent;
    agent?: string;
    contextTokens: number;
    stateTokens: number;
    now: number;
    warmSeconds: number;
    freshStart: number;
}): Advice {
    const doneAt = opts.lastDone ? Date.parse(opts.lastDone.ts) : opts.now;
    const idleSeconds = Math.round((opts.now - doneAt) / 1000);
    const freshTokens = opts.freshStart + opts.stateTokens;
    const base = {
        seat: opts.seat,
        agent: opts.agent,
        idleSeconds,
        warmUntil: opts.lastDone ? new Date(doneAt + opts.warmSeconds * 1000).toISOString() : undefined,
        contextTokens: opts.contextTokens,
        freshTokens,
    };

    if (idleSeconds <= opts.warmSeconds) {
        return { ...base, advice: "resume", why: `cache still warm (idle ${idleSeconds}s of ${opts.warmSeconds}s)` };
    }

    if (opts.contextTokens > freshTokens * 1.5) {
        return {
            ...base,
            advice: "fresh",
            why: `cache cold; a resume re-writes ${opts.contextTokens} tokens, a fresh seat reads about ${freshTokens}`,
        };
    }

    return {
        ...base,
        advice: "resume",
        why: `cache cold, but the context (${opts.contextTokens}) is not much larger than a fresh start (${freshTokens})`,
    };
}

function seatAgents(events: TrackEvent[], seat: number): string[] {
    return [...new Set(events.filter((e) => e.seat === seat && e.agent).map((e) => e.agent as string))];
}

function arenaStateTokens(dir: string, topic: string, seats: number): number {
    const p = paths(dir, topic);
    const files = [p.brief1, p.brief2, p.ledger, p.master, ...Array.from({ length: seats }, (_, i) => p.seat(i + 1))];

    return Math.round(files.filter(existsSync).reduce((sum, f) => sum + statSync(f).size, 0) / 4);
}

function cmdAdvise(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const seat = Number(need(flags, "seat"));
    const events = readTrack(paths(dir, topic).track);
    const seats = events.filter((e) => e.event === "seat").length;

    if (!events.some((e) => e.seat === seat)) {
        fail(`seat ${seat} is not in the track`, 1);
    }

    const agents = seatAgents(events, seat);
    const agent = agents.at(-1);
    const transcript = agent ? findTranscript(agent) : undefined;
    const calls = transcript ? readCalls(transcript) : [];
    const lastDone = events.filter((e) => e.seat === seat && e.event === "done").at(-1);
    const result = advise({
        seat,
        lastDone,
        agent,
        contextTokens: calls.at(-1)?.context ?? 0,
        stateTokens: arenaStateTokens(dir, topic, seats),
        now: Date.now(),
        warmSeconds: Number(flags.get("warm-seconds") ?? 270),
        freshStart: Number(flags.get("fresh-start") ?? 66_000),
    });

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function cmdStatus(flags: Map<string, string>): void {
    const dir = need(flags, "dir");
    const topic = need(flags, "topic");
    const p = paths(dir, topic);
    const events = readTrack(p.track);
    const seats = events.filter((e) => e.event === "seat");
    const lines: string[] = [`arena ${topic} in ${dir}`];
    const has = (file: string) => (existsSync(file) ? "yes" : "NO");

    lines.push(`brief 1: ${has(p.brief1)} · brief 2: ${has(p.brief2)} · master: ${has(p.master)}`);

    const filled = (text: string, heading: string) => {
        const start = text.indexOf(heading);

        if (start < 0) {
            return false;
        }

        const afterHeadingLine = text.slice(start).replace(/^[^\n]*\n?/, "");
        const end = afterHeadingLine.search(/^## /m);
        const body = end < 0 ? afterHeadingLine : afterHeadingLine.slice(0, end);

        return body.replace(/<!--[\s\S]*?-->/g, "").trim().length > 0;
    };

    for (const s of seats) {
        const file = p.seat(s.seat);
        const text = existsSync(file) ? readFileSync(file, "utf8") : "";
        const rounds = (text.match(/^### Round \d+/gm) ?? []).length;
        const last = events.filter((e) => e.seat === s.seat && e.event !== "seat").at(-1);
        lines.push(
            `seat ${s.seat} (${s.model}, ${s.effort}): original ${filled(text, "## 1. Original design") ? "yes" : "no"} · grounded ${filled(text, "## 2. Design with") ? "yes" : "no"} · current ${filled(text, "## 3. Current design") ? "yes" : "no"} · rounds ${rounds} · last ${last ? `${last.event} ${last.phase ?? ""} ${last.ts}` : "none"}`
        );
    }

    if (existsSync(p.ledger)) {
        const rows = readFileSync(p.ledger, "utf8")
            .split("\n")
            .filter((l) => /^\|\s*[A-Z]*\d+\s*\|/.test(l));
        const count = (status: string) => rows.filter((l) => new RegExp(`\\|\\s*${status}\\s*\\|`, "i").test(l)).length;
        lines.push(
            `ledger: ${rows.length} rows · open ${count("open")} · settled ${count("settled")} · decided ${count("decided")} · dropped ${count("dropped")}`
        );
    }

    if (existsSync(p.master)) {
        const text = readFileSync(p.master, "utf8");
        const signoffs = seats.map((s) => {
            const m = text.match(new RegExp(`^## Sign-off seat ${s.seat}[^\\n]*\\n+([^\\n]*)`, "m"));
            return `seat ${s.seat}: ${m ? m[1].slice(0, 60) : "missing"}`;
        });
        lines.push(`sign-off: ${signoffs.join(" · ")}`);
    }

    process.stdout.write(`${lines.join("\n")}\n`);
}

interface Priced {
    costUsd?: number;
    losses?: number;
}

function priceWithTools(file: string): Priced {
    const run = Bun.spawnSync(["tools", "ai", "sessions", "report", file, "--json"], { stderr: "pipe" });

    if (run.exitCode !== 0) {
        return {};
    }

    try {
        const data = JSON.parse(run.stdout.toString()) as {
            report?: { cost?: { totalUsd?: number }; cache?: { losses?: number } };
        };
        return { costUsd: data.report?.cost?.totalUsd, losses: data.report?.cache?.losses };
    } catch {
        return {};
    }
}

interface SeatUsage {
    seat: number;
    model?: string;
    agents: string[];
    missing: string[];
    calls: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    costUsd?: number;
    phases: Record<string, { calls: number; cacheWrite: number; cacheRead: number; output: number }>;
    breaks: CacheBreak[];
    resumes: { phase?: string; idleSeconds: number; warm: boolean; brokeCache: boolean }[];
    fresh: number;
}

function phaseAt(events: TrackEvent[], seat: number, agent: string, t: number): string {
    const starts = events.filter(
        (e) =>
            e.seat === seat &&
            ["spawn", "resume", "fresh"].includes(e.event) &&
            Date.parse(e.ts) <= t &&
            (!e.agent || e.agent === agent)
    );

    return starts.at(-1)?.phase ?? "unknown";
}

export function seatUsage(
    events: TrackEvent[],
    seat: number,
    load: (agent: string) => { calls: Call[]; priced: Priced } | undefined
): SeatUsage {
    const seatRow = events.find((e) => e.event === "seat" && e.seat === seat);
    const agents = seatAgents(events, seat);
    const usage: SeatUsage = {
        seat,
        model: seatRow?.model,
        agents,
        missing: [],
        calls: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        phases: {},
        breaks: [],
        resumes: [],
        fresh: events.filter((e) => e.seat === seat && e.event === "fresh").length,
    };
    const allCalls: Call[] = [];

    for (const agent of agents) {
        const loaded = load(agent);

        if (!loaded) {
            usage.missing.push(agent);
            continue;
        }

        if (loaded.priced.costUsd !== undefined) {
            usage.costUsd = (usage.costUsd ?? 0) + loaded.priced.costUsd;
        }

        usage.breaks.push(...cacheBreaks(loaded.calls));

        for (const call of loaded.calls) {
            allCalls.push(call);
            usage.calls++;
            usage.input += call.input;
            usage.cacheRead += call.cacheRead;
            usage.cacheWrite += call.cacheWrite;
            usage.output += call.output;
            const phase = phaseAt(events, seat, agent, call.t);
            usage.phases[phase] ??= { calls: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
            const bucket = usage.phases[phase];
            bucket.calls++;
            bucket.cacheWrite += call.cacheWrite;
            bucket.cacheRead += call.cacheRead;
            bucket.output += call.output;
        }
    }

    allCalls.sort((a, b) => a.t - b.t);
    const seatEvents = events.filter((e) => e.seat === seat);

    for (const resume of seatEvents.filter((e) => e.event === "resume")) {
        const at = Date.parse(resume.ts);
        const done = seatEvents.filter((e) => e.event === "done" && Date.parse(e.ts) <= at).at(-1);
        const idleSeconds = done ? Math.round((at - Date.parse(done.ts)) / 1000) : 0;
        const before = allCalls.filter((c) => c.t <= at).at(-1);
        const after = allCalls.find((c) => c.t > at);
        const brokeCache = Boolean(before && after && after.cacheRead < before.context * 0.5);
        usage.resumes.push({ phase: resume.phase, idleSeconds, warm: idleSeconds <= 300, brokeCache });
    }

    return usage;
}

function fmt(n: number): string {
    return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function renderUsage(topic: string, seats: SeatUsage[]): string {
    const out: string[] = [
        `# ${topic}: arena usage`,
        "",
        `Generated ${new Date().toISOString()} by arena.ts usage.`,
        "",
    ];
    out.push(
        "| Seat | Model | Agents | Calls | Cache read | Cache write | Output | Cost | Cache breaks | Resumes warm / cold | Fresh |"
    );
    out.push("|---|---|---|---|---|---|---|---|---|---|---|");

    for (const s of seats) {
        const warm = s.resumes.filter((r) => r.warm).length;
        out.push(
            `| ${s.seat} | ${s.model ?? "?"} | ${s.agents.length}${s.missing.length ? ` (${s.missing.length} missing)` : ""} | ${s.calls} | ${fmt(s.cacheRead)} | ${fmt(s.cacheWrite)} | ${fmt(s.output)} | ${s.costUsd === undefined ? "n/a" : `$${s.costUsd.toFixed(2)}`} | ${s.breaks.length} | ${warm} / ${s.resumes.length - warm} | ${s.fresh} |`
        );
    }

    const total = seats.reduce(
        (acc, s) => ({
            cost: acc.cost + (s.costUsd ?? 0),
            write: acc.write + s.cacheWrite,
            breaks: acc.breaks + s.breaks.length,
        }),
        { cost: 0, write: 0, breaks: 0 }
    );
    out.push(
        "",
        `Total: $${total.cost.toFixed(2)} · cache written ${fmt(total.write)} · cache breaks ${total.breaks}`,
        ""
    );
    out.push(
        "## By phase",
        "",
        "| Seat | Phase | Calls | Cache read | Cache write | Output |",
        "|---|---|---|---|---|---|"
    );

    for (const s of seats) {
        for (const [phase, b] of Object.entries(s.phases)) {
            out.push(
                `| ${s.seat} | ${phase} | ${b.calls} | ${fmt(b.cacheRead)} | ${fmt(b.cacheWrite)} | ${fmt(b.output)} |`
            );
        }
    }

    out.push("", "## Resumes and cache breaks", "");

    for (const s of seats) {
        for (const r of s.resumes) {
            out.push(
                `- seat ${s.seat}, ${r.phase ?? "?"}: idle ${r.idleSeconds}s, ${r.warm ? "warm" : "COLD"}${r.brokeCache ? ", cache broke" : ""}`
            );
        }

        for (const b of s.breaks) {
            out.push(
                `- seat ${s.seat}: cache break at ${b.at} after ${b.gapSeconds}s, ${fmt(b.contextBefore)} context, ${fmt(b.rewritten)} re-written`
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
    const seats = events.filter((e) => e.event === "seat").map((e) => e.seat);

    if (seats.length === 0) {
        fail(`no seats in ${p.track}; run init first`, 1);
    }

    const load = (agent: string) => {
        const file = findTranscript(agent);
        return file ? { calls: readCalls(file), priced: priceWithTools(file) } : undefined;
    };
    const result = seats.map((seat) => seatUsage(events, seat, load));

    if (flags.has("json")) {
        process.stdout.write(`${JSON.stringify({ schema: "arena.usage@1", topic, dir, seats: result }, null, 2)}\n`);
    } else {
        const text = renderUsage(topic, result);
        process.stdout.write(text);

        if (flags.has("write")) {
            writeFileSync(p.usage, text);
            process.stderr.write(`wrote ${p.usage}\n`);
        }
    }

    if (flags.has("record")) {
        const logDir = join(homedir(), ".genesis-tools", "arena");
        mkdirSync(logDir, { recursive: true });
        const summary = {
            ts: new Date().toISOString(),
            topic,
            dir,
            seats: result.map((s) => ({
                seat: s.seat,
                model: s.model,
                calls: s.calls,
                costUsd: s.costUsd,
                cacheWrite: s.cacheWrite,
                breaks: s.breaks.length,
                resumesWarm: s.resumes.filter((r) => r.warm).length,
                resumesCold: s.resumes.filter((r) => !r.warm).length,
                fresh: s.fresh,
            })),
        };
        appendFileSync(join(logDir, "runs.jsonl"), `${JSON.stringify(summary)}\n`);
        process.stderr.write(`recorded in ${join(logDir, "runs.jsonl")}\n`);
    }
}

if (import.meta.main) {
    const { command, flags } = parseArgs(process.argv.slice(2));
    const commands: Record<string, (f: Map<string, string>) => void> = {
        init: cmdInit,
        track: cmdTrack,
        advise: cmdAdvise,
        status: cmdStatus,
        usage: cmdUsage,
    };
    const run = commands[command];

    if (!run) {
        fail(USAGE);
    }

    run(flags);
}
