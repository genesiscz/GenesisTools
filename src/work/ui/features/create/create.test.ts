import { describe, expect, it } from "bun:test";
import { addParams, initialDraft, mergeQuick, parseLastUsed, rememberCreate, shapeOf, softWarnings } from "./draft";
import { parseEstimate, parseQuickAdd, withoutToken } from "./quick-add";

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
    });
});
