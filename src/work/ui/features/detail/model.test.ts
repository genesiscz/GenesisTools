import { describe, expect, test } from "bun:test";
import type { Change } from "@genesiscz/utils/work/model/change";
import type { Actor, ItemId, Reference } from "@genesiscz/utils/work/model/item";
import { addTags, allowedVerbs, changeLine, childMove, fieldRows, groupRefs, pointerView, progressOf } from "./model";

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
});
