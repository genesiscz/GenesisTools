import type { SessionAnalysisReader } from "../analysis-types";
import type {
    BackwardRead,
    ChangesWindowRead,
    HistoryMetadataRead,
    HistoryRecordRead,
    HistorySourceRecord,
    HistoryStatisticsRead,
    LastPromptRead,
    RowAnchorWalk,
    SpawnLink,
    ToolCallsRead,
} from "../types";
import { noWorkflowReader, type SessionWorkflowReader } from "../workflow-types";

/** `readBackward` for a test reader whose test never walks a session backwards. */
export async function noBackwardRead(): Promise<BackwardRead> {
    return { entries: [], found: false, issues: [] };
}

/** `continuedIn` for a test reader whose sessions are never continued elsewhere. */
export async function noContinuedIn(): Promise<string | undefined> {
    return undefined;
}

/** `currentModel` for a test reader whose sessions never name a model. */
export function noCurrentModel(): string | null {
    return null;
}

/** `lastPrompt` for a test reader whose sessions hold no typed prompt and no timed record. */
export function noLastPrompt(): LastPromptRead {
    return { prompt: null, lastActivityAt: null };
}

/** `classifyPath` for a test reader that no file watcher asks. */
export function classifiesNoPath(): null {
    return null;
}

/** `rowAnchors` for a test reader whose rows carry no native ids. */
export function noRowAnchors(): RowAnchorWalk {
    return () => ({ messageIds: [], toolCallIds: [], turnIds: [] });
}

/** `readToolCalls` for a test reader whose transcripts no hook reads for tool calls. */
export function noToolCalls(): ToolCallsRead {
    return { supported: false, reason: "test reader" };
}

/** `readChanges` for a test reader whose sessions record no file changes. */
export function noSessionChanges(): null {
    return null;
}

/** `analysis` for a test reader whose test never analyses a session: every fact answers that it cannot. */
export const noAnalysis: SessionAnalysisReader = {
    contextItems: async () => ({ supported: false, reason: "test reader" }),
    lastContext: () => null,
    resumes: async () => ({ supported: false, reason: "test reader" }),
    callTrace: async () => ({ supported: false, reason: "test reader" }),
    appendedCalls: async () => ({ supported: false, reason: "test reader" }),
    compactions: async () => ({ supported: false, reason: "test reader" }),
    quotaReadings: async () => ({ supported: false, reason: "test reader" }),
};

/** `workflows` for a test reader whose test never lists a multi-agent run. */
export const noWorkflows: SessionWorkflowReader = noWorkflowReader("test reader");

/** `midWork` for a test reader whose sessions are never asked whether they still work: always finished. */
export function noMidWork(): boolean {
    return false;
}

/** `readStatistics` for a test reader whose provider keeps no statistics: every source answers that it cannot. */
export async function noStatistics(): Promise<HistoryStatisticsRead> {
    return { supported: false, reason: "test reader" };
}

/** `readMetadata` for a test reader whose test never indexes a session: no source names a session. */
export async function noMetadata(): Promise<HistoryMetadataRead> {
    return { metadata: null, issues: [], complete: true };
}

/** `scan` for a test reader whose sessions hold no original records. */
export async function* noRecordScan(): AsyncIterable<HistorySourceRecord> {}

/** `readRecords` for a test reader whose test never hydrates a search match. */
export async function noRecordRead(): Promise<HistoryRecordRead> {
    return { records: [], issues: [], complete: true };
}

/** `readSpawnLink` for a test reader whose sessions were never spawned by another session. */
export async function noSpawnLink(): Promise<SpawnLink | null> {
    return null;
}

export function noChangesWindow(reason: string): () => ChangesWindowRead {
    return () => ({ supported: false, reason });
}
