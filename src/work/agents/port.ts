/**
 * Starts an agent of this Mac through the hub's launcher, which the phone's New agent sheet uses too. The launcher and
 * its accounts load on the first call, because every `tools work` command loads this file.
 */
import { env } from "@genesiscz/utils/env";
import { mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import { logger } from "@genesiscz/utils/logger";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import { hostEffectRefusal } from "@genesiscz/utils/test-process";
import type { AgentPort } from "@genesiscz/utils/work/agents/doors";

const launcher = () => import("@app/hub/lib/launch/index");

type Launcher = Pick<Awaited<ReturnType<typeof launcher>>, "launchOptions" | "startAgent">;

export function agentPort({ load = launcher }: { load?: () => Promise<Launcher> } = {}): AgentPort {
    return {
        async choices() {
            const { agents } = await (await load()).launchOptions();
            return agents.map(({ id, accounts }) => ({
                id,
                accounts: accounts.map(({ name, tier, why }) => ({ name, ready: tier === "ready", why })),
            }));
        },
        async folder({ project, madeIn }) {
            const { listSessionRepos, liveRepoFs } = await import("@app/cmux/lib/session-new");
            const fs = liveRepoFs();

            if (listSessionRepos(env.paths.getHome(), fs).includes(project)) {
                return project;
            }

            return madeIn !== null && fs.isDirectory(madeIn) ? mainCheckoutOf(madeIn) : null;
        },
        async start({ folder, ...ask }) {
            if (sandboxInstalled()) {
                return { name: null, error: "a sandbox home starts no agent", launched: false };
            }

            // A test can take the sandbox home away; the child would then start a real workspace.
            const refusal = hostEffectRefusal("An agent start", "Give agentPort a launcher of your own in tests.");

            if (refusal !== null) {
                return { name: null, error: refusal, launched: false };
            }

            const { name, error } = await (await load()).startAgent({ ...ask, repo: folder });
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
