/** What this Mac knows about its AI accounts: the log of calls, the accounts, and the transcripts of the coding agents. */
import type { AiUsagePort } from "@genesiscz/utils/work/ai-usage/doors";

/** Each part loads on its first use, because every `tools work` command loads this file. */
async function configStore() {
    const { AiConfigStore } = await import("@genesiscz/utils/ai/config/AiConfigStore");
    return AiConfigStore.readOnly();
}

export function aiUsagePort(): AiUsagePort {
    return {
        async calls({ from, to }) {
            const { queryUsage } = await import("@genesiscz/utils/ai/usage/query");
            return queryUsage({ from: from.toISOString(), to: to.toISOString() }).events;
        },
        accounts: async () => (await configStore()).accounts(),
        async agents({ from, to, now, sessions }) {
            if (sessions.size === 0) {
                return [];
            }

            const [{ loadAttributedSpend }, { usageAccountKeys }, { usagePlugins }, store] = await Promise.all([
                import("@genesiscz/utils/ai/usage/attribution"),
                import("@genesiscz/utils/ai/usage-poll/limits-now"),
                import("@genesiscz/utils/ai/usage-poll/poll"),
                configStore(),
            ]);
            const providers = usagePlugins().map(({ plugin }) => plugin.id);
            const events = await loadAttributedSpend({
                from,
                now,
                directory: usageAccountKeys(store.accounts(), providers, { visibleOnly: false }),
                sessions,
                withSplit: true,
                keep: true,
            });
            return events
                .filter(({ at }) => at >= from.getTime() && at < to.getTime())
                .map(({ at, costUsd, unpriced, model, split, tokens, owner, account }) => ({
                    session: owner.leadSessionId,
                    at,
                    model,
                    tokens: split ?? { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
                    usd: unpriced ? null : costUsd,
                    account:
                        account.account === undefined
                            ? null
                            : {
                                  id: account.account.accountId,
                                  name: account.account.accountName,
                                  provider: account.account.provider,
                              },
                    approximate: account.approximate,
                }));
        },
    };
}
