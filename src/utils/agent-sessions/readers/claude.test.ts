import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
    appendFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import * as jsonSpans from "@genesiscz/utils/json-spans";
import { logger } from "@genesiscz/utils/logger";
import { isObject } from "@genesiscz/utils/object";
import { claudeHistoryReader, grokHistoryReader } from "../compact-readers";
import { searchHistorySource } from "../search-source";
import type { NativeSessionSource } from "../types";
import { createClaudeHistoryOperations, readClaudeMetadata, readClaudeRecords, scanClaudeRecords } from "./claude";
import { claudeActiveSince } from "./claude-active";
import {
    appendClaudeCodeModePin,
    checkCodeModePair,
    claudeCodeModePin,
    copySourceOf,
    writeSessionCopy,
} from "./claude-fork";
import { canonicalClaudeTranscript } from "./claude-locate";
import { claudeSessionHolders, isClaudeLaunchProcess } from "./claude-peer";
import { claudeLastPromptIn } from "./claude-prompt";
import { claudeResumeModel } from "./claude-tail-usage";
import { appendClaudeTitle, lastClaudeAiTitleIn, lastClaudeTitleIn } from "./claude-title";
import { claudeWindowRow } from "./claude-window-row";
import { CLAUDE_LAST_PROMPT, writeTranscript } from "./fixtures/last-prompt";
import { SESSION_MODEL_FIRST_TAIL_BYTES, SESSION_MODEL_TAIL_BYTES } from "./session-model";
import {
    cleanTypedPrompt,
    LAST_PROMPT_FIRST_TAIL_BYTES,
    LAST_PROMPT_MAX_CHARS,
    LAST_PROMPT_MAX_TAIL_BYTES,
} from "./session-prompt";

const MAIN_ID = "11111111-2222-4333-8444-555555555555";

function fixture(name = `${MAIN_ID}.jsonl`): { path: string; source: NativeSessionSource<"claude"> } {
    const home = mkdtempSync(join(tmpdir(), "gt-claude-compact-"));
    const root = join(home, "projects");
    const projectDirectory = "-projects-shop";
    const directory = join(root, projectDirectory);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, name);
    return {
        path,
        source: {
            kind: "claude",
            root,
            sourceHome: home,
            filePath: path,
            dataPaths: [path],
            metadataPaths: [],
        },
    };
}

function jsonl(...records: object[]): string {
    return `${records.map((record) => SafeJSON.stringify(record, { strict: true })).join("\n")}\n`;
}

test("metadata bounds Unicode fields without retaining large tool output", async () => {
    const { path, source } = fixture();
    const hiddenToolPayload = `TOOL_OUTPUT_MUST_STAY_SOURCE_ONLY_${"x".repeat(1024 * 1024)}`;
    const firstPrompt = `prompt-${"🙂".repeat(5_000)}`;
    writeFileSync(
        path,
        jsonl(
            {
                type: "user",
                sessionId: MAIN_ID,
                cwd: "/projects/shop",
                gitBranch: "feature/refunds",
                timestamp: "2026-09-01T10:00:00.000Z",
                message: { content: firstPrompt },
            },
            {
                type: "user",
                sessionId: MAIN_ID,
                timestamp: "2026-09-01T10:01:00.000Z",
                message: {
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "tool-1",
                            content: hiddenToolPayload,
                        },
                    ],
                },
            },
            {
                type: "user",
                sessionId: MAIN_ID,
                timestamp: "2026-09-01T10:02:00.000Z",
                message: { content: "LATER_USER_QUERY_MUST_STAY_OUTSIDE_COLLECTED_CORPUS" },
            },
            { type: "custom-title", customTitle: "T".repeat(5_000), sessionId: MAIN_ID },
            { type: "summary", summary: "🙂".repeat(5_000) }
        )
    );

    const result = await readClaudeMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.metadata?.nativeId).toBe(MAIN_ID);
    expect(result.metadata?.sessionId).toBe(MAIN_ID);
    expect(result.metadata?.resumeMode).toBe("native");
    expect(result.metadata?.project).toBe("shop");
    expect(result.metadata?.boundedFields).toEqual(["customTitle", "summary", "firstPrompt", "allUserText"]);
    expect(result.metadata?.storageTruncatedFields).toEqual(["customTitle", "summary", "firstPrompt"]);
    expect(Buffer.byteLength(result.metadata?.customTitle ?? "", "utf8")).toBe(4_096);
    expect(Buffer.byteLength(result.metadata?.summary ?? "", "utf8")).toBe(16_384);
    expect(Buffer.byteLength(result.metadata?.firstPrompt ?? "", "utf8")).toBeLessThanOrEqual(16_384);
    expect(result.metadata?.firstPrompt).not.toContain("�");
    expect(result.metadata?.allUserText?.length).toBe(5_000);
    expect(SafeJSON.stringify(result.metadata)).not.toContain("TOOL_OUTPUT_MUST_STAY_SOURCE_ONLY");
    const full = await readClaudeMetadata(source, { fullSummaryFields: true });
    expect(full.metadata?.customTitle).toBe("T".repeat(5_000));
    expect(full.metadata?.summary).toBe("🙂".repeat(5_000));
    expect(full.metadata?.firstPrompt).toBe(firstPrompt);
    expect(full.metadata?.allUserText).toBe(result.metadata?.allUserText);
    expect(full.metadata?.allUserText).not.toContain("LATER_USER_QUERY_MUST_STAY_OUTSIDE_COLLECTED_CORPUS");
    expect(full.metadata?.boundedFields).toEqual(["allUserText"]);
    expect(full.metadata?.storageTruncatedFields).toEqual([]);
    expect(SafeJSON.stringify(full.metadata)).not.toContain("TOOL_OUTPUT_MUST_STAY_SOURCE_ONLY");
});

test("metadata names the branch the session is on now, not the one it started on", async () => {
    const { path, source } = fixture();
    writeFileSync(
        path,
        jsonl(
            {
                type: "user",
                sessionId: MAIN_ID,
                gitBranch: "feature/old",
                timestamp: "2026-09-01T10:00:00.000Z",
                message: { content: "start" },
            },
            {
                type: "user",
                sessionId: MAIN_ID,
                gitBranch: "feature/new",
                timestamp: "2026-09-02T10:00:00.000Z",
                message: { content: "later" },
            }
        )
    );

    expect((await readClaudeMetadata(source)).metadata?.gitBranch).toBe("feature/new");
});

test("scan preserves original record boundaries and Claude searchable fields", async () => {
    const { path, source } = fixture();
    const rows = [
        { type: "custom-title", customTitle: "Refund scan", sessionId: MAIN_ID },
        { type: "summary", summary: "Refund scan summary" },
        {
            type: "queue-operation",
            operation: "enqueue",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T10:01:00.000Z",
            content: "Queued follow-up",
        },
        {
            type: "progress",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T10:01:30.000Z",
            data: { type: "bash_progress", output: "still running" },
        },
        {
            type: "assistant",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T10:02:00.000Z",
            message: {
                content: [
                    { type: "text", text: "Invoice answer" },
                    { type: "thinking", thinking: "Inspect rounding" },
                    {
                        type: "tool_use",
                        id: "tool-1",
                        name: "Edit",
                        input: {
                            file_path: "src/invoice.ts",
                            new_string: `ALPHA-${"a".repeat(3_000)}-AFTER_FIELD_LIMIT`,
                            nested: { command: `BETA-${"b".repeat(3_000)}` },
                            extra: `GAMMA-${"c".repeat(5_000)}`,
                        },
                    },
                ],
            },
        },
        {
            type: "user",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T10:03:00.000Z",
            message: {
                content: [{ type: "tool_result", tool_use_id: "tool-1", content: "Edited invoice successfully" }],
            },
        },
        {
            type: "user",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T10:04:00.000Z",
            message: { content: "Please discuss docs/not-a-tool.md without opening it" },
        },
    ];
    writeFileSync(path, jsonl(...rows));

    const records = [];
    for await (const record of scanClaudeRecords(source)) {
        records.push(record);
    }

    expect(records.map((record) => [record.position, record.locator, record.entries.length])).toEqual([
        [0, "jsonl:1", 1],
        [1, "jsonl:2", 1],
        [2, "jsonl:3", 1],
        [3, "jsonl:4", 0],
        [4, "jsonl:5", 3],
        [5, "jsonl:6", 1],
        [6, "jsonl:7", 1],
    ]);
    expect(records[0]?.entries[0]?.text).toBe("Refund scan");
    expect(records[1]?.entries[0]?.text).toBe("Refund scan summary");
    expect(records[2]?.entries[0]?.text).toBe("Queued follow-up");
    expect(records[3]?.original).toBe(SafeJSON.stringify(rows[3], { strict: true }));
    expect(records[0]?.metadataChanges).toEqual({ sessionId: MAIN_ID, customTitle: "Refund scan" });
    expect(records[1]?.metadataChanges).toEqual({ summary: "Refund scan summary" });
    expect(records[3]?.timestamp).toBe("2026-09-01T10:01:30.000Z");
    expect(records[4]?.role).toBe("assistant");
    expect(records[4]?.entries.map((entry) => entry.role)).toEqual(["assistant", "thinking", "tool"]);
    const toolInput = records[4]?.entries[2];
    expect(toolInput?.tool).toBe("Edit");
    expect(toolInput?.toolEvent).toBe("call");
    expect(toolInput?.inputText).toBe(toolInput?.searchText);
    expect(toolInput?.paths).toEqual(["src/invoice.ts"]);
    expect(toolInput?.searchText).toContain("ALPHA-");
    expect(toolInput?.searchText).not.toContain("AFTER_FIELD_LIMIT");
    expect((toolInput?.searchText?.length ?? 0) <= 8_003).toBe(true);
    expect(records[5]?.entries[0]?.tool).toBe("Edit");
    expect(records[5]?.entries[0]?.toolEvent).toBe("result");
    expect("inputText" in records[5]!.entries[0]!).toBe(false);
    expect(records[5]?.entries[0]?.paths).toEqual(["src/invoice.ts"]);
    expect(records[6]?.entries[0]?.paths).toEqual([]);
});

test("selected record reads retain only requested originals and report incomplete coverage", async () => {
    const { path, source } = fixture();
    const selectedTitle = SafeJSON.stringify(
        { type: "custom-title", customTitle: "Selected title", sessionId: MAIN_ID },
        { strict: true }
    );
    const selectedUser = SafeJSON.stringify(
        {
            type: "user",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T10:05:00.000Z",
            message: { content: "Selected Unicode 🙂" },
        },
        { strict: true }
    );
    writeFileSync(
        path,
        [
            SafeJSON.stringify({ type: "summary", summary: "not selected" }, { strict: true }),
            selectedTitle,
            '{"type":"user","message":',
            selectedUser,
            '{"type":"assistant"',
        ].join("\n")
    );

    const result = await readClaudeRecords(source, { locators: ["jsonl:4", "jsonl:2"] });

    expect(result.records.map((record) => [record.locator, record.original])).toEqual([
        ["jsonl:2", selectedTitle],
        ["jsonl:4", selectedUser],
    ]);
    expect(result.complete).toBe(false);
    expect(result.issues.map((issue) => issue.message)).toEqual([
        "Malformed record at line 3",
        "Partial final record at line 5",
    ]);
    expect(result.issues.some((issue) => issue.message.includes('{"type"'))).toBe(false);
});

test("large metadata reads preserve head and tail fields with a bounded search corpus", async () => {
    const { path, source } = fixture();
    const head = [
        SafeJSON.stringify(
            {
                type: "user",
                sessionId: MAIN_ID,
                cwd: "/projects/shop",
                timestamp: "2026-09-01T08:00:00.000Z",
                message: { content: "first bounded prompt" },
            },
            { strict: true }
        ),
        ...Array.from({ length: 199 }, (_, index) =>
            SafeJSON.stringify({ type: "progress", data: { type: "query_update", index } }, { strict: true })
        ),
    ];
    const skippedMiddle = SafeJSON.stringify(
        { type: "progress", data: { type: "bash_progress", output: "m".repeat(11 * 1024 * 1024) } },
        { strict: true }
    );
    const tailTitle = SafeJSON.stringify(
        { type: "custom-title", customTitle: "Latest tail title", sessionId: MAIN_ID },
        { strict: true }
    );
    const tailSummary = SafeJSON.stringify({ type: "summary", summary: "Latest tail summary" }, { strict: true });
    writeFileSync(path, `${head.join("\n")}\n${skippedMiddle}\n${tailTitle}\n${tailSummary}\n`);

    const result = await readClaudeMetadata(source);

    expect(result.complete).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.metadata?.boundedFields).toEqual([
        "customTitle",
        "summary",
        "firstPrompt",
        "allUserText",
        "firstTimestamp",
        "lastTimestamp",
    ]);
    expect(result.metadata?.storageTruncatedFields).toEqual([]);
    expect(result.metadata?.firstPrompt).toBe("first bounded prompt");
    expect(result.metadata?.customTitle).toBe("Latest tail title");
    expect(result.metadata?.summary).toBe("Latest tail summary");
});

test("Claude Code's own session name (ai-title) is the title until a /rename, which still wins", async () => {
    const { path, source } = fixture();
    const prompt = {
        type: "user",
        sessionId: MAIN_ID,
        timestamp: "2026-09-01T11:00:00.000Z",
        message: { content: "pls research whether we are affected" },
    };
    writeFileSync(
        path,
        jsonl(
            prompt,
            { type: "ai-title", aiTitle: "Early guess", sessionId: MAIN_ID },
            { type: "ai-title", aiTitle: "Hotfix research", sessionId: MAIN_ID }
        )
    );

    const named = await readClaudeMetadata(source);

    expect(named.metadata?.summary).toBe("Hotfix research");
    expect(named.metadata?.customTitle).toBeNull();
    expect(named.metadata?.firstPrompt).toBe("pls research whether we are affected");

    writeFileSync(
        path,
        jsonl(
            prompt,
            { type: "ai-title", aiTitle: "Hotfix research", sessionId: MAIN_ID },
            { type: "custom-title", customTitle: "My own name", sessionId: MAIN_ID }
        )
    );

    const renamed = await readClaudeMetadata(source);

    expect(renamed.metadata?.customTitle).toBe("My own name");
    expect(renamed.metadata?.summary).toBe("Hotfix research");
});

test("ai-title is searchable as a system record when its text is absent from the prompt", async () => {
    const { path, source } = fixture();
    const title = { type: "ai-title", aiTitle: "Hotfix research", sessionId: MAIN_ID };
    writeFileSync(
        path,
        jsonl(
            {
                type: "user",
                sessionId: MAIN_ID,
                timestamp: "2026-09-01T11:00:00.000Z",
                message: { content: "Investigate the deployment" },
            },
            title
        )
    );
    const { metadata } = await readClaudeMetadata(source);

    if (!metadata) {
        throw new Error("Fixture metadata missing");
    }

    const result = await searchHistorySource({
        source,
        reader: claudeHistoryReader,
        metadata: {
            ...metadata,
            providerId: "claude",
            sourceKey: "fixture-source",
            parentNativeId: null,
            projectDirectory: metadata.projectDirectory ?? null,
            lastTimestamp: metadata.lastTimestamp ?? null,
            archived: false,
            resumeMode: "native",
            identityStatus: "resolved",
            boundedFields: metadata.boundedFields ?? [],
        },
        filters: { query: "Hotfix research" },
    });

    expect(result?.matchedLocators).toEqual(["jsonl:2"]);
    expect(result?.matchedText).toBe("Hotfix research");
    expect(result?.firstPrompt).toBe("Investigate the deployment");
    const selected = await readClaudeRecords(source, { locators: result?.matchedLocators ?? [] });
    expect(selected.complete).toBe(true);
    expect(selected.records[0]).toMatchObject({
        role: "system",
        metadataChanges: { summary: "Hotfix research" },
        entries: [{ role: "system", text: "Hotfix research", line: 2 }],
        original: SafeJSON.stringify(title, { strict: true }),
    });
});

test("compact operations factory binds metadata, scan, and selected-record reads", async () => {
    const { path, source } = fixture();
    writeFileSync(
        path,
        jsonl({
            type: "user",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T11:00:00.000Z",
            message: { content: "factory-bound prompt" },
        })
    );
    const operations = createClaudeHistoryOperations();
    const metadata = await operations.readMetadata(source);
    const scanned = [];
    for await (const record of operations.scan(source)) {
        scanned.push(record);
    }
    const selected = await operations.readRecords(source, { locators: ["jsonl:1"] });

    expect(metadata.metadata?.firstPrompt).toBe("factory-bound prompt");
    expect(scanned.map((record) => record.locator)).toEqual(["jsonl:1"]);
    expect(selected.records[0]?.entries[0]?.text).toBe("factory-bound prompt");
});

test("subagent metadata separates the public parent ID from unsupported native resume identity", async () => {
    const { path, source } = fixture("agent-helper.jsonl");
    writeFileSync(
        path,
        jsonl({
            type: "assistant",
            sessionId: MAIN_ID,
            isSidechain: true,
            cwd: "/projects/shop",
            timestamp: "2026-09-01T11:05:00.000Z",
            message: { content: [{ type: "text", text: "helper response" }] },
        })
    );

    const result = await readClaudeMetadata(source);

    expect(result.metadata?.sessionId).toBe(MAIN_ID);
    expect(result.metadata?.nativeId).toBe("-projects-shop/agent-helper");
    expect(result.metadata?.parentNativeId).toBe(MAIN_ID);
    expect(result.metadata?.resumeMode).toBe("unsupported");
    expect(result.metadata?.isSubagent).toBe(true);
});

test("one malformed line in the middle records an issue but still yields complete metadata", async () => {
    const { path, source } = fixture();
    writeFileSync(
        path,
        `${jsonl({
            type: "user",
            sessionId: MAIN_ID,
            cwd: "/projects/shop",
            timestamp: "2026-05-30T13:52:00.000Z",
            message: { role: "user", content: "first prompt" },
        })}{"type":"assistant","message":{"content":echo broken\n${jsonl({
            type: "assistant",
            sessionId: MAIN_ID,
            timestamp: "2026-05-30T13:52:05.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "fine" }] },
        })}`
    );

    const result = await readClaudeMetadata(source);

    expect(result.issues.map((issue) => issue.message)).toEqual(["Malformed record at line 2"]);
    expect(result.complete).toBe(true);
    expect(result.metadata?.firstPrompt).toBe("first prompt");
});

test("a partial final record still marks metadata incomplete: the file is mid-write", async () => {
    const { path, source } = fixture();
    writeFileSync(
        path,
        `${jsonl({
            type: "user",
            sessionId: MAIN_ID,
            cwd: "/projects/shop",
            timestamp: "2026-05-30T13:52:00.000Z",
            message: { role: "user", content: "first prompt" },
        })}{"type":"assistant","message":{"content":"still being writ`
    );

    const result = await readClaudeMetadata(source);

    expect(result.issues.map((issue) => issue.message)).toEqual(["Partial final record at line 2"]);
    expect(result.complete).toBe(false);
});

test("malformed-only sources cannot replace metadata with a valid empty record", async () => {
    const { path, source } = fixture();
    writeFileSync(path, '{"type":"user","message":\n');
    const scanIssues: string[] = [];
    const records = [];
    for await (const record of scanClaudeRecords(source, {
        onIssue: (issue) => scanIssues.push(issue.message),
    })) {
        records.push(record);
    }

    const result = await readClaudeMetadata(source);

    expect(records).toEqual([]);
    expect(scanIssues).toEqual(["Malformed record at line 1"]);
    expect(result.metadata).toBeNull();
    expect(result.complete).toBe(false);
    expect(result.issues.map((issue) => issue.message)).toEqual(["Malformed record at line 1"]);
});

test("missing metadata sources return bounded incomplete results", async () => {
    const { source } = fixture();

    const result = await readClaudeMetadata(source);

    expect(result).toEqual({
        metadata: null,
        issues: [{ path: source.filePath, message: "Source missing" }],
        complete: false,
    });
});

test("valid JSON at EOF remains a complete source record without a final newline", async () => {
    const { path, source } = fixture();
    const original = SafeJSON.stringify(
        {
            type: "user",
            sessionId: MAIN_ID,
            timestamp: "2026-09-01T12:00:00.000Z",
            message: { content: "complete EOF prompt" },
        },
        { strict: true }
    );
    writeFileSync(path, original);
    const issues: string[] = [];
    const records = [];
    for await (const record of scanClaudeRecords(source, {
        onIssue: (issue) => issues.push(issue.message),
    })) {
        records.push(record);
    }

    expect(records).toHaveLength(1);
    expect(records[0]?.original).toBe(original);
    expect(records[0]?.entries[0]?.text).toBe("complete EOF prompt");
    expect(issues).toEqual([]);
});

test("record positions stay dense across blank and malformed physical lines", async () => {
    const { path, source } = fixture();
    const first = SafeJSON.stringify(
        { type: "user", sessionId: MAIN_ID, message: { content: "first valid record" } },
        { strict: true }
    );
    // biome-ignore format: Preserve the assertion-input snapshot witnessed by the TDD gate.
    const second = SafeJSON.stringify(
        { type: "assistant", sessionId: MAIN_ID, message: { content: [{ type: "text", text: "second valid record" }] } },
        { strict: true }
    );
    writeFileSync(path, ["", first, '{"type":"user"', "", second, ""].join("\n"));
    const issues: string[] = [];
    const records = [];
    for await (const record of scanClaudeRecords(source, {
        onIssue: (issue) => issues.push(issue.message),
    })) {
        records.push(record);
    }

    expect(records.map((record) => [record.position, record.locator, record.entries[0]?.line])).toEqual([
        [0, "jsonl:2", 2],
        [1, "jsonl:5", 5],
    ]);
    expect(issues).toEqual(["Malformed record at line 3"]);
});

test("an unparsable timestamp never becomes the session date", async () => {
    // `new Date("later")` is Invalid Date, and every NaN comparison is false, so storing the raw
    // string let the session pass every --since and --until instead of sorting as undated.
    const { path, source } = fixture();
    writeFileSync(
        path,
        jsonl(
            { type: "user", timestamp: "later", message: { role: "user", content: "first" } },
            { type: "user", timestamp: "2026-09-01T10:00:00.000Z", message: { role: "user", content: "next" } }
        )
    );

    const result = await readClaudeMetadata(source);

    expect(result.metadata?.firstTimestamp).toBe("2026-09-01T10:00:00.000Z");
    expect(result.metadata?.lastTimestamp).toBe("2026-09-01T10:00:00.000Z");
});

test("readBackward walks from the end back to the entry `until` accepts, and returns it in order", async () => {
    const { path, source } = fixture();
    writeFileSync(
        path,
        jsonl(
            { type: "user", sessionId: MAIN_ID, timestamp: "2026-09-01T11:00:00.000Z", message: { content: "start" } },
            {
                type: "assistant",
                sessionId: MAIN_ID,
                timestamp: "2026-09-01T11:01:00.000Z",
                message: { content: [{ type: "text", text: "❓ DECISION 1: Keep it?\n- a) keep\n- b) drop" }] },
            },
            { type: "user", sessionId: MAIN_ID, timestamp: "2026-09-01T11:02:00.000Z", message: { content: "D1 b)" } },
            {
                type: "assistant",
                sessionId: MAIN_ID,
                timestamp: "2026-09-01T11:03:00.000Z",
                message: { content: [{ type: "text", text: "Dropping it." }] },
            }
        )
    );

    const read = await createClaudeHistoryOperations().readBackward(source, {
        until: (entry) => entry.text.includes("DECISION 1"),
    });

    expect(read.found).toBe(true);
    expect(read.entries.map((entry) => [entry.role, entry.text.split("\n")[0], entry.line])).toEqual([
        ["assistant", "❓ DECISION 1: Keep it?", -3],
        ["user", "D1 b)", -2],
        ["assistant", "Dropping it.", -1],
    ]);

    const none = await createClaudeHistoryOperations().readBackward(source, { until: () => false });

    expect(none.found).toBe(false);
    expect(none.entries.map((entry) => entry.text)[0]).toBe("start");
});

test("readBackward reads a message typed while the agent worked as the user's, and no other queued delivery", async () => {
    const { path, source } = fixture();
    const queued = (minute: number, attachment: Record<string, unknown>, row: Record<string, unknown> = {}) => ({
        type: "attachment",
        sessionId: MAIN_ID,
        timestamp: `2026-09-01T11:0${minute}:00.000Z`,
        attachment: { type: "queued_command", ...attachment },
        ...row,
    });
    writeFileSync(
        path,
        jsonl(
            { type: "user", sessionId: MAIN_ID, message: { content: "start" } },
            queued(1, { prompt: "D1 b)", commandMode: "prompt", origin: { kind: "human" } }),
            queued(2, { prompt: [{ type: "text", text: "and D2 a)" }], humanTurn: true }),
            queued(3, { prompt: "D3 a)", commandMode: "task-notification", origin: { kind: "task-notification" } }),
            queued(4, { prompt: "D4 a)", commandMode: "prompt", origin: { kind: "peer" } }),
            queued(5, { prompt: "D5 a)", origin: { kind: "human" } }, { isSidechain: true }),
            // T3 Code drives Claude Code through its SDK: a typed prompt has no origin there.
            queued(6, { prompt: "D6 b)", commandMode: "prompt", rowSource: "local" }),
            queued(7, { prompt: "a task ended", commandMode: "task-notification" }),
            queued(8, { prompt: "D8 a)", commandMode: "prompt" }, { isMeta: true })
        )
    );

    const read = await createClaudeHistoryOperations().readBackward(source, { until: () => false });

    expect(read.entries.filter((entry) => entry.role === "user").map((entry) => [entry.text, entry.timestamp])).toEqual(
        [
            ["start", undefined],
            ["D1 b)", "2026-09-01T11:01:00.000Z"],
            ["and D2 a)", "2026-09-01T11:02:00.000Z"],
            ["D6 b)", "2026-09-01T11:06:00.000Z"],
        ]
    );
});

test("readTurnBoundary ignores Claude meta, sidechain and tool-result rows", async () => {
    const { path, source } = fixture();
    const timestamp = "2026-09-01T11:00:00.000Z";
    writeFileSync(
        path,
        jsonl(
            { type: "user", timestamp, message: { content: "start" } },
            {
                type: "user",
                timestamp: "2026-09-01T11:01:00.000Z",
                message: { content: [{ type: "tool_result", content: "ok" }] },
            },
            { type: "user", isMeta: true, message: { content: "hook feedback" } },
            { type: "user", isSidechain: true, message: { content: "worker prompt" } }
        )
    );
    expect(await createClaudeHistoryOperations().readTurnBoundary(source, {})).toEqual({
        key: Date.parse(timestamp),
        timestamp,
    });
});

test("backward read logs skipped rows even on success, and distinguishes byte caps from EOF", async () => {
    const { path, source } = fixture();
    writeFileSync(path, `${jsonl({ type: "user", message: { content: "boundary" } })}{torn\n`);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});

    try {
        const read = await createClaudeHistoryOperations().readBackward(source, { until: () => true });
        expect(read.found).toBe(true);
        expect(read.issues).toMatchObject([{ path, message: expect.stringContaining("Unreadable row") }]);
        expect(warn).toHaveBeenCalled();
        warn.mockClear();
        const capped = await createClaudeHistoryOperations().readBackward(source, { until: () => false, maxBytes: 2 });
        expect(capped.issues).toMatchObject([{ path, message: expect.stringContaining("maxBytes") }]);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ path, maxBytes: 2, position: expect.any(Number) }),
            expect.stringContaining("maxBytes")
        );
    } finally {
        warn.mockRestore();
    }
});

test("backward conversation reads exclude meta and sidechain answers", async () => {
    const { path, source } = fixture();
    writeFileSync(
        path,
        jsonl(
            { type: "assistant", message: { content: "❓ DECISION 1" } },
            { type: "user", isMeta: true, message: { content: "D1 b)" } },
            { type: "user", isSidechain: true, message: { content: "D1 b)" } },
            { type: "user", message: { content: "D1 a)" } }
        )
    );
    const read = await createClaudeHistoryOperations().readBackward(source, { until: () => false });
    expect(read.entries.filter((entry) => entry.role === "user").map((entry) => entry.text)).toEqual(["D1 a)"]);
});

test("a session's transcript is the conversation, not a newer title-only stub in another project folder", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "gt-claude-canonical-")), "projects");
    const id = "11111111-2222-4333-8444-555555555555";
    const real = join(root, "-work-repo", `${id}.jsonl`);
    const stub = join(root, "-work-repo-moved", `${id}.jsonl`);
    mkdirSync(join(root, "-work-repo"), { recursive: true });
    mkdirSync(join(root, "-work-repo-moved"), { recursive: true });
    writeFileSync(
        real,
        jsonl(
            {
                type: "user",
                uuid: "u1",
                timestamp: "2026-10-30T10:00:00.000Z",
                message: { role: "user", content: "hi" },
            },
            { type: "continued-in", continuedInSessionId: "66666666-7777-4888-9999-000000000000" }
        )
    );
    // Written later, so it is the newest file with this id.
    writeFileSync(stub, jsonl({ type: "custom-title", customTitle: "a long title", sessionId: id }));
    utimesSync(real, new Date("2026-10-30T10:00:00Z"), new Date("2026-10-30T10:00:00Z"));
    utimesSync(stub, new Date("2026-10-31T10:00:00Z"), new Date("2026-10-31T10:00:00Z"));

    expect(await canonicalClaudeTranscript(id.toUpperCase(), { native: [root] })).toBe(real);
});

test("continuedIn is the trailing continued-in row's successor id, and nothing for a session that goes on", async () => {
    const continued = fixture();
    writeFileSync(
        continued.path,
        jsonl(
            {
                type: "user",
                uuid: "u1",
                timestamp: "2026-10-30T10:00:00.000Z",
                message: { role: "user", content: "hi" },
            },
            { type: "continued-in", continuedInSessionId: "66666666-7777-4888-9999-000000000000" }
        )
    );
    expect(await createClaudeHistoryOperations().continuedIn(continued.source)).toBe(
        "66666666-7777-4888-9999-000000000000"
    );

    const live = fixture();
    writeFileSync(
        live.path,
        jsonl({
            type: "user",
            uuid: "u1",
            timestamp: "2026-10-30T10:00:00.000Z",
            message: { role: "user", content: "hi" },
        })
    );
    expect(await createClaudeHistoryOperations().continuedIn(live.source)).toBeUndefined();

    // A row still being written is skipped; the pointer before it is read as the last whole row.
    const cut = fixture();
    writeFileSync(
        cut.path,
        `${jsonl({ type: "continued-in", continuedInSessionId: "66666666-7777-4888-9999-000000000000" })}{"type":"assist`
    );
    expect(await createClaudeHistoryOperations().continuedIn(cut.source)).toBe("66666666-7777-4888-9999-000000000000");

    const empty = fixture();
    writeFileSync(empty.path, "");
    expect(await createClaudeHistoryOperations().continuedIn(empty.source)).toBeUndefined();
});

test("currentModel is the newest assistant model of the session's own chain, never a synthetic notice's", () => {
    const reader = claudeHistoryReader;
    const dir = mkdtempSync(join(tmpdir(), "gt-claude-current-model-"));
    const transcript = (name: string, rows: Record<string, unknown>[], tail = "") => {
        const path = join(dir, name);
        writeFileSync(path, rows.map((row) => jsonl(row)).join("") + tail);
        return path;
    };
    const assistant = (model: string, extra: Record<string, unknown> = {}) => ({
        type: "assistant",
        message: { model, content: [] },
        ...extra,
    });

    const lead = transcript(
        "lead.jsonl",
        [
            assistant("claude-opus-5"),
            assistant("claude-sonnet-5-5"),
            { type: "user", message: { model: "claude-haiku-5-5" } },
            assistant("<synthetic>"),
            // A sub-agent's row in the parent transcript never names the parent's model.
            assistant("claude-haiku-5-5", { isSidechain: true }),
        ],
        '{"type":"assistant","message":{"model":"claude-sonn'
    );
    expect(reader.currentModel(lead)).toBe("claude-sonnet-5-5");
    // A sub-agent's own transcript holds only side-chain rows: they name its own model.
    const agent = transcript("agent-a1.jsonl", [assistant("claude-haiku-5-5", { isSidechain: true })]);
    expect(reader.currentModel(agent)).toBe("claude-haiku-5-5");
    // A parent whose own chain left the tail, with only a sub-agent's rows in it: unknown, never the sub-agent's model.
    const busy = transcript("busy-lead.jsonl", [
        { type: "user", message: { content: "hi" } },
        assistant("claude-haiku-5-5", { isSidechain: true }),
    ]);
    expect(reader.currentModel(busy)).toBeNull();
    // The parent's own model is in the file, but a sub-agent's rows pushed it out of the tail.
    const pushed = transcript("pushed-lead.jsonl", [
        assistant("claude-sonnet-5-5"),
        ...Array.from({ length: Math.ceil(SESSION_MODEL_TAIL_BYTES / 10_000) + 1 }, () =>
            assistant("claude-haiku-5-5", { isSidechain: true, padding: "x".repeat(10_000) })
        ),
    ]);
    expect(reader.currentModel(pushed)).toBeNull();
    // A 300 KiB tool result after the model's row, as the failure log's old 512 KiB tail read it: the model is found.
    const longResult = transcript("long-result.jsonl", [
        assistant("claude-sonnet-5-5"),
        { type: "user", message: { content: [{ type: "tool_result", content: "r".repeat(300 * 1024) }] } },
    ]);
    expect(reader.currentModel(longResult)).toBe("claude-sonnet-5-5");
    expect(reader.currentModel(transcript("none.jsonl", [{ type: "user", message: { content: "hi" } }]))).toBeNull();
    expect(reader.currentModel(join(dir, "missing.jsonl"))).toBeNull();
});

test("currentModel reads the short tail first and the whole tail only when the short one names no model", () => {
    const dir = mkdtempSync(join(tmpdir(), "gt-claude-model-window-"));
    const assistant = (model: string) => jsonl({ type: "assistant", message: { model, content: [] } });
    const user = (text: string) => jsonl({ type: "user", message: { content: text } });
    const recent = join(dir, "recent.jsonl");
    writeFileSync(
        recent,
        `${assistant("claude-opus-5-5")}${user("x".repeat(200 * 1024))}${assistant("claude-sonnet-5-5")}`
    );
    const deep = join(dir, "deep.jsonl");
    writeFileSync(deep, `${assistant("claude-opus-5-5")}${user("x".repeat(100 * 1024))}`);
    const reader = spyOn(fs, "readSync");
    try {
        expect(claudeHistoryReader.currentModel(recent)).toBe("claude-sonnet-5-5");
        expect(reader.mock.calls.map((args) => args[1].byteLength)).toEqual([SESSION_MODEL_FIRST_TAIL_BYTES]);
        reader.mockClear();
        expect(claudeHistoryReader.currentModel(deep)).toBe("claude-opus-5-5");
        expect(reader.mock.calls.map((args) => args[1].byteLength)).toEqual([
            SESSION_MODEL_FIRST_TAIL_BYTES,
            fs.statSync(deep).size,
        ]);
    } finally {
        reader.mockRestore();
    }
});

test("rowAnchors names a row's uuid, its message id and its tool calls", () => {
    const walk = claudeHistoryReader.rowAnchors();
    expect(
        walk(
            {
                type: "assistant",
                uuid: "row-1",
                message: {
                    id: "msg-1",
                    content: [
                        { type: "tool_use", id: "toolu-1" },
                        { type: "text", text: "x" },
                    ],
                },
            },
            false
        )
    ).toEqual({ messageIds: ["row-1", "msg-1"], toolCallIds: ["toolu-1"], turnIds: [] });
    expect(walk({ type: "system", uuid: "row-2" }, false)).toEqual({ messageIds: [], toolCallIds: [], turnIds: [] });
});

/** The metadata of `source` beside a cold read of a byte-equal copy at another path, where no kept fold applies. */
async function resumedAndCold(source: NativeSessionSource<"claude">) {
    const copy = fixture();
    writeFileSync(copy.path, await Bun.file(source.filePath).bytes());
    const [resumed, cold] = [await readClaudeMetadata(source), await readClaudeMetadata(copy.source)];
    const comparable = (read: typeof resumed) => {
        const { filePath: _file, root: _root, sourceHome: _home, mtime: _mtime, ...rest } = read.metadata ?? {};
        return { complete: read.complete, issues: read.issues.map((issue) => issue.message), ...rest };
    };
    return { resumed: comparable(resumed), cold: comparable(cold) };
}

function row(index: number, extra: object = {}): object {
    return {
        type: index % 2 === 0 ? "user" : "assistant",
        sessionId: MAIN_ID,
        cwd: "/projects/shop",
        gitBranch: `branch-${Math.floor(index / 10)}`,
        timestamp: new Date(Date.UTC(2026, 8, 1, 10, 0, index)).toISOString(),
        message: { content: `message ${index}` },
        ...extra,
    };
}

test("a transcript that grew, was cut short, or was replaced reads the same metadata as a cold read", async () => {
    const { path, source } = fixture();
    writeFileSync(path, jsonl(...Array.from({ length: 40 }, (_, index) => row(index))));
    await readClaudeMetadata(source);

    appendFileSync(path, jsonl(row(40, { type: "custom-title", customTitle: "Refund flow" }), row(41)));
    let pair = await resumedAndCold(source);
    expect(pair.resumed).toEqual(pair.cold);
    expect(pair.resumed).toMatchObject({ customTitle: "Refund flow", gitBranch: "branch-4", firstPrompt: "message 0" });

    // Unchanged: the kept fold answers alone.
    pair = await resumedAndCold(source);
    expect(pair.resumed).toEqual(pair.cold);

    // Cut short below the kept end: read again from the start.
    truncateSync(path, 200);
    appendFileSync(path, `\n${jsonl(row(50, { message: { content: "after the cut" } }))}`);
    pair = await resumedAndCold(source);
    expect(pair.resumed).toEqual(pair.cold);

    // Replaced by another file of the same name (another inode), longer than the kept end.
    const other = `${path}.next`;
    writeFileSync(other, jsonl(...Array.from({ length: 60 }, (_, index) => row(index + 100))));
    renameSync(other, path);
    pair = await resumedAndCold(source);
    expect(pair.resumed).toEqual(pair.cold);
    expect(pair.resumed).toMatchObject({ firstPrompt: "message 100" });
});

test("a transcript above the full-read bound keeps its head and reads only the tail again", async () => {
    const { path, source } = fixture();
    const padding = "p".repeat(64 * 1024);
    const head = Array.from({ length: 220 }, (_, index) => row(index, { padding }));
    writeFileSync(path, jsonl(...head));
    expect(Bun.file(path).size).toBeGreaterThan(10 * 1024 * 1024);
    await readClaudeMetadata(source);

    appendFileSync(path, jsonl(row(300, { type: "ai-title", aiTitle: "Late title" }), row(301)));
    const pair = await resumedAndCold(source);
    expect(pair.resumed).toEqual(pair.cold);
    expect(pair.resumed).toMatchObject({ summary: "Late title", firstPrompt: "message 0" });
});

test("readToolCalls: tool_use blocks with their row's cwd and time; a quoted tool_use inside a result is not a call", () => {
    const home = mkdtempSync(join(tmpdir(), "gt-claude-tool-calls-"));
    const file = join(home, "session.jsonl");
    const row = (value: unknown) => `${SafeJSON.stringify(value, { strict: true })}\n`;
    writeFileSync(
        file,
        row({
            type: "assistant",
            cwd: "/work/app",
            timestamp: "2026-11-13T10:00:00.000Z",
            message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/a.ts" } }] },
        }) +
            row({
                type: "user",
                cwd: "/work/app",
                message: { content: [{ type: "tool_result", tool_use_id: "t1", content: '{"type":"tool_use"}' }] },
            })
    );
    const read = claudeHistoryReader.readToolCalls(file, 0);
    expect(read.supported && read.calls).toEqual([
        {
            tool: "Read",
            input: { file_path: "src/a.ts" },
            cwd: "/work/app",
            at: Date.parse("2026-11-13T10:00:00.000Z"),
        },
    ]);
    expect(read.supported && read.offset).toBe(readFileSync(file).length);
    expect(grokHistoryReader.readToolCalls(file, 0).supported).toBe(false);
});

test("readToolCalls: a transcript that shrank is read from its start, its first row's call included", () => {
    const home = mkdtempSync(join(tmpdir(), "gt-claude-tool-calls-shrunk-"));
    const file = join(home, "session.jsonl");
    const row = (id: string, path: string) =>
        `${SafeJSON.stringify(
            {
                type: "assistant",
                cwd: "/work/app",
                timestamp: "2026-11-13T10:00:00.000Z",
                message: { content: [{ type: "tool_use", id, name: "Read", input: { file_path: path } }] },
            },
            { strict: true }
        )}\n`;
    writeFileSync(file, row("t1", "src/a.ts") + row("t2", "src/b.ts") + row("t3", "src/c.ts"));
    const before = claudeHistoryReader.readToolCalls(file, 0);
    expect(before.supported).toBe(true);
    if (!before.supported) {
        return;
    }

    writeFileSync(file, row("t4", "src/d.ts"));
    const after = claudeHistoryReader.readToolCalls(file, before.offset);
    expect(after.supported && after.calls.map((call) => call.input)).toEqual([{ file_path: "src/d.ts" }]);
    expect(after.supported && after.offset).toBe(readFileSync(file).length);
});

const FORK_SOURCE = "aaaaaaaa-1111-4222-8333-444444444444";
const FORK_ID = "bbbbbbbb-1111-4222-8333-444444444444";
const OTHER_SESSION = "cccccccc-1111-4222-8333-444444444444";

test("moving a session into Code Mode: the session keeps its id and gets the pin, a copy keeps the rest", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-claude-fork-"));
    const sourcePath = join(directory, `${FORK_SOURCE}.jsonl`);
    const copyPath = join(directory, `${FORK_ID}.jsonl`);
    const rows = [
        { type: "user", sessionId: FORK_SOURCE, cwd: "/work/shop", message: { content: "fix the invoice" } },
        // A JSON string carries U+2028 raw; node:readline ended the line there and broke the row (2026-11-23).
        { type: "user", sessionId: FORK_SOURCE, message: { content: "first line\u2028second line" } },
        { type: "repl-mode", replMode: false, sessionId: FORK_SOURCE },
        { type: "custom-title", customTitle: "Invoice rounding", sessionId: FORK_SOURCE },
        { type: "agent-name", agentName: "Invoice rounding", sessionId: FORK_SOURCE },
        { type: "ai-title", aiTitle: "Invoice fix", sessionId: FORK_SOURCE },
        { type: "user", sessionId: OTHER_SESSION, message: { content: "a teammate row" } },
    ];
    writeFileSync(sourcePath, `${rows.map((row) => SafeJSON.stringify(row, { strict: true })).join("\n")}\nnot json`);

    expect(claudeCodeModePin(sourcePath)).toBe(false);
    expect(lastClaudeAiTitleIn(sourcePath)).toBe("Invoice fix");

    const scan = await writeSessionCopy({
        sourceId: FORK_SOURCE,
        copyId: FORK_ID,
        sourcePath,
        copyPath,
        title: "Invoice rounding-without-codemode",
    });
    appendClaudeCodeModePin(sourcePath, FORK_SOURCE);

    const copyLines = readFileSync(copyPath, "utf8").trimEnd().split("\n");
    const parsed = copyLines
        .filter((line) => line !== "not json")
        .map((line) => SafeJSON.parse(line, { strict: true }));
    expect(scan).toEqual({ rows: 5, droppedPins: 1, droppedTitles: 2, unreadableRows: 1, cwd: "/work/shop" });
    expect(copyLines).toContain("not json");
    expect(parsed.filter((row) => row.sessionId === FORK_SOURCE)).toEqual([]);
    expect(parsed.filter((row) => row.sessionId === OTHER_SESSION)).toHaveLength(1);
    expect(parsed.some((row) => row.message?.content === "first line\u2028second line")).toBe(true);
    expect(parsed.filter((row) => row.type === "repl-mode")).toEqual([]);
    expect(claudeCodeModePin(copyPath)).toBeNull();
    expect(parsed.filter((row) => row.type === "agent-name")).toEqual([
        { type: "agent-name", agentName: "Invoice rounding-without-codemode", sessionId: FORK_ID },
    ]);
    expect(lastClaudeTitleIn(copyPath)).toBe("Invoice rounding-without-codemode");

    expect(claudeCodeModePin(sourcePath)).toBe(true);
    expect(lastClaudeTitleIn(sourcePath)).toBe("Invoice rounding");
    expect(readFileSync(sourcePath, "utf8").split("\n").slice(-3)).toEqual([
        "not json",
        `{"type":"repl-mode","replMode":true,"sessionId":"${FORK_SOURCE}"}`,
        "",
    ]);

    appendClaudeTitle({ path: sourcePath, sessionId: FORK_SOURCE, title: "Invoice totals" });
    expect(readFileSync(sourcePath, "utf8").split("\n").slice(-3, -1)).toEqual([
        `{"type":"custom-title","customTitle":"Invoice totals","sessionId":"${FORK_SOURCE}"}`,
        `{"type":"agent-name","agentName":"Invoice totals","sessionId":"${FORK_SOURCE}"}`,
    ]);
});

test("the pair check passes a clean move and fails a changed row and REPL in the copy", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-claude-pair-"));
    const sessionPath = join(directory, `${FORK_SOURCE}.jsonl`);
    const copyPath = join(directory, `${FORK_ID}.jsonl`);
    const line = (row: object) => SafeJSON.stringify(row, { strict: true });
    const tool = (name: string) => ({
        type: "assistant",
        sessionId: FORK_SOURCE,
        message: { content: [{ type: "tool_use", name, input: {} }] },
    });
    writeFileSync(
        sessionPath,
        `${[
            line({ type: "user", sessionId: FORK_SOURCE, cwd: "/work/shop", message: { content: "fix the invoice" } }),
            line({ type: "custom-title", customTitle: "Invoice rounding", sessionId: FORK_SOURCE }),
            line({ type: "agent-name", agentName: "Invoice rounding", sessionId: FORK_SOURCE }),
            line(tool("Read")),
        ].join("\n")}\n`
    );
    await writeSessionCopy({
        sourceId: FORK_SOURCE,
        copyId: FORK_ID,
        sourcePath: sessionPath,
        copyPath,
        title: "Invoice rounding-without-codemode",
    });
    appendClaudeCodeModePin(sessionPath, FORK_SOURCE);
    appendFileSync(sessionPath, `${line(tool("REPL"))}\n`);
    const ids = { sourceId: FORK_SOURCE, copyId: FORK_ID };
    const run = async () =>
        Object.fromEntries(
            (await checkCodeModePair({ ids, sessionPath, copyPath, suffix: "-without-codemode" })).map((c) => [
                c.name,
                c.status,
            ])
        );

    expect(await copySourceOf(copyPath, FORK_ID)).toBe(FORK_SOURCE);
    expect(await run()).toEqual({
        "copy names the session": "ok",
        "conversation copied whole": "ok",
        "session has the Code Mode marker": "ok",
        "copy has no Code Mode marker": "ok",
        "session name": "ok",
        "copy name": "ok",
        "session runs in Code Mode": "ok",
        "copy runs without Code Mode": "info",
        "API errors after the move": "ok",
    });

    appendFileSync(
        sessionPath,
        `${line({ type: "assistant", message: { content: [{ type: "text", text: "the caller isn't using it" }] } })}\n`
    );
    expect((await run())["session runs in Code Mode"]).toBe("ok");
    const wholeCopy = readFileSync(copyPath, "utf8");
    writeFileSync(
        copyPath,
        wholeCopy
            .split("\n")
            .filter((row) => !row.includes('"name":"Read"'))
            .join("\n")
    );
    expect((await run())["conversation copied whole"]).toBe("fail");
    writeFileSync(copyPath, wholeCopy);
    appendFileSync(copyPath, `${line({ type: "user", sessionId: FORK_ID, message: { content: "go on" } })}\n`);
    expect((await run())["copy runs without Code Mode"]).toBe("info");
    appendFileSync(copyPath, `${line({ ...tool("Read"), sessionId: FORK_ID })}\n`);
    expect((await run())["copy runs without Code Mode"]).toBe("ok");
    appendFileSync(copyPath, `${line({ ...tool("REPL"), sessionId: FORK_ID })}\n`);
    expect((await run())["copy runs without Code Mode"]).toBe("fail");

    writeFileSync(copyPath, wholeCopy.replace("fix the invoice", "fix the receipt"));
    expect((await run())["conversation copied whole"]).toBe("fail");
});

test("a copy must reach the final Code Mode boundary even when an earlier run had Code Mode", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-claude-boundary-"));
    const sessionPath = join(directory, `${FORK_SOURCE}.jsonl`);
    const copyPath = join(directory, `${FORK_ID}.jsonl`);
    const turn = (text: string) => ({ type: "user", sessionId: FORK_SOURCE, message: { content: text } });
    writeFileSync(sessionPath, jsonl(turn("first")));
    await writeSessionCopy({
        sourceId: FORK_SOURCE,
        copyId: FORK_ID,
        sourcePath: sessionPath,
        copyPath,
        title: "Fixture-without-codemode",
    });
    appendClaudeCodeModePin(sessionPath, FORK_SOURCE);
    appendFileSync(
        sessionPath,
        jsonl(
            turn("earlier Code Mode turn"),
            { type: "repl-mode", replMode: false, sessionId: FORK_SOURCE },
            turn("before final move")
        )
    );
    appendClaudeCodeModePin(sessionPath, FORK_SOURCE);
    const checks = await checkCodeModePair({
        ids: { sourceId: FORK_SOURCE, copyId: FORK_ID },
        sessionPath,
        copyPath,
        suffix: "-without-codemode",
    });
    expect(checks.find((check) => check.name === "conversation copied whole")?.status).toBe("fail");
});

test("a transcript copy refuses a preexisting temporary path and removes a failed publication", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-copy-failure-"));
    const sourcePath = join(directory, "source.jsonl");
    const copyPath = join(directory, "copy.jsonl");
    writeFileSync(sourcePath, '{"type":"user","message":{"content":"private fixture"}}\n');
    const temporary = `${copyPath}.${process.pid}.tmp`;
    writeFileSync(temporary, "keep this file");
    const input = { sourceId: FORK_SOURCE, copyId: FORK_ID, sourcePath, copyPath, title: "Fixture" };
    await expect(writeSessionCopy(input)).rejects.toThrow();
    expect(readFileSync(temporary, "utf8")).toBe("keep this file");
    fs.unlinkSync(temporary);
    mkdirSync(copyPath);
    await expect(writeSessionCopy(input)).rejects.toThrow();
    expect(fs.existsSync(temporary)).toBe(false);
});

test("the Claude launch-chain predicate admits native launchers and rejects supervisors", () => {
    expect(isClaudeLaunchProcess({ name: "claude", command: "/opt/versions/2.1.0" })).toBe(true);
    expect(isClaudeLaunchProcess({ name: "bun", command: "bun /work/src/claude/index.ts start" })).toBe(true);
    expect(isClaudeLaunchProcess({ name: "claude", command: "claude mcp serve" })).toBe(false);
    expect(isClaudeLaunchProcess({ name: "Python", command: "python /work/jobs.py" })).toBe(false);
    expect(isClaudeLaunchProcess({ name: "Python", command: "python runner.py zsh -ic exec claude" })).toBe(false);
});

test("a session's holders are only the running processes its registry files were written for", () => {
    const registryDir = mkdtempSync(join(tmpdir(), "gt-claude-registry-"));
    const procStart = "Mon Nov 23 11:27:09 2026";
    const startSec = Date.parse(`${procStart} UTC`) / 1000;
    const file = (pid: number, sessionId: string) =>
        writeFileSync(
            join(registryDir, `${pid}.json`),
            SafeJSON.stringify({ pid, sessionId, procStart }, { strict: true })
        );
    file(111, FORK_SOURCE);
    file(222, FORK_SOURCE);
    file(333, OTHER_SESSION);
    file(444, FORK_SOURCE);
    writeFileSync(join(registryDir, "111.d3ce7c.key"), "");

    const processes = new Map([
        [111, { pid: 111, startSec }],
        [333, { pid: 333, startSec }],
        [444, { pid: 444, startSec: startSec + 3_600 }],
    ]);
    const processOf = (pid: number) => processes.get(pid) ?? null;

    expect(claudeSessionHolders(FORK_SOURCE, { registryDir, processOf })).toEqual([111]);
    expect(claudeSessionHolders(OTHER_SESSION, { registryDir, processOf })).toEqual([333]);
    expect(claudeSessionHolders(FORK_SOURCE, { registryDir: join(registryDir, "missing"), processOf })).toEqual([]);
});

test("a resume keeps the last real turn's model, with [1m] when that turn read more than 200k tokens", () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-claude-resume-model-"));
    const transcript = (name: string, rows: object[]) => {
        const path = join(directory, name);
        writeFileSync(path, `${rows.map((row) => SafeJSON.stringify(row, { strict: true })).join("\n")}\n`);
        return path;
    };
    const turn = (model: string, cacheRead: number) => ({
        type: "assistant",
        message: {
            model,
            usage: { input_tokens: 5, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 100 },
        },
    });
    const notice = { type: "assistant", message: { model: "<synthetic>", usage: { input_tokens: 0 } } };

    expect(claudeResumeModel(transcript("big.jsonl", [turn("claude-opus-5-5", 250_000), notice]))).toBe(
        "claude-opus-5-5[1m]"
    );
    expect(
        claudeResumeModel(
            transcript("small.jsonl", [turn("claude-opus-5-5", 250_000), turn("claude-haiku-5-5", 40_000)])
        )
    ).toBe("claude-haiku-5-5");
    expect(claudeResumeModel(transcript("none.jsonl", [{ type: "user", message: { content: "hi" } }]))).toBeNull();
    const toolResult = { type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(700_000) }] } };
    expect(claudeResumeModel(transcript("long-result.jsonl", [turn("claude-opus-5-5", 40_000), toolResult]))).toBe(
        "claude-opus-5-5"
    );
});

test("activeSince names a live Claude session that is busy now or changed its registry entry since the moment", () => {
    const dir = mkdtempSync(join(tmpdir(), "gt-claude-active-"));
    const since = Date.parse("2026-12-16T20:00:00Z");
    const entry = (pid: number, fields: Record<string, unknown>) =>
        writeFileSync(join(dir, `${pid}.json`), SafeJSON.stringify({ pid, cwd: "/repo", ...fields }, { strict: true }));
    entry(process.pid, { sessionId: "busy-one", status: "busy", updatedAt: since - 3_600_000 });
    entry(process.ppid, { sessionId: "idle-recent", status: "idle", updatedAt: since + 1_000 });
    // NEGATIVE CONTROLS: a dead process, and a parked conversation (its id is frozen).
    entry(999_999, { sessionId: "dead", status: "busy", updatedAt: since + 1_000 });
    entry(1, { sessionId: "parked", status: "busy", updatedAt: since + 1_000, parkedJobId: "job" });

    const read = claudeActiveSince(since, dir);
    expect(read.supported ? read.sessions.map((session) => session.sessionId).sort() : read).toEqual([
        "busy-one",
        "idle-recent",
    ]);
});

test("a window row of many short blocks keeps its usage, and a cut row that does not parse is skipped", () => {
    const blocks = Array.from({ length: 70 }, (_, i) => ({ type: "text", text: `${i} ${"w".repeat(1000)}` }));
    const row = {
        type: "assistant",
        uuid: "u-1",
        timestamp: "2026-12-01T10:00:00.000Z",
        message: { id: "msg_1", role: "assistant", content: blocks, usage: { input_tokens: 3, output_tokens: 9 } },
    };
    const line = Buffer.from(SafeJSON.stringify(row, { strict: true }));
    expect(line.length).toBeGreaterThan(64 * 1024);
    const build = spyOn(jsonSpans, "withJsonValues");
    const slim = claudeWindowRow(line);
    // The first cut leaves this row over the cap: only the block cut is built.
    expect(build).toHaveBeenCalledTimes(1);
    build.mockRestore();
    expect(slim?.message).toMatchObject({ id: "msg_1", usage: { input_tokens: 3, output_tokens: 9 } });
    const message = slim?.message;
    const content = isObject(message) && Array.isArray(message.content) ? message.content : [];
    expect(content).toHaveLength(70);
    expect(content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/…$/) });

    const broken = Buffer.from(`{"type":"assistant","padding":"${"x".repeat(70 * 1024)}","broken":tru}`);
    expect(claudeWindowRow(broken)).toBeNull();
});

test("lastPrompt is the newest prompt a person typed, on one line, and the clock is the newest row of the session's own chain", () => {
    const { rows, prompt, lastActivityAt, before } = CLAUDE_LAST_PROMPT;
    expect(claudeHistoryReader.lastPrompt(writeTranscript(rows, `${MAIN_ID}.jsonl`))).toEqual({
        prompt,
        lastActivityAt,
    });
    expect(claudeHistoryReader.lastPrompt(writeTranscript(rows.slice(0, before.rows), `${MAIN_ID}.jsonl`))).toEqual({
        prompt: before.prompt,
        lastActivityAt: before.lastActivityAt,
    });
    // A sub-agent's own transcript holds only side-chain rows: there they are the prompt and the clock.
    const agentRows = [
        {
            type: "user",
            isSidechain: true,
            timestamp: "2026-12-15T11:00:00.000Z",
            message: { content: "scan the repo" },
        },
        { type: "assistant", isSidechain: true, timestamp: "2026-12-15T11:00:09.000Z", message: { content: [] } },
    ];
    expect(claudeHistoryReader.lastPrompt(writeTranscript(agentRows, "agent-a1.jsonl"))).toEqual({
        prompt: "scan the repo",
        lastActivityAt: Date.parse("2026-12-15T11:00:09.000Z"),
    });
    const missing = join(mkdtempSync(join(tmpdir(), "gt-last-prompt-missing-")), "missing.jsonl");
    expect(claudeHistoryReader.lastPrompt(missing)).toEqual({ prompt: null, lastActivityAt: null });
});

test("a task delegated through T3 is the session's first prompt without T3's label", async () => {
    const { path, source } = fixture();
    writeFileSync(path, jsonl(...CLAUDE_LAST_PROMPT.rows));
    expect((await readClaudeMetadata(source)).metadata?.firstPrompt).toBe(CLAUDE_LAST_PROMPT.firstPrompt);
});

test("claudeLastPromptIn walks back past tool results, meta rows, wrapper-only prompts and broken lines", () => {
    const line = (row: Record<string, unknown>) => SafeJSON.stringify(row);
    const user = (minute: string, content: unknown, extra: Record<string, unknown> = {}) =>
        line({ type: "user", timestamp: `2026-08-26T09:${minute}:00.000Z`, message: { content }, ...extra });

    expect(
        claudeLastPromptIn([
            user("00", "the real one"),
            user("01", "meta", { isMeta: true }),
            user("02", "<system-reminder>x</system-reminder>"),
            user("03", [{ type: "tool_result", tool_use_id: "t1", content: "no output" }]),
            "{not json",
        ])
    ).toEqual({ prompt: "the real one", lastActivityAt: Date.parse("2026-08-26T09:03:00.000Z") });
    // Text blocks count even when a tool result rides along.
    expect(
        claudeLastPromptIn([
            user("04", [
                { type: "tool_result", tool_use_id: "t2", content: "stdout noise" },
                { type: "text", text: "now explain it" },
            ]),
        ]).prompt
    ).toBe("now explain it");
    expect(claudeLastPromptIn([line({ type: "file-history-snapshot" })])).toEqual({
        prompt: null,
        lastActivityAt: null,
    });
});

test("cleanTypedPrompt drops the harness blocks around a prompt and keeps it on one line", () => {
    expect(cleanTypedPrompt("<system-reminder>noise\nmore</system-reminder>fix the bug")).toBe("fix the bug");
    expect(cleanTypedPrompt("<task-notification>agent done</task-notification>ok next")).toBe("ok next");
    expect(cleanTypedPrompt("<command-name>/rename</command-name>rename it")).toBe("rename it");
    expect(cleanTypedPrompt("line one\n\n  line two")).toBe("line one line two");
    expect(cleanTypedPrompt("<system-reminder>only noise</system-reminder>")).toBe("");
});

test(`lastPrompt cuts a prompt to ${LAST_PROMPT_MAX_CHARS} characters`, () => {
    const long = writeTranscript([
        { type: "user", timestamp: "2026-12-15T09:00:00.000Z", message: { content: "a".repeat(5_000) } },
    ]);
    expect(claudeHistoryReader.lastPrompt(long).prompt).toBe(`${"a".repeat(LAST_PROMPT_MAX_CHARS - 3)}...`);
});

test("lastPrompt reads a longer tail while the prompt is missing, and logs the cap when 1 MiB holds none", () => {
    const prompt = { type: "user", timestamp: "2026-12-15T09:00:00.000Z", message: { content: "explain the drain" } };
    const result = (bytes: number, minute: number) => ({
        type: "user",
        timestamp: `2026-12-15T09:${String(minute).padStart(2, "0")}:00.000Z`,
        message: { content: [{ type: "tool_result", tool_use_id: `t${minute}`, content: "r".repeat(bytes) }] },
    });
    const deep = writeTranscript([prompt, result(3 * LAST_PROMPT_FIRST_TAIL_BYTES, 10)]);
    expect(claudeHistoryReader.lastPrompt(deep)).toEqual({
        prompt: "explain the drain",
        lastActivityAt: Date.parse("2026-12-15T09:10:00.000Z"),
    });

    const debug = spyOn(logger, "debug");

    try {
        const rows = Math.ceil(LAST_PROMPT_MAX_TAIL_BYTES / (100 * 1024)) + 2;
        const buried = writeTranscript([
            prompt,
            ...Array.from({ length: rows }, (_, index) => result(100 * 1024, 10 + index)),
        ]);
        expect(claudeHistoryReader.lastPrompt(buried)).toEqual({
            prompt: null,
            lastActivityAt: Date.parse(`2026-12-15T09:${String(10 + rows - 1).padStart(2, "0")}:00.000Z`),
        });
        expect(debug).toHaveBeenCalledWith(
            expect.objectContaining({ path: buried, cap: LAST_PROMPT_MAX_TAIL_BYTES, missing: "prompt" }),
            "[last-prompt] tail cap reached; the older rows were not read"
        );
    } finally {
        debug.mockRestore();
    }
});
