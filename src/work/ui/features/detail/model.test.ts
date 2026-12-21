import { describe, expect, test } from "bun:test";
import type { Change } from "@genesiscz/utils/work/model/change";
import type { Actor, ItemId, Reference } from "@genesiscz/utils/work/model/item";
import { projectOfPath } from "./ItemPanel";
import {
    actorLabel,
    addTags,
    allowedVerbs,
    changeLine,
    childMove,
    childTypes,
    fieldRows,
    groupRefs,
    newestBlockedBy,
    parseHours,
    pointerView,
    previewSides,
    progressOf,
    proofOf,
    remoteNotice,
    textDiff,
    valuesBefore,
} from "./model";

const owner: Actor = {
    kind: "owner",
    harness: "web",
    sessionId: null,
    sessionTitle: null,
    model: null,
    host: null,
    subagentId: null,
    project: "Proj",
    repoRoot: null,
    branch: null,
    commitSha: null,
};

function change(kind: Change["kind"], payload: unknown, seq = 1): Change {
    return {
        seq,
        v: 1,
        ts: "2026-12-07T12:00:00.000Z",
        item: "w_a" as ItemId,
        actor: owner,
        kind,
        payload,
        origin: { via: "local" },
    };
}

function ref(from: string, kind: Reference["kind"], to: string): Reference {
    return { from: from as ItemId, kind, to: to as ItemId, by: owner, ts: "2026-12-07T12:00:00.000Z" };
}

describe("item detail model", () => {
    test("the verbs follow the store's transitions", () => {
        expect(allowedVerbs("spotted")).toEqual(["accept", "finish", "drop"]);
        expect(allowedVerbs("open")).toEqual(["claim", "finish", "drop"]);
        expect(allowedVerbs("active")).toEqual(["release", "finish", "drop"]);
        expect(allowedVerbs("done")).toEqual(["reopen"]);
        expect(allowedVerbs("fixed")).toEqual(["confirm", "drop", "reopen"]);
        expect(allowedVerbs("a-new-state")).toEqual([]);
    });

    test("a change reads as a line that completes its actor", () => {
        expect(changeLine(change("moved", { from: "open", to: "done", proof: { text: "tests pass" } }))).toMatchObject({
            id: "1",
            actor: "Owner · web",
            title: "moved it from open to done",
            meta: "tests pass",
            tone: "success",
        });
        expect(changeLine(change("edited", { set: { tags: ["a", "b"], body: null } })).meta).toBe(
            "tags: a, b · text: cleared"
        );
        expect(changeLine(change("commented", { text: "looks right" }))).toMatchObject({
            title: "commented",
            text: "looks right",
        });
        expect(changeLine(change("linked", { kind: "parent", to: "w_p" })).title).toBe("put it under w_p");
        expect(changeLine(change("unlinked", { kind: "blocks", to: "w_b" })).title).toBe(
            "removed the blocker of link to w_b"
        );
    });

    test("references group by kind and side; parent and tasks stay out; only link kinds can be removed", () => {
        const groups = groupRefs({
            out: [ref("w_a", "parent", "w_p"), ref("w_a", "blocks", "w_b"), ref("w_a", "related", "w_r")],
            in: [ref("h_x", "member", "w_a"), ref("w_c", "blocks", "w_a"), ref("w_s", "related", "w_a")],
        });
        expect(groups.map((group) => [group.label, group.lines.map((line) => line.other)])).toEqual([
            ["Task of", ["h_x"]],
            ["Related", ["w_r", "w_s"]],
            ["Blocks", ["w_b"]],
            ["Blocked by", ["w_c"]],
        ]);
        expect(groups[0].lines[0].linkKind).toBeUndefined();
        expect(groups[3].lines[0]).toMatchObject({ from: "w_c", to: "w_a", linkKind: "blocks" });
    });

    test("a child move names its neighbour, and a drop on its own place moves nothing", () => {
        const order = ["a", "b", "c"];
        expect(childMove(order, "c", "a", "before")).toEqual({ ref: "c", before: "a" });
        expect(childMove(order, "a", "c", "after")).toEqual({ ref: "a", after: "c" });
        expect(childMove(order, "a", "b", "before")).toBeNull();
        expect(childMove(order, "b", "a", "after")).toBeNull();
        expect(childMove(order, "a", "a", "after")).toBeNull();
    });

    test("tags, fields, pointers and progress as words", () => {
        expect(addTags(["web"], " ui, web ,, probe")).toEqual(["web", "ui", "probe"]);
        expect(fieldRows({ where: "a.ts:3", production: false, due: "2026-12-24" })).toEqual([
            { key: "where", label: "Where", value: "a.ts:3" },
            { key: "production", label: "In production", value: "No" },
        ]);
        expect(pointerView({ kind: "commit", target: "0123456789abcdef" })).toEqual({
            kind: "Commit",
            label: "0123456789",
            target: "0123456789abcdef",
        });
        expect(pointerView({ kind: "pr", target: "https://example.com/pr/1" }).href).toBe("https://example.com/pr/1");
        expect(progressOf({ total: 4, open: 1, states: { done: 2, dropped: 1, open: 1 } })).toEqual({
            closed: 3,
            done: 2,
            total: 4,
            share: 0.75,
        });
        expect(progressOf(undefined)).toBeNull();
    });

    test("an agent reads as its harness and session, with no name invented", () => {
        expect(actorLabel({ ...owner, kind: "agent", harness: "claude-code", sessionId: "3f4e9da4-89b7" })).toBe(
            "claude-code · 3f4e9da4"
        );
    });

    test("a text diff keeps the lines that changed and drops the shared start and end", () => {
        expect(textDiff("a\nb\nc", "a\nB\nc")).toEqual({ removed: ["b"], added: ["B"] });
        expect(textDiff("a", "a\nnew")).toEqual({ removed: [], added: ["new"] });
        expect(textDiff("same", "same")).toEqual({ removed: [], added: [] });
    });

    test("an edit knows the value it replaced only when the log stated it", () => {
        const log = [
            change("created", { title: "First", tags: ["a"], fields: {} }, 1),
            change("edited", { set: { title: "Second", severity: "high" } }, 2),
            change("edited", { set: { title: "Third" } }, 3),
        ];
        const before = valuesBefore(log);
        expect(before.get(2)).toEqual({ title: "First" });
        expect(before.get(3)).toEqual({ title: "Second" });
    });

    test("the proof is the newest finish that carried words", () => {
        const log = [
            change("moved", { from: "open", to: "done", proof: { text: "old", commits: ["aaa"] } }, 1),
            change("moved", { from: "done", to: "open", why: "again" }, 2),
            change("moved", { from: "open", to: "done", proof: { text: "tests pass", commits: ["abc", 5] } }, 3),
        ];
        expect(proofOf(log)).toMatchObject({ text: "tests pass", commits: ["abc"], state: "done" });
        expect(proofOf([change("moved", { from: "open", to: "active" })])).toBeNull();
    });

    test("a change from elsewhere names its fields and a drop names the reason; own requests stay quiet", () => {
        const mine = { ...change("edited", { set: { body: "x" } }, 4), request: "r-mine" };
        const theirs = change("edited", { set: { title: "T", tags: [] } }, 5);
        const drop = change("moved", { from: "open", to: "dropped", why: "duplicate" }, 6);
        const own = (request: string): boolean => request === "r-mine";
        expect(remoteNotice([mine], 3, own)).toBeNull();
        expect(remoteNotice([mine, theirs, drop], 3, own)).toMatchObject({
            what: ["title", "tags", "state to dropped"],
            dropped: { why: "duplicate" },
        });
        expect(remoteNotice([theirs], 5, own)).toBeNull();
    });

    test("hours read as a person types them", () => {
        expect(parseHours("1.5")).toBe(1.5);
        expect(parseHours("1.5h")).toBe(1.5);
        expect(parseHours("90m")).toBe(1.5);
        expect(parseHours("1h 30m")).toBe(1.5);
        expect(parseHours("")).toBeNull();
        expect(parseHours("soon")).toBeUndefined();
    });

    test("a child of an epic is a feature first, and an epic never nests", () => {
        expect(childTypes("epic").slice(0, 2)).toEqual(["feature", "task"]);
        expect(childTypes("epic")).not.toContain("epic");
        expect(childTypes("task")[0]).toBe("task");
        expect(childTypes("task")).toContain("epic");
    });
});

describe("the blocker count of a held outline", () => {
    const held = (count: number, updatedAt: number, stale = false) => ({
        data: { nodes: [{ ref: "DEMO-1", blockedBy: count } as never] },
        updatedAt,
        stale,
    });

    test("the newest read says it, and a stale one says nothing", () => {
        expect(newestBlockedBy([held(3, 10), held(1, 20)], "DEMO-1")).toBe(1);
        expect(newestBlockedBy([held(3, 30, true)], "DEMO-1")).toBeUndefined();
    });
});

describe("the preview of a save conflict", () => {
    const lines = (word: string, count: number) => Array.from({ length: count }, (_, at) => `${word} ${at}`);

    test("a long stored side leaves half of the room to the draft", () => {
        const shown = previewSides(lines("theirs", 30), lines("mine", 30), 12);

        expect([shown.removed.length, shown.added.length, shown.more]).toEqual([6, 6, 48]);
    });

    test("a short side leaves its room to the other", () => {
        const shown = previewSides(lines("theirs", 30), lines("mine", 2), 12);

        expect([shown.removed.length, shown.added.length, shown.more]).toEqual([10, 2, 20]);
    });
});

describe("the project of the address", () => {
    test("a malformed part is read as typed", () => {
        expect(projectOfPath("/p/a%20b/triage")).toBe("a b");
        expect(projectOfPath("/p/100%")).toBe("100%");
        expect(projectOfPath("/all")).toBeUndefined();
    });
});
