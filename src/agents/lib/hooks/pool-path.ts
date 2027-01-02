import { appendFileSync, readFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { commandWithShims, sessionPathLine } from "@genesiscz/utils/pool/shell-path";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { hookDiag } from "./log";
import { HARNESS_HOOK_FACTS, type HookPayload, isTerminalTool } from "./payload";

/**
 * SessionStart: one line into the file that Claude Code runs before each later command of the session, so its heavy
 * commands meet the pool (`tools pool`). Nothing while the pool is not installed, and nothing in a harness without
 * such a file: a Codex command is a login shell, which reads the shell files itself.
 */
export function addPoolPath(session: string, file = env.agents.getClaudeEnvFile()): boolean {
    const line = file ? sessionPathLine(session) : null;

    if (!file || !line) {
        return false;
    }

    try {
        if (!textOf(file).includes(line)) {
            appendFileSync(file, `${line}\n`);
        }

        return true;
    } catch (err) {
        hookDiag("The pool's folder could not be put on the PATH of this session", { err });
        return false;
    }
}

function textOf(file: string): string {
    try {
        return readFileSync(file, "utf8");
    } catch (error) {
        if (isMissingFileError(error)) {
            return "";
        }

        throw error;
    }
}

/**
 * PreToolUse: the input of a shell call with the shims on PATH, for a session that started before the pool was
 * switched on, or null. Only in a session that asks for no permission: Claude Code checks its rules against the
 * changed command, so a rule such as `Bash(bun test:*)` would not fit any more and the user would be asked.
 */
export function inputWithPool(payload: HookPayload, inCommand = commandWithShims): Record<string, unknown> | null {
    const canChange = payload.caller !== "copilot" && HARNESS_HOOK_FACTS[payload.caller].pathFromSnapshot;

    if (!canChange || !payload.asksNoPermission || !isTerminalTool(payload.tool)) {
        return null;
    }

    const command = inCommand(payload.command, payload.sessionId ?? "");
    return command === null ? null : { ...payload.toolInput, command };
}
