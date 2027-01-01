import type { AccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import type { NativeScan } from "@genesiscz/utils/ai/transcripts/insights-types";
import type { TranscriptTurn } from "@genesiscz/utils/ai/transcripts/types";
import type { SessionTranscript } from "@genesiscz/utils/session-changes/types";
import type { SessionAnalysisReader } from "./analysis-types";
import type { DailyStats, HistoryFileStatistics, SessionMetadataRecord, TokenUsage } from "./cache-types";
import type { SessionWorkflowReader } from "./workflow-types";

/** The records just outside a window of a transcript, oldest first (`NativeSessionReader.windowTurns`). */
export interface WindowContext {
    before: readonly Record<string, unknown>[];
    after: readonly Record<string, unknown>[];
    /** `before` starts at the file's first record; otherwise what came before it is unknown. */
    fromFileStart: boolean;
    /** `after` ends at the file's last record. */
    toFileEnd: boolean;
}

/** One session's file changes as its transcript records them (`NativeSessionReader.readChanges`), and that transcript. */
export interface SessionChangesRead {
    transcriptPath: string;
    transcript: SessionTranscript;
}

export interface ChangesWindowRequest {
    turns: number;
    /** Calls whose final turn must be held. */
    cover?: readonly string[];
    /**
     * The window starts at the last turn before this time (epoch ms) at the latest, so one read holds a whole period.
     * A provider whose ledger keeps no turn times grows the window by `turns` alone.
     */
    since?: number;
    /**
     * Turns that start after this time (epoch ms) may be left out, and are then named in `laterTurns`. A provider that
     * cannot bound the end of its window reads to the end and leaves none out.
     */
    until?: number;
}

export interface WindowWriter {
    callId: string;
    at: number | null;
    wildcard: boolean;
}

export interface SessionChangesWindow extends SessionChangesRead {
    earlierTurns: ReadonlySet<string>;
    /** Turns after the window's end (`ChangesWindowRequest.until`): neither read nor computed. */
    laterTurns: ReadonlySet<string>;
    editedDirs: readonly string[];
    shellCalls: ReadonlySet<string>;
    /** Completed named commands with an explicit result turn. A log-only row for one belongs to that turn. */
    finishedShellTurns?: ReadonlyMap<string, string>;
    writersOf(path: string): readonly WindowWriter[];
    complete: boolean;
    windowTurns: number;
    sessionTurns: number;
    lateResultCovers?: number;
    /** Rechecks the canonical transcript, its contributing files and checkpoint backups before reusing an answer. */
    unchanged?: () => boolean;
}

export type ChangesWindowRead =
    | { supported: true; window: SessionChangesWindow }
    | { supported: false; reason: string };

export type AgentKind = AccountProviderAlias;

export interface AgentSession<Kind extends string = AgentKind> {
    kind: Kind;
    sessionId: string;
    cwd: string;
    title: string;
    summary?: string;
    prompt?: string;
    mtime: Date;
    filePath: string;
    project?: string;
    projectDirectory?: string;
    /**
     * Only ever set by a caller that knows the account out of band, such as a cmux pin. It is
     * never populated from the index: the shared engine refuses to infer historical account
     * ownership from whichever account happens to be logged in now, so an unset value means
     * "unknown", not "none".
     */
    account?: string | null;
    /** Canonical native home, independent of whichever account is logged in now. */
    sourceHome?: string;
    /** Provider + session id + canonical source home; stable across rollout moves. */
    sourceKey?: string;
    archived?: boolean;
    isSubagent?: boolean;
    createdAt?: Date;
    gitBranch?: string;
}

export interface AgentSearchFilters {
    query?: string;
    /** Absolute working directory; compared exactly. */
    cwd?: string;
    /** Project leaf name (the last path segment of the cwd); compared exactly. */
    project?: string;
    all?: boolean;
    since?: Date;
    until?: Date;
    limit?: number;
    exact?: boolean;
    regex?: boolean;
    file?: string;
    files?: string[];
    tool?: string;
    context?: number;
    summaryOnly?: boolean;
    /** How much of a session's own words a `summaryOnly` match carries (default 1200). */
    matchedChars?: number;
    /**
     * A second test of the text that `query` matched (titles, summary, the owner's words). It runs before `limit`, so a
     * match that the caller would drop takes no place of one that it keeps.
     */
    accepts?: (text: string) => boolean;
    /**
     * "Conversation topics" means the sessions that have one: keep only rows with a summary or a
     * custom title, BEFORE the limit is applied, so a topic listing is not filled with
     * first-prompt fallbacks while titled conversations fall off the end.
     */
    titledOnly?: boolean;
    agentsOnly?: boolean;
    excludeAgents?: boolean;
    excludeThinking?: boolean;
    excludeSessions?: string[];
    commitHash?: string;
    commitMessage?: string;
    conversationDate?: Date;
    conversationDateUntil?: Date;
    sortByRelevance?: boolean;
    /**
     * Stop at the ripgrep gate: answer a content query with the metadata rows of the sessions
     * whose transcript contains it, and parse no transcript at all. A resume picker needs only
     * that; placing the matches inside eleven large sessions cost 12 s and showed nothing.
     */
    candidatesOnly?: boolean;
    /**
     * The listing's time window as a file mtime (epoch ms): only sessions touched at or after it
     * are refreshed and read. `--hours 24` used to refresh and decode all 12,322 Claude sessions
     * and keep 50 of them; the window belongs in the refresh and in the SQL, not in a filter after.
     */
    mtimeFrom?: number;
    /** Catalog only: exact transcript paths, applied before refresh, SQL decoding and row hydration. */
    filePaths?: string[];
    /** Catalog only: native parent ids of indexed sub-agents. */
    parentNativeIds?: string[];
    /**
     * Catalog only: the order `limit` cuts by. `"firstTimestamp"` (the default) keeps the sessions that started last,
     * `"mtime"` the ones written last, so a long session that is still being written keeps its place. The refresh is
     * bounded to the newest transcripts by mtime either way.
     */
    catalogOrder?: "firstTimestamp" | "mtime";
    /** With `mtimeFrom`: also the N newest sessions by mtime whatever their age (the `--min` top-up). */
    newest?: number;
    signal?: AbortSignal;
    /** Limits a cached search to the adapter's configured native roots. */
    sourceRoots?: string[];
}

export interface AgentSearchHit<Kind extends string = AgentKind> extends AgentSession<Kind> {
    matchedText?: string;
    matchedEntries?: NativeHistoryEntry[];
    contextEntries?: NativeHistoryEntry[];
    relevanceScore?: number;
    sourceRecords?: NativeSourceRecord[];
}

export interface AgentSessionAdapter<Kind extends string = AgentKind> {
    kind: Kind;
    list(filters: AgentSearchFilters): Promise<AgentSession<Kind>[]>;
    /** What is already indexed, with no discovery, sync or write. Empty when nothing is indexed. */
    listCached?(filters: AgentSearchFilters): Promise<AgentSession<Kind>[]>;
    /** Indexed sessions still carrying the identity the one-way migration synthesized. */
    unresolvedIdentities?(): Promise<number>;
    search(filters: AgentSearchFilters): Promise<AgentSearchHit<Kind>[]>;
    sync?(options?: { rebuild?: boolean; signal?: AbortSignal }): Promise<NativeIndexSyncResult>;
    /** Aggregate pass; separate from `sync`, which only refreshes metadata. */
    refreshStatistics?(options?: { force?: boolean; signal?: AbortSignal }): Promise<{ coverage: string }>;
    status?(): Promise<NativeIndexStatus>;
}

export interface NativeHistoryEntry {
    line: number;
    role: "user" | "assistant" | "tool" | "thinking" | "system";
    text: string;
    /** Canonical flattened tool values for phrase matching; original text remains available. */
    searchText?: string;
    tool?: string;
    toolEvent?: "call" | "result";
    /** Call input values only; file filters must not mistake result prose for an input. */
    inputText?: string;
    /** A tool call's own id (Claude `tool_use.id`, Codex `call_id`, Grok tool call id), on calls only. */
    callId?: string;
    paths: string[];
    commits: string[];
    timestamp?: string;
}

/** One tool call a transcript names, in the shape the shared readers of tool inputs use (the diff mention index). */
export interface NativeToolCall {
    tool: string;
    input: unknown;
    /** The folder the call ran in, so a relative path in its input resolves. */
    cwd: string;
    /** When the call was made (epoch ms); absent where the harness writes no time for it. */
    at?: number;
}

/** A session whose transcript grew at or after a moment, and the folder it works in (`NativeSessionReader.activeSince`). */
export interface ActiveSession {
    sessionId: string;
    /** Its working folder as the harness recorded it, absolute. */
    cwd: string;
    /** When it last worked (its transcript or registry entry last changed), epoch ms. */
    at: number;
}

/** What `activeSince` answers: the sessions at work since a moment, or why the provider cannot say. */
export type ActiveSessionsRead = { supported: true; sessions: ActiveSession[] } | { supported: false; reason: string };

/** What `readToolCalls` answers: the calls since an offset, or why the provider keeps none this way. */
export type ToolCallsRead =
    | {
          supported: true;
          calls: NativeToolCall[];
          /** Where the next read starts: after the last complete row (a row still being written is left for it). */
          offset: number;
          /** Rows skipped and caps hit, with what they hid, for the caller's log. */
          issues: NativeSourceIssue[];
      }
    | { supported: false; reason: string };

export interface NativeSourceIssue {
    path: string;
    message: string;
    code?: "root-missing";
}
export interface NativeSessionSource<Kind extends string = AgentKind> {
    kind: Kind;
    root: string;
    sourceHome: string;
    filePath: string;
    dataPaths: string[];
    metadataPaths: string[];
    /** Raw text sources that can conservatively prefilter this session without false negatives. */
    searchPaths?: string[];
    /** Optional telemetry inputs used only by explicit statistics refresh, including absent paths. */
    statisticsPaths?: string[];
    /** Relevant per-thread metadata/projection signature, avoiding whole-home invalidation. */
    metadataFingerprint?: string;
    metadata?: Partial<AgentSession<Kind>>;
}
export interface NativeSourceRecord {
    line: number;
    data: string;
}
export interface NativeTranscript<Kind extends string = AgentKind> {
    session: AgentSession<Kind>;
    entries: NativeHistoryEntry[];
    issues: NativeSourceIssue[];
    records?: NativeSourceRecord[];
}
export interface NativeSessionImportContext {
    targetHome: string;
    nativeClient?: { request<T>(method: string, params?: unknown): Promise<T> };
}
export interface NativeSessionImportResult {
    sessionId: string;
    sourceSessionId: string;
    targetHome: string;
    copied: boolean;
}

export type BoundedMetadataField =
    | "customTitle"
    | "summary"
    | "firstPrompt"
    | "allUserText"
    | "firstTimestamp"
    | "lastTimestamp";

/** Compact source metadata. Original content remains behind the reader's record locators. */
export interface HistoryMetadataRecord extends SessionMetadataRecord {
    providerId: string;
    sourceKey: string;
    sourceHome: string;
    nativeId: string;
    parentNativeId?: string;
    root: string;
    projectDirectory?: string;
    lastTimestamp?: string;
    archived: boolean;
    resumeMode: "native" | "unsupported";
    boundedFields: BoundedMetadataField[];
    /** Actual storage byte cuts, separate from intentional corpus/window bounds. */
    storageTruncatedFields?: BoundedMetadataField[];
}

export interface HistoryMetadataRead {
    metadata: Omit<HistoryMetadataRecord, "providerId" | "sourceKey"> | null;
    issues: NativeSourceIssue[];
    complete: boolean;
}

/** Zero-based dense position among valid original records, including records with no searchable entries. */
export interface HistorySourceRecord {
    position: number;
    /** Opaque to the shared engine; resolved only by this source's reader. */
    locator: string;
    timestamp?: string;
    role?: NativeHistoryEntry["role"];
    metadataChanges?: {
        sessionId?: string;
        customTitle?: string;
        summary?: string;
        gitBranch?: string;
        cwd?: string;
    };
    entries: NativeHistoryEntry[];
    original: string;
}

export interface HistoryRecordRead {
    records: HistorySourceRecord[];
    issues: NativeSourceIssue[];
    complete: boolean;
}

/** What one transcript contributes to the statistics tables. */
export interface SupportedHistoryStatistics {
    supported: true;
    summary: HistoryFileStatistics;
    /** Exact event-date token buckets for uncached compatibility facades; persisted daily contributions keep provider semantics. */
    dailyTokens?: Record<string, TokenUsage>;
    days: Array<Omit<DailyStats, "tokenUsage"> & { tokenUsage: DailyStats["tokenUsage"] | null }>;
    issues: NativeSourceIssue[];
    complete: boolean;
}

/**
 * `readStatistics`'s answer. A provider whose files carry no statistics answers `{ supported: false, reason }` from
 * the member, and the refresh then reports coverage "unsupported"; the member is never left out.
 */
export type HistoryStatisticsRead = SupportedHistoryStatistics | { supported: false; reason: string };

export interface HistoryReadOptions {
    signal?: AbortSignal;
    /** readMetadata only: transient full summary fields for source-backed query fallback; never stored uncapped. */
    fullSummaryFields?: boolean;
    /** Streaming scans report skipped records so callers can expose incomplete results. */
    onIssue?: (issue: NativeSourceIssue) => void;
}

export interface HistoryDiscoveryOptions {
    /** Exact transcripts: direct logical lookup or a capped root-link probe, never a tree walk or complete root. */
    filePaths?: string[];
    excludeAgents?: boolean;
    agentsOnly?: boolean;
    project?: string;
    /** Only discover transcripts whose file mtime is at or after this epoch in milliseconds. */
    mtimeFrom?: number;
    signal?: AbortSignal;
}

/** What `readBackward` reads: a session from its end, back to the first entry `until` accepts. */
export interface ReadBackwardOptions {
    /** Reading backwards, the walk stops at the first entry this accepts; that entry is returned too. */
    until: (entry: NativeHistoryEntry) => boolean;
    /** Keep all entries of the boundary message row, including earlier text blocks needed as context. */
    includeBoundaryMessage?: boolean;
    /** At most this many bytes from the end (default `READ_BACKWARD_MAX_BYTES`). */
    maxBytes?: number;
    /**
     * Read only from this absolute byte offset to the end: an earlier read's `endOffset`, so each row is read once
     * across reads. Reaching it is a clean end (no issue; `found` stays false unless `until` accepted an entry).
     */
    fromOffset?: number;
    signal?: AbortSignal;
}

/** What `readForward` reads: a session from a byte offset to its end, oldest row first. */
export interface ReadForwardOptions {
    /** The absolute byte offset to start at: 0, or an earlier read's `endOffset` of the same file. */
    fromOffset: number;
    /**
     * Only rows whose raw text holds one of these strings are parsed: a cheap filter before the parse. A row that
     * passes it still goes through the provider's own parse, so a feature never names a record field here.
     */
    contains?: readonly string[];
    signal?: AbortSignal;
}

/** One source row of a forward read, with the entries the provider made of it. */
export interface ForwardRow {
    /**
     * The row's stable key in its provider: Claude's row `uuid` (what a transcript scroll targets), else `@<offset>`
     * for providers whose rows carry no id (Codex, Grok).
     */
    key: string;
    /** Where the row starts in the file. */
    offset: number;
    /** `line` on these is the row's place among the rows this read returned (1-based), not a line of the file. */
    entries: NativeHistoryEntry[];
}

export interface ForwardRead {
    rows: ForwardRow[];
    /**
     * The file read and its inode and length when the read began, before any byte was read; null when it could not be
     * opened. A caller that keeps `endOffset` keeps this identity beside it and starts again at 0 when it changes.
     */
    file: { path: string; ino: number; size: number } | null;
    /** Where the next read starts: the length when this read began, or the start of a last row still being written. */
    endOffset: number;
    issues: NativeSourceIssue[];
}

export interface TurnBoundary {
    /** Stable within an append-only transcript, including providers without prompt timestamps. */
    key: number;
    timestamp?: string;
}

export interface BackwardRead {
    /** In conversation order, oldest first. `line` counts back from the end of the file: -1 is the last line. */
    entries: NativeHistoryEntry[];
    /** Whether `until` accepted an entry; false when the walk reached the start of the file or `maxBytes`. */
    found: boolean;
    issues: NativeSourceIssue[];
    /**
     * Where a later read's `fromOffset` starts: the source's length when this read began, or the start of its last row
     * when that row was still being written. Absent when the reader cannot tell.
     */
    endOffset?: number;
    /**
     * Where the newest row with an assistant entry starts. A later read from here keeps the reply that a bare answer
     * (`b)`) refers to, which a read from `endOffset` would cut off. Absent when the read held no assistant entry.
     */
    lastAssistantOffset?: number;
}

export interface NativeDialogPermission {
    tool: string;
    at: string;
}

/** One file a pending call would change: its path, and the replaced and new text or the whole new content. */
export interface PendingCallFileChange {
    path: string;
    /** What the call does to the file, when its input says so (a patch's Add, Update and Delete sections). */
    operation?: "add" | "update" | "delete";
    /** The file's new path, when the call also renames it (a patch's `*** Move to:` line). */
    movedTo?: string;
    /** `-` and `+` lines for a replacement; absent for a whole-file write. */
    diff?: string;
    /** The whole new content of a write; absent for a replacement. */
    content?: string;
}

/**
 * What a pending tool call would do, normalized from its input: a shell command (with the folder it runs in when the
 * transcript names one), file changes, a plan to approve, or any other tool's input as one JSON line.
 */
export type PendingCallDetail =
    | { kind: "command"; command: string; cwd?: string; description?: string }
    | { kind: "file-change"; changes: PendingCallFileChange[] }
    | { kind: "plan"; plan: string }
    | { kind: "tool"; input: string };

/** The newest tool call of a transcript that has no result yet (`NativeSessionReader.dialog.pendingCall`). */
export interface PendingToolCall {
    /** The harness's own call id (`toolu_…`, `call_…`, `call-…`). */
    callId: string;
    /** The tool's name as the harness writes it (`Bash`, `exec`, `run_terminal_command`). */
    tool: string;
    /** ISO time the call was written, when the record carries one. */
    at?: string;
    detail: PendingCallDetail;
}

/** The native ids one transcript row carries, for matching a source anchor (a message, a tool call, a turn). */
/** What a file under a session root is (`NativeSessionReader.classifyPath`). */
export interface SessionPathRole {
    /** Whose file it is: a session's own, or one of its sub-agents' (written beside the session, Claude). */
    owner: "session" | "subagent" | "teammate";
    teamName?: string;
    /** The transcript itself, or a metadata file beside it (a sub-agent's `.meta.json`, Grok's `summary.json`). */
    file: "transcript" | "sidecar";
    /** The session the file belongs to (a sub-agent's own id); null when the path names none (an index of many). */
    sessionId: string | null;
    /** The lead session of a sub-agent's file; null for a session's own file. */
    parentSessionId: string | null;
    /** A sub-agent below another agent (a workflow's agents), which the agents tree does not read directly. */
    nested: boolean;
}

/** Which session started this one (`NativeSessionReader.readSpawnLink`): a sub-agent's spawner. */
export interface SpawnLink {
    /** The session that started this one. */
    parentSessionId: string;
    /** How deep below the conversation's first session the spawn sits (1: started by the lead). */
    depth?: number;
    /** The role the spawner gave it (Codex `agent_role`). */
    role?: string;
    /** The name the harness gave it (Codex `agent_nickname`). */
    nickname?: string;
    /** The task path the spawner gave it (Codex `agent_path`, such as `/root/review_fixes`). */
    agentPath?: string;
}

export interface RowAnchorIds {
    messageIds: string[];
    toolCallIds: string[];
    /** The turn the row belongs to; more than one when the row and the open turn disagree. */
    turnIds: string[];
}

/**
 * Names the ids of each row of one walk, oldest row first. `gapBefore` says rows were skipped before this one, so a
 * turn left open by an earlier row no longer encloses it.
 */
export type RowAnchorWalk = (row: Record<string, unknown>, gapBefore: boolean) => RowAnchorIds;

/** `NativeSessionReader.lastPrompt`: the newest prompt a person typed, and the time of the newest record. */
export interface LastPromptRead {
    /** One line, at most `LAST_PROMPT_MAX_CHARS` characters; null when the bounded tail holds no typed prompt. */
    prompt: string | null;
    /** Epoch ms of the newest record of the session's own chain; null when its rows carry no time or none was read. */
    lastActivityAt: number | null;
}

export interface ContinuedInOptions {
    /** How many bytes of the end of the source to read; the pointer is its last row. Default 64 KB. */
    maxBytes?: number;
}

/**
 * One coding agent's native sessions (Claude, Codex, Grok). Every fact a feature reads from a transcript is a member
 * here, implemented by each provider from its own format, so a feature never parses a transcript itself
 * (`.claude/rules/agent-transcripts.md`). A required member makes a new provider name what it cannot answer.
 */
export interface NativeSessionReader<Kind extends string = AgentKind> {
    /** The auxiliary dialog log for this harness, and its normalized pending permission. */
    readonly dialog: {
        eventLogPath(transcriptPath: string): string | null;
        openPermission(records: readonly Record<string, unknown>[]): NativeDialogPermission | null;
        /** True or false when native liveness is known, null when this provider cannot establish it. */
        sessionAlive(transcriptPath: string, sessionId: string): boolean | null;
        /** The registry owning a transcript, when this provider has one. */
        registryDirectory(transcriptPath: string): string | null;
        /**
         * The newest tool call in these transcript records (a tail, oldest first) that has no result yet, with its
         * input normalized (`pending-call.ts`). Paired with an open permission or plan dialog it is what the dialog
         * asks to allow (M9 pending approvals); on its own it may simply be a tool that is still running.
         */
        pendingCall(records: readonly Record<string, unknown>[]): PendingToolCall | null;
    };
    /**
     * A window of native records (oldest first) to turns. `context` holds the records the caller read around the window,
     * so a reader can complete what the window cuts: a Claude response is one row per content block, and its usage
     * belongs on its first row with its last row's figures. A reader whose turns need nothing outside the window
     * ignores it.
     */
    windowTurns(values: Record<string, unknown>[], context?: WindowContext): TranscriptTurn[];
    /**
     * A line too long for a transcript window (over 64 KB), cut to the record `windowTurns` needs of it without
     * decoding the whole line, or null when a window loses nothing of a neighbouring turn by skipping it.
     */
    windowRow(line: Buffer): Record<string, unknown> | null;
    /**
     * The facts a session analysis reads from one transcript: its model calls, its compactions and the quota
     * readings it carries (`analysis-types.ts`). A harness whose files lack a fact answers `supported: false` with the
     * reason, so `tools ai sessions report`, `spend waste` and `limits drift` never parse a format themselves.
     */
    readonly analysis: SessionAnalysisReader;
    /**
     * The multi-agent runs a session started (Claude Code's Workflow tool) and their agents, which live outside the
     * session's direct sub-agents (`workflow-types.ts`). A harness with no such tool answers `supported: false` with
     * the reason, so a cross-provider listing never prints "0 runs" for it as if none ran.
     */
    readonly workflows: SessionWorkflowReader;
    /**
     * The newest entries of a session, read from the end of its source back to the first entry `options.until`
     * accepts: the conversation after a known point (a decision's ask) without reading the whole file.
     */
    readBackward(source: NativeSessionSource<Kind>, options: ReadBackwardOptions): Promise<BackwardRead>;
    readTurnBoundary(
        source: NativeSessionSource<Kind>,
        options: Omit<ReadBackwardOptions, "until">
    ): Promise<TurnBoundary | null>;
    /**
     * The rows of a session from `options.fromOffset` to its end, each with its stable key: an incremental scan that
     * reads only what was appended since the last one (the question tool's decision rows).
     */
    readForward(source: NativeSessionSource<Kind>, options: ReadForwardOptions): Promise<ForwardRead>;
    /**
     * The id of the session this one continued in, when the harness closed it with a pointer to its successor
     * (Claude Code writes a trailing `continued-in` row when the ← key or `/background` moves a conversation to a new
     * id); undefined when the session was not continued or the provider keeps no such pointer. A feature that follows
     * a session to its live id (the cache band chip, `tools claude cmux focus`) asks here and never reads the row.
     */
    continuedIn(source: NativeSessionSource<Kind>, options?: ContinuedInOptions): Promise<string | undefined>;
    /**
     * The model a session runs now, read from a bounded window of its transcript (a sub-agent's own transcript
     * answers with the sub-agent's model), or null when the window names none or the file cannot be read. Claude and
     * Codex read the tail (`readers/session-model.ts`); Grok's rows name no model, so its `summary.json` answers. The
     * same function is each harness's `HookFacts.currentModel`, so a hook reads it without loading a reader.
     */
    currentModel(transcriptPath: string): string | null;
    /**
     * What the user last typed in a session, and when the newest record of its own chain was written, from a bounded
     * tail of its transcript (`readers/session-prompt.ts`: 64 KiB, doubled up to 1 MiB while an answer is missing; a
     * cap that hides one is logged). Only the user's own words count: a tool result, a harness notice, injected context
     * (AGENTS.md, the environment, a skill list) and a compaction summary are skipped, since nobody typed them. The
     * prompt is cleaned to one line and cut to `LAST_PROMPT_MAX_CHARS`. Claude reads its `user` rows, Codex its
     * `UserMessage` and `user_message` events, Grok its `user` rows that carry no `synthetic_reason`. Grok's rows
     * carry no time, so its `lastActivityAt` is null and a caller falls back to the file time. `tools <agent> who`
     * asks here and never parses a transcript itself.
     */
    lastPrompt(transcriptPath: string): LastPromptRead;
    /**
     * The tool calls a transcript gained since `fromOffset`, each with its tool, input, folder and time, and the
     * offset the next read starts at. Synchronous and bounded (a read that starts far behind takes only the newest
     * 16 MiB and says so in `issues`), so a hook can run it on every call: the Bash pre phase feeds the diff mention
     * index from it. The same function is each harness's `HookFacts.readToolCalls`, so a hook reads it without
     * loading a reader. `{ supported: false, reason }` where the harness keeps no tool calls a hook can read this way.
     */
    readToolCalls(transcriptPath: string, fromOffset: number): ToolCallsRead;
    /**
     * The sessions that worked at or after `since` (epoch ms), each with its working folder. Cheap and synchronous:
     * file times, a registry entry or one head record per session, never a whole transcript, so a hook can ask it.
     * The diff hook asks every harness which agent could have written a file while a command ran, so a writer that
     * runs no hook (a Codex thread in T3) still counts. The same function is each harness's `HookFacts.activeSince`.
     * `{ supported: false, reason }` where the harness keeps no such trace.
     */
    activeSince(since: number): ActiveSessionsRead;
    /**
     * Whether the agent was still working when its transcript was last written, from the parsed records of the
     * transcript's tail (oldest first). An empty list counts as working: the file holds only a spawn with no answer
     * yet. Claude reads its last conversation record (`readers/claude-mid-work.ts`; a teammate that approved its
     * shutdown is done); Codex and Grok ask their turn-state dialect whether the newest turn has ended. The sub-agent
     * listing asks here and never parses a record itself.
     */
    midWork(records: readonly Record<string, unknown>[]): boolean;
    /**
     * Native data for session insights, or null when the provider has no additional data. It folds the session file's
     * lines one at a time (a whole text also works), so a multi-GB session is never held as one string.
     */
    scanInsights:
        | ((lines: string | Iterable<string>) => { native: NativeScan | null; defaultModel: string | null })
        | null;
    /**
     * What a file under one of `roots()` is to this reader, from its path relative to that root: a session's
     * transcript, a sub-agent's, or the metadata beside one; null for a file that `discover` and `read` never read (a
     * provider's side files, such as Grok's event and signal logs). A file watcher asks before it refreshes a listing,
     * and the hub asks it for a sub-agent's lead instead of slicing the path. The cases are pinned by the shared
     * fixtures in `readers/fixtures/session-paths.json`.
     */
    classifyPath(relativePath: string, root?: string): SessionPathRole | null;
    /**
     * The session that started this one, or null for a session nobody spawned or a provider whose files name no
     * spawner. Codex reads its rollout's `session_meta` header (`codexSpawnLink`, which the usage context shares);
     * Claude answers from the sub-agent folder layout (`classifyPath`); Grok's sub-agent files keep no lead id, so
     * its reader answers null. The hub's agents tree asks here and never parses a header itself.
     */
    readSpawnLink(source: NativeSessionSource<Kind>): Promise<SpawnLink | null>;
    /**
     * A new walk that names the native ids of each row of this provider's transcript (a source anchor's message id,
     * tool call id and turn id), oldest row first. Stateful: a Codex row names its turn only where the turn starts.
     */
    rowAnchors(): RowAnchorWalk;
    /**
     * The file changes one session's transcript records, normalized for `@genesiscz/utils/session-changes` (its turns
     * and tool calls with the paths each wrote), and the transcript it read; null when this provider has no transcript
     * for `sessionId`. Claude reads its main and sub-agent transcripts, Codex its rollout's patch items. No Grok parser
     * reads file changes, so its reader answers null and a Grok session is judged from the change log alone.
     * `loadSessionChanges` asks each provider in turn and never parses a transcript itself.
     */
    readChanges(sessionId: string): SessionChangesRead | null;
    /** Newest prompt turns plus the session-wide facts needed to judge the same changes as readChanges.
     * Null when the provider has no transcript for this session. */
    readChangesWindow(sessionId: string, request: ChangesWindowRequest): ChangesWindowRead | null;
    importSession?(
        session: AgentSession<Kind>,
        context: NativeSessionImportContext
    ): Promise<NativeSessionImportResult>;
    kind: Kind;
    parserVersion: string;
    /** Native title/summary metadata may contain searchable text absent from original conversation records. */
    searchMetadata?: boolean;
    /** Each scanned record's searchable text comes only from its own source line. */
    lineLocalRecords?: boolean;
    /** Scanned records never carry `metadataChanges`, so a session's metadata after a scan is its indexed row. */
    scanKeepsMetadata?: boolean;
    /** The session's metadata row, read from its transcript and sidecars. */
    readMetadata(source: NativeSessionSource<Kind>, options?: HistoryReadOptions): Promise<HistoryMetadataRead>;
    /** Every original record of the session, oldest first, with its searchable entries. */
    scan(source: NativeSessionSource<Kind>, options?: HistoryReadOptions): AsyncIterable<HistorySourceRecord>;
    /** The original records a search matched, found again by the locators `scan` gave them. */
    readRecords(
        source: NativeSessionSource<Kind>,
        options: HistoryReadOptions & { locators: string[] }
    ): Promise<HistoryRecordRead>;
    /** One transcript's statistics contribution, or `{ supported: false, reason }` when the provider keeps none. */
    readStatistics(source: NativeSessionSource<Kind>, options?: HistoryReadOptions): Promise<HistoryStatisticsRead>;
    roots(): string[];
    discover(
        roots: string[],
        options?: HistoryDiscoveryOptions
    ): Promise<{
        sources: NativeSessionSource<Kind>[];
        issues: NativeSourceIssue[];
        completeRoots: string[];
        /**
         * Files that exist on disk but were deliberately dropped in favour of another copy of the
         * same session (Claude's per-project duplicates). The sync removes their index rows: a
         * row nobody re-reads keeps its pre-index identity forever and counts as unresolved.
         */
        displaced?: string[];
    }>;
    read(source: NativeSessionSource<Kind>, signal?: AbortSignal): Promise<NativeTranscript<Kind>>;
}
export interface NativeIndexStatus {
    initialized?: boolean;
    sessions: number;
    messages: number | null;
    sources: number;
    issues: NativeSourceIssue[];
}
export interface NativeIndexSyncResult extends NativeIndexStatus {
    parsed: number;
    unchanged: number;
    removed: number;
}

/**
 * What a listing reads of a refresh: what it changed and the source issues on record. The index counts of
 * `NativeIndexStatus` are left out, because counting them scans every row of the provider (7.5 ms for 24,638
 * Claude transcripts) and no listing shows them.
 */
export type NativeIndexChanges = Pick<NativeIndexSyncResult, "parsed" | "unchanged" | "removed" | "issues">;

/** The reader members a provider's history module implements itself; the provider's reader spreads them in. */
export type HistoryOperations<Kind extends AgentKind> = Pick<
    NativeSessionReader<Kind>,
    | "parserVersion"
    | "readMetadata"
    | "scan"
    | "readRecords"
    | "readBackward"
    | "readTurnBoundary"
    | "readForward"
    | "continuedIn"
    | "currentModel"
    | "lastPrompt"
    | "readToolCalls"
    | "scanInsights"
    | "rowAnchors"
>;
