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
    drawerBounds,
    drawerWidth,
    fieldRows,
    groupRefs,
    middleSplit,
    parseHours,
    pointerView,
    previewSides,
    progressOf,
    proofOf,
    remoteNotice,
    textDiff,
    valuesBefore,
} from "./model";
import {
    triggerCall,
    triggerCheckWords,
    triggerEventWords,
    waitAge,
    waitKindOf,
    waitSaid,
    waitShort,
} from "./waits-model";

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

describe("waits, triggers and close checks (spec WorkWaitsTriggers P6)", () => {
    const kinds = [
        {
            id: "github-pr",
            label: "GitHub PR",
            events: [
                { id: "merged", label: "merged" },
                { id: "approved", label: "approved", arg: "user" as const },
            ],
        },
        {
            id: "ado-item",
            label: "ADO work item",
            events: [{ id: "state-is", label: "reaches the state", arg: "state" as const }],
        },
    ];

    test("a wait reads as who and what, with its age in days", () => {
        const now = new Date("2026-12-09T12:00:00.000Z");
        expect(waitShort({ who: "UX", what: "answer" })).toBe("UX · answer");
        expect(waitAge("2026-12-09T08:00:00.000Z", now)).toBe("today");
        expect(waitAge("2026-12-06T08:00:00.000Z", now)).toBe("3 d");
        expect(waitSaid({ who: "UX", what: "review", since: "2026-12-06T08:00:00.000Z" })).toMatch(
            /^Waits for UX: a review, since /
        );
        expect(waitKindOf("deploy")).toBe("deploy");
        expect(waitKindOf("lunch")).toBeUndefined();
    });

    test("an event reads in the kind's own words, with its argument", () => {
        expect(triggerEventWords({ kind: "github-pr", on: "approved", arg: "alice" }, kinds)).toBe("approved by alice");
        expect(triggerEventWords({ kind: "ado-item", on: "state-is", arg: "Done" }, kinds)).toBe(
            "reaches the state Done"
        );
        expect(triggerEventWords({ kind: "github-pr", on: "merged" }, kinds)).toBe("merged");
        expect(triggerEventWords({ kind: "gone", on: "fired" }, kinds)).toBe("fired");
    });

    test("a last check reads as not yet, as a time, or as a failure with its reason", () => {
        const never = { lastCheckTs: null, nextCheckTs: null, failures: 0, lastError: null };
        expect(triggerCheckWords(undefined)).toEqual({ text: "Not checked yet", failing: false });
        expect(triggerCheckWords(never).text).toBe("Not checked yet");
        expect(triggerCheckWords({ ...never, lastCheckTs: "2026-12-09T10:00:00.000Z" })).toMatchObject({
            failing: false,
        });
        expect(triggerCheckWords({ ...never, failures: 2, lastError: "gh: not logged in" })).toEqual({
            text: "Failed 2 times: gh: not logged in",
            failing: true,
        });
    });

    test("the add form leaves the kind and the event to the store unless a kind is picked", () => {
        const form = { kind: "", target: " 2026-12-20 ", on: "merged", arg: "", effect: "ready" as const };
        expect(triggerCall("w_a", form)).toEqual({ ref: "w_a", target: "2026-12-20", effect: "ready" });
        expect(
            triggerCall("w_a", {
                kind: "github-pr",
                target: "owner/repo#4",
                on: "approved",
                arg: " alice ",
                effect: "note",
            })
        ).toEqual({
            ref: "w_a",
            target: "owner/repo#4",
            kind: "github-pr",
            on: "approved",
            arg: "alice",
            effect: "note",
        });
        expect(triggerCall("w_a", { ...form, target: "  " })).toHaveProperty("error");
    });

    test("the wait, the close check and the triggers stay out of the field rows, and their changes read as words", () => {
        const def = {
            id: "r3",
            kind: "date",
            target: "2026-12-20",
            on: "reached",
            effect: "ready" as const,
            addedTs: "2026-12-09T10:00:00.000Z",
        };
        expect(
            fieldRows({
                where: "a.ts:3",
                waitingFor: { who: "UX", what: "answer", since: "2026-12-09T10:00:00.000Z" },
                closeCheck: { text: "the icon matches" },
                triggers: [def],
            })
        ).toEqual([{ key: "where", label: "Where", value: "a.ts:3" }]);
        expect(changeLine(change("edited", { set: { fields: { triggers: [def] } } })).meta).toBe(
            "fields: triggers date 2026-12-20 · reached"
        );
        expect(changeLine(change("edited", { set: { fields: { triggers: [] } } })).meta).toBe("fields: triggers none");
        expect(
            changeLine(
                change("triggered", {
                    trigger: def,
                    event: "reached",
                    text: "2026-12-20 is reached",
                    url: "https://example.com/pr/4",
                    set: {},
                })
            )
        ).toMatchObject({
            title: "fired a trigger: 2026-12-20 is reached",
            meta: "https://example.com/pr/4",
            tone: "success",
        });
    });
});

describe("detail layout helpers", () => {
    test("a long path keeps its file name whole and cuts the head", () => {
        const path = "/Users/example/Projects/demo-suite/services/export/src/main/kotlin/LineFormatter.kt:118";
        const [head, tail] = middleSplit(path);
        expect(tail).toBe("/LineFormatter.kt:118");
        expect(head + tail).toBe(path);
    });

    test("a short text is not cut, and a tail without a near slash keeps its last characters", () => {
        expect(middleSplit("/src/app.ts:12")).toEqual(["/src/app.ts:12", ""]);
        const long = "x".repeat(80);
        expect(middleSplit(long)[1]).toHaveLength(28);
    });

    test("the side panel's bounds leave the list room and never go under the minimum", () => {
        expect(drawerBounds(1024)).toEqual({ min: 360, max: 544 });
        expect(drawerBounds(1440)).toEqual({ min: 360, max: 864 });
        expect(drawerBounds(800)).toEqual({ min: 360, max: 480 });
    });

    test("a saved width outside the window's bounds is held inside them", () => {
        expect(drawerWidth(200, 1440)).toBe(360);
        expect(drawerWidth(1200, 1024)).toBe(544);
        expect(drawerWidth(612.4, 1920)).toBe(612);
    });
});
