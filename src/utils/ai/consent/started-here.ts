/** Who started the work, read from this process, for the question about an AI account. */
import { basename, dirname } from "node:path";
import { getAgentRuntimeContext } from "@genesiscz/utils/agent/runtime";
import { currentCommand } from "@genesiscz/utils/cli/current-command";
import { agentHere } from "@genesiscz/utils/cli/person";
import { env } from "@genesiscz/utils/env";
import type { StartedBy } from "./types";

/** The program and its subcommand only, never what the person typed after them. */
function commandHere(): string {
    const run = currentCommand();
    if (run) {
        return `tools ${run}`;
    }

    const script = process.argv[1] ?? "";
    const file = basename(script).replace(/\.[cm]?[jt]sx?$/, "");
    return `tools ${file === "index" ? basename(dirname(script)) : file}`;
}

export function startedHere(): StartedBy {
    const agent = agentHere();
    if (agent !== null) {
        const { sessionId, sessionTitle } = getAgentRuntimeContext();

        return {
            kind: "agent",
            // The harness drivers call Claude Code "claude".
            harness: agent === "claude-code" ? "claude" : agent,
            session: sessionId,
            title: sessionTitle,
            command: commandHere(),
        };
    }

    const scheduled = env.tools.getScheduledTask();
    if (scheduled) {
        return { kind: "schedule", task: scheduled.task, every: scheduled.every?.replace(/^every\s+/i, "") ?? null };
    }

    return { kind: "command", command: commandHere() };
}
