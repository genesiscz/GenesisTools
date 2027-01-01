/**
 * Starts an agent of this Mac through the hub's launcher, which the phone's New agent sheet uses too. The launcher and
 * its accounts load on the first call, because every `tools work` command loads this file.
 */
import { homedir } from "node:os";
import { mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import { logger } from "@genesiscz/utils/logger";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import type { AgentPort } from "@genesiscz/utils/work/agents/doors";

const launcher = () => import("@app/hub/lib/launch/index");

export function agentPort(): AgentPort {
    return {
        async choices() {
            const { agents } = await (await launcher()).launchOptions();
            return agents.map(({ id, accounts }) => ({
                id,
                accounts: accounts.map(({ name, tier, why }) => ({ name, ready: tier === "ready", why })),
            }));
        },
        async folder({ project, madeIn }) {
            const { listSessionRepos, liveRepoFs } = await import("@app/cmux/lib/session-new");
            const fs = liveRepoFs();

            if (listSessionRepos(homedir(), fs).includes(project)) {
                return project;
            }

            return madeIn !== null && fs.isDirectory(madeIn) ? mainCheckoutOf(madeIn) : null;
        },
        async start({ folder, ...ask }) {
            if (sandboxInstalled()) {
                return { name: null, error: "a sandbox home starts no agent" };
            }

            const { name, error } = await (await launcher()).startAgent({ ...ask, repo: folder });
            return { name, error };
        },
        async ownerNotes() {
            const { hasNotes } = await import("@app/brain/lib/service");

            try {
                return hasNotes();
            } catch (error) {
                logger.warn({ error }, "the notes of the owner do not read; the brief of the agent does not name them");
                return false;
            }
        },
    };
}
