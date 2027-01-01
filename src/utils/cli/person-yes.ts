import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { agentHere } from "@genesiscz/utils/cli/person";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";

/**
 * Who says yes to a download. An agent and a program need the flag, which an agent gives only after the person said yes.
 */
export function downloadAnswer({ yes, isAgent, isTty }: { yes: boolean; isAgent: boolean; isTty: boolean }) {
    if (yes) {
        return "load" as const;
    }

    return isAgent || !isTty ? ("refuse" as const) : ("ask" as const);
}

/** Asks the person. An agent, and a run with nobody at the terminal, read what to ask and what to run after a yes. */
export async function saidYes({
    yes,
    what,
    after,
    question,
    command,
}: {
    yes: boolean;
    what: string;
    /** What happens with it after the yes. */
    after?: string;
    question: string;
    command: string;
}): Promise<boolean> {
    const agent = agentHere() !== null;
    const answer = downloadAnswer({ yes, isAgent: agent, isTty: isInteractive() });

    if (answer === "ask") {
        return p.confirm({ message: question, initialValue: false });
    }

    if (answer === "refuse") {
        const text = [`${what} needs a yes of the person.`, after, `Ask, and only then run: ${command}`]
            .filter(Boolean)
            .join(" ");
        process.exitCode = 1;

        if (agent) {
            outputAgentInstructions({ text, severity: "error", stop: true });
        } else {
            out.log.error(text);
        }

        return false;
    }

    return true;
}
