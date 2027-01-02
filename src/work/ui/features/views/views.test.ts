import { describe, expect, test } from "bun:test";
import { pathSteps } from "@app/work/ui/components/item-path";
import {
    daysFor,
    dayTitle,
    dayToShow,
    LEFT_OUT,
    placedRow,
    reasonWords,
    roomOf,
    shiftWeek,
    showDay,
} from "@app/work/ui/features/week/week-model";
import { WorkCallError } from "@app/work/ui/lib/api";
import {
    CALENDAR_DAY_KINDS,
    type CalendarDayKind,
    calendarDayKind,
    calendarListFilters,
    isNarrowed,
    LIST_SORT_WORD,
    listSortOf,
} from "@app/work/ui/lib/calendar";
import { parseWorkSearch } from "@app/work/ui/lib/search";
import { parseSettingsDoc, patchDoc } from "@app/work/ui/lib/settings";
import { TIME_DEFAULTS } from "@app/work/ui/lib/time-tone";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { OPEN_STATES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import type { WeekProposal, WeekResult } from "@genesiscz/utils/work/week/shapes";
import {
    changedLately,
    forgetSearch,
    myActiveItems,
    newlyAdded,
    parseSearches,
    recordSearch,
    SEARCHES_MAX,
    viewsFor,
    waitingForMe,
} from "../blocks/blocks-model";
import { toggleCardField } from "../board/BoardBar";
import {
    countWords,
    crowdedDay,
    crowdWords,
    dayEntries,
    dayListHeading,
    dayOf,
    dayRows,
    dropRefusal,
    entriesByDay,
    entriesByKind,
    isPlannedDay,
    LIST_STEP,
    listableFilters,
    listCountWords,
    monthWeeks,
    overdueNodes,
    readsClosed,
    showByMeaning,
    unplannedCount,
    unplannedCountParams,
    unplannedParams,
    unplannedRows,
    unscheduledNodes,
    weekDays,
} from "./calendar-model";
import { lateNodes } from "./calendar-time";
import { axisStep, flowWeeks, type JournalRow, percentile } from "./charts-model";
import { addDays, addMonths, dayRange, weekOf } from "./days";
import { layoutLinkGraph } from "./link-graph";
import { linkReadParams, linksOf } from "./link-reads";
import {
    forgetRecents,
    isGone,
    isPinned,
    parseFavorites,
    parseRecents,
    RECENTS_MAX,
    recordRecent,
    togglePin,
} from "./pins";
import { chainLinks, chainWords, highlightParts, queryWords, resultsByProject, snippetOf } from "./search-model";
import { createUiDocStore, type DocStorage } from "./ui-doc";
import { placeOf } from "./ViewsSidebar";
import {
    countRows,
    hoursLabel,
    isPersonOf,
    LATER,
    loadTone,
    NO_DATES,
    NOBODY,
    notEstimated,
    notPlanned,
    OVERDUE,
    openWork,
    planTree,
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

    test("a place that stopped existing leaves the recent list, and only a 'not found' reads as gone", () => {
        let doc = parseRecents(undefined);
        doc = recordRecent(doc, "item", "w_a", NOW);
        doc = recordRecent(doc, "project", "atlas-old", NOW);
        doc = recordRecent(doc, "item", "w_b", NOW);
        const left = forgetRecents(doc, [
            { kind: "item", ref: "w_a" },
            { kind: "project", ref: "atlas-old" },
        ]);
        expect(left.items.map((item) => item.ref)).toEqual(["w_b"]);
        expect(forgetRecents(left, [{ kind: "item", ref: "w_a" }]).items).toEqual(left.items);
        const missing = new WorkCallError("show", [{ code: "NOT_FOUND", severity: "error", message: "No item w_a" }]);
        const offline = new WorkCallError("show", [{ code: "http", severity: "error", message: "HTTP 502" }], 502);
        expect(isGone(missing)).toBe(true);
        expect(isGone(offline)).toBe(false);
        expect(isGone(new Error("Not saved: the dashboard server cannot be reached."))).toBe(false);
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

    test("a result's path names its plan parents, the top first, without the project rows or a handoff", () => {
        const nodes = [
            node("project:atlas-web", { type: "project", title: "atlas-web" }),
            node("w_epic", { above: "project:atlas-web", title: "Checkout redesign", match: false }),
            node("w_step", { above: "w_epic", via: "parent", title: "Address step", match: false }),
            node("w_hit", { above: "w_step", via: "parent", title: "Update the translations" }),
            node("w_hand", { above: "w_epic", via: "parent", type: "handoff", title: "Hand the copy over" }),
            node("w_hit", { above: "w_hand", via: "member", parent: "w_step", title: "Update the translations" }),
        ];
        const byRef = new Map(nodes.map((entry) => [entry.ref, entry]));
        expect(pathSteps(nodes[3] as OutlineNode, byRef).map((step) => step.title)).toEqual([
            "Checkout redesign",
            "Address step",
        ]);
        expect(pathSteps(nodes[5] as OutlineNode, byRef).map((step) => step.title)).toEqual([
            "Checkout redesign",
            "Address step",
        ]);
        expect(pathSteps(nodes[3] as OutlineNode, byRef, "w_epic").map((step) => step.title)).toEqual(["Address step"]);
        const loop = node("w_loop", { above: "w_loop", via: "parent" });
        expect(pathSteps(loop, new Map([["w_loop", loop]]))).toHaveLength(1);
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

    test("the overdue strip takes the shared verdict: open items past their due day, the oldest first", () => {
        const nodes = [
            node("w_new", { due: "2026-12-08" }),
            node("w_old", { due: "2026-12-01" }),
            node("w_today", { due: "2026-12-09" }),
            node("w_done", { due: "2026-12-01", state: "done" }),
            node("project:demo", { type: "project", due: "2026-12-01" }),
        ];
        expect(lateNodes(nodes, TIME_DEFAULTS, NOW).map((entry) => entry.ref)).toEqual(["w_old", "w_new"]);
        expect(lateNodes(nodes, { ...TIME_DEFAULTS, tones: false }, NOW)).toHaveLength(2);
    });

    test("the list beside the calendar reads the open items without the day, with the words, the filters and a bound", () => {
        const filters = parseWorkSearch({ q: "login", type: ["bug"], severity: ["high", "none"], tag: ["ui"] });
        const params = unplannedParams({
            day: "due",
            project: "atlas-web",
            filters,
            sort: "updated",
            limit: LIST_STEP,
        });
        expect(params).toMatchObject({
            project: "atlas-web",
            q: "login",
            type: ["bug"],
            severity: ["high"],
            tag: ["ui"],
            due: "none",
            order: "updated",
            limit: 50,
        });
        expect(params.state).toEqual([...OPEN_STATES]);
        expect(params.start).toBeUndefined();

        const started = unplannedParams({
            day: "start",
            filters: parseWorkSearch({ state: ["done"], projects: ["atlas-web"] }),
            sort: "created",
            limit: 100,
        });
        expect(started).toMatchObject({
            start: "none",
            state: ["done"],
            projects: ["atlas-web"],
            order: "created",
            limit: 100,
        });
        expect(started.due).toBeUndefined();
        expect(started.project).toBeUndefined();
        // In one project, a project pick made across projects does not narrow the read.
        const scoped = unplannedParams({
            day: "due",
            project: "atlas-web",
            filters: parseWorkSearch({ projects: ["atlas-api"] }),
            sort: "updated",
            limit: 50,
        });
        expect(scoped.projects).toBeUndefined();
        const counting = unplannedCountParams(params);
        expect(counting).toMatchObject({ q: "login", due: "none" });
        // One count serves every page and every sort: the page, the order and the columns stay out of it.
        expect(Object.keys(counting).filter((key) => ["fields", "limit", "after", "order"].includes(key))).toEqual([]);
    });

    test("the list's count is the page when it came back short, else the store's count, with no cap", () => {
        expect(unplannedCount({ page: 12, limit: 50, counted: undefined })).toEqual({ count: 12, more: false });
        const waiting = unplannedCount({ page: 50, limit: 50, counted: undefined });
        expect(waiting).toEqual({ more: true });
        expect(countWords(waiting, 50)).toBe("50+");
        const counted = unplannedCount({ page: 50, limit: 50, counted: 1220 });
        expect(counted).toEqual({ count: 1220, more: true });
        expect(countWords(counted, 50)).toBe("1220");
        expect(unplannedCount({ page: 100, limit: 100, counted: 100 }).more).toBe(false);
        expect(countWords(unplannedCount({ page: 50, limit: 50, counted: 7300 }), 50)).toBe("7300");
        expect(listableFilters(parseWorkSearch({ severity: ["none"] })).severity).toBeUndefined();
        const rows = unplannedRows([
            { ref: "w_a", title: "Same title" },
            { title: "No ref" },
            { ref: "w_b", title: "Same title", project: "atlas-web" },
        ]);
        expect(rows.map((row) => row.ref)).toEqual(["w_a", "w_b"]);
    });

    test("each kind puts an item on its own day: due with its start, start, created, changed and closed", () => {
        const item = node("w_k", {
            start: "2026-12-07",
            due: "2026-12-10",
            createdTs: "2026-12-08T11:00:00.000Z",
            updatedTs: "2026-12-09T11:00:00.000Z",
        });
        const closed = node("w_c", { state: "done", stateSinceTs: "2026-12-11T11:00:00.000Z" });
        const days = weekDays("2026-12-09");
        const on = (kind: CalendarDayKind) =>
            [...entriesByKind({ nodes: [item, closed], days, mode: "week", kind }).entries()].flatMap(([day, list]) =>
                list.map((entry) => `${day} ${entry.node.ref} ${entry.role}`)
            );
        expect(on("due")).toEqual([
            "2026-12-07 w_k start",
            "2026-12-08 w_k span",
            "2026-12-09 w_k span",
            "2026-12-10 w_k due",
        ]);
        expect(on("start")).toEqual(["2026-12-07 w_k day"]);
        expect(on("created")).toEqual(["2026-12-07 w_c day", "2026-12-08 w_k day"]);
        expect(on("changed")).toEqual(["2026-12-07 w_c day", "2026-12-09 w_k day"]);
        expect(on("closed")).toEqual(["2026-12-11 w_c day"]);
        expect(dayOf(item, "closed")).toBeUndefined();
        expect(dayOf(node("w_bad", { createdTs: "not a time" }), "created")).toBeUndefined();
    });

    test("the line over the calendar says what a cell means, and only a planned day takes a drop", () => {
        expect(showByMeaning("created", false)).toBe("Open items on the day each was created");
        expect(showByMeaning("created", true)).toBe("Items on the day each was created");
        expect(showByMeaning("closed", false)).toBe("Done and dropped items on the day each was closed");
        // The word before the rename still opens the same lens, from an old address or a saved setting.
        expect(calendarDayKind("updated")).toBe("changed");
        expect(calendarDayKind("changed")).toBe("changed");
        expect(calendarDayKind("made")).toBeUndefined();
        expect(CALENDAR_DAY_KINDS.filter(isPlannedDay)).toEqual(["due", "start"]);
        expect(CALENDAR_DAY_KINDS.map((kind) => dropRefusal(kind) !== undefined)).toEqual([
            false,
            false,
            true,
            true,
            true,
        ]);
        expect(readsClosed("closed", false)).toBe(true);
        expect(readsClosed("created", false)).toBe(false);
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

describe("workload views", () => {
    const nodes = [
        node("e1", { type: "epic", key: "e1", children: 3, rollup: { total: 3, open: 3, states: {} } }),
        node("t1", { key: "e1>t1", above: "e1", via: "parent", depth: 1 }),
        node("t2", {
            key: "e1>t2",
            above: "e1",
            via: "parent",
            depth: 1,
            state: "active",
            worker: "w-one",
            estimate: 4,
            due: "2026-12-18",
        }),
        node("t3", { key: "e1>t3", above: "e1", via: "parent", depth: 1, for: "alice", start: "2026-12-16" }),
        node("t4", { state: "spotted" }),
        node("t5", { state: "done" }),
        // A member of a handoff shows a second time; it counts once.
        node("t1", { key: "h1>t1", above: "h1", via: "member", depth: 1 }),
    ];

    test("open work counts each item once; the lists hold only the items with nothing open below them", () => {
        expect(openWork(nodes).map((entry) => entry.ref)).toEqual(["e1", "t1", "t2", "t3", "t4"]);
        expect(notEstimated(nodes).map((entry) => entry.ref)).toEqual(["t1", "t3", "t4"]);
        expect(notPlanned(nodes).map((entry) => entry.ref)).toEqual(["t1", "t4"]);
        // An estimate of 0 hours is an estimate.
        expect(notEstimated([node("w_zero", { estimate: 0 })])).toEqual([]);
    });

    test("items per person: open, active, hours, not estimated and not planned, nobody last", () => {
        expect(countRows(nodes, "worker")).toEqual([
            { person: "w-one", open: 1, active: 1, hours: 4, unestimated: 0, unplanned: 0 },
            { person: "", open: 3, active: 0, hours: 0, unestimated: 3, unplanned: 2 },
        ]);
        expect(countRows(nodes, "for")).toEqual([
            { person: "alice", open: 1, active: 0, hours: 0, unestimated: 1, unplanned: 0 },
            { person: "", open: 3, active: 1, hours: 4, unestimated: 2, unplanned: 2 },
        ]);
        expect(isPersonOf(nodes[1] ?? node("x"), "worker", NOBODY)).toBe(true);
        expect(isPersonOf(nodes[2] ?? node("x"), "worker", "w-one")).toBe(true);
        expect(isPersonOf(nodes[3] ?? node("x"), "for", "w-one")).toBe(false);
    });

    test("the lists read as a tree: each parent once, before its first listed item, project nodes left out", () => {
        const rows = planTree(nodes, notEstimated(nodes));
        expect(rows.map((row) => [row.node.ref, row.context])).toEqual([
            ["e1", true],
            ["t1", false],
            ["t3", false],
            ["t4", false],
        ]);
        expect(planTree(nodes, [node("t4")]).map((row) => row.node.ref)).toEqual(["t4"]);

        const project = node("project:demo", { type: "project", key: "project:demo" });
        const child = node("w_x", { key: "project:demo>w_x", above: "project:demo", depth: 1 });
        expect(planTree([project, child], [child]).map((row) => [row.node.ref, row.context])).toEqual([["w_x", false]]);
    });
});

describe("blocks", () => {
    const now = new Date("2026-12-15T12:00:00.000Z");

    test("newly added: the open items of the last two weeks, the newest first, each once", () => {
        const nodes = [
            node("w_old", { createdTs: "2026-11-20T10:00:00.000Z" }),
            node("w_new", { createdTs: "2026-12-14T10:00:00.000Z" }),
            node("w_mid", { createdTs: "2026-12-10T10:00:00.000Z", project: "atlas-web" }),
            node("w_mid", { createdTs: "2026-12-10T10:00:00.000Z", project: "atlas-web", key: "h_x>w_mid" }),
            node("w_done", { createdTs: "2026-12-14T11:00:00.000Z", state: "done" }),
            node("demo", { type: "project", createdTs: "2026-12-14T11:00:00.000Z" }),
        ];

        expect(newlyAdded(nodes, { now }).map((entry) => entry.ref)).toEqual(["w_new", "w_mid"]);
        expect(newlyAdded(nodes, { now, project: "atlas-web" }).map((entry) => entry.ref)).toEqual(["w_mid"]);
        expect(newlyAdded(nodes, { now, days: 30 }).map((entry) => entry.ref)).toEqual(["w_new", "w_mid", "w_old"]);
    });

    test("changed lately: the changes of the last week, the last one first, closed items too", () => {
        const line = (ref: string, updated: string, extra: { project?: string; state?: string } = {}) => ({
            ref,
            project: extra.project ?? "demo",
            state: extra.state ?? "open",
            type: "task",
            title: ref,
            updated,
        });
        const lines = [
            line("w_a", "2026-12-01T10:00:00.000Z"),
            line("w_b", "2026-12-14T10:00:00.000Z", { state: "done" }),
            line("w_c", "2026-12-15T09:00:00.000Z", { project: "atlas-web" }),
        ];

        expect(changedLately(lines, { now }).map((entry) => entry.ref)).toEqual(["w_c", "w_b"]);
        expect(changedLately(lines, { now, project: "demo" }).map((entry) => entry.ref)).toEqual(["w_b"]);
    });

    test("my active items, the last changed first, and the waits for me, the longest first", () => {
        const nodes = [
            node("w_mine", { state: "active", worker: "Owner", updatedTs: "2026-12-14T10:00:00.000Z" }),
            node("w_mine2", { state: "active", worker: "Owner · web", updatedTs: "2026-12-15T10:00:00.000Z" }),
            node("w_agent", { state: "active", worker: "claude-code · 1234abcd" }),
            node("w_wait_new", { waiting: { who: "owner", what: "answer", since: "2026-12-12T10:00:00.000Z" } }),
            node("w_wait_old", { waiting: { who: "me", what: "answer", since: "2026-12-01T10:00:00.000Z" } }),
            node("w_wait_alice", { waiting: { who: "alice", what: "answer", since: "2026-12-01T10:00:00.000Z" } }),
        ];

        expect(myActiveItems(nodes).map((entry) => entry.ref)).toEqual(["w_mine2", "w_mine"]);
        expect(myActiveItems(nodes, "atlas-web")).toEqual([]);
        expect(waitingForMe(nodes).map((entry) => entry.ref)).toEqual(["w_wait_old", "w_wait_new"]);
    });

    test("the saved views of a project leave out the views of other projects and of every project", () => {
        const views = [
            { id: "v1", name: "Bugs", scope: "all", search: "type=bug" },
            { id: "v2", name: "Mine", scope: "atlas-web", search: "worker=me" },
            { id: "v3", name: "Late", scope: "demo", search: "dueTo=2026-12-01" },
        ];

        expect(viewsFor(views, undefined).map((view) => view.id)).toEqual(["v1", "v2", "v3"]);
        expect(viewsFor(views, "atlas-web").map((view) => view.id)).toEqual(["v2"]);
    });

    test("recent searches: the newest first, each once, typing on replaces, at most twenty", () => {
        let doc = parseSearches(undefined);
        doc = recordSearch(doc, "atl", new Date("2026-12-15T12:00:00.000Z"));
        doc = recordSearch(doc, "atlas", new Date("2026-12-15T12:00:20.000Z"));
        expect(doc.items.map((item) => item.q)).toEqual(["atlas"]);

        doc = recordSearch(doc, "tag:perf", new Date("2026-12-15T12:05:00.000Z"));
        doc = recordSearch(doc, "  Atlas  ", new Date("2026-12-15T12:10:00.000Z"));
        expect(doc.items.map((item) => item.q)).toEqual(["Atlas", "tag:perf"]);

        // A minute later a longer query is a search of its own.
        doc = recordSearch(doc, "Atlas web", new Date("2026-12-15T13:00:00.000Z"));
        expect(doc.items.map((item) => item.q)).toEqual(["Atlas web", "Atlas", "tag:perf"]);
        expect(forgetSearch(doc, "atlas").items.map((item) => item.q)).toEqual(["Atlas web", "tag:perf"]);
        expect(recordSearch(doc, "   ")).toBe(doc);

        let many = parseSearches({ v: 1, items: [] });

        for (let at = 0; at < 25; at += 1) {
            many = recordSearch(many, `q${at}`, new Date(Date.UTC(2026, 11, 15, 12, at * 2)));
        }

        expect(many.items).toHaveLength(SEARCHES_MAX);
        expect(many.items[0]?.q).toBe("q24");
        expect(
            parseSearches({ v: 1, items: [{ q: "", ts: "x" }, { q: "ok", ts: "2026-12-15T12:00:00.000Z" }, 7] }).items
        ).toEqual([{ q: "ok", ts: "2026-12-15T12:00:00.000Z" }]);
        expect(parseSearches("junk").items).toEqual([]);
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

    test("every chart labels its weeks with one even step, at most eight labels", () => {
        expect([4, 8, 12, 26].map((weeks) => axisStep(weeks))).toEqual([1, 1, 2, 4]);
        expect(Math.ceil(26 / axisStep(26))).toBeLessThanOrEqual(8);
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

describe("the lists beside the calendar (V-08, V-15)", () => {
    test("the list's search, filters and order come from the address by the names of the other lists", () => {
        const filters = calendarListFilters(
            parseWorkSearch({ q: "onboarding", projects: ["atlas-web"], view: "list", mode: "week", sort: "created" })
        );
        expect(filters).toEqual({ q: "onboarding", projects: ["atlas-web"] });
        expect(isNarrowed(filters)).toBe(true);
        expect(isNarrowed({})).toBe(false);
        expect(listSortOf(LIST_SORT_WORD.updated)).toBe("updated");
        expect(listSortOf("created")).toBe("created");
        expect(listSortOf("updated")).toBeUndefined();
    });

    test("a narrowed list says how many match of how many there are", () => {
        expect(listCountWords({ matching: "6", all: 119 })).toBe("6 of 119");
        expect(listCountWords({ matching: "119", all: undefined })).toBe("119");
    });

    test("a day's list holds what its cell counts, narrowed by the words and the filters, in the list's order", () => {
        const nodes = [
            node("w_a", {
                title: "Review the onboarding copy",
                due: "2026-12-15",
                updatedTs: "2026-12-10T10:00:00.000Z",
            }),
            node("w_b", { title: "Ship the payment step", due: "2026-12-15", type: "bug", severity: "high" }),
            node("w_c", { title: "Long migration", start: "2026-12-15", due: "2026-12-20" }),
            node("w_d", { title: "Another day", due: "2026-12-16" }),
        ];
        const entries = dayEntries({ nodes, day: "2026-12-15", mode: "month", kind: "due" });
        expect(entries.map((entry) => entry.node.ref).sort()).toEqual(["w_a", "w_b", "w_c"]);
        const all = dayRows(entries, parseWorkSearch({}), "updated");
        expect(all.map((row) => row.ref)).toEqual(["w_a", "w_b", "w_c"]);
        expect(all.find((row) => row.ref === "w_c")?.note).toBe("starts");
        expect(dayRows(entries, parseWorkSearch({ q: "onboarding" }), "updated").map((row) => row.ref)).toEqual([
            "w_a",
        ]);
        expect(dayRows(entries, parseWorkSearch({ type: ["bug"] }), "created").map((row) => row.ref)).toEqual(["w_b"]);
        expect(dayRows(entries, parseWorkSearch({ severity: ["none"] }), "created")).toHaveLength(2);
        expect(dayListHeading("created", "2026-12-15")).toBe("Created on Tue 15 Dec");
    });

    test("a day's list narrows by worker=me as the store does: the items an owner worked last", () => {
        const nodes = [
            node("w_own", { due: "2026-12-15", worker: "Owner · web" }),
            node("w_agent", { due: "2026-12-15", worker: "claude-code 1a2b3c4d" }),
            node("w_none", { due: "2026-12-15", ready: true }),
        ];
        const entries = dayEntries({ nodes, day: "2026-12-15", mode: "month", kind: "due" });
        const refs = (raw: Record<string, unknown>) =>
            dayRows(entries, parseWorkSearch(raw), "created")
                .map((row) => row.ref)
                .sort();
        expect(refs({ worker: ["me"] })).toEqual(["w_own"]);
        expect(refs({ worker: ["me", "none"] })).toEqual(["w_none", "w_own"]);
        expect(refs({ worker: ["claude-code 1a2b3c4d"] })).toEqual(["w_agent"]);
        // Ready is the store's own flag, the same the list view reads.
        expect(refs({ ready: true })).toEqual(["w_none"]);
    });

    test("the line names a day that holds most of the shown items, and only then", () => {
        const days = weekDays("2026-12-15");
        const many = Array.from({ length: 20 }, (_, index) => node(`w_${index}`, { due: "2026-12-15" }));
        const crowd = crowdedDay(
            entriesByKind({ nodes: [...many, node("w_x", { due: "2026-12-16" })], days, mode: "week", kind: "due" })
        );
        expect(crowd).toEqual({ day: "2026-12-15", count: 20, total: 21 });
        expect(crowd === undefined ? "" : crowdWords("created", crowd, "week")).toBe(
            "20 of the 21 items of this week were created on Tue 15 Dec, so that one day holds most of them."
        );
        // When the day holds every shown item, the line says all of them, not "most" (Y-11).
        const all = crowdedDay(entriesByKind({ nodes: many, days, mode: "week", kind: "due" }));
        expect(all === undefined ? "" : crowdWords("created", all, "month")).toBe(
            "All 20 items of this month were created on Tue 15 Dec."
        );
        const spread = days.flatMap((day) =>
            Array.from({ length: 3 }, (_, index) => node(`w_${day}_${index}`, { due: day }))
        );
        expect(crowdedDay(entriesByKind({ nodes: spread, days, mode: "week", kind: "due" }))).toBeUndefined();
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

describe("the moves of the week page", () => {
    test("a column and the reason of a row name a day with the same words", () => {
        const year = new Date().getFullYear();
        expect(dayTitle(`${year}-01-11`)).toMatch(/^[A-Z][a-z]{2}, Jan 11$/);
        expect(reasonWords(`Due ${year}-01-11, severity high; its due day stays.`)).toBe(
            "Due Jan 11, severity high; its due day stays."
        );
    });

    const day = (date: string, past = false) => ({
        day: date,
        past,
        meetings: { count: 0, hours: 0 },
        free: 8,
        standing: 0,
        room: 6,
    });
    const week: WeekResult = {
        today: "2027-01-05",
        monday: "2027-01-04",
        days: [day("2027-01-04", true), day("2027-01-05"), day("2027-01-06"), day("2027-01-07")],
        proposals: [],
        left: [],
        standing: [],
        unranked: 0,
        calendar: { state: "read", reason: null, fix: null, seen: [] },
        settings: { from: "09:00", to: "17:00", days: [1, 2, 3, 4], defaultHours: 1, keepFree: 20, calendars: [] },
    };
    const proposal: WeekProposal = {
        ref: "w_a",
        title: "Send the offer",
        project: "Shop",
        severity: null,
        ownDue: null,
        start: "2027-01-05",
        due: "2027-01-05",
        hours: 2,
        days: [{ day: "2027-01-05", hours: 2 }],
        why: "No due day.",
    };

    test("a move takes the due day along when the item had none, and the room of the day follows", () => {
        const row = placedRow(proposal, { w_a: "2027-01-07" }, week);

        expect(row).toMatchObject({ start: "2027-01-07", due: "2027-01-07", moved: true });
        expect(row === null ? null : roomOf(week.days[3] ?? day(""), [row])).toBe(4);
        expect(placedRow(proposal, { w_a: LEFT_OUT }, week)).toBeNull();
    });

    test("a due day of the item stays, and no day after it is offered", () => {
        const dated = { ...proposal, ownDue: "2027-01-06", due: "2027-01-06" };

        expect(daysFor(dated, week)).toEqual(["2027-01-05", "2027-01-06"]);
        expect(placedRow(dated, { w_a: "2027-01-06" }, week)).toMatchObject({ due: "2027-01-06" });
        expect(daysFor({ ...dated, ownDue: "2026-12-29" }, week)).toHaveLength(3);
    });

    const long: WeekProposal = {
        ...proposal,
        hours: 10,
        days: [
            { day: "2027-01-05", hours: 6 },
            { day: "2027-01-06", hours: 4 },
        ],
    };

    test("a day is offered only when no part of the row then stands after the due day", () => {
        const dated = { ...long, ownDue: "2027-01-06" };

        expect(daysFor(dated, week)).toEqual(["2027-01-05"]);
        expect(placedRow(dated, { w_a: "2027-01-06" }, week)).toMatchObject({ start: "2027-01-05", moved: false });
    });

    test("parts that fall on one day are added up, so the item stands there once", () => {
        expect(placedRow(long, { w_a: "2027-01-07" }, week)?.parts).toEqual([{ day: "2027-01-07", hours: 10 }]);
    });

    test("a week opens at today, or else at the first day with a proposal, and only sideways", () => {
        const other = { ...week, today: "2026-12-29", proposals: [{ ...proposal, start: "2027-01-06" }] };
        const at = (left: number) => () => ({ left }) as DOMRect;
        const asked: string[] = [];
        const row = {
            scrollLeft: 40,
            getBoundingClientRect: at(10),
            querySelector: (selector: string) => {
                asked.push(selector);
                return { getBoundingClientRect: at(400) } as Element;
            },
        };

        expect(dayToShow(week)).toBe("2027-01-05");
        expect(dayToShow(other)).toBe("2027-01-06");
        showDay(row, "2027-01-06");
        expect([asked, row.scrollLeft]).toEqual([['[data-week-day="2027-01-06"]'], 430]);
    });

    test("the week before and after are its Mondays", () => {
        expect(shiftWeek("2027-01-04", -1)).toBe("2026-12-28");
        expect(shiftWeek("2027-01-04", 1)).toBe("2027-01-11");
    });
});
