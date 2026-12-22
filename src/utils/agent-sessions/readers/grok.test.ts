import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { grokHistoryReader } from "../compact-readers";
import type { NativeSessionSource } from "../types";
import { GROK_LAST_PROMPT, writeTranscript } from "./fixtures/last-prompt";
import {
    createGrokHistoryOperations,
    extractGrokUserQueriesFromRecord,
    readGrokMetadata,
    readGrokRecords,
    scanGrokRecords,
} from "./grok";
import { grokActiveSince } from "./grok-active";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const CWD = "/projects/shop";

function line(record: object): string {
    return `${SafeJSON.stringify(record, { strict: true })}\n`;
}

test("summaryless chat metadata derives native identity and cwd from its session layout", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-summaryless-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    writeFileSync(
        chatPath,
        line({
            type: "user",
            timestamp: "2026-09-01T10:00:00.000Z",
            content: [{ type: "text", text: "<user_info>system wrapper</user_info>" }],
        }) +
            line({
                type: "user",
                timestamp: "2026-09-01T10:01:00.000Z",
                content: [{ type: "text", text: "<user_query>\nrepair invoices 🙂\n</user_query>" }],
            })
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };

    const result = await readGrokMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.metadata).toMatchObject({
        nativeId: SESSION_ID,
        sessionId: SESSION_ID,
        cwd: CWD,
        project: "shop",
        customTitle: "repair invoices 🙂",
        summary: null,
        firstPrompt: "repair invoices 🙂",
        allUserText: "repair invoices 🙂",
        firstTimestamp: "2026-09-01T10:00:00.000Z",
        lastTimestamp: "2026-09-01T10:01:00.000Z",
        sourceHome: home,
        root,
        archived: false,
        resumeMode: "native",
        boundedFields: [],
    });
});

test("scan prefers canonical chat, excludes usage updates, and links tool results", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-scan-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const canonical = join(directory, "chat_history.jsonl");
    const alternate = join(directory, "chatHistory.jsonl");
    const updates = join(directory, "updates.jsonl");
    const rows = [
        {
            type: "user",
            timestamp: "2026-09-01T10:00:00.000Z",
            content: [{ type: "text", text: "<user_info>wrapper only</user_info>" }],
        },
        {
            type: "user",
            timestamp: "2026-09-01T10:01:00.000Z",
            content: [{ type: "text", text: "<user_query>Inspect invoice</user_query>" }],
        },
        {
            type: "assistant",
            timestamp: "2026-09-01T10:02:00.000Z",
            content: [
                { type: "text", text: "Checking it" },
                { type: "thinking", thinking: "Need exact cents" },
                {
                    type: "tool_use",
                    id: "tool-1",
                    name: "Edit",
                    input: { file_path: "src/invoice.ts", new_string: "integer cents" },
                },
            ],
        },
        {
            type: "user",
            timestamp: "2026-09-01T10:03:00.000Z",
            content: [{ type: "tool_result", tool_use_id: "tool-1", content: "edited result mentions docs/result.md" }],
        },
        { type: "usage", input_tokens: 10, output_tokens: 4 },
    ];
    writeFileSync(canonical, rows.map((row) => SafeJSON.stringify(row, { strict: true })).join("\n"));
    writeFileSync(
        alternate,
        line({ type: "assistant", content: [{ type: "text", text: "ALTERNATE_MUST_NOT_DUPLICATE" }] })
    );
    writeFileSync(updates, line({ type: "user", content: "USAGE_UPDATE_MUST_NOT_BE_CHAT" }));
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: canonical,
        dataPaths: [updates, alternate, canonical],
        metadataPaths: [],
    };
    const records = [];
    for await (const record of scanGrokRecords(source)) {
        records.push(record);
    }

    expect(records.map((record) => [record.position, record.locator, record.entries.length])).toEqual([
        [0, "jsonl:1", 0],
        [1, "jsonl:2", 1],
        [2, "jsonl:3", 3],
        [3, "jsonl:4", 1],
        [4, "jsonl:5", 0],
    ]);
    expect(records.map((record) => record.role)).toEqual(["user", "user", "assistant", "user", undefined]);
    expect(records[0]?.timestamp).toBe("2026-09-01T10:00:00.000Z");
    expect(records[1]?.entries[0]).toMatchObject({
        role: "user",
        text: "Inspect invoice",
        line: 2,
    });
    expect(records[2]?.entries.map((entry) => entry.role)).toEqual(["assistant", "thinking", "tool"]);
    expect(records[2]?.entries[2]).toMatchObject({
        tool: "Edit",
        toolEvent: "call",
        inputText: "src/invoice.ts integer cents",
        paths: ["src/invoice.ts"],
        line: 3,
    });
    expect(records[3]?.entries[0]).toMatchObject({
        tool: "Edit",
        toolEvent: "result",
        text: "edited result mentions docs/result.md",
        paths: ["src/invoice.ts"],
        line: 4,
    });
    expect("inputText" in records[3]!.entries[0]!).toBe(false);
    expect(records[4]?.original).toBe(SafeJSON.stringify(rows[4], { strict: true }));
    const searchable = records
        .flatMap((record) => record.entries)
        .map((entry) => entry.text)
        .join("\n");
    expect(searchable).not.toContain("ALTERNATE_MUST_NOT_DUPLICATE");
    expect(searchable).not.toContain("USAGE_UPDATE_MUST_NOT_BE_CHAT");
});

test("scan reads native grok tool calls, standalone tool results and reasoning summaries", async () => {
    // Real Grok never emits Anthropic-shaped blocks: the call is a top-level `tool_calls` entry
    // whose `arguments` is a JSON STRING, the result is its own record keyed by `tool_call_id`,
    // and reasoning arrives as a `summary` array. Until these were parsed, `--tool`, `--file`,
    // `--commit` and `--commit-msg` could not match anything on the grok door.
    const home = mkdtempSync(join(tmpdir(), "gt-grok-native-tools-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const rows = [
        {
            type: "user",
            timestamp: "2026-09-01T10:00:00.000Z",
            content: [{ type: "text", text: "<user_query>Fix the invoice rounding</user_query>" }],
        },
        {
            type: "assistant",
            timestamp: "2026-09-01T10:01:00.000Z",
            content: "Editing it",
            tool_calls: [
                {
                    id: "call-1",
                    name: "Edit",
                    arguments: '{"file_path":"src/invoice.ts","new_string":"integer cents"}',
                },
            ],
        },
        {
            type: "tool_result",
            timestamp: "2026-09-01T10:02:00.000Z",
            tool_call_id: "call-1",
            content: "applied to src/invoice.ts",
        },
        {
            type: "reasoning",
            timestamp: "2026-09-01T10:03:00.000Z",
            summary: [{ type: "summary_text", text: "Confirm against git show 1a2b3c4d5e" }],
        },
        {
            type: "assistant",
            timestamp: "2026-09-01T10:04:00.000Z",
            content: "Running it",
            tool_calls: [{ id: "call-2", name: "Bash", arguments: "bun run test --bail" }],
        },
    ];
    writeFileSync(chatPath, rows.map((row) => SafeJSON.stringify(row, { strict: true })).join("\n"));
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };
    const records = [];
    for await (const record of scanGrokRecords(source)) {
        records.push(record);
    }

    expect(records.map((record) => record.entries.length)).toEqual([1, 2, 1, 1, 2]);
    expect(records[1]?.entries.map((entry) => entry.role)).toEqual(["assistant", "tool"]);
    expect(records[1]?.entries[1]).toMatchObject({
        role: "tool",
        tool: "Edit",
        toolEvent: "call",
        inputText: "src/invoice.ts integer cents",
        paths: ["src/invoice.ts"],
        line: 2,
        timestamp: "2026-09-01T10:01:00.000Z",
    });
    // The result record carries no tool name of its own; it inherits the call's name and paths.
    expect(records[2]?.entries[0]).toMatchObject({
        role: "tool",
        tool: "Edit",
        toolEvent: "result",
        text: "applied to src/invoice.ts",
        paths: ["src/invoice.ts"],
        line: 3,
    });
    expect(records[3]?.entries[0]).toMatchObject({
        role: "thinking",
        text: "Confirm against git show 1a2b3c4d5e",
        commits: ["1a2b3c4d5e"],
        line: 4,
    });
    // A non-JSON argument string is not dropped: it stays searchable as plain text.
    expect(records[4]?.entries[1]).toMatchObject({
        role: "tool",
        tool: "Bash",
        toolEvent: "call",
        text: "bun run test --bail",
        inputText: "bun run test --bail",
        paths: [],
    });
});

test("selected reads preserve exact EOF originals and report incomplete coverage", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-selected-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chatHistory.jsonl");
    const selected = SafeJSON.stringify(
        {
            type: "assistant",
            timestamp: "2026-09-01T10:05:00.000Z",
            content: [{ type: "text", text: "Selected Unicode context 🙂" }],
        },
        { strict: true }
    );
    writeFileSync(
        chatPath,
        [line({ type: "user", content: "not selected" }).trimEnd(), '{"broken":', selected].join("\n")
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };

    const result = await readGrokRecords(source, { locators: ["jsonl:3", "jsonl:99"] });

    expect(result.records.map((record) => [record.position, record.locator, record.original])).toEqual([
        [1, "jsonl:3", selected],
    ]);
    expect(result.complete).toBe(false);
    expect(result.issues.map((entry) => entry.message)).toEqual([
        "Malformed record at line 2",
        "Record locator not found: jsonl",
    ]);
    expect(result.issues.map((entry) => entry.message).join("\n")).not.toContain('{"broken"');
});

test("metadata bounds Unicode fields without retaining huge tool output", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-bounds-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const summaryPath = join(directory, "summary.json");
    const hugePrompt = `prompt-${"🙂".repeat(5_000)}`;
    const hugeOutput = `GROK_TOOL_OUTPUT_SOURCE_ONLY_${"x".repeat(1024 * 1024)}`;
    writeFileSync(
        chatPath,
        line({ type: "user", content: [{ type: "text", text: `<user_query>${hugePrompt}</user_query>` }] }) +
            line({
                type: "user",
                content: [{ type: "tool_result", tool_use_id: "tool-1", content: hugeOutput }],
            })
    );
    writeFileSync(
        summaryPath,
        SafeJSON.stringify(
            {
                info: { id: SESSION_ID, cwd: CWD },
                generated_title: "T".repeat(5_000),
                session_summary: "🙂".repeat(5_000),
                created_at: "2026-09-01T10:00:00.000Z",
                updated_at: "2026-09-01T10:05:00.000Z",
            },
            { strict: true }
        )
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: summaryPath,
        dataPaths: [chatPath],
        metadataPaths: [summaryPath],
    };

    const result = await readGrokMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.metadata?.boundedFields).toEqual(["customTitle", "summary", "firstPrompt", "allUserText"]);
    expect(result.metadata?.storageTruncatedFields).toEqual(["customTitle", "summary", "firstPrompt"]);
    expect(Buffer.byteLength(result.metadata?.customTitle ?? "", "utf8")).toBe(4_096);
    expect(Buffer.byteLength(result.metadata?.summary ?? "", "utf8")).toBe(16_384);
    expect(Buffer.byteLength(result.metadata?.firstPrompt ?? "", "utf8")).toBeLessThanOrEqual(16_384);
    expect(result.metadata?.firstPrompt).not.toContain("�");
    expect(result.metadata?.allUserText?.length).toBe(5_000);
    expect(SafeJSON.stringify(result.metadata, { strict: true })).not.toContain("GROK_TOOL_OUTPUT_SOURCE_ONLY");
    const full = await readGrokMetadata(source, { fullSummaryFields: true });
    expect(full.metadata?.customTitle).toBe("T".repeat(5_000));
    expect(full.metadata?.summary).toBe("🙂".repeat(5_000));
    expect(full.metadata?.firstPrompt).toBe(hugePrompt);
    expect(full.metadata?.allUserText).toBe(result.metadata?.allUserText);
    expect(full.metadata?.boundedFields).toEqual(["allUserText"]);
    expect(full.metadata?.storageTruncatedFields).toEqual([]);
    expect(SafeJSON.stringify(full.metadata, { strict: true })).not.toContain("GROK_TOOL_OUTPUT_SOURCE_ONLY");
});

test("partial metadata preserves valid fields and marks text and date uncertainty", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-partial-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    writeFileSync(
        chatPath,
        `${line({
            type: "user",
            timestamp: "2026-09-01T10:00:00.000Z",
            content: [{ type: "text", text: "<user_query>usable query</user_query>" }],
        })}{"type":"assistant","content":`
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };

    const result = await readGrokMetadata(source);

    expect(result.metadata?.nativeId).toBe(SESSION_ID);
    expect(result.metadata?.firstPrompt).toBe("usable query");
    expect(result.complete).toBe(false);
    expect(result.issues.map((entry) => entry.message)).toEqual(["Partial final record at line 2"]);
    expect(result.metadata?.boundedFields).toEqual([
        "customTitle",
        "summary",
        "firstPrompt",
        "allUserText",
        "firstTimestamp",
        "lastTimestamp",
    ]);
    expect(result.issues[0]?.message).not.toContain('{"type"');
});

test("the operations factory binds metadata, scan, and selected reads", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-operations-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const message = SafeJSON.stringify(
        { type: "user", content: [{ type: "text", text: "<user_query>factory query</user_query>" }] },
        { strict: true }
    );
    writeFileSync(chatPath, message);
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };
    const operations = createGrokHistoryOperations();
    const metadata = await operations.readMetadata(source);
    const scanned = [];
    for await (const record of operations.scan(source)) {
        scanned.push(record);
    }
    const selected = await operations.readRecords(source, { locators: ["jsonl:1"] });

    expect(operations.parserVersion).toBe("7");
    expect(metadata.metadata?.firstPrompt).toBe("factory query");
    expect(metadata.metadata?.boundedFields).toEqual(["firstTimestamp", "lastTimestamp"]);
    expect(scanned.map((record) => record.locator)).toEqual(["jsonl:1"]);
    expect(selected.records.map((record) => record.original)).toEqual([message]);
});

test("malformed-only chat cannot become valid empty metadata", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-malformed-only-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    writeFileSync(chatPath, '{"type":"user","content":');
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };

    const result = await readGrokMetadata(source);

    expect(result.metadata).toBeNull();
    expect(result.complete).toBe(false);
    expect(result.issues.map((entry) => entry.message)).toEqual(["Partial final record at line 1"]);
});

test("summaryless fallback titles use the byte cap and invalid dates stay uncertain", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-title-date-bounds-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    writeFileSync(
        chatPath,
        line({
            type: "user",
            timestamp: "not-a-date",
            content: [{ type: "text", text: `<user_query>${"T".repeat(5_000)}</user_query>` }],
        })
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };

    const result = await readGrokMetadata(source);

    expect(result.complete).toBe(true);
    expect(Buffer.byteLength(result.metadata?.customTitle ?? "", "utf8")).toBe(4_096);
    expect(result.metadata?.firstTimestamp).toBeNull();
    expect(result.metadata?.lastTimestamp).toBeUndefined();
    expect(result.metadata?.boundedFields).toEqual(["customTitle", "firstTimestamp", "lastTimestamp"]);
});

test("summary timestamps remain the metadata range around chat records", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-summary-range-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const summaryPath = join(directory, "summary.json");
    writeFileSync(
        chatPath,
        line({
            type: "user",
            timestamp: "2026-09-01T10:05:00.000Z",
            content: [{ type: "text", text: "<user_query>range query</user_query>" }],
        })
    );
    writeFileSync(
        summaryPath,
        SafeJSON.stringify(
            {
                info: { id: SESSION_ID, cwd: CWD },
                generated_title: "Range title",
                session_summary: "Range summary",
                created_at: "2026-09-01T10:00:00.000Z",
                updated_at: "2026-09-01T10:10:00.000Z",
            },
            { strict: true }
        )
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: summaryPath,
        dataPaths: [chatPath],
        metadataPaths: [summaryPath],
    };

    const result = await readGrokMetadata(source);

    expect(result.metadata?.firstTimestamp).toBe("2026-09-01T10:00:00.000Z");
    expect(result.metadata?.lastTimestamp).toBe("2026-09-01T10:10:00.000Z");
    expect(result.metadata?.customTitle).toBe("Range title");
    expect(result.metadata?.summary).toBe("Range summary");
});

test("last_active_at wins over a summary rewritten with no new turn", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-last-active-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const summaryPath = join(directory, "summary.json");
    writeFileSync(
        chatPath,
        line({
            type: "user",
            timestamp: "2026-09-01T10:05:00.000Z",
            content: [{ type: "text", text: "<user_query>still here</user_query>" }],
        })
    );
    // An open Grok CLI rewrites the recap hours after the last turn. `updated_at` moves,
    // `last_active_at` does not, and the prompt-cache clock must follow the turn.
    writeFileSync(
        summaryPath,
        SafeJSON.stringify(
            {
                info: { id: SESSION_ID, cwd: CWD },
                created_at: "2026-09-01T10:00:00.000Z",
                updated_at: "2026-09-01T18:00:00.000Z",
                last_active_at: "2026-09-01T10:05:00.000Z",
            },
            { strict: true }
        )
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: summaryPath,
        dataPaths: [chatPath],
        metadataPaths: [summaryPath],
    };

    const result = await readGrokMetadata(source);

    expect(result.metadata?.lastTimestamp).toBe("2026-09-01T10:05:00.000Z");
    expect(result.metadata?.isSubagent).toBe(false);
});

/**
 * A session folder the way Grok leaves it: one real turn, then `system_reminder` records that an
 * open CLI appends to idle sessions, a summary stamped `lastActiveAt`, and turn files last written at
 * `turnAt`. Chat rows carry no timestamps, as in real chat histories.
 */
function grokSessionWithTurnFiles(options: {
    lastActiveAt: string;
    turnAt: string;
    /** A timestamp on the assistant row, for a layout that writes one per row. */
    rowAt?: string;
}): NativeSessionSource<"grok"> {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-turn-files-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const summaryPath = join(directory, "summary.json");
    writeFileSync(
        chatPath,
        line({ type: "user", content: [{ type: "text", text: "<user_query>check the mail records</user_query>" }] }) +
            line({ type: "assistant", content: "Done.", ...(options.rowAt ? { timestamp: options.rowAt } : {}) }) +
            line({ type: "user", synthetic_reason: "system_reminder", content: "skills changed" }) +
            line({ type: "user", synthetic_reason: "system_reminder", content: "mcp servers changed" })
    );
    writeFileSync(
        summaryPath,
        SafeJSON.stringify(
            {
                info: { id: SESSION_ID, cwd: CWD },
                created_at: "2026-09-01T09:00:00.000Z",
                updated_at: options.lastActiveAt,
                last_active_at: options.lastActiveAt,
            },
            { strict: true }
        )
    );
    const turnSeconds = Date.parse(options.turnAt) / 1000;
    for (const name of ["updates.jsonl", "events.jsonl"]) {
        const path = join(directory, name);
        writeFileSync(path, line({ type: "turn" }));
        utimesSync(path, turnSeconds, turnSeconds);
    }

    return {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [summaryPath],
    };
}

test("a last_active_at that Grok stamps without a turn falls back to the last turn write", async () => {
    // Observed 2026-10-10: Grok appended reminders to three idle sessions and stamped them active a
    // day after their last turn. The prompt-cache clock read them warm and the monitor posted
    // "Session went cold" for sessions nobody had touched.
    const source = grokSessionWithTurnFiles({
        lastActiveAt: "2026-09-02T18:03:55.158Z",
        turnAt: "2026-09-01T14:11:01.000Z",
    });

    const result = await readGrokMetadata(source);

    expect(result.metadata?.lastTimestamp).toBe("2026-09-01T14:11:01.000Z");
});

test("a chat row's own timestamp later than the capped stamp is activity and stays", async () => {
    // The cap is for the summary stamp. A layout that writes a timestamp on each row and leaves the turn files alone
    // would otherwise have that row's real activity moved back to the older turn-file write.
    const source = grokSessionWithTurnFiles({
        lastActiveAt: "2026-09-02T18:03:55.158Z",
        turnAt: "2026-09-01T14:11:01.000Z",
        rowAt: "2026-09-01T16:30:00.000Z",
    });

    const result = await readGrokMetadata(source);

    expect(result.metadata?.lastTimestamp).toBe("2026-09-01T16:30:00.000Z");
});

test("a real turn keeps its last_active_at, written with the turn files", async () => {
    const source = grokSessionWithTurnFiles({
        lastActiveAt: "2026-09-01T14:11:01.003Z",
        turnAt: "2026-09-01T14:11:01.000Z",
    });

    const result = await readGrokMetadata(source);

    expect(result.metadata?.lastTimestamp).toBe("2026-09-01T14:11:01.003Z");
});

test("session_kind subagent is a subagent even in the user's own grok home", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-subagent-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const summaryPath = join(directory, "summary.json");
    writeFileSync(
        chatPath,
        line({
            type: "user",
            content: [{ type: "text", text: "You are the Goal Plan Writer." }],
        })
    );
    writeFileSync(
        summaryPath,
        SafeJSON.stringify(
            {
                info: { id: SESSION_ID, cwd: CWD },
                generated_title: "Write the plan",
                session_kind: "subagent",
            },
            { strict: true }
        )
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [summaryPath],
    };

    const result = await readGrokMetadata(source);

    expect(result.metadata?.isSubagent).toBe(true);
    expect(result.metadata?.customTitle).toBe("Write the plan");
});

// Re-homed from grok-sessions.test.ts, which only reached this through a wrapper that had no
// production caller. The wrapper's own JSON-parsing case went with it.
test("user-query extraction pulls the tagged query and skips harness info blobs", () => {
    expect(
        extractGrokUserQueriesFromRecord({
            type: "user",
            content: [{ type: "text", text: "<user_query>\nrestore cmux panes\n</user_query>" }],
        })
    ).toEqual(["restore cmux panes"]);

    expect(
        extractGrokUserQueriesFromRecord({
            type: "user",
            content: [
                {
                    type: "text",
                    text: "<user_query>\nUpdate on pull request #42 (https://github.com/example/shop/pull/42), which T3 Code is watching for you:\n- a new comment\n</user_query>",
                },
            ],
        })
    ).toEqual([]);

    expect(
        extractGrokUserQueriesFromRecord({
            type: "user",
            content: [{ type: "text", text: "<user_info>\nOS Version: macos\n</user_info>" }],
        })
    ).toEqual([]);
});

test("readBackward reads the chat history from its end, bounded by content since Grok rows have no time", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-backward-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    writeFileSync(
        chatPath,
        [
            line({ type: "user", content: [{ type: "text", text: "<user_query>start</user_query>" }] }),
            line({ type: "assistant", content: [{ type: "text", text: "❓ DECISION 3: Which one?" }] }),
            line({ type: "user", content: [{ type: "text", text: "<user_query>3 b)</user_query>" }] }),
        ].join("")
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };

    const read = await createGrokHistoryOperations().readBackward(source, {
        until: (entry) => entry.text.includes("DECISION 3"),
    });

    expect(read.found).toBe(true);
    expect(read.entries.map((entry) => entry.role)).toEqual(["assistant", "user"]);
    expect(read.entries[1]?.text).toContain("3 b)");
});

test("Grok turn boundaries stay stable across replies and distinguish identical new prompts", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-turn-"));
    const chat = join(home, "chat_history.jsonl");
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root: home,
        sourceHome: home,
        filePath: chat,
        dataPaths: [chat],
        metadataPaths: [],
    };
    const prompt = line({ type: "user", content: [{ type: "text", text: "<user_query>go</user_query>" }] });
    const reply = line({ type: "assistant", content: [{ type: "text", text: "done" }] });
    writeFileSync(chat, prompt);
    const reader = createGrokHistoryOperations();
    const first = await reader.readTurnBoundary(source, {});
    writeFileSync(chat, prompt + reply);
    expect(await reader.readTurnBoundary(source, {})).toEqual(first);
    writeFileSync(chat, prompt + reply + prompt);
    const next = await reader.readTurnBoundary(source, {});
    expect(next).not.toEqual(first);
    expect(next?.timestamp).toBeUndefined();
});

test("currentModel reads summary.json, since Grok rows carry no model", () => {
    const { currentModel } = createGrokHistoryOperations();
    const session = mkdtempSync(join(tmpdir(), "gt-grok-current-model-"));
    const chat = join(session, "chat_history.jsonl");
    writeFileSync(chat, `${SafeJSON.stringify({ type: "assistant", content: "hi", model: "grok-4.7" })}\n`);
    expect(currentModel(chat)).toBeNull();
    writeFileSync(join(session, "summary.json"), SafeJSON.stringify({ current_model_id: "grok-build-1" }));
    expect(currentModel(chat)).toBe("grok-build-1");
});

test("rowAnchors names an update's message and turn, and a tool_call update's call id", () => {
    const walk = createGrokHistoryOperations().rowAnchors();
    expect(
        walk({ params: { update: { sessionUpdate: "tool_call", toolCallId: "call-1", turnId: "turn-1" } } }, false)
    ).toEqual({ messageIds: [], toolCallIds: ["call-1"], turnIds: ["turn-1"] });
    expect(walk({ params: { update: { messageId: "msg-1", toolCallId: "call-2" } } }, false)).toEqual({
        messageIds: ["msg-1"],
        toolCallIds: [],
        turnIds: [],
    });
});

test("readSpawnLink answers null: a Grok sub-agent's files name no lead session", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-spawn-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    const summaryPath = join(directory, "summary.json");
    writeFileSync(chatPath, line({ type: "user", content: "hello" }));
    writeFileSync(
        summaryPath,
        SafeJSON.stringify({
            info: { id: SESSION_ID },
            agent_id: SESSION_ID,
            agent_name: "helper",
            session_kind: "subagent",
        })
    );
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [summaryPath],
    };

    expect(await grokHistoryReader.readSpawnLink(source)).toBeNull();
});

test("activeSince names a Grok session whose updates grew since the moment, in the folder its name encodes", () => {
    const root = mkdtempSync(join(tmpdir(), "gt-grok-active-"));
    const since = Date.parse("2026-12-16T20:00:00Z");
    const session = (id: string, at: number) => {
        const dir = join(root, encodeURIComponent(CWD), id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "updates.jsonl"), "{}\n");
        utimesSync(join(dir, "updates.jsonl"), at / 1000, at / 1000);
    };
    session("new", since + 5_000);
    session("old", since - 5_000);

    const read = grokActiveSince(since, [root]);
    expect(read.supported ? read.sessions.map((entry) => [entry.sessionId, entry.cwd]) : read).toEqual([["new", CWD]]);
});

test("activeSince names a Grok session whose folder name encodes a Windows path", () => {
    const root = mkdtempSync(join(tmpdir(), "gt-grok-active-win-"));
    const since = Date.parse("2026-12-16T20:00:00Z");
    const windows = "C:\\proj";
    const dir = join(root, encodeURIComponent(windows), "win");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "updates.jsonl"), "{}\n");
    utimesSync(join(dir, "updates.jsonl"), (since + 5_000) / 1000, (since + 5_000) / 1000);
    // A folder whose name is no path is not a session folder.
    mkdirSync(join(root, "notes", "x"), { recursive: true });
    writeFileSync(join(root, "notes", "x", "updates.jsonl"), "{}\n");

    const read = grokActiveSince(since, [root]);
    expect(read.supported ? read.sessions.map((entry) => [entry.sessionId, entry.cwd]) : read).toEqual([
        ["win", windows],
    ]);
});

test("lastPrompt is the newest typed query; synthetic rows, the compaction summary included, are none, and rows carry no time", () => {
    const { lastPrompt } = createGrokHistoryOperations();
    const { rows, prompt, lastActivityAt, before } = GROK_LAST_PROMPT;
    expect(lastPrompt(writeTranscript(rows))).toEqual({ prompt, lastActivityAt });
    expect(lastPrompt(writeTranscript(rows.slice(0, before.rows)))).toEqual({
        prompt: before.prompt,
        lastActivityAt: before.lastActivityAt,
    });
    // A compacted history with no prompt typed since: the summary row is not taken for one.
    const synthetic = rows.filter((row) => row.synthetic_reason !== undefined || row.type === "system");
    expect(lastPrompt(writeTranscript(synthetic))).toEqual({ prompt: null, lastActivityAt: null });
});

test("a task delegated through T3 is the chat's first prompt without T3's label", async () => {
    const home = mkdtempSync(join(tmpdir(), "gt-grok-delegated-"));
    const root = join(home, "sessions");
    const directory = join(root, encodeURIComponent(CWD), SESSION_ID);
    mkdirSync(directory, { recursive: true });
    const chatPath = join(directory, "chat_history.jsonl");
    writeFileSync(chatPath, GROK_LAST_PROMPT.rows.map((row) => line(row)).join(""));
    const source: NativeSessionSource<"grok"> = {
        kind: "grok",
        root,
        sourceHome: home,
        filePath: chatPath,
        dataPaths: [chatPath],
        metadataPaths: [],
    };

    expect((await readGrokMetadata(source)).metadata?.firstPrompt).toBe(GROK_LAST_PROMPT.firstPrompt);
});
