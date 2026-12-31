import { AGENT_SESSION_KEYS } from "@genesiscz/utils/agent/host";
import { harnessDrivers } from "@genesiscz/utils/ai/providers/harness-index";
import { env } from "@genesiscz/utils/env";

/** The variables that name the session of an agent, in one fixed order: the shim and `poolSession` join them alike. */
export function sessionVariables(): string[] {
    return AGENT_SESSION_KEYS.map(({ key }) => key);
}

/**
 * Every variable that says "this shell is an agent's". The one list of the pool: the block in the shell files and each
 * shim are generated from it, so a shim never works in a shell that the block left alone, or the other way round.
 */
export function agentVariables(): string[] {
    const markers = harnessDrivers().flatMap(({ parts }) => [...parts.hooks.shellMarkers]);
    return [...new Set([...sessionVariables(), ...markers])];
}

/** The session part of `GT_POOL_JOB`: every session variable joined, as the shim does it. Empty outside an agent. */
export function poolSession(environment: NodeJS.ProcessEnv = env.getProcessEnv()): string {
    return sessionVariables()
        .map((key) => environment[key] ?? "")
        .join("");
}

export function isAgentShell(environment: NodeJS.ProcessEnv = env.getProcessEnv()): boolean {
    return agentVariables().some((key) => Boolean(environment[key]));
}
