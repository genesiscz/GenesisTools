/**
 * `tools ai usage calls`: what the tools of GenesisTools spent through AI accounts, by tool, kind of work, account and
 * run. It reads the call log only. The rows of the limit poller are no call and are left out; the sessions of the
 * coding agents are not in this log at all.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { AiConfigStore } from "../config/AiConfigStore";
import type { AccountEntry } from "../config/schema";
import {
    type AccountKey,
    accountKeysOf,
    refuseHarness,
    resolveWindow,
    selectAccounts,
    splitList,
    type UsageEnvelope,
    UsageQueryError,
    usageEnvelope,
    type WindowFlags,
} from "./contract";
import { queryUsage } from "./query";
import { tokensWithCache } from "./tokens";
import type { UsageEvent } from "./types";

/** `usage.calls@1`. */
export const USAGE_CALLS_SCHEMA = { verb: "calls", version: 1 } as const;

const DEFAULT_RUNS = 20;

export interface CallsSum {
    calls: number;
    /** Input, output, cache read and cache written. */
    tokens: number;
    costUsd: number;
    /** Calls with no known price; `costUsd` leaves them out. */
    unpriced: number;
    /** Calls whose cost is tokens times the list price, because the provider named none. No bill says this number. */
    estimated: number;
}

/**
 * "plan": inside a subscription, `costUsd` is the list price. "money": the account pays per call, and `costUsd` is what
 * it was charged, but for the `estimated` calls. "unknown": a free account, or one that is not
 * configured.
 */
export type CallsCosts = "plan" | "money" | "unknown";

export interface CallsRow extends CallsSum {
    tool: string;
    /** null: a row from before calls said what they were for, or a tool that does not say. */
    use: string | null;
    accountId: string;
    accountName: string;
    provider: string;
    costs: CallsCosts;
    runs: number;
    lastAt: string;
}

export interface CallsRun extends CallsSum {
    run: string;
    tool: string;
    use: string;
    about: string;
    accountIds: string[];
    accountNames: string[];
    at: string;
}

export interface UsageCallsData {
    rows: CallsRow[];
    runs: CallsRun[];
    total: CallsSum;
}

export interface UsageCallsOptions extends WindowFlags {
    tool?: string[];
    account?: string[];
    runs?: string;
    /** `runs` counts for each tool on its own, so that a busy tool never pushes out the runs of another. */
    runsPerTool?: boolean;
    json?: boolean;
    harness?: string[] | boolean;
}

export interface UsageCallsDeps {
    accounts?: () => Promise<readonly AccountEntry[]>;
    now?: Date;
}

function text(value: unknown): string | null {
    return typeof value === "string" && value !== "" ? value : null;
}

function emptySum(): CallsSum {
    return { calls: 0, tokens: 0, costUsd: 0, unpriced: 0, estimated: 0 };
}

function add(sum: CallsSum, event: UsageEvent): void {
    sum.calls += 1;
    sum.tokens += tokensWithCache(event);
    sum.costUsd += event.costUsd ?? 0;
    sum.unpriced += event.costUsd === undefined ? 1 : 0;
    sum.estimated += event.costSource === "catalog" ? 1 : 0;
}

/** An emitter may have written the account name instead of its id. */
function accountOf(event: UsageEvent, accounts: readonly AccountEntry[]): AccountEntry | undefined {
    return (
        accounts.find((account) => account.id === event.accountId) ??
        accounts.find((account) => account.name === event.accountId && account.provider === event.provider)
    );
}

function costsOf(account: AccountEntry | undefined): CallsCosts {
    if (!account || account.billing.mode === "free") {
        return "unknown";
    }

    return account.billing.mode === "metered" ? "money" : "plan";
}

function runLimit(raw: string | undefined): number {
    if (raw === undefined) {
        return DEFAULT_RUNS;
    }

    const value = Number(raw);

    if (!Number.isInteger(value) || value < 0) {
        throw new UsageQueryError("bad-value", `--runs "${raw}" is not a whole number.`, { given: raw });
    }

    return value;
}

function newestRuns(runs: CallsRun[], limit: number, perTool: boolean): CallsRun[] {
    const sorted = runs.sort((a, b) => b.at.localeCompare(a.at));

    if (!perTool) {
        return sorted.slice(0, limit);
    }

    const taken = new Map<string, number>();

    return sorted.filter((run) => {
        const count = taken.get(run.tool) ?? 0;
        taken.set(run.tool, count + 1);
        return count < limit;
    });
}

export async function queryCalls(
    opts: UsageCallsOptions,
    deps: UsageCallsDeps = {}
): Promise<UsageEnvelope<UsageCallsData>> {
    refuseHarness(opts.harness);

    const now = deps.now ?? new Date();
    const window = resolveWindow(opts, { now, defaultSince: "7d" });
    const limit = runLimit(opts.runs);
    const tools = splitList(opts.tool);
    const accounts = await (deps.accounts ?? (async () => (await AiConfigStore.readOnly()).accounts()))();
    const { events } = queryUsage({
        from: window.from.toISOString(),
        to: window.to.toISOString(),
        ...(tools.length === 0 ? {} : { app: tools }),
    });

    const calls = events
        .filter((event) => event.meta?.kind !== "bucket-snapshot")
        .map((event) => {
            const account = accountOf(event, accounts);
            const key: AccountKey = {
                provider: account?.provider ?? event.provider,
                accountId: account?.id ?? event.accountId,
                accountName: account?.name ?? event.accountId,
            };

            return { event, account, key };
        });
    const picked = selectAccounts(opts.account, [
        ...accountKeysOf([
            ...accounts.map((account) => ({
                provider: account.provider,
                accountId: account.id,
                accountName: account.name,
            })),
            ...calls.map((call) => call.key),
        ]),
    ]);
    const idOf = (key: AccountKey) => SafeJSON.stringify([key.provider, key.accountId]);
    const wanted = picked ? new Set(picked.map(idOf)) : null;
    const kept = wanted ? calls.filter((call) => wanted.has(idOf(call.key))) : calls;

    const total = emptySum();
    const rows = new Map<string, { row: CallsRow; runs: Set<string> }>();
    const runs = new Map<string, CallsRun>();

    for (const { event, account, key } of kept) {
        const use = text(event.meta?.use);
        const run = text(event.meta?.run);
        const rowId = SafeJSON.stringify([event.app, use, key.provider, key.accountId]);
        let entry = rows.get(rowId);

        if (!entry) {
            entry = {
                row: {
                    tool: event.app,
                    use,
                    ...key,
                    costs: costsOf(account),
                    runs: 0,
                    lastAt: event.at,
                    ...emptySum(),
                },
                runs: new Set(),
            };
            rows.set(rowId, entry);
        }

        add(total, event);
        add(entry.row, event);

        // The query answers oldest first, so the last row seen is the newest.
        entry.row.lastAt = event.at;

        if (use === null || run === null) {
            continue;
        }

        entry.runs.add(run);
        entry.row.runs = entry.runs.size;

        const runId = SafeJSON.stringify([event.app, use, run]);
        let listed = runs.get(runId);

        if (!listed) {
            listed = {
                run,
                tool: event.app,
                use,
                about: text(event.meta?.about) ?? "",
                accountIds: [],
                accountNames: [],
                at: event.at,
                ...emptySum(),
            };
            runs.set(runId, listed);
        }

        add(listed, event);
        listed.at = event.at;

        if (!listed.accountIds.includes(key.accountId)) {
            listed.accountIds.push(key.accountId);
        }

        if (!listed.accountNames.includes(key.accountName)) {
            listed.accountNames.push(key.accountName);
        }
    }

    logger.debug({ window: window.label, calls: total.calls, tools }, "[ai-usage] calls of the tools");

    return usageEnvelope({
        ...USAGE_CALLS_SCHEMA,
        now,
        window,
        accounts: accountKeysOf(kept.map((call) => call.key)),
        data: {
            rows: [...rows.values()].map((entry) => entry.row).sort((a, b) => b.lastAt.localeCompare(a.lastAt)),
            runs: newestRuns([...runs.values()], limit, opts.runsPerTool === true),
            total,
        },
        warnings: [
            {
                code: "sessions-under-spend",
                message: "The sessions of Claude Code, Codex and Grok are not listed here. They stand under Spend.",
            },
        ],
    });
}
