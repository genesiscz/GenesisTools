import { describe, expect, test } from "bun:test";
import { verbConfirm, verbEffect, verbHeading } from "@app/work/ui/components/verb-words";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import {
    boardGroupOf,
    boardTracks,
    buildBoard,
    changedNothing,
    columnCount,
    columnIds,
    estimateOf,
    isLaneFolded,
    NO_VALUE,
    progressOf,
    rankForSlot,
    stateVerbFor,
    storeSlot,
    visibleRefs,
    withRank,
} from "./board-model";
import { fieldMoveWords, noWayWords, refusedMoveWords, unchangedMoveWords } from "./refusal-words";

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

function outline(nodes: OutlineNode[]): OutlineResult {
    return { project: "demo", nodes, truncated: false };
}

// An epic with a feature and two tasks under the feature, a loose task, and the second task again as a member of a
// handoff, as the store's outline lists it.
const epic = node("w_epic", { type: "epic", children: 2 });
const feature = node("w_feat", {
    type: "feature",
    above: "w_epic",
    via: "parent",
    depth: 1,
    key: "w_epic>w_feat",
    children: 2,
    rank: "b",
});
const first = node("w_one", { above: "w_feat", via: "parent", depth: 2, rank: "c", state: "active", worker: "alice" });
const second = node("w_two", { above: "w_feat", via: "parent", depth: 2, rank: "a" });
const loose = node("w_loose", { above: "w_epic", via: "parent", depth: 1, rank: "d", severity: "high" });
const handoff = node("w_hand", { type: "handoff", above: "w_epic", via: "parent", depth: 1, children: 1, rank: "e" });
const member = node("w_two", { above: "w_hand", via: "member", depth: 2, rank: "a" });
const sample = outline([epic, feature, first, second, loose, handoff, member]);

describe("the lanes of the board", () => {
    test("a rail and an empty column stay narrow, so seven columns share the pane", () => {
        const tracks = boardTracks([
            { folded: false, empty: false },
            { folded: false, empty: true },
            { folded: true, empty: false },
        ]);

        expect(tracks).toBe("minmax(var(--board-lane-min, 150px), 1fr) 8px 168px 8px 40px");
    });

    test("the setting folds a column until the reader opens it in this visit", () => {
        expect(isLaneFolded("dropped", ["dropped"], new Map())).toBe(true);
        expect(isLaneFolded("dropped", ["dropped"], new Map([["dropped", false]]))).toBe(false);
        expect(isLaneFolded("done", ["dropped"], new Map([["done", true]]))).toBe(true);
    });

    test("the refs on screen run column by column and skip a folded one", () => {
        const board = buildBoard(sample, { group: "state", lanes: "none", root: "w_epic" });
        const shown = visibleRefs(board.columns, (id) => id === "active");

        expect(shown).not.toContain("w_one");
        expect(shown).toContain("w_two");
        expect(visibleRefs(board.columns, () => false)).toContain("w_one");
    });

    test("with swimlanes the refs run band by band inside a column, as the board paints them", () => {
        const board = buildBoard(sample, { group: "state", lanes: "parent", root: "w_epic" });
        const bands = [...(board.bands ?? [])].reverse();
        const painted = board.columns.flatMap((column) =>
            bands.flatMap((band) => column.cards.filter((card) => card.band === band.id).map((card) => card.node.ref))
        );

        expect(bands.length).toBeGreaterThan(1);
        expect(visibleRefs(board.columns, () => false, bands)).toEqual(painted);
        expect(visibleRefs(board.columns, () => false, bands)).not.toEqual(visibleRefs(board.columns, () => false));
    });
});

describe("buildBoard", () => {
    test("puts every matching item once in its state column, in rank order, without the root", () => {
        const board = buildBoard(sample, { group: "state", lanes: "none", root: "w_epic" });
        expect(board.columns.map((column) => column.id)).toEqual([
            "spotted",
            "open",
            "active",
            "done",
            "dropped",
            "reopened",
        ]);
        expect(board.columns[1].cards.map((card) => card.node.ref)).toEqual(["w_two", "w_feat", "w_loose", "w_hand"]);
        expect(board.columns[2].cards.map((card) => card.node.ref)).toEqual(["w_one"]);
        expect(board.count).toBe(5);
        expect(board.bands).toBeNull();
    });

    test("gives each card the titles above it, without the root", () => {
        const board = buildBoard(sample, { group: "state", lanes: "none", root: "w_epic" });
        const active = board.columns[2].cards[0];
        expect(active.path.map((step) => step.title)).toEqual(["Title w_feat"]);
        const all = buildBoard(sample, { group: "state", lanes: "none" });
        expect(all.columns[2].cards[0].path.map((step) => step.title)).toEqual(["Title w_epic", "Title w_feat"]);
    });

    test("bands by top-level parent; an item under nothing goes to the last band", () => {
        const board = buildBoard(sample, { group: "state", lanes: "parent", root: "w_epic" });
        expect(board.bands?.map((band) => band.id)).toEqual(["w_feat", "w_hand", NO_VALUE]);
        const bandOf = Object.fromEntries(
            board.columns.flatMap((column) => column.cards).map((card) => [card.node.ref, card.band])
        );
        expect(bandOf).toEqual({
            w_feat: "w_feat",
            w_one: "w_feat",
            w_two: "w_feat",
            w_loose: NO_VALUE,
            w_hand: "w_hand",
        });
    });

    test("leaves out a node that is only on the path to a match", () => {
        const board = buildBoard(
            outline([
                { ...epic, match: false },
                { ...loose, above: "w_epic" },
            ]),
            { group: "state", lanes: "none" }
        );
        expect(board.count).toBe(1);
        expect(board.columns[1].cards[0].path.map((step) => step.title)).toEqual(["Title w_epic"]);
    });

    test("groups by severity with the column of no severity last", () => {
        const board = buildBoard(sample, { group: "severity", lanes: "none", root: "w_epic" });
        expect(board.columns.map((column) => column.id)).toEqual(["critical", "high", "medium", "low", NO_VALUE]);
        expect(board.columns[1].cards.map((card) => card.node.ref)).toEqual(["w_loose"]);
    });

    test("groups by type with only the types present", () => {
        const board = buildBoard(sample, { group: "type", lanes: "none", root: "w_epic" });
        expect(board.columns.map((column) => column.id)).toEqual(["handoff", "feature", "task"]);
    });
});

describe("columnIds", () => {
    test("a state the lists do not know gets its own column after the known ones", () => {
        expect(columnIds("state", new Set(["open", "waiting"]))).toEqual([
            "spotted",
            "open",
            "active",
            "done",
            "dropped",
            "reopened",
            "waiting",
        ]);
    });

    test("the fixed column shows only while an item waits for the owner", () => {
        expect(columnIds("state", new Set(["open"]))).not.toContain("fixed");
        expect(columnIds("state", new Set(["fixed"])).slice(2, 5)).toEqual(["active", "fixed", "done"]);
    });

    test("workers sort by name and nobody comes last", () => {
        expect(columnIds("worker", new Set(["bob", NO_VALUE, "alice"]))).toEqual(["alice", "bob", NO_VALUE]);
    });
});

describe("stateVerbFor", () => {
    test("names the store's verb by the target column", () => {
        expect(stateVerbFor("spotted", "open")).toBe("accept");
        expect(stateVerbFor("open", "active")).toBe("claim");
        expect(stateVerbFor("active", "open")).toBe("release");
        expect(stateVerbFor("open", "done")).toBe("finish");
        expect(stateVerbFor("active", "dropped")).toBe("drop");
        expect(stateVerbFor("done", "reopened")).toBe("reopen");
        expect(stateVerbFor("reopened", "open")).toBe("accept");
        expect(stateVerbFor("open", "spotted")).toBeNull();
        expect(stateVerbFor("fixed", "done")).toBe("confirm");
        expect(stateVerbFor("fixed", "reopened")).toBe("reopen");
        expect(stateVerbFor("active", "fixed")).toBeNull();
    });

    test("reads the group of the URL, with the state board for the list's parent heads", () => {
        expect(boardGroupOf(undefined)).toBe("state");
        expect(boardGroupOf("parent")).toBe("state");
        expect(boardGroupOf("worker")).toBe("worker");
    });
});

describe("the place of a drop", () => {
    test("is after the card above and before the card below", () => {
        expect(storeSlot(first, second)).toEqual({ after: "w_one", before: "w_two" });
        expect(storeSlot(undefined, second)).toEqual({ before: "w_two" });
    });

    test("ranks between the neighbours, and shows it in the outline", () => {
        const rank = rankForSlot(node("x", { rank: "00000100" }), node("y", { rank: "00000200" }));
        expect(rank).toBeDefined();
        expect(rank !== undefined && rank > "00000100" && rank < "00000200").toBe(true);
        expect(rankForSlot(node("x", { rank: "b" }), node("y", { rank: "a" }))).toBeUndefined();
        expect(rankForSlot(node("x"), undefined)).toBeUndefined();
        const moved = withRank(sample, "w_two", "zz");
        expect(moved.nodes.filter((each) => each.ref === "w_two").map((each) => each.rank)).toEqual(["zz", "zz"]);
    });
});

describe("changedNothing", () => {
    test("reads the no-op of a dry run and the empty receipt of a write", () => {
        expect(changedNothing({ data: { items: [], changes: [], noop: true } })).toBe(true);
        expect(changedNothing({ data: { items: [], changes: [] }, receipt: { changes: [] } })).toBe(true);
        expect(changedNothing({ data: { items: [], changes: [4] }, receipt: { changes: [4] } })).toBe(false);
        expect(changedNothing({ data: { items: [], changes: [{ seq: -1 }], noop: false } })).toBe(false);
        // A handoff member's release writes to the old store only.
        const legacy = [{ action: "unclaim", ok: true }];
        expect(changedNothing({ data: { items: [], changes: [], legacy }, receipt: { changes: [] } })).toBe(false);
    });
});

describe("card facts", () => {
    test("progress counts what is closed below an item", () => {
        expect(progressOf(node("x", { rollup: { total: 3, open: 2, states: { open: 2, done: 1 } } }))).toEqual({
            closed: 1,
            total: 3,
        });
        expect(progressOf(node("x"))).toBeNull();
    });
});

describe("containers and column words", () => {
    test("hideContainers leaves out epics, features and handoffs, counts them, and keeps them in the paths", () => {
        const board = buildBoard(sample, { group: "state", lanes: "parent", hideContainers: true });
        const refs = board.columns.flatMap((column) => column.cards.map((card) => card.node.ref));
        expect(refs.sort()).toEqual(["w_loose", "w_one", "w_two"]);
        expect(board.hidden).toBe(3);
        const one = board.columns.flatMap((column) => column.cards).find((card) => card.node.ref === "w_one");
        expect(one?.path.map((step) => step.title)).toEqual(["Title w_epic", "Title w_feat"]);
        expect(board.bands?.map((band) => band.id)).toEqual(["w_epic"]);
        expect(board.hiddenIn.get("open")).toBe(3);
        expect(buildBoard(sample, { group: "state", lanes: "none" }).hidden).toBe(0);
    });

    test("a feature with nothing under it is work: it stands in its lane, so the lane counts what the list counts", () => {
        const lone = node("w_lone", { type: "feature", state: "active" });
        const board = buildBoard(outline([...sample.nodes, lone]), {
            group: "state",
            lanes: "none",
            hideContainers: true,
        });
        const active = board.columns.find((column) => column.id === "active");
        expect(active?.cards.map((card) => card.node.ref).sort()).toEqual(["w_lone", "w_one"]);
        expect(board.hidden).toBe(3);
    });

    test("estimateOf sums the cards' own estimates; columnCount names the limit, the hours and the hidden", () => {
        const cards = [node("a", { estimate: 1.5 }), node("b"), node("c", { estimate: 2 })].map((n) => ({
            node: n,
            path: [],
            band: NO_VALUE,
        }));
        expect(estimateOf(cards)).toBe(3.5);
        expect(columnCount({ cards: 3, hours: 3.5 })).toBe("3 · 3.5 h");
        expect(columnCount({ cards: 5, hours: 0, limit: 4 })).toBe("5/4");
        expect(columnCount({ cards: 0, hours: 0, hiddenClosed: 7 })).toBe("0 · 7 hidden");
        expect(columnCount({ cards: 2, hours: 0, hiddenClosed: 0 })).toBe("2");
    });
});

describe("swimlanes by a field and the due columns", () => {
    test("lanes by severity order the severities and put the items without one last", () => {
        const board = buildBoard(
            outline([node("w_a", { severity: "low" }), node("w_b"), node("w_c", { severity: "critical" })]),
            { group: "state", lanes: "severity" }
        );

        expect(board.bands?.map((band) => band.label)).toEqual(["critical", "low", "Not judged"]);
    });

    test("lanes by tag use the first tag without case", () => {
        const board = buildBoard(outline([node("w_a", { tags: ["UI", "q1"] }), node("w_b")]), {
            group: "state",
            lanes: "tag",
        });

        expect(board.bands?.map((band) => band.id)).toEqual(["ui", NO_VALUE]);
    });

    test("the due group reads the url's due grouping", () => {
        expect(boardGroupOf("due")).toBe("due");
        const board = buildBoard(outline([node("w_a", { due: "2000-01-01" }), node("w_b")]), {
            group: "due",
            lanes: "none",
        });

        expect(board.columns.map((column) => column.id)).toEqual(["overdue", NO_VALUE]);
    });
});

describe("refusal words (V-11)", () => {
    const title = "Postcode lookup returns the wrong street";
    const plain = (lines: string[]) => {
        const text = lines.join(" ");
        expect(text).toContain(`"${title}"`);
        expect(text).not.toMatch(/\bverb\b|\bstore\b|w_[a-z0-9]{8}/);
        return text;
    };

    test("a drop on a column no action leads into says why and what to do instead", () => {
        expect(plain(noWayWords(title, "spotted"))).toContain("cannot go back to Spotted");
        expect(plain(noWayWords(title, "fixed"))).toContain("drag it to Done");
    });

    test("the store's refusals read as the board's own words", () => {
        const reopen = {
            ref: "w_vjvm1xvq",
            title,
            from: "open",
            to: "reopened",
            said: ["w_vjvm1xvq is open; only a done, dropped or fixed item reopens."],
        };
        expect(plain(refusedMoveWords(reopen))).toContain("nothing to reopen");
        const claim = {
            ref: "w_vjvm1xvq",
            title,
            from: "done",
            to: "active",
            said: ["w_vjvm1xvq is done; only an open or reopened item is claimed."],
        };
        expect(plain(refusedMoveWords(claim))).toContain("Drag it to Reopened first");
    });

    test("an unknown refusal keeps the reason and names the item by its title", () => {
        const text = plain(
            refusedMoveWords({
                ref: "w_vjvm1xvq",
                title,
                from: "open",
                to: "done",
                said: ["Finish of w_vjvm1xvq needs the owner."],
            })
        );
        expect(text).toContain("Open it and click Finish");
    });

    test("a give-back that changed nothing names who holds the claim", () => {
        const base = { ref: "w_vjvm1xvq", title, from: "active", to: "open", said: [] };
        expect(plain(unchangedMoveWords(base))).toContain("Nobody has claimed");
        expect(plain(unchangedMoveWords({ ...base, claimedBy: "Alice" }))).toContain("claimed by Alice");
    });

    test("a field the board cannot write by a drop says where to change it", () => {
        expect(plain(fieldMoveWords(title, "worker"))).toContain("Give it to a session");
        expect(plain(fieldMoveWords(title, "due"))).toContain("set its due day");
    });
});

describe("the words of a verb dialog (Y-10)", () => {
    test("one item is named by its title, in the singular", () => {
        expect(verbHeading("Drop", 1, "Payment step")).toBe('Drop "Payment step"');
        expect(verbEffect("drop", 1)).toBe("Nobody will do it. The reason goes into its log.");
    });

    test("several items are counted, in the plural", () => {
        expect(verbHeading("Drop", 3, undefined)).toBe("Drop 3 items");
        // The button that runs it reads the same in the bulk bar, on the board and in triage (Z-05).
        expect([verbConfirm("Drop", 1), verbConfirm("Drop", 3)]).toEqual(["Drop item", "Drop 3 items"]);
        expect(verbEffect("drop", 3)).toBe("Nobody will do them. The reason goes into the log of each item.");
    });

    test("one item whose title is not known is counted", () => {
        expect(verbHeading("Finish", 1, undefined)).toBe("Finish 1 item");
    });
});
