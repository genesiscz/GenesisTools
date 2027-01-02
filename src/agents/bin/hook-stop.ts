#!/usr/bin/env bun
import { join } from "node:path";
import { decisionStopWanted } from "@app/question/lib/decisions/hook-config";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { loadHooksConfig, megabytes } from "../lib/hooks/config";
import { readSessionState } from "../lib/hooks/diff/mentions";
import { gitOut } from "../lib/hooks/git";
import { repoRoot } from "../lib/hooks/install";
import { hookDiag, logDecision, setDiagLogPath, setMaxLogBytes } from "../lib/hooks/log";
import { safeSegment } from "../lib/hooks/paths";
import { normalizeEvent, parseHookPayload } from "../lib/hooks/payload";
import { readHookState, updateHookState } from "../lib/hooks/state";
import { unpushedReminders } from "../lib/hooks/unpushed";
import { cleanupNote, doneWorktrees, recordedWorktrees } from "../lib/hooks/worktree-cleanup";

if (env.agents.areHooksDisabled()) {
    process.exit(0);
}

const config = loadHooksConfig();

setDiagLogPath(config.logPath);
setMaxLogBytes(megabytes(config.maxLogMB));

const payload = parseHookPayload(await Bun.stdin.text());

if (!payload || normalizeEvent(payload.event) !== "stop") {
    process.exit(0);
}

let output: { decision?: "block"; reason?: string; systemMessage?: string } | null = null;

// The decision hub's module graph is loaded only when one of its Stop checks is on: this entrypoint
// now runs at the end of every turn for the unpushed reminder alone.
if (decisionStopWanted(config)) {
    try {
        const { decisionFiles } = await import("@app/question/lib/decisions/read");
        const { runDecisionStop } = await import("../lib/hooks/decisions");

        // lazy: saves 126 ms cold import (the provider registry, bun probe 2026-10-25) — read only for chat answers
        const readSession =
            config.decisions.chatAnswers === "off"
                ? undefined
                : (await import("@genesiscz/utils/agent-sessions/session-backward")).readSessionBackward;

        const decided = await runDecisionStop(payload, config.decisions, { log: decisionFiles(), readSession });

        if (decided) {
            logDecision(
                {
                    at: new Date().toISOString(),
                    phase: "stop",
                    harness: payload.harness,
                    session: payload.sessionId,
                    decision: "decision" in decided ? "block" : "warn",
                    reason: "decision" in decided ? decided.reason : decided.systemMessage,
                },
                config.logPath
            );
            output = decided;
        }
    } catch (err) {
        // A Stop hook that throws would hold the turn open; the decision check is never worth that.
        hookDiag("The decision Stop hook failed; the turn ends normally", { err });
    }
}

try {
    const session = safeSegment(payload.sessionId);
    const roots = new Set(session ? (readSessionState(session).roots ?? []) : []);

    // The session's own repository counts too, so the reminder still works when diff capture (which
    // records the other roots) is off, as it is for Grok by default.
    if (config.unpushed.enabled) {
        const own = gitOut(payload.cwd, ["rev-parse", "--show-toplevel"], { quiet: true }).trim();

        if (own) {
            roots.add(own);
        }
    }

    const reminders = unpushedReminders([...roots], config.unpushed);

    if (reminders.length > 0) {
        logDecision(
            {
                at: new Date().toISOString(),
                phase: "stop",
                harness: payload.harness,
                session: payload.sessionId,
                decision: "warn",
                reason: reminders.join(" | "),
            },
            config.logPath
        );

        const message = [output?.systemMessage, ...reminders].filter(Boolean).join("\n");

        output = { ...(output ?? {}), systemMessage: message };
    }
} catch (err) {
    hookDiag("The unpushed Stop check failed; the turn ends normally", { err });
}

// A turn that a Stop hook already sent on, or that the decision check sends back now, ends its own work first.
if (config.worktreeCleanup.enabled && !payload.stopHookActive && output?.decision !== "block") {
    try {
        const session = safeSegment(payload.sessionId);

        if (session) {
            const done = doneWorktrees({
                sessionId: session,
                recorded: recordedWorktrees(session),
                workedIn: readSessionState(session).roots ?? [],
                told: readHookState(session).worktreeCleanup.told,
            });

            if (done.length > 0) {
                const reason = cleanupNote(done, {
                    release: join(repoRoot(), "plugins", "genesis-tools", "hooks", "worktree-lock.ts"),
                    sessionId: session,
                });

                // Written before the note goes out: a note that repeats at every turn is worse than a lost one.
                // A shadowed hook sends no note, so it remembers none.
                if (!config.shadow) {
                    await updateHookState(session, (state) => {
                        for (const { root, head } of done) {
                            state.worktreeCleanup.told[root] = head;
                        }
                    });
                }

                logDecision(
                    {
                        at: new Date().toISOString(),
                        phase: "stop",
                        harness: payload.harness,
                        session: payload.sessionId,
                        decision: config.shadow ? "shadow" : "block",
                        reason,
                    },
                    config.logPath
                );

                if (!config.shadow) {
                    output = { ...(output ?? {}), decision: "block", reason };
                }
            }
        }
    } catch (err) {
        hookDiag("The worktree clean-up check failed; the turn ends normally", { err });
    }
}

if (output) {
    process.stdout.write(SafeJSON.stringify(output));
}
