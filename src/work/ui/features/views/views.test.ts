import { describe, expect, test } from "bun:test";
import { parseSettingsDoc, patchDoc } from "@app/work/ui/lib/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { toggleCardField } from "../board/BoardBar";
import { entriesByDay, monthWeeks, overdueNodes, unscheduledNodes, weekDays } from "./calendar-model";
import { flowWeeks, type JournalRow, percentile } from "./charts-model";
import { addDays, addMonths, dayRange, weekOf } from "./days";
import { layoutLinkGraph } from "./link-graph";
import { linkReadParams, linksOf } from "./link-reads";
import { isPinned, parseFavorites, parseRecents, RECENTS_MAX, recordRecent, togglePin } from "./pins";
import { chainLinks, chainWords, highlightParts, queryWords, resultsByProject, snippetOf } from "./search-model";
import { createUiDocStore, type DocStorage } from "./ui-doc";
import { placeOf } from "./ViewsSidebar";
import {
    hoursLabel,
    LATER,
    loadTone,
    NO_DATES,
    OVERDUE,
    spreadHours,
    weekColumns,
    workloadRows,
} from "./workload-model";

function node(ref: string, extra: Partial<OutlineNode> = {}): OutlineNode {
    return {
        ref,
        state: "open",
        type: "task",
        title: `Title ${ref}`,
        project: "demo",
        key: ref,
        above: null,
        via: "root",
        depth: 0,
        children: 0,
        rollup: { total: 0, open: 0, states: {} },
        match: true,
        tags: [],
        updatedTs: "2026-12-07T10:00:00.000Z",
        createdTs: "2026-12-07T10:00:00.000Z",
        stateSinceTs: "2026-12-07T10:00:00.000Z",
        blockedBy: 0,
        blocks: 0,
        ready: false,
        ...extra,
    };
}

const NOW = new Date("2026-12-09T10:00:00.000Z");

function ok(data: unknown): Reply<unknown> {
    return { v: 1, verb: "test", ok: true, data, diagnostics: [], next: [] };
}

function conflict(): Reply<unknown> {
    return {
        v: 1,
        verb: "test",
        ok: false,
        diagnostics: [{ code: "REV_CONFLICT", message: "changed", severity: "error" }],
        next: [],
    };
}

describe("days", () => {
    test("a week starts on Monday and months roll over the year", () => {
        expect(weekOf("2026-12-09")).toBe("2026-12-07");
        expect(weekOf("2026-12-13")).toBe("2026-12-07");
        expect(addMonths("2026-12", 1)).toBe("2027-01");
        expect(addMonths("2026-01", -1)).toBe("2025-12");
        expect(dayRange("2026-12-30", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    });
});

describe("pins and recents", () => {
    test("a pin toggles, and a stored value of another shape reads as empty", () => {
        const empty = parseFavorites({ v: 2, items: "x" });
        const pinned = togglePin(empty, "item", "w_a", NOW);
        expect(isPinned(pinned, "item", "w_a")).toBe(true);
        expect(isPinned(pinned, "project", "w_a")).toBe(false);
        expect(togglePin(pinned, "item", "w_a", NOW).items).toEqual([]);
        expect(
            parseFavorites({ v: 1, items: [{ kind: "item", ref: "w_a", ts: "t" }, { kind: "bad" }] }).items
        ).toHaveLength(1);
    });

    test("a recent place moves to the front, once, and the list keeps 50", () => {
        let doc = parseRecents(undefined);
        doc = recordRecent(doc, "item", "w_a", NOW);
        doc = recordRecent(doc, "project", "demo", NOW);
        doc = recordRecent(doc, "item", "w_a", NOW);
        expect(doc.items.map((item) => item.ref)).toEqual(["w_a", "demo"]);

        for (let n = 0; n < 60; n += 1) {
            doc = recordRecent(doc, "item", `w_${n}`, NOW);
        }

        expect(doc.items).toHaveLength(RECENTS_MAX);
    });

    test("the doc store writes to the server and applies its change again after a revision conflict", async () => {
        const storage: DocStorage & { data: Map<string, string> } = {
            data: new Map(),
            read(key) {
                return this.data.get(key) ?? null;
            },
            write(key, value) {
                this.data.set(key, value);
            },
        };
        let server: { value: unknown; rev: number } = {
            value: { v: 1, items: [{ kind: "project", ref: "other", ts: "t" }] },
            rev: 1,
        };
        let conflicts = 1;
        const store = createUiDocStore({
            key: "web.favorites",
            localKey: "local",
            parse: parseFavorites,
            storage,
            call: async (method, params) => {
                if (method === "uiGet") {
                    return ok({ values: { "web.favorites": server } });
                }

                if (conflicts > 0) {
                    conflicts -= 1;
                    // Another tab wrote in between.
                    server = { value: { v: 1, items: [{ kind: "project", ref: "third", ts: "t" }] }, rev: 2 };
                    return conflict();
                }

                server = { value: params.value, rev: server.rev + 1 };
                return ok({ rev: server.rev });
            },
        });
        await store.start();
        expect(store.get().source).toBe("server");
        await store.update((doc) => togglePin(doc, "item", "w_a", NOW));
        expect(parseFavorites(server.value).items.map((pin) => pin.ref)).toEqual(["third", "w_a"]);
        expect(parseFavorites(SafeJSON.parse(storage.data.get("local") ?? "{}")).items).toHaveLength(2);
    });
});

describe("an early change", () => {
    test("a change made before the first read lands on top of what the server held", async () => {
        let server: { value: unknown; rev: number } = {
            value: { v: 1, items: [{ kind: "project", ref: "older", ts: "t" }] },
            rev: 4,
        };
        const store = createUiDocStore({
            key: "web.recents",
            localKey: "local",
            parse: parseRecents,
            storage: { read: () => null, write: () => undefined },
            call: async (method, params) => {
                if (method === "uiGet") {
                    return ok({ values: { "web.recents": server } });
                }

                server = { value: params.value, rev: server.rev + 1 };
                return ok({ rev: server.rev });
            },
        });
        await store.update((doc) => recordRecent(doc, "item", "w_new", NOW));
        expect(parseRecents(server.value).items.map((item) => item.ref)).toEqual(["w_new", "older"]);
    });
});

describe("a pin when the server holds none yet", () => {
    test("another tab's first write in between is a conflict, so both pins stay", async () => {
        const server: { doc: { value: unknown; rev: number } | null } = { doc: null };
        let reads = 0;
        const store = createUiDocStore({
            key: "web.favorites",
            localKey: "local",
            parse: parseFavorites,
            storage: { read: () => null, write: () => undefined },
            call: async (method, params) => {
                if (method === "uiGet") {
                    const reply = ok({ values: { "web.favorites": server.doc } });
                    reads += 1;

                    if (reads === 1) {
                        // Another tab writes right after this read said the key is absent.
                        server.doc = { value: { v: 1, items: [{ kind: "project", ref: "other", ts: "t" }] }, rev: 1 };
                    }

                    return reply;
                }

                const rev = server.doc?.rev ?? 0;

                if (params.ifRev !== undefined && params.ifRev !== rev) {
                    return conflict();
                }

                server.doc = { value: params.value, rev: rev + 1 };
                return ok({ rev: server.doc.rev });
            },
        });

        await store.update((doc) => togglePin(doc, "item", "w_new", NOW));
        expect(
            parseFavorites(server.doc?.value)
                .items.map((item) => item.ref)
                .sort()
        ).toEqual(["other", "w_new"]);
    });
});

describe("the place in the address", () => {
    test("a malformed item or project part is read as typed", () => {
        expect(placeOf("/item/w_%E0%A4%A", {})).toEqual({ item: "w_%E0%A4%A", project: undefined });
        expect(placeOf("/p/100%", { item: "50%" })).toEqual({ item: "50%", project: "100%" });
    });
});

describe("search", () => {
    test("operators are not words, and the title is cut into matched parts", () => {
        expect(queryWords("Retry tag:perf -tag:x retry  PDF")).toEqual(["retry", "pdf"]);
        expect(highlightParts("PDF retry for PDFs", ["pdf"])).toEqual([
            { text: "PDF", hit: true },
            { text: " retry for ", hit: false },
            { text: "PDF", hit: true },
            { text: "s", hit: false },
        ]);
    });

    test("a snippet sits around the first match, in plain words", () => {
        const body = `# Heading\n\nSome **bold** intro. ${"word ".repeat(40)}the retry loop fails [here](http://x) again.`;
        const snippet = snippetOf(body, ["retry"], 30);
        expect(snippet.hit).toBe(true);
        expect(snippet.text).toContain("retry loop");
        expect(snippet.text.startsWith("…")).toBe(true);
        expect(snippet.text).not.toContain("http");
        expect(snippetOf("No match here", ["zzz"]).hit).toBe(false);
    });

    test("chains read both ways and results group by project without ancestors", () => {
        const links = chainLinks({
            out: [
                { from: "w_a", kind: "recheck-of", to: "w_b" },
                { from: "w_a", kind: "parent", to: "w_p" },
            ],
            in: [{ from: "w_c", kind: "follow-up-of", to: "w_a" }],
        });
        expect(links.map(chainWords)).toEqual(["recheck of", "followed up by"]);
        const groups = resultsByProject([
            node("project:demo", { type: "project" }),
            node("w_parent", { match: false }),
            node("w_a"),
            node("w_b", { project: "other" }),
        ]);
        expect(groups.map((group) => [group.project, group.nodes.map((n) => n.ref)])).toEqual([
            ["demo", ["w_a"]],
            ["other", ["w_b"]],
        ]);
    });
});

describe("calendar", () => {
    test("a month is whole Monday weeks, and a span shows its days only in the week view", () => {
        const weeks = monthWeeks("2026-12");
        expect(weeks[0]?.[0]).toBe("2026-11-30");
        expect(weeks.at(-1)?.at(-1)).toBe("2027-01-03");
        const spanning = node("w_s", { start: "2026-12-07", due: "2026-12-10" });
        const days = weekDays("2026-12-09");
        const week = entriesByDay([spanning], days, "week");
        expect(week.get("2026-12-07")?.map((entry) => entry.role)).toEqual(["start"]);
        expect(week.get("2026-12-08")?.map((entry) => entry.role)).toEqual(["span"]);
        expect(week.get("2026-12-10")?.map((entry) => entry.role)).toEqual(["due"]);
        expect(entriesByDay([spanning], days, "month").get("2026-12-08")).toEqual([]);
    });

    test("overdue are open and past due; unscheduled are open without a due day", () => {
        const nodes = [
            node("w_late", { due: "2026-12-01" }),
            node("w_done", { due: "2026-12-01", state: "done" }),
            node("w_none"),
            node("project:demo", { type: "project" }),
        ];
        expect(overdueNodes(nodes, "2026-12-09").map((n) => n.ref)).toEqual(["w_late"]);
        expect(unscheduledNodes(nodes).map((n) => n.ref)).toEqual(["w_none"]);
    });
});

describe("workload", () => {
    const weeks = weekColumns("2026-12-09", 2);

    test("an estimate spreads over the working days between start and due", () => {
        const spread = spreadHours(node("w_a", { estimate: 10, start: "2026-12-10", due: "2026-12-16" }), weeks);
        // Thu, Fri in the first week; Mon, Tue, Wed in the second.
        expect(spread.get("2026-12-07")).toBeCloseTo(4);
        expect(spread.get("2026-12-14")).toBeCloseTo(6);
    });

    test("days outside the shown weeks and items without days get their own columns", () => {
        expect([...spreadHours(node("w_a", { estimate: 3, due: "2026-11-01" }), weeks)]).toEqual([[OVERDUE, 3]]);
        expect([...spreadHours(node("w_b", { estimate: 3, due: "2027-02-01" }), weeks)]).toEqual([[LATER, 3]]);
        expect([...spreadHours(node("w_c", { estimate: 3 }), weeks)]).toEqual([[NO_DATES, 3]]);
    });

    test("a parent counts only without estimated children, closed work never, the busiest first and nobody last", () => {
        const rows = workloadRows(
            [
                node("w_epic", { type: "epic", estimate: 50, worker: "alice" }),
                node("w_feat", { type: "feature", estimate: 6, worker: "carol", due: "2026-12-09" }),
                node("w_done", { state: "done", estimate: 50, worker: "alice" }),
                node("w_a", { estimate: 4, worker: "alice", due: "2026-12-09", above: "w_epic", key: "w_epic>w_a" }),
                node("w_b", { estimate: 8, worker: "bob", due: "2026-12-09" }),
                node("w_c", { estimate: 20, due: "2026-12-09" }),
            ],
            "worker",
            weeks
        );
        expect(rows.map((row) => [row.person, row.total])).toEqual([
            ["bob", 8],
            ["carol", 6],
            ["alice", 4],
            ["", 20],
        ]);
        expect(hoursLabel(2.26)).toBe("2.5 h");
        expect([loadTone(0, 40), loadTone(20, 40), loadTone(35, 40), loadTone(41, 40)]).toEqual([
            "quiet",
            "ok",
            "warn",
            "danger",
        ]);
    });
});

describe("flow", () => {
    const row = (seq: number, ts: string, item: string, kind: string, data?: unknown): JournalRow => ({
        seq,
        ts,
        item,
        kind,
        data,
    });

    test("a finish counts once, and cycle and lead time come from the claim and the creation", () => {
        const weeks = ["2026-11-30", "2026-12-07"];
        const { weeks: out, summary } = flowWeeks(
            [
                row(1, "2026-12-01T10:00:00.000Z", "w_a", "created", { state: "spotted" }),
                row(2, "2026-12-02T10:00:00.000Z", "w_a", "claimed"),
                row(3, "2026-12-08T10:00:00.000Z", "w_a", "moved", { from: "active", to: "fixed" }),
                row(4, "2026-12-09T10:00:00.000Z", "w_a", "moved", { from: "fixed", to: "done" }),
                row(5, "2026-12-08T11:00:00.000Z", "w_b", "moved", { from: "open", to: "dropped" }),
            ],
            weeks
        );
        expect(out.map((week) => [week.created, week.spotted, week.finished, week.dropped])).toEqual([
            [1, 1, 0, 0],
            [0, 0, 1, 1],
        ]);
        expect(summary.cycleMedian).toBe(6);
        expect(summary.leadMedian).toBe(7);
        expect(percentile([1, 2, 3, 4], 0.85)).toBe(4);
    });
});

describe("board display", () => {
    test("a card field turns on in the vocabulary's order", () => {
        expect(toggleCardField(["ref", "type"], "severity", true)).toEqual(["type", "ref", "severity"]);
        expect(toggleCardField(["type", "ref"], "type", false)).toEqual(["ref"]);
    });
});

describe("the link graph of an epic", () => {
    test("an item another follows up, rechecks, duplicates or blocks stands left of it; related sets no order", () => {
        const layout = layoutLinkGraph(
            ["a", "b", "c", "d"],
            [
                { from: "b", kind: "follow-up-of", to: "a" },
                { from: "b", kind: "follow-up-of", to: "a" },
                { from: "b", kind: "blocks", to: "c" },
                { from: "d", kind: "related", to: "a" },
                { from: "c", kind: "duplicate-of", to: "x" },
            ]
        );
        const at = Object.fromEntries(layout.nodes.map((node) => [node.ref, node.layer]));
        expect(at).toEqual({ a: 0, b: 1, c: 2, d: 0, x: 0 });
        expect(layout.edges).toHaveLength(4);
        expect(layout.nodes.find((node) => node.ref === "x")?.outside).toBe(true);
        expect(layout.layers).toBe(3);
    });

    test("a cycle ends instead of pushing items right forever", () => {
        const layout = layoutLinkGraph(
            ["a", "b"],
            [
                { from: "a", kind: "blocks", to: "b" },
                { from: "b", kind: "blocks", to: "a" },
            ]
        );
        expect(layout.layers).toBeLessThanOrEqual(2);
    });
});

describe("round fixes of the view models", () => {
    test("a year below 100 keeps its century", () => {
        expect(addDays("0099-12-31", 0)).toBe("0099-12-31");
        expect(addDays("0099-12-31", 1)).toBe("0100-01-01");
    });

    test("the items of a cycle share a column, whatever unrelated items stand beside them", () => {
        const cycle = [
            { from: "a", kind: "blocks" as const, to: "b" },
            { from: "b", kind: "blocks" as const, to: "a" },
            { from: "b", kind: "blocks" as const, to: "c" },
        ];
        const columns = (members: string[]) =>
            layoutLinkGraph(members, cycle)
                .nodes.filter((one) => "abc".includes(one.ref))
                .map((one) => [one.ref, one.layer]);

        expect(columns(["a", "b", "c"])).toEqual([
            ["a", 0],
            ["b", 0],
            ["c", 1],
        ]);
        expect(columns(["a", "b", "c", "d", "e", "f"])).toEqual(columns(["a", "b", "c"]));
    });

    test("an item finished, reopened and finished again counts once", () => {
        const moved = (seq: number, from: string, to: string): JournalRow => ({
            seq,
            ts: `2026-12-0${seq}T10:00:00.000Z`,
            item: "w_a",
            kind: "moved",
            data: { from, to },
        });
        const { summary } = flowWeeks(
            [
                moved(1, "open", "active"),
                moved(2, "active", "done"),
                moved(3, "done", "reopened"),
                moved(4, "reopened", "done"),
            ],
            ["2026-11-30"]
        );
        expect(summary.finished).toBe(1);
    });

    test("a span of years is counted per column", () => {
        const weeks = weekColumns("2026-12-09", 2);
        const spread = spreadHours(node("w_a", { estimate: 100, start: "2026-12-07", due: "9999-12-31" }), weeks);
        expect([...spread.keys()]).toEqual(["2026-12-07", "2026-12-14", LATER]);
        expect([...spread.values()].reduce((sum, hours) => sum + hours, 0)).toBeCloseTo(100);
        const weekend = spreadHours(node("w_b", { estimate: 4, start: "2026-12-12", due: "2026-12-13" }), weeks);
        expect([...weekend]).toEqual([["2026-12-07", 4]]);
    });

    test("a child that also sits in a handoff still covers its epic's estimate", () => {
        const rows = workloadRows(
            [
                node("w_epic", { type: "epic", estimate: 6, worker: "alice" }),
                node("w_a", { above: "w_epic", key: "w_epic>w_a" }),
                node("w_sub", { estimate: 4, worker: "alice", above: "w_a", key: "w_epic>w_a>w_sub" }),
                node("w_a", { above: "h_1", key: "h_1>w_a" }),
                node("w_sub", { estimate: 4, worker: "alice", above: "w_a", key: "h_1>w_a>w_sub" }),
            ],
            "worker",
            weekColumns("2026-12-09", 2)
        );
        expect(rows.map((row) => row.total)).toEqual([4]);
    });

    test("a closed child's estimate does not take the open parent's hours away", () => {
        const rows = workloadRows(
            [
                node("w_epic", { estimate: 6, worker: "alice" }),
                node("w_done", { state: "done", estimate: 4, worker: "alice", above: "w_epic" }),
            ],
            "worker",
            weekColumns("2026-12-09", 2)
        );
        expect(rows.map((row) => row.total)).toEqual([6]);
    });

    test("a batch of show reads gives every reference", () => {
        expect(linkReadParams(["w_a"]).calls).toEqual([{ method: "show", params: { ref: "w_a", section: "refs" } }]);
        const link = { from: "w_b", kind: "blocks", to: "w_a" };
        expect(linksOf([ok({ refs: { out: [], in: [link] } })])).toEqual([link]);
    });
});

describe("the doc store under a slow or absent server", () => {
    const pins = (value: unknown) => parseFavorites(value).items.map((pin) => pin.ref);
    const storage = (): DocStorage => ({ read: () => null, write: () => undefined });

    test("a pin toggled before the first read of an empty server stays pinned", async () => {
        let server: { value: unknown; rev: number } | null = null;
        const store = createUiDocStore({
            key: "web.favorites",
            localKey: "local",
            parse: parseFavorites,
            storage: storage(),
            call: async (method, params) => {
                if (method === "uiGet") {
                    return ok({ values: { "web.favorites": server } });
                }

                server = { value: params.value, rev: (server?.rev ?? 0) + 1 };
                return ok({ rev: server.rev });
            },
        });
        await store.update((doc) => togglePin(doc, "item", "w_a", NOW));
        expect(pins(store.get().value)).toEqual(["w_a"]);
        expect(pins((server as { value: unknown } | null)?.value)).toEqual(["w_a"]);
    });

    test("a failed first read is tried again, and a conflict keeps the changes made meanwhile", async () => {
        let server: { value: unknown; rev: number } = { value: { v: 1, items: [] }, rev: 1 };
        let reads = 0;
        let conflicts = 1;
        const store = createUiDocStore({
            key: "web.favorites",
            localKey: "local",
            parse: parseFavorites,
            storage: storage(),
            call: async (method, params) => {
                if (method === "uiGet") {
                    reads += 1;

                    if (reads === 1) {
                        throw new Error("offline");
                    }

                    return ok({ values: { "web.favorites": server } });
                }

                if (conflicts > 0) {
                    conflicts -= 1;
                    server = { value: server.value, rev: 2 };
                    return conflict();
                }

                server = { value: params.value, rev: server.rev + 1 };
                return ok({ rev: server.rev });
            },
        });
        await store.start();
        expect(store.get().source).toBe("local");
        const first = store.update((doc) => togglePin(doc, "item", "w_a", NOW));
        const second = store.update((doc) => togglePin(doc, "item", "w_b", NOW));
        await Promise.all([first, second]);
        expect(pins(server.value)).toEqual(["w_a", "w_b"]);
        expect(pins(store.get().value)).toEqual(["w_a", "w_b"]);
    });
});

describe("a settings patch that takes an override back", () => {
    test("an undefined key is no override, and a project without one leaves the document", () => {
        const before = parseSettingsDoc({ global: {}, projects: {} });
        const after = patchDoc(before, { density: "compact" }, "project", "demo");
        const undone = patchDoc(after, { density: undefined }, "project", "demo");

        expect(after.projects.demo).toEqual({ density: "compact" });
        expect(Object.keys(undone.projects)).toEqual([]);
    });
});
