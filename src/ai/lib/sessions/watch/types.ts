import type { AgentStatus } from "@app/hub/lib/agents/types";
import type { AccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";

export const DEFAULT_WATCH_WINDOW = "20m";

/** Where the session list may come from: the resident widget watch's live roster, an own scan, or the first that works. */
export const WATCH_SOURCES = ["auto", "widget-roster", "scan"] as const;
export type WatchSourcePreference = (typeof WATCH_SOURCES)[number];
export type WatchOrigin = Exclude<WatchSourcePreference, "auto">;

/** What a session does now, from the turn state of its transcript. */
/** "closed": the process ended while a turn ran, so the turn can neither go on nor stall. */
export type WatchSessionState =
    | "working"
    | "waiting-for-you"
    | "question"
    | "permission"
    | "stalled"
    | "closed"
    | "unknown";

export interface WatchAgentView {
    id: string;
    name: string | null;
    description: string | null;
    agentType: string | null;
    model: string | null;
    status: AgentStatus;
    startedAt: string | null;
    lastAt: string;
    filePath: string | null;
    provider: AccountProviderAlias;
}

export interface WatchDecisionView {
    id: string;
    number: number;
    title: string | null;
    recommended: string | null;
    options: string[];
}

export interface WatchSessionView {
    sessionId: string;
    provider: AccountProviderAlias;
    title: string | null;
    project: string | null;
    branch: string | null;
    account: string | null;
    cwd: string;
    filePath: string;
    /** The app that hosts the session (`t3`), or null for a terminal, cmux or an IDE. */
    host: string | null;
    /** A process holds the session (an open terminal tab, pane or window), however long ago it wrote. */
    live: boolean;
    /** The time of the newest record of any kind (the file's mtime when no record carries a time), in ms. */
    lastAt: number;
    state: WatchSessionState;
    lastText: string;
    question: string | null;
    /** Changes when a new question or permission dialog opens. */
    questionKey: string | null;
    decisions: WatchDecisionView[];
    agents: WatchAgentView[];
}

export type WatchEventKind =
    | "snapshot"
    | "joined"
    | "turn-end"
    | "question"
    | "permission"
    | "stalled"
    | "ended"
    | "agent-start"
    | "agent-end"
    | "decision";

export interface WatchEvent {
    kind: WatchEventKind;
    at: number;
    /** The session's short tag (`S3`); decision numbers show as `S3-D12`, so two sessions' DECISION 1 read apart. */
    tag: string;
    session: WatchSessionView;
    text?: string;
    agent?: WatchAgentView;
    decision?: WatchDecisionView;
}

/** What the watch remembers of one session between ticks (and between runs, with a state id). */
export interface WatchSessionMemory {
    tag: string;
    state: WatchSessionState;
    textHash: string;
    questionKey: string | null;
    live: boolean;
    agents: Record<string, AgentStatus>;
    decisions: string[];
}

export interface WatchState {
    version: 1;
    nextTag: number;
    sessions: Record<string, WatchSessionMemory>;
}

export function emptyWatchState(): WatchState {
    return { version: 1, nextTag: 1, sessions: {} };
}
