import { describe, expect, test } from "bun:test";
import {
    csvSummary,
    itemLink,
    markdownLink,
    markdownList,
    rowsAsCsv,
    type ShareNode,
    standupText,
    viewLink,
} from "@app/work/ui/features/share/share";

function node(ref: string, extra: Partial<ShareNode> = {}): ShareNode {
    return {
        ref,
        title: `Title ${ref}`,
        type: "task",
        state: "open",
        project: "atlas-web",
        tags: [],
        match: true,
        blockedBy: 0,
        ready: false,
        createdTs: "2026-12-01T10:00:00Z",
        updatedTs: "2026-12-01T10:00:00Z",
        stateSinceTs: "2026-12-01T10:00:00Z",
        ...extra,
    };
}

describe("links", () => {
    test("an item link keeps the view and replaces the open item", () => {
        expect(itemLink("http://localhost:3078/p/atlas-web?view=list&item=w_old#log-3", "w_new")).toBe(
            "http://localhost:3078/p/atlas-web?view=list&item=w_new"
        );
    });

    test("an item link from a page without a view goes to the item's project", () => {
        expect(itemLink("http://localhost:3078/settings?x=1", "w_a", "infra")).toBe(
            "http://localhost:3078/p/infra?item=w_a"
        );
        expect(itemLink("http://localhost:3078/", "w_a")).toBe("http://localhost:3078/item/w_a");
    });

    test("a view link drops the open item", () => {
        expect(viewLink("http://localhost:3078/all?tag=perf&item=w_a")).toBe("http://localhost:3078/all?tag=perf");
    });

    test("a markdown link escapes brackets of the title", () => {
        expect(markdownLink("w_a", "Fix [beta] flag", "http://x/")).toBe("[w_a Fix \\[beta\\] flag](http://x/)");
    });
});

describe("exports", () => {
    const rows = [
        node("w_p", { type: "project", match: true }),
        node("w_a", { state: "active", severity: "high", blockedBy: 2 }),
        node("w_b", { match: false }),
        node("w_c", { title: 'Say "hi", then go', tags: ["ui", "perf"], ready: true }),
    ];

    test("the markdown list holds the matches with their facts, never a project head", () => {
        expect(markdownList(rows, (row) => `http://x/${row.ref}`).split("\n")).toEqual([
            "- [w_a Title w_a](http://x/w_a) (Active, high, blocked by 2)",
            '- [w_c Say "hi", then go](http://x/w_c) (Open)',
        ]);
    });

    test("CSV quotes a cell with a comma or a quote, skips an unknown column and always holds the title", () => {
        expect(rowsAsCsv(rows, ["ref", "state", "nope", "tags"]).split("\r\n")).toEqual([
            "Ref,Title,State,Tags",
            "w_a,Title w_a,Active,",
            'w_c,"Say ""hi"", then go",Open,"ui, perf"',
        ]);
        expect(rowsAsCsv(rows, ["state"]).split("\r\n")[0]).toBe("Title,State");
    });

    test("CSV shows a title that reads as a formula as text", () => {
        const formula = node("w_f", { title: '=HYPERLINK("http://x","go")' });
        expect(rowsAsCsv([formula], ["title"]).split("\r\n")[1]).toBe(`"'=HYPERLINK(""http://x"",""go"")"`);
    });

    test("CSV writes the columns the list shows, in its order and with its words", () => {
        const row = node("w_d", {
            severity: "high",
            worker: "web ?",
            assignee: "alice@example.com",
            waiting: { who: "bob", what: "review", since: "2026-12-05T09:00:00Z" },
            hours: { estimate: 8, spent: 3 },
            via: "parent",
            above: "w_epic",
            rollup: { total: 29, open: 24, states: {} },
            closedTs: "2026-12-09T10:00:00Z",
        });
        const columns = [
            "title",
            "assignee",
            "waiting",
            "hours",
            "parent",
            "progress",
            "closed",
            "waitingSince",
            "snoozedUntil",
            "severity",
            "worker",
        ];
        const [head, line] = rowsAsCsv([row], columns, { titles: new Map([["w_epic", "Checkout redesign"]]) }).split(
            "\r\n"
        );

        expect(head).toBe(
            "Title,Assignee,Waiting for,Hours (h),Parent,Progress,Closed on,Waiting since,Snoozed until,Severity,Worker"
        );
        expect(line).toBe(
            "Title w_d,alice@example.com,bob: a review,3/8,Checkout redesign,5/29,2026-12-09T10:00:00Z,2026-12-05T09:00:00Z,,High,Owner · web"
        );
        expect(csvSummary(1, columns)).toBe("1 row and 11 columns");
    });

    test("the standup puts each row in its section and says nothing for an empty one", () => {
        const text = standupText(
            [
                ...rows,
                node("w_d", { state: "done", stateSinceTs: "2026-12-08T16:00:00Z" }),
                node("w_e", { state: "done", stateSinceTs: "2026-11-01T16:00:00Z" }),
            ],
            new Date(2026, 11, 9, 9, 0)
        );
        expect(text).toContain("Done since 2026-12-08:\n- w_d Title w_d\n\nActive:");
        expect(text).not.toContain("w_e");
        expect(text).toContain("Waits for the owner:\n- nothing");
        expect(text).toContain("Blocked:\n- w_a Title w_a");
        expect(text).toContain('Ready to start:\n- w_c Say "hi", then go');
    });
});

describe("round fixes of the share rules", () => {
    test("a link for an item of another project goes to that project", () => {
        expect(itemLink("http://localhost:3078/p/atlas-web?view=list", "w_a", "infra")).toBe(
            "http://localhost:3078/p/infra?item=w_a"
        );
    });

    test("a malformed project part of the page does not throw", () => {
        expect(itemLink("http://localhost:3078/p/100%?view=list", "w_a")).toBe(
            "http://localhost:3078/p/100%?view=list&item=w_a"
        );
    });

    test("a Sunday standup reaches back to Friday", () => {
        expect(standupText([], new Date(2026, 11, 20, 9))).toContain("Done since 2026-12-18");
    });
});
