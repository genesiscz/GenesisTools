export type HandoffStatus = "open" | "claimed" | "done" | "cancelled";

export interface HandoffTarget {
    sessionId?: string;
    sessionName?: string;
    /**
     * Intended RECIPIENT harness — claude | codex | grok | copilot (see
     * `src/handoff/targeting.ts`). Never the author's harness: that is
     * `postedBy.agent` / `postedByContext.agent`, which the fold stamps from the
     * posting session and which this field must never be confused with.
     */
    agent?: string;
}

export interface HandoffTaskInput {
    id?: string;
    text: string;
    acceptanceCriteria?: string;
    /**
     * The task's plan, as `tools work add` takes it (w_otrhv5dg): the day it starts and is due (YYYY-MM-DD) and its
     * hours. The fold ignores them; the work store's shadow ingest keeps them on the task's item.
     */
    start?: string;
    due?: string;
    estimate?: number;
    /**
     * The id of an existing work item this task is a copy of (`tools work handoff --from`, `add --under`). The fold
     * ignores it; the work store's shadow ingest reads it, so a task never becomes a second item.
     */
    item?: string;
}

export interface HandoffProof {
    answer: string;
    commitIds?: string[];
    context?: string;
    attachmentIds?: string[];
}

/** Compact who-did-it stamp kept on tasks/comments/claims (full context lives on the event). */
export interface HandoffActor {
    sessionId: string | null;
    sessionName: string | null;
    agent: string;
    via?: string;
}

export interface HandoffTask {
    id: string;
    text: string;
    acceptanceCriteria?: string;
    checked: boolean;
    proof?: HandoffProof;
    checkedBy?: HandoffActor;
    checkedTs?: string;
    denied: boolean;
    deniedReason?: string;
    deniedBy?: HandoffActor;
    deniedTs?: string;
}

export interface HandoffClaim {
    sessionId: string | null;
    sessionName: string | null;
    branch: string | null;
    cwd: string | null;
    claimedAt: string;
    via: "target-match" | "explicit";
    /** Copied from claim event `by` at fold — null on historical rows until rebuild. */
    repoRoot: string | null;
    commitSha: string | null;
    /** Copied from claim event `by` — enables human-owner claim identity (agent === "human"). */
    agent: string;
}

export interface HandoffComment {
    text: string;
    attachmentIds?: string[];
    by: HandoffActor;
    ts: string;
}

export interface HandoffAttachment {
    attachmentId: string;
    filename: string;
    mime: string;
    bytes: number;
    taskId?: string;
    note?: string;
    by: HandoffActor;
    ts: string;
    missing?: boolean;
}

/**
 * The `by` stamp on every event — AgentContext subset per spec §6.1, plus
 * `via: "dashboard"` for owner-authority UI events (agent: "human").
 */
export interface HandoffEventBy {
    sessionId: string | null;
    sessionTitle: string | null;
    agent: string;
    aiAgent: string | null;
    branch: string | null;
    cwd: string | null;
    repoRoot: string | null;
    project: string | null;
    commitSha: string | null;
    isWorktree: boolean;
    via?: "dashboard";
}

interface HandoffEventBase {
    ts: string;
    /**
     * Per-event correlation nonce: fold outcomes are persisted keyed by uid so the
     * appending process can report truthful results even when a CONCURRENT process
     * folded its batch first (spec §6.1 rules 2+4). Semantically inert for the fold.
     */
    uid: string;
    id: string;
    by: HandoffEventBy;
    /**
     * Poster credential echo for editId-authorized mutations — must live in the
     * event so a rebuild folds to the same accept/reject decisions (§6.1 rules 1+6).
     */
    editId?: string;
}

export type HandoffEvent =
    | (HandoffEventBase & {
          ev: "post";
          editId: string;
          title: string;
          /** Final slug, resolved by the caller (supplied or title-derived) — the fold only copies it. */
          name?: string;
          description?: string;
          tasks: HandoffTaskInput[];
          target?: HandoffTarget;
          refs?: string[];
          /**
           * The project the poster named, already resolved to a project name. Wins over
           * `by.project` (the poster's own folder), which stays the poster's real context.
           */
          project?: string;
      })
    | (HandoffEventBase & { ev: "claim"; via: "target-match" | "explicit" })
    | (HandoffEventBase & { ev: "unclaim" })
    | (HandoffEventBase & { ev: "check_task"; taskId: string; proof: HandoffProof; force?: boolean })
    | (HandoffEventBase & { ev: "uncheck_task"; taskId: string })
    | (HandoffEventBase & { ev: "deny_task"; taskId: string; reason: string; force?: boolean })
    | (HandoffEventBase & { ev: "undeny_task"; taskId: string })
    | (HandoffEventBase & { ev: "comment"; text: string; attachmentIds?: string[] })
    | (HandoffEventBase & {
          ev: "attach";
          attachmentId: string;
          filename: string;
          mime: string;
          bytes: number;
          taskId?: string;
          note?: string;
      })
    | (HandoffEventBase & { ev: "add_tasks"; tasks: HandoffTaskInput[] })
    | (HandoffEventBase & { ev: "modify_task"; taskId: string; text?: string; acceptanceCriteria?: string })
    | (HandoffEventBase & {
          ev: "modify_handoff";
          title?: string;
          /** Replacement slug, already normalized by the caller; null clears it. */
          name?: string | null;
          description?: string;
          target?: HandoffTarget | null;
          refs?: string[];
          /** Moves the handoff to this project (a resolved name). */
          project?: string;
          /** The project before the attempted move, derived at fold time for the public history. */
          fromProject?: string | null;
      })
    | (HandoffEventBase & { ev: "finish"; force?: boolean })
    | (HandoffEventBase & { ev: "cancel" })
    | (HandoffEventBase & { ev: "reopen" });

export type HandoffEventName = HandoffEvent["ev"];

/**
 * Event as returned to HTTP/MCP — `editId` never leaves the read path (G3).
 *
 * `outcome` carries what the fold decided. The log records every ATTEMPT, so a
 * rejected claim is journaled exactly like an accepted one; without the outcome
 * the trace reads as though it happened. A refused claim must stay visible as refused.
 */
export type HandoffPublicEvent = Omit<HandoffEvent, "editId"> & { outcome?: FoldOutcome };

/** Fully folded current state of one handoff (read-model row, deserialized). */
export interface Handoff {
    id: string;
    title: string;
    /**
     * Human-readable slug this handoff can also be fetched by. Absent on records
     * posted before names existed — those stay reachable by id, which is why
     * nothing here may assume a name is present.
     */
    name?: string;
    description?: string;
    status: HandoffStatus;
    tasks: HandoffTask[];
    target?: HandoffTarget;
    refs?: string[];
    postedBy: HandoffActor;
    postedByContext: HandoffEventBy;
    project: string | null;
    claimedBy: HandoffClaim[];
    comments: HandoffComment[];
    attachments: HandoffAttachment[];
    editId: string;
    createdTs: string;
    updatedTs: string;
    finishedTs?: string;
    finishedBy?: HandoffActor;
}

/** What the fold decided for one event — persisted by uid (see HandoffEventBase.uid). */
export interface FoldOutcome {
    applied: boolean;
    error?: string;
    info?: string[];
    noop?: boolean;
    assignedTaskIds?: string[];
}

/** One entry of handoff_action's `actions` array: bare verb string or object. */
export type HandoffActionInput = string | ({ action: string } & Record<string, unknown>);

export interface HandoffActionResult {
    action: string;
    ok: boolean;
    error?: string;
    info?: string[];
    assignedTaskIds?: string[];
    attachmentId?: string;
}

export interface HandoffListRow {
    id: string;
    title: string;
    name?: string;
    status: HandoffStatus;
    tasks: string;
    progress?: string;
    target?: HandoffTarget;
    /** Recipient warnings for the LISTING session — absent when there is nothing to say. */
    warnings?: string[];
    postedBy: { sessionName: string | null };
    claimedBy?: {
        sessionId: string | null;
        sessionName: string | null;
        agent?: string;
        repoRoot?: string | null;
        commitSha?: string | null;
    }[];
    project: string | null;
    ageHours: number;
}
