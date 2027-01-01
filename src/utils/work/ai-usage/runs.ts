/** From the calls of tools and agents to the cube, the log and the sums: pure, so each surface shows the same numbers. */
import { spendBucketKey } from "@genesiscz/utils/ai/usage/series-keys";
import type { TokenSplit } from "@genesiscz/utils/ai/usage/tokens";
import type { AiAccount, AiCell, AiItem, AiRun, AiSource, AiSum, AiUsageResult } from "./shapes";

/** One request to a model. */
export interface AiCall {
    at: number;
    /** An id of `accounts`. */
    account: string;
    model: string;
    tokens: TokenSplit;
    /** null: nobody knows the price. */
    usd: number | null;
    failed: boolean;
    /** null: nobody measured it. */
    ms: number | null;
}

/** A run as its source knows it; the fold makes the sums. */
export interface RawRun {
    id: string;
    source: AiSource;
    about: string;
    startedBy: string | null;
    reads: string | null;
    /** Oldest first. Empty for a time in which an integration stood still. */
    calls: AiCall[];
    at: number;
    endedAt: number;
    outcome: AiRun["outcome"];
    why: string | null;
    items: AiItem[];
    session: AiRun["session"];
}

const ITEMS_SHOWN = 12;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type Window = AiUsageResult["window"];

export function windowOf({ from, to, tz, label }: { from: Date; to: Date; tz: string; label: string }): Window {
    const days = (to.getTime() - from.getTime()) / DAY_MS;
    const grain = days <= 2 ? "hour" : days <= 92 ? "day" : "week";
    // Smaller steps than a bucket, because a day can have 23 hours and a zone can move by half an hour.
    const step = grain === "hour" ? HOUR_MS / 2 : DAY_MS / 4;
    const buckets = new Set<string>();

    for (let at = from.getTime(); at < to.getTime(); at += step) {
        buckets.add(spendBucketKey(new Date(at).toISOString(), grain, tz));
    }

    buckets.add(spendBucketKey(new Date(to.getTime() - 1).toISOString(), grain, tz));
    return { from: from.toISOString(), to: to.toISOString(), tz, label, grain, buckets: [...buckets] };
}

export function emptySum(): AiSum {
    return {
        calls: 0,
        failed: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        listUsd: 0,
        paidUsd: 0,
        unpriced: 0,
        ms: 0,
        timed: 0,
    };
}

function add(sum: AiSum, call: AiCall, costs: AiAccount["costs"]): void {
    sum.calls += 1;
    sum.failed += call.failed ? 1 : 0;
    sum.tokens.input += call.tokens.input;
    sum.tokens.output += call.tokens.output;
    sum.tokens.cacheRead += call.tokens.cacheRead;
    sum.tokens.cacheWrite += call.tokens.cacheWrite;
    sum.unpriced += call.usd === null ? 1 : 0;
    sum.ms += call.ms ?? 0;
    sum.timed += call.ms === null ? 0 : 1;

    if (costs === "money") {
        sum.paidUsd += call.usd ?? 0;
    } else {
        sum.listUsd += call.usd ?? 0;
    }
}

export interface Folded {
    cells: AiCell[];
    /** The newest end first. */
    runs: AiRun[];
}

export function foldRuns(raw: readonly RawRun[], accounts: ReadonlyMap<string, AiAccount>, window: Window): Folded {
    const cells = new Map<string, AiCell>();
    const costsOf = (id: string) => accounts.get(id)?.costs ?? "unknown";
    const runs = raw.map((run): AiRun => {
        const sum = emptySum();
        const models = new Set<string>();
        const payers = new Set<string>();
        const counted = new Set<string>();
        const first = (key: string): number => {
            const before = counted.size;
            return counted.add(key).size - before;
        };

        for (const call of run.calls) {
            const t = spendBucketKey(new Date(call.at).toISOString(), window.grain, window.tz);
            const key = [t, run.source.id, call.account, call.model].join("\u0000");
            const cell = cells.get(key) ?? {
                t,
                source: run.source.id,
                account: call.account,
                model: call.model,
                runs: { all: 0, account: 0, model: 0, both: 0 },
                ...emptySum(),
            };
            cells.set(key, cell);
            cell.runs.all += first("run");
            cell.runs.account += first(`account ${call.account}`);
            cell.runs.model += first(`model ${call.model}`);
            cell.runs.both += first(`both ${call.account} ${call.model}`);
            add(cell, call, costsOf(call.account));
            add(sum, call, costsOf(call.account));
            models.add(call.model);
            payers.add(call.account);
        }

        return {
            ...sum,
            id: run.id,
            at: new Date(run.at).toISOString(),
            endedAt: new Date(run.endedAt).toISOString(),
            source: run.source.id,
            about: run.about,
            startedBy: run.startedBy,
            reads: run.reads,
            accounts: [...payers],
            models: [...models],
            outcome: run.outcome,
            why: run.why,
            items: run.items.slice(0, ITEMS_SHOWN),
            itemCount: run.items.length,
            session: run.session,
        };
    });
    return {
        cells: [...cells.values()].sort((a, b) => a.t.localeCompare(b.t)),
        runs: runs.sort(newestFirst),
    };
}

const newestFirst = (a: AiRun, b: AiRun) => b.endedAt.localeCompare(a.endedAt) || a.id.localeCompare(b.id);

const cursorOf = ({ endedAt, id }: AiRun) => `${endedAt}|${id}`;

/** A page of the log: what comes after `before`, which is the `next` of the page before it. */
export function pageOf(
    runs: readonly AiRun[],
    { before, limit }: { before: string | undefined; limit: number }
): { runs: AiRun[]; next: string | null } {
    const [endedAt = "", ...id] = (before ?? "").split("|");
    const start =
        before === undefined ? 0 : runs.findIndex((run) => newestFirst(run, { ...run, endedAt, id: id.join("|") }) > 0);
    const page = start < 0 ? [] : runs.slice(start, start + limit);
    const last = page.at(-1);
    const more = start >= 0 && start + limit < runs.length;
    return { runs: page, next: more && last !== undefined ? cursorOf(last) : null };
}
