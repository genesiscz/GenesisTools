import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonRecord } from "@genesiscz/utils/agent-sessions/source-scan";
import { compressBytes } from "@genesiscz/utils/compress/zstd";
import { SafeJSON } from "@genesiscz/utils/json";
import { codexHistoryReader } from "../compact-readers";
import type { NativeSessionSource } from "../types";
import {
    codexProjectionCachePath,
    codexSpawnLink,
    createCodexHistoryOperations,
    readCodexMetadata,
    readCodexProjectionFingerprint,
    readCodexProjectionIndex,
    readCodexRecords,
    scanCodexRecords,
} from "./codex";
import { codexActiveSince } from "./codex-active";
import { CODEX_MODEL_HEAD_BYTES } from "./codex-model";
import { codexIndexRows } from "./codex-title";
import { type CodexContext, updateCodexContext } from "./codex-usage-context";
import { CODEX_LAST_PROMPT, writeTranscript } from "./fixtures/last-prompt";
import { SESSION_MODEL_TAIL_BYTES } from "./session-model";

const CHILD_ID = "11111111-2222-4333-8444-555555555555";
const PARENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function line(record: object): string {
    return `${SafeJSON.stringify(record, { strict: true })}\n`;
}
function sha256(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("the first native header owns child identity and native metadata lookup", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-compact-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-parent-name-${PARENT_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: {
                id: CHILD_ID,
                session_id: PARENT_ID,
                cwd: "/projects/child",
                history_mode: "legacy",
                source: { subagent: { thread_spawn: { parent_thread_id: PARENT_ID } } },
                git: { branch: "child-branch" },
            },
        }) +
            line({
                type: "session_meta",
                timestamp: "2026-08-31T09:00:00.000Z",
                payload: {
                    id: PARENT_ID,
                    cwd: "/projects/parent",
                    history_mode: "paginated",
                    git: { branch: "parent-branch" },
                },
            }) +
            line({
                type: "response_item",
                timestamp: "2026-09-01T10:05:00.000Z",
                payload: {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: "child prompt" }],
                },
            })
    );
    const statePath = join(home, "state_5.sqlite");
    const state = new Database(statePath);
    state.run(
        "CREATE TABLE threads (id TEXT, title TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER)"
    );
    state.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", [
        CHILD_ID,
        "Child native title",
        "/projects/child-state",
        1_788_255_400,
        1_788_255_700,
        1,
    ]);
    state.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", [
        PARENT_ID,
        "Parent native title",
        "/projects/parent-state",
        1_788_000_000,
        1_788_000_001,
        0,
    ]);
    state.close();
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [statePath],
        metadata: {
            sessionId: PARENT_ID,
            title: "Filename-derived parent title",
            cwd: "/projects/parent-derived",
        },
    };

    const result = await readCodexMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.metadata).toMatchObject({
        nativeId: CHILD_ID,
        sessionId: CHILD_ID,
        parentNativeId: PARENT_ID,
        customTitle: "Child native title",
        firstPrompt: "child prompt",
        cwd: "/projects/child",
        gitBranch: "child-branch",
        archived: true,
        isSubagent: true,
        resumeMode: "native",
        sourceHome: home,
        root,
        firstTimestamp: "2026-09-01T10:00:00.000Z",
        lastTimestamp: "2026-09-01T10:05:00.000Z",
    });
    expect(result.metadata?.customTitle).not.toContain("Parent");
    const records = await Array.fromAsync(scanCodexRecords(source));
    // `scanKeepsMetadata` on the Codex reader rests on this: a content search tests a session's
    // cwd before reading it, because no record, not even a second header, can move that cwd.
    expect(records.filter((record) => record.metadataChanges)).toEqual([]);
    expect(records[0]?.role).toBe("system");
    expect(records[1]?.role).toBe("system");
});

test("legacy scans preserve valid record positions and tool call associations", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-legacy-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    const header = SafeJSON.stringify(
        { type: "session_meta", payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "legacy" } },
        { strict: true }
    );
    const user = SafeJSON.stringify(
        {
            type: "response_item",
            timestamp: "2026-09-01T10:01:00.000Z",
            payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "Inspect Unicode 🙂" }],
            },
        },
        { strict: true }
    );
    const reasoning = SafeJSON.stringify(
        {
            type: "response_item",
            payload: {
                type: "reasoning",
                summary: [{ type: "summary_text", text: "Need source evidence" }],
            },
        },
        { strict: true }
    );
    const call = SafeJSON.stringify(
        {
            type: "response_item",
            payload: {
                type: "function_call",
                name: "exec_command",
                call_id: "call-1",
                arguments: '{"cmd":"git show abcdef123456 src/invoice.ts"}',
            },
        },
        { strict: true }
    );
    const output = SafeJSON.stringify(
        {
            type: "response_item",
            payload: {
                type: "function_call_output",
                call_id: "call-1",
                output: "invoice result",
            },
        },
        { strict: true }
    );
    const assistant = SafeJSON.stringify(
        {
            type: "response_item",
            payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Done without trailing newline" }],
            },
        },
        { strict: true }
    );
    writeFileSync(path, [header, '{"type":"broken"', user, reasoning, call, output, assistant].join("\n"));
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };
    const issueMessages: string[] = [];
    const records = [];
    for await (const record of scanCodexRecords(source, {
        onIssue: (issue) => issueMessages.push(issue.message),
    })) {
        records.push(record);
    }

    expect(records.map((record) => [record.position, record.locator, record.entries.length])).toEqual([
        [0, "jsonl:1", 0],
        [1, "jsonl:3", 1],
        [2, "jsonl:4", 1],
        [3, "jsonl:5", 1],
        [4, "jsonl:6", 1],
        [5, "jsonl:7", 1],
    ]);
    expect(records[1]?.entries[0]).toMatchObject({ role: "user", text: "Inspect Unicode 🙂", line: 3 });
    expect(records[0]).toMatchObject({ role: "system" });
    expect(records[0]?.metadataChanges).toBeUndefined();
    expect(records[1]).toMatchObject({ timestamp: "2026-09-01T10:01:00.000Z", role: "user" });
    expect(records[2]?.entries[0]).toMatchObject({ role: "thinking", text: "Need source evidence", line: 4 });
    expect(records[3]?.entries[0]).toMatchObject({
        role: "tool",
        tool: "exec_command",
        toolEvent: "call",
        inputText: "git show abcdef123456 src/invoice.ts",
        line: 5,
        paths: ["src/invoice.ts"],
        commits: ["abcdef123456"],
    });
    expect(records[4]?.entries[0]).toMatchObject({
        role: "tool",
        tool: "exec_command",
        toolEvent: "result",
        text: "invoice result",
        line: 6,
        paths: ["src/invoice.ts"],
    });
    expect("inputText" in records[4]!.entries[0]!).toBe(false);
    expect(records[5]?.entries[0]?.text).toBe("Done without trailing newline");
    expect(records[5]?.original).toBe(assistant);
    expect(issueMessages).toEqual(["Malformed record at line 2"]);
    expect(issueMessages.join("\n")).not.toContain('{"type"');
});

test("selected legacy reads return exact originals and incomplete coverage", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-selected-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    const header = SafeJSON.stringify(
        { type: "session_meta", payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "legacy" } },
        { strict: true }
    );
    const selected = SafeJSON.stringify(
        {
            type: "response_item",
            payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Selected context 🙂" }],
            },
        },
        { strict: true }
    );
    writeFileSync(path, [header, '{"broken":', selected].join("\n"));
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };

    const result = await readCodexRecords(source, {
        locators: ["jsonl:3", "jsonl:99"],
    });

    expect(result.records.map((record) => [record.position, record.locator, record.original])).toEqual([
        [1, "jsonl:3", selected],
    ]);
    expect(result.complete).toBe(false);
    expect(result.issues.map((issue) => issue.message)).toEqual([
        "Malformed record at line 2",
        "Record locator not found: jsonl",
    ]);
    expect(result.issues.map((issue) => issue.message).join("\n")).not.toContain('{"broken"');
});

test("paginated scans stay thread-scoped, ordered, source-backed, and read-only", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-projection-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        }) +
            line({
                type: "session_meta",
                payload: { id: PARENT_ID, cwd: "/projects/parent", history_mode: "legacy" },
            })
    );
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    projection.run(
        "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, updated_at_ordinal INTEGER)"
    );
    const projected = [
        {
            ordinal: 7,
            item: {
                type: "collabAgentToolCall",
                tool: "spawn_agent",
                prompt: "Review invoice flow",
                agentsStates: { reviewer: "done" },
            },
        },
        {
            ordinal: 2,
            item: {
                type: "commandExecution",
                command: "git show abcdef123456 src/invoice.ts",
                aggregatedOutput: "rounding verified",
            },
        },
        {
            ordinal: 4,
            item: {
                type: "mcpToolCall",
                tool: "github/search",
                arguments: { query: "invoice" },
                result: { content: "issue found" },
            },
        },
        {
            ordinal: 1,
            item: { type: "userMessage", content: [{ type: "input_text", text: "Fix invoice 🙂" }] },
        },
        {
            ordinal: 3,
            item: { type: "fileChange", changes: [{ path: "src/invoice.ts", kind: { type: "update" } }] },
        },
        {
            ordinal: 5,
            item: { type: "reasoning", summary: ["check cents"], content: ["use integers"] },
        },
        {
            ordinal: 6,
            item: { type: "agentMessage", text: "Invoice fixed" },
        },
    ];
    for (const row of projected) {
        projection.run("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)", [
            CHILD_ID,
            row.ordinal,
            1_788_257_400_000 + row.ordinal,
            SafeJSON.stringify(row.item, { strict: true }),
            20 + row.ordinal,
        ]);
    }
    projection.run("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)", [
        PARENT_ID,
        1,
        1_788_257_400_000,
        SafeJSON.stringify({ type: "agentMessage", text: "parent secret" }, { strict: true }),
        1,
    ]);
    projection.close();
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [projectionPath],
    };
    const before = [sha256(path), sha256(projectionPath)];
    const records = [];
    for await (const record of scanCodexRecords(source)) {
        records.push(record);
    }

    expect(records.map((record) => [record.position, record.locator])).toEqual([
        [0, "projection:0:1:21"],
        [1, "projection:0:2:22"],
        [2, "projection:0:3:23"],
        [3, "projection:0:4:24"],
        [4, "projection:0:5:25"],
        [5, "projection:0:6:26"],
        [6, "projection:0:7:27"],
    ]);
    expect(records.map((record) => record.role)).toEqual([
        "user",
        "tool",
        "tool",
        "tool",
        "thinking",
        "assistant",
        "tool",
    ]);
    expect(records.filter((record) => record.metadataChanges)).toEqual([]);
    expect(records[0]?.timestamp).toBe(new Date(1_788_257_400_001).toISOString());
    expect(records.flatMap((record) => record.entries).map((entry) => [entry.line, entry.role, entry.tool])).toEqual([
        [1, "user", undefined],
        [2, "tool", "exec_command"],
        [3, "tool", "apply_patch"],
        [4, "tool", "github/search"],
        [5, "thinking", undefined],
        [6, "assistant", undefined],
        [7, "tool", "spawn_agent"],
    ]);
    expect(records[1]?.entries[0]).toMatchObject({
        toolEvent: "call",
        inputText: "git show abcdef123456 src/invoice.ts",
        paths: ["src/invoice.ts"],
        commits: ["abcdef123456"],
    });
    expect(records[2]?.entries[0]?.paths).toEqual(["src/invoice.ts"]);
    expect(records[3]?.entries[0]).toMatchObject({
        toolEvent: "call",
        inputText: "invoice",
    });
    expect(records[3]?.entries[0]?.text).toContain("issue found");
    expect(records[4]?.entries[0]?.text).toContain("use integers");
    expect(records[6]?.entries[0]?.text).toContain("Review invoice flow");
    expect(records.flatMap((record) => record.entries).some((entry) => entry.text.includes("parent secret"))).toBe(
        false
    );
    expect([sha256(path), sha256(projectionPath)]).toEqual(before);
});

test("projection fingerprints detect same-count mutations and ignore other threads", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-fingerprint-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        })
    );
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    projection.run("PRAGMA journal_mode = WAL");
    projection.run(
        "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, updated_at_ordinal INTEGER)"
    );
    projection.run("INSERT INTO thread_items VALUES (?, 1, 1788257400000, ?, 1)", [
        CHILD_ID,
        SafeJSON.stringify({ type: "agentMessage", text: "old child text" }, { strict: true }),
    ]);
    projection.run("INSERT INTO thread_items VALUES (?, 1, 1788257400000, ?, 1)", [
        PARENT_ID,
        SafeJSON.stringify({ type: "agentMessage", text: "old parent text" }, { strict: true }),
    ]);
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [projectionPath],
    };

    const before = await readCodexProjectionFingerprint(source);
    projection.run("UPDATE thread_items SET item_json = ?, updated_at_ordinal = 2 WHERE thread_id = ?", [
        SafeJSON.stringify({ type: "agentMessage", text: "new parent text" }, { strict: true }),
        PARENT_ID,
    ]);
    const afterOtherThread = await readCodexProjectionFingerprint(source);
    projection.run("UPDATE thread_items SET item_json = ?, updated_at_ordinal = 2 WHERE thread_id = ?", [
        SafeJSON.stringify({ type: "agentMessage", text: "new child text" }, { strict: true }),
        CHILD_ID,
    ]);
    const afterChild = await readCodexProjectionFingerprint(source);
    projection.close();

    expect(before).toBe(afterOtherThread);
    expect(afterChild).not.toBe(before);
    expect(afterChild).toContain('"count":1');
    expect(afterChild).toContain('"revision":2');
});

test("the projection index equals the per-thread fingerprints and reuses its stamped cache until the database moves", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-projection-index-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        })
    );
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    projection.run("PRAGMA journal_mode = WAL");
    projection.run(
        "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, updated_at_ordinal INTEGER)"
    );
    projection.run("INSERT INTO thread_items VALUES (?, 1, 1788257400000, ?, 1)", [
        CHILD_ID,
        '{"type":"agentMessage"}',
    ]);
    projection.run("INSERT INTO thread_items VALUES (?, 2, 1788257400001, ?, 3)", [
        CHILD_ID,
        '{"type":"agentMessage"}',
    ]);
    projection.run("INSERT INTO thread_items VALUES (?, 1, 1788257400000, ?, 1)", [
        PARENT_ID,
        '{"type":"agentMessage"}',
    ]);
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [projectionPath],
    };
    const issues: string[] = [];

    const perThread = await readCodexProjectionFingerprint(source);
    const first = await readCodexProjectionIndex([projectionPath], (issue) => issues.push(issue));
    expect(await readCodexProjectionFingerprint(source, { nativeId: CHILD_ID, projection: first })).toBe(perThread);
    expect(first.get(PARENT_ID)).toEqual([{ database: 0, count: 1, ordinal: 1, revision: 1 }]);
    expect(existsSync(codexProjectionCachePath())).toBe(true);

    // Same stamp: the cached parts come back without the database being opened.
    const cached = await readCodexProjectionIndex([projectionPath], (issue) => issues.push(issue));
    expect(cached).toEqual(first);

    projection.run("UPDATE thread_items SET updated_at_ordinal = 9 WHERE thread_id = ? AND rollout_ordinal = 2", [
        CHILD_ID,
    ]);
    const moved = await readCodexProjectionIndex([projectionPath], (issue) => issues.push(issue));
    projection.close();

    expect(moved.get(CHILD_ID)).toEqual([{ database: 0, count: 2, ordinal: 2, revision: 9 }]);
    expect(issues).toEqual([]);
});

test("a projection database codex is rewriting is retried once, then read from the last cached parts", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-projection-busy-"));
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    projection.run("PRAGMA journal_mode = WAL");
    projection.run(
        "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, updated_at_ordinal INTEGER)"
    );
    projection.run("INSERT INTO thread_items VALUES (?, 1, 1788257400000, ?, 1)", [
        CHILD_ID,
        '{"type":"agentMessage"}',
    ]);
    const issues: string[] = [];
    const record = (issue: string) => issues.push(issue);
    const cantOpen = () => Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });
    const realOpen = (path: string) => new Database(path, { readonly: true });

    const fresh = await readCodexProjectionIndex([projectionPath], record);
    expect(fresh.get(CHILD_ID)).toEqual([{ database: 0, count: 1, ordinal: 1, revision: 1 }]);

    // The stamp moves, so the cache no longer answers alone and the database must be opened.
    projection.run("UPDATE thread_items SET updated_at_ordinal = 5");

    // Busy on the first open only: the retry reads the new rows.
    let opens = 0;
    const retried = await readCodexProjectionIndex([projectionPath], record, {
        retryDelayMs: 1,
        open: (path) => {
            opens++;
            if (opens === 1) {
                throw cantOpen();
            }

            return realOpen(path);
        },
    });
    expect(opens).toBe(2);
    expect(retried.get(CHILD_ID)).toEqual([{ database: 0, count: 1, ordinal: 1, revision: 5 }]);

    // Busy on both opens: the last cached parts stand in, and it is not an issue.
    projection.run("UPDATE thread_items SET updated_at_ordinal = 7");
    opens = 0;
    const fallback = await readCodexProjectionIndex([projectionPath], record, {
        retryDelayMs: 1,
        open: () => {
            opens++;
            throw cantOpen();
        },
    });
    expect(opens).toBe(2);
    expect(fallback.get(CHILD_ID)).toEqual([{ database: 0, count: 1, ordinal: 1, revision: 5 }]);
    expect(issues).toEqual([]);

    // Negative control: a normal open after that still reads the fresh rows.
    const normal = await readCodexProjectionIndex([projectionPath], record);
    expect(normal.get(CHILD_ID)).toEqual([{ database: 0, count: 1, ordinal: 1, revision: 7 }]);

    // A corrupt file is not a lock: the cache does not hide it, it is an issue.
    projection.run("UPDATE thread_items SET updated_at_ordinal = 8");
    const corrupt = await readCodexProjectionIndex([projectionPath], record, {
        retryDelayMs: 1,
        open: () => {
            throw Object.assign(new Error("file is not a database"), { code: "SQLITE_NOTADB" });
        },
    });
    expect(corrupt.size).toBe(0);
    expect(issues).toEqual([projectionPath]);
    projection.close();

    // Nothing cached for a path: the failure stays an issue.
    const unknownPath = join(home, "thread_history_2.sqlite");
    const missing = await readCodexProjectionIndex([unknownPath], record, {
        retryDelayMs: 1,
        open: () => {
            throw cantOpen();
        },
    });
    expect(missing.size).toBe(0);
    expect(issues).toEqual([projectionPath, unknownPath]);
});

test("metadata bounds Unicode fields without retaining huge tool output", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-metadata-bounds-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    const hugePrompt = `prompt-${"🙂".repeat(5_000)}`;
    const hugeOutput = `SOURCE_ONLY_TOOL_OUTPUT_${"x".repeat(1024 * 1024)}`;
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "legacy" },
        }) +
            line({
                type: "response_item",
                payload: {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: hugePrompt }],
                },
            }) +
            line({
                type: "response_item",
                payload: {
                    type: "function_call_output",
                    call_id: "large-output",
                    output: hugeOutput,
                },
            })
    );
    const statePath = join(home, "state_5.sqlite");
    const state = new Database(statePath);
    state.run("CREATE TABLE threads (id TEXT, title TEXT, summary TEXT)");
    state.run("INSERT INTO threads VALUES (?, ?, ?)", [CHILD_ID, "T".repeat(5_000), "🙂".repeat(5_000)]);
    state.close();
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [statePath],
    };

    const result = await readCodexMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.metadata?.boundedFields).toEqual(["customTitle", "summary", "firstPrompt", "allUserText"]);
    expect(result.metadata?.storageTruncatedFields).toEqual(["customTitle", "summary", "firstPrompt"]);
    expect(Buffer.byteLength(result.metadata?.customTitle ?? "", "utf8")).toBe(4_096);
    expect(Buffer.byteLength(result.metadata?.summary ?? "", "utf8")).toBe(16_384);
    expect(Buffer.byteLength(result.metadata?.firstPrompt ?? "", "utf8")).toBeLessThanOrEqual(16_384);
    expect(result.metadata?.firstPrompt).not.toContain("�");
    expect(result.metadata?.allUserText?.length).toBe(5_000);
    expect(SafeJSON.stringify(result.metadata, { strict: true })).not.toContain("SOURCE_ONLY_TOOL_OUTPUT");
    const full = await readCodexMetadata(source, { fullSummaryFields: true });
    expect(full.metadata?.customTitle).toBe("T".repeat(5_000));
    expect(full.metadata?.summary).toBe("🙂".repeat(5_000));
    expect(full.metadata?.firstPrompt).toBe(hugePrompt);
    expect(full.metadata?.allUserText).toBe(result.metadata?.allUserText);
    expect(full.metadata?.boundedFields).toEqual(["allUserText"]);
    expect(full.metadata?.storageTruncatedFields).toEqual([]);
    expect(SafeJSON.stringify(full.metadata, { strict: true })).not.toContain("SOURCE_ONLY_TOOL_OUTPUT");
});

test("partial metadata preserves usable fields and marks incomplete coverage", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-partial-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "legacy" },
        }) +
            line({
                type: "response_item",
                timestamp: "2026-09-01T10:01:00.000Z",
                payload: {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: "usable prompt" }],
                },
            }) +
            '{"type":"response_item","payload":'
    );
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };

    const result = await readCodexMetadata(source);

    expect(result.metadata?.nativeId).toBe(CHILD_ID);
    expect(result.metadata?.firstPrompt).toBe("usable prompt");
    expect(result.complete).toBe(false);
    expect(result.issues.map((issue) => issue.message)).toEqual(["Partial final record at line 3"]);
    expect(result.metadata?.boundedFields).toEqual([
        "customTitle",
        "summary",
        "firstPrompt",
        "allUserText",
        "firstTimestamp",
        "lastTimestamp",
    ]);
});

test("session index metadata is selected by the authoritative header id", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-session-index-"));
    const root = join(home, "archived_sessions");
    mkdirSync(root);
    const path = join(root, `rollout-parent-name-${PARENT_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            payload: {
                id: CHILD_ID,
                session_id: PARENT_ID,
                cwd: "/projects/archive-child",
                history_mode: "legacy",
            },
        })
    );
    const indexPath = join(home, "session_index.jsonl");
    writeFileSync(
        indexPath,
        line({ id: PARENT_ID, thread_name: "Parent index title", updated_at: "2026-09-01T10:00:00.000Z" }) +
            line({ id: CHILD_ID, thread_name: "Child index title", updated_at: "2026-09-01T11:00:00.000Z" })
    );
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [indexPath],
        metadata: {
            sessionId: PARENT_ID,
            title: "Filename parent metadata",
            cwd: "/projects/parent",
        },
    };

    const result = await readCodexMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.metadata).toMatchObject({
        nativeId: CHILD_ID,
        parentNativeId: PARENT_ID,
        customTitle: "Child index title",
        cwd: "/projects/archive-child",
        archived: true,
        sourceHome: home,
    });
});

test("paginated metadata reads bounded user fields from the exact native thread", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-paginated-metadata-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        })
    );
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    projection.run(
        "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT)"
    );
    projection.run("INSERT INTO thread_items VALUES (?, 1, ?, ?)", [
        PARENT_ID,
        Date.parse("2026-09-01T10:00:30.000Z"),
        SafeJSON.stringify({ type: "userMessage", content: "parent prompt" }, { strict: true }),
    ]);
    projection.run("INSERT INTO thread_items VALUES (?, 2, ?, ?)", [
        CHILD_ID,
        Date.parse("2026-09-01T10:01:00.000Z"),
        SafeJSON.stringify(
            { type: "userMessage", content: [{ type: "input_text", text: "projected child prompt 🙂" }] },
            { strict: true }
        ),
    ]);
    projection.run("INSERT INTO thread_items VALUES (?, 3, ?, ?)", [
        CHILD_ID,
        Date.parse("2026-09-01T10:02:00.000Z"),
        SafeJSON.stringify(
            { type: "commandExecution", command: "inspect", aggregatedOutput: "PROJECTION_BODY_MUST_NOT_PERSIST" },
            { strict: true }
        ),
    ]);
    projection.close();
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [projectionPath],
    };

    const result = await readCodexMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.metadata?.firstPrompt).toBe("projected child prompt 🙂");
    expect(result.metadata?.allUserText).toBe("projected child prompt 🙂");
    expect(result.metadata?.lastTimestamp).toBe("2026-09-01T10:02:00.000Z");
    expect(SafeJSON.stringify(result.metadata, { strict: true })).not.toContain("PROJECTION_BODY_MUST_NOT_PERSIST");
    expect(SafeJSON.stringify(result.metadata, { strict: true })).not.toContain("parent prompt");
});

test("paginated metadata reads only new projection rows, and starts over when earlier rows change", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-paginated-resume-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        })
    );
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    projection.run(
        "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT)"
    );
    const insert = (ordinal: number, minute: number, item: JsonRecord): void => {
        projection.run("INSERT INTO thread_items VALUES (?, ?, ?, ?)", [
            CHILD_ID,
            ordinal,
            Date.parse(`2026-09-01T10:0${minute}:00.000Z`),
            SafeJSON.stringify(item, { strict: true }),
        ]);
    };
    insert(1, 1, { type: "userMessage", content: "first ask" });
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [projectionPath],
    };

    const first = await readCodexMetadata(source);
    expect(first.metadata?.allUserText).toBe("first ask");

    insert(2, 2, { type: "userMessage", content: "second ask" });
    projection.run("INSERT INTO thread_items VALUES (?, 3, ?, ?)", [
        CHILD_ID,
        Date.parse("2026-09-01T10:03:00.000Z"),
        "{",
    ]);
    const issues: string[] = [];
    const resumed = await readCodexMetadata(source, { onIssue: (issue) => issues.push(issue.message) });
    expect(resumed.metadata?.firstPrompt).toBe("first ask");
    expect(resumed.metadata?.allUserText).toBe("first ask second ask");
    expect(resumed.metadata?.lastTimestamp).toBe("2026-09-01T10:03:00.000Z");
    expect(issues.filter((message) => message === "Malformed paginated metadata item")).toHaveLength(1);

    const again: string[] = [];
    await readCodexMetadata(source, { onIssue: (issue) => again.push(issue.message) });
    expect(again.filter((message) => message === "Malformed paginated metadata item")).toHaveLength(1);

    projection.run("DELETE FROM thread_items WHERE rollout_ordinal = 1");
    const refolded = await readCodexMetadata(source);
    expect(refolded.metadata?.firstPrompt).toBe("second ask");
    expect(refolded.metadata?.allUserText).toBe("second ask");
    projection.close();
});

test("selected reads report a missing paginated projection instead of empty success", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-missing-projection-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        })
    );
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };
    const issueMessages: string[] = [];
    const result = await readCodexRecords(source, {
        locators: ["projection:0:1:1"],
        onIssue: (issue) => issueMessages.push(issue.message),
    });

    expect(result.records).toEqual([]);
    expect(result.complete).toBe(false);
    expect(result.issues.map((issue) => issue.message)).toEqual([
        "Paginated projection unavailable for native thread",
        "Record locator not found: projection",
    ]);
    expect(issueMessages).toEqual(result.issues.map((issue) => issue.message));
});

test("the operations factory binds compact metadata, scan, and selected reads", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-operations-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    const message = SafeJSON.stringify(
        {
            type: "response_item",
            payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "factory prompt" }],
            },
        },
        { strict: true }
    );
    writeFileSync(
        path,
        line({
            type: "session_meta",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "legacy" },
        }) + message
    );
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };
    const operations = createCodexHistoryOperations();
    const metadata = await operations.readMetadata(source);
    const records = [];
    for await (const record of operations.scan(source)) {
        records.push(record);
    }
    const selected = await operations.readRecords(source, { locators: ["jsonl:2"] });

    expect(operations.parserVersion).toBe("8");
    expect(metadata.metadata?.firstPrompt).toBe("factory prompt");
    expect(records.map((record) => record.locator)).toEqual(["jsonl:1", "jsonl:2"]);
    expect(selected.records.map((record) => record.original)).toEqual([message]);
});

function legacyFixture(rows: object[]): NativeSessionSource<"codex"> {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-legacy-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-2025-09-19T19-17-30-${CHILD_ID}.jsonl`);
    writeFileSync(path, rows.map(line).join(""));
    return { kind: "codex", root, sourceHome: home, filePath: path, dataPaths: [path], metadataPaths: [] };
}

test("a pre-session_meta rollout header still identifies the session", async () => {
    // Codex 2025 opened a rollout with a bare {id, timestamp, instructions} record. Rejecting it
    // reported "Native session header missing" and hid the conversation from every codex search.
    const source = legacyFixture([
        { id: CHILD_ID, timestamp: "2025-09-19T19:17:30.596Z", instructions: null },
        {
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "old answer" }] },
        },
    ]);

    const result = await readCodexMetadata(source);

    expect(result.issues).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.metadata?.nativeId).toBe(CHILD_ID);
});

test("an ordinary record carrying an id is not mistaken for a legacy header", async () => {
    const source = legacyFixture([
        {
            type: "response_item",
            id: CHILD_ID,
            timestamp: "2026-09-01T10:00:00.000Z",
            instructions: null,
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        },
    ]);

    const result = await readCodexMetadata(source);

    expect(result.metadata).toBeNull();
});
test("a paginated rollout with no projection falls back to its own records", async () => {
    // A rollout copied between homes (`tools codex migrate-home`) leaves the per-home
    // projection database behind, so the thread is nowhere in the destination's
    // `thread_history*.sqlite`. The rollout itself still carries every response item, and
    // reading nothing at all turned 81 migrated sessions into blank rows.
    const home = mkdtempSync(join(tmpdir(), "gt-codex-orphan-projection-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        }) +
            line({
                type: "response_item",
                timestamp: "2026-09-01T10:00:05.000Z",
                payload: { type: "message", role: "user", content: [{ type: "input_text", text: "rollout prompt" }] },
            }) +
            line({
                type: "response_item",
                timestamp: "2026-09-01T10:00:09.000Z",
                payload: {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "rollout reply" }],
                },
            })
    );
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };

    const metadata = await readCodexMetadata(source);

    expect(metadata.metadata?.firstPrompt).toBe("rollout prompt");
    expect(metadata.metadata?.allUserText).toBe("rollout prompt");
    // The degrade is still REPORTED — the projection is what names this thread's own share of a
    // forked rollout — but it no longer fails the read, because `sync.ts` discards the metadata
    // of a read it is told is incomplete. See the dedicated test at the end of this file.
    expect(metadata.issues.map((issue) => issue.message)).toContain(
        "Paginated projection unavailable for native thread"
    );
    expect(metadata.complete).toBe(true);

    const locators: string[] = [];
    for await (const record of scanCodexRecords(source)) {
        locators.push(record.locator);
    }

    expect(locators).toEqual(["jsonl:1", "jsonl:2", "jsonl:3"]);
});

test("a paginated rollout with a projection ignores its own replayed records", async () => {
    // The negative control for the fallback above: with the projection present nothing
    // changes, and the parent's replayed text must not leak into the child's metadata.
    const home = mkdtempSync(join(tmpdir(), "gt-codex-projection-wins-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        }) +
            line({
                type: "response_item",
                timestamp: "2026-09-01T10:00:05.000Z",
                payload: { type: "message", role: "user", content: [{ type: "input_text", text: "REPLAYED PARENT" }] },
            })
    );
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    projection.run(
        "CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT)"
    );
    projection.run("INSERT INTO thread_items VALUES (?, 1, ?, ?)", [
        CHILD_ID,
        Date.parse("2026-09-01T10:01:00.000Z"),
        SafeJSON.stringify({ type: "userMessage", content: "projected prompt" }, { strict: true }),
    ]);
    projection.close();
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [projectionPath],
    };

    const metadata = await readCodexMetadata(source);

    expect(metadata.complete).toBe(true);
    expect(metadata.metadata?.firstPrompt).toBe("projected prompt");
    expect(metadata.metadata?.allUserText).not.toContain("REPLAYED PARENT");

    const locators: string[] = [];
    for await (const record of scanCodexRecords(source)) {
        locators.push(record.locator);
    }

    expect(locators).toEqual(["projection:0:1:0"]);

    const edited = new Database(projectionPath);
    edited.run("UPDATE thread_items SET item_json = ?", [
        SafeJSON.stringify({ type: "agentMessage", text: "projection reply" }, { strict: true }),
    ]);
    edited.close();
    const noUser = await readCodexMetadata(source);
    expect(noUser.metadata?.firstPrompt).toBeNull();
    expect(noUser.metadata?.allUserText).toBeNull();
    expect(noUser.complete).toBe(true);
});

test("a paginated rollout with no projection is a COMPLETE read, so sync keeps its metadata", async () => {
    // `sync.ts` does `if (!read.complete || !read.metadata) return null`, which DISCARDS the
    // metadata of an incomplete read. Reporting the missing projection as a fatal issue therefore
    // threw away everything the rollout fallback had just recovered: on the live index that was
    // 144 issues and 88 codex sessions carrying no first prompt at all.
    const home = mkdtempSync(join(tmpdir(), "gt-codex-advisory-issue-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            timestamp: "2026-09-01T10:00:00.000Z",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        }) +
            line({
                type: "response_item",
                timestamp: "2026-09-01T10:00:05.000Z",
                payload: { type: "message", role: "user", content: [{ type: "input_text", text: "recovered prompt" }] },
            })
    );
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };

    const result = await readCodexMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.metadata?.firstPrompt).toBe("recovered prompt");
    // Still REPORTED: `history index status` has to name it, and for a forked rollout the prompt
    // above can be the parent's rather than this thread's.
    expect(result.issues.map((issue) => issue.message)).toEqual(["Paginated projection unavailable for native thread"]);
    expect(result.metadata?.boundedFields).toContain("firstPrompt");
});

test("negative control: any other issue still fails the read", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-fatal-issue-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(
        path,
        line({
            type: "session_meta",
            payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "paginated" },
        })
    );
    const projectionPath = join(home, "thread_history_1.sqlite");
    const projection = new Database(projectionPath);
    // A schema this build cannot read is a real problem, not a degrade.
    projection.run("CREATE TABLE thread_items (thread_id TEXT, unexpected TEXT)");
    projection.close();
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [projectionPath],
    };

    const result = await readCodexMetadata(source);

    expect(result.issues.map((issue) => issue.message)).toContain("Paginated projection schema unsupported");
    expect(result.complete).toBe(false);
});

test.each([true, false, "partial"] as const)(
    "paginated metadata invalidates same-count updates with revision column %s",
    async (mode) => {
        const hasRevision = mode !== false;
        const partialIndex = mode === "partial";
        const home = mkdtempSync(join(tmpdir(), "gt-codex-projection-update-"));
        const root = join(home, "sessions");
        mkdirSync(root);
        const path = join(root, `rollout-${CHILD_ID}.jsonl`);
        writeFileSync(path, line({ type: "session_meta", payload: { id: CHILD_ID, history_mode: "paginated" } }));
        const projectionPath = join(home, "thread_history_1.sqlite");
        const projection = new Database(projectionPath);
        projection.run(
            `CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT${hasRevision ? ", updated_at_ordinal INTEGER" : ""})`
        );
        projection.run("CREATE INDEX projection_order ON thread_items(thread_id, rollout_ordinal)");
        if (hasRevision) {
            projection.run(
                `CREATE INDEX projection_revision ON thread_items(thread_id, updated_at_ordinal)${partialIndex ? " WHERE rollout_ordinal > 10000" : ""}`
            );
        }

        const firstItem = SafeJSON.stringify({ type: "userMessage", content: "first ask" }, { strict: true });
        projection.run(`INSERT INTO thread_items VALUES (?, 1, 1000, ?${hasRevision ? ", 1" : ""})`, [
            CHILD_ID,
            firstItem,
        ]);
        projection.run(`INSERT INTO thread_items VALUES (?, 2, 2000, '{'${hasRevision ? ", 2" : ""})`, [CHILD_ID]);
        const source: NativeSessionSource<"codex"> = {
            kind: "codex",
            root,
            sourceHome: home,
            filePath: path,
            dataPaths: [path],
            metadataPaths: [projectionPath],
        };
        const first = await readCodexMetadata(source);
        expect(first.metadata?.firstPrompt).toBe("first ask");
        expect(first.issues.filter((issue) => issue.message === "Malformed paginated metadata item")).toHaveLength(1);

        const parse = spyOn(SafeJSON, "parse");
        try {
            await readCodexMetadata(source);
            expect(parse.mock.calls.filter(([text]) => text === firstItem)).toHaveLength(0);
            const rewritten = SafeJSON.stringify({ type: "userMessage", content: "newer ask" }, { strict: true });
            projection.run(
                `UPDATE thread_items SET item_json = ?, created_at_ms = 3000${hasRevision ? ", updated_at_ordinal = 3" : ""} WHERE rollout_ordinal = 1`,
                [rewritten]
            );
            projection.run(
                `UPDATE thread_items SET item_json = ?, created_at_ms = 4000${hasRevision ? ", updated_at_ordinal = 4" : ""} WHERE rollout_ordinal = 2`,
                [SafeJSON.stringify({ type: "userMessage", content: "fixed row" }, { strict: true })]
            );
            const updated = await readCodexMetadata(source);
            expect(updated.metadata?.firstPrompt).toBe("newer ask");
            expect(updated.metadata?.allUserText).toBe("newer ask fixed row");
            expect(updated.metadata?.lastTimestamp).toBe(new Date(4000).toISOString());
            expect(updated.issues).toEqual([]);

            parse.mockClear();
            projection.run(`INSERT INTO thread_items VALUES (?, 3, 5000, ?${hasRevision ? ", 5" : ""})`, [
                CHILD_ID,
                SafeJSON.stringify({ type: "userMessage", content: "appended ask" }, { strict: true }),
            ]);
            const appended = await readCodexMetadata(source);
            expect(appended.metadata?.allUserText).toBe("newer ask fixed row appended ask");
            expect(parse.mock.calls.filter(([text]) => text === rewritten)).toHaveLength(
                hasRevision && !partialIndex ? 0 : 1
            );
        } finally {
            parse.mockRestore();
            projection.close();
        }
    }
);

test("readBackward reads the rollout from its end back to the entry `until` accepts", async () => {
    const message = (role: "user" | "assistant", text: string) => ({
        type: "response_item",
        payload: {
            type: "message",
            role,
            content: [{ type: role === "user" ? "input_text" : "output_text", text }],
        },
    });
    const source = legacyFixture([
        { type: "session_meta", payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "legacy" } },
        message("assistant", "❓ DECISION 2: Ship it?"),
        message("user", "D2 a)"),
    ]);

    const read = await createCodexHistoryOperations().readBackward(source, {
        until: (entry) => entry.text.includes("DECISION 2"),
    });

    expect(read.found).toBe(true);
    expect(read.entries.map((entry) => [entry.role, entry.text])).toEqual([
        ["assistant", "❓ DECISION 2: Ship it?"],
        ["user", "D2 a)"],
    ]);
});

test("readTurnBoundary normalizes Codex response items and user-message events", async () => {
    for (const row of [
        {
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
        },
        { type: "event_msg", payload: { type: "user_message", message: "go" } },
    ]) {
        const timestamp = "2026-09-01T11:00:00.000Z";
        const source = legacyFixture([
            { type: "session_meta", payload: { id: CHILD_ID, cwd: "/projects/child", history_mode: "legacy" } },
            { ...row, timestamp },
            { type: "response_item", payload: { type: "function_call_output", output: "ok" } },
        ]);
        expect(await createCodexHistoryOperations().readTurnBoundary(source, {})).toEqual({
            key: Date.parse(timestamp),
            timestamp,
        });
    }
});

test("currentModel is the newest turn_context's model, else the newest one in the head", () => {
    const { currentModel } = createCodexHistoryOperations();
    const dir = mkdtempSync(join(tmpdir(), "gt-codex-current-model-"));
    const row = (value: unknown) => `${SafeJSON.stringify(value)}\n`;
    const turnContext = (model: string) => row({ type: "turn_context", payload: { model } });
    const rollout = (name: string, text: string) => {
        const path = join(dir, name);
        writeFileSync(path, text);
        return path;
    };

    const switched = rollout(
        "rollout-switched.jsonl",
        `${turnContext("gpt-6.1-luna")}${row({ type: "session_meta", payload: { model: "gpt-6.1-astra" } })}${turnContext("gpt-6.1-sol")}{"type":"turn_context","payload":{"model":"gpt-6`
    );
    expect(currentModel(switched)).toBe("gpt-6.1-sol");
    // One long turn: its output pushed the turn_context out of the tail, so the head answers.
    const pastTail = SESSION_MODEL_TAIL_BYTES + 50_000;
    expect(pastTail).toBeLessThan(CODEX_MODEL_HEAD_BYTES);
    const long = rollout(
        "rollout-long.jsonl",
        `${turnContext("gpt-6.1-sol")}${row({ type: "response_item", payload: { type: "message", text: "y".repeat(pastTail) } })}`
    );
    expect(currentModel(long)).toBe("gpt-6.1-sol");
    // The model switched before that long turn: the head's newest turn_context answers, not its first (obsolete) one.
    const switchedThenLong = rollout(
        "rollout-switched-long.jsonl",
        `${turnContext("gpt-6.1-luna")}${turnContext("gpt-6.1-sol")}${row({ type: "response_item", payload: { type: "message", text: "y".repeat(pastTail) } })}`
    );
    expect(currentModel(switchedThenLong)).toBe("gpt-6.1-sol");
    expect(currentModel(rollout("rollout-none.jsonl", row({ type: "session_meta", payload: {} })))).toBeNull();
});

test("rowAnchors carries an open turn to its items until the turn ends or rows were skipped", () => {
    const walk = createCodexHistoryOperations().rowAnchors();
    expect(walk({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }, false).turnIds).toEqual([
        "turn-1",
    ]);
    expect(walk({ type: "response_item", payload: { type: "function_call", call_id: "call-1" } }, false)).toEqual({
        messageIds: [],
        toolCallIds: ["call-1"],
        turnIds: ["turn-1"],
    });
    expect(walk({ type: "response_item", payload: { type: "message", id: "msg-1" } }, true)).toEqual({
        messageIds: ["msg-1"],
        toolCallIds: [],
        turnIds: [],
    });
});

test("the session index is parsed once for discovery and title search: id or session_id, thread_name or title", () => {
    const malformed: number[] = [];
    const rows = codexIndexRows(
        [
            '{"id":"t-1","thread_name":"First","updated_at":"2026-10-30T10:00:00Z"}',
            "{not json",
            '{"session_id":"t-2","title":"Older shape","updated_at":1761818400}',
            '{"thread_name":"no id"}',
            "",
        ].join("\n"),
        (line) => malformed.push(line)
    );

    expect(malformed).toEqual([2]);
    expect(rows.map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))).toEqual([
        { id: "t-1", title: "First", updatedAt: "2026-10-30T10:00:00Z" },
        { id: "t-2", title: "Older shape", updatedAt: 1761818400 },
    ]);
});

/** The first line of a Codex sub-agent rollout: the spawn link in `thread_spawn`, copied to the payload's top level. */
function spawnedHeader(options: {
    id: string;
    parent: string;
    depth: number;
    nickname: string;
    role: string;
    path: string;
}) {
    return line({
        timestamp: "2026-10-05T10:00:00.000Z",
        ordinal: 0,
        type: "session_meta",
        payload: {
            session_id: PARENT_ID,
            id: options.id,
            parent_thread_id: options.parent,
            timestamp: "2026-10-05T10:00:00.000Z",
            cwd: "/work/app",
            source: {
                subagent: {
                    thread_spawn: {
                        parent_thread_id: options.parent,
                        depth: options.depth,
                        agent_path: options.path,
                        agent_nickname: options.nickname,
                        agent_role: options.role,
                    },
                },
            },
            thread_source: "subagent",
            agent_nickname: options.nickname,
            agent_role: options.role,
            agent_path: options.path,
            base_instructions: { text: "x".repeat(20_000) },
        },
    });
}

function rolloutSource(text: string | Uint8Array, suffix = ""): NativeSessionSource<"codex"> {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-spawn-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-2026-10-05T10-00-00-${CHILD_ID}.jsonl${suffix}`);
    writeFileSync(path, text);
    return { kind: "codex", root, sourceHome: home, filePath: path, dataPaths: [path], metadataPaths: [] };
}

test("readSpawnLink reads the spawner, depth, role and names from the header, whatever follows", async () => {
    const header = spawnedHeader({
        id: CHILD_ID,
        parent: PARENT_ID,
        depth: 2,
        nickname: "Cicero",
        role: "worker",
        path: "/root/astra1_runtime",
    });
    const source = rolloutSource(header + line({ type: "turn_context", payload: { turn_id: "t1", model: "m" } }));

    expect(await codexHistoryReader.readSpawnLink(source)).toEqual({
        parentSessionId: PARENT_ID,
        depth: 2,
        role: "worker",
        nickname: "Cicero",
        agentPath: "/root/astra1_runtime",
    });
});

test("readSpawnLink reads the native header shape: source.subagent.thread_spawn with no thread_source field", async () => {
    const source = rolloutSource(
        line({
            timestamp: "2026-10-05T10:00:00.000Z",
            type: "session_meta",
            payload: {
                id: CHILD_ID,
                session_id: PARENT_ID,
                cwd: "/work/app",
                source: {
                    subagent: { thread_spawn: { parent_thread_id: PARENT_ID, depth: 1, agent_nickname: "Ada" } },
                },
            },
        })
    );

    expect(await codexHistoryReader.readSpawnLink(source)).toEqual({
        parentSessionId: PARENT_ID,
        depth: 1,
        nickname: "Ada",
    });
});

test("readSpawnLink answers null for a rollout nobody spawned and for one that cannot be read", async () => {
    const lead = rolloutSource(
        line({ type: "session_meta", payload: { id: PARENT_ID, session_id: PARENT_ID, thread_source: "user" } })
    );
    const missing = { ...lead, filePath: join(lead.root, "gone.jsonl"), dataPaths: [] };

    expect(await codexHistoryReader.readSpawnLink(lead)).toBeNull();
    expect(await codexHistoryReader.readSpawnLink(missing)).toBeNull();
});

test("readSpawnLink reads a compressed rollout (.jsonl.zst) as its plain copy", async () => {
    const text = spawnedHeader({
        id: CHILD_ID,
        parent: PARENT_ID,
        depth: 1,
        nickname: "Cicero",
        role: "worker",
        path: "/root/a",
    });
    const plain = rolloutSource(text);
    const zst = rolloutSource(compressBytes(Buffer.from(text)), ".zst");

    expect(await codexHistoryReader.readSpawnLink(zst)).toEqual(await codexHistoryReader.readSpawnLink(plain));
    expect((await codexHistoryReader.readSpawnLink(zst))?.nickname).toBe("Cicero");
});

test("the usage context reads the spawner through the same header parse", () => {
    const context: CodexContext = {};
    const payload = {
        id: CHILD_ID,
        source: { subagent: { thread_spawn: { parent_thread_id: PARENT_ID, agent_path: "/root/review_fixes" } } },
    };

    updateCodexContext(context, "session_meta", payload, "2026-10-05T10:00:00.000Z");

    expect(context).toMatchObject({ threadId: CHILD_ID, parentThreadId: PARENT_ID, agentPath: "/root/review_fixes" });
    expect(codexSpawnLink(payload)).toEqual({ parentSessionId: PARENT_ID, agentPath: "/root/review_fixes" });
});

test("readToolCalls: timed shell and patch calls from the rollout, in the session's folders, read incrementally", () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-tool-calls-"));
    const file = join(home, "rollout.jsonl");
    const row = (value: unknown) => `${SafeJSON.stringify(value, { strict: true })}\n`;
    const call = (at: string, name: string, args: unknown) =>
        row({
            timestamp: at,
            type: "response_item",
            payload: {
                type: "function_call",
                name,
                arguments: SafeJSON.stringify(args, { strict: true }),
                call_id: name,
            },
        });
    writeFileSync(
        file,
        row({ timestamp: "2026-11-13T10:00:00.000Z", type: "session_meta", payload: { cwd: "/work/app" } }) +
            call("2026-11-13T10:00:01.000Z", "shell", { command: ["bash", "-lc", "cat src/a.ts"] }) +
            row({ timestamp: "2026-11-13T10:00:02.000Z", type: "turn_context", payload: { cwd: "/work/lib" } }) +
            call("2026-11-13T10:00:03.000Z", "exec_command", { cmd: "ls docs", workdir: "/work/other" }) +
            row({
                timestamp: "2026-11-13T10:00:04.000Z",
                type: "response_item",
                payload: {
                    type: "custom_tool_call",
                    name: "apply_patch",
                    call_id: "p",
                    input: "*** Begin Patch\n*** Update File: b.ts\n*** Add File: /abs/c.ts\n*** End Patch",
                },
            })
    );
    const first = codexHistoryReader.readToolCalls(file, 0);
    expect(first.supported).toBe(true);
    if (!first.supported) {
        return;
    }

    expect(first.calls).toEqual([
        {
            tool: "shell",
            input: { command: "cat src/a.ts" },
            cwd: "/work/app",
            at: Date.parse("2026-11-13T10:00:01.000Z"),
        },
        {
            tool: "shell",
            input: { command: "ls docs" },
            cwd: "/work/other",
            at: Date.parse("2026-11-13T10:00:03.000Z"),
        },
        {
            tool: "apply_patch",
            input: { file_path: "b.ts" },
            cwd: "/work/lib",
            at: Date.parse("2026-11-13T10:00:04.000Z"),
        },
        {
            tool: "apply_patch",
            input: { file_path: "/abs/c.ts" },
            cwd: "/work/lib",
            at: Date.parse("2026-11-13T10:00:04.000Z"),
        },
    ]);
    // A later call starts at the offset; a row still being written waits, and the latest turn_context before the
    // offset still answers, as it does in a read from the file start.
    writeFileSync(
        file,
        `${readFileSync(file, "utf8")}${call("2026-11-13T10:00:05.000Z", "shell", { command: ["ls"] })}{"partial`
    );
    const next = codexHistoryReader.readToolCalls(file, first.offset);
    expect(next.supported && next.calls).toEqual([
        { tool: "shell", input: { command: "ls" }, cwd: "/work/lib", at: Date.parse("2026-11-13T10:00:05.000Z") },
    ]);
    expect(next.supported && next.offset).toBe(readFileSync(file).length - '{"partial'.length);
    const full = codexHistoryReader.readToolCalls(file, 0);
    expect(full.supported && full.calls.at(-1)?.cwd).toBe("/work/lib");
});

test("activeSince names a Codex thread that wrote since the moment, with the folder of its head record", () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-active-"));
    const now = Date.parse("2026-12-16T20:00:00Z");
    const day = new Date(now);
    const folder = join(
        home,
        "sessions",
        String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, "0"),
        String(day.getDate()).padStart(2, "0")
    );
    mkdirSync(folder, { recursive: true });
    const rollout = (id: string, cwd: string, at: number) => {
        const path = join(folder, `rollout-2026-12-16T20-00-00-${id}.jsonl`);
        writeFileSync(
            path,
            `${SafeJSON.stringify({ type: "session_meta", payload: { id, cwd } }, { strict: true })}\n`
        );
        utimesSync(path, at / 1000, at / 1000);
    };
    rollout("01a2809e-0000-7000-8000-000000000001", "/repo", now - 1_000);
    rollout("01a2809e-0000-7000-8000-000000000002", "/old", now - 3_600_000);

    const read = codexActiveSince(now - 60_000, [home]);
    expect(read.supported ? read.sessions.map((session) => [session.sessionId, session.cwd]) : read).toEqual([
        ["01a2809e-0000-7000-8000-000000000001", "/repo"],
    ]);
});

test("activeSince without a thread database: a thread started 10 days ago that wrote now counts, an idle one does not", () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-active-old-"));
    const now = Date.now();
    const started = new Date(now - 10 * 86_400_000);
    const folder = join(
        home,
        "sessions",
        String(started.getFullYear()),
        String(started.getMonth() + 1).padStart(2, "0"),
        String(started.getDate()).padStart(2, "0")
    );
    mkdirSync(folder, { recursive: true });
    const rollout = (id: string, cwd: string, at: number) => {
        const path = join(folder, `rollout-${id}.jsonl`);
        writeFileSync(
            path,
            `${SafeJSON.stringify({ type: "session_meta", payload: { id, cwd } }, { strict: true })}\n`
        );
        utimesSync(path, at / 1000, at / 1000);
    };
    rollout("01a2809e-0000-7000-8000-000000000003", "/long", now - 1_000);
    // NEGATIVE CONTROL: started the same day, last written then.
    rollout("01a2809e-0000-7000-8000-000000000004", "/idle", started.getTime());

    const read = codexActiveSince(now - 60_000, [home]);
    expect(read.supported ? read.sessions.map((session) => [session.sessionId, session.cwd]) : read).toEqual([
        ["01a2809e-0000-7000-8000-000000000003", "/long"],
    ]);
});

test("activeSince reads the Codex thread database: a thread started weeks ago that writes now counts, an archived one does not", () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-active-db-"));
    const now = Date.parse("2026-12-16T20:00:00Z");
    const db = new Database(join(home, "state_5.sqlite"));
    db.run(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, updated_at_ms INTEGER, archived INTEGER)"
    );
    const row = db.query("INSERT INTO threads VALUES (?, ?, ?, ?, ?)");
    row.run("old-start", "/repo", Math.floor((now - 2_000) / 1000), now - 2_000, 0);
    row.run("archived", "/repo", Math.floor((now - 2_000) / 1000), now - 2_000, 1);
    row.run("idle", "/repo", Math.floor((now - 600_000) / 1000), now - 600_000, 0);
    db.close();

    const read = codexActiveSince(now - 60_000, [home]);
    expect(read.supported ? read.sessions.map((session) => [session.sessionId, session.cwd]) : read).toEqual([
        ["old-start", "/repo"],
    ]);
});

test("lastPrompt is the newest typed message event; injected context, a handoff summary and a compaction are none", () => {
    const { lastPrompt } = createCodexHistoryOperations();
    const { rows, prompt, lastActivityAt, before } = CODEX_LAST_PROMPT;
    expect(lastPrompt(writeTranscript(rows))).toEqual({ prompt, lastActivityAt });
    // An older rollout: the prompt is a user_message event, and the one marked as the environment is skipped.
    expect(lastPrompt(writeTranscript(rows.slice(0, before.rows)))).toEqual({
        prompt: before.prompt,
        lastActivityAt: before.lastActivityAt,
    });
    // Only the injected context, as in a sub-agent's rollout whose task came from its lead: nobody typed a prompt.
    expect(lastPrompt(writeTranscript(rows.slice(0, 3)))).toEqual({
        prompt: null,
        lastActivityAt: Date.parse("2026-12-16T10:00:00.000Z"),
    });
});

test("a task delegated through T3 is the rollout's first prompt without T3's label", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-codex-delegated-"));
    const root = join(home, "sessions");
    mkdirSync(root);
    const path = join(root, `rollout-${CHILD_ID}.jsonl`);
    writeFileSync(path, CODEX_LAST_PROMPT.rows.map((row) => line(row)).join(""));
    const source: NativeSessionSource<"codex"> = {
        kind: "codex",
        root,
        sourceHome: home,
        filePath: path,
        dataPaths: [path],
        metadataPaths: [],
    };

    expect((await readCodexMetadata(source)).metadata?.firstPrompt).toBe(CODEX_LAST_PROMPT.firstPrompt);
});
