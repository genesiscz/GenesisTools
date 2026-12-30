import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { forgetScans, readTaskNotifications, scanAppendOnly, scanClaudeToolCalls, scanFileMatches } from "./file-scan";
import type { ResolvedTranscript } from "./resolve";
import { flushScans } from "./scan-store";
import { sessionCallsWithAgents } from "./session-calls";
import { listSubagents, SPAWN_PROMPT_CHARS } from "./subagents";

const root = mkdtempSync(join(tmpdir(), "gt-subagents-"));
const sessionId = "11111111-2222-3333-4444-555555555555";
const filePath = join(root, `${sessionId}.jsonl`);
const dir = join(root, sessionId, "subagents");
mkdirSync(dir, { recursive: true });
writeFileSync(filePath, "");

function lines(...records: unknown[]): string {
    return `${records.map((record) => SafeJSON.stringify(record)).join("\n")}\n`;
}

const prompt = (at: string) => ({ type: "user", timestamp: at, message: { role: "user", content: "go" } });
const reply = { type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } };
const toolCall = { type: "assistant", message: { stop_reason: null, content: [{ type: "tool_use", id: "t1" }] } };

writeFileSync(join(dir, "agent-aone.jsonl"), lines(prompt("2026-09-24T10:00:00.000Z"), reply, { type: "progress" }));
writeFileSync(
    join(dir, "agent-aone.meta.json"),
    SafeJSON.stringify({ name: "worker", description: "Fix the list", agentType: "general-purpose" })
);
writeFileSync(join(dir, "agent-atwo.jsonl"), lines(prompt("2026-09-24T09:00:00.000Z"), toolCall));
writeFileSync(join(dir, "agent-athree.jsonl"), lines(prompt("2026-09-24T11:00:00.000Z")));
writeFileSync(join(dir, "notes.txt"), "not an agent");

const claude: ResolvedTranscript = { provider: "claude", source: "native", sessionId, filePath };

describe("listSubagents: a teammate that approved its shutdown", () => {
    const shutdownSession = "66666666-7777-8888-9999-000000000000";
    const shutdownFile = join(root, `${shutdownSession}.jsonl`);
    const shutdownDir = join(root, shutdownSession, "subagents");
    const approval = (approve: boolean) => ({
        type: "assistant",
        message: {
            stop_reason: null,
            content: [
                {
                    type: "tool_use",
                    id: "t9",
                    name: "SendMessage",
                    input: { to: "team-lead", message: { type: "shutdown_response", request_id: "r1", approve } },
                },
            ],
        },
    });

    mkdirSync(shutdownDir, { recursive: true });
    writeFileSync(shutdownFile, "");
    writeFileSync(
        join(shutdownDir, "agent-aapproved.jsonl"),
        lines(prompt("2026-09-24T10:00:00.000Z"), approval(true))
    );
    writeFileSync(
        join(shutdownDir, "agent-arejected.jsonl"),
        lines(prompt("2026-09-24T10:00:00.000Z"), approval(false))
    );

    test("is done, not running: approving the shutdown ends its process", () => {
        // The last record is the approving SendMessage tool call, and a trailing tool call reads as
        // mid-work, so a teammate that had just shut down was listed `running` for 15 minutes.
        const { subagents } = listSubagents({ ...claude, sessionId: shutdownSession, filePath: shutdownFile });
        expect(subagents.find((agent) => agent.id === "aapproved")?.state).toBe("done");
    });

    test("NEGATIVE CONTROL: a rejected shutdown keeps working, so it stays running", () => {
        const { subagents } = listSubagents({ ...claude, sessionId: shutdownSession, filePath: shutdownFile });
        expect(subagents.find((agent) => agent.id === "arejected")?.state).toBe("running");
    });
});

describe("listSubagents", () => {
    test("reads every agent file, oldest first, with its meta", () => {
        const { subagents } = listSubagents(claude);
        expect(subagents.map((agent) => agent.id)).toEqual(["atwo", "aone", "athree"]);
        const one = subagents.find((agent) => agent.id === "aone");
        expect(one).toMatchObject({ name: "worker", description: "Fix the list", agentType: "general-purpose" });
        expect(subagents.find((agent) => agent.id === "atwo")?.name).toBeNull();
    });

    test("a finished reply is done; a pending tool call or an unanswered prompt is running", () => {
        const states = Object.fromEntries(listSubagents(claude).subagents.map((agent) => [agent.id, agent.state]));
        expect(states).toEqual({ aone: "done", atwo: "running", athree: "running" });
    });

    test("an agent silent past the stale window is stopped, a finished one stays done", () => {
        const later = Date.now() + 60 * 60 * 1000;
        const states = Object.fromEntries(
            listSubagents(claude, { now: later }).subagents.map((agent) => [agent.id, agent.state])
        );
        expect(states).toEqual({ aone: "done", atwo: "stopped", athree: "stopped" });
    });

    test("ids reads only those agents; an unknown id is skipped", () => {
        const { subagents } = listSubagents(claude, { ids: ["aone", "athree", "amissing"] });
        expect(subagents.map((agent) => agent.id)).toEqual(["aone", "athree"]);
        expect(listSubagents(claude, { ids: [] }).subagents).toEqual([]);
    });

    test("no directory and other providers give an empty list", () => {
        const lonely = join(root, "99999999-0000-0000-0000-000000000000.jsonl");
        writeFileSync(lonely, "");
        expect(listSubagents({ ...claude, filePath: lonely }).subagents).toEqual([]);
        expect(listSubagents({ ...claude, provider: "codex" }).subagents).toEqual([]);
    });

    test("a missing sub-agent directory is the normal case and logs nothing; an unreadable one still logs", () => {
        const lonely = join(root, "99999999-0000-0000-0000-000000000001.jsonl");
        writeFileSync(lonely, "");
        const blocked = join(root, "99999999-0000-0000-0000-000000000002.jsonl");
        writeFileSync(blocked, "");
        mkdirSync(join(root, "99999999-0000-0000-0000-000000000002"));
        writeFileSync(join(root, "99999999-0000-0000-0000-000000000002", "subagents"), "not a directory");
        const debug = spyOn(logger, "debug");

        try {
            expect(listSubagents({ ...claude, filePath: lonely }).subagents).toEqual([]);
            expect(debug).not.toHaveBeenCalled();

            expect(listSubagents({ ...claude, filePath: blocked }).subagents).toEqual([]);
            expect(debug.mock.calls.map((call) => call[1])).toContain("[transcripts] sub-agent directory unreadable");
        } finally {
            debug.mockRestore();
        }
    });
});

describe("listSubagents: a row read again only when its files change", () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), "gt-subagents-cache-"));
    const id = "33333333-2222-3333-4444-555555555555";
    const cacheDir = join(cacheRoot, id, "subagents");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheRoot, `${id}.jsonl`), "");
    const resolved: ResolvedTranscript = {
        provider: "claude",
        source: "native",
        sessionId: id,
        filePath: join(cacheRoot, `${id}.jsonl`),
    };
    const agentFile = join(cacheDir, "agent-acache.jsonl");
    const metaFile = join(cacheDir, "agent-acache.meta.json");

    test("an old meta file rewritten with the same mtime but a different size is read again", () => {
        writeFileSync(agentFile, lines(prompt("2026-09-24T10:00:00.000Z"), reply));
        writeFileSync(metaFile, SafeJSON.stringify({ name: "one" }));
        const old = new Date(Date.now() - 10_000);
        utimesSync(agentFile, old, old);
        utimesSync(metaFile, old, old);
        const read = () => listSubagents(resolved, { scan: true }).subagents[0];
        expect(read()?.name).toBe("one");
        writeFileSync(metaFile, SafeJSON.stringify({ name: "a longer name" }));
        utimesSync(metaFile, old, old);
        expect(read()?.name).toBe("a longer name");
    });

    test("an append, a meta edit and the clock all show up; nothing else is re-read", () => {
        writeFileSync(agentFile, lines(prompt("2026-09-24T10:00:00.000Z"), toolCall));
        writeFileSync(metaFile, SafeJSON.stringify({ name: "first" }));
        const read = (now: number) => listSubagents(resolved, { scan: true, now, staleAfterMs: 60_000 }).subagents[0];
        const mtime = statSync(agentFile).mtimeMs;

        expect(read(mtime + 1000)).toMatchObject({ name: "first", state: "running", toolCalls: 1 });
        // Same files, later clock: the cached row with a state worked out again.
        expect(read(mtime + 120_000)).toMatchObject({ name: "first", state: "stopped", toolCalls: 1 });

        appendFileSync(agentFile, lines(toolCall, reply));
        writeFileSync(metaFile, SafeJSON.stringify({ name: "second", description: "renamed" }));
        expect(read(Date.now())).toMatchObject({ name: "second", description: "renamed", state: "done", toolCalls: 2 });
    });
});

describe("file scans", () => {
    const scanRoot = mkdtempSync(join(tmpdir(), "gt-file-scan-"));

    test("a match split across the 4 MB read boundary is reported once and whole", () => {
        const path = join(scanRoot, "big.jsonl");
        const needle = '"type":"tool_use","id":"';
        const record = `{"type":"tool_use","id":"toolu_split","name":"Agent"}`;
        // The needle starts 10 bytes before the first chunk ends.
        const padding = "x".repeat(4 * 1024 * 1024 - 10);
        writeFileSync(path, `${padding}${record}\n${record.replace("toolu_split", "toolu_tail")}\n`);

        const seen: string[] = [];
        expect(scanFileMatches(path, needle, 80, (slice) => seen.push(slice.toString("latin1")))).toBe(true);
        // A slice starts at the needle, one byte into the record.
        const body = record.slice(1);
        expect(seen.map((slice) => slice.split("\n")[0])).toEqual([body, body.replace("toolu_split", "toolu_tail")]);
        expect(scanClaudeToolCalls(path)).toEqual({ toolCalls: 2, agentCalls: ["toolu_split", "toolu_tail"] });
    });

    test("a resumed scan of a growing file equals a full scan after every append, tail matches included", () => {
        const path = join(scanRoot, "growing.jsonl");
        const call = (id: string, name: string) =>
            `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"${id}","name":"${name}"}]}}\n`;
        writeFileSync(path, call("t1", "Bash"));
        expect(scanClaudeToolCalls(path)).toEqual({ toolCalls: 1, agentCalls: [] });

        let content = call("t1", "Bash");
        for (let i = 2; i <= 40; i++) {
            // Big appends commit most of the file; small ones leave the newest call in the uncommitted tail.
            const piece = (i % 3 === 0 ? "x".repeat(5000) : "") + call(`t${i}`, i % 4 === 0 ? "Agent" : "Read");
            appendFileSync(path, piece);
            content += piece;
            const fresh = join(scanRoot, `fresh-${i}.jsonl`);
            writeFileSync(fresh, content);
            expect(scanClaudeToolCalls(path)).toEqual(scanClaudeToolCalls(fresh));
        }
    });

    test("a growing rewrite in the middle invalidates counts even when both boundary slices match", () => {
        const path = join(scanRoot, "middle-rewrite.jsonl");
        const prefix = "x".repeat(128);
        const suffix = "x".repeat(2048);
        const tool = '{"type":"tool_use","id":"toolu_mid","name":"Read"}';
        writeFileSync(path, `${prefix}${tool}${suffix}`);
        expect(scanClaudeToolCalls(path)?.toolCalls).toBe(1);
        writeFileSync(path, `${prefix}${tool.replace("tool_use", "tool_old")}${suffix}more`);
        expect(scanClaudeToolCalls(path)?.toolCalls).toBe(0);
    });

    test("a file rewritten in place, or replaced, is scanned from the start again", () => {
        const path = join(scanRoot, "rewritten.jsonl");
        const call = (id: string) => `{"type":"tool_use","id":"${id}","name":"Agent"}\n${"y".repeat(400)}\n`;
        writeFileSync(path, call("a1") + call("a2"));
        expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["a1", "a2"]);
        // Same inode, longer, different bytes before the old end.
        writeFileSync(path, call("b1") + call("b2") + call("b3"));
        expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["b1", "b2", "b3"]);
        const replacement = join(scanRoot, "replacement.jsonl");
        writeFileSync(replacement, call("c1") + call("c2") + call("c3") + call("c4"));
        renameSync(replacement, path);
        expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["c1", "c2", "c3", "c4"]);
    });

    test("scanAppendOnly never keeps a match whose window can still grow", () => {
        const path = join(scanRoot, "window.txt");
        writeFileSync(path, `${"z".repeat(100)}NEEDLE-ab`);
        const read = () =>
            scanAppendOnly<string[]>({
                path,
                needle: "NEEDLE",
                window: 12,
                initial: () => [],
                copy: (list) => [...list],
                apply: (list, slice) => list.push(slice.toString("latin1")),
            });
        expect(read()).toEqual(["NEEDLE-ab"]);
        appendFileSync(path, "cdefgh");
        expect(read()).toEqual(["NEEDLE-abcde"]);
    });

    /** The bytes `run` reads through `readSync`. */
    const bytesRead = (run: () => void): number => {
        const reader = spyOn(fs, "readSync");
        try {
            run();
            return reader.mock.results.reduce(
                (sum, call) => sum + (typeof call.value === "number" ? call.value : 0),
                0
            );
        } finally {
            reader.mockRestore();
        }
    };
    const MB = 1024 * 1024;
    const agentCall = (id: string) => `{"type":"tool_use","id":"${id}","name":"Agent"}\n`;

    test("a new process reads only what a transcript gained since the stored scan, and sees the same calls", () => {
        const path = join(scanRoot, "stored.jsonl");
        writeFileSync(path, `${agentCall("s1")}${"x".repeat(6 * MB)}\n`);
        expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["s1"]);
        flushScans();
        forgetScans();
        expect(bytesRead(() => expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["s1"]))).toBeLessThan(1024);

        appendFileSync(path, agentCall("s2"));
        forgetScans();
        // The prefix is checked (6 MB, under the part that is hashed whole), and nothing is scanned a second time.
        expect(bytesRead(() => expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["s1", "s2"]))).toBeLessThan(
            6.1 * MB
        );

        writeFileSync(path, `${agentCall("other")}${"x".repeat(6 * MB)}\n${agentCall("s3")}`);
        forgetScans();
        expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["other", "s3"]);
    });

    test("a transcript nobody writes any more is stored whatever its size, a live small one is not", () => {
        const read = (name: string, ageMs: number): number => {
            const path = join(scanRoot, name);
            writeFileSync(path, `${agentCall("q1")}${"x".repeat(50_000)}\n`);
            const at = (Date.now() - ageMs) / 1000;
            utimesSync(path, at, at);
            scanClaudeToolCalls(path);
            flushScans();
            forgetScans();
            return bytesRead(() => expect(scanClaudeToolCalls(path)?.agentCalls).toEqual(["q1"]));
        };
        expect(read("quiet.jsonl", 3_600_000)).toBeLessThan(1024);
        expect(read("live.jsonl", 0)).toBeGreaterThan(50_000);
    });

    test("an append while the first scan runs does not throw the scan away", () => {
        const path = join(scanRoot, "during.jsonl");
        writeFileSync(path, `${agentCall("d1")}${"x".repeat(MB)}\n`);
        let appended = false;
        const scan = () =>
            scanAppendOnly<{ count: number }>({
                path,
                needle: '"type":"tool_use"',
                window: 100,
                initial: () => ({ count: 0 }),
                copy: (state) => ({ ...state }),
                apply: (state) => {
                    state.count++;
                    if (!appended) {
                        appended = true;
                        appendFileSync(path, `${agentCall("d2")}${"y".repeat(500)}\n`);
                    }
                },
            });
        scan();
        expect(appended).toBe(true);
        expect(bytesRead(() => expect(scan()?.count).toBe(2))).toBeLessThan(MB / 2);
    });

    test("a quoted tool call inside a string is not counted", () => {
        const path = join(scanRoot, "quoted.jsonl");
        writeFileSync(
            path,
            lines(
                { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_real", name: "Bash" }] } },
                { type: "user", message: { content: 'she wrote {"type":"tool_use","id":"toolu_fake"}' } }
            )
        );
        expect(scanClaudeToolCalls(path)).toEqual({ toolCalls: 1, agentCalls: [] });
        expect(scanClaudeToolCalls(join(scanRoot, "missing.jsonl"))).toBeNull();
    });

    test("task notifications: the last status per task wins, a status-less event is skipped", () => {
        const path = join(scanRoot, "parent.jsonl");
        const note = (id: string, body: string) => ({
            type: "queue-operation",
            content: `<task-notification>\n<task-id>${id}</task-id>\n${body}</task-notification>`,
        });
        writeFileSync(
            path,
            lines(
                note("aone", "<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n"),
                note("aone", "<status>killed</status>\n"),
                note("bmon", "<summary>Monitor event</summary>\n")
            )
        );
        expect([...readTaskNotifications(path).values()]).toEqual([
            { taskId: "aone", toolUseId: null, status: "killed" },
        ]);
    });
});

describe("listSubagents: meta and head fields", () => {
    const metaRoot = mkdtempSync(join(tmpdir(), "gt-subagents-meta-"));
    const id = "22222222-2222-3333-4444-555555555555";
    const metaDir = join(metaRoot, id, "subagents");
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaRoot, `${id}.jsonl`), "");
    const longPrompt = `<teammate-message teammate_id="team-lead">\n${"p".repeat(20_000)}\n</teammate-message>`;
    writeFileSync(
        join(metaDir, "agent-amate-0000000000000001.jsonl"),
        lines(
            { type: "user", timestamp: "2026-09-24T10:00:00.000Z", message: { role: "user", content: longPrompt } },
            { type: "assistant", message: { model: "claude-test", stop_reason: "end_turn", content: [] } }
        )
    );
    writeFileSync(
        join(metaDir, "agent-amate-0000000000000001.meta.json"),
        SafeJSON.stringify({
            name: "mate",
            spawnDepth: 0,
            requestShape: "background",
            teamName: "session-22222222",
            taskKind: "in_process_teammate",
            model: "inherit",
        })
    );

    test("a first record longer than the head still gives the spawn prompt, without its envelope", () => {
        const [mate] = listSubagents({
            provider: "claude",
            source: "native",
            sessionId: id,
            filePath: join(metaRoot, `${id}.jsonl`),
        }).subagents;
        expect(mate).toMatchObject({
            spawnDepth: 0,
            requestShape: "background",
            isFork: false,
            teamName: "session-22222222",
            taskKind: "in_process_teammate",
            model: "inherit",
            transcriptModel: "claude-test",
            startedAt: "2026-09-24T10:00:00.000Z",
        });
        expect(mate.spawnPrompt).toBe("p".repeat(SPAWN_PROMPT_CHARS));
        expect(mate.toolCalls).toBeUndefined();
    });

    test("promptChars: Infinity keeps the whole spawn prompt for a one-agent view", () => {
        const [mate] = listSubagents(
            { provider: "claude", source: "native", sessionId: id, filePath: join(metaRoot, `${id}.jsonl`) },
            { promptChars: Number.POSITIVE_INFINITY }
        ).subagents;
        expect(mate.spawnPrompt).toBe("p".repeat(20_000));
    });
});

describe("sessionCallsWithAgents", () => {
    test("an agent transcript its reader answers as unsupported is unreadable, not an agent with no calls", async () => {
        const analysis = resolveHistoryProvider("claude").reader.analysis;
        const original = analysis.callTrace.bind(analysis);
        const lost = join(dir, "agent-atwo.jsonl");
        const trace = spyOn(analysis, "callTrace").mockImplementation((path) =>
            path === lost
                ? Promise.resolve({ supported: false, reason: "the transcript could not be read: EACCES" })
                : original(path)
        );

        try {
            const result = await sessionCallsWithAgents(claude);
            expect(result.agentTranscripts).toBe(3);
            expect(result.unreadable).toEqual([lost]);
        } finally {
            trace.mockRestore();
        }
    });
});
