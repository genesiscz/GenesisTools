import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as sessionRows from "@app/ai/lib/sessions/agent-session-rows";
import type { CodexSessionMeta } from "@app/codex/lib/store";
import type { GrokSessionMeta } from "@app/grok/lib/store";
import * as historyCatalog from "@genesiscz/utils/agent-sessions/open-service";
import * as fileScan from "@genesiscz/utils/ai/transcripts/file-scan";
import * as nativeScan from "@genesiscz/utils/ai/transcripts/native-scan";
import * as transcriptResolver from "@genesiscz/utils/ai/transcripts/resolve";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { Command } from "commander";
import { registerAgentsCommand } from "../../commands/agents";
import { agentsMailDoor, agentsTreeDoor } from "../../server/doors/agents";
import { hubArgs, hubUrl } from "../open";
import { commitFlagsProblem, isHubCommitSha } from "../pr-ref";
import * as codexAgents from "./codex-agents";
import { agentCounts } from "./counts";
import { freshMtime, hubAgents, openSessionsReader, parentsOfRecentAgents } from "./index";
import { agentMail, readAgentMail } from "./mail";
import { readParent, startedAtOf } from "./parent";
import { unreadInbox } from "./team";
import { type ParentRow, promptPreview, withoutFullPrompts } from "./tree";
import type { AgentNode } from "./types";
import * as workerListing from "./workers";
import { codexWorkerNode, grokWorkerNode } from "./workers";

const NOW = Date.parse("2026-03-10T12:00:00.000Z");
const HOUR = 3_600_000;
const SESSION = "5e551011-aaaa-bbbb-cccc-000000000001";
const TEAM = "session-5e551011";

function lines(...records: unknown[]): string {
    return `${records.map((record) => SafeJSON.stringify(record)).join("\n")}\n`;
}

function write(path: string, text: string, mtimeMs: number): void {
    writeFileSync(path, text);
    utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

const prompt = (at: string, content: string) => ({ type: "user", timestamp: at, message: { role: "user", content } });
const reply = (model: string) => ({
    type: "assistant",
    timestamp: "2026-03-10T10:05:00.000Z",
    message: { model, stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
});
const toolUse = (id: string, name: string, input: Record<string, unknown> = {}) => ({
    type: "assistant",
    timestamp: "2026-03-10T10:02:00.000Z",
    message: { model: "claude-test-1", stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] },
});
const notification = (taskId: string, status: string) => ({
    type: "queue-operation",
    operation: "enqueue",
    content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<status>${status}</status>\n<summary>Agent finished</summary>\n</task-notification>`,
});

/**
 * One lead session with: a teammate still in the team (idle, 2 unread mails), a teammate the
 * config dropped (completed), a background agent the parent was told failed, a foreground agent
 * that started a nested one, and a background agent still working.
 */
function fixture() {
    const root = mkdtempSync(join(tmpdir(), "gt-hub-agents-"));
    const projects = join(root, "projects", "-tmp-demo");
    const dir = join(projects, SESSION, "subagents");
    const teams = join(root, "teams");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(teams, TEAM, "inboxes"), { recursive: true });

    const parentFile = join(projects, `${SESSION}.jsonl`);
    write(
        parentFile,
        lines(
            prompt("2026-03-10T09:00:00.000Z", "lead the work"),
            notification("abgfail0000000001", "completed"),
            // The later notification for the same task wins.
            notification("abgfail0000000001", "failed"),
            // A Monitor event carries no status and is skipped.
            { type: "queue-operation", content: "<task-notification>\n<task-id>bmon</task-id>\n</task-notification>" }
        ),
        NOW - 10 * 60_000
    );

    const agent = (id: string, meta: Record<string, unknown>, records: unknown[], mtimeMs: number) => {
        write(join(dir, `agent-${id}.jsonl`), lines(...records), mtimeMs);
        writeFileSync(join(dir, `agent-${id}.meta.json`), SafeJSON.stringify(meta));
    };

    agent(
        "aworker-one-0000000000000001",
        { name: "worker-one", agentType: "worker-one", taskKind: "in_process_teammate", teamName: TEAM, spawnDepth: 0 },
        [
            prompt(
                "2026-03-10T10:00:00.000Z",
                '<teammate-message teammate_id="team-lead" summary="start">\nBuild the list.\n</teammate-message>'
            ),
            toolUse("toolu_t1", "Bash"),
            toolUse("toolu_t2", "SendMessage", { to: "team-lead", message: "list built" }),
            prompt(
                "2026-03-10T10:03:00.000Z",
                '<teammate-message teammate_id="team-lead">\nThanks, now the detail.\n</teammate-message>'
            ),
            reply("claude-test-1"),
        ],
        NOW - 30 * 60_000
    );
    agent(
        "aworker-two-0000000000000002",
        { name: "worker-two", taskKind: "in_process_teammate", teamName: TEAM, spawnDepth: 0 },
        // Its last act approved the shutdown, so the config dropped it: finished, not mid-work.
        [
            prompt("2026-03-10T10:00:00.000Z", "probe"),
            toolUse("toolu_t3", "SendMessage", {
                to: "team-lead",
                message: { type: "shutdown_response", request_id: "r1", approve: true },
            }),
        ],
        NOW - 60 * 60_000
    );
    agent(
        "aworker-three-0000000000000003",
        { name: "worker-three", taskKind: "in_process_teammate", teamName: TEAM, spawnDepth: 0 },
        // Dropped from the config while mid-work, with no shutdown approval: killed.
        [prompt("2026-03-10T10:00:00.000Z", "probe"), toolUse("toolu_t4", "Bash")],
        NOW - 70 * 60_000
    );
    agent(
        "abgfail0000000001",
        { description: "Research the bug", toolUseId: "toolu_bg1", spawnDepth: 1, requestShape: "background" },
        [prompt("2026-03-10T10:00:00.000Z", "research"), reply("claude-test-2")],
        NOW - 20 * 60_000
    );
    agent(
        "afg00000000000001",
        {
            description: "Plan the change",
            toolUseId: "toolu_fg1",
            spawnDepth: 1,
            requestShape: "foreground",
            model: "inherit",
        },
        [prompt("2026-03-10T10:00:00.000Z", "plan"), toolUse("toolu_nested1", "Agent"), reply("claude-test-3")],
        NOW - 40 * 60_000
    );
    agent(
        "anested0000000001",
        { description: "Nested search", toolUseId: "toolu_nested1", spawnDepth: 2, requestShape: "foreground" },
        [prompt("2026-03-10T10:01:00.000Z", "search"), reply("claude-test-3")],
        NOW - 45 * 60_000
    );
    agent(
        "arunning000000001",
        { description: "Still working", toolUseId: "toolu_run1", spawnDepth: 1, requestShape: "background" },
        [prompt("2026-03-10T11:59:00.000Z", "work"), toolUse("toolu_r1", "Bash")],
        NOW - 5_000
    );

    writeFileSync(
        join(teams, TEAM, "config.json"),
        SafeJSON.stringify({
            name: TEAM,
            leadSessionId: SESSION,
            members: [
                { agentId: `team-lead@${TEAM}`, name: "team-lead", backendType: "in-process" },
                { agentId: `worker-one@${TEAM}`, name: "worker-one", model: "opus", backendType: "in-process" },
            ],
        })
    );
    writeFileSync(
        join(teams, TEAM, "inboxes", "worker-one.json"),
        SafeJSON.stringify([
            { from: "team-lead", text: "delivered", timestamp: "2026-03-10T10:03:00.000Z", read: true },
            { from: "team-lead", text: "not yet", timestamp: "2026-03-10T11:00:00.000Z", read: false },
            { from: "worker-two", text: "also not yet", timestamp: "2026-03-10T11:01:00.000Z", read: false },
        ])
    );

    const row: ParentRow = {
        sessionId: SESSION,
        title: "demo lead",
        project: "demo",
        cwd: "/tmp/demo",
        filePath: parentFile,
        model: "claude-lead",
        account: "work",
        mtime: NOW - 10 * 60_000,
    };
    return { root, dir, teams, row };
}

function find(nodes: AgentNode[], id: string): AgentNode | undefined {
    for (const node of nodes) {
        if (node.id === id) {
            return node;
        }

        const inner = find(node.children, id);
        if (inner) {
            return inner;
        }
    }

    return undefined;
}

describe("hub agents tree", () => {
    test("a session's start is read once while its transcript stays the same file, compressed or not", () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-agents-start-"));
        const line = (at: string) =>
            `${SafeJSON.stringify({ timestamp: at, type: "session_meta" }, { strict: true })}\n`;
        const packed = join(dir, "rollout.jsonl.zst");
        const plain = join(dir, "session.jsonl");
        writeFileSync(packed, Bun.zstdCompressSync(line("2026-01-02T03:04:05.000Z")));
        writeFileSync(plain, "");
        const heads = spyOn(nativeScan, "readHead");

        try {
            expect([startedAtOf(packed), startedAtOf(packed)]).toEqual([
                "2026-01-02T03:04:05.000Z",
                "2026-01-02T03:04:05.000Z",
            ]);
            expect(heads).toHaveBeenCalledTimes(1);
            // No line yet is an answer for this file only: the first line changes it.
            expect(startedAtOf(plain)).toBeNull();
            writeFileSync(plain, line("2026-01-03T00:00:00.000Z"));
            expect(startedAtOf(plain)).toBe("2026-01-03T00:00:00.000Z");
            expect(startedAtOf(join(dir, "gone.jsonl"))).toBeNull();
        } finally {
            heads.mockRestore();
        }
    });

    const { teams, row, dir } = fixture();
    const parent = readParent(row, [], teams, { now: NOW });

    test("every agent gets its kind, status and team facts", () => {
        const summary = (id: string) => {
            const node = find(parent.children, id);
            return node && { kind: node.kind, status: node.status, unread: node.unreadMail, team: node.team };
        };

        expect(summary("aworker-one-0000000000000001")).toEqual({
            kind: "teammate",
            status: "idle",
            unread: 2,
            team: TEAM,
        });
        expect(summary("aworker-two-0000000000000002")).toEqual({
            kind: "teammate",
            status: "completed",
            unread: 0,
            team: TEAM,
        });
        expect(summary("aworker-three-0000000000000003")).toMatchObject({ kind: "teammate", status: "killed" });
        expect(summary("abgfail0000000001")).toMatchObject({ kind: "background", status: "failed", team: null });
        expect(summary("afg00000000000001")).toMatchObject({ kind: "foreground", status: "completed" });
        expect(summary("arunning000000001")).toMatchObject({ kind: "background", status: "running" });
    });

    test("an agent started by another agent hangs under it; running agents sort first", () => {
        expect(parent.children.map((node) => node.id)).toEqual([
            "arunning000000001",
            "abgfail0000000001",
            "aworker-one-0000000000000001",
            "afg00000000000001",
            "aworker-two-0000000000000002",
            "aworker-three-0000000000000003",
        ]);
        expect(find(parent.children, "afg00000000000001")?.children.map((node) => node.id)).toEqual([
            "anested0000000001",
        ]);
        expect(find(parent.children, "anested0000000001")?.spawnDepth).toBe(2);
    });

    test("row fields: tool calls, spawn prompt without its envelope, model, backend, parent facts", () => {
        const one = find(parent.children, "aworker-one-0000000000000001");
        expect(one).toMatchObject({
            harness: "claude",
            name: "worker-one",
            toolCalls: 2,
            spawnPrompt: "Build the list.",
            model: "claude-test-1",
            account: "work",
            backendType: "in-process",
            spawnDepth: 0,
            startedAt: "2026-03-10T10:00:00.000Z",
            filePath: join(dir, "agent-aworker-one-0000000000000001.jsonl"),
        });
        // `inherit` is no model: the transcript's own reply names it.
        expect(find(parent.children, "afg00000000000001")?.model).toBe("claude-test-3");
        expect(parent).toMatchObject({
            sessionId: SESSION,
            title: "demo lead",
            startedAt: "2026-03-10T09:00:00.000Z",
            live: true,
        });
    });

    test("a Grok session is a parent of its own harness, with no Claude sub-agents read for it", () => {
        const home = mkdtempSync(join(tmpdir(), "gt-hub-agents-grok-"));
        const file = join(home, "sessions", "%2Ftmp%2Fwork", "019a0000-0000-7000-8000-000000000001", "updates.jsonl");
        mkdirSync(join(file, ".."), { recursive: true });
        write(file, "", NOW - 5 * HOUR);
        const parent = readParent(
            {
                ...row,
                provider: "grok",
                sessionId: "019a0000-0000-7000-8000-000000000001",
                filePath: file,
                mtime: NOW - 5 * HOUR,
            },
            [],
            teams,
            { now: NOW }
        );
        expect(parent).toMatchObject({ provider: "grok", children: [] });
    });

    test("a parent with no agents and no recent write is not live", () => {
        const quiet = mkdtempSync(join(tmpdir(), "gt-hub-agents-quiet-"));
        const file = join(quiet, "11111111-0000-0000-0000-000000000000.jsonl");
        write(file, lines(prompt("2026-03-09T09:00:00.000Z", "hi")), NOW - 5 * HOUR);
        const lonely = readParent(
            { ...row, sessionId: "11111111-0000-0000-0000-000000000000", filePath: file, mtime: NOW - 5 * HOUR },
            [],
            teams,
            { now: NOW }
        );
        expect(lonely).toMatchObject({ live: false, children: [] });
    });
});

describe("hub agents mail", () => {
    const { teams, dir } = fixture();

    test("mail rejects path traversal through both local and server entry points", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-hub-mail-"));
        const session = "fixture-session";
        const subagents = join(root, session, "subagents");
        const parentFile = join(root, `${session}.jsonl`);
        mkdirSync(subagents, { recursive: true });
        writeFileSync(parentFile, "");
        writeFileSync(
            join(subagents, "agent-a123.jsonl"),
            lines(prompt("2026-03-10T10:00:00.000Z", '<teammate-message teammate_id="alice">normal</teammate-message>'))
        );
        writeFileSync(
            join(root, session, "outside.jsonl"),
            lines(
                prompt("2026-03-10T10:00:00.000Z", '<teammate-message teammate_id="alice">outside</teammate-message>')
            )
        );
        const resolveSpy = spyOn(transcriptResolver, "resolveTranscript").mockResolvedValue({
            provider: "claude",
            source: "native",
            sessionId: session,
            filePath: parentFile,
        });
        try {
            const normal = await agentMail({ session, agent: "agent-a123.jsonl", teamsRoot: root });
            expect(normal.received[0]?.text).toBe("normal");
            for (const agent of ["../../../outside", "..\\..\\outside", "a123/child", "a123\0child", ""]) {
                await expect(agentMail({ session, agent, teamsRoot: root })).rejects.toThrow("Invalid agent id");
            }
            const normalParsed = agentsMailDoor.match([
                "hub",
                "agents",
                "mail",
                "--session",
                session,
                "--agent",
                "a123",
                "--json",
            ]);
            if (!normalParsed) {
                throw new Error("server did not match the normal mail request");
            }
            const allowed = await agentsMailDoor.run(normalParsed, { signal: new AbortController().signal });
            expect(allowed.exit).toBe(0);
            expect(allowed.stdout).toContain("normal");
            const parsed = agentsMailDoor.match([
                "hub",
                "agents",
                "mail",
                "--session",
                session,
                "--agent",
                "../../../outside",
                "--json",
            ]);
            expect(parsed).not.toBeNull();
            if (!parsed) {
                throw new Error("server did not match the mail request");
            }
            const denied = await agentsMailDoor.run(parsed, { signal: new AbortController().signal });
            expect(denied.exit).toBe(1);
            expect(denied.stdout).not.toContain("outside");
            expect(denied.stderr).toContain("Invalid agent id");
        } finally {
            resolveSpy.mockRestore();
        }
    });

    test("a revived workflow agent's mail comes from both its files, and its name from the run folder's metadata", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-hub-mail-revived-"));
        const session = "fixture-revived";
        const direct = join(root, session, "subagents");
        const run = join(direct, "workflows", "wf-run-1");
        const parentFile = join(root, `${session}.jsonl`);
        mkdirSync(run, { recursive: true });
        writeFileSync(parentFile, "");
        // The original transcript and its metadata stay in the run folder; the revival has no metadata.
        writeFileSync(
            join(run, "agent-arevived.jsonl"),
            lines(prompt("2026-03-10T10:00:00.000Z", '<teammate-message teammate_id="lead">first</teammate-message>'))
        );
        writeFileSync(
            join(run, "agent-arevived.meta.json"),
            SafeJSON.stringify({ name: "worker-one", teamName: TEAM })
        );
        writeFileSync(
            join(direct, "agent-arevived.jsonl"),
            lines(prompt("2026-03-10T10:30:00.000Z", '<teammate-message teammate_id="lead">again</teammate-message>'))
        );
        const resolveSpy = spyOn(transcriptResolver, "resolveTranscript").mockResolvedValue({
            provider: "claude",
            source: "native",
            sessionId: session,
            filePath: parentFile,
        });

        try {
            const mail = await agentMail({ session, agent: "arevived", teamsRoot: teams });

            expect(mail.received.map((message) => message.text)).toEqual(["first", "again"]);
            expect(mail.unread.map((message) => message.text)).toEqual(["not yet", "also not yet"]);
        } finally {
            resolveSpy.mockRestore();
        }
    });

    test("received messages keep their arrival time; sent ones come from SendMessage calls", () => {
        const unread = unreadInbox(teams, TEAM, "worker-one").map((entry) => ({
            from: entry.from,
            at: entry.timestamp,
            text: entry.text,
        }));
        const mail = readAgentMail(join(dir, "agent-aworker-one-0000000000000001.jsonl"), unread);
        expect(mail).toEqual({
            received: [
                { from: "team-lead", at: "2026-03-10T10:00:00.000Z", text: "Build the list." },
                { from: "team-lead", at: "2026-03-10T10:03:00.000Z", text: "Thanks, now the detail." },
            ],
            sent: [{ to: "team-lead", at: "2026-03-10T10:02:00.000Z", text: "list built" }],
            unread: [
                { from: "team-lead", at: "2026-03-10T11:00:00.000Z", text: "not yet" },
                { from: "worker-two", at: "2026-03-10T11:01:00.000Z", text: "also not yet" },
            ],
        });
    });
    test("a teammate with no inbox file logs it once, and an unreadable inbox is a warning", () => {
        const debug = spyOn(logger, "debug");
        const warn = spyOn(logger, "warn");
        try {
            for (let read = 0; read < 3; read++) {
                expect(unreadInbox(teams, TEAM, "no-mail-yet")).toEqual([]);
            }
            const missing = debug.mock.calls.filter(([, message]) => String(message).includes("no inbox"));
            expect(missing).toHaveLength(1);

            mkdirSync(join(teams, TEAM, "inboxes", "a-folder.json"), { recursive: true });
            expect(unreadInbox(teams, TEAM, "a-folder")).toEqual([]);
            expect(warn.mock.calls.filter(([, message]) => String(message).includes("inbox unreadable"))).toHaveLength(
                1
            );
        } finally {
            debug.mockRestore();
            warn.mockRestore();
        }
    });
});

function workerMeta(name: string): CodexSessionMeta {
    return {
        name,
        daemonPid: 1,
        cwd: "/tmp",
        model: "gpt-test",
        accountName: "work",
        sandbox: "workspace-write",
        approvalPolicy: "never",
        writePolicy: "allow",
        status: "closed",
        agentName: `codex_${name}`,
        rendezvousSession: SESSION,
        agentsEnabled: true,
        startedAt: "2026-03-10T10:00:00.000Z",
        lastEventAt: "2026-03-10T10:10:00.000Z",
        codexVersion: "0.0.0",
        pendingApprovals: {},
    };
}

describe("hub agents workers", () => {
    const dir = mkdtempSync(join(tmpdir(), "gt-hub-workers-"));

    test("a codex worker: status from its meta, tool calls from its event log, prompt from its launch file", () => {
        const item = (type: string) =>
            SafeJSON.stringify({ source: "app-server", method: "item/started", params: { item: { type, id: "x" } } });
        writeFileSync(
            join(dir, "probe-codex.jsonl"),
            `${[item("userMessage"), item("commandExecution"), item("reasoning"), item("mcpToolCall")].join("\n")}\n`
        );
        writeFileSync(join(dir, "probe-codex.launch.json"), SafeJSON.stringify({ prompt: "measure mail" }));
        const meta = workerMeta("probe-codex");

        const worker = codexWorkerNode(meta, dir, NOW);
        expect(worker.rendezvousSession).toBe(SESSION);
        expect(worker.node).toMatchObject({
            id: "probe-codex",
            harness: "codex",
            kind: "worker",
            status: "completed",
            toolCalls: 2,
            model: "gpt-test",
            account: "work",
            spawnPrompt: "measure mail",
            filePath: join(dir, "probe-codex.jsonl"),
        });
        expect(
            codexWorkerNode({ ...meta, threadId: "thread-1", home: "/fixture/codex-home" }, dir, NOW).node
        ).toMatchObject({ nativeSessionId: "thread-1", sourceHome: "/fixture/codex-home" });
        expect(
            codexWorkerNode({ ...meta, status: "running", lastEventAt: new Date(NOW).toISOString() }, dir, NOW).node
                .status
        ).toBe("running");
    });

    test("a grok worker: every turn's tool calls, the last turn file opens, an unended turn runs", () => {
        const call = SafeJSON.stringify({ type: "tool_call", toolCallId: "c1", title: "grep" });
        const update = SafeJSON.stringify({ type: "tool_call_update", toolCallId: "c1" });
        write(join(dir, "probe-grok.turn1.jsonl"), `${call}\n${update}\n`, NOW - 60_000);
        write(join(dir, "probe-grok.turn2.jsonl"), `${call}\n${call}\n`, NOW - 30_000);
        const meta = {
            name: "probe-grok",
            sessionId: "g-1",
            cwd: "/tmp",
            workerHome: "/tmp/home",
            model: "grok-test",
            readOnly: false,
            turns: 2,
            createdAt: "2026-03-10T11:00:00.000Z",
            rendezvousSession: SESSION,
            lastTurn: { turn: 2, ended: false, exitCode: null, at: "2026-03-10T11:59:00.000Z" },
        } satisfies GrokSessionMeta;

        const worker = grokWorkerNode(meta, dir, NOW, () => "work");
        expect(worker.node).toMatchObject({
            harness: "grok",
            status: "running",
            toolCalls: 3,
            account: "work",
            filePath: join(dir, "probe-grok.turn2.jsonl"),
        });
        const ended = { ...meta, lastTurn: { turn: 2, ended: true, exitCode: 1, at: meta.lastTurn.at } };
        expect(grokWorkerNode(ended, dir, NOW).node.status).toBe("failed");
        // Delivery finds a worker by its native session and home, not by the name in `id`.
        expect(worker.node).toMatchObject({ nativeSessionId: "g-1", sourceHome: "/tmp/home" });
    });

    test("a grok worker's first turn runs before its meta counts any turn", () => {
        const call = SafeJSON.stringify({ type: "tool_call", toolCallId: "c1", title: "grep" });
        write(join(dir, "fresh-grok.turn1.jsonl"), `${call}\n`, NOW - 5_000);
        const meta = {
            name: "fresh-grok",
            sessionId: "g-2",
            cwd: "/tmp",
            workerHome: "/tmp/home",
            model: "grok-test",
            readOnly: false,
            turns: 0,
            createdAt: "2026-03-10T11:59:00.000Z",
            rendezvousSession: SESSION,
        } satisfies GrokSessionMeta;

        expect(grokWorkerNode(meta, dir, NOW).node).toMatchObject({
            status: "running",
            filePath: join(dir, "fresh-grok.turn1.jsonl"),
        });
    });
});

describe("hub open deep link", () => {
    test("the documented commit-link outcomes distinguish a PR miss from a repo-only link", async () => {
        const readme = await Bun.file(new URL("../../README.md", import.meta.url)).text();
        const outcomes = readme
            .split("\n")
            .filter((line) => line.startsWith("| `pr` + `commit`") || line.startsWith("| `repo` + `commit`"))
            .map((line) =>
                line
                    .split("|")
                    .slice(1, -1)
                    .map((cell) => cell.trim())
            );
        expect(outcomes).toEqual([
            ["`pr` + `commit`, commit belongs to the PR", "Select that commit in the PR diff."],
            ["`pr` + `commit`, commit absent from the PR", "Show the whole PR and a missing-commit notice."],
            ["`repo` + `commit`", "Open the commit in the project's Worktrees diff."],
        ]);
    });

    test("the app arguments and the URL carry the parent session and the agent", () => {
        expect(hubArgs({ session: SESSION, agent: "aworker-one-0000000000000001" })).toEqual([
            "--hub",
            "--session",
            SESSION,
            "--agent",
            "aworker-one-0000000000000001",
        ]);
        expect(hubUrl({ session: SESSION, agent: "aworker-one-0000000000000001" })).toBe(
            `genesis-tools://hub?session=${SESSION}&agent=aworker-one-0000000000000001`
        );
        // A space stays %20: URLComponents reads `+` as a literal plus.
        expect(hubUrl({ mode: "sessions", filter: "two words" })).toBe(
            "genesis-tools://hub?mode=sessions&filter=two%20words"
        );
        expect(hubArgs({ mode: "sessions", session: SESSION })).toEqual([
            "--hub",
            "--mode",
            "sessions",
            "--session",
            SESSION,
        ]);
    });

    test("a commit link names its PR with an encoded #, or its project", () => {
        expect(hubUrl({ pr: "acme/app#7", commit: "abc1234" })).toBe(
            "genesis-tools://hub?pr=acme%2Fapp%237&commit=abc1234"
        );
        expect(hubArgs({ pr: "acme/app#7", commit: "abc1234" })).toEqual([
            "--hub",
            "--pr",
            "acme/app#7",
            "--commit",
            "abc1234",
        ]);
        expect(hubUrl({ repo: "/tmp/my app", commit: "abc1234def" })).toBe(
            "genesis-tools://hub?repo=%2Ftmp%2Fmy%20app&commit=abc1234def"
        );
        expect(hubArgs({ repo: "acme/app", commit: "abc1234" })).toEqual([
            "--hub",
            "--repo",
            "acme/app",
            "--commit",
            "abc1234",
        ]);
    });

    test("relative checkout paths are anchored before opening or printing a link", () => {
        for (const repo of [".", "..", "./app", "../my app"]) {
            const absolute = resolve(repo);
            expect(hubArgs({ repo, commit: "abc1234" })).toEqual(["--hub", "--repo", absolute, "--commit", "abc1234"]);
            expect(hubUrl({ repo, commit: "abc1234" })).toBe(
                `genesis-tools://hub?repo=${encodeURIComponent(absolute)}&commit=abc1234`
            );
        }

        expect(hubArgs({ repo: "group/app", commit: "abc1234" })[2]).toBe("group/app");
        expect(hubUrl({ repo: "group/sub/app", commit: "abc1234" })).toContain("repo=group%2Fsub%2Fapp");
        expect(hubArgs({ repo: "~/app", commit: "abc1234" })[2]).toBe("~/app");
    });

    test("--commit takes 7 to 40 hex characters and needs its PR or its project", () => {
        expect(isHubCommitSha("ABC1234")).toBe(true);
        expect(isHubCommitSha("abc123")).toBe(false);
        expect(isHubCommitSha("abc123g")).toBe(false);
        expect(isHubCommitSha("a".repeat(41))).toBe(false);
        expect(isHubCommitSha("abc1234..def5678")).toBe(true);
        expect(isHubCommitSha("abc1234...def5678")).toBe(false);
        expect(isHubCommitSha("abc1234..")).toBe(false);
        expect(commitFlagsProblem({ pr: "acme/app#7", commit: "abc1234" })).toBeUndefined();
        expect(commitFlagsProblem({ repo: "acme/app", commit: "abc1234" })).toBeUndefined();
        expect(commitFlagsProblem({})).toBeUndefined();
        expect(commitFlagsProblem({ commit: "abc1234" })).toContain("--pr");
        expect(commitFlagsProblem({ commit: "main" })).toContain("7 to 40 hex");
        expect(commitFlagsProblem({ repo: "acme/app" })).toContain("--commit");
        expect(commitFlagsProblem({ repo: "acme/app", pr: "7", commit: "abc1234" })).toContain("one of them");
    });
});

describe("tools hub agents mail argv", () => {
    test("`agents mail --session X --agent Y --json` reaches mail although `agents` has its own --session", async () => {
        const calls: unknown[] = [];
        const program = new Command().name("hub").option("-v, --verbose");
        program.exitOverride();
        registerAgentsCommand(program, {
            tree: async () => ({ generatedAt: "", parents: [], orphans: [] }),
            agent: async () => null,
            mail: async (options) => {
                calls.push(options);
                return { received: [], sent: [], unread: [] };
            },
            counts: async () => ({ generatedAt: "", agents: [] }),
        });

        await program.parseAsync(
            ["agents", "mail", "--session", "1b4001ba", "--agent", "aworker-one-0000000000000001", "--json"],
            { from: "user" }
        );
        expect(calls).toEqual([{ session: "1b4001ba", agent: "aworker-one-0000000000000001" }]);
    });
});

describe("spawn prompts: previews in the list, the whole prompt from the one-agent door", () => {
    test("a preview folds whitespace and cuts at 200 characters", () => {
        expect(promptPreview("Build\n\n  the   list.")).toBe("Build the list.");
        const long = promptPreview("word ".repeat(100));
        expect(long?.length).toBe(200);
        expect(long?.endsWith("…")).toBe(true);
        expect(promptPreview(null)).toBeNull();
    });

    test("a preview of a long prompt is the same as folding the whole prompt, whitespace at the cut included", () => {
        const whole = (prompt: string) => {
            const folded = prompt.replace(/\s+/g, " ").trim();
            return folded.length > 200 ? `${folded.slice(0, 199)}…` : folded;
        };
        const prompts = [
            `${" ".repeat(5_000)}start ${"word ".repeat(2_000)}`,
            `${"a".repeat(200)}${" ".repeat(3_000)}`,
            `${"a".repeat(199)}\n\n${"b".repeat(5_000)}`,
            `${"x ".repeat(399)}${"\t".repeat(2_000)}end`,
            `${"word\n".repeat(160)}`,
            `${" ".repeat(801)}${"a".repeat(201)}`,
        ];
        for (const prompt of prompts) {
            expect(promptPreview(prompt)).toBe(whole(prompt));
        }
    });

    test("the list form drops every full prompt, nested ones too, and keeps the previews", () => {
        const { teams, row } = fixture();
        const listed = withoutFullPrompts(readParent(row, [], teams, { now: NOW }).children);
        const one = find(listed, "aworker-one-0000000000000001");
        expect(one).toMatchObject({ spawnPrompt: null, spawnPromptPreview: "Build the list." });
        expect(find(listed, "anested0000000001")).toMatchObject({ spawnPrompt: null, spawnPromptPreview: "search" });
    });

    test("`agents --session P --agent C --json` asks the one-agent door, not the list", async () => {
        const asked: unknown[] = [];
        const program = new Command().name("hub").option("-v, --verbose");
        program.exitOverride();
        registerAgentsCommand(program, {
            tree: async () => {
                throw new Error("the list must not be read");
            },
            agent: async (options) => {
                asked.push({ session: options.session, agent: options.agent });
                return null;
            },
            mail: async () => ({ received: [], sent: [], unread: [] }),
            counts: async () => ({ generatedAt: "", agents: [] }),
        });

        await program.parseAsync(["agents", "--session", "5e551011", "--agent", "aworker-one", "--json"], {
            from: "user",
        });
        expect(asked).toEqual([{ session: "5e551011", agent: "aworker-one" }]);
        process.exitCode = 0;
    });
});

describe("tools hub agents --session --workers", () => {
    test("answers the session with its own workers and scans no transcript", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-hub-workers-only-"));
        const filePath = join(root, `${SESSION}.jsonl`);
        write(filePath, lines(prompt("2026-03-10T10:00:00.000Z", "go")), NOW);
        const node = (id: string): AgentNode => codexWorkerNode(workerMeta(id), root, NOW).node;
        const resolved = spyOn(transcriptResolver, "resolveTranscripts").mockImplementation(
            async (ids, _roots, provider) =>
                new Map(
                    ids.map((id) => [
                        id,
                        provider === "claude"
                            ? { provider: "claude" as const, source: "native" as const, sessionId: SESSION, filePath }
                            : new Error(`No session file found for ${id}`),
                    ])
                )
        );
        const listed = spyOn(workerListing, "listWorkers").mockImplementation(async () => [
            { node: node("mine"), rendezvousSession: SESSION },
        ]);
        const scans = [
            spyOn(fileScan, "readTaskNotifications"),
            spyOn(fileScan, "scanClaudeToolCalls"),
            spyOn(sessionRows, "listAgentSessionRows"),
        ];
        try {
            const tree = await hubAgents({ session: SESSION.slice(0, 8), workersOnly: true, now: NOW });
            expect(tree.parents.map((parent) => [parent.sessionId, parent.children.map((child) => child.id)])).toEqual([
                [SESSION, ["mine"]],
            ]);
            expect(listed.mock.calls[0]?.[0].session).toBe(SESSION);
            for (const scan of scans) {
                expect(scan).not.toHaveBeenCalled();
            }
        } finally {
            for (const spy of [resolved, listed, ...scans]) {
                spy.mockRestore();
            }
        }
    });

    test("the server's door takes --workers with a session, and leaves it to the command without one", () => {
        expect(agentsTreeDoor.match(["hub", "agents", "--session", "s1", "--workers", "--json"])).toMatchObject({
            session: "s1",
            workersOnly: true,
        });
        expect(agentsTreeDoor.match(["hub", "agents", "--session", "s1", "--json"])).not.toHaveProperty("workersOnly");
        expect(agentsTreeDoor.match(["hub", "agents", "--workers", "--json"])).toBeNull();
    });
});

describe("a parent is in the window when one of its agents is", () => {
    test("an old lead with a recent agent gets a row; listed leads and non-agent paths are skipped", async () => {
        const root = mkdtempSync(join(tmpdir(), "gt-hub-agent-parents-"));
        const project = join(root, "-tmp-demo");
        const oldLead = "0ld1ead0-0000-0000-0000-000000000001";
        const listedLead = "115ted00-0000-0000-0000-000000000002";
        mkdirSync(join(project, oldLead, "subagents"), { recursive: true });
        write(join(project, `${oldLead}.jsonl`), "{}\n", NOW - 48 * HOUR);
        const record = (lead: string, file: string, mtime: number) => ({
            filePath: join(project, lead, "subagents", file),
            sessionId: lead,
            customTitle: null,
            summary: null,
            firstPrompt: null,
            gitBranch: null,
            project: "demo",
            cwd: "/tmp/demo",
            mtime,
            firstTimestamp: null,
            isSubagent: true,
            allUserText: null,
        });
        const since = NOW - 24 * HOUR;

        const rows = await parentsOfRecentAgents(since, new Set([listedLead]), async () => [
            record(oldLead, "agent-a1.jsonl", NOW - HOUR),
            record(oldLead, "agent-a2.jsonl", NOW - 2 * HOUR),
            record(listedLead, "agent-a3.jsonl", NOW - HOUR),
            // Older than the window: ignored even when the listing returns it.
            record("stale000-0000-0000-0000-000000000003", "agent-a4.jsonl", NOW - 30 * HOUR),
        ]);
        expect(rows).toEqual([
            {
                sessionId: oldLead,
                title: null,
                project: "demo",
                cwd: "/tmp/demo",
                filePath: join(project, `${oldLead}.jsonl`),
                model: null,
                account: null,
                mtime: NOW - 48 * HOUR,
            },
        ]);
    });
});

describe("tools hub agents counts", () => {
    test("reads only the asked agents; status, tool calls, size and last write per agent", async () => {
        const { teams, row, dir } = fixture();
        const counts = await agentCounts({
            session: row.filePath,
            ids: ["aworker-one-0000000000000001", "agent-arunning000000001", "anot-there"],
            now: NOW,
            teamsRoot: teams,
        });
        expect(counts.generatedAt).toBe(new Date(NOW).toISOString());
        expect(counts.agents.map(({ id, status, toolCalls }) => ({ id, status, toolCalls }))).toEqual([
            { id: "aworker-one-0000000000000001", status: "idle", toolCalls: 2 },
            { id: "arunning000000001", status: "running", toolCalls: 1 },
        ]);
        const one = counts.agents[0];
        expect(one.bytes).toBe(Bun.file(join(dir, "agent-aworker-one-0000000000000001.jsonl")).size);
        expect(one.lastAt).toBe(new Date(NOW - 30 * 60_000).toISOString());
    });

    test("`agents counts --session P --ids a,b --json` reaches counts although `agents` has its own --session", async () => {
        const asked: unknown[] = [];
        const program = new Command().name("hub").option("-v, --verbose");
        program.exitOverride();
        registerAgentsCommand(program, {
            tree: async () => {
                throw new Error("the list must not be read");
            },
            agent: async () => null,
            mail: async () => ({ received: [], sent: [], unread: [] }),
            counts: async (options) => {
                asked.push(options);
                return { generatedAt: "", agents: [] };
            },
        });

        await program.parseAsync(["agents", "counts", "--session", "5e551011", "--ids", "a1, a2,", "--json"], {
            from: "user",
        });
        expect(asked).toEqual([{ session: "5e551011", ids: ["a1", "a2"] }]);
    });
});

describe("freshMtime", () => {
    test("takes the file's mtime when the index row lags it, and the row's when the file is gone", () => {
        const dir = mkdtempSync(join(tmpdir(), "agents-mtime-"));
        const file = join(dir, "session.jsonl");
        writeFileSync(file, "{}\n");
        const onDisk = statSync(file).mtimeMs;

        expect(freshMtime({ filePath: file, mtime: onDisk - 18 * 60_000 })).toBe(onDisk);
        expect(freshMtime({ filePath: file, mtime: onDisk + 5_000 })).toBe(onDisk + 5_000);
        expect(freshMtime({ filePath: join(dir, "missing.jsonl"), mtime: 42 })).toBe(42);
    });
});

test("hub roster forwards diagnostic and intentional-refresh modes to every catalog", async () => {
    const rows = spyOn(sessionRows, "listAgentSessionRows").mockResolvedValue([]);
    const claude = spyOn(historyCatalog, "catalogHistory").mockResolvedValue({
        metadata: [],
        report: { issues: [], parsed: 0, unchanged: 0, removed: 0 },
        reindexed: false,
    });
    const codex = spyOn(codexAgents, "recentCodexAgentRecords").mockResolvedValue([]);
    const workers = spyOn(workerListing, "listWorkers").mockResolvedValue([]);
    try {
        for (const refresh of [false, true]) {
            rows.mockClear();
            claude.mockClear();
            codex.mockClear();
            await hubAgents({
                hours: 168,
                refresh,
                teamsRoot: mkdtempSync(join(tmpdir(), "roster-refresh-")),
                openSessions: async () => new Set(),
            });
            expect(rows).toHaveBeenCalledTimes(1);
            expect(claude).toHaveBeenCalledTimes(1);
            expect(codex).toHaveBeenCalledTimes(1);
            expect(rows.mock.calls[0][0]?.refresh).toBe(refresh);
            expect(claude.mock.calls[0][0]?.refresh).toBe(refresh);
            expect(codex.mock.calls[0][0].refresh).toBe(refresh);
        }
    } finally {
        rows.mockRestore();
        claude.mockRestore();
        codex.mockRestore();
        workers.mockRestore();
    }
});

describe("the process's one reader of the open sessions", () => {
    function slowTable() {
        let now = 0;
        const reads: { timeout: number | undefined; finish: (ids: string[]) => void; fail: () => void }[] = [];
        const reader = openSessionsReader(
            (timeout) =>
                new Promise((resolve, reject) => {
                    reads.push({
                        timeout,
                        finish: (ids) => resolve(new Set(ids)),
                        fail: () => reject(new Error("ps failed")),
                    });
                }),
            () => now
        );

        return {
            reader,
            reads,
            at: (ms: number) => {
                now = ms;
            },
        };
    }

    // Regression test: on 2026-11-10 every refresh of the hub server started its own `ps` while one still ran.
    test("callers that ask during a read share it, and a short read is kept for three seconds", async () => {
        const { reader, reads, at } = slowTable();
        const [first, second] = [reader(), reader()];
        at(100);
        reads[0].finish(["a"]);

        expect([...(await first)]).toEqual(["a"]);
        expect(await second).toBe(await first);
        expect(reads).toHaveLength(1);

        at(3_099);
        expect(await reader()).toBe(await first);
        at(3_100);
        void reader();
        expect(reads).toHaveLength(2);
    });

    test("a read that took long is kept ten times its length, and at most a minute", async () => {
        const slow = slowTable();
        const two = slow.reader();
        slow.at(2_000);
        slow.reads[0].finish(["a"]);
        await two;
        slow.at(21_999);
        await slow.reader();
        expect(slow.reads).toHaveLength(1);
        slow.at(22_000);
        void slow.reader();
        expect(slow.reads).toHaveLength(2);

        const stalled = slowTable();
        const ten = stalled.reader();
        stalled.at(10_000);
        stalled.reads[0].finish([]);
        await ten;
        stalled.at(69_999);
        await stalled.reader();
        expect(stalled.reads).toHaveLength(1);
        stalled.at(70_000);
        void stalled.reader();
        expect(stalled.reads).toHaveLength(2);
    });

    // Regression test: the reuse window ran from the start of the read, so a read longer than the cap was already stale.
    test("a read longer than the cap is still shared for a minute after it finished", async () => {
        const { reader, reads, at } = slowTable();
        const first = reader();
        at(192_000);
        reads[0].finish(["a"]);
        await first;

        at(192_001);
        expect(await reader()).toBe(await first);
        expect(reads).toHaveLength(1);
        at(252_000);
        void reader();
        expect(reads).toHaveLength(2);
    });

    test("a one-session read keeps its own short timeout, and a failure is kept per timeout", async () => {
        const { reader, reads, at } = slowTable();
        const whole = reader();
        const one = reader(3_000);

        expect(reads.map((read) => read.timeout)).toEqual([undefined, 3_000]);

        // Settled outcomes, taken before the reads fail: `expect().rejects` on a pending promise never returns here.
        const outcomes = Promise.allSettled([whole, one]);
        reads[0].fail();
        reads[1].fail();

        expect((await outcomes).map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);

        at(1_000);
        const again = Promise.allSettled([reader(), reader(3_000)]);
        expect(reads).toHaveLength(2);
        expect((await again).map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    });

    // Regression test: a timed-out read recorded nothing, so every refresh under load started another one at once.
    test("a failed read is not asked again for the reuse window, then it is", async () => {
        const { reader, reads, at } = slowTable();
        const first = Promise.allSettled([reader()]);
        at(20_000);
        reads[0].fail();
        await first;

        at(20_001);
        const during = await Promise.allSettled([reader(), reader()]);
        expect(during.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
        expect(reads).toHaveLength(1);

        at(79_999);
        await Promise.allSettled([reader()]);
        expect(reads).toHaveLength(1);
        at(80_000);
        void Promise.allSettled([reader()]);
        expect(reads).toHaveLength(2);
    });
});

describe("a session an open agent process holds", () => {
    const OPEN_SESSION = "0pen0000-aaaa-bbbb-cccc-000000000001";
    const QUIET_SESSION = "0e1d0000-aaaa-bbbb-cccc-000000000002";

    // Regression test: a session waiting for its user writes nothing, so its transcript clock called it "not live"
    // and the Agents tab said "No live agent sessions" for two sessions that were open in terminals (2026-10-16).
    async function treeWith(openSessions: () => Promise<Set<string>>) {
        const dir = mkdtempSync(join(tmpdir(), "hub-agents-open-"));
        const longAgo = Date.now() - 3 * HOUR;
        const rows = [OPEN_SESSION, QUIET_SESSION].map((sessionId) => {
            const filePath = join(dir, `${sessionId}.jsonl`);
            write(filePath, lines(prompt("2026-03-10T09:00:00.000Z", "hello")), longAgo);

            return {
                provider: "claude" as const,
                sessionId,
                title: sessionId.slice(0, 4),
                cwd: dir,
                cwdShort: dir,
                project: "fixture",
                mtime: longAgo,
                model: null,
                account: null,
                filePath,
            };
        });
        const listing = spyOn(sessionRows, "listAgentSessionRows").mockResolvedValue(rows);
        const claude = spyOn(historyCatalog, "catalogHistory").mockResolvedValue({
            metadata: [],
            report: { issues: [], parsed: 0, unchanged: 0, removed: 0 },
            reindexed: false,
        });
        const codex = spyOn(codexAgents, "recentCodexAgentRecords").mockResolvedValue([]);
        const workers = spyOn(workerListing, "listWorkers").mockResolvedValue([]);

        try {
            return await hubAgents({ hours: 24, refresh: false, teamsRoot: dir, openSessions });
        } finally {
            listing.mockRestore();
            claude.mockRestore();
            codex.mockRestore();
            workers.mockRestore();
        }
    }

    test("is marked open although its transcript is old, and a quiet one is not", async () => {
        const tree = await treeWith(async () => new Set([OPEN_SESSION]));
        const byId = new Map(tree.parents.map((parent) => [parent.sessionId, parent]));

        expect(byId.get(OPEN_SESSION)).toMatchObject({ live: false, open: true });
        expect(byId.get(QUIET_SESSION)).toMatchObject({ live: false, open: false });
    });

    test("an open session outside the activity window survives a newer row and the limit", async () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-open-older-"));
        const now = Date.now();
        const filePath = join(dir, `${OPEN_SESSION}.jsonl`);
        write(filePath, lines(prompt("2026-03-10T09:00:00.000Z", "still open")), now - 100 * HOUR);
        const old = {
            provider: "claude" as const,
            sessionId: OPEN_SESSION,
            title: "older open",
            cwd: dir,
            cwdShort: dir,
            project: "fixture",
            mtime: now - 100 * HOUR,
            model: null,
            account: null,
            filePath,
        };
        const recent = {
            ...old,
            sessionId: QUIET_SESSION,
            title: "newer ended",
            mtime: now - HOUR,
            filePath: join(dir, "ended.jsonl"),
        };
        write(recent.filePath, lines(prompt("2026-03-10T10:00:00.000Z", "ended")), recent.mtime);
        const listing = spyOn(sessionRows, "listAgentSessionRows").mockImplementation(async (options) =>
            options?.filePaths?.includes(filePath) ? [old] : [recent]
        );
        const resolver = spyOn(transcriptResolver, "resolveTranscripts").mockResolvedValue(
            new Map([
                [
                    OPEN_SESSION,
                    {
                        provider: "claude",
                        source: "native",
                        sessionId: OPEN_SESSION,
                        filePath,
                    },
                ],
            ])
        );
        const claude = spyOn(historyCatalog, "catalogHistory").mockResolvedValue({
            metadata: [],
            report: { issues: [], parsed: 0, unchanged: 0, removed: 0 },
            reindexed: false,
        });
        const codex = spyOn(codexAgents, "recentCodexAgentRecords").mockResolvedValue([]);
        const workers = spyOn(workerListing, "listWorkers").mockResolvedValue([]);
        try {
            const tree = await hubAgents({
                now,
                hours: 24,
                limit: 1,
                refresh: false,
                teamsRoot: dir,
                openSessions: async () => new Set([OPEN_SESSION]),
            });
            expect(tree.parents).toHaveLength(1);
            expect(tree.parents[0]).toMatchObject({ sessionId: OPEN_SESSION, open: true, title: "older open" });
            expect(resolver).toHaveBeenCalled();
            expect(
                listing.mock.calls.some(
                    ([options]) => options?.filePaths?.includes(filePath) && options?.refresh === false
                )
            ).toBe(true);
        } finally {
            listing.mockRestore();
            resolver.mockRestore();
            claude.mockRestore();
            codex.mockRestore();
            workers.mockRestore();
        }
    });

    test("batches held sessions missing from the limited listing into one bounded history listing", async () => {
        const dir = mkdtempSync(join(tmpdir(), "hub-held-batch-"));
        const now = Date.now();
        const held = [OPEN_SESSION, QUIET_SESSION].map((sessionId, index) => {
            const filePath = join(dir, `${sessionId}.jsonl`);
            const mtime = now - (100 + index) * HOUR;
            write(filePath, lines(prompt("2026-03-10T09:00:00.000Z", "still open")), mtime);
            return {
                provider: "claude" as const,
                sessionId,
                title: `held ${index}`,
                cwd: dir,
                cwdShort: dir,
                project: "fixture",
                mtime,
                model: null,
                account: "work",
                filePath,
            };
        });
        const listing = spyOn(sessionRows, "listAgentSessionRows").mockImplementation(async (options) =>
            options?.limit === undefined ? held : []
        );
        const resolved = (id: string) => ({
            provider: "claude" as const,
            source: "native" as const,
            sessionId: id,
            filePath: held.find((row) => row.sessionId === id)!.filePath,
        });
        const resolver = spyOn(transcriptResolver, "resolveTranscript").mockImplementation(async (id) => resolved(id));
        const batchResolver = spyOn(transcriptResolver, "resolveTranscripts").mockImplementation(
            async (ids) => new Map(ids.map((id) => [id, resolved(id)]))
        );
        const claude = spyOn(historyCatalog, "catalogHistory").mockResolvedValue({
            metadata: [],
            report: { issues: [], parsed: 0, unchanged: 0, removed: 0 },
            reindexed: false,
        });
        const codex = spyOn(codexAgents, "recentCodexAgentRecords").mockResolvedValue([]);
        const workers = spyOn(workerListing, "listWorkers").mockResolvedValue([]);
        try {
            const tree = await hubAgents({
                now,
                hours: 24,
                limit: 2,
                refresh: false,
                teamsRoot: dir,
                openSessions: async () => new Set([OPEN_SESSION, QUIET_SESSION]),
            });
            expect(listing).toHaveBeenCalledTimes(2);
            expect(listing.mock.calls[1][0]).toMatchObject({
                filePaths: held.map((row) => row.filePath),
                refresh: false,
            });
            expect(batchResolver).toHaveBeenCalledTimes(1);
            expect(
                tree.parents.map(({ sessionId, title, account, open }) => ({ sessionId, title, account, open }))
            ).toEqual(held.map(({ sessionId, title, account }) => ({ sessionId, title, account, open: true })));
        } finally {
            listing.mockRestore();
            resolver.mockRestore();
            batchResolver.mockRestore();
            claude.mockRestore();
            codex.mockRestore();
            workers.mockRestore();
        }
    });

    test("a process list that fails marks nothing open and still answers", async () => {
        const tree = await treeWith(async () => {
            throw new Error("ps timed out");
        });

        expect(tree.parents.map((parent) => parent.open)).toEqual([false, false]);
    });
});
