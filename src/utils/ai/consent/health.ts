/**
 * Which accounts can do no work at all, by the last reading written on this Mac. The rules are each provider's own
 * ranker (`rankAccounts`), so the dialog and the settings page say what the usage widget says. No read of its own.
 */
import type { AccountUsageSnapshot } from "@genesiscz/utils/ai/providers/account-features";
import { rankAccounts } from "@genesiscz/utils/ai/usage/account-rank";

export type Unusable = "plan" | "login";

/** By account id. An account without a reading is not in the map: nobody knows, so it is offered. */
export function unusableAccounts(snapshots: readonly AccountUsageSnapshot[]): Map<string, Unusable> {
    return new Map(
        rankAccounts(snapshots).flatMap((row) => (row.unusable ? [[row.accountId, row.unusable] as const] : []))
    );
}
