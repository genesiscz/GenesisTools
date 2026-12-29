import { describe, expect, it } from "bun:test";
import { createUndoStack } from "@app/work/ui/lib/undo";
import { SafeJSON } from "@genesiscz/utils/json";
import { convertNotes, defaultConvertTarget } from "../power/convert";
import { duplicateCalls, duplicateTitle } from "../power/duplicate";
import { handoffsNavGroup, SIDEBAR_HANDOFFS } from "../power/handoffs-nav";
import { mergeCalls } from "../power/MergeDialog";
import { csvCells, isManyLines, parsePaste, pasteCalls, rowsToMake } from "../power/paste";
import { madeIds } from "../power/replies";
import { rankSimilar, titleWords } from "../power/similar";
import { linesInSelection, splitCalls, splitLines } from "../power/split";
import { applyTemplate, newTemplateId, parseTemplates, templatesFor } from "../power/templates";
import { chipOfPress, nextDraft, UNDO_CREATE_WHY } from "./CreateDialog";
import {
    addParams,
    hasTypedWords,
    initialDraft,
    mergeQuick,
    parseKeptCreate,
    parseLastUsed,
    rememberCreate,
    shapeOf,
    softWarnings,
} from "./draft";
import { parseEstimate, parseQuickAdd, withoutToken } from "./quick-add";

describe("a pasted CSV", () => {
    it("a quote that is never closed is one long cell, and each line is read once", () => {
        const lines = Array.from({ length: 4_000 }, (_, index) => `line ${index} of a long log`);
        const started = performance.now();
        const pasted = parsePaste(`title,body\nFirst,"${lines.join("\n")}`);

        // Reading the whole cell again for every line took 1,000 times as many characters.
        expect(performance.now() - started).toBeLessThan(1_500);
        expect(pasted.rows).toHaveLength(1);
        expect(pasted.problems[0]?.message).toContain("quote is not closed");
    });

    it("a quoted cell keeps its line breaks, and the next row stays a row", () => {
        const pasted = parsePaste('title,body\nFirst,"line one\nline two"\nSecond,plain');

        expect(pasted.rows.map((row) => [row.title, row.body, row.line])).toEqual([
            ["First", "line one\nline two", 2],
            ["Second", "plain", 4],
        ]);
    });
});

describe("linesInSelection", () => {
    it("picks the lines a rendered selection covers, in the block it was made in, and the one line a part names", () => {
        const lines = splitLines({
            acceptance: "- [ ] keyboard works\n- [x] **docs** updated\n- [ ] empty state",
            body: "keyboard works in the text too",
        });
        const ids = (selection: string, source?: "acceptance" | "body") => [
            ...linesInSelection(lines, selection, source),
        ];
        expect(ids("keyboard works\ndocs updated", "acceptance")).toEqual(["acceptance:0", "acceptance:1"]);
        expect(ids("state", "acceptance")).toEqual(["acceptance:2"]);
        expect(ids("in the text", "body")).toEqual(["body:0"]);
        expect(ids("ab", "acceptance")).toEqual([]);
    });
});

describe("handoffsNavGroup", () => {
    it("lists the open handoffs as links to their page, at most SIDEBAR_HANDOFFS, and none when there is none", () => {
        expect(handoffsNavGroup([])).toBeNull();
        expect(handoffsNavGroup(undefined)).toBeNull();
        const rows = Array.from({ length: SIDEBAR_HANDOFFS + 2 }, (_, index) => ({
            ref: `h_abc${index}`,
            title: `Hand off ${index}`,
            state: index === 0 ? "active" : "open",
        }));
        const group = handoffsNavGroup(rows);
        expect(group?.content).toBeUndefined();
        expect(handoffsNavGroup(rows, "All 10 open handoffs")?.content).toBe("All 10 open handoffs");
        expect(group?.label).toBe("Handoffs");
        expect(group?.items).toHaveLength(SIDEBAR_HANDOFFS);
        expect(group?.items[0]).toMatchObject({ title: "Hand off 0", url: "/item/h_abc0", accessoryLabel: "active" });
        expect(group?.items[1].accessoryLabel).toBeUndefined();
    });
});

// A Tuesday, so "fri" is three days later.
const TODAY = new Date(2026, 11, 8);

describe("parseQuickAdd", () => {
    it("takes every token out of the title and fills its field", () => {
        const quick = parseQuickAdd("Retry the webhook on 502 #billing !high ^fri @ana ~3h /bug >w_ab12cd", TODAY);
        expect(quick.title).toBe("Retry the webhook on 502");
        expect(quick.tags).toEqual(["billing"]);
        expect(quick.severity).toBe("high");
        expect(quick.due).toBe("2026-12-11");
        expect(quick.for).toBe("ana");
        expect(quick.estimate).toBe(3);
        expect(quick.type).toBe("bug");
        expect(quick.parent).toBe("w_ab12cd");
        expect(quick.tokens).toHaveLength(7);
    });

    it("keeps a token that does not parse in the title, so no word is lost", () => {
        const quick = parseQuickAdd("Ship it !huge ^someday /nothing ~lots", TODAY);
        expect(quick.title).toBe("Ship it !huge ^someday /nothing ~lots");
        expect(quick.tokens).toHaveLength(0);
    });

    it("reads severities by number and tags once, case-insensitively", () => {
        const quick = parseQuickAdd("Login #Perf #perf !1", TODAY);
        expect(quick.severity).toBe("critical");
        expect(quick.tags).toEqual(["Perf"]);
    });

    it("reads a due day with two words joined by an underscore", () => {
        expect(parseQuickAdd("Plan ^next_mon", TODAY).due).toBe("2026-12-14");
    });
});

describe("parseEstimate", () => {
    it("turns minutes and days into hours", () => {
        expect(parseEstimate("90m")).toBe(1.5);
        expect(parseEstimate("2d")).toBe(16);
        expect(parseEstimate("1,5")).toBe(1.5);
        expect(parseEstimate("soon")).toBeUndefined();
    });
});

describe("withoutToken", () => {
    it("removes one token and keeps the rest of the text", () => {
        expect(withoutToken("Fix login #auth !high", "#auth")).toBe("Fix login !high");
    });
});

describe("the draft", () => {
    const last = rememberCreate(
        parseLastUsed(null),
        { ...initialDraft({ project: "atlas" }, parseLastUsed(null), undefined), type: "bug", tags: ["auth"] },
        "w_parent1"
    );

    it("starts from the last type and parent of the project when the request names no place", () => {
        const draft = initialDraft({}, last, "atlas");
        expect(draft.type).toBe("bug");
        expect(draft.parent).toBe("w_parent1");
    });

    it("lets the request win, and does not take the last parent when the request names the project", () => {
        const draft = initialDraft({ project: "atlas", type: "epic" }, last, undefined);
        expect(draft.type).toBe("epic");
        expect(draft.parent).toBeUndefined();
    });

    it("survives a broken record", () => {
        expect(parseLastUsed("{not json")).toEqual({ v: 1, projects: {} });
    });

    it("sends one add with the tokens over the fields and no empty field", () => {
        const draft = {
            ...initialDraft({ project: "atlas" }, parseLastUsed(null), undefined),
            severity: "low" as const,
        };
        const merged = mergeQuick({ ...draft, tags: ["ui"] }, parseQuickAdd("Fix it !high #auth", TODAY));
        expect(addParams({ ...draft, where: "  " }, merged, "w_parent1")).toEqual({
            title: "Fix it",
            type: "task",
            parent: "w_parent1",
            severity: "high",
            tags: ["ui", "auth"],
        });
    });

    it("warns about an epic under a task, a past due day, a zero estimate and a duplicate sibling", () => {
        const merged = { title: "Fix  login!", type: "epic" as const, tags: [], due: "2026-12-01", estimate: 0 };
        const codes = softWarnings({ merged, parentType: "task", siblings: ["fix login"], today: "2026-12-08" }).map(
            (warning) => warning.code
        );
        expect(codes).toEqual(["TYPE_ABOVE_PARENT", "DUE_PAST", "ESTIMATE_ZERO", "DUPLICATE_SIBLING"]);
        expect(
            softWarnings({
                merged: { ...merged, type: "task", due: undefined, estimate: 2 },
                parentType: "epic",
                siblings: [],
                today: "2026-12-08",
            })
        ).toEqual([]);
    });

    it("shapes the fields by type", () => {
        expect(shapeOf("bug")).toEqual({ seen: true, plan: false, acceptance: false });
        expect(shapeOf("epic")).toEqual({ seen: false, plan: true, acceptance: false });
        expect(shapeOf("task", ["where"]).seen).toBe(true);
        expect(shapeOf("epic").seen).toBe(false);
        expect(shapeOf("bug", ["acceptance"]).acceptance).toBe(true);
        expect(shapeOf("task", ["due"]).plan).toBe(true);
    });
});

// ---- P17 power create: paste, split, convert, duplicate, similar, templates ----

describe("the kept dialog", () => {
    const base = initialDraft({ project: "atlas-web" }, parseLastUsed(null), undefined);

    it("keeps a dialog only while it holds typed words", () => {
        expect(hasTypedWords(base)).toBe(false);
        expect(hasTypedWords({ ...base, text: "Rate limit the coupon endpoint" })).toBe(true);
        expect(hasTypedWords({ ...base, why: "  " })).toBe(false);
        expect(hasTypedWords({ ...base, estimate: "3h" })).toBe(true);
    });

    it("reads a kept dialog back on top of the request's draft, and nothing from another shape", () => {
        const typed = {
            ...base,
            text: "Rate limit the coupon endpoint #payments",
            type: "bug" as const,
            tags: ["payments"],
        };
        const raw = SafeJSON.stringify({ v: 1, ts: "2026-12-15T17:48:00.000Z", draft: typed });
        const kept = parseKeptCreate(raw, base);
        expect(kept?.ts).toBe("2026-12-15T17:48:00.000Z");
        expect(kept?.draft.text).toBe("Rate limit the coupon endpoint #payments");
        expect(kept?.draft.type).toBe("bug");
        expect(kept?.draft.tags).toEqual(["payments"]);
        expect(parseKeptCreate(null, base)).toBeNull();
        expect(parseKeptCreate("not json", base)).toBeNull();
        // A dialog opened in another project keeps the words, but not the kept project or parent.
        const placed = SafeJSON.stringify({
            v: 1,
            ts: "x",
            draft: { ...typed, project: "kept-project", parent: "w_kept0001", after: "w_kept0002" },
        });
        const elsewhere = parseKeptCreate(placed, { ...base, project: "other-project", parent: undefined });
        expect(elsewhere?.draft).toMatchObject({ text: typed.text, project: "other-project", parent: undefined });
        // The kept place in the order is an item of the kept project too.
        expect(elsewhere?.draft.after).toBeUndefined();
        const same = parseKeptCreate(placed, { ...base, project: "kept-project", parent: undefined });
        expect(same?.draft).toMatchObject({ project: "kept-project", parent: "w_kept0001", after: "w_kept0002" });
        const under = parseKeptCreate(placed, { ...base, project: "kept-project", parent: "w_page0001" });
        expect(under?.draft.parent).toBe("w_page0001");
        expect(parseKeptCreate(SafeJSON.stringify({ v: 2, ts: "x", draft: typed }), base)).toBeNull();
        expect(parseKeptCreate(SafeJSON.stringify({ v: 1, ts: "x", draft: { ...base, text: "" } }), base)).toBeNull();
        const odd = parseKeptCreate(
            SafeJSON.stringify({ v: 1, ts: "x", draft: { text: "Keep me", type: "nope", tags: 3 } }),
            base
        );
        expect(odd?.draft.type).toBe(base.type);
        expect(odd?.draft.tags).toEqual(base.tags);
        expect(odd?.draft.project).toBe("atlas-web");
    });
});

describe("parsePaste and pasteCalls", () => {
    it("makes a three-level tree from indentation, strips bullets and reads tokens per line", () => {
        const text = ["Checkout #billing", "  - Coupon link", "    - [ ] Keep it on reload ~2h", "Refund !high"].join(
            "\n"
        );
        const parsed = parsePaste(text, TODAY);
        expect(parsed.format).toBe("list");
        expect(parsed.rows.map((row) => [row.depth, row.title])).toEqual([
            [0, "Checkout"],
            [1, "Coupon link"],
            [2, "Keep it on reload"],
            [0, "Refund"],
        ]);
        expect(parsed.rows[0].tags).toEqual(["billing"]);
        expect(parsed.rows[2].estimate).toBe(2);
        expect(parsed.rows[3].severity).toBe("high");

        const calls = pasteCalls(parsed.rows, { parent: "w_epic", type: "task" });
        expect(calls.map((call) => call.params.parent)).toEqual(["w_epic", "$1", "$2", "w_epic"]);
        expect(calls[2].params).toMatchObject({ title: "Keep it on reload", type: "task", estimate: 2 });
    });

    it("reads tabs, headings and due tokens, and a jump of two levels hangs one level down", () => {
        const parsed = parsePaste("## Plan\n- one due:fri\n\t\t- deep\n## Later\n- two", TODAY);
        expect(parsed.rows.map((row) => [row.depth, row.title])).toEqual([
            [0, "Plan"],
            [1, "one"],
            [2, "deep"],
            [0, "Later"],
            [1, "two"],
        ]);
        expect(parsed.rows[1].due).toBe("2026-12-11");
    });

    it("leaves checked lines and their children out unless asked", () => {
        const rows = parsePaste("- [x] done\n  - under done\n- [ ] open", TODAY).rows;
        expect(rowsToMake(rows, false).map((row) => row.title)).toEqual(["open"]);
        expect(rowsToMake(rows, true)).toHaveLength(3);
        expect(pasteCalls(rows, { type: "task" }).map((call) => call.params.title)).toEqual(["open"]);
    });

    it("reads a CSV with a title column, quoted cells and a level column", () => {
        const parsed = parsePaste(
            'title,tags,level,due\nEpic one,web;ui,1,2026-12-20\n"Child, with comma",,2,\nOther,,1,',
            TODAY
        );
        expect(parsed.format).toBe("csv");
        expect(parsed.rows.map((row) => [row.depth, row.title])).toEqual([
            [0, "Epic one"],
            [1, "Child, with comma"],
            [0, "Other"],
        ]);
        expect(parsed.rows[0].tags).toEqual(["web", "ui"]);
        expect(parsed.rows[0].due).toBe("2026-12-20");
        expect(csvCells('a,"b ""c""",d', ",")).toEqual(["a", 'b "c"', "d"]);
    });

    it("says when a paste is many lines", () => {
        expect(isManyLines("one")).toBe(false);
        expect(isManyLines("one\n\ntwo")).toBe(true);
    });
});

describe("madeIds", () => {
    it("takes the made item of every add and spot call, not of a link", () => {
        const item = (id: string) => ({ ok: true, data: { items: [{ id }] } });
        const calls = [
            { method: "add", params: {} },
            { method: "link", params: {} },
            { method: "spot", params: {} },
        ];
        expect(madeIds([item("w_a"), item("w_src"), item("w_b")], calls)).toEqual(["w_a", "w_b"]);
        expect(madeIds(undefined, calls)).toEqual([]);
    });
});

describe("splitCalls", () => {
    const item = {
        id: "w_src",
        type: "task",
        rev: 4,
        parent: "w_up",
        acceptance: "- [ ] first\n- [ ] second\n- [ ] third",
        body: "Notes",
    };

    it("makes one child per picked line, then takes the lines out of the source at its revision", () => {
        const lines = splitLines(item);
        expect(lines.map((line) => line.title)).toEqual(["first", "second", "third", "Notes"]);
        const calls = splitCalls(item, lines, {
            mode: "children",
            picked: new Set(["acceptance:0", "acceptance:2"]),
            childType: "task",
            title: "",
            place: "sibling",
            removeMoved: true,
        });
        expect(calls.map((call) => call.method)).toEqual(["add", "add", "edit"]);
        expect(calls[0].params).toEqual({ title: "first", type: "task", parent: "w_src" });
        expect(calls[2].params).toEqual({ ref: "w_src", ifRev: 4, acceptance: "- [ ] second" });
    });

    it("puts the picked lines into one item beside the source, and clears a source left empty", () => {
        const lines = splitLines(item);
        const calls = splitCalls(item, lines, {
            mode: "one",
            picked: new Set(["body:0"]),
            childType: "task",
            title: "Part two",
            place: "sibling",
            removeMoved: true,
        });
        expect(calls[0].params).toEqual({ title: "Part two", type: "task", parent: "w_up", body: "Notes" });
        expect(calls[1].params).toEqual({ ref: "w_src", ifRev: 4, body: null });
    });
});

describe("convertNotes", () => {
    const label = (type: string) => type;

    it("names the empty fields, a parent of a lower level and children of a higher one", () => {
        const notes = convertNotes({
            from: "task",
            to: "feature",
            label,
            parentType: "task",
            childTypes: ["epic", "task"],
            rules: [
                { field: "where", level: "recommended" },
                { field: "why", level: "recommended" },
                { field: "acceptance", level: "required" },
            ],
            filled: new Set(["why"]),
        });
        expect(notes[0]).toContain("1 required field is empty: acceptance");
        expect(notes[1]).toBe("1 recommended field appears: where.");
        expect(notes.some((note) => note.includes("a feature under a task"))).toBe(true);
        expect(notes.some((note) => note.includes("It has an epic below it"))).toBe(true);
    });

    it("says nothing changes for the same type", () => {
        expect(convertNotes({ from: "bug", to: "bug", label, childTypes: [], rules: [], filled: new Set() })).toEqual([
            "It already is a bug.",
        ]);
        expect(defaultConvertTarget("task")).toBe("feature");
        expect(defaultConvertTarget("bug")).toBe("task");
    });
});

describe("duplicateCalls", () => {
    const source = {
        id: "w_src",
        title: "Test: checkout",
        type: "test",
        severity: "high",
        tags: ["web"],
        body: "Steps",
        acceptance: "- [ ] passes",
        fields: { where: "src/a.ts:1", due: "2026-12-20" },
    };

    it("copies the item and its subtree, each child under the copy of its parent", () => {
        const calls = duplicateCalls(source, {
            mode: "duplicate",
            title: "Copy of Test: checkout",
            type: "test",
            parent: "w_up",
            copyText: true,
            children: [
                { depth: 1, title: "a", type: "task", tags: [] },
                { depth: 2, title: "a1", type: "task", tags: [] },
                { depth: 1, title: "b", type: "task", tags: ["x"] },
            ],
        });
        expect(calls[0].params).toMatchObject({
            title: "Copy of Test: checkout",
            parent: "w_up",
            severity: "high",
            tags: ["web"],
            body: "Steps",
            where: "src/a.ts:1",
            due: "2026-12-20",
        });
        expect(calls.slice(1).map((call) => call.params.parent)).toEqual(["$1", "$2", "$1"]);
    });

    it("makes a follow-up that points back to the source and leaves the text unless asked", () => {
        expect(duplicateTitle("follow-up", "Copy of Test: checkout")).toBe("Follow-up: Test: checkout");
        const calls = duplicateCalls(source, {
            mode: "follow-up",
            title: "Follow-up: Test: checkout",
            type: "task",
            copyText: false,
            children: [],
        });
        expect(calls[0].params.body).toBeUndefined();
        expect(calls[1]).toEqual({ method: "link", params: { ref: "$1", kind: "follow-up-of", to: "w_src" } });
    });
});

describe("mergeCalls", () => {
    it("links every other item to the kept one as a duplicate, then drops it with the reason", () => {
        const calls = mergeCalls("w_keep", ["w_a", "w_b"], "Invoice PDF");
        expect(calls.map((call) => call.method)).toEqual(["link", "drop", "link", "drop"]);
        expect(calls[0].params).toEqual({ ref: "w_a", kind: "duplicate-of", to: "w_keep" });
        expect(calls[3].params.refs).toEqual(["w_b"]);
        expect(String(calls[3].params.why)).toContain("Duplicate of w_keep");
    });
});

describe("rankSimilar", () => {
    it("finds the same bug in other words and leaves unrelated titles out", () => {
        const rows = [
            { ref: "w_1", title: "Spotted: invoice PDF looks wrong on narrow screens" },
            { ref: "w_2", title: "Refund to the card" },
            { ref: "w_3", title: "Invoice PDF wrong on a narrow screen size" },
        ];
        const found = rankSimilar("invoice PDF looks wrong on narrow screens", rows);
        expect(found.map((row) => row.ref)).toEqual(["w_1", "w_3"]);
        expect(rankSimilar("invoice PDF looks wrong", rows, { exclude: ["w_1", "w_3"] })).toEqual([]);
        expect(titleWords("The PDF, the PDF!")).toEqual(["pdf"]);
    });
});

describe("templates", () => {
    it("reads saved templates, offers the project's own first and lets a saved one replace a built-in", () => {
        const saved = parseTemplates({
            v: 1,
            templates: [
                { id: "bug-report", name: "Our bug", type: "bug", fields: { body: "Ours" } },
                { id: "web-task", name: "Web task", type: "task", project: "web", fields: { tags: ["web"] } },
                { id: "broken", name: "No type", fields: {} },
            ],
        });
        expect(saved.map((template) => template.id)).toEqual(["bug-report", "web-task"]);
        const offered = templatesFor(saved, "web").map((template) => template.id);
        expect(offered).toEqual(["web-task", "bug-report", "feature-acceptance", "test-case"]);
        expect(templatesFor(saved, "api").map((template) => template.id)).not.toContain("web-task");
        expect(templatesFor(saved, "web", "bug")[0].id).toBe("bug-report");
        expect(newTemplateId("Web task", ["web-task"])).toBe("web-task-2");
    });

    it("fills the draft and keeps its place and its words", () => {
        const draft = initialDraft(
            { project: "web", parent: "w_up", title: "login fails" },
            parseLastUsed(null),
            undefined
        );
        const filled = applyTemplate(draft, {
            id: "t",
            name: "Test",
            type: "test",
            fields: { title: "Test: ", body: "Given", tags: ["qa"], severity: "low" },
        });
        expect(filled).toMatchObject({
            project: "web",
            parent: "w_up",
            type: "test",
            text: "Test: login fails",
            body: "Given",
            tags: ["qa"],
            severity: "low",
        });
    });
});

describe("a selection that names no single line", () => {
    const lines = splitLines({ body: "Fix\nFix database\nBack up the database" });
    const ids = (selection: string) => [...linesInSelection(lines, selection)];

    it("picks the whole line it names, and nothing for a part that several lines hold", () => {
        expect(ids("Fix database")).toEqual(["body:1"]);
        expect(ids("database")).toEqual([]);
    });

    it("leaves the indentation of the lines that stay", () => {
        const body = "intro\n    code\n\ntail";
        const split = splitLines({ body });
        const calls = splitCalls({ id: "w_a", type: "task", rev: 1, body }, split, {
            mode: "children",
            picked: new Set(["body:0"]),
            childType: "task",
            title: "",
            place: "child",
            removeMoved: true,
        });
        expect(calls.at(-1)?.params).toMatchObject({ body: "    code\n\ntail" });
    });
});

describe("the create panel", () => {
    it("opens a chip by its key from the one key table", () => {
        expect(["s", "shift+t", "p", "t", "l", "m", "a", "shift+d"].map(chipOfPress)).toEqual([
            "state",
            "type",
            "severity",
            "tags",
            "tags",
            "parent",
            "for",
            "due",
        ]);
        expect(chipOfPress("q")).toBeUndefined();
        expect(chipOfPress("c")).toBeUndefined();
    });

    it("keeps the place and the chips for the next item, and drops the words, #tokens included", () => {
        const draft = initialDraft({ project: "demo" }, parseLastUsed(null), undefined);
        const typed = { ...draft, text: "Retry it #billing !high", body: "why", tags: ["perf"] };
        const next = nextDraft(typed, mergeQuick(typed, parseQuickAdd(typed.text)), "w_aaaaaaaa");

        expect(next).toMatchObject({ project: "demo", parent: "w_aaaaaaaa", severity: "high", text: "", body: "" });
        expect([...next.tags].sort()).toEqual(["billing", "perf"]);
    });

    it("keeps an estimate the title set for the next item, and the typed words of one the field set", () => {
        const draft = initialDraft({ project: "demo" }, parseLastUsed(null), undefined);
        const nextEstimate = (typed: typeof draft) =>
            nextDraft(typed, mergeQuick(typed, parseQuickAdd(typed.text)), undefined).estimate;

        expect(nextEstimate({ ...draft, text: "Retry ~3h" })).toBe("3");
        expect(nextEstimate({ ...draft, text: "Retry", estimate: "2d" })).toBe("2d");
    });

    it("takes back the new item from its own note after a later write, and leaves the later one", async () => {
        const ran: string[] = [];
        const silent = { pushed: () => {}, undone: () => {}, redone: () => {}, failed: () => {} };
        const stack = createUndoStack(silent);
        const entry = (label: string) => ({
            label,
            undo: async () => {
                ran.push(label);
            },
        });
        const created = entry("created");
        stack.push(created);
        stack.push(entry("later"));

        expect(await stack.undo(created)).toBe(created);
        expect(await stack.undo(created)).toBeUndefined();
        expect(ran).toEqual(["created"]);
        expect(stack.peekUndo()?.label).toBe("later");
    });

    it("says why an undone create is dropped", () => {
        expect(UNDO_CREATE_WHY).toBe("Undone right after create");
    });
});
