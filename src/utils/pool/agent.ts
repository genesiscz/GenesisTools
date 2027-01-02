import { harnessDrivers } from "@genesiscz/utils/ai/providers/harness-index";
import { env } from "@genesiscz/utils/env";
import { sessionVariables } from "./inside-job";

export { poolSession, sessionVariables } from "./inside-job";

/**
 * Every variable that says "this shell is an agent's". The one list of the pool: the block in the shell files and each
 * shim are generated from it, so a shim never works in a shell that the block left alone, or the other way round.
 */
export function agentVariables(): string[] {
    const markers = harnessDrivers().flatMap(({ parts }) => [...parts.hooks.shellMarkers]);
    return [...new Set([...sessionVariables(), ...markers])];
}

export function isAgentShell(environment: NodeJS.ProcessEnv = env.getProcessEnv()): boolean {
    return agentVariables().some((key) => Boolean(environment[key]));
}
