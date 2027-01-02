import { AGENT_SESSION_KEYS } from "@genesiscz/utils/agent/host";
import { env } from "@genesiscz/utils/env";
import { readProcess } from "@genesiscz/utils/process/processes";

// Only light imports: every gate of `tools power` loads this module.

/** The variables that name the session of an agent, in one fixed order: the shim and `poolSession` join them alike. */
export function sessionVariables(): string[] {
    return AGENT_SESSION_KEYS.map(({ key }) => key);
}

/** The session part of `GT_POOL_JOB`: every session variable joined, as the shim does it. Empty outside an agent. */
export function poolSession(environment: NodeJS.ProcessEnv = env.getProcessEnv()): string {
    return sessionVariables()
        .map((key) => environment[key] ?? "")
        .join("");
}

/** The same test as in the shim: `GT_POOL_JOB` is `<pid>.<session>`, of this session, and that process lives. */
export function isInsideJob(): boolean {
    const job = env.pool.getJob();

    if (!job || job.session !== poolSession()) {
        return false;
    }

    const holder = readProcess(job.pid);
    return holder !== null && !holder.zombie;
}
