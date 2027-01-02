import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { copilotHost } from "@genesiscz/utils/agent/hosts/copilot";
import type { HookCallerFacts } from "@genesiscz/utils/agent/identity/types";
import { byHarness, isAccountProviderAlias, type PerHarness } from "@genesiscz/utils/ai/providers/alias-list";
import { harnessHooks } from "@genesiscz/utils/ai/providers/harness-hooks";
import type { HookFacts } from "@genesiscz/utils/harness/parts";
import { SafeJSON } from "@genesiscz/utils/json";
import { withoutShims } from "@genesiscz/utils/pool/shell-path";
import { shellCommandLine } from "@genesiscz/utils/shell/quote";
import { HARNESS_NAMES, type HarnessName } from "./config";

export interface HookPayload {
    event: string;
    tool: string;
    cwd: string;
    sessionId?: string;
    toolUseId?: string;
    command: string;
    model: string;
    /**
     * The hook dialect: which harness's spelling and rules the payload follows. A Copilot payload keeps the dialect
     * of its spelling (Copilot has no hooks config of its own); who sent it is `caller`.
     */
    harness: HarnessName;
    /** Who ran the hook: the harness, or `copilot`, the host that is no harness of ours. */
    caller: HarnessName | "copilot";
    /** The turn the call belongs to, in the field the harness names it (Claude `prompt_id`, Codex `turn_id`, Grok `promptId`). */
    turnId?: string;
    /** Files the harness's own renderer already drew, so we do not double-print them. */
    nativeDiffFiles: string[];
    /**
     * The typed hook fields. Every hook reads them here, never `raw.transcript_path` in a feature (lint-rules
     * `no-hook-payload-read`): a harness that spells a field another way is one line in `parseHookPayload`.
     */
    transcriptPath?: string;
    /**
     * SubagentStop: the subagent's own transcript (Claude's `agent_transcript_path`). A subagent's other events name
     * only the main session's `transcriptPath`.
     */
    agentTranscriptPath?: string;
    /** Stop hooks: the text of the reply the turn ended with, when the harness sends it. */
    lastAssistantMessage?: string;
    /** Stop hooks: true when this stop is already the result of a Stop hook's "continue". */
    stopHookActive?: boolean;
    /** The tool call's input as the harness sent it; `command` is its shell command when it has one. */
    toolInput?: Record<string, unknown>;
    /** PostToolUse: the tool's result as the harness sent it. */
    toolResponse?: Record<string, unknown>;
    /** Notification hooks: the harness's notification kind (`permission_prompt`, `idle_prompt`, …). */
    notificationType?: string;
    /** Notification hooks: the text the harness shows ("Claude needs your permission to use Bash"). */
    notificationMessage?: string;
    /** UserPromptSubmit: the prompt text. */
    prompt?: string;
    /**
     * The subagent that made the call (Claude's `agent_id`); absent for the main agent. The main agent and its
     * subagents share one session, so capture attribution and a background task's owner both key on it.
     */
    agentId?: string;
    /** The subagent's type (`general-purpose`, `Explore`, a custom agent's name), when the harness sends it. */
    agentType?: string;
    /** The session runs every call without a question (Claude's `permission_mode: bypassPermissions`). */
    asksNoPermission?: boolean;
    raw: Record<string, unknown>;
}

/** What a hook may assume about the harness that ran it: its driver's `hooks` part (`HookFacts`). */
export type HarnessHookFacts = HookFacts;

/** Each harness's hook facts, read through the light `harness-hooks.ts` door, which loads no driver. */
export const HARNESS_HOOK_FACTS: Readonly<PerHarness<HarnessHookFacts>> = byHarness(harnessHooks);

/** The facts of a harness named by a stored string (a diff-log row); undefined for a name no harness has. */
export function harnessHookFacts(name: string): HarnessHookFacts | undefined {
    return isHarnessName(name) ? HARNESS_HOOK_FACTS[name] : undefined;
}

export function isHarnessName(name: string): name is HarnessName {
    return isAccountProviderAlias(name);
}

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function bool(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
}

function str(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/** `Bash`, `shell`, `run_terminal_command`: the same tool under three harnesses. */
export function isTerminalTool(toolName: unknown): boolean {
    const normalized = String(toolName ?? "")
        .toLowerCase()
        .replace(/_/g, "");

    return normalized === "bash" || normalized === "shell" || normalized === "runterminalcommand";
}

/**
 * The MCP door to fable-replace (`genesis_replace` under any server prefix, never `genesis_replace_find`). It writes
 * files as a shell call that runs fable-replace does, so the diff hooks take it as that call (`replaceToolCommand`).
 */
export function isReplaceTool(toolName: unknown): boolean {
    return /(?:^|__|\.)genesis_replace$/.test(String(toolName ?? ""));
}

/** A call whose file changes the diff hooks capture and draw: a shell call, or the replace MCP tool. */
export function isDiffedTool(toolName: unknown): boolean {
    return isTerminalTool(toolName) || isReplaceTool(toolName);
}

/**
 * The shell call a genesis_replace input stands for: `fable-replace --cwd <cwd> <each file it names>`. The diff hooks
 * read it like a typed command, so the named files get their before-copies in the pre phase and the root of `cwd` is
 * diffed. A `spec` names its files inside its text; those come from fable-replace's journal (`writerChanges`).
 */
export function replaceToolCommand(input: Record<string, unknown> | undefined): string {
    const cwd = str(input?.cwd);

    return shellCommandLine([
        "fable-replace",
        ...(cwd ? ["--cwd", cwd] : []),
        ...(input?.dryRun === true ? ["--dry"] : []),
        ...replaceToolPaths(input),
    ]);
}

/**
 * The shell commands a genesis_replace call runs around its edits: `verify`, `temporarily` and the test of `prove`.
 * The guard reads them like typed ones, so this door does not run what a rule stops in a shell.
 */
export function replaceToolRuns(input: Record<string, unknown> | undefined): string[] {
    const temporarily = record(input?.temporarily)?.command ?? input?.temporarily;

    return [input?.verify, temporarily, record(input?.prove)?.test].flatMap((command) => str(command) ?? []);
}

/** Every path a genesis_replace input names, as written: each file item and its `renameTo`, both ends of a move, and a renamed module. */
function replaceToolPaths(input: Record<string, unknown> | undefined): string[] {
    const edits = Array.isArray(input?.edits) ? input.edits : [];
    const paths = [input, ...edits].flatMap((edit) => {
        const item = record(edit);
        // A move also changes importers it does not name; those come from the whole-repository snapshot it keeps.
        const move = record(item?.move);
        return [str(item?.file), str(item?.renameTo), str(move?.from), move ? str(item?.to) : undefined];
    });
    const moduleFile = str(record(input?.renameModule)?.file);

    return [...paths, moduleFile].filter((path): path is string => Boolean(path));
}

/** Where a renameModule moves its module: `<dir>/<to><ext>`, as fable-replace does. */
function movedModulePath(input: Record<string, unknown>): string[] {
    const renamed = record(input.renameModule);
    const file = str(renamed?.file);
    const to = str(renamed?.to);

    return file && to ? [join(dirname(file), `${to}${extname(file)}`)] : [];
}

/**
 * The input keys that keep a call's writes within the files it names and the ones fable-replace's journal reports.
 * A key that is not here may run a command or write elsewhere (`verify`, `spec`, `temporarily`, `undo`, a door of
 * a later version), so the call keeps the whole-repository snapshot.
 */
const NARROW_KEYS = new Set([
    "cwd",
    "edits",
    "renameModule",
    "dryRun",
    "diff",
    "check",
    "report",
    "sessionId",
    // The keys of one flat file item.
    "file",
    "ops",
    "imports",
    "find",
    "replace",
    "kind",
    "count",
    "expect",
    "all",
    "flags",
    "content",
    "createWith",
    "delete",
    "renameTo",
    "overwrite",
    "gitMove",
    "allowGenerated",
    "expectAfter",
    "absentAfter",
    "absentInChange",
    "expectSha256",
    "insertAfter",
    "insertBefore",
    "text",
    "append",
    "at",
    "expected",
]);

/** What a genesis_replace call writes, when its input says so. */
export interface ReplaceScope {
    cwd: string;
    /** Absolute paths, in input order, each one once. A renameModule names its old and new module file only. */
    files: string[];
    /** The call may rewrite importers that the input does not name; they come from fable-replace's journal. */
    renameModule: boolean;
}

/**
 * The files of a genesis_replace input that the hooks can capture one by one, or null when the call must keep the
 * whole-repository snapshot: a door whose files the input does not name (`spec`, a file door), a command that may
 * write others (`verify`, `check: "full"`), a backup filed under another session, or a key this list does not know.
 */
export function replaceToolScope(
    input: Record<string, unknown> | undefined,
    sessionId: string | undefined
): ReplaceScope | null {
    const cwd = str(input?.cwd);

    if (!input || !cwd || !isAbsolute(cwd) || Object.keys(input).some((key) => !NARROW_KEYS.has(key))) {
        return null;
    }

    // The journal line of the run carries this id, and a run filed under another one is not found.
    if (
        (input.check !== undefined && input.check !== "none" && input.check !== "fast") ||
        (input.sessionId && input.sessionId !== sessionId)
    ) {
        return null;
    }

    const edits = input.edits;

    if (edits !== undefined && (!Array.isArray(edits) || !edits.every((edit) => str(record(edit)?.file)))) {
        return null;
    }

    const paths = [...replaceToolPaths(input), ...movedModulePath(input)];
    const files = [...new Set(paths.map((path) => resolve(cwd, path)))];

    return files.length > 0 ? { cwd, files, renameModule: input.renameModule !== undefined } : null;
}

/** The harness of each spelling, first in driver order: snake_case is Claude's, camelCase Grok's. */
function harnessSpelling(spelling: "snake_case" | "camelCase"): HarnessName {
    return HARNESS_NAMES.find((name) => HARNESS_HOOK_FACTS[name].payload.spelling === spelling) ?? HARNESS_NAMES[0];
}

function eventName(raw: Record<string, unknown>): string {
    return str(raw.hookEventName) ?? str(raw.hook_event_name) ?? "";
}

/** Lower camelCase (`subagentStop`, `postToolUse`): a lower-case word, then a capital. Grok's `session_start` is not. */
const LOWER_CAMEL_EVENT = /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/;

/**
 * Copilot by its own marks (its `HostPayloadMarkers`): a parent agent id, an event named in lower camelCase, or an
 * epoch-millisecond timestamp. Its camelCase payloads used to read as Grok and its snake_case ones as Claude.
 */
function isCopilotPayload(raw: Record<string, unknown>): boolean {
    const marks = copilotHost.payload;

    return (
        marks.markerFields.some((field) => raw[field] !== undefined) ||
        (marks.lowerCamelEvents && LOWER_CAMEL_EVENT.test(eventName(raw))) ||
        (marks.numericTimestamp && typeof raw.timestamp === "number")
    );
}

/**
 * The harness a payload's dialect names, from the drivers' `HookPayloadDialect` facts, in this order: a transcript
 * path only one harness writes; a null transcript (Codex documents it nullable); the camelCase spelling; a `model` on
 * an event where only a harness that sends it on every event would (Claude names it on SessionStart, so a Claude
 * SessionStart with a model is Claude, not Codex); else the snake_case harness.
 */
function dialectOf(raw: Record<string, unknown>): HarnessName {
    const transcript = raw.transcriptPath ?? raw.transcript_path;
    const byTranscript = HARNESS_NAMES.find((name) => {
        const pattern = HARNESS_HOOK_FACTS[name].payload.transcriptName;
        return typeof transcript === "string" && pattern?.test(transcript);
    });

    if (byTranscript) {
        return byTranscript;
    }

    const nullable = HARNESS_NAMES.find((name) => HARNESS_HOOK_FACTS[name].payload.nullTranscript);

    if (
        nullable &&
        (Object.hasOwn(raw, "transcript_path") || Object.hasOwn(raw, "transcriptPath")) &&
        transcript === null
    ) {
        return nullable;
    }

    if (typeof raw.hookEventName === "string") {
        return harnessSpelling("camelCase");
    }

    if (typeof raw.model === "string") {
        const event = eventName(raw);
        const named = HARNESS_NAMES.find((name) => {
            const events = HARNESS_HOOK_FACTS[name].payload.modelEvents;
            return events !== "every" && events.includes(event);
        });
        const everywhere = HARNESS_NAMES.find(
            (name) =>
                HARNESS_HOOK_FACTS[name].payload.modelEvents === "every" &&
                HARNESS_HOOK_FACTS[name].payload.spelling === "snake_case"
        );

        return named ?? everywhere ?? harnessSpelling("snake_case");
    }

    return harnessSpelling("snake_case");
}

/**
 * Read from the PAYLOAD, never from the environment: a Codex worker spawned from a Claude session inherits every
 * CLAUDE_CODE_* variable. The answer is the hook dialect (`HookPayload.harness`); a Copilot payload keeps the dialect
 * of its spelling, and `detectHookCaller` names Copilot itself.
 */
export function detectHarness(raw: Record<string, unknown>): HarnessName {
    return isCopilotPayload(raw)
        ? harnessSpelling(typeof raw.hookEventName === "string" ? "camelCase" : "snake_case")
        : dialectOf(raw);
}

/** Who ran the hook: the harness of its dialect, or Copilot by its own marks. */
export function detectHookCaller(raw: Record<string, unknown>): HarnessName | "copilot" {
    return isCopilotPayload(raw) ? "copilot" : dialectOf(raw);
}

/** Lower-cased and underscore-stripped, so `hook_event_name` and `hookEventName` agree. */
export function normalizeEvent(value: unknown): string {
    return String(value ?? "")
        .toLowerCase()
        .replace(/_/g, "");
}

/** PostToolUse: the text a shell tool printed (stdout and stderr, or the harness's single output field). */
export function toolOutputText(payload: Pick<HookPayload, "toolResponse">): string {
    const response = payload.toolResponse ?? {};
    return ["stdout", "stderr", "output"]
        .map((field) => response[field])
        .filter((value): value is string => typeof value === "string")
        .join("\n");
}

/**
 * The payload of one hook call. Not wrapped by the profiler: this file is in the import graph of every hook
 * process, and the profiler's import (its config, so `Storage` and the process table) was 27 ms of CPU in each of
 * them, for a line that said this parse takes 0.5 ms (measured 2026-11-10: a hook's start went from 72 ms to 45 ms
 * of CPU without it). `scripts/benchmarks/agent-context/bench.ts` still times it in its own process.
 */
export function parseHookPayload(text: string): HookPayload | null {
    let raw: Record<string, unknown>;

    try {
        const parsed = SafeJSON.parse(text, { strict: true });

        if (typeof parsed !== "object" || parsed === null) {
            return null;
        }

        raw = parsed as Record<string, unknown>;
    } catch {
        // A hook that throws on malformed input blocks the tool call; returning null lets
        // the entrypoint exit 0 and stay out of the way.
        return null;
    }

    const harness = detectHarness(raw);
    const caller = detectHookCaller(raw);
    const turnField = caller === "copilot" ? null : HARNESS_HOOK_FACTS[caller].payload.turnIdField;
    const subagentFields =
        caller === "copilot"
            ? copilotHost.payload.subagentIdFields
            : ["agentId", "agent_id", HARNESS_HOOK_FACTS[caller].payload.subagentIdField ?? ""].filter(Boolean);
    const event = str(raw.hookEventName) ?? str(raw.hook_event_name) ?? "";
    const tool = str(raw.toolName) ?? str(raw.tool_name) ?? "";
    const input = record(raw.toolInput ?? raw.tool_input);
    const response = record(raw.toolResponse ?? raw.tool_response);
    const native = response?.bashEditDiff as { files?: { filePath?: unknown }[] } | undefined;
    const nativeDiffFiles: string[] = [];

    // `native` is a CAST, not a check. A `files` that is a number or a plain object is still
    // non-iterable, and the `for…of` would throw outside the parse `try`, so the entrypoint
    // would exit non-zero on malformed input instead of ignoring it. The same holds per
    // element: `files: [null]` threw on `.filePath`.
    for (const file of Array.isArray(native?.files) ? native.files : []) {
        const path = typeof file === "object" && file !== null ? str(file.filePath) : undefined;

        if (path) {
            nativeDiffFiles.push(path);
        }
    }

    return {
        event,
        tool,
        cwd: str(raw.cwd) ?? process.cwd(),
        sessionId: str(raw.sessionId) ?? str(raw.session_id),
        toolUseId: str(raw.toolUseId) ?? str(raw.tool_use_id),
        command: withoutShims(str(input?.command) ?? (isReplaceTool(tool) ? replaceToolCommand(input) : "")),
        model: str(raw.model) ?? "",
        harness,
        caller,
        ...(turnField && str(raw[turnField]) ? { turnId: str(raw[turnField]) } : {}),
        nativeDiffFiles,
        transcriptPath: str(raw.transcriptPath) ?? str(raw.transcript_path),
        agentTranscriptPath: str(raw.agentTranscriptPath) ?? str(raw.agent_transcript_path),
        lastAssistantMessage: str(raw.lastAssistantMessage) ?? str(raw.last_assistant_message),
        stopHookActive: bool(raw.stopHookActive) ?? bool(raw.stop_hook_active),
        toolInput: input,
        toolResponse: response,
        notificationType: str(raw.notificationType) ?? str(raw.notification_type),
        notificationMessage: str(raw.message),
        prompt: str(raw.prompt),
        // An empty id is the main agent's, as no id is.
        agentId: subagentFields.map((field) => str(raw[field])).find(Boolean) || undefined,
        agentType: str(raw.agentType) ?? str(raw.agent_type),
        asksNoPermission: str(raw.permission_mode) === "bypassPermissions",
        raw,
    };
}

/**
 * The transcript of the agent that made the call. A subagent's payload names the MAIN session's `transcript_path`, so
 * its own is the payload's `agent_transcript_path` (SubagentStop) or the file its harness keeps beside the session
 * (`HookFacts.subagentTranscript`); where the harness names none, the payload's path stands as it is.
 */
function callerTranscriptPath(payload: HookPayload): string | undefined {
    const lead = payload.transcriptPath || undefined;

    if (!payload.agentId || payload.agentTranscriptPath) {
        return payload.agentTranscriptPath || lead;
    }

    const own =
        lead && payload.caller !== "copilot"
            ? HARNESS_HOOK_FACTS[payload.caller].subagentTranscript(lead, payload.agentId)
            : null;
    return own ?? lead;
}

/**
 * What the payload says about its caller, for the agent identity module (`whoIsCalling({ origin: "local", env, hook
 * })`). The cwd is the payload's own, never the `process.cwd()` fallback of `HookPayload.cwd`, and a subagent's
 * transcript is its own (`callerTranscriptPath`), so its model is never its parent's.
 */
export function hookCallerFacts(payload: HookPayload): HookCallerFacts {
    return {
        caller: payload.caller,
        sessionId: payload.sessionId || undefined,
        toolUseId: payload.toolUseId || undefined,
        subagentId: payload.agentId,
        turnId: payload.turnId,
        model: payload.model || undefined,
        transcriptPath: callerTranscriptPath(payload),
        cwd: str(payload.raw.cwd) || undefined,
    };
}
