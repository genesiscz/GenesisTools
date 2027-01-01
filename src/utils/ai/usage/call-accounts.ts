/** Who pays for a call of the log. No config is read here, so a door that never asks about usage loads nothing for it. */
import { harnessDrivers } from "@genesiscz/utils/ai/providers/harness-index";
import type { AccountEntry } from "../config/schema";
import type { UsageEvent } from "./types";

/**
 * "plan": inside a subscription, a price is the list price. "money": the account pays per call. "unknown": a free
 * account, or one that is not configured.
 */
export type CallsCosts = "plan" | "money" | "unknown";

type Payer = Pick<UsageEvent, "accountId" | "provider">;

/**
 * The account name that an emitter wrote instead of an id. The ai-proxy writes `login:<name>` with its own word for the
 * provider, and a session that runs through it is pinned to `proxy:<harness>:<name>`.
 */
function namedAccount({ accountId, provider }: Payer): { name: string; provider: string } {
    const [way, harness, ...name] = accountId.split(":");
    const through = way === "proxy" ? harnessDrivers().find(({ id }) => id === harness) : undefined;

    if (through !== undefined) {
        return { name: name.join(":"), provider: through.identity.plugin };
    }

    return { name: accountId.replace(/^login:/, ""), provider: provider.replace(/-subscription$/, "-sub") };
}

export function accountOf(event: Payer, accounts: readonly AccountEntry[]): AccountEntry | undefined {
    const named = namedAccount(event);
    return (
        accounts.find((account) => account.id === event.accountId) ??
        accounts.find((account) => account.name === named.name && account.provider === named.provider)
    );
}

/** Jev bills each call, and its keys stand outside the AI config, so no account entry says it. */
const isJev = (provider: string) => provider.startsWith("jev-");

export function costsOf(account: AccountEntry | undefined, provider: string): CallsCosts {
    if (!account) {
        return isJev(provider) ? "money" : provider.endsWith("-subscription") ? "plan" : "unknown";
    }

    if (account.billing.mode === "free") {
        return "unknown";
    }

    return account.billing.mode === "metered" ? "money" : "plan";
}
