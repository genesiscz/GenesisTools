import { describe, expect, test } from "bun:test";
import { renamePreview, restoreCalls, taggedItems, visibleTags } from "@app/work/ui/features/tags/tags-model";
import type { TagRow } from "@genesiscz/utils/work/tags";

function row(name: string, extra: Partial<TagRow> = {}): TagRow {
    return { name, saved: false, scope: "", usages: 1, open: 1, variants: [], projects: ["infra"], ...extra };
}

describe("tag page model", () => {
    test("saved tags come first, then by usages; the filter reads other spellings too", () => {
        const rows = [
            row("ci", { usages: 9 }),
            row("perf", { usages: 3, variants: ["Perf"] }),
            row("ui", { saved: true }),
        ];
        expect(visibleTags(rows, "all", "").map((one) => one.name)).toEqual(["ui", "ci", "perf"]);
        expect(visibleTags(rows, "adhoc", "PERF").map((one) => one.name)).toEqual(["perf"]);
        expect(visibleTags(rows, "saved", "").map((one) => one.name)).toEqual(["ui"]);
    });

    test("the preview names a merge, a rename and a new spelling", () => {
        expect(renamePreview("tech-debt", "techdebt", { items: 4, merged: true })).toBe(
            'Merges "tech-debt" into the existing tag "techdebt": 4 items change.'
        );
        expect(renamePreview("perf", "speed", { items: 1, merged: false })).toBe(
            'Renames "perf" to "speed" on 1 item.'
        );
        expect(renamePreview("Perf", "perf", { items: 2, merged: false })).toBe(
            '2 items change to the spelling "perf".'
        );
    });

    test("an undo puts back each item's own tags, one batch per project", () => {
        const before = taggedItems(
            [
                { ref: "w_a", project: "infra", tags: ["Perf", "ui"], match: true, type: "task" },
                { ref: "w_b", project: "infra", tags: ["ci"], match: true, type: "task" },
                { ref: "w_c", project: "atlas-web", tags: ["perf"], match: true, type: "bug" },
                { ref: "w_d", project: "atlas-web", tags: ["perf"], match: false, type: "epic" },
            ],
            "perf"
        );
        const unchanged = new Map(before.map((item) => [item.ref, item.tags]));
        expect(restoreCalls(before, unchanged, ["perf"], null).groups).toEqual([
            ["infra", [{ method: "edit", params: { ref: "w_a", tags: ["Perf", "ui"] } }]],
            ["atlas-web", [{ method: "edit", params: { ref: "w_c", tags: ["perf"] } }]],
        ]);
    });

    test("an undo of a rename keeps the tags added and removed since", () => {
        const before = [{ ref: "w_a", project: "infra", tags: ["Perf", "ui", "old"] }];
        const now = new Map([["w_a", ["speed", "ui", "urgent"]]]);

        expect(restoreCalls(before, now, ["perf", "speed"], "speed").groups).toEqual([
            ["infra", [{ method: "edit", params: { ref: "w_a", tags: ["Perf", "ui", "urgent"] } }]],
        ]);
    });

    test("an undo of a rename leaves an item whose new tag was taken off or respelled since", () => {
        const before = [
            { ref: "w_a", project: "infra", tags: ["perf"] },
            { ref: "w_b", project: "infra", tags: ["perf"] },
        ];
        const now = new Map([
            ["w_a", ["ui"]],
            ["w_b", ["speed"]],
        ]);

        expect(restoreCalls(before, now, ["perf", "speed"], "speed")).toEqual({
            groups: [["infra", [{ method: "edit", params: { ref: "w_b", tags: ["perf"] } }]]],
            kept: 1,
        });
        // A spelling change counts when the rename was one: "Perf" back to "perf" leaves a later "PERF".
        const respelled = [{ ref: "w_a", project: "infra", tags: ["perf"] }];
        expect(restoreCalls(respelled, new Map([["w_a", ["PERF"]]]), ["perf", "Perf"], "Perf").kept).toBe(1);
    });
});
