import { agentBehindProcess } from "@genesiscz/utils/agent/identity";
import { getAgentRuntimeContext } from "@genesiscz/utils/agent/runtime";
import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { out } from "@genesiscz/utils/logger";

/**
 * The agent that started this program, or null. Its environment says it, and when somebody cleared that, its parents do: the
 * same look that a service takes at who calls it (rpc/verified-caller.ts).
 */
export function agentHere({
    processEnv,
    behind = agentBehindProcess,
}: {
    processEnv?: NodeJS.ProcessEnv;
    behind?: typeof agentBehindProcess;
} = {}): string | null {
    const { isInAgent, agent } = getAgentRuntimeContext({}, processEnv);
    return isInAgent ? agent : (behind(process.pid)?.harness ?? null);
}

/** Whether a person sits at this terminal. There is no flag that says yes for them. */
export function refuseWithoutPerson(what: string, instead = "Run it in a terminal of your own."): boolean {
    const isInAgent = agentHere() !== null;

    if (isInteractive() && !isInAgent) {
        return false;
    }

    const reason = isInAgent
        ? `${what} needs a person at the terminal, and an agent started this command.`
        : `${what} needs a person at a terminal, and this is none.`;
    process.exitCode = 1;

    if (isInAgent) {
        const text = `${reason} No flag skips it. ${instead}`;
        outputAgentInstructions({ text, severity: "error", stop: true });
    } else {
        out.log.error(`${reason} No flag skips it. ${instead}`);
    }

    return true;
}
