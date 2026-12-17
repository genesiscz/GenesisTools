import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { sep } from "node:path";
import { flattenToolInput } from "@genesiscz/utils/agent-sessions/native-content";
import { readJsonlBackward, readJsonlTurnBoundary } from "@genesiscz/utils/agent-sessions/read-backward";
import { readJsonlForward } from "@genesiscz/utils/agent-sessions/read-forward";
import type { JsonRecord, JsonValue } from "@genesiscz/utils/agent-sessions/source-scan";
import { asRecord, blocksMetadata, scanJsonlRecords } from "@genesiscz/utils/agent-sessions/source-scan";
import { ownSessionText } from "@genesiscz/utils/agent-sessions/user-text";
import { nonEmptyLines } from "@genesiscz/utils/ai/transcripts/native-scan";
import { isRecord } from "@genesiscz/utils/ai/usage/transcripts/parse-helpers";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { foldJsonlResumable } from "../jsonl-fold";
import { boundHistoryText, HISTORY_METADATA_LIMITS } from "../metadata";
import type {
    BackwardRead,
    BoundedMetadataField,
    ForwardRead,
    HistoryMetadataRead,
    HistoryOperations,
    HistoryReadOptions,
    HistoryRecordRead,
    HistorySourceRecord,
    NativeHistoryEntry,
    NativeSessionSource,
    NativeSourceIssue,
    ReadBackwardOptions,
    ReadForwardOptions,
    RowAnchorIds,
    RowAnchorWalk,
    SpawnLink,
    TurnBoundary,
} from "../types";
import { codexCurrentModel, codexModelOfRow } from "./codex-model";
import {
    type CodexProjectionIndex,
    type ProjectionFingerprintPart,
    projectionFileState,
    sqliteColumns,
} from "./codex-projection";
import { codexLastPrompt } from "./codex-prompt";
import { codexToolCalls } from "./codex-tool-calls";
import { anchorRecord, anchorStrings, historyEntryBuilder, type ToolContext } from "./history-entry";

export { type CodexProjectionIndex, codexProjectionCachePath, readCodexProjectionIndex } from "./codex-projection";

interface ParsedCodexRow {
    physicalLine: number;
    position: number;
    original: string;
    row: JsonRecord;
}

interface CodexHeader {
    nativeId: string;
    parentNativeId?: string;
    cwd: string | null;
    gitBranch: string | null;
    historyMode: string;
    isSubagent: boolean;
    timestamp: string | null;
}

interface NativeStateMetadata {
    title: string | null;
    summary: string | null;
    cwd: string | null;
    archived?: boolean;
}

function asText(value: JsonValue | undefined): string {
    return typeof value === "string" ? value : "";
}

function sourceIssue(source: NativeSessionSource<"codex">, message: string): NativeSourceIssue {
    return { path: source.filePath, message };
}

function reportIssue(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions,
    issues: NativeSourceIssue[] | undefined,
    message: string
): void {
    const issue = sourceIssue(source, message);
    issues?.push(issue);
    options.onIssue?.(issue);
}

/**
 * Codex wrote a bare `{id, timestamp, instructions}` opening record before it introduced the
 * `session_meta` wrapper. Every row of the current format carries `type`, so requiring its
 * absence keeps this from claiming an ordinary record. Four rollouts here still use it, and
 * without this they were reported as "Native session header missing" on every codex search.
 */
function legacyFlatHeader(row: JsonRecord): CodexHeader | undefined {
    const nativeId = asText(row.id);

    if ("type" in row || !nativeId || !("timestamp" in row) || !("instructions" in row)) {
        return;
    }

    return {
        nativeId,
        cwd: null,
        gitBranch: null,
        historyMode: "legacy",
        isSubagent: false,
        timestamp: asText(row.timestamp) || null,
    };
}

export type { CodexHeader };

/**
 * The single place that decides whether a row is a Codex session header. Discovery used to carry
 * its own copy that only accepted `session_meta`, so a pre-2026 rollout was reported as
 * "Native session header missing" AND its whole root was marked incomplete, which is the same
 * shape of defect that stopped pruning and froze statistics on the Claude side.
 */
export function parseCodexHeaderRow(row: JsonRecord): CodexHeader | undefined {
    return firstHeader(row);
}

function firstHeader(row: JsonRecord): CodexHeader | undefined {
    if (row.type !== "session_meta") {
        return legacyFlatHeader(row);
    }
    const payload = asRecord(row.payload);
    // `id` before `session_id`, and the order is not cosmetic. On a forked or resumed rollout
    // `session_id` names the PARENT conversation while `id` names this file, so reading
    // `session_id` first collapses every fork of one thread onto a single native id. Real corpus:
    // 69 rollouts across two profile homes read as 18 sessions that way, one owning 27 files,
    // which looks exactly like a violation of session_metadata's UNIQUE(provider, native_id,
    // source_home). The parent is preserved below as `parentNativeId` instead.
    const nativeId = asText(payload.id ?? payload.session_id);
    if (!nativeId) {
        return;
    }
    const parent = asText(payload.session_id);
    return {
        nativeId,
        ...(parent && parent !== nativeId ? { parentNativeId: parent } : {}),
        cwd: asText(payload.cwd) || null,
        gitBranch: asText(asRecord(payload.git).branch) || null,
        historyMode: asText(payload.history_mode) || "legacy",
        isSubagent: Boolean(asRecord(payload.source).subagent),
        timestamp: asText(row.timestamp ?? payload.timestamp) || null,
    };
}

/**
 * The spawn link of a Codex `session_meta` payload, or null for a thread nobody spawned. A sub-agent's header names
 * its spawner in `source.subagent.thread_spawn`; some Codex releases also copy the fields to the payload's top level
 * and mark it with `thread_source: "subagent"`, so either shape counts. The one parse of these fields: the reader's
 * `readSpawnLink` and the usage context (`codex-usage-context.ts`) both call it.
 */
export function codexSpawnLink(payload: Readonly<Record<string, unknown>>): SpawnLink | null {
    const subagent = isRecord(payload.source) ? payload.source.subagent : undefined;
    // A spawned agent's `subagent` is an object; a bare string value names no spawn.
    const spawned = isRecord(subagent);
    const spawn: Record<string, unknown> = spawned && isRecord(subagent.thread_spawn) ? subagent.thread_spawn : {};
    const isSubagent = spawned || payload.thread_source === "subagent";
    const pick = (key: string): string | undefined => {
        const value = spawn[key] ?? payload[key];
        return typeof value === "string" && value ? value : undefined;
    };
    const parentSessionId = pick("parent_thread_id");

    if (!isSubagent || !parentSessionId) {
        return null;
    }

    const depth = spawn.depth ?? payload.depth;
    const role = pick("agent_role");
    const nickname = pick("agent_nickname");
    const agentPath = pick("agent_path");

    return {
        parentSessionId,
        ...(typeof depth === "number" ? { depth } : {}),
        ...(role ? { role } : {}),
        ...(nickname ? { nickname } : {}),
        ...(agentPath ? { agentPath } : {}),
    };
}

/** `NativeSessionReader.readSpawnLink` for Codex: the spawn link of the rollout's first record, its header. */
export async function readCodexSpawnLink(source: NativeSessionSource<"codex">): Promise<SpawnLink | null> {
    for await (const parsed of iterateLegacyRows(source)) {
        return parsed.row.type === "session_meta" ? codexSpawnLink(asRecord(parsed.row.payload)) : null;
    }

    return null;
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
        if (typeof block.text === "string") {
            texts.push(block.text);
        }
    }
    return texts;
}

function userMessage(row: JsonRecord): string {
    if (row.type !== "response_item") {
        return "";
    }
    const payload = asRecord(row.payload);
    if (payload.type !== "message" || payload.role !== "user") {
        return "";
    }
    return textBlocks(payload.content).join("\n");
}
function stringifyValue(value: JsonValue | undefined): string {
    return typeof value === "string" ? value : value === undefined ? "" : SafeJSON.stringify(value, { strict: true });
}

function toolInput(value: JsonValue | undefined): JsonValue | undefined {
    if (typeof value !== "string") {
        return value;
    }
    try {
        return SafeJSON.parse(value, { strict: true }) as JsonValue;
    } catch {
        return value;
    }
}

function toolPaths(value: JsonValue | undefined): string[] {
    const input = toolInput(value);
    const paths: string[] = [];
    function collect(candidate: JsonValue | undefined): void {
        if (Array.isArray(candidate)) {
            for (const child of candidate) {
                collect(child);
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
                collect(child);
            }
        }
    }
    collect(input);
    const command = stringifyValue(input);
    paths.push(
        ...(command.match(
            /(?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+|\b[\w-]+\.(?:tsx?|jsx?|json|py|php|rs|go|md|sql|ya?ml|toml)\b/g
        ) ?? [])
    );
    return [...new Set(paths)];
}

function commitHashes(text: string): string[] {
    if (!/git (?:show|commit)|committed|Commit:/i.test(text)) {
        return [];
    }
    return [...new Set((text.match(/\b[a-f0-9]{7,40}\b/gi) ?? []).filter((value) => !/^(.)\1+$/.test(value)))];
}

const entry = historyEntryBuilder(commitHashes);

function contentEntries(options: {
    content: JsonValue | undefined;
    role: "user" | "assistant";
    line: number;
    timestamp?: string;
}): NativeHistoryEntry[] {
    const results: NativeHistoryEntry[] = [];
    for (const text of textBlocks(options.content)) {
        const value = entry({ role: options.role, text, line: options.line, timestamp: options.timestamp });
        if (value) {
            results.push(value);
        }
    }
    return results;
}

function legacyRecordContext(row: JsonRecord): Pick<HistorySourceRecord, "timestamp" | "role" | "metadataChanges"> {
    const payload = asRecord(row.payload);
    const timestamp = asText(row.timestamp ?? payload.timestamp) || undefined;
    let role: NativeHistoryEntry["role"] | undefined;
    if (row.type === "response_item") {
        if (payload.type === "message") {
            role = payload.role === "user" ? "user" : "assistant";
        } else if (payload.type === "reasoning") {
            role = "thinking";
        } else if (
            payload.type === "function_call" ||
            payload.type === "custom_tool_call" ||
            payload.type === "function_call_output" ||
            payload.type === "custom_tool_call_output"
        ) {
            role = "tool";
        }
    } else if (row.type === "session_meta") {
        role = "system";
    }
    // Metadata was resolved from the first native header plus current state sidecars.
    // Replaying inherited headers here would overwrite the child's identity and cwd.
    return {
        ...(timestamp ? { timestamp } : {}),
        ...(role ? { role } : {}),
    };
}

function projectionRecordContext(item: JsonRecord, createdAt: number): Pick<HistorySourceRecord, "timestamp" | "role"> {
    const timestamp = Number.isFinite(createdAt) ? new Date(createdAt).toISOString() : undefined;
    const type = asText(item.type);
    const role = projectionEntriesRole(type);
    return { ...(timestamp ? { timestamp } : {}), ...(role ? { role } : {}) };
}

function projectionEntriesRole(type: string): NativeHistoryEntry["role"] | undefined {
    if (type === "userMessage") {
        return "user";
    }
    if (type === "agentMessage" || type === "plan") {
        return "assistant";
    }
    if (type === "reasoning") {
        return "thinking";
    }
    if (
        [
            "commandExecution",
            "fileChange",
            "mcpToolCall",
            "dynamicToolCall",
            "functionCallOutput",
            "webSearch",
            "collabAgentToolCall",
        ].includes(type)
    ) {
        return "tool";
    }
    if (
        [
            "hookPrompt",
            "subAgentActivity",
            "imageView",
            "sleep",
            "imageGeneration",
            "enteredReviewMode",
            "exitedReviewMode",
            "contextCompaction",
        ].includes(type)
    ) {
        return "system";
    }
}

function legacyEntries(row: JsonRecord, line: number, tools: ToolContext): NativeHistoryEntry[] {
    if (row.type !== "response_item") {
        return [];
    }
    const payload = asRecord(row.payload);
    const timestamp = asText(row.timestamp ?? payload.timestamp) || undefined;
    if (payload.type === "message") {
        return contentEntries({
            content: payload.content,
            role: payload.role === "user" ? "user" : "assistant",
            line,
            timestamp,
        });
    }
    if (payload.type === "reasoning") {
        const results: NativeHistoryEntry[] = [];
        for (const text of textBlocks(payload.summary ?? payload.content)) {
            const value = entry({ role: "thinking", text, line, timestamp });
            if (value) {
                results.push(value);
            }
        }
        return results;
    }
    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const name = asText(payload.name);
        const id = asText(payload.call_id);
        const input = payload.arguments ?? payload.input;
        const paths = toolPaths(input);
        tools.names.set(id, name);
        tools.paths.set(id, paths);
        const text = stringifyValue(input);
        const inputText =
            flattenToolInput({ input: toolInput(input), fieldLimit: 2_000, totalLimit: 8_000 }) || undefined;
        const value = entry({
            role: "tool",
            text,
            searchText: inputText,
            inputText,
            line,
            timestamp,
            tool: name,
            toolEvent: "call",
            paths,
            callId: id,
        });
        return value ? [value] : [];
    }
    if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
        const id = asText(payload.call_id);
        const value = entry({
            role: "tool",
            text: stringifyValue(payload.output),
            line,
            timestamp,
            tool: tools.names.get(id),
            toolEvent: "result",
            paths: tools.paths.get(id),
        });
        return value ? [value] : [];
    }
    return [];
}

interface ProjectionRow {
    rollout_ordinal: number;
    created_at_ms: number;
    item_json: string;
    updated_at_ordinal?: number;
}

async function readAuthoritativeHeader(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions
): Promise<CodexHeader | undefined> {
    for await (const parsed of iterateLegacyRows(source, options)) {
        const header = firstHeader(parsed.row);
        if (header) {
            return header;
        }
    }
}

function projectionEntries(
    source: NativeSessionSource<"codex">,
    item: JsonRecord,
    ordinal: number,
    createdAt: number
): NativeHistoryEntry[] {
    const timestamp = Number.isFinite(createdAt) ? new Date(createdAt).toISOString() : undefined;
    const type = asText(item.type);
    if (type === "userMessage") {
        return contentEntries({ content: item.content, role: "user", line: ordinal, timestamp });
    }
    if (type === "agentMessage" || type === "plan") {
        const value = entry({ role: "assistant", text: asText(item.text), line: ordinal, timestamp });
        return value ? [value] : [];
    }
    if (type === "reasoning") {
        const value = entry({
            role: "thinking",
            text: [...textBlocks(item.summary), ...textBlocks(item.content)].join("\n"),
            line: ordinal,
            timestamp,
        });
        return value ? [value] : [];
    }
    if (type === "commandExecution") {
        const text = [asText(item.command), asText(item.aggregatedOutput)].filter(Boolean).join("\n");
        const value = entry({
            role: "tool",
            text,
            line: ordinal,
            timestamp,
            tool: "exec_command",
            toolEvent: "call",
            inputText: asText(item.command) || undefined,
            paths: toolPaths(item.command),
        });
        return value ? [value] : [];
    }
    if (type === "fileChange") {
        const value = entry({
            role: "tool",
            text: stringifyValue(item.changes),
            line: ordinal,
            timestamp,
            tool: "apply_patch",
            toolEvent: "call",
            inputText: flattenToolInput({ input: item.changes }) || undefined,
            paths: toolPaths(item.changes),
        });
        return value ? [value] : [];
    }
    if (type === "mcpToolCall" || type === "dynamicToolCall") {
        const value = entry({
            role: "tool",
            text: [
                stringifyValue(item.arguments),
                stringifyValue(item.result ?? item.contentItems),
                stringifyValue(item.error),
            ]
                .filter(Boolean)
                .join("\n"),
            line: ordinal,
            timestamp,
            tool: asText(item.tool),
            toolEvent: "call",
            inputText: flattenToolInput({ input: item.arguments }) || undefined,
            paths: toolPaths(item.arguments),
        });
        return value ? [value] : [];
    }
    if (type === "functionCallOutput") {
        const value = entry({
            role: "tool",
            text: stringifyValue(item.output),
            line: ordinal,
            timestamp,
            tool: asText(item.name),
            toolEvent: "result",
        });
        return value ? [value] : [];
    }
    if (type === "webSearch") {
        const value = entry({
            role: "tool",
            text: stringifyValue(item.action),
            line: ordinal,
            timestamp,
            tool: "web_search",
            toolEvent: "call",
            inputText: flattenToolInput({ input: item.action }) || undefined,
        });
        return value ? [value] : [];
    }
    if (type === "collabAgentToolCall") {
        const value = entry({
            role: "tool",
            text: [asText(item.prompt), stringifyValue(item.agentsStates)].filter(Boolean).join("\n"),
            line: ordinal,
            timestamp,
            tool: asText(item.tool),
            toolEvent: "call",
            inputText: asText(item.prompt) || undefined,
        });
        return value ? [value] : [];
    }
    if (
        [
            "hookPrompt",
            "subAgentActivity",
            "imageView",
            "sleep",
            "imageGeneration",
            "enteredReviewMode",
            "exitedReviewMode",
            "contextCompaction",
        ].includes(type)
    ) {
        const value = entry({
            role: "system",
            text: SafeJSON.stringify(item, { strict: true }),
            line: ordinal,
            timestamp,
        });
        return value ? [value] : [];
    }
    // Not an issue: an item kind this build does not know yet is forward compatibility, not
    // corruption. Reporting it marked the read incomplete, and `complete: issues.length === 0`
    // then dropped the whole conversation from search results.
    logger.debug({ path: source.filePath, ordinal, type }, "Unsupported paginated Codex item kind");
    return [];
}

export async function readCodexProjectionFingerprint(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions & { nativeId?: string; projection?: CodexProjectionIndex } = {}
): Promise<string | undefined> {
    const nativeId = options.nativeId ?? (await readAuthoritativeHeader(source, options))?.nativeId;
    if (!nativeId) {
        reportIssue(source, options, undefined, "Native session header missing");
        return;
    }
    if (options.projection) {
        const indexed = options.projection.get(nativeId);
        return indexed && indexed.length > 0 ? SafeJSON.stringify(indexed, { strict: true }) : undefined;
    }
    const parts: ProjectionFingerprintPart[] = [];
    const paths = source.metadataPaths.filter((path) => /thread_history(?:_\d+)?\.sqlite$/.test(path));
    for (const [databaseIndex, path] of paths.entries()) {
        let database: Database | undefined;
        try {
            options.signal?.throwIfAborted();
            database = new Database(path, { readonly: true });
            const columns = sqliteColumns(database, "thread_items");
            if (
                !columns.includes("thread_id") ||
                !columns.includes("rollout_ordinal") ||
                !columns.includes("item_json")
            ) {
                continue;
            }
            if (columns.includes("updated_at_ordinal")) {
                const row = database
                    .query(
                        "SELECT count(*) AS count, coalesce(max(rollout_ordinal), 0) AS ordinal, coalesce(max(updated_at_ordinal), 0) AS revision FROM thread_items WHERE thread_id = ?"
                    )
                    .get(nativeId) as { count: number; ordinal: number; revision: number };
                if (row.count > 0) {
                    parts.push({ database: databaseIndex, ...row });
                }
                continue;
            }
            const hash = createHash("sha256");
            let count = 0;
            let ordinal = 0;
            for (const row of database
                .query(
                    "SELECT rollout_ordinal, item_json FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal"
                )
                .iterate(nativeId) as Iterable<{ rollout_ordinal: number; item_json: string }>) {
                count++;
                ordinal = Math.max(ordinal, row.rollout_ordinal);
                hash.update(`${row.rollout_ordinal}:${row.item_json}\n`);
            }
            if (count > 0) {
                parts.push({ database: databaseIndex, count, ordinal, contentHash: hash.digest("hex") });
            }
        } catch (error) {
            logger.warn({ error, path }, "[codex] projection fingerprint read failed");
            reportIssue(source, options, undefined, "Projection fingerprint read failed");
        } finally {
            database?.close();
        }
    }
    return parts.length > 0 ? SafeJSON.stringify(parts, { strict: true }) : undefined;
}

/**
 * The one ADVISORY issue this reader raises: the thread is in no `thread_history*.sqlite`, so
 * the rollout was read instead. It is still reported — `history index status` should name it, and
 * for a forked rollout the first prompt it yields may be the parent's — but it must not make the
 * READ incomplete, because `sync.ts` DISCARDS the metadata of an incomplete read (`!read.complete
 * -> return null`). On this machine that was 144 issues and 88 codex sessions indexed with no
 * first prompt at all. Same reasoning as the unsupported-item-kind note above.
 */
/** One thread's paginated projection folded up to `ordinal`: what the metadata read takes from its rows. */
interface ProjectionFold {
    identity?: string;
    generation?: string;
    revision?: number;
    revisionIndex?: string;
    schemaVersion?: number;
    rows: number;
    ordinal: number;
    firstTimestamp: string | null;
    lastTimestamp: string | null;
    malformed: number;
    firstPrompt: string | null;
    parts: string[];
    characters: number;
    bounded: boolean;
}

/**
 * Folds kept in this process, by projection path and thread. An active thread's rows only grow (one per rollout
 * item, by `rollout_ordinal`), and a long one is thousands of rows: 8,688 rows and 29 MB of JSON took 55 ms CPU to
 * parse again on every metadata read (2026-10-08). A kept fold reads only the rows past its ordinal, and is used
 * only while the prefix count and native revision agree. Older schemas without revisions reuse only an unchanged
 * database/WAL generation; a changed one folds from the start. A replaced database always starts over.
 */
const projectionFolds = new Map<string, ProjectionFold>();
const PROJECTION_FOLDS_KEPT = 32;

function foldProjection(args: {
    database: Database;
    path: string;
    threadId: string;
    hasCreatedAt: boolean;
    hasRevision: boolean;
    signal?: AbortSignal;
}): ProjectionFold {
    const key = `${args.path}\0${args.threadId}`;
    const state = projectionFileState(args.path);
    const kept = projectionFolds.get(key);
    const schema = args.database.query("PRAGMA schema_version").get() as { schema_version: number };
    const schemaVersion = schema.schema_version;
    const revisionIndex =
        args.hasRevision && kept?.identity === state?.identity && kept?.schemaVersion === schemaVersion
            ? kept.revisionIndex
            : args.hasRevision
              ? (
                    args.database.query("PRAGMA index_list(thread_items)").all() as { name: string; partial: number }[]
                ).find((index) => {
                    if (index.partial !== 0) {
                        return false;
                    }

                    const quoted = index.name.replaceAll('"', '""');
                    const columns = args.database.query(`PRAGMA index_info("${quoted}")`).all() as { name: string }[];
                    return columns[0]?.name === "thread_id" && columns[1]?.name === "updated_at_ordinal";
                })?.name
              : undefined;
    const revisionAt = (ordinal: number): number | undefined => {
        if (!revisionIndex || !Number.isFinite(ordinal)) {
            return undefined;
        }

        const quoted = revisionIndex.replaceAll('"', '""');
        const row = args.database
            .query(
                `SELECT updated_at_ordinal AS revision FROM thread_items INDEXED BY "${quoted}" WHERE thread_id = ? AND rollout_ordinal <= ? ORDER BY updated_at_ordinal DESC LIMIT 1`
            )
            .get(args.threadId, ordinal) as { revision: number | null } | null;
        return row?.revision ?? 0;
    };
    let fold: ProjectionFold | undefined;
    if (kept && state && kept.identity === state.identity) {
        const sameGeneration = kept.generation === state.generation && kept.schemaVersion === schemaVersion;
        const prefix = sameGeneration
            ? { n: kept.rows }
            : (args.database
                  .query("SELECT COUNT(*) AS n FROM thread_items WHERE thread_id = ? AND rollout_ordinal <= ?")
                  .get(args.threadId, kept.ordinal) as { n: number } | null);
        const unchanged =
            sameGeneration ||
            (revisionIndex !== undefined &&
                revisionIndex === kept.revisionIndex &&
                kept.revision === revisionAt(kept.ordinal));
        if (prefix?.n === kept.rows && unchanged) {
            fold = { ...kept, parts: [...kept.parts] };
        }
    }

    fold ??= {
        rows: 0,
        ordinal: Number.NEGATIVE_INFINITY,
        firstTimestamp: null,
        lastTimestamp: null,
        malformed: 0,
        firstPrompt: null,
        parts: [],
        characters: 0,
        bounded: false,
    };
    const createdAt = args.hasCreatedAt ? "created_at_ms" : "0 AS created_at_ms";
    const after = Number.isFinite(fold.ordinal) ? "AND rollout_ordinal > ?" : "";
    const bindings: (string | number)[] = Number.isFinite(fold.ordinal)
        ? [args.threadId, fold.ordinal]
        : [args.threadId];
    const rows = args.database
        .query(
            `SELECT rollout_ordinal, ${createdAt}, item_json FROM thread_items WHERE thread_id = ? ${after} ORDER BY rollout_ordinal`
        )
        .iterate(...bindings) as Iterable<{ rollout_ordinal: number; created_at_ms: number; item_json: string }>;
    for (const row of rows) {
        args.signal?.throwIfAborted();
        fold.rows++;
        fold.ordinal = row.rollout_ordinal;
        if (Number.isFinite(row.created_at_ms) && row.created_at_ms > 0) {
            const timestamp = new Date(row.created_at_ms).toISOString();
            fold.firstTimestamp ??= timestamp;
            fold.lastTimestamp = timestamp;
        }

        let item: JsonRecord;
        try {
            item = asRecord(SafeJSON.parse(row.item_json, { strict: true }) as JsonValue);
        } catch {
            fold.malformed++;
            continue;
        }

        if (item.type === "userMessage") {
            foldProjectionUserText(fold, textBlocks(item.content).join("\n"));
        }
    }

    if (fold.generation !== state?.generation) {
        fold.revision = revisionAt(fold.ordinal);
    }
    projectionFolds.delete(key);
    if (
        fold.rows > 0 &&
        Number.isFinite(fold.ordinal) &&
        state !== undefined &&
        projectionFileState(args.path)?.generation === state.generation
    ) {
        projectionFolds.set(key, { ...fold, ...state, schemaVersion, revisionIndex, parts: [...fold.parts] });
        if (projectionFolds.size > PROJECTION_FOLDS_KEPT) {
            const oldest = projectionFolds.keys().next().value;
            if (oldest !== undefined) {
                projectionFolds.delete(oldest);
            }
        }
    }

    return fold;
}

/** The same bound the rollout fold keeps for its user text. */
function foldProjectionUserText(fold: ProjectionFold, userText: string): void {
    const text = ownSessionText(userText);

    if (!text) {
        return;
    }

    fold.firstPrompt ??= text;
    if (fold.characters >= HISTORY_METADATA_LIMITS.allUserTextCollectedChars) {
        fold.bounded = true;
        return;
    }

    const remaining = HISTORY_METADATA_LIMITS.allUserTextCollectedChars - fold.characters;
    fold.parts.push(text.slice(0, remaining));
    fold.characters += text.length;
    fold.bounded ||= text.length > remaining;
}

const PROJECTION_UNAVAILABLE = "Paginated projection unavailable for native thread";

/** Issues that fail a read. The advisory one above is reported and then forgiven. */
function fatalIssueCount(issues: readonly NativeSourceIssue[]): number {
    return issues.filter((issue) => issue.message !== PROJECTION_UNAVAILABLE).length;
}

async function* scanProjectionRecords(
    source: NativeSessionSource<"codex">,
    header: CodexHeader,
    options: HistoryReadOptions
): AsyncGenerator<HistorySourceRecord> {
    const paths = source.metadataPaths.filter((path) => /thread_history(?:_\d+)?\.sqlite$/.test(path));
    let found = false;
    let position = 0;
    for (const [databaseIndex, path] of paths.entries()) {
        let database: Database | undefined;
        try {
            options.signal?.throwIfAborted();
            database = new Database(path, { readonly: true });
            const columns = sqliteColumns(database, "thread_items");
            if (
                !columns.includes("thread_id") ||
                !columns.includes("rollout_ordinal") ||
                !columns.includes("item_json")
            ) {
                reportIssue(source, options, undefined, "Paginated projection schema unsupported");
                continue;
            }
            const hasCreatedAt = columns.includes("created_at_ms");
            const hasRevision = columns.includes("updated_at_ordinal");
            const selected = [
                "rollout_ordinal",
                hasCreatedAt ? "created_at_ms" : "0 AS created_at_ms",
                "item_json",
                hasRevision ? "updated_at_ordinal" : "NULL AS updated_at_ordinal",
            ];
            const rows = database
                .query(`SELECT ${selected.join(", ")} FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal`)
                .iterate(header.nativeId) as Iterable<ProjectionRow>;
            let foundInDatabase = false;
            for (const row of rows) {
                options.signal?.throwIfAborted();
                found = true;
                foundInDatabase = true;
                let item: JsonRecord;
                try {
                    item = asRecord(SafeJSON.parse(row.item_json, { strict: true }) as JsonValue);
                } catch {
                    reportIssue(
                        source,
                        options,
                        undefined,
                        `Malformed paginated item at ordinal ${row.rollout_ordinal}`
                    );
                    continue;
                }
                const revision = row.updated_at_ordinal ?? 0;
                yield {
                    position: position++,
                    locator: `projection:${databaseIndex}:${row.rollout_ordinal}:${revision}`,
                    ...projectionRecordContext(item, row.created_at_ms),
                    entries: projectionEntries(source, item, row.rollout_ordinal, row.created_at_ms),
                    original: row.item_json,
                };
            }
            if (foundInDatabase) {
                break;
            }
        } catch {
            reportIssue(source, options, undefined, "Paginated projection read failed");
        } finally {
            database?.close();
        }
    }
    if (!found) {
        reportIssue(source, options, undefined, PROJECTION_UNAVAILABLE);
    }
}

export async function* scanCodexRecords(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions = {}
): AsyncGenerator<HistorySourceRecord> {
    const header = await readAuthoritativeHeader(source, options);
    if (!header) {
        reportIssue(source, options, undefined, "Native session header missing");
        return;
    }
    if (header.historyMode === "paginated") {
        let projected = 0;
        for await (const record of scanProjectionRecords(source, header, options)) {
            projected++;
            yield record;
        }
        // Nothing at all came back, which `scanProjectionRecords` has already reported: the
        // per-home projection database was left behind by a `migrate-home` copy, or the home
        // was rebuilt around the rollout. The rollout still holds every response item, so
        // reading it is strictly more than the empty session this used to return.
        if (projected > 0) {
            return;
        }
    }
    const tools: ToolContext = { names: new Map(), paths: new Map() };
    for await (const parsed of iterateLegacyRows(source, options)) {
        yield {
            position: parsed.position,
            locator: `jsonl:${parsed.physicalLine}`,
            ...legacyRecordContext(parsed.row),
            entries: legacyEntries(parsed.row, parsed.physicalLine, tools),
            original: parsed.original,
        };
    }
}
export async function readCodexRecords(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions & { locators: string[] }
): Promise<HistoryRecordRead> {
    const requested = new Set(options.locators);
    const found = new Set<string>();
    const records: HistorySourceRecord[] = [];
    const issues: NativeSourceIssue[] = [];
    for await (const record of scanCodexRecords(source, {
        ...options,
        onIssue: (issue) => {
            issues.push(issue);
            options.onIssue?.(issue);
        },
    })) {
        if (requested.has(record.locator)) {
            records.push(record);
            found.add(record.locator);
        }
    }
    for (const locator of requested) {
        if (found.has(locator)) {
            continue;
        }
        const family = locator.split(":", 1)[0] || "unknown";
        reportIssue(source, options, issues, `Record locator not found: ${family}`);
    }
    return { records, issues, complete: fatalIssueCount(issues) === 0 };
}

/** What the metadata read gathers from the rollout's rows, in file order (kept between reads). */
interface RolloutMetadataFold {
    header: CodexHeader | null;
    firstPrompt: string | null;
    firstTimestamp: string | null;
    lastTimestamp: string | null;
    userTextParts: string[];
    userTextCharacters: number;
    userTextBounded: boolean;
}

function validRolloutMetadataFold(value: unknown): value is RolloutMetadataFold {
    const nullableText = (text: unknown): boolean => text === null || typeof text === "string";
    if (value === null || typeof value !== "object") {
        return false;
    }

    if (!("header" in value)) {
        return false;
    }

    const header = value.header;
    const validHeader =
        header === null ||
        (typeof header === "object" &&
            "nativeId" in header &&
            typeof header.nativeId === "string" &&
            (!("parentNativeId" in header) || typeof header.parentNativeId === "string") &&
            "cwd" in header &&
            nullableText(header.cwd) &&
            "gitBranch" in header &&
            nullableText(header.gitBranch) &&
            "historyMode" in header &&
            typeof header.historyMode === "string" &&
            "isSubagent" in header &&
            typeof header.isSubagent === "boolean" &&
            "timestamp" in header &&
            nullableText(header.timestamp));
    return (
        validHeader &&
        "firstPrompt" in value &&
        nullableText(value.firstPrompt) &&
        "firstTimestamp" in value &&
        nullableText(value.firstTimestamp) &&
        "lastTimestamp" in value &&
        nullableText(value.lastTimestamp) &&
        "userTextParts" in value &&
        Array.isArray(value.userTextParts) &&
        value.userTextParts.every((part: unknown) => typeof part === "string") &&
        "userTextCharacters" in value &&
        typeof value.userTextCharacters === "number" &&
        Number.isSafeInteger(value.userTextCharacters) &&
        value.userTextCharacters >= 0 &&
        "userTextBounded" in value &&
        typeof value.userTextBounded === "boolean"
    );
}

function foldRolloutRow(fold: RolloutMetadataFold, row: JsonRecord): void {
    const candidate = firstHeader(row);
    if (!fold.header && candidate) {
        fold.header = candidate;
        fold.firstTimestamp = candidate.timestamp;
    }
    const timestamp = asText(row.timestamp ?? asRecord(row.payload).timestamp);
    if (timestamp) {
        fold.firstTimestamp ??= timestamp;
        fold.lastTimestamp = timestamp;
    }

    const text = ownSessionText(userMessage(row));
    if (!text) {
        return;
    }
    fold.firstPrompt ??= text;
    if (fold.userTextCharacters >= HISTORY_METADATA_LIMITS.allUserTextCollectedChars) {
        fold.userTextBounded = true;
        return;
    }
    const remaining = HISTORY_METADATA_LIMITS.allUserTextCollectedChars - fold.userTextCharacters;
    fold.userTextParts.push(text.slice(0, remaining));
    fold.userTextCharacters += text.length;
    fold.userTextBounded ||= text.length > remaining;
}

async function* iterateLegacyRows(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions = {},
    issues?: NativeSourceIssue[]
): AsyncGenerator<ParsedCodexRow> {
    for await (const record of scanJsonlRecords({
        path: source.filePath,
        signal: options.signal,
        onIssue: (value) => {
            issues?.push(value);
            options.onIssue?.(value);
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

async function readNativeMetadata(
    source: NativeSessionSource<"codex">,
    nativeId: string,
    options: HistoryReadOptions,
    issues: NativeSourceIssue[]
): Promise<NativeStateMetadata> {
    let metadata: NativeStateMetadata =
        source.metadata?.sessionId === nativeId
            ? {
                  title: source.metadata.title ?? null,
                  summary: source.metadata.summary ?? null,
                  cwd: source.metadata.cwd ?? null,
                  ...(source.metadata.archived === undefined ? {} : { archived: source.metadata.archived }),
              }
            : { title: null, summary: null, cwd: null };
    for (const path of source.metadataPaths.filter(
        (candidate) => candidate.endsWith(".sqlite") && !/thread_history(?:_\d+)?\.sqlite$/.test(candidate)
    )) {
        let database: Database | undefined;
        try {
            database = new Database(path, { readonly: true });
            const columns = sqliteColumns(database, "threads");
            if (!columns.includes("id")) {
                continue;
            }
            const selected = ["title", "summary", "cwd", "archived"].filter((column) => columns.includes(column));
            if (selected.length === 0) {
                continue;
            }
            const row = database
                .query(`SELECT ${selected.join(", ")} FROM threads WHERE id = ? LIMIT 1`)
                .get(nativeId) as JsonRecord | null;
            if (row) {
                metadata = {
                    title: asText(row.title) || metadata.title,
                    summary: asText(row.summary) || metadata.summary,
                    cwd: asText(row.cwd) || metadata.cwd,
                    ...(row.archived === undefined
                        ? metadata.archived === undefined
                            ? {}
                            : { archived: metadata.archived }
                        : { archived: Boolean(row.archived) }),
                };
            }
        } catch {
            reportIssue(source, options, issues, "Native state metadata read failed");
        } finally {
            database?.close();
        }
    }
    for (const path of source.metadataPaths.filter((candidate) => candidate.endsWith("session_index.jsonl"))) {
        let raw: string;
        try {
            raw = await Bun.file(path).text();
        } catch {
            reportIssue(source, options, issues, "Native session index read failed");
            continue;
        }
        const rows = raw.split("\n");
        for (let index = 0; index < rows.length; index++) {
            const original = rows[index] ?? "";
            if (!original.trim()) {
                continue;
            }
            let row: JsonRecord;
            try {
                row = asRecord(SafeJSON.parse(original, { strict: true }) as JsonValue);
            } catch {
                reportIssue(source, options, issues, `Malformed native metadata record at line ${index + 1}`);
                continue;
            }
            if (asText(row.id ?? row.session_id) !== nativeId) {
                continue;
            }
            metadata = {
                title: asText(row.thread_name ?? row.title) || metadata.title,
                summary: asText(row.summary) || metadata.summary,
                cwd: metadata.cwd,
                ...(metadata.archived === undefined ? {} : { archived: metadata.archived }),
            };
        }
    }
    return metadata;
}

function projectName(cwd: string | null): string | null {
    return cwd?.split(/[\\/]/).filter(Boolean).pop() ?? null;
}

function pushBoundedField(fields: BoundedMetadataField[], field: BoundedMetadataField, bounded: boolean): void {
    if (bounded && !fields.includes(field)) {
        fields.push(field);
    }
}

/**
 * The most expensive per-file unit in the pipeline: a full JSONL scan, plus a paginated thread's
 * `thread_history.sqlite`, plus the home's `state.sqlite` and `session_index.jsonl`. Only sources
 * whose fingerprint changed reach it, so this is bounded and never gated behind `--detail all`.
 */
export async function readCodexMetadata(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions = {}
): Promise<HistoryMetadataRead> {
    return profiler.scope("agent-sessions").measureAsync(
        "metadata.codex",
        () => readCodexMetadataUncounted(source, options),
        () => ({
            file: source.filePath.split(sep).pop(),
        })
    );
}

async function readCodexMetadataUncounted(
    source: NativeSessionSource<"codex">,
    options: HistoryReadOptions = {}
): Promise<HistoryMetadataRead> {
    const issues: NativeSourceIssue[] = [];
    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
        fileStat = await stat(source.filePath);
    } catch (error) {
        const missing = error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
        reportIssue(source, options, issues, missing ? "Source missing" : "Source read failed");
        return { metadata: null, issues, complete: false };
    }

    // Resumable across processes (jsonl-fold.ts): a growing rollout is read only from its last complete line.
    const folded = foldJsonlResumable<RolloutMetadataFold>({
        path: source.filePath,
        storePath: genesisToolsDir("claude-history", "codex-metadata-fold.json"),
        parserVersion: CODEX_PARSER_VERSION,
        initial: () => ({
            header: null,
            firstPrompt: null,
            firstTimestamp: null,
            lastTimestamp: null,
            userTextParts: [],
            userTextCharacters: 0,
            userTextBounded: false,
        }),
        validState: validRolloutMetadataFold,
        copy: (fold) => ({ ...fold, userTextParts: [...fold.userTextParts] }),
        apply: foldRolloutRow,
        onIssue: (message) => reportIssue(source, options, issues, message),
        signal: options.signal,
    });
    const header: CodexHeader | undefined = folded?.header ?? undefined;
    let firstPrompt: string | null = folded?.firstPrompt ?? null;
    let firstTimestamp: string | null = folded?.firstTimestamp ?? null;
    let lastTimestamp: string | null = folded?.lastTimestamp ?? null;
    const userTextParts: string[] = folded ? [...folded.userTextParts] : [];
    let userTextCharacters = folded?.userTextCharacters ?? 0;
    let userTextBounded = folded?.userTextBounded ?? false;

    if (!header) {
        if (issues.length === 0) {
            reportIssue(source, options, issues, "Native session header missing");
        }
        return { metadata: null, issues, complete: false };
    }

    if (header.historyMode === "paginated") {
        // Kept, not thrown away: the projection wins because a forked rollout replays its
        // parent's items, but a thread with NO projection row has only the rollout, and
        // blanking it unconditionally is what made a migrated session read as empty.
        const fromRollout = {
            firstPrompt,
            parts: [...userTextParts],
            characters: userTextCharacters,
            bounded: userTextBounded,
        };
        firstPrompt = null;
        userTextParts.length = 0;
        userTextCharacters = 0;
        userTextBounded = false;
        let projectionFound = false;
        const paths = source.metadataPaths.filter((path) => /thread_history(?:_\d+)?\.sqlite$/.test(path));
        for (const path of paths) {
            let database: Database | undefined;
            try {
                options.signal?.throwIfAborted();
                database = new Database(path, { readonly: true });
                const columns = sqliteColumns(database, "thread_items");
                if (
                    !columns.includes("thread_id") ||
                    !columns.includes("rollout_ordinal") ||
                    !columns.includes("item_json")
                ) {
                    reportIssue(source, options, issues, "Paginated projection schema unsupported");
                    continue;
                }
                const fold = foldProjection({
                    database,
                    path,
                    threadId: header.nativeId,
                    hasCreatedAt: columns.includes("created_at_ms"),
                    hasRevision: columns.includes("updated_at_ordinal"),
                    signal: options.signal,
                });
                if (fold.rows === 0) {
                    continue;
                }

                projectionFound = true;
                if (fold.firstTimestamp !== null) {
                    firstTimestamp ??= fold.firstTimestamp;
                }

                if (fold.lastTimestamp !== null) {
                    lastTimestamp = fold.lastTimestamp;
                }

                for (let index = 0; index < fold.malformed; index++) {
                    reportIssue(source, options, issues, "Malformed paginated metadata item");
                }

                firstPrompt = fold.firstPrompt;
                userTextParts.push(...fold.parts);
                userTextCharacters = fold.characters;
                userTextBounded = fold.bounded;
                break;
            } catch {
                reportIssue(source, options, issues, "Paginated metadata read failed");
            } finally {
                database?.close();
            }
        }
        if (!projectionFound) {
            reportIssue(source, options, issues, PROJECTION_UNAVAILABLE);
            firstPrompt = fromRollout.firstPrompt;
            userTextParts.push(...fromRollout.parts);
            userTextCharacters = fromRollout.characters;
            userTextBounded = fromRollout.bounded;
        }
    }

    const state = await readNativeMetadata(source, header.nativeId, options, issues);
    const title = boundHistoryText({
        value: state.title,
        limitBytes: options.fullSummaryFields ? Infinity : HISTORY_METADATA_LIMITS.customTitleBytes,
    });
    const summary = boundHistoryText({
        value: state.summary,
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
    pushBoundedField(boundedFields, "customTitle", title.bounded);
    pushBoundedField(boundedFields, "summary", summary.bounded);
    pushBoundedField(boundedFields, "firstPrompt", prompt.bounded);
    pushBoundedField(boundedFields, "allUserText", userTextBounded);
    const storageTruncatedFields: BoundedMetadataField[] = [];
    pushBoundedField(storageTruncatedFields, "customTitle", title.bounded);
    pushBoundedField(storageTruncatedFields, "summary", summary.bounded);
    pushBoundedField(storageTruncatedFields, "firstPrompt", prompt.bounded);
    const cwd = header.cwd ?? state.cwd;
    const pathArchived = source.filePath.includes(`${sep}archived_sessions${sep}`);

    return {
        metadata: {
            filePath: source.filePath,
            sessionId: header.nativeId,
            customTitle: title.value,
            summary: summary.value,
            firstPrompt: prompt.value,
            gitBranch: header.gitBranch,
            project: projectName(cwd),
            cwd,
            mtime: fileStat.mtimeMs,
            firstTimestamp,
            isSubagent: header.isSubagent,
            allUserText: userTextParts.length > 0 ? userTextParts.join(" ") : null,
            sourceHome: source.sourceHome,
            nativeId: header.nativeId,
            ...(header.parentNativeId ? { parentNativeId: header.parentNativeId } : {}),
            root: source.root,
            lastTimestamp: lastTimestamp ?? undefined,
            archived: pathArchived || state.archived === true,
            resumeMode: "native",
            boundedFields,
            storageTruncatedFields,
        },
        issues,
        complete: !issues.some((issue) => issue.message !== PROJECTION_UNAVAILABLE && blocksMetadata(issue)),
    };
}

export type CodexHistoryOperations = HistoryOperations<"codex">;

/** The rollout JSONL from an offset to its end. Its rows carry no id, so a row's key is `@<byte offset>`. */
async function readCodexForward(
    source: NativeSessionSource<"codex">,
    options: ReadForwardOptions
): Promise<ForwardRead> {
    const tools: ToolContext = { names: new Map(), paths: new Map() };

    return readJsonlForward({
        ...options,
        path: source.filePath,
        rowKey: (_row, position) => `@${position}`,
        rowEntries: (row, line) => legacyEntries(asRecord(row), line, tools),
    });
}

/**
 * The rollout JSONL from its end. It holds every response item in both history modes (a paginated thread's projection
 * database is a second copy), so the backward walk needs no projection; a tool result's name comes from its call, an
 * earlier row, so walking back from a result leaves the name out until the call is reached.
 */
async function readCodexBackward(
    source: NativeSessionSource<"codex">,
    options: ReadBackwardOptions
): Promise<BackwardRead> {
    const tools: ToolContext = { names: new Map(), paths: new Map() };

    return readJsonlBackward({
        ...options,
        path: source.filePath,
        rowEntries: (row, line) => legacyEntries(asRecord(row), line, tools),
    });
}

async function readCodexTurnBoundary(
    source: NativeSessionSource<"codex">,
    options: Omit<ReadBackwardOptions, "until">
): Promise<TurnBoundary | null> {
    const tools: ToolContext = { names: new Map(), paths: new Map() };
    return readJsonlTurnBoundary({
        ...options,
        path: source.filePath,
        rowEntries: (value, line) => {
            const row = asRecord(value);
            const payload = asRecord(row.payload);

            if (row.type === "event_msg" && payload.type === "user_message") {
                const text = asText(payload.message);
                return text
                    ? [
                          {
                              role: "user",
                              text,
                              line,
                              paths: [],
                              commits: [],
                              timestamp: asText(row.timestamp) || undefined,
                          },
                      ]
                    : [];
            }

            return legacyEntries(row, line, tools).filter((entry) => entry.role === "user");
        },
    });
}

/**
 * A turn starts at `turn_context` or a `task_started` event and ends at `task_complete`; the rows between it name no
 * turn of their own, so the walk carries the open turn to them until the end or a gap. A message names its item id,
 * a function or custom tool call its `call_id`.
 */
function codexRowAnchors(): RowAnchorWalk {
    let activeTurn: string | undefined;

    return (row, gapBefore) => {
        if (gapBefore) {
            activeTurn = undefined;
        }

        const payload = anchorRecord(row.payload);
        const startsTurn = row.type === "turn_context" || (row.type === "event_msg" && payload.type === "task_started");
        const endsTurn = row.type === "event_msg" && payload.type === "task_complete";
        const usage = row.type === "token_usage_record";
        const directTurn = anchorStrings([payload.turn_id])[0];
        const ids: RowAnchorIds = { messageIds: [], toolCallIds: [], turnIds: [] };

        if (startsTurn) {
            activeTurn = directTurn;
        }

        if (startsTurn || endsTurn || usage) {
            ids.turnIds = anchorStrings([directTurn]);
        } else if (row.type === "response_item") {
            ids.turnIds = [...new Set(anchorStrings([directTurn, activeTurn]))];

            if (payload.type === "message") {
                ids.messageIds = anchorStrings([payload.id]);
            }

            if (payload.type === "function_call" || payload.type === "custom_tool_call") {
                ids.toolCallIds = anchorStrings([payload.call_id]);
            }
        }

        if (endsTurn && directTurn === activeTurn) {
            activeTurn = undefined;
        }

        return ids;
    };
}

/**
 * The reader's `parserVersion`, which also keys its rollout metadata folds (jsonl-fold.ts). A bump makes every indexed
 * session read once more, since an unchanged file otherwise keeps its old revision, and folds a large rollout from its
 * start.
 * 8: the first prompt skips T3 Code's notices and keeps a task delegated through T3 without T3's label, so a session's
 * title is read again under that filter.
 */
const CODEX_PARSER_VERSION = "8";

export function createCodexHistoryOperations(): CodexHistoryOperations {
    return {
        parserVersion: CODEX_PARSER_VERSION,
        readMetadata: readCodexMetadata,
        scan: scanCodexRecords,
        readRecords: readCodexRecords,
        readBackward: readCodexBackward,
        readTurnBoundary: readCodexTurnBoundary,
        readForward: readCodexForward,
        // Codex resumes a thread under its own id and never hands a conversation to a successor file, so a rollout
        // carries no pointer to another session.
        continuedIn: async () => undefined,
        currentModel: codexCurrentModel,
        lastPrompt: codexLastPrompt,
        readToolCalls: codexToolCalls,
        scanInsights: (lines) => {
            let defaultModel: string | null = null;

            for (const row of nonEmptyLines(lines)) {
                defaultModel = codexModelOfRow(row)?.model ?? defaultModel;
            }

            return { native: null, defaultModel };
        },
        rowAnchors: codexRowAnchors,
    };
}
