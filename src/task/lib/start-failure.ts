import { sessionFilePaths } from "@app/task/lib/paths";
import { TaskSessionStore } from "@app/task/lib/session-store";
import type { TaskRunMode } from "@app/task/types";
import { JsonlWriter } from "@genesiscz/utils/log-session/jsonl-writer";
import { OrderedCaptureWriter } from "@genesiscz/utils/log-session/ordered-capture-writer";
import { logger } from "@genesiscz/utils/logger";

export interface RecordStartFailureInput {
    session: string;
    command: string[];
    mode: TaskRunMode;
    reason: string;
    cwd?: string;
    /** The run is known to be gone, so a session that still looks running is a leftover of it. */
    overwriteRunning?: boolean;
}

/**
 * "recorded": the session now reads "failed to start" and its err.log holds the reason.
 * "session-running": the name belongs to a session that is still running, which a failed run must not disturb.
 * "not-recorded": the files could not be written (the reason is in the day log).
 */
export type StartFailureRecording = "recorded" | "session-running" | "not-recorded";

/**
 * Leaves a session behind for a run that failed before its command started, so `get --session <name>` reads the
 * failure and not a missing session or an older run. An existing session that has ended is continued in append
 * mode, like a run of the same name.
 */
export async function recordStartFailure(input: RecordStartFailureInput): Promise<StartFailureRecording> {
    const { session, command, mode } = input;
    const reason = input.reason.replace(/\s+/g, " ").trim();
    const store = new TaskSessionStore();

    try {
        await store.getSessionsDir();
        const exists = store.sessionFilesExist(session);

        if (exists && !input.overwriteRunning && (await store.isSessionRunning(session))) {
            return "session-running";
        }

        const previousLastSeq = exists ? await store.getLastLineSeq(session) : 0;
        const prepared = {
            name: session,
            command: command.length > 0 ? command.join(" ") : "(none)",
            mode,
            cwd: input.cwd ?? process.cwd(),
        };

        if (exists) {
            await store.prepareSessionReuseContinue(prepared);
        } else {
            await store.prepareSession(prepared);
        }

        const paths = sessionFilePaths(session);
        const jsonl = new JsonlWriter(paths.jsonl);

        if (!exists) {
            jsonl.append({
                type: "meta",
                session,
                command: prepared.command,
                mode,
                cwd: prepared.cwd,
                startedAt: new Date().toISOString(),
            });
        }

        // Pipe mode keeps the reason on the stderr stream, whatever mode the run asked for.
        const writer = new OrderedCaptureWriter({
            jsonlPath: paths.jsonl,
            uiJsonlPath: paths.uiJsonl,
            stdoutPath: paths.stdout,
            stderrPath: paths.stderr,
            mode: "pipe",
            initialSeq: previousLastSeq > 0 ? previousLastSeq : undefined,
        });

        writer.enqueue("stderr", `${reason}\n`);
        await writer.flush();
        jsonl.append({ type: "exit", code: 1, durationMs: 0, ts: new Date().toISOString() });
        await store.markStartFailed({ name: session, reason });

        return "recorded";
    } catch (err) {
        logger.warn({ err, session, reason }, "task: could not record a run that failed to start");

        return "not-recorded";
    }
}
