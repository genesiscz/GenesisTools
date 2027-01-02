import type { CallerRecord } from "@genesiscz/utils/agent/identity/caller-record";
import type { SourceMessage, TranscriptAnchor } from "@genesiscz/utils/agent/source-anchor";
import type { HarnessId } from "@genesiscz/utils/harness/types";
import type { ImageAttachment, ImageAttachmentInput } from "@genesiscz/utils/image/attachments";
import type { NotificationAction } from "@genesiscz/utils/macos/notifications";

/** `message`: an agent-to-user message with no question (`inbox_send`, `tools question message`). */
export type QaTag = "question" | "action" | "directive" | "message";
/** `ask` marks an entry that came from answering a blocking pending form, not a log-after call. */
export type QaSource = "question" | "mcp" | "skill" | "cli" | "ask";
/** The runtime agent name (`AgentRuntimeContext.agent`): Claude is `claude-code`, the other harnesses keep their id. */
export type QaAgent = "claude-code" | Exclude<HarnessId, "claude"> | "copilot" | "unknown";
export interface QaRef {
    type: "commit" | "file" | "url" | "plan";
    value: string;
}

export interface QaEntry {
    id: string;
    ts: number;
    sessionId: string;
    sessionTitle: string | null;
    project: string;
    repoRoot: string;
    cwd: string;
    branch: string | null;
    commitSha: string | null;
    commitMessage: string | null;
    agent: QaAgent;
    isWorktree: boolean;
    worktreePath: string | null;
    aiAgent: string | null;
    agentLabel: string | null;
    tag: QaTag;
    question: string;
    answerMd: string;
    refs: QaRef[];
    attachments?: ImageAttachment[];
    source: QaSource;
    turnUuid: string | null;
    transcriptAnchor?: TranscriptAnchor;
    /** The agent that answered a pending form for the user (question_respond, `tools question answer`); absent otherwise. */
    answeredBy?: CallerRecord;
}

export interface RecordInput {
    projectPath?: string;
    sourceMessage?: SourceMessage;
    question: string;
    answer: string;
    tag: QaTag;
    refs?: QaRef[];
    attachments?: ImageAttachmentInput[];
    agentLabel?: string;
    source: QaSource;
    sessionId?: string;
    project?: string;
    /** The agent that answered for the user, kept on the entry (`QaEntry.answeredBy`). */
    answeredBy?: CallerRecord;
    /**
     * False records the entry without the sinks that interrupt the user (the notification banner, the sound): a
     * delivery that must stay quiet, such as a non-interrupting usage alert in quiet hours. Default true.
     */
    interrupt?: boolean;
    /** Buttons on the notification banner. The entry does not keep them. */
    actions?: NotificationAction[];
}

export interface SinkResult {
    name: string;
    ok: boolean;
    error?: string;
    remedy?: string;
}
export interface RecordResult {
    context: Pick<
        QaEntry,
        | "agent"
        | "sessionId"
        | "project"
        | "repoRoot"
        | "cwd"
        | "branch"
        | "commitSha"
        | "isWorktree"
        | "worktreePath"
        | "transcriptAnchor"
    >;
    id: string;
    sinks: SinkResult[];
    superseded?: string;
    attachments?: ImageAttachment[];
}
