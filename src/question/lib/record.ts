import { randomUUID } from "node:crypto";
import { STAMP_FACETS, whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import { toRuntimeContext } from "@genesiscz/utils/agent/identity";
import type { AgentRuntimeContext } from "@genesiscz/utils/agent/runtime";
import { createTranscriptAnchor } from "@genesiscz/utils/agent/source-anchor";
import { logger } from "@genesiscz/utils/logger";
import { loadConfig, type QuestionConfig } from "./config";
import { appendEntry } from "./log-store";
import { runFanOut } from "./sinks/registry";
import "./sinks/obsidian";
import "./sinks/sound";
import "./sinks/notification";
import { env } from "@genesiscz/utils/env";
import type { QaEntry, RecordInput, RecordResult } from "./types";

const log = logger.child({ component: "question:record" });

export interface RecordDeps {
    logBase?: string;
    attachmentsRoot?: string;
    env?: NodeJS.ProcessEnv;
    ctx?: Partial<AgentRuntimeContext>;
    /** Override resolved config (tests inject this to avoid touching the real vault). */
    config?: Partial<QuestionConfig>;
}

export async function recordAnswer(input: RecordInput, deps: RecordDeps = {}): Promise<RecordResult> {
    const question = input.question?.trim();
    const answer = input.answer?.trim();
    if (!question) {
        throw new Error("recordAnswer: question is empty");
    }

    if (!answer) {
        throw new Error("recordAnswer: answer is empty");
    }

    const ctx = toRuntimeContext(
        whoIsCallingHere({
            facets: STAMP_FACETS,
            overrides: {
                ...deps.ctx,
                ...(input.projectPath ? { cwd: input.projectPath } : {}),
                ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                ...(input.project ? { project: input.project } : {}),
            },
            env: deps.env ?? env.getProcessEnv(),
        })
    );

    const ts = Date.now();
    const transcriptAnchor = createTranscriptAnchor({
        context: ctx,
        receivedAt: ts,
        sourceMessage: input.sourceMessage,
    });
    const entry: QaEntry = {
        id: randomUUID(),
        ts,
        transcriptAnchor,
        sessionId: ctx.sessionId ?? "unknown",
        sessionTitle: ctx.sessionTitle,
        project: ctx.project,
        repoRoot: ctx.repoRoot,
        cwd: ctx.cwd,
        branch: ctx.branch,
        commitSha: ctx.commitSha,
        commitMessage: ctx.commitMessage,
        agent: ctx.agent,
        isWorktree: ctx.isWorktree,
        worktreePath: ctx.worktreePath,
        aiAgent: ctx.aiAgent,
        agentLabel: input.agentLabel ?? null,
        tag: input.tag,
        question,
        answerMd: answer,
        refs: input.refs ?? [],
        attachments: [],
        source: input.source,
        turnUuid: null,
        ...(input.answeredBy ? { answeredBy: input.answeredBy } : {}),
    };

    if (input.attachments !== undefined) {
        entry.attachments = await (await import("@genesiscz/utils/image/attachments")).importImageAttachments({
            attachments: input.attachments,
            root: deps.attachmentsRoot,
            publish: (images) => {
                appendEntry({ ...entry, attachments: images }, deps.logBase);
            },
        });
    } else {
        appendEntry(entry, deps.logBase);
    }

    // A diagnostic, not a result: every inbox sender records through here, so a CLI run that sends several messages
    // (tools work triggers-run) would print one console line each at info. The day log keeps it at debug.
    log.debug({ id: entry.id, project: entry.project, tag: entry.tag, source: entry.source }, "qa recorded");
    const sinks = await runFanOut(
        entry,
        { ...loadConfig(), ...deps.config },
        { interrupt: input.interrupt ?? true, actions: input.actions }
    );
    return {
        id: entry.id,
        sinks,
        attachments: entry.attachments,
        context: {
            agent: entry.agent,
            sessionId: entry.sessionId,
            project: entry.project,
            repoRoot: entry.repoRoot,
            cwd: entry.cwd,
            branch: entry.branch,
            commitSha: entry.commitSha,
            isWorktree: entry.isWorktree,
            worktreePath: entry.worktreePath,
            transcriptAnchor: entry.transcriptAnchor,
        },
    };
}
