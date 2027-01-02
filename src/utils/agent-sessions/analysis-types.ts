/**
 * The facts a session analysis reads from one transcript (design 2026-11-01, proposal 2): every model call, every
 * compaction, and the quota readings a transcript carries. Each is a REQUIRED member of `NativeSessionReader.analysis`,
 * implemented by Claude, Codex and Grok (`.claude/rules/agent-transcripts.md`). A provider whose files do not hold a
 * fact answers `{ supported: false, reason }`, never an empty list, so a caller can tell "none happened" from "this
 * harness does not record it".
 */
export type SessionFacts<T> = { supported: true; items: T[] } | { supported: false; reason: string };

/** A workflow agent can have a second transcript written when it was revived. */
export interface SessionLoop {
    id: string;
    kind: "main" | "subagent" | "workflow" | "teammate";
    files: string[];
    agentType: string | null;
    teamName: string | null;
}

export interface LoopSelection {
    main?: boolean;
    agents?: boolean;
}

export type WrittenLifetime = "5m" | "1h" | "mixed" | "none";
export type PauseCause = "tool" | "notification" | "message" | "unknown";

export interface TimedSessionCall extends SessionCall {
    start: string;
    end: string;
    stop: string | null;
    writeTtl: WrittenLifetime;
}

export interface SessionPause {
    callId: string;
    at: string;
    model: string;
    gapMs: number;
    resumed: boolean;
    cause: PauseCause;
    compacted: boolean;
    modelChanged: boolean;
    expected: number;
    cacheRead: number;
    cacheWrite: number;
    /** Estimated old prefix written again, bounded by both missing prefix and actual writes. */
    rewrittenTokens: number;
    /** Lifetime last written before this pause, when the transcript stated it. */
    writeTtl: WrittenLifetime;
    outcome: "hit" | "partial" | "miss";
}

export interface LoopResumes extends SessionLoop {
    calls: TimedSessionCall[];
    pauses: SessionPause[];
}

export interface ContextItem {
    source: string;
    key: string;
    path: string;
    /** Physical line, or 0 for the inferred system prompt and tool definitions. */
    line: number;
    at: string | null;
    /** Estimated from characters / 4, with a flat estimate per image. */
    tokens: number;
    carryCalls: number;
}

export interface LoopContext extends SessionLoop {
    model: string | null;
    calls: number;
    firstCallContext: number | null;
    peakContext: number | null;
    cacheRead: number;
    input: number;
    cacheWrite: number;
    output: number;
    estimatedAtSegmentEnds: number;
    measuredAtSegmentEnds: number;
    excluded: Record<string, number>;
    bashResults: { count: number; tokens: number; bigCount: number; bigTokens: number };
    toolCalls: Record<string, number>;
    compactions: number;
    items: ContextItem[];
}

/** One model call, its tokens split the way every price is: uncached input, cache read, cache write, output. */
export interface SessionCall {
    /** Dedup key inside the transcript: the message or response id, or a synthesized one. */
    id: string;
    /** ISO instant in UTC. */
    t: string;
    model: string;
    /** Billable input that was neither read from nor written to the cache. */
    input: number;
    cacheRead: number;
    cacheWrite: number;
    /** The one-hour share of `cacheWrite` (Claude); absent when the harness does not split it. */
    cacheWrite1h?: number;
    output: number;
    /** A call a sub-agent made inside the lead's transcript (Claude sidechains). */
    sidechain: boolean;
    /** The row sums several requests (a Grok turn), so no single request's prompt size is known. */
    aggregate: boolean;
    /** Cost the harness itself recorded for the call, when it records one. */
    recordedCostUsd?: number;
    /**
     * The service tier the call ran at (Codex `priority`/`flex`, Claude `fast`), which its price depends on; absent
     * when unknown or, for Claude, standard.
     */
    serviceTier?: string;
}

/** A point where the harness replaced the conversation by a summary. */
export interface SessionCompaction {
    /** ISO instant in UTC. */
    t: string;
    /** `auto`, `manual` or the harness's own word; null when the row names none. */
    trigger: string | null;
    /** Context size just before the compaction, when the row states it. */
    preTokens: number | null;
}

/** One reading of a provider quota window that the harness wrote into the transcript (Codex `rate_limits`). */
export interface SessionQuotaReading {
    /** ISO instant in UTC. */
    t: string;
    /** The harness's own slot name (`primary`, `secondary`). */
    slot: string;
    usedPercent: number;
    windowMinutes: number | null;
    /** ISO instant in UTC, or null when the row names no reset. */
    resetsAt: string | null;
}

/** Where a reader stopped in a transcript. JSON-safe, so a caller can store it; only the reader looks inside. */
export interface CallCursor {
    offset: number;
    /**
     * The prefix mark of the bytes whose calls were answered (`readPrefixMark`): a file that was written anew does not
     * match it. It names the bytes before `offset`, and with a held call also those after it. A cursor with another form
     * of mark reads its file whole once.
     */
    mark: string;
    /** The file at the last read (`fileStamp`): equal means that there is nothing to read. Absent: read and check. */
    generation?: string;
    /** What the harness's line parser carries from one line to the next. */
    state?: unknown;
}

export type AppendedCalls =
    | {
          supported: true;
          /**
           * Each id once. An id can come back in a later answer, because its response was still being written: the later
           * call replaces the earlier one and keeps its time.
           */
          calls: SessionCall[];
          cursor: CallCursor;
          /**
           * The id of the first call whose model the harness has not written yet. The cursor stays before it, so later
           * answers repeat the calls from there until the model can be named.
           */
          unnamedFrom?: string;
          /** False: the calls follow the ones the given cursor stood for. True: they are all calls of the file. */
          restarted: boolean;
      }
    | { supported: false; reason: string };

/** The analysis facts of one transcript. Each member reads the file it is given and never writes. */
export interface SessionAnalysisReader {
    contextItems(transcriptPath: string, selection?: LoopSelection): Promise<SessionFacts<LoopContext>>;
    resumes(transcriptPath: string, selection?: LoopSelection): Promise<SessionFacts<LoopResumes>>;
    /** Latest context after output or compaction in a bounded transcript tail. Null when unknown. */
    lastContext(records: readonly Record<string, unknown>[]): number | null;
    /** Every model call, oldest first, each once (a repeated message id keeps its first row). */
    callTrace(transcriptPath: string): Promise<SessionFacts<SessionCall>>;
    /** The calls written since `since`, reading only the new bytes; every call without it. For a poller. */
    appendedCalls(transcriptPath: string, since?: CallCursor): Promise<AppendedCalls>;
    /** Every compaction, oldest first. */
    compactions(transcriptPath: string): Promise<SessionFacts<SessionCompaction>>;
    /** Quota readings the transcript itself carries, oldest first. */
    quotaReadings(transcriptPath: string): Promise<SessionFacts<SessionQuotaReading>>;
}

/** The items of an answer, or an empty list when the harness cannot answer. */
export function factsOf<T>(facts: SessionFacts<T>): T[] {
    return facts.supported ? facts.items : [];
}
