/** The pure sums of the AI usage page: what the address holds, which cells a filter keeps, and what the charts draw. */

import { formatDuration, formatNumber } from "@genesiscz/utils/format";
import { usd } from "@genesiscz/utils/work/ai-usage/money";
import {
    AI_RUN_KINDS,
    type AI_RUN_OUTCOMES,
    type AiCell,
    type AiRunKind,
    type AiSource,
    type AiSum,
    type AiUsageResult,
} from "@genesiscz/utils/work/ai-usage/shapes";

export const AI_RANGES = ["24h", "7d", "30d", "90d"] as const;
export const AI_MEASURES = ["tokens", "list", "paid", "time", "runs"] as const;
export const AI_SPLITS = ["account", "model", "source"] as const;
export const AI_LOG_OUTCOMES = ["failed", "waits"] as const satisfies readonly (typeof AI_RUN_OUTCOMES)[number][];

export type AiRange = (typeof AI_RANGES)[number];
export type AiMeasure = (typeof AI_MEASURES)[number];
export type AiSplit = (typeof AI_SPLITS)[number];
export type AiLogOutcome = (typeof AI_LOG_OUTCOMES)[number];

export const DEFAULT_RANGE: AiRange = "7d";
export const DEFAULT_MEASURE: AiMeasure = "tokens";
export const DEFAULT_SPLIT: AiSplit = "account";

export const RANGE_WORDS: Record<AiRange, string> = {
    "24h": "24 hours",
    "7d": "7 days",
    "30d": "30 days",
    "90d": "90 days",
};
export const KIND_WORDS: Record<AiRunKind, string> = {
    integration: "Integration",
    agent: "Agent",
    answer: "Answer",
    tool: "Tool",
};
export const MEASURE_WORDS: Record<AiMeasure, string> = {
    tokens: "Tokens",
    list: "List price",
    paid: "Paid",
    time: "Time",
    runs: "Runs",
};
export const SPLIT_WORDS: Record<AiSplit, string> = { account: "Account", model: "Model", source: "Source" };
export const OUTCOME_WORDS: Record<(typeof AI_RUN_OUTCOMES)[number], string> = {
    done: "Done",
    running: "Running",
    failed: "Failed",
    waits: "Waiting",
};

export interface AiFilter {
    kind?: AiRunKind;
    source?: string;
    account?: string;
    model?: string;
}

export interface AiSearch extends AiFilter {
    range?: AiRange;
    outcome?: AiLogOutcome;
    measure?: AiMeasure;
    split?: AiSplit;
    view?: "table";
    item?: string;
}

function oneOf<T extends string>(value: unknown, list: readonly T[]): T | undefined {
    return list.find((entry) => entry === value);
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A value that does not parse is dropped, so an old link still opens. A default is never written into the address. */
export function parseAiSearch(raw: Record<string, unknown>): AiSearch {
    const range = oneOf(raw.range, AI_RANGES);
    const measure = oneOf(raw.measure, AI_MEASURES);
    const split = oneOf(raw.split, AI_SPLITS);
    const search: AiSearch = {
        range: range === DEFAULT_RANGE ? undefined : range,
        kind: oneOf(raw.kind, AI_RUN_KINDS),
        source: text(raw.source),
        account: text(raw.account),
        model: text(raw.model),
        outcome: oneOf(raw.outcome, AI_LOG_OUTCOMES),
        measure: measure === DEFAULT_MEASURE ? undefined : measure,
        split: split === DEFAULT_SPLIT ? undefined : split,
        view: raw.view === "table" ? "table" : undefined,
        item: text(raw.item),
    };

    return Object.fromEntries(Object.entries(search).filter(([, value]) => value !== undefined));
}

export const NO_FILTERS: Partial<AiSearch> = {
    kind: undefined,
    source: undefined,
    account: undefined,
    model: undefined,
    outcome: undefined,
};

export function hasFilters(search: AiSearch): boolean {
    return Boolean(search.kind || search.source || search.account || search.model || search.outcome);
}

export function filterCells(cells: readonly AiCell[], sources: readonly AiSource[], filter: AiFilter): AiCell[] {
    const kinds = new Map(sources.map((source) => [source.id, source.kind]));

    return cells.filter(
        (cell) =>
            (filter.kind === undefined || kinds.get(cell.source) === filter.kind) &&
            (filter.source === undefined || cell.source === filter.source) &&
            (filter.account === undefined || cell.account === filter.account) &&
            (filter.model === undefined || cell.model === filter.model)
    );
}

export interface AiTotals extends AiSum {
    runs: number;
}

/** Which count of a cell holds for a filter: a run with two models counts under each of them, and once in the whole. */
function runCount({ account, model }: AiFilter): keyof AiCell["runs"] {
    if (account !== undefined && model !== undefined) {
        return "both";
    }

    return account !== undefined ? "account" : model !== undefined ? "model" : "all";
}

/** `filter` is the one that kept these cells. */
export function sumCells(cells: readonly AiCell[], filter: AiFilter): AiTotals {
    const count = runCount(filter);
    const total: AiTotals = {
        runs: 0,
        calls: 0,
        failed: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        listUsd: 0,
        paidUsd: 0,
        unpriced: 0,
        ms: 0,
        timed: 0,
    };

    for (const cell of cells) {
        total.runs += cell.runs[count];
        total.calls += cell.calls;
        total.failed += cell.failed;
        total.tokens.input += cell.tokens.input;
        total.tokens.output += cell.tokens.output;
        total.tokens.cacheRead += cell.tokens.cacheRead;
        total.tokens.cacheWrite += cell.tokens.cacheWrite;
        total.listUsd += cell.listUsd;
        total.paidUsd += cell.paidUsd;
        total.unpriced += cell.unpriced;
        total.ms += cell.ms;
        total.timed += cell.timed;
    }

    return total;
}

export function allTokens(tokens: AiSum["tokens"]): number {
    return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

/** null: nobody knows the time of these calls, which is no zero. */
export function measureOf(total: AiTotals, measure: AiMeasure): number | null {
    switch (measure) {
        case "tokens":
            return allTokens(total.tokens);
        case "list":
            return total.listUsd;
        case "paid":
            return total.paidUsd;
        case "time":
            return total.timed === 0 ? null : total.ms;
        case "runs":
            return total.runs;
    }
}

export function timeWords(ms: number, timed: number): string {
    return timed === 0 ? "" : formatDuration(ms);
}

export function formatMeasure(value: number | null, measure: AiMeasure): string {
    if (value === null) {
        return "not known";
    }

    if (measure === "tokens") {
        return formatNumber(value);
    }

    if (measure === "time") {
        return formatDuration(value);
    }

    return measure === "runs" ? value.toLocaleString("en-US") : usd(value);
}

/** Seven colours hold apart for every reader; the rest is "Other". */
export const SERIES_SLOTS = 7;
export const OTHER = "other";

function groupBy(cells: readonly AiCell[], split: AiSplit): Map<string, AiCell[]> {
    const groups = new Map<string, AiCell[]>();

    for (const cell of cells) {
        const group = groups.get(cell[split]);

        if (group) {
            group.push(cell);
        } else {
            groups.set(cell[split], [cell]);
        }
    }

    return groups;
}

/**
 * The colour slot of each account, model or source: ranked over the whole window by tokens, so a filter or another
 * measure never repaints one.
 */
export function seriesSlots(cells: readonly AiCell[], split: AiSplit): Map<string, number> {
    const ranked = [...groupBy(cells, split)]
        .map(([id, group]) => ({ id, total: sumCells(group, {}) }))
        .sort(
            (a, b) =>
                allTokens(b.total.tokens) - allTokens(a.total.tokens) ||
                b.total.calls - a.total.calls ||
                a.id.localeCompare(b.id)
        );

    return new Map(ranked.slice(0, SERIES_SLOTS).map((entry, at) => [entry.id, at + 1]));
}

export interface AiSeries {
    key: string;
    /** 1 to SERIES_SLOTS, or null for "Other". */
    slot: number | null;
    name: string;
}

export interface AiBar {
    t: string;
    /** By `AiSeries.key`; a part with no calls is left out, and null is a part whose time nobody knows. */
    parts: Record<string, number | null>;
    total: number | null;
}

export function stackBars({
    cells,
    filter,
    buckets,
    split,
    measure,
    slots,
    nameOf,
}: {
    cells: readonly AiCell[];
    filter: AiFilter;
    buckets: readonly string[];
    split: AiSplit;
    measure: AiMeasure;
    slots: ReadonlyMap<string, number>;
    nameOf: (id: string) => string;
}): { series: AiSeries[]; bars: AiBar[]; overlaps: boolean } {
    const present = new Set(cells.map((cell) => cell[split]));
    const series: AiSeries[] = [...slots]
        .filter(([id]) => present.has(id))
        .map(([id, slot]) => ({ key: `s${slot}`, slot, name: nameOf(id) }));

    if ([...present].some((id) => !slots.has(id))) {
        series.push({ key: OTHER, slot: null, name: "Other" });
    }

    const byBucket = new Map<string, AiCell[]>();

    for (const cell of cells) {
        const held = byBucket.get(cell.t);

        if (held) {
            held.push(cell);
        } else {
            byBucket.set(cell.t, [cell]);
        }
    }

    const bars = buckets.map((t) => {
        const held = byBucket.get(t) ?? [];
        const groups = new Map<string, AiCell[]>();

        for (const cell of held) {
            const slot = slots.get(cell[split]);
            const key = slot === undefined ? OTHER : `s${slot}`;
            const group = groups.get(key);

            if (group) {
                group.push(cell);
            } else {
                groups.set(key, [cell]);
            }
        }

        const parts: Record<string, number | null> = {};

        for (const [key, group] of groups) {
            // Counted as a pick of that account or model counts them, so a bar and the ranked list agree.
            const counted = [...groupBy(group, split)].map(([id, own]) => sumCells(own, { ...filter, [split]: id }));
            parts[key] =
                measure === "runs"
                    ? counted.reduce((runs, total) => runs + total.runs, 0)
                    : measureOf(sumCells(group, filter), measure);
        }

        return { t, parts, total: measureOf(sumCells(held, filter), measure) };
    });

    // A run with two accounts or models stands under each of them and once in the sum.
    const overlaps =
        measure === "runs" &&
        bars.some((bar) => Object.values(bar.parts).reduce<number>((all, part) => all + (part ?? 0), 0) !== bar.total);

    return { series, bars, overlaps };
}

/**
 * What the page has to show. A window in which an integration only stood still has no call and so no cell, and its
 * row in the log still says why.
 */
export function pageShows({ sources, cells }: Pick<AiUsageResult, "sources" | "cells">): "nothing" | "log" | "all" {
    if (cells.length > 0) {
        return "all";
    }

    return sources.length > 0 ? "log" : "nothing";
}

export interface AiRankRow {
    id: string;
    value: number | null;
}

/** The accounts, models or sources, the largest first; those with no known value last. Each says what a pick of it shows. */
export function rankBy(cells: readonly AiCell[], filter: AiFilter, split: AiSplit, measure: AiMeasure): AiRankRow[] {
    return [...groupBy(cells, split)]
        .map(([id, group]) => ({ id, value: measureOf(sumCells(group, { ...filter, [split]: id }), measure) }))
        .sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.id.localeCompare(b.id));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A bucket as its axis says it. `t` is already in the window's zone, so it is read as written. */
export function bucketLabel(t: string, grain: AiUsageResult["window"]["grain"]): string {
    const day = `${MONTHS[Number(t.slice(5, 7)) - 1]} ${Number(t.slice(8, 10))}`;

    if (grain === "hour") {
        return `${t.slice(11, 13)}:00`;
    }

    return grain === "week" ? `Week of ${day}` : day;
}

export function nameOfSplit(data: AiUsageResult, split: AiSplit): (id: string) => string {
    const names =
        split === "account"
            ? new Map(data.accounts.map((account) => [account.id, account.name]))
            : split === "source"
              ? new Map(data.sources.map((source) => [source.id, source.title]))
              : new Map<string, string>();

    return (id) => names.get(id) ?? (id || "Unknown");
}
