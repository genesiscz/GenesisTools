import { describe, expect, test } from "bun:test";
import {
    faceTooltip,
    faceWords,
    harnessName,
    personRows,
    pickerNames,
    workerFace,
} from "@app/work/ui/components/worker-face";
import { workerWords } from "@app/work/ui/components/worker-words";
import { WORKER_FACES_PATH, workerFaceText } from "@app/work/ui/lib/__fixtures__/make-worker-faces";
import { WorkCallError } from "@app/work/ui/lib/api";
import { activityMoment } from "@app/work/ui/lib/dates";
import { workKeys } from "@app/work/ui/lib/hooks";
import { parseSettings } from "@app/work/ui/lib/settings";
import { gripReach } from "@genesiscz/utils/ui/components/reading-column";
import { dropWords } from "@genesiscz/utils/ui/vitrinka/core/drag";
import type { Change } from "@genesiscz/utils/work/model/change";
import type { Actor, ItemId, Reference } from "@genesiscz/utils/work/model/item";
import { OPEN_STATES } from "@genesiscz/utils/work/model/vocab";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { Timeline } from "@ui/arc/timeline/timeline";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    allClosedWords,
    belowWords,
    childFindOf,
    childTree,
    findScope,
    levelChoice,
    levelChoices,
    levelsBelow,
    liveOutline,
    noMatchWords,
    outlineMatches,
    siblingRefs,
    type TreeNode,
    withChildFind,
} from "./children-model";
import { saveOver } from "./conflict";
import { projectOfPath } from "./ItemPanel";
import {
    actorLabel,
    addTags,
    allowedVerbs,
    asideBounds,
    changeLine,
    childMove,
    childTypes,
    dialogReadingMax,
    drawerBounds,
    drawerWidth,
    feedRowPerAction,
    fieldRows,
    groupRefs,
    loadedBlockedBy,
    middleSplit,
    newestBlockedBy,
    oneRowPerAction,
    outsideCopyQuery,
    parseHours,
    pointerView,
    previewSides,
    progressOf,
    proofOf,
    remoteNotice,
    splitGripModel,
    textDiff,
    valuesBefore,
} from "./model";
import { SplitGrip } from "./sizing";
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
            title: "finished it",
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

    test("a field change names a session by its words and a day in the app's format, never an id or an ISO date (V-05)", () => {
        const id = "3f4e9da4-89b7-462b-a99f-f730998b02a0";
        const names = (who: string) => (who === id ? "Fix the login (3f4e9da4)" : who);
        const given = changeLine(change("edited", { set: { fields: { assignee: id } } }), { names });
        expect(given.title).toBe("changed assignee");
        expect(given.meta).toBe("assignee: Fix the login (3f4e9da4)");
        const due = changeLine(change("edited", { set: { fields: { due: "2026-12-16" } } }));
        expect(due.title).toBe("changed due");
        expect(due.meta).toContain("Dec 16");
        expect(due.meta).not.toContain("2026-12-16");
        const stamp = {
            kind: "agent",
            harness: "claude-code",
            sessionId: id,
            sessionTitle: "Fix the login",
            model: null,
        };
        expect(workerWords(stamp, [])).toBe("Fix the login (3f4e9da4)");
        // No title and no read: the harness by the name a person says, never the store's word.
        expect(workerWords({ ...stamp, sessionTitle: null }, [])).toBe("Claude Code 3f4e9da4");
        expect(workerWords("Owner · web", [])).toBe("Owner · web");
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
        expect(childMove(order, { ref: "c", target: "a", side: "before" })).toEqual({ ref: "c", before: "a" });
        expect(childMove(order, { ref: "a", target: "c", side: "after" })).toEqual({ ref: "a", after: "c" });
        expect(childMove(order, { ref: "a", target: "b", side: "before" })).toBeNull();
        expect(childMove(order, { ref: "b", target: "a", side: "after" })).toBeNull();
        expect(childMove(order, { ref: "a", target: "a", side: "after" })).toBeNull();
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
        expect(proofOf(log)).toMatchObject({ text: "tests pass", commits: ["abc"], state: "done", byEvent: false });
        // A session that writes the same words is no event.
        const auto = change("moved", { from: "open", to: "done", proof: { text: "auto: acme/web#12 was merged" } }, 4);
        expect(proofOf([...log, auto])?.byEvent).toBe(false);
        const event = { ...auto, actor: { ...auto.actor, kind: "connector" as const, harness: "work-triggers" } };
        expect(proofOf([...log, event])?.byEvent).toBe(true);
        expect(proofOf([change("moved", { from: "open", to: "active" })])).toBeNull();
    });

    test("a corrected proof is a row of the activity with the text it replaced; an old row without it reads too", () => {
        const line = changeLine(
            change("proof-edited", { finish: 3, text: "tests pass\non the Mac", previous: "tests pass" }, 4)
        );
        expect(line.title).toBe("corrected the proof");
        expect(line.diff).toEqual(textDiff("tests pass", "tests pass\non the Mac"));
        const old = changeLine(change("proof-edited", { finish: 3, text: "tests pass" }, 5));
        expect(old.title).toBe("corrected the proof");
        expect(old.diff).toBeUndefined();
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

describe("one row for one action (the native History reads the same rule)", () => {
    const agent: Actor = {
        ...owner,
        kind: "agent",
        harness: "claude-code",
        sessionId: "5e55a0b1-1111-4111-8111-111111111111",
    };
    const by = (entry: Change, actor: Actor = agent): Change => ({ ...entry, actor });

    test("a claim and the move it wrote read as one row; a move at another moment keeps its own", () => {
        const log = [
            by(change("created", { type: "bug", state: "open" }, 1)),
            by(change("claimed", {}, 2)),
            by(change("moved", { from: "open", to: "active" }, 3)),
            by({ ...change("moved", { from: "open", to: "active" }, 5), ts: "2026-12-08T09:00:00.000Z" }),
        ];
        const rows = oneRowPerAction(log);
        expect(rows.map((entry) => entry.seq)).toEqual([1, 2, 5]);
        expect(rows.map((entry) => changeLine(entry).title)).toEqual(["created it as bug", "claimed it", "claimed it"]);
    });

    test("a give-back joins its move; a claim by one and a move by another stay two rows", () => {
        const given = [by(change("released", {}, 7)), by(change("moved", { from: "active", to: "open" }, 8))];
        expect(oneRowPerAction(given).map((entry) => changeLine(entry).title)).toEqual(["released it"]);
        const two = [by(change("claimed", {}, 9)), by(change("moved", { from: "open", to: "active" }, 10), owner)];
        expect(oneRowPerAction(two).map((entry) => entry.seq)).toEqual([9, 10]);
    });

    test("the changes feed of the activity page joins the same pair", () => {
        const row = (seq: number, kind: string, data: unknown) => ({
            seq,
            ts: "2026-12-07T12:00:00.000Z",
            item: "w_a",
            project: "Proj",
            kind,
            actor: "Fix the export",
            surface: "claude-code",
            session: agent.sessionId ?? undefined,
            summary: "",
            data,
        });
        const feed = [row(12, "moved", { from: "open", to: "active" }), row(11, "claimed", {})];
        expect(feedRowPerAction(feed).map((entry) => entry.seq)).toEqual([11]);
    });
});

describe("the native session face (worker-faces.json, native P2)", () => {
    test("the table the native Work screen checks its session names against is what workerFace answers today", async () => {
        expect(await Bun.file(WORKER_FACES_PATH).text()).toBe(workerFaceText());
    });
});

describe("the person picker (Y-15)", () => {
    test("lists a name once without regard to case, in its most used form", () => {
        const rows = personRows({
            sessions: [],
            workers: ["dana", "alice@example.com", "Dana"],
            names: ["DANA", "bob"],
            needle: "",
            sessionAs: "label",
            sessionsOnly: false,
        });

        expect(rows.filter((row) => row.group === "before").map((row) => row.face.text)).toEqual([
            "dana",
            "alice@example.com",
            "bob",
        ]);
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

    test("the side column of two columns keeps the main column 24rem and the gap", () => {
        expect(asideBounds(1200)).toEqual({ min: 224, max: 776 });
        expect(asideBounds(500)).toEqual({ min: 224, max: 224 });
    });

    test("a row of today reads as the activity time setting says, and its exact time is in the tooltip (V-14)", () => {
        const now = Date.parse("2026-12-15T17:00:00Z");
        const events = [{ id: "a", at: new Date(now - 54 * 60_000).toISOString(), actor: "Owner", title: "commented" }];
        const text = (html: string) => html.replace(/<[^>]+>/g, "");
        const base = { events, now, label: "Activity", timeZone: "UTC", locale: "en-GB" };
        const dayTime = renderToStaticMarkup(
            createElement(Timeline, { ...base, relativeToday: false, formatTime: () => "15. 12. 16:06" })
        );
        expect(text(dayTime)).toContain("15. 12. 16:06");
        expect(text(dayTime)).not.toContain("54m");
        expect(dayTime).toContain('title="54 minutes ago, Tuesday 15 December');
        const relative = renderToStaticMarkup(createElement(Timeline, { ...base, formatTime: () => "15. 12. 16:06" }));
        expect(text(relative)).toContain("54m");
        expect(parseSettings({ activityTime: "relative" }).activityTime).toBe("relative");
        expect(parseSettings({ activityTime: "minutes" }).activityTime).toBe("dayTime");
    });

    test("an activity row draws its actor as a node beside the expand button, never inside it (w_rzfsqo8k)", () => {
        const now = Date.parse("2026-12-15T17:00:00Z");
        const html = renderToStaticMarkup(
            createElement(Timeline, {
                events: [
                    {
                        id: "a",
                        at: new Date(now - 3_600_000).toISOString(),
                        actor: "Fix the login (3f4e9da4)",
                        actorView: createElement("a", { href: "/workers?actor=x" }, "Fix the login"),
                        title: "commented",
                        detail: "The words of the comment",
                    },
                ],
                now,
                label: "Activity",
                timeZone: "UTC",
                locale: "en-GB",
            })
        );
        const button = /<button[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? "";
        expect(html).toContain('href="/workers?actor=x"');
        expect(button).toContain("data-timeline-trigger");
        expect(button).not.toContain("<a");
        // The button keeps the row's words as its name, so a screen reader still hears who did what.
        expect(button).toContain('aria-label="Fix the login (3f4e9da4) commented, ');
    });

    test("the activity's times follow one setting on an item and on the Activity page (w_nig6fpfp)", () => {
        const now = new Date(2026, 11, 15, 17, 0);
        const recent = new Date(2026, 11, 15, 16, 6).getTime();
        const morning = new Date(2026, 11, 15, 3, 0).getTime();
        const older = new Date(2026, 11, 9, 17, 48).getTime();
        expect(activityMoment(recent, "dayTime", now)).toBe("15. 12. 16:06");
        expect(activityMoment(recent, "relative", now)).toBe("54 min ago");
        // Today, but more than 12 hours back, and an older day: their day and time.
        expect(activityMoment(morning, "relative", now)).toBe("15. 12. 03:00");
        expect(activityMoment(older, "relative", now)).toBe("9. 12. 17:48");
        // The clock alone only under a day's heading; the Activity page has none, so its rows keep their day.
        expect(activityMoment(older, "time", now, true)).toBe("17:48");
        expect(activityMoment(older, "time", now)).toBe("9. 12. 17:48");
    });

    test("a drag in the tree names the moved item and where it lands by title, never by its key path (w_ay1a5sjb)", () => {
        const titles = new Map([
            ["w_aaaaaaaa>w_bbbbbbbb", "Sticky pay button"],
            ["w_aaaaaaaa", "Payment step"],
        ]);
        const words = dropWords({ item: (id) => titles.get(String(id)), place: () => 'into "Payment step"' });
        const active = {
            id: "w_aaaaaaaa>w_bbbbbbbb",
            data: { current: undefined },
            rect: { current: { initial: null, translated: null } },
        };
        expect(words.announcements.onDragStart({ active })).toBe('Picked up "Sticky pay button".');
        expect(words.announcements.onDragEnd({ active, over: null })).toBe(
            '"Sticky pay button" was dropped into "Payment step".'
        );
        const plain = dropWords({ item: () => undefined });
        expect(plain.announcements.onDragEnd({ active, over: null })).toBe("item w_aaaaaaaa>w_bbbbbbbb was dropped.");
    });

    test("'@' offers a person only a comment named, after the workers and the assignees, each once (W-10)", () => {
        expect(
            pickerNames({
                workers: ["claude-code 3f4e9da4"],
                named: { Dana: 1, alice: 3 },
                mentioned: { dana: 2, zoe: 1, owner: 4, worker: 1, "claude-code-3f4e9da4": 1 },
            })
        ).toEqual(["alice", "Dana", "zoe"]);
        expect(pickerNames({ workers: [], named: {} })).toEqual([]);
    });

    test("a session with no title reads its harness first, by the name a person says (w_82sp6l3g)", () => {
        const rows = [
            {
                sessionId: "3f4e9da4-1111-4222-8333-944445555666",
                harness: "claude-code",
                harnessLabel: "Claude Code",
                title: null,
                project: "atlas-web",
                model: null,
                lastAt: "2026-12-15T11:00:00.000Z",
                live: false,
                items: 0,
                projects: [],
            },
        ];
        const face = workerFace(rows[0].sessionId, rows);
        expect(faceWords(face)).toBe("Claude Code 3f4e9da4");
        expect(faceTooltip(face).split("\n")[0]).toBe("Claude Code");
        expect(faceTooltip(face).split("\n")[1]).toBe(`Session ${rows[0].sessionId}`);
        // No read knows it yet: the harness by its name all the same, and the label keeps the store's word (F3).
        expect(workerFace("claude-code 3f4e9da4", null).text).toBe("Claude Code 3f4e9da4");
        expect(workerFace("claude-code 3f4e9da4", null).label).toBe("claude-code 3f4e9da4");
        // A session without a title carries its first prompt: a name is its first line, cut.
        const prompt = {
            ...rows[0],
            kind: "agent" as const,
            sessionTitle: `${"Build the layer ".repeat(20)}\n\nRead your brief.`,
        };
        expect(workerFace(prompt, null)).toMatchObject({
            title: expect.stringMatching(/^Build the layer .{100,103}…$/),
        });
        expect(harnessName("codex")).toBe("Codex");
        expect(harnessName("claude")).toBe("Claude Code");
        // A word no driver claims stays the store's word.
        expect(workerFace("other-agent 3f4e9da4", null).text).toBe("other-agent 3f4e9da4");
        expect(faceTooltip(workerFace({ ...rows[0], kind: "agent", sessionTitle: "Fix the login" }, rows))).toMatch(
            /^Fix the login\nSession 3f4e9da4-.*\nClaude Code/
        );
    });

    test("the grip between the two columns reads the measured side column, else the saved width or the default", () => {
        expect(splitGripModel(null, null)).toEqual({ value: 320, min: 224, max: 320 });
        expect(splitGripModel(null, 400)).toEqual({ value: 400, min: 224, max: 400 });
        expect(splitGripModel({ aside: 320, container: 1053 }, null)).toEqual({ value: 320, min: 224, max: 629 });
        // One column: the side column measures 0 and nothing can move.
        expect(splitGripModel({ aside: 0, container: 600 }, 360)).toEqual({ value: 360, min: 224, max: 360 });
    });

    test("the grip between the two columns is in the DOM from the first paint, before any measure (V-01)", () => {
        const html = renderToStaticMarkup(
            createElement(SplitGrip, { container: null, width: { saved: 360, save: () => undefined } })
        );
        expect(html).toContain('role="separator"');
        expect(html).toContain('aria-label="Width of the side column"');
        expect(html).toContain('aria-valuenow="360"');
        expect(html).toContain("work-split-grip");
    });

    test("a reading column's grip reaches 14 px past its edge only where the parent has the room (V-16)", () => {
        expect(gripReach(300)).toBe(14);
        expect(gripReach(12)).toBe(12);
        expect(gripReach(2.6)).toBe(2);
        expect(gripReach(0)).toBe(0);
        expect(gripReach(-4)).toBe(0);
    });

    test("the dialog's column gets the window less the insets and its own padding, never under the minimum", () => {
        expect(dialogReadingMax(1440, 50)).toBe(1342);
        expect(dialogReadingMax(400, 50)).toBe(480);
    });

    test("the settings keep the widths per host, and a bad one does not take the others with it", () => {
        const kept = parseSettings({
            detailWidth: { drawer: 520, page: 1100, modal: 900 },
            detailAside: { page: 360 },
        });
        expect(kept.detailWidth).toEqual({ drawer: 520, page: 1100, modal: 900 });
        expect(kept.detailAside).toEqual({ page: 360 });
        const bad = parseSettings({ detailWidth: { drawer: 520, page: 12 }, detailAside: { modal: "wide" } });
        expect(bad.detailWidth).toEqual({ drawer: 520 });
        expect(bad.detailAside).toEqual({});
        expect(parseSettings({}).detailAside).toEqual({});
        expect(parseSettings({}).activityTime).toBe("dayTime");
    });
});

describe("the tree under an item's Children heading", () => {
    /**
     * A node by its path from the item ("epic>a>a1"), with its state and the states of what hangs below it, counted
     * as the store's rollup counts them (`total`, `open` and one count per state).
     */
    const at = ({
        path,
        title,
        state = "open",
        below = {},
        via = "parent",
    }: {
        path: string;
        title: string;
        state?: TreeNode["state"];
        below?: Partial<Record<TreeNode["state"], number>>;
        via?: TreeNode["via"];
    }): TreeNode => {
        const refs = path.split(">");
        const open = OPEN_STATES.reduce((sum, name) => sum + (below[name] ?? 0), 0);
        const total = Object.values(below).reduce((sum, n) => sum + (n ?? 0), 0);

        return {
            key: path,
            ref: refs.at(-1) ?? path,
            title,
            state,
            depth: refs.length - 1,
            above: refs.at(-2) ?? null,
            via: refs.length === 1 ? "root" : via,
            rollup: { total, open, states: below },
        };
    };
    const nodes: TreeNode[] = [
        at({ path: "epic", title: "Probe epic", below: { open: 4, done: 2, dropped: 1 } }),
        at({ path: "epic>a", title: "Alpha", below: { open: 2, done: 1 } }),
        // A closed row with an open item below it.
        at({ path: "epic>a>a1", title: "Alpha one", state: "done", below: { open: 1 } }),
        at({ path: "epic>a>a1>x", title: "Deep leaf" }),
        at({ path: "epic>a>a2", title: "Alpha two" }),
        at({ path: "epic>b", title: "Beta", state: "done" }),
        at({ path: "epic>c", title: "Gamma", below: { dropped: 1 } }),
        at({ path: "epic>c>c1", title: "Gamma one", state: "dropped" }),
    ];
    const ask = { levels: 2, closed: true, find: "", opened: {} } as const;
    /** The shown rows as lines: two spaces per level, then the ref. */
    const lines = (rows: ReturnType<typeof childTree>["rows"]): string[] =>
        rows.flatMap((row) => [`${"  ".repeat(row.level - 1)}${row.ref}`, ...lines(row.rows)]);

    test("the asked levels show open, and a row that a hand opened or folded wins over them", () => {
        expect(levelsBelow(nodes)).toBe(3);
        expect(lines(childTree(nodes, ask).rows)).toEqual(["a", "  a1", "  a2", "b", "c", "  c1"]);
        expect(lines(childTree(nodes, { ...ask, levels: 1 }).rows)).toEqual(["a", "b", "c"]);
        expect(lines(childTree(nodes, { ...ask, levels: "all" }).rows)).toEqual([
            "a",
            "  a1",
            "    x",
            "  a2",
            "b",
            "c",
            "  c1",
        ]);
        expect(lines(childTree(nodes, { ...ask, levels: 1, opened: { "epic>a": true } }).rows)).toEqual([
            "a",
            "  a1",
            "  a2",
            "b",
            "c",
        ]);
        expect(lines(childTree(nodes, { ...ask, levels: "all", opened: { "epic>a": false } }).rows)).toEqual([
            "a",
            "b",
            "c",
            "  c1",
        ]);
    });

    test("a folded row still says how many rows hang under it and how far they are", () => {
        const [alpha, beta] = childTree(nodes, { ...ask, levels: 1 }).rows;
        expect({ below: alpha.below, open: alpha.open, rows: alpha.rows.length }).toEqual({
            below: 2,
            open: false,
            rows: 0,
        });
        expect(alpha.progress).toEqual({ closed: 1, done: 1, total: 3, share: 1 / 3 });
        expect({ below: beta.below, progress: beta.progress }).toEqual({ below: 0, progress: null });
    });

    test("Open only takes the closed rows out, but a closed row stays while something open hangs below it", () => {
        const tree = childTree(nodes, { ...ask, levels: "all", closed: false });
        expect(lines(tree.rows)).toEqual(["a", "  a1", "    x", "  a2", "c"]);
        expect(tree.hiddenClosed).toBe(2);
        // Gamma lost its only row, so it has nothing to open.
        expect(tree.rows.at(-1)).toMatchObject({ ref: "c", below: 0, open: false });
    });

    test("a find keeps the found rows of every level with the rows above them, and marks those as the way only", () => {
        const deep = childTree(nodes, { ...ask, levels: 1, find: " deep " });
        expect(lines(deep.rows)).toEqual(["a", "  a1", "    x"]);
        expect(deep.found).toBe(1);
        expect(deep.rows[0].path).toBe(true);
        expect(deep.rows[0].rows[0].rows[0].path).toBe(false);
        // Every word must be there, in the title or the ref, in any case.
        expect(lines(childTree(nodes, { ...ask, find: "ALPHA a2" }).rows)).toEqual(["a", "  a2"]);
        const none = childTree(nodes, { ...ask, find: "nothing" });
        expect({ rows: none.rows, found: none.found }).toEqual({ rows: [], found: 0 });
        expect(childTree(nodes, ask).found).toBeNull();
    });

    test("the level choices follow the depth of the tree, and a saved number that reaches the last level is All", () => {
        expect(levelChoices(1)).toEqual([]);
        expect(levelChoices(2)).toEqual([1, "all"]);
        expect(levelChoices(3)).toEqual([1, 2, "all"]);
        expect(levelChoices(6)).toEqual([1, 2, 3, "all"]);
        expect(levelChoice(2, 3)).toBe(2);
        expect(levelChoice(2, 2)).toBe("all");
        expect(levelChoice("all", 5)).toBe("all");
        expect(parseSettings({}).detailChildren).toEqual({ levels: 2, closed: true });
        expect(parseSettings({ detailChildren: { levels: 9, closed: false } }).detailChildren).toEqual({
            levels: 2,
            closed: false,
        });
        expect(parseSettings({ detailChildren: { levels: "all" } }).detailChildren.levels).toBe("all");
    });

    test("the line beside the bar names the levels its count covers, and what closed means", () => {
        expect(belowWords({ closed: 7, done: 7, total: 46, share: 7 / 46 }, 3)).toBe("46 items in 3 levels · 7 done");
        expect(belowWords({ closed: 7, done: 5, total: 8, share: 7 / 8 }, 1)).toBe(
            "8 items in 1 level · 7 closed (2 dropped)"
        );
        expect(belowWords({ closed: 0, done: 0, total: 1, share: 0 }, undefined)).toBe(
            "1 item in all levels · none closed"
        );
    });

    test("a move reads the siblings of one row in the store's order, without the slots of a handoff", () => {
        // The store lists the slots of a row before its children.
        const withSlot = [
            ...nodes.slice(0, 2),
            at({ path: "epic>a>t1", title: "A task in a slot", via: "member" }),
            ...nodes.slice(2),
        ];
        expect(siblingRefs(withSlot, "a")).toEqual(["a1", "a2"]);
        expect(siblingRefs(withSlot, "epic")).toEqual(["a", "b", "c"]);
        expect(childTree(withSlot, { ...ask }).rows[0].rows.map((row) => [row.ref, row.member])).toEqual([
            ["t1", true],
            ["a1", false],
            ["a2", false],
        ]);
    });
});

describe("the find of the Children block in the address", () => {
    test("it belongs to one item: Back to that item finds it, another item starts clean, and empty words leave", () => {
        const kept = withChildFind({ item: "w_parent", view: "list" }, "w_parent", "beds");
        expect(kept).toEqual({ item: "w_parent", view: "list", childFind: "beds", childFindOf: "w_parent" });
        expect(childFindOf(kept, "w_parent")).toBe("beds");
        expect(childFindOf(kept, "w_child")).toBe("");
        // The router reads a find of digits only back as a number.
        expect(childFindOf({ childFind: 12, childFindOf: "w_parent" }, "w_parent")).toBe("12");
        expect(withChildFind(kept, "w_parent", "")).toEqual({ item: "w_parent", view: "list" });
    });
});

describe("what the Children block says and draws while its reads differ", () => {
    const node = (ref: string, via: "parent" | "member" = "parent") => ({ ref, depth: 1, via });

    test("an outline of before a row came or left is not drawn", () => {
        const nodes = [node("a")];
        const read = { nodes, truncated: false, members: undefined };
        expect(outlineMatches({ ...read, children: [{ ref: "a" }] })).toBe(true);
        expect(outlineMatches({ ...read, children: [{ ref: "b" }] })).toBe(false);
        expect(outlineMatches({ ...read, children: [{ ref: "a" }, { ref: "b" }] })).toBe(false);
        expect(outlineMatches({ ...read, truncated: true, children: [{ ref: "a" }, { ref: "b" }] })).toBe(true);
        expect(outlineMatches({ ...read, nodes: [node("a"), node("m", "member")], children: [{ ref: "a" }] })).toBe(
            true
        );
        expect(outlineMatches({ ...read, nodes: [node("m", "member")], children: [], members: [] })).toBe(false);
    });

    test("an item with nothing below it shows no cached outline and no cached error", () => {
        const query = { data: "tree", error: new Error("read failed") };
        expect(liveOutline(true, query)).toEqual(query);
        expect(liveOutline(false, query)).toEqual({ data: undefined, error: null });
    });

    test("a find says that it left the closed items out, and a cut read claims nothing about the rest", () => {
        const reach = { read: true, partial: false, openOnly: true };
        expect(findScope(reach)).toBe(", closed items left out");
        expect(noMatchWords("Archive ", reach)).toBe('No title or ref of an open item below it has "Archive".');
        expect(noMatchWords("Archive", { ...reach, partial: true })).toBe(
            'No title or ref of the open items in the part of the tree read here has "Archive".'
        );
        expect(allClosedWords(false)).toBe("Every item below it is closed.");
        expect(allClosedWords(true)).toBe("Every item read here is closed. The tree is not fully read.");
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

    test("the control's own read never answers for another view, or it would turn itself off and on without end", () => {
        const client = new QueryClient();
        const own = workKeys.method("outline", { project: "atlas", root: "DEMO-1", depth: 1, closed: true });
        const show = (queryKey: typeof own, blockedBy: number) => {
            client.setQueryData(queryKey, { nodes: [{ ref: "DEMO-1", blockedBy }] });
            return new QueryObserver(client, { queryKey, staleTime: Number.POSITIVE_INFINITY }).subscribe(() => {});
        };

        const closeOwn = show(own, 2);
        expect(loadedBlockedBy(client, "DEMO-1", own)).toBeUndefined();

        const closeGrid = show(workKeys.method("outline", { project: "atlas" }), 1);
        expect(loadedBlockedBy(client, "DEMO-1", own)).toBe(1);

        closeGrid();
        closeOwn();
        client.clear();
    });
});

describe("a save over what changed since", () => {
    /** An item at `rev`, whose later changes touched `fields`: a write that names another revision is refused. */
    function item(rev: number, fields: string[]) {
        const tried: (number | undefined)[] = [];
        const write = async (ifRev: number | undefined): Promise<string> => {
            tried.push(ifRev);

            if (ifRev !== undefined && ifRev !== rev) {
                throw new WorkCallError("edit", [
                    { code: "REV_CONFLICT", severity: "error", message: "newer", data: { rev, fields } },
                ]);
            }

            return "saved";
        };
        return { tried, write };
    }

    test("a file or a severity that came in the meantime is no conflict with the words", async () => {
        const { tried, write } = item(7, ["pointers", "severity"]);
        expect(await saveOver(["body"], 5, write)).toBe("saved");
        expect(tried).toEqual([5, 7]);
    });

    test("an item that keeps changing ends in the conflict, after five tries", async () => {
        const tried: number[] = [];
        const write = async (ifRev: number | undefined): Promise<string> => {
            tried.push(ifRev ?? 0);
            const data = { rev: (ifRev ?? 0) + 1, fields: ["severity"] };
            // A save that never gives up ends here, so the test fails instead of hanging.
            const code = tried.length > 20 ? "ENDLESS" : "REV_CONFLICT";
            throw new WorkCallError("edit", [{ code, severity: "error", message: "newer", data }]);
        };

        await expect(saveOver(["body"], 5, write)).rejects.toThrow("newer");
        expect(tried).toEqual([5, 6, 7, 8, 9]);
    });

    test("another version of the same words still is, and so is a change that names no field", async () => {
        for (const fields of [["severity", "body"], []]) {
            const { tried, write } = item(7, fields);
            await expect(saveOver(["body"], 5, write)).rejects.toThrow("newer");
            expect(tried).toEqual([5]);
        }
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

describe("the kept tracker copy", () => {
    async function readsAfterTwoOpens(mode: "click" | "open"): Promise<number> {
        const client = new QueryClient();
        let reads = 0;
        const open = async () => {
            const observer = new QueryObserver(client, {
                ...outsideCopyQuery("w_atlas01", mode),
                queryFn: async () => ++reads,
            });
            const close = observer.subscribe(() => {});
            await Bun.sleep(0);
            close();
        };

        await open();
        await open();
        client.clear();
        return reads;
    }

    test("is read again at each open only when the setting says open", async () => {
        expect(await readsAfterTwoOpens("open")).toBe(2);
        expect(await readsAfterTwoOpens("click")).toBe(1);
    });
});
