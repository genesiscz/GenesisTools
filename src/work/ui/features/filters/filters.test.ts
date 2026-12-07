import { describe, expect, test } from "bun:test";
import {
    BUILTIN_VIEWS,
    chipRemoval,
    clearChips,
    dueLabel,
    dueRange,
    filterChips,
    foundItems,
    keySteps,
    keysByGroup,
    matchesQuery,
    parseViewSearch,
    removeView,
    titleOptions,
    toggleIn,
    upsertView,
    viewMatches,
    viewPatch,
    viewSearchString,
    viewsFor,
    vocabOptions,
} from "@app/work/ui/features/filters/filters";
import { WORK_KEYS } from "@app/work/ui/lib/keys";
import { patchWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";

// A Wednesday, so the week runs from Monday the 7th to Sunday the 13th.
const WEDNESDAY = new Date(2026, 11, 9);

describe("filter chips", () => {
    test("one chip per narrowing key, labels from the vocabulary, the query left to its field", () => {
        const search: WorkSearch = {
            state: ["open", "active"],
            type: ["bug"],
            severity: ["high"],
            tag: "ui",
            worker: "me",
            under: "w_epic",
            q: "login",
            closed: true,
            dueFrom: "2026-12-07",
            dueTo: "2026-12-13",
        };

        expect(filterChips(search, { under: "Web door" })).toEqual([
            { id: "state", label: "State", value: "Open, Active" },
            { id: "type", label: "Type", value: "Bug" },
            { id: "severity", label: "Severity", value: "High" },
            { id: "tag", label: "Tag", value: "ui" },
            { id: "worker", label: "Worker", value: "Me" },
            { id: "under", label: "Parent", value: "Web door" },
            { id: "due", label: "Due", value: "Dec 7 to Dec 13" },
            { id: "closed", label: "Closed items", value: "Shown" },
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
        expect(parseViewSearch("?state=%5B%22nonsense%22%5D&tag=ui")).toEqual({ tag: "ui" });
    });

    test("applying a view replaces the filter, keeps the open item, and keeps the view unless it names one", () => {
        const current: WorkSearch = { view: "board", tag: "old", sort: "title", item: "w_1" };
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
        expect(viewMatches({ state: ["open"] }, { state: ["open"], tag: "ui" })).toBe(false);
    });

    test("saving a name again replaces it; a project sees its own views and the ones of every project", () => {
        const all = { name: "Bugs", search: "?type=%5B%22bug%22%5D" };
        const mine = { name: "Bugs", project: "demo", search: "?type=%5B%22bug%22%5D&tag=ui" };
        const saved = upsertView(upsertView([], all), mine);

        expect(upsertView(saved, { ...all, search: "?tag=x" })).toEqual([{ ...all, search: "?tag=x" }, mine]);
        expect(viewsFor(saved, "demo")).toEqual([all, mine]);
        expect(viewsFor(saved, "other")).toEqual([all]);
        expect(removeView(saved, all)).toEqual([mine]);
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

    test("the sheet lists every key of the table once, and a sequence is two presses", () => {
        const listed = keysByGroup().flatMap((group) => group.keys.map((spec) => spec.id));

        expect(listed.length).toBe(WORK_KEYS.length);
        expect(new Set(listed)).toEqual(new Set(WORK_KEYS.map((spec) => spec.id)));
        expect(keySteps("g t")).toEqual(["g", "t"]);
        expect(keySteps("mod+k")).toEqual(["mod+k"]);
    });
});
