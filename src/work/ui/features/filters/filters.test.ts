import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mergeChoice, partialWords } from "@app/work/ui/features/filters/bulk";
import {
    BUILTIN_VIEWS,
    chipRemoval,
    clearChips,
    dueLabel,
    dueRange,
    facetBase,
    facetCounts,
    filterChips,
    foundItems,
    hasFilter,
    keySteps,
    keysByGroup,
    LIST_TAB_IDS,
    LIST_TABS,
    listTabOf,
    listTabPatch,
    matchesQuery,
    nodeMatchesView,
    parentRows,
    parseQueryOperators,
    parseViewSearch,
    parseViewsDoc,
    removeView,
    restoreView,
    titleOptions,
    toggleIn,
    upsertView,
    viewMatches,
    viewNamed,
    viewPatch,
    viewSearchString,
    viewsFor,
    vocabOptions,
    type WebView,
    withOperators,
    withParentScope,
} from "@app/work/ui/features/filters/filters";
import { writeEach } from "@app/work/ui/features/filters/menu-writes";
import { mergeAnswers, verbSteps } from "@app/work/ui/features/filters/StateMenu";
import { parseWorkUrl, stringifyWorkUrl } from "@app/work/ui/features/filters/url";
import { createViewsStore } from "@app/work/ui/features/filters/views-store";
import { orderChoices } from "@app/work/ui/features/filters/WorkerMenu";
import { isCharacterPress, WORK_KEYS } from "@app/work/ui/lib/keys";
import { outlineParams, waitsFor } from "@app/work/ui/lib/outline";
import { parseWorkSearch, patchWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";
import type { UndoEntry } from "@app/work/ui/lib/undo";
import { severityLabel as severityWords } from "@app/work/ui/lib/vocab";
import type { Reply } from "@genesiscz/utils/output/reply";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { QueryClient } from "@tanstack/react-query";

// A Wednesday, so the week runs from Monday the 7th to Sunday the 13th.
const WEDNESDAY = new Date(2026, 11, 9);

describe("filter chips", () => {
    // A day of another year reads with its year.
    beforeAll(() => {
        setSystemTime(WEDNESDAY);
    });
    afterAll(() => {
        setSystemTime();
    });

    test("one chip per narrowing key, labels from the vocabulary, the query left to its field", () => {
        const search: WorkSearch = {
            state: ["open", "active"],
            type: ["bug"],
            severity: ["high"],
            tag: ["ui", "perf"],
            tagMode: "all",
            notTag: ["docs"],
            worker: ["me", "none"],
            under: "w_epic",
            q: "login",
            closed: true,
            dueFrom: "2026-12-07",
            dueTo: "2026-12-13",
        };

        expect(filterChips(search, { under: "Web door" })).toEqual([
            { id: "state", label: "State", value: "Open, Active" },
            { id: "type", label: "Type", value: "Bug", faces: [{ kind: "type", value: "bug" }] },
            { id: "severity", label: "Severity", value: "High", faces: [{ kind: "severity", value: "high" }] },
            { id: "tag", label: "Tags", value: "ui and perf" },
            { id: "notTag", label: "Not tag", value: "docs" },
            { id: "worker", label: "Worker", value: "Me, Nobody" },
            { id: "under", label: "Parent", value: "Web door" },
            { id: "due", label: "Due", value: "Dec 7 to Dec 13" },
            { id: "closed", label: "Closed items", value: "Shown" },
        ]);
    });

    test("a type, a severity and a project are drawn as labels; a severity nobody judged stays words", () => {
        expect(filterChips({ severity: ["none", "critical"] })[0]?.faces).toEqual([
            { words: "Not judged" },
            { kind: "severity", value: "critical" },
        ]);
    });

    test("removing a chip or all chips clears its keys and keeps the rest", () => {
        const search: WorkSearch = {
            view: "board",
            state: ["open"],
            q: "x",
            dueFrom: "2026-12-01",
            dueTo: "2026-12-02",
        };

        expect(patchWorkSearch(search, chipRemoval("due"))).toEqual({ view: "board", state: ["open"], q: "x" });
        expect(patchWorkSearch(search, clearChips())).toEqual({ view: "board", q: "x" });
    });

    test("a value toggles in and out, and the last one out leaves no filter", () => {
        expect(toggleIn(undefined, "open")).toEqual(["open"]);
        expect(toggleIn(["open"], "active")).toEqual(["open", "active"]);
        expect(toggleIn(["open"], "open")).toBeUndefined();
    });

    test("a due range reads as words", () => {
        expect(dueLabel("2026-12-07", "2026-12-07")).toBe("Dec 7");
        expect(dueLabel("2026-12-07", undefined)).toBe("From Dec 7");
        expect(dueLabel(undefined, "2026-12-08")).toBe("Until Dec 8");
    });
});

describe("due presets", () => {
    test("weeks start on Monday and months end on their last day", () => {
        expect(dueRange("this-week", WEDNESDAY)).toEqual({ dueFrom: "2026-12-07", dueTo: "2026-12-13" });
        expect(dueRange("next-week", WEDNESDAY)).toEqual({ dueFrom: "2026-12-14", dueTo: "2026-12-20" });
        expect(dueRange("this-month", WEDNESDAY)).toEqual({ dueFrom: "2026-12-01", dueTo: "2026-12-31" });
        expect(dueRange("overdue", WEDNESDAY)).toEqual({ dueFrom: undefined, dueTo: "2026-12-08" });
        expect(dueRange("this-week", new Date(2026, 11, 13))).toEqual({ dueFrom: "2026-12-07", dueTo: "2026-12-13" });
    });
});

describe("saved views", () => {
    test("a view is the search part of a URL and reads back to the same search, without the open item", () => {
        const search: WorkSearch = { view: "list", state: ["spotted"], severity: ["high", "critical"], item: "w_1" };
        const text = viewSearchString(search);

        expect(text.startsWith("?")).toBe(true);
        expect(text).not.toContain("item");
        expect(parseViewSearch(text)).toEqual({ view: "list", state: ["spotted"], severity: ["high", "critical"] });
        expect(text).toBe("?state=spotted&severity=high&severity=critical&view=list");
        expect(parseViewSearch("?state=%5B%22nonsense%22%5D&tag=ui")).toEqual({ tag: ["ui"] });
        // A link of the JSON form the router wrote before still reads.
        expect(parseViewSearch("?severity=%5B%22critical%22%5D&closed=true")).toEqual({
            severity: ["critical"],
            closed: true,
        });
    });

    test("applying a view replaces the filter, keeps the open item, and keeps the view unless it names one", () => {
        const current: WorkSearch = { view: "board", tag: ["old"], sort: "title", item: "w_1" };
        const spotted = BUILTIN_VIEWS.find((view) => view.id === "spotted");
        const recent = BUILTIN_VIEWS.find((view) => view.id === "recently-changed");

        expect(spotted).toBeDefined();
        expect(recent).toBeDefined();

        if (spotted === undefined || recent === undefined) {
            return;
        }

        const applied = patchWorkSearch(current, viewPatch(spotted.search(WEDNESDAY)));
        expect(applied).toEqual({ view: "board", state: ["spotted"], item: "w_1" });
        expect(viewMatches(spotted.search(WEDNESDAY), applied)).toBe(true);
        expect(viewMatches(recent.search(WEDNESDAY), applied)).toBe(false);
        expect(patchWorkSearch(current, viewPatch(recent.search(WEDNESDAY)))).toEqual({
            view: "list",
            sort: "-updated",
            closed: true,
            item: "w_1",
        });
    });

    test("a view matches whatever the order of its values", () => {
        expect(viewMatches({ state: ["open", "active"] }, { state: ["active", "open"] })).toBe(true);
        expect(viewMatches({ state: ["open"] }, { state: ["open"], tag: ["ui"] })).toBe(false);
    });

    test("a save by id replaces in place; a name is found without case; a project sees its own and the shared views", () => {
        const all: WebView = { id: "v_1", name: "Bugs", scope: "all", search: "?type=bug" };
        const mine: WebView = { id: "v_2", name: "Bugs", scope: "demo", search: "?type=bug&tag=ui" };
        const saved = upsertView(upsertView([], all), mine);

        expect(upsertView(saved, { ...all, search: "?tag=x" })).toEqual([{ ...all, search: "?tag=x" }, mine]);
        expect(viewNamed(saved, " bugs ", "all")).toEqual(all);
        expect(viewNamed(saved, "Bugs", "other")).toBeUndefined();
        expect(viewsFor(saved, "demo")).toEqual([all, mine]);
        expect(viewsFor(saved, "other")).toEqual([all]);
        expect(removeView(saved, "v_1")).toEqual([mine]);
        expect(restoreView(removeView(saved, "v_1"), all, 0)).toEqual(saved);
    });

    test("the stored views read in every shape they had, and a broken entry is left out", () => {
        expect(
            parseViewsDoc({ v: 1, views: [{ id: "v_1", name: "A", scope: "all", search: "?q=x" }, { name: 3 }] })
        ).toEqual({
            v: 1,
            views: [{ id: "v_1", name: "A", scope: "all", search: "?q=x" }],
        });
        expect(parseViewsDoc([{ name: "Old", project: "demo", search: "?tag=ui" }]).views).toEqual([
            { id: "v_legacy0", name: "Old", scope: "demo", search: "?tag=ui" },
        ]);
        expect(parseViewsDoc(null).views).toEqual([]);
    });

    test("a view is worth saving only when the search narrows or shapes the rows", () => {
        expect(hasFilter({})).toBe(false);
        expect(hasFilter({ view: "board", item: "w_1" })).toBe(false);
        expect(hasFilter({ severity: ["high"] })).toBe(true);
        expect(hasFilter({ sort: "-updated" })).toBe(true);
    });

    test("the views store copies the old settings' views up once, and a lost race is applied again on top", async () => {
        const server: { value?: unknown; rev: number } = { rev: 0 };
        let refuseNext = false;
        const ok = (data: unknown): Reply<unknown> => ({ v: 1, verb: "ui", diagnostics: [], next: [], ok: true, data });
        const call = async (method: string, params: Record<string, unknown>): Promise<Reply<unknown>> => {
            if (method === "uiGet") {
                return ok({
                    values: {
                        "web.views": server.value === undefined ? null : { value: server.value, rev: server.rev },
                    },
                });
            }

            if (refuseNext) {
                refuseNext = false;
                server.value = { v: 1, views: [{ id: "v_other", name: "Other tab", scope: "all", search: "?q=y" }] };
                server.rev++;
                const refused: Reply<unknown> = {
                    v: 1,
                    verb: "uiSet",
                    next: [],
                    ok: false,
                    diagnostics: [{ code: "REV_CONFLICT", severity: "error", message: "changed" }],
                };
                return refused;
            }

            server.value = params.value;
            server.rev++;
            return ok({ rev: server.rev });
        };
        const kept = new Map<string, string>();
        const store = createViewsStore({
            call,
            storage: { read: (key) => kept.get(key) ?? null, write: (key, value) => kept.set(key, value) },
            legacy: () => [{ id: "v_legacy0", name: "Old", scope: "all", search: "?tag=ui" }],
        });

        await store.start();
        expect(store.get().source).toBe("server");
        expect(parseViewsDoc(server.value).views.map((view) => view.name)).toEqual(["Old"]);

        refuseNext = true;
        await store.update((views) => upsertView(views, { id: "v_new", name: "New", scope: "all", search: "?q=x" }));
        expect(parseViewsDoc(server.value).views.map((view) => view.name)).toEqual(["Other tab", "New"]);
    });
});

describe("the first write of a key read as absent", () => {
    test("another tab's first write in between is a conflict, so both views stay", async () => {
        const server: { value?: unknown; rev: number } = { rev: 0 };
        const reply = { v: 1 as const, verb: "ui", next: [] };
        const store = createViewsStore({
            call: async (method, params) => {
                if (method === "uiGet") {
                    const found = server.value === undefined ? null : { value: server.value, rev: server.rev };
                    return { ...reply, ok: true, diagnostics: [], data: { values: { "web.views": found } } };
                }

                if (params.ifRev !== undefined && params.ifRev !== server.rev) {
                    const diagnostics = [{ code: "REV_CONFLICT", severity: "error" as const, message: "changed" }];
                    return { ...reply, ok: false, diagnostics };
                }

                server.value = params.value;
                server.rev++;
                return { ...reply, ok: true, diagnostics: [], data: { rev: server.rev } };
            },
            storage: { read: () => null, write: () => undefined },
            legacy: () => [],
        });

        await store.start();
        server.value = { v: 1, views: [{ id: "v_other", name: "Other tab", scope: "all", search: "?q=y" }] };
        server.rev = 1;
        await store.update((views) => upsertView(views, { id: "v_new", name: "New", scope: "all", search: "?q=x" }));
        expect(parseViewsDoc(server.value).views.map((view) => view.name)).toEqual(["Other tab", "New"]);
    });
});

describe("a first read that failed", () => {
    test("is tried again with the next change, which lands on the server's views", async () => {
        const server: { value: unknown; rev: number } = {
            value: { v: 1, views: [{ id: "v_other", name: "Kept", scope: "all", search: "?q=y" }] },
            rev: 1,
        };
        const reply = { v: 1 as const, verb: "ui", next: [] };
        let failures = 1;
        const store = createViewsStore({
            call: async (method, params) => {
                if (method === "uiGet") {
                    if (failures-- > 0) {
                        throw new Error("network down");
                    }

                    const found = { value: server.value, rev: server.rev };
                    return { ...reply, ok: true, diagnostics: [], data: { values: { "web.views": found } } };
                }

                server.value = params.value;
                server.rev++;
                return { ...reply, ok: true, diagnostics: [], data: { rev: server.rev } };
            },
            storage: { read: () => null, write: () => undefined },
            legacy: () => [],
        });

        await store.start();
        await store.update((views) => upsertView(views, { id: "v_new", name: "New", scope: "all", search: "?q=x" }));

        expect(parseViewsDoc(server.value).views.map((view) => view.name)).toEqual(["Kept", "New"]);
    });
});

describe("a server that was away for two changes", () => {
    test("both changes land on the server's views when it answers again", async () => {
        const server: { value: unknown; rev: number } = {
            value: { v: 1, views: [{ id: "v_other", name: "Kept", scope: "all", search: "?q=y" }] },
            rev: 1,
        };
        const reply = { v: 1 as const, verb: "ui", next: [] };
        let failures = 2;
        const kept = new Map<string, string>();
        const store = createViewsStore({
            call: async (method, params) => {
                if (method === "uiGet") {
                    if (failures-- > 0) {
                        throw new Error("network down");
                    }

                    const found = { value: server.value, rev: server.rev };
                    return { ...reply, ok: true, diagnostics: [], data: { values: { "web.views": found } } };
                }

                server.value = params.value;
                server.rev++;
                return { ...reply, ok: true, diagnostics: [], data: { rev: server.rev } };
            },
            storage: { read: (key) => kept.get(key) ?? null, write: (key, value) => kept.set(key, value) },
            legacy: () => [],
        });

        await store.start();
        await store.update((views) => upsertView(views, { id: "v_a", name: "A", scope: "all", search: "?q=a" }));
        await store.update((views) => upsertView(views, { id: "v_b", name: "B", scope: "all", search: "?q=b" }));

        expect(parseViewsDoc(server.value).views.map((view) => view.name)).toEqual(["Kept", "A", "B"]);
        expect(store.get().views.map((view) => view.name)).toEqual(["Kept", "A", "B"]);
    });
});

describe("menus and the palette", () => {
    test("vocabulary options keep the store's order, skip empty values unless selected, and carry counts", () => {
        const options = vocabOptions(["spotted", "open", "active"], { open: 3, spotted: 0 }, (value) => value, [
            "active",
        ]);

        expect(options).toEqual([
            { value: "open", label: "open", count: 3 },
            { value: "active", label: "active", count: 0 },
        ]);
        expect(vocabOptions(["open"], undefined, (value) => value)).toEqual([
            { value: "open", label: "open", count: undefined },
        ]);
    });

    test("a list row needs a ref and a title; the rest is optional", () => {
        expect(
            foundItems([{ ref: "w_a", title: "One", state: "open", project: "demo" }, { ref: "w_b" }, { title: "x" }])
        ).toEqual([{ ref: "w_a", title: "One", state: "open", project: "demo" }]);
    });

    test("two items with one title show their refs", () => {
        expect(
            titleOptions([
                { ref: "w_a", title: "Web" },
                { ref: "w_b", title: "Web" },
                { ref: "w_c", title: "Swift" },
            ]).map((option) => option.label)
        ).toEqual(["Web · w_a", "Web · w_b", "Swift"]);
    });

    test("every word of the query must be in the text", () => {
        expect(matchesQuery("Board view", "view bo")).toBe(true);
        expect(matchesQuery("Board view", "tree")).toBe(false);
        expect(matchesQuery("Anything", "  ")).toBe(true);
    });

    test("the sheet lists every key of the table, two keys of one action in one row, and a sequence is two presses", () => {
        const rows = keysByGroup().flatMap((group) => group.rows);
        const keys = rows.flatMap((row) => row.keys);

        expect(keys.length).toBe(WORK_KEYS.length);
        expect(new Set(keys)).toEqual(new Set(WORK_KEYS.map((spec) => spec.keys)));
        expect(rows.filter((row) => row.label === "Command menu")).toEqual([
            { id: "palette", label: "Command menu", keys: [".", "mod+k"] },
        ]);
        expect(new Set(WORK_KEYS.map((spec) => spec.keys)).size).toBe(WORK_KEYS.length);
        expect(WORK_KEYS.find((spec) => spec.id === "view-timeline")?.keys).not.toBe("g m");
        expect(keySteps("g t")).toEqual(["g", "t"]);
        expect(keySteps("mod+k")).toEqual(["mod+k"]);
    });
});

describe("typed operators", () => {
    test("known operators become filters added to the ones set, other words stay the query", () => {
        const { patch, rest } = parseQueryOperators(
            "type:bug severity:critical,high -tag:q1 login no:worker Tag:UI page"
        );

        expect(patch).toEqual({
            type: ["bug"],
            severity: ["critical", "high"],
            notTag: ["q1"],
            worker: ["none"],
            tag: ["UI"],
        });
        expect(rest).toBe("login page");
        expect(parseQueryOperators("state:nonsense http://x").rest).toBe("state:nonsense http://x");
        expect(withOperators({ severity: ["low"], q: "x" }, { severity: ["high"] })).toEqual({
            severity: ["low", "high"],
        });
        expect(withOperators({ severity: ["low"] }, {})).toEqual({});
    });
});

describe("the address", () => {
    test("a list is one param per value, true and false are words, and it reads back the same", () => {
        const text = stringifyWorkUrl({
            severity: ["critical", "high"],
            closed: true,
            q: "123",
            tag: ["a b"],
            item: undefined,
        });

        expect(text).toBe("?severity=critical&severity=high&closed=true&q=123&tag=a+b");
        expect(parseWorkUrl(text)).toEqual({ severity: ["critical", "high"], closed: true, q: "123", tag: "a b" });
        expect(stringifyWorkUrl({})).toBe("");
    });

    test("one value, a comma list and an old JSON list all read as the list", () => {
        expect(parseWorkSearch(parseWorkUrl("?severity=critical&tag=perf"))).toEqual({
            severity: ["critical"],
            tag: ["perf"],
        });
        expect(parseWorkSearch(parseWorkUrl("?severity=critical,high"))).toEqual({ severity: ["critical", "high"] });
        expect(parseWorkSearch(parseWorkUrl("?worker=%22me%22"))).toEqual({ worker: ["me"] });
        expect(parseWorkSearch(parseWorkUrl("?severity=none&notTag=docs&tagMode=all"))).toEqual({
            severity: ["none"],
            notTag: ["docs"],
            tagMode: "all",
        });
    });
});

function node(ref: string, fields: Partial<OutlineNode>): OutlineNode {
    return {
        ref,
        state: "open",
        type: "task",
        title: ref,
        project: "demo",
        key: ref,
        above: null,
        via: "root",
        depth: 0,
        children: 0,
        rollup: { total: 0, open: 0, states: {} },
        match: true,
        tags: [],
        updatedTs: "2026-12-07T12:00:00.000Z",
        createdTs: "2026-12-07T12:00:00.000Z",
        stateSinceTs: "2026-12-07T12:00:00.000Z",
        blockedBy: 0,
        blocks: 0,
        ready: false,
        ...fields,
    };
}

describe("facet counts", () => {
    const nodes = [
        node("a", { severity: "critical", tags: ["Perf"] }),
        node("b", { severity: "high", tags: ["perf", "ui"] }),
        node("c", { tags: ["ui"] }),
        node("d", { severity: "critical", match: false }),
        node("e", { severity: "high", state: "active", tags: ["docs"] }),
    ];

    test("each option counts the rows its pick shows beside the other filters, tags without case, unjudged as none", () => {
        const counts = facetCounts(nodes, { state: ["open"] });

        expect(counts.severities).toEqual({ critical: 1, high: 1, none: 1 });
        expect(counts.states).toEqual({ open: 3, active: 1 });
        expect(counts.tags).toEqual([
            { tag: "Perf", count: 2 },
            { tag: "ui", count: 2 },
        ]);
    });

    test("a not-tag hides its rows from every count, and all-of tags count the rows that carry every one", () => {
        expect(facetCounts(nodes, { notTag: ["UI"] }).severities).toEqual({ critical: 1, high: 1 });
        expect(facetCounts(nodes, { tag: ["perf", "ui"], tagMode: "all" }).states).toEqual({ open: 1 });
    });

    test("the base search drops the facet filters and keeps the rest", () => {
        expect(
            facetBase({ severity: ["high"], tag: ["x"], notTag: ["y"], tagMode: "all", q: "z", closed: true })
        ).toEqual({
            q: "z",
            closed: true,
            severity: undefined,
            state: undefined,
            type: undefined,
            tag: undefined,
            tagMode: undefined,
            notTag: undefined,
        });
    });

    test("a quick view counts what the browser can judge, and leaves the worker me to the store", () => {
        expect(nodeMatchesView(nodes[2], { severity: ["none"] })).toBe(true);
        expect(nodeMatchesView(nodes[0], { worker: ["none"], state: ["open"] })).toBe(true);
        expect(nodeMatchesView(nodes[0], { worker: ["me"] })).toBeUndefined();
        expect(nodeMatchesView(node("f", { due: "2026-12-10" }), dueRange("this-week", WEDNESDAY))).toBe(true);
        expect(nodeMatchesView(node("g", {}), dueRange("this-week", WEDNESDAY))).toBe(false);
    });
});

describe("waiting filter (spec WorkWaitsTriggers P6)", () => {
    const ux = node("w", { waiting: { who: "UX", what: "answer", since: "2026-12-07T12:00:00.000Z" } });
    const free = node("f", {});

    test("a who matches without case, any matches every wait, none matches no wait", () => {
        expect(waitsFor(ux, ["ux"])).toBe(true);
        expect(waitsFor(ux, ["alice"])).toBe(false);
        expect(waitsFor(ux, ["Any"])).toBe(true);
        expect(waitsFor(free, ["any"])).toBe(false);
        expect(waitsFor(free, ["none"])).toBe(true);
        expect(waitsFor(ux, ["none"])).toBe(false);
        expect(waitsFor(free, ["alice", "none"])).toBe(true);
    });

    test("the chip names anyone, not waiting or the who, and its removal clears only the wait", () => {
        expect(filterChips({ waiting: ["any"] })).toEqual([{ id: "waiting", label: "Waiting for", value: "Anyone" }]);
        expect(filterChips({ waiting: ["UX", "none"] })).toEqual([
            { id: "waiting", label: "Waiting for", value: "UX, Not waiting" },
        ]);
        expect(patchWorkSearch({ waiting: ["UX"], state: ["open"] }, chipRemoval("waiting"))).toEqual({
            state: ["open"],
        });
        expect(patchWorkSearch({ waiting: ["UX"], q: "x" }, clearChips())).toEqual({ q: "x" });
    });

    test("the view Waiting for someone comes after Blocked, replaces the filter, and its tab counts the waits", () => {
        const ids = BUILTIN_VIEWS.map((view) => view.id);
        const waiting = BUILTIN_VIEWS.find((view) => view.id === "waiting");

        expect(ids.indexOf("waiting")).toBe(ids.indexOf("blocked") + 1);
        expect(waiting?.name).toBe("Waiting for someone");

        if (waiting === undefined) {
            return;
        }

        const applied = patchWorkSearch({ view: "list", tag: ["old"] }, viewPatch(waiting.search(WEDNESDAY)));
        expect(applied).toEqual({ view: "list", waiting: ["any"] });
        expect(viewMatches(waiting.search(WEDNESDAY), applied)).toBe(true);
        expect(nodeMatchesView(ux, waiting.search(WEDNESDAY))).toBe(true);
        expect(nodeMatchesView(free, waiting.search(WEDNESDAY))).toBe(false);
    });

    test("the read asks the store for the wait, and the address keeps one param per who", () => {
        expect(outlineParams("demo", { waiting: ["UX", "none"] })).toEqual({
            project: "demo",
            waitingFor: ["UX", "none"],
        });
        expect(parseWorkSearch(parseWorkUrl("?waiting=UX&waiting=alice"))).toEqual({ waiting: ["UX", "alice"] });
        expect(stringifyWorkUrl({ waiting: ["any"] })).toBe("?waiting=any");
    });
});

describe("a text filter in a URL", () => {
    test("text that looks like a boolean or like JSON comes back as the same text", () => {
        for (const q of ["true", "false", '["draft"]', "{x}", '"quoted"', "plain words"]) {
            expect(parseWorkUrl(stringifyWorkUrl({ q }))).toEqual({ q });
        }

        expect(parseWorkUrl(stringifyWorkUrl({ closed: true }))).toEqual({ closed: true });
    });
});

describe("counts under the parent, creator, recipient and match-all filters", () => {
    const one = (ref: string, extra: Partial<OutlineNode> = {}) =>
        ({
            ref,
            type: "task",
            state: "open",
            match: true,
            tags: [],
            blockedBy: 0,
            ready: false,
            ...extra,
        }) as OutlineNode;

    test("a saved view says it cannot count what the outline does not hold", () => {
        expect(nodeMatchesView(one("a"), { under: "w_p" })).toBeUndefined();
        expect(nodeMatchesView(one("a"), { createdBy: ["owner"] })).toBeUndefined();
        expect(nodeMatchesView(one("a", { for: "alice" }), { for: "bob" })).toBe(false);
        expect(nodeMatchesView(one("a", { for: "bob" }), { for: "bob" })).toBe(true);
    });

    test("in match-all a tag count holds only the rows that carry the picked tags", () => {
        const nodes = [one("a", { tags: ["backend", "urgent"] }), one("b", { tags: ["urgent"] })];
        const counts = facetCounts(nodes, { tag: ["backend"], tagMode: "all" } as Parameters<typeof facetCounts>[1]);

        expect(counts.tags.find((entry) => entry.tag === "urgent")?.count).toBe(1);
    });
});

describe("what a stopped bulk action says", () => {
    test("names what went through, what was refused and what was never tried", () => {
        const calls = ["DEMO-1", "DEMO-2", "DEMO-3"].map((ref) => ({
            project: "demo",
            method: "claim" as const,
            params: { ref },
        }));

        expect(partialWords(calls, 1)).toBe("Done: DEMO-1. Refused: DEMO-2. Not tried: DEMO-3.");
    });
});

describe("the parent filter and a view that names a parent", () => {
    const node = (ref: string, type: string, state: string, children: number) =>
        ({ ref, title: ref, type, state, children, via: "root" }) as never;

    test("offers every item with something below it, whatever its type or state", () => {
        const rows = parentRows([
            node("A", "task", "done", 2),
            node("B", "task", "open", 0),
            node("C", "epic", "open", 0),
        ]);

        expect(rows.map((row) => row.ref)).toEqual(["A", "C"]);
    });

    test("a view for every project takes the page's project, or loses the parent", () => {
        const view = { id: "v1", name: "n", scope: "all", search: viewSearchString({ under: "DEMO-1" }) };

        expect(withParentScope(view, "demo").scope).toBe("demo");
        expect(withParentScope(view, undefined).search).toBe(viewSearchString({}));
    });
});

describe("a press that types a character", () => {
    test("is one letter with or without Shift, never a chord", () => {
        expect(["c", "shift+c", "mod+k", "escape"].map(isCharacterPress)).toEqual([true, true, false, false]);
    });
});

describe("the menus over several items", () => {
    test("a row is refused only when every item was asked and every one refuses", () => {
        const refused = { refusal: "No.", notes: [] };

        expect(mergeAnswers([refused, refused])?.refusal).toBe("No.");
        expect(mergeAnswers([refused, refused], 1)?.refusal).toBeUndefined();
        expect(mergeAnswers([refused, { notes: [] }])?.refusal).toBeUndefined();
        expect(mergeAnswers([refused, undefined])).toBeUndefined();
    });

    test("each item takes the verb of its own state, and one already there is left alone", () => {
        const states: Record<string, string> = { a: "spotted", b: "active", c: "open" };

        expect(verbSteps("open", ["a", "b", "c"], (ref) => states[ref] ?? "")).toEqual([
            { ref: "a", verb: "accept" },
            { ref: "b", verb: "release" },
        ]);
    });

    test("a search for a worker never leaves Me first, so Enter cannot claim by accident", () => {
        const me = { label: "Me" };
        const nobody = { label: "Nobody" };
        const session = { label: "Mend the retry" };

        expect(orderChoices("", me, [session], nobody)).toEqual([me, session, nobody]);
        expect(orderChoices("retry", me, [session], nobody)).toEqual([session]);
        expect(orderChoices("me", me, [session], nobody)).toEqual([session, me]);
        expect(orderChoices("nob", me, [], nobody)).toEqual([nobody]);
    });

    test("a refused item stops no other, and one undo takes back all that went through", async () => {
        const undone: string[] = [];
        const pushed: UndoEntry[] = [];
        const action = writeEach({
            client: new QueryClient(),
            refs: ["a", "b", "c"],
            done: "Claimed",
            writesOf: (ref) => [
                {
                    method: "claim",
                    params: { ref },
                    project: "demo",
                    send: async () => {
                        if (ref === "b") {
                            throw new Error("It is done.");
                        }

                        return { data: null };
                    },
                },
            ],
            plan: async (_client, _method, params) => () => ({
                label: "one",
                undo: async () => {
                    undone.push(String((params as { ref: string }).ref));
                },
            }),
            push: (entry) => pushed.push(entry),
        });

        await expect(action).rejects.toThrow("1 of 3 items were refused. b: It is done.");
        expect(pushed.map((entry) => entry.label)).toEqual(["Claimed 2 items"]);
        await pushed[0]?.undo();
        expect(undone).toEqual(["c", "a"]);
    });
});

test("mark as duplicates leaves out the items under a picked one, and keeps a child picked without its parent", () => {
    const outline = [
        { ref: "w_parent", above: null },
        { ref: "w_child", above: "w_parent" },
        { ref: "w_grandchild", above: "w_child" },
        { ref: "w_other", above: null },
        { ref: "w_lone", above: "w_unpicked" },
    ];

    expect(mergeChoice(["w_parent", "w_child", "w_grandchild", "w_other", "w_lone"], outline)).toEqual([
        "w_parent",
        "w_other",
        "w_lone",
    ]);
});

test("mark as duplicates ends when two cached outlines place two rows under each other", () => {
    const outline = [
        { ref: "w_a", above: "w_b" },
        { ref: "w_b", above: "w_a" },
        { ref: "w_c", above: "w_a" },
    ];

    expect(mergeChoice(["w_c", "w_other"], outline)).toEqual(["w_c", "w_other"]);
});

describe("list tabs", () => {
    test("each tab writes its own filter, and the address reads back as that tab", () => {
        const own = Object.fromEntries(LIST_TABS.map((tab) => [tab.id, tab.search(WEDNESDAY)]));

        expect(own).toEqual({
            all: {},
            active: { waiting: ["none"] },
            monitoring: { waiting: ["any"] },
            snoozed: { snoozed: "only" },
            history: { closed: true, state: ["done", "dropped"] },
        });

        for (const id of LIST_TAB_IDS) {
            expect(listTabOf(listTabPatch({}, id))).toBe(id);
        }

        expect(listTabOf({ state: ["dropped", "done"], closed: true })).toBe("history");
        expect(listTabOf({ waiting: ["none"], closed: false, severity: ["high"] })).toBe("active");
    });

    test("a filter no tab writes is All", () => {
        expect(listTabOf({})).toBe("all");
        expect(listTabOf({ state: ["open"] })).toBe("all");
        expect(listTabOf({ waiting: ["UX"] })).toBe("all");
        expect(listTabOf({ waiting: ["none"], snoozed: "only" })).toBe("all");
    });

    test("a tab clears the keys of the others and keeps every other filter", () => {
        const history: WorkSearch = { closed: true, state: ["done", "dropped"], severity: ["high"], view: "list" };

        expect(listTabPatch(history, "snoozed")).toEqual({ snoozed: "only", severity: ["high"], view: "list" });
        expect(listTabPatch({ snoozed: "only", waiting: ["any"], q: "x" }, "all")).toEqual({ q: "x" });
    });
});

describe("severity wording", () => {
    test("priority wording names the code, plain wording only the word", () => {
        expect(severityWords("critical", "priority")).toBe("P0 Critical");
        expect(severityWords("high", "priority")).toBe("P1 High");
        expect(severityWords("medium", "priority")).toBe("P2 Medium");
        expect(severityWords("low", "priority")).toBe("P3 Low");
        expect(severityWords("high", "plain")).toBe("High");
    });
});
