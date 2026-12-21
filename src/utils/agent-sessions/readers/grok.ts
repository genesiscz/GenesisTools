import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { boundHistoryText, HISTORY_METADATA_LIMITS } from "@genesiscz/utils/agent-sessions/metadata";
import { flattenToolInput } from "@genesiscz/utils/agent-sessions/native-content";
import { readJsonlBackward, readJsonlTurnBoundary } from "@genesiscz/utils/agent-sessions/read-backward";
import { readJsonlForward } from "@genesiscz/utils/agent-sessions/read-forward";
import type { JsonRecord, JsonValue } from "@genesiscz/utils/agent-sessions/source-scan";
import { asRecord, blocksMetadata, scanJsonlRecords } from "@genesiscz/utils/agent-sessions/source-scan";
import { ownSessionText } from "@genesiscz/utils/agent-sessions/user-text";
import { isHarnessDeliveryText, withoutDelegationLabel } from "@genesiscz/utils/ai/transcripts/prompt-parts";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import type {
    BackwardRead,
    BoundedMetadataField,
    ForwardRead,
    HistoryMetadataRead,
    HistoryOperations,
    HistoryReadOptions,
    HistoryRecordRead,
    HistorySourceRecord,
    LastPromptRead,
    NativeHistoryEntry,
    NativeSessionSource,
    NativeSourceIssue,
    ReadBackwardOptions,
    ReadForwardOptions,
    RowAnchorWalk,
    TurnBoundary,
} from "../types";
import { grokCurrentModel } from "./grok-model";
import { grokSessionTitleOf, grokSummaryOf } from "./grok-title";
import { grokToolCalls } from "./grok-tool-calls";
import { anchorRecord, anchorStrings, historyEntryBuilder, type ToolContext } from "./history-entry";
import { type PromptDialect, type PromptRow, readLastPrompt, rowTime } from "./session-prompt";

const USER_QUERY_RE = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/i;

interface ParsedGrokRow {
    physicalLine: number;
    position: number;
    original: string;
    row: JsonRecord;
}

interface GrokSummary {
    nativeId: string | null;
    cwd: string | null;
    title: string | null;
    summary: string | null;
    createdAt: string | null;
    updatedAt: string | null;
    /**
     * `last_active_at` is the last real turn more often than `updated_at`: a Grok CLI that
     * still holds the session open rewrites the summary (recap, title, counters) with no user
     * turn at all, which made the monitor restart the prompt-cache clock and post a
     * "went cold" card for a session nobody had touched since the day before. It is not
     * always a turn either; `capAtLastTurn` handles the stamp Grok writes with no turn.
     */
    lastActiveAt: string | null;
    /** `summary.json` `session_kind`. `"subagent"` is a delegated Grok Build worker. */
    sessionKind: string | null;
}

function asText(value: JsonValue | undefined): string {
    return typeof value === "string" ? value : "";
}
function validTimestamp(value: string): string | null {
    return value && !Number.isNaN(Date.parse(value)) ? value : null;
}
function earlierTimestamp(current: string | null, candidate: string): string {
    return current === null || Date.parse(candidate) < Date.parse(current) ? candidate : current;
}

function laterTimestamp(current: string | null, candidate: string): string {
    return current === null || Date.parse(candidate) > Date.parse(current) ? candidate : current;
}

function issue(path: string, message: string, options: HistoryReadOptions, issues?: NativeSourceIssue[]): void {
    const value = { path, message };
    issues?.push(value);
    options.onIssue?.(value);
}

function preferredChatPath(source: NativeSessionSource<"grok">): string | undefined {
    const candidates = [...new Set([...source.dataPaths, source.filePath])];
    return (
        candidates.find((path) => basename(path) === "chat_history.jsonl") ??
        candidates.find((path) => basename(path) === "chatHistory.jsonl")
    );
}

function summaryPath(source: NativeSessionSource<"grok">): string | undefined {
    return [...new Set([...source.metadataPaths, source.filePath])].find((path) => basename(path) === "summary.json");
}

function decodeLayoutCwd(path: string): string | null {
    const encoded = basename(dirname(dirname(path)));
    if (!encoded) {
        return null;
    }
    try {
        return decodeURIComponent(encoded);
    } catch {
        return encoded;
    }
}

function layoutNativeId(path: string): string {
    return basename(dirname(path));
}

function textBlocks(content: JsonValue | undefined): string[] {
    if (typeof content === "string") {
        return [content];
    }
    if (!Array.isArray(content)) {
        return [];
    }
    const texts: string[] = [];
    for (const value of content) {
        if (typeof value === "string") {
            texts.push(value);
            continue;
        }
        const block = asRecord(value);
        const text = asText(block.text);
        if (text) {
            texts.push(text);
        }
    }
    return texts;
}

export function extractGrokUserQueriesFromRecord(row: JsonRecord): string[] {
    if (row.type !== "user") {
        return [];
    }
    const values: string[] = [];
    for (const blob of textBlocks(row.content)) {
        const wrapped = blob.match(USER_QUERY_RE)?.[1]?.trim();
        if (wrapped) {
            // A query is what the user sent, so only the label of a task delegated through T3 goes. A T3 notice
            // that wakes the chat is wrapped like a query too, and it is a harness delivery, not a prompt.
            const task = withoutDelegationLabel(wrapped).trim();

            if (task && !isHarnessDeliveryText(task)) {
                values.push(task);
            }

            continue;
        }
        const text = ownSessionText(blob.trim());

        if (!text) {
            continue;
        }
        values.push(text);
    }
    return values;
}

/**
 * What one Grok chat row says about the last prompt. A `user` row with no `synthetic_reason` is what the user sent:
 * Grok marks every row it wrote itself with one (seen on this Mac on 2026-12-17: `system_reminder`,
 * `notification_drain`, `project_instructions`, `compaction_meta`, `task_completed`, `stop_hook_feedback`,
 * `subagent_completed`, `goal_summary`), and `compaction_meta` rows hold the summary that replaces the conversation
 * after a compaction. The `<user_query>` wrapper goes and a wrapper-only text is skipped
 * (`extractGrokUserQueriesFromRecord`). Grok's chat rows carry no time, so `at` is null unless a row names one.
 */
function grokPromptRow(line: string): PromptRow | undefined {
    let value: JsonValue;

    try {
        value = SafeJSON.parse(line, { strict: true });
    } catch {
        // A row cut by the read or still being written: it is no part of the answer.
        return undefined;
    }

    const row = asRecord(value);
    const queries = row.synthetic_reason === undefined ? extractGrokUserQueriesFromRecord(row) : [];
    return { at: rowTime(row.timestamp), typed: queries.at(-1) ?? null };
}

const GROK_PROMPT: PromptDialect = { row: grokPromptRow, timedRows: false };

/** Grok's `lastPrompt`: {@link grokPromptRow} over the chat history's tail; the clock is null, as its rows carry none. */
export function grokLastPrompt(transcriptPath: string): LastPromptRead {
    return readLastPrompt(transcriptPath, GROK_PROMPT);
}

function stringifyValue(value: JsonValue | undefined): string {
    return typeof value === "string" ? value : value === undefined ? "" : SafeJSON.stringify(value, { strict: true });
}

function inputPaths(value: JsonValue | undefined): string[] {
    const paths: string[] = [];
    function visit(candidate: JsonValue | undefined): void {
        if (Array.isArray(candidate)) {
            for (const child of candidate) {
                visit(child);
            }
            return;
        }
        if (!candidate || typeof candidate !== "object") {
            return;
        }
        for (const [name, child] of Object.entries(candidate)) {
            if (["file_path", "path", "filePath", "notebook_path"].includes(name) && typeof child === "string") {
                paths.push(child);
            } else {
                visit(child);
            }
        }
    }
    visit(value);
    return [...new Set(paths)];
}

function commitHashes(text: string): string[] {
    if (!/git (?:show|commit)|committed|Commit:/i.test(text)) {
        return [];
    }
    return [...new Set((text.match(/\b[a-f0-9]{7,40}\b/gi) ?? []).filter((value) => !/^(.)\1+$/.test(value)))];
}

const historyEntry = historyEntryBuilder(commitHashes);

function grokRecordContext(row: JsonRecord): Pick<HistorySourceRecord, "timestamp" | "role" | "metadataChanges"> {
    const timestamp = asText(row.timestamp) || undefined;
    const role = row.type === "user" || row.type === "assistant" ? row.type : undefined;
    const sessionId = asText(row.sessionId ?? row.session_id);
    const gitBranch = asText(row.gitBranch ?? row.git_branch);
    const cwd = asText(row.cwd);
    const metadataChanges = {
        ...(sessionId ? { sessionId } : {}),
        ...(gitBranch ? { gitBranch } : {}),
        ...(cwd ? { cwd } : {}),
    };
    return {
        ...(timestamp ? { timestamp } : {}),
        ...(role ? { role } : {}),
        ...(Object.keys(metadataChanges).length > 0 ? { metadataChanges } : {}),
    };
}

/**
 * Real Grok never emits Anthropic-shaped `tool_use` blocks. An assistant record carries a
 * top-level `tool_calls` array whose `arguments` is a JSON STRING, a tool result is its own
 * `{type:"tool_result", tool_call_id, content}` record, and reasoning arrives as
 * `{type:"reasoning", summary:[{type:"summary_text", text}]}`. Reading only the block shapes left
 * every tool call, tool result and reasoning trace out of the index, so `--tool`, `--file`,
 * `--commit` and `--commit-msg` shipped on the grok door unable to match anything.
 */
function grokToolCallEntries(row: JsonRecord, line: number, tools: ToolContext): NativeHistoryEntry[] {
    const calls = row.tool_calls;

    if (!Array.isArray(calls)) {
        return [];
    }

    const timestamp = asText(row.timestamp) || undefined;
    const entries: NativeHistoryEntry[] = [];

    for (const value of calls) {
        const call = asRecord(value);
        const name = asText(call.name);
        const id = asText(call.id);
        // `arguments` is a JSON string on the wire; parse it so paths and inputs are reachable.
        let input: JsonValue = asText(call.arguments);

        try {
            input = SafeJSON.parse(asText(call.arguments), { strict: true }) as JsonValue;
        } catch {
            // A non-JSON argument string stays searchable as text.
        }

        const inputText = flattenToolInput({ input, fieldLimit: 2_000, totalLimit: 8_000 }) || undefined;
        const paths = inputPaths(input);
        tools.names.set(id, name);
        tools.paths.set(id, paths);
        const entry = historyEntry({
            role: "tool",
            text: stringifyValue(input),
            searchText: inputText,
            inputText,
            line,
            timestamp,
            tool: name,
            toolEvent: "call",
            paths,
            callId: id,
        });

        if (entry) {
            entries.push(entry);
        }
    }

    return entries;
}

function recordEntries(row: JsonRecord, line: number, tools: ToolContext): NativeHistoryEntry[] {
    if (row.type === "tool_result") {
        const id = asText(row.tool_call_id);
        const entry = historyEntry({
            role: "tool",
            text: stringifyValue(row.content),
            line,
            timestamp: asText(row.timestamp) || undefined,
            tool: tools.names.get(id),
            toolEvent: "result",
            paths: tools.paths.get(id),
        });

        return entry ? [entry] : [];
    }

    if (row.type === "reasoning") {
        const timestamp = asText(row.timestamp) || undefined;

        return textBlocks(row.summary)
            .map((text) => historyEntry({ role: "thinking", text, line, timestamp }))
            .filter((entry): entry is NativeHistoryEntry => entry !== undefined);
    }

    if (row.type !== "user" && row.type !== "assistant") {
        return [];
    }
    const role = row.type;
    const timestamp = asText(row.timestamp) || undefined;
    const content = row.content;
    const toolCalls = grokToolCallEntries(row, line, tools);

    if (typeof content === "string") {
        const texts = role === "user" ? extractGrokUserQueriesFromRecord(row) : [content];

        return [
            ...texts
                .map((text) => historyEntry({ role, text, line, timestamp }))
                .filter((entry): entry is NativeHistoryEntry => entry !== undefined),
            ...toolCalls,
        ];
    }
    if (!Array.isArray(content)) {
        return toolCalls;
    }

    const entries: NativeHistoryEntry[] = [...toolCalls];
    for (const value of content) {
        const block = asRecord(value);
        const type = asText(block.type);
        if (type === "tool_use") {
            const id = asText(block.id);
            const name = asText(block.name);
            const inputText =
                flattenToolInput({ input: block.input, fieldLimit: 2_000, totalLimit: 8_000 }) || undefined;
            const paths = inputPaths(block.input);
            tools.names.set(id, name);
            tools.paths.set(id, paths);
            const entry = historyEntry({
                role: "tool",
                text: stringifyValue(block.input),
                searchText: inputText,
                inputText,
                line,
                timestamp,
                tool: name,
                toolEvent: "call",
                paths,
                callId: id,
            });
            if (entry) {
                entries.push(entry);
            }
            continue;
        }
        if (type === "tool_result") {
            const id = asText(block.tool_use_id);
            const entry = historyEntry({
                role: "tool",
                text: stringifyValue(block.content),
                line,
                timestamp,
                tool: tools.names.get(id),
                toolEvent: "result",
                paths: tools.paths.get(id),
            });
            if (entry) {
                entries.push(entry);
            }
            continue;
        }
        if (type === "thinking" || type === "reasoning_text" || type === "summary_text") {
            const entry = historyEntry({
                role: "thinking",
                text: asText(block.thinking ?? block.text),
                line,
                timestamp,
            });
            if (entry) {
                entries.push(entry);
            }
            continue;
        }
        const texts =
            role === "user"
                ? extractGrokUserQueriesFromRecord({ type: "user", content: [value] })
                : textBlocks([value])
                      .map((text) => text.trim())
                      .filter(Boolean);
        for (const text of texts) {
            const entry = historyEntry({ role, text, line, timestamp });
            if (entry) {
                entries.push(entry);
            }
        }
    }
    return entries;
}

export async function* scanGrokRecords(
    source: NativeSessionSource<"grok">,
    options: HistoryReadOptions = {}
): AsyncGenerator<HistorySourceRecord> {
    const path = preferredChatPath(source);
    if (!path) {
        issue(source.filePath, "Chat source unavailable", options);
        return;
    }
    const tools: ToolContext = { names: new Map(), paths: new Map() };
    for await (const parsed of iterateChatRows(path, options)) {
        yield {
            position: parsed.position,
            locator: `jsonl:${parsed.physicalLine}`,
            ...grokRecordContext(parsed.row),
            entries: recordEntries(parsed.row, parsed.physicalLine, tools),
            original: parsed.original,
        };
    }
}
export async function readGrokRecords(
    source: NativeSessionSource<"grok">,
    options: HistoryReadOptions & { locators: string[] }
): Promise<HistoryRecordRead> {
    const requested = new Set(options.locators);
    const found = new Set<string>();
    const records: HistorySourceRecord[] = [];
    const issues: NativeSourceIssue[] = [];
    for await (const record of scanGrokRecords(source, {
        ...options,
        onIssue: (value) => {
            issues.push(value);
            options.onIssue?.(value);
        },
    })) {
        if (requested.has(record.locator)) {
            found.add(record.locator);
            records.push(record);
        }
    }
    for (const locator of requested) {
        if (found.has(locator)) {
            continue;
        }
        issue(source.filePath, `Record locator not found: ${locator.split(":", 1)[0] || "unknown"}`, options, issues);
    }
    return { records, issues, complete: issues.length === 0 };
}

async function* iterateChatRows(
    path: string,
    options: HistoryReadOptions = {},
    issues?: NativeSourceIssue[]
): AsyncGenerator<ParsedGrokRow> {
    for await (const record of scanJsonlRecords({
        path,
        signal: options.signal,
        onIssue: (value) => {
            const message =
                value.message === "Source missing"
                    ? "Chat source missing"
                    : value.message === "Source read failed"
                      ? "Chat source read failed"
                      : value.message;
            issue(path, message, options, issues);
        },
    })) {
        yield {
            physicalLine: record.line,
            position: record.position,
            original: record.original,
            row: asRecord(record.value),
        };
    }
}

async function readSummary(
    source: NativeSessionSource<"grok">,
    options: HistoryReadOptions,
    issues: NativeSourceIssue[]
): Promise<GrokSummary> {
    const path = summaryPath(source);
    if (!path) {
        return {
            nativeId: null,
            cwd: null,
            title: null,
            summary: null,
            createdAt: null,
            updatedAt: null,
            lastActiveAt: null,
            sessionKind: null,
        };
    }
    let row: JsonRecord;
    try {
        row = asRecord(SafeJSON.parse(await Bun.file(path).text(), { strict: true }) as JsonValue);
    } catch {
        issue(path, "Summary metadata read failed", options, issues);
        return {
            nativeId: null,
            cwd: null,
            title: null,
            summary: null,
            createdAt: null,
            updatedAt: null,
            lastActiveAt: null,
            sessionKind: null,
        };
    }
    const info = asRecord(row.info);
    return {
        nativeId: asText(info.id) || null,
        cwd: asText(info.cwd) || null,
        title: grokSessionTitleOf(row),
        summary: grokSummaryOf(row),
        createdAt: validTimestamp(asText(row.created_at)),
        updatedAt: validTimestamp(asText(row.updated_at)),
        lastActiveAt: validTimestamp(asText(row.last_active_at)),
        sessionKind: asText(row.session_kind) || null,
    };
}

/**
 * Files a Grok session writes only when a model turn runs. Measured on 2026-10-10 over 48 sessions
 * with real turns: `last_active_at` was at most 3 ms later than the newer of the two.
 */
const GROK_TURN_FILES = ["updates.jsonl", "events.jsonl"];
/** A stamp this far past the last turn write is housekeeping, not a turn. */
const HOUSEKEEPING_SLACK_MS = 60_000;

/** Newest write of the turn files beside `chatPath`, or null when there are none. Two stats. */
async function lastTurnWriteMs(chatPath: string): Promise<number | null> {
    const directory = dirname(chatPath);
    const stamps = await Promise.all(
        GROK_TURN_FILES.map(async (name) => {
            const path = join(directory, name);
            try {
                return (await stat(path)).mtimeMs;
            } catch (err) {
                logger.debug({ err, path }, "[grok] turn file unreadable; the summary stamp stands");
                return null;
            }
        })
    );
    const known = stamps.filter((stamp): stamp is number => stamp !== null);
    return known.length > 0 ? Math.max(...known) : null;
}

/**
 * Grok also moves `last_active_at` with no turn: an open CLI appends `system_reminder` records
 * (skill and MCP announcements) to every idle session of the folder it runs in and stamps each one
 * active. On 2026-10-10 that put five idle sessions back on a warm prompt-cache clock, 80 minutes
 * to 29 hours after their last turn, and the monitor counted each one down to "Session went
 * cold". The turn files do not move for those records, so they bound the stamp.
 */
function capAtLastTurn(lastTimestamp: string | null, turnWriteMs: number | null): string | null {
    if (lastTimestamp === null || turnWriteMs === null) {
        return lastTimestamp;
    }

    if (Date.parse(lastTimestamp) - turnWriteMs <= HOUSEKEEPING_SLACK_MS) {
        return lastTimestamp;
    }

    return new Date(turnWriteMs).toISOString();
}

function pushBounded(fields: BoundedMetadataField[], field: BoundedMetadataField, condition: boolean): void {
    if (condition && !fields.includes(field)) {
        fields.push(field);
    }
}

/** One grok session's metadata, timed as `metadata.grok`. */
export async function readGrokMetadata(
    source: NativeSessionSource<"grok">,
    options: HistoryReadOptions = {}
): Promise<HistoryMetadataRead> {
    return profiler.scope("agent-sessions").measureAsync(
        "metadata.grok",
        () => readGrokMetadataUncounted(source, options),
        () => ({
            session: basename(dirname(source.filePath)),
        })
    );
}

async function readGrokMetadataUncounted(
    source: NativeSessionSource<"grok">,
    options: HistoryReadOptions = {}
): Promise<HistoryMetadataRead> {
    const issues: NativeSourceIssue[] = [];
    const chatPath = preferredChatPath(source);
    if (!chatPath) {
        issue(source.filePath, "Chat source unavailable", options, issues);
        return { metadata: null, issues, complete: false };
    }

    let chatStat: Awaited<ReturnType<typeof stat>>;
    try {
        chatStat = await stat(chatPath);
    } catch (error) {
        const missing = error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
        issue(chatPath, missing ? "Chat source missing" : "Chat source read failed", options, issues);
        return { metadata: null, issues, complete: false };
    }

    const summary = await readSummary(source, options, issues);
    let validRecords = 0;
    let firstPrompt: string | null = null;
    let firstTimestamp = summary.createdAt;
    // Only the summary's stamp is capped: Grok moves `last_active_at` with no turn. A chat row's own timestamp is the
    // activity itself, so the rows below raise the capped stamp and are never capped.
    let lastTimestamp = capAtLastTurn(
        summary.lastActiveAt ?? summary.updatedAt ?? summary.createdAt,
        await lastTurnWriteMs(chatPath)
    );
    const userParts: string[] = [];
    let userCharacters = 0;
    let userBounded = false;

    for await (const parsed of iterateChatRows(chatPath, options, issues)) {
        validRecords++;
        const timestamp = validTimestamp(asText(parsed.row.timestamp));
        if (timestamp) {
            firstTimestamp = earlierTimestamp(firstTimestamp, timestamp);
            lastTimestamp = laterTimestamp(lastTimestamp, timestamp);
        }
        for (const text of extractGrokUserQueriesFromRecord(parsed.row)) {
            firstPrompt ??= text;
            if (userCharacters >= HISTORY_METADATA_LIMITS.allUserTextCollectedChars) {
                userBounded = true;
                continue;
            }
            const remaining = HISTORY_METADATA_LIMITS.allUserTextCollectedChars - userCharacters;
            userParts.push(text.slice(0, remaining));
            userCharacters += text.length;
            userBounded ||= text.length > remaining;
        }
    }

    if (validRecords === 0 && issues.length > 0) {
        return { metadata: null, issues, complete: false };
    }

    const nativeId = summary.nativeId ?? layoutNativeId(chatPath);
    const cwd = summary.cwd ?? decodeLayoutCwd(chatPath);
    const rawTitle = summary.title ?? firstPrompt?.split("\n")[0] ?? null;
    const title = boundHistoryText({
        value: rawTitle,
        limitBytes: options.fullSummaryFields ? Infinity : HISTORY_METADATA_LIMITS.customTitleBytes,
    });
    const summaryText = boundHistoryText({
        value: summary.summary,
        limitBytes: options.fullSummaryFields ? Infinity : HISTORY_METADATA_LIMITS.summaryBytes,
    });
    const prompt = boundHistoryText({
        value: firstPrompt,
        limitBytes: options.fullSummaryFields ? Infinity : HISTORY_METADATA_LIMITS.firstPromptBytes,
    });
    const boundedFields: BoundedMetadataField[] =
        issues.length > 0
            ? ["customTitle", "summary", "firstPrompt", "allUserText", "firstTimestamp", "lastTimestamp"]
            : [];
    pushBounded(boundedFields, "customTitle", title.bounded);
    pushBounded(boundedFields, "summary", summaryText.bounded);
    pushBounded(boundedFields, "firstPrompt", prompt.bounded);
    pushBounded(boundedFields, "allUserText", userBounded);
    pushBounded(boundedFields, "firstTimestamp", firstTimestamp === null);
    pushBounded(boundedFields, "lastTimestamp", lastTimestamp === null);
    const storageTruncatedFields: BoundedMetadataField[] = [];
    pushBounded(storageTruncatedFields, "customTitle", title.bounded);
    pushBounded(storageTruncatedFields, "summary", summaryText.bounded);
    pushBounded(storageTruncatedFields, "firstPrompt", prompt.bounded);

    return {
        metadata: {
            filePath: source.filePath,
            sessionId: nativeId,
            customTitle: title.value,
            summary: summaryText.value,
            firstPrompt: prompt.value,
            gitBranch: null,
            project: cwd?.split(/[\\/]/).filter(Boolean).pop() ?? null,
            cwd,
            mtime: chatStat.mtimeMs,
            firstTimestamp,
            isSubagent:
                source.root.includes("worker") ||
                summary.sessionKind === "subagent" ||
                source.metadata?.isSubagent === true,
            allUserText: userParts.length > 0 ? userParts.join(" ") : null,
            sourceHome: source.sourceHome,
            nativeId,
            root: source.root,
            lastTimestamp: lastTimestamp ?? undefined,
            archived: false,
            resumeMode: "native",
            boundedFields,
            storageTruncatedFields,
        },
        issues,
        complete: !issues.some(blocksMetadata),
    };
}

export type GrokHistoryOperations = HistoryOperations<"grok">;

/**
 * The chat history JSONL from an offset to its end. Its rows carry no id, so a row's key is `@<byte offset>`; a
 * session without a chat file reads as nothing, with an issue.
 */
async function readGrokForward(source: NativeSessionSource<"grok">, options: ReadForwardOptions): Promise<ForwardRead> {
    const chat = preferredChatPath(source);

    if (!chat) {
        return {
            rows: [],
            file: null,
            endOffset: 0,
            issues: [{ path: source.filePath, message: "Chat source missing" }],
        };
    }

    const tools: ToolContext = { names: new Map(), paths: new Map() };

    return readJsonlForward({
        ...options,
        path: chat,
        rowKey: (_row, position) => `@${position}`,
        rowEntries: (row, line) => recordEntries(asRecord(row), line, tools),
    });
}

/**
 * The chat history JSONL from its end. Its rows carry no timestamps, so a caller bounds the walk by content (a
 * decision's ask), never by time; a session without a chat file reads as nothing, with an issue.
 */
async function readGrokBackward(
    source: NativeSessionSource<"grok">,
    options: ReadBackwardOptions
): Promise<BackwardRead> {
    const chat = preferredChatPath(source);

    if (!chat) {
        return { entries: [], found: false, issues: [{ path: source.filePath, message: "Chat source missing" }] };
    }

    const tools: ToolContext = { names: new Map(), paths: new Map() };

    return readJsonlBackward({
        ...options,
        path: chat,
        rowEntries: (row, line) => recordEntries(asRecord(row), line, tools),
    });
}

async function readGrokTurnBoundary(
    source: NativeSessionSource<"grok">,
    options: Omit<ReadBackwardOptions, "until">
): Promise<TurnBoundary | null> {
    const chat = preferredChatPath(source);

    if (!chat) {
        logger.warn({ path: source.filePath }, "Turn boundary unavailable: chat source missing");
        return null;
    }

    // Grok has no prompt timestamps. The shared reader retains the prompt's byte offset as its turn key.
    const tools: ToolContext = { names: new Map(), paths: new Map() };
    return readJsonlTurnBoundary({
        ...options,
        path: chat,
        rowEntries: (row, line) => recordEntries(asRecord(row), line, tools),
    });
}

/** A Grok update row names its message and turn, and a `tool_call` update its tool call id. */
function grokRowAnchors(): RowAnchorWalk {
    return (row) => {
        const update = anchorRecord(anchorRecord(row.params).update);
        return {
            messageIds: anchorStrings([update.messageId]),
            toolCallIds: update.sessionUpdate === "tool_call" ? anchorStrings([update.toolCallId]) : [],
            turnIds: anchorStrings([update.turnId]),
        };
    };
}

export function createGrokHistoryOperations(): GrokHistoryOperations {
    return {
        // 5: `lastTimestamp` is capped at the last turn-file write. The bump makes every indexed session read once
        // more; an unchanged file is otherwise never read again and kept the old, too-recent activity time.
        // 6: only the summary stamp is capped; a chat row's timestamp raises the result uncapped.
        // 7: the first prompt skips T3 Code's notices and keeps a task delegated through T3 without T3's label, so a
        // session's title is read again under that filter.
        parserVersion: "7",
        readMetadata: readGrokMetadata,
        scan: scanGrokRecords,
        readRecords: readGrokRecords,
        readBackward: readGrokBackward,
        readTurnBoundary: readGrokTurnBoundary,
        readForward: readGrokForward,
        // Grok's chat history stays in one folder for the life of the session; it writes no successor pointer.
        continuedIn: async () => undefined,
        // Grok's chat history rows name no model: the session's model is `summary.json` `current_model_id`.
        currentModel: grokCurrentModel,
        lastPrompt: grokLastPrompt,
        readToolCalls: grokToolCalls,
        scanInsights: null,
        rowAnchors: grokRowAnchors,
    };
}
