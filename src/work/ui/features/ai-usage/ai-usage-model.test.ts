import { describe, expect, it } from "bun:test";
import type { AiCell, AiSource } from "@genesiscz/utils/work/ai-usage/shapes";
import {
    bucketLabel,
    filterCells,
    formatMeasure,
    measureOf,
    OTHER,
    pageShows,
    parseAiSearch,
    rankBy,
    seriesSlots,
    stackBars,
    sumCells,
} from "./ai-usage-model";

function cell(over: Partial<AiCell> = {}): AiCell {
    return {
        t: "2026-12-30",
        source: "mail",
        account: "work",
        model: "model-a",
        runs: { all: 1, account: 1, model: 1, both: 1 },
        calls: 2,
        failed: 0,
        tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
        listUsd: 0.5,
        paidUsd: 0,
        unpriced: 0,
        ms: 1000,
        timed: 2,
        ...over,
    };
}

const sources: AiSource[] = [
    { id: "mail", kind: "integration", title: "Mail" },
    { id: "agents", kind: "agent", title: "Agents" },
];

describe("the address", () => {
    it("drops defaults and values that do not parse", () => {
        expect(parseAiSearch({ range: "7d", measure: "tokens", kind: "robot", outcome: "done", account: "" })).toEqual(
            {}
        );
        expect(parseAiSearch({ range: "30d", outcome: "waits", view: "table", model: "model-a" })).toEqual({
            range: "30d",
            outcome: "waits",
            view: "table",
            model: "model-a",
        });
    });
});

describe("cells", () => {
    it("filters by the kind of the source and by each dimension", () => {
        const cells = [cell(), cell({ source: "agents", account: "personal" })];

        expect(filterCells(cells, sources, { kind: "agent" })).toEqual([cells[1]]);
        expect(filterCells(cells, sources, { account: "work", source: "agents" })).toEqual([]);
        expect(filterCells(cells, sources, {})).toHaveLength(2);
    });

    it("sums, and says nothing about a time that no call gave", () => {
        const total = sumCells([cell(), cell({ paidUsd: 0.25, timed: 0, ms: 0 })], {});

        expect(total.runs).toBe(2);
        expect(measureOf(total, "tokens")).toBe(40);
        expect(measureOf(total, "paid")).toBe(0.25);
        expect(measureOf(total, "time")).toBe(1000);
        expect(measureOf(sumCells([cell({ timed: 0 })], {}), "time")).toBeNull();
        expect(formatMeasure(null, "time")).toBe("not known");
        expect(formatMeasure(0, "paid")).toBe("$0.00");
        expect(formatMeasure(0.00123, "paid")).toBe("$0.0012");
        expect(formatMeasure(0.00003, "paid")).toBe("<$0.0001");
        expect(formatMeasure(828.456, "list")).toBe("$828.46");
        expect(formatMeasure(1500.76, "list")).toBe("$1,501");
    });
});

describe("a run with two models", () => {
    const cells = [cell(), cell({ model: "model-b", runs: { all: 0, account: 0, model: 1, both: 1 } })];

    it("counts once in the whole and once under each model that is picked", () => {
        const picked = filterCells(cells, sources, { model: "model-b" });

        expect(sumCells(cells, {}).runs).toBe(1);
        expect(sumCells(cells, { account: "work" }).runs).toBe(1);
        expect(sumCells(picked, { model: "model-b" }).runs).toBe(1);
        expect(sumCells(picked, { account: "work", model: "model-b" }).runs).toBe(1);
        expect(rankBy(cells, {}, "model", "runs").map(({ value }) => value)).toEqual([1, 1]);
        expect(rankBy(picked, { model: "model-b" }, "account", "runs")).toEqual([{ id: "work", value: 1 }]);
    });
});

describe("a chart of runs", () => {
    const cells = [cell(), cell({ model: "model-b", runs: { all: 0, account: 0, model: 1, both: 1 } })];

    it("counts a run under each model that it used, as the ranked list does, and says that the parts overlap", () => {
        const { bars, overlaps } = stackBars({
            cells,
            filter: {},
            buckets: ["2026-12-30"],
            split: "model",
            measure: "runs",
            slots: seriesSlots(cells, "model"),
            nameOf: (id) => id,
        });

        expect(bars[0].parts).toEqual({ s1: 1, s2: 1 });
        expect(bars[0].total).toBe(1);
        expect(overlaps).toBe(true);
    });

    it("shows the log of a window that holds only a stop", () => {
        expect(pageShows({ sources, cells: [] })).toBe("log");
        expect(pageShows({ sources: [], cells: [] })).toBe("nothing");
        expect(pageShows({ sources, cells })).toBe("all");
    });
});

describe("series", () => {
    const many = Array.from({ length: 9 }, (_, at) =>
        cell({ account: `account-${at}`, tokens: { input: 100 - at, output: 0, cacheRead: 0, cacheWrite: 0 } })
    );

    it("keeps the colour of an account when a filter removes the others", () => {
        const slots = seriesSlots(many, "account");
        const one = stackBars({
            cells: [many[3]],
            filter: { account: "account-3" },
            buckets: ["2026-12-30"],
            split: "account",
            measure: "runs",
            slots,
            nameOf: (id) => id,
        });

        expect(one.series).toEqual([{ key: "s4", slot: 4, name: "account-3" }]);
    });

    it("folds all after the seventh into Other and keeps empty buckets", () => {
        const { series, bars } = stackBars({
            cells: many,
            filter: {},
            buckets: ["2026-12-29", "2026-12-30"],
            split: "account",
            measure: "runs",
            slots: seriesSlots(many, "account"),
            nameOf: (id) => id,
        });

        expect(series).toHaveLength(8);
        expect(series.at(-1)).toEqual({ key: OTHER, slot: null, name: "Other" });
        expect(bars[0]).toEqual({ t: "2026-12-29", parts: {}, total: 0 });
        expect(bars[1].parts[OTHER]).toBe(2);
        expect(bars[1].total).toBe(9);
    });

    it("ranks the largest first and an unknown time last", () => {
        const rows = rankBy([cell({ timed: 0 }), cell({ account: "personal" })], {}, "account", "time");

        expect(rows.map((row) => row.id)).toEqual(["personal", "work"]);
    });

    it("reads a bucket as written", () => {
        expect(bucketLabel("2026-12-30T07", "hour")).toBe("07:00");
        expect(bucketLabel("2026-12-28", "week")).toBe("Week of Dec 28");
    });
});
