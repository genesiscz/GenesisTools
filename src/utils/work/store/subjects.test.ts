import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { ChangeKind } from "../model/change";
import { setWatch } from "../watch";
import { applyChange } from "./apply";
import { openWorkDb } from "./db";
import { createWorkFeed, type WorkChange } from "./feed";
import { SUBJECTS_OF_KIND, subjectsOfChanges } from "./subjects";

const actor = {
    kind: "owner",
    harness: "cli",
    session: null,
    agentId: null,
    surface: "web",
    project: "Harbor",
    repoRoot: null,
    branch: null,
    commitSha: null,
} as const;

function store() {
    const path = join(makeTempDir("work-subjects-"), "work.db");
    const db = openWorkDb(path);
    let tick = 0;
    const change = (item: string, kind: ChangeKind, payload: unknown) =>
        applyChange(db, {
            v: 1,
            item: item as never,
            actor: actor as never,
            ts: new Date(Date.UTC(2026, 11, 20, 9, 0, tick++)).toISOString(),
            origin: { via: "local" },
            kind,
            payload,
        });
    const make = (id: string, project: string) =>
        change(id, "created", { title: id, project, type: "task", state: "open", tags: [], fields: {} });

    return { path, db, change, make };
}

describe("subjects of the journal", () => {
    test("each kind of change names the subjects of the item's project", () => {
        const { db, make } = store();
        make("w_harbor", "Harbor");

        for (const kind of Object.keys(SUBJECTS_OF_KIND) as ChangeKind[]) {
            expect(subjectsOfChanges(db, [{ item: "w_harbor", kind }])).toEqual(
                SUBJECTS_OF_KIND[kind].map((name) => `${name}:Harbor` as const)
            );
        }

        expect(subjectsOfChanges(db, [{ item: "w_gone", kind: "commented" }])).toEqual(["comments"]);
    });

    test("a change names the projects of every item above it, also through a handoff and a loop", () => {
        const { db, change, make } = store();
        make("w_top", "X");
        make("w_mid", "Y");
        make("w_leaf", "Y");
        make("w_handoff", "Z");
        change("w_mid", "linked", { kind: "parent", to: "w_top" });
        change("w_leaf", "linked", { kind: "parent", to: "w_mid" });
        change("w_handoff", "linked", { kind: "member", to: "w_leaf", slot: "T1" });

        expect(subjectsOfChanges(db, [{ item: "w_leaf", kind: "edited" }]).sort()).toEqual([
            "items:X",
            "items:Y",
            "items:Z",
        ]);
        change("w_top", "linked", { kind: "parent", to: "w_leaf" });
        expect(subjectsOfChanges(db, [{ item: "w_leaf", kind: "edited" }])).toContain("items:X");
        db.close();
    });

    test("a walk up that does not end within its limit touches every project", () => {
        const { db, change, make } = store();
        make("w_0", "Harbor");

        for (let n = 1; n <= 200; n++) {
            make(`w_${n}`, "Harbor");
            change(`w_${n}`, "linked", { kind: "parent", to: `w_${n - 1}` });
        }

        expect(subjectsOfChanges(db, [{ item: "w_199", kind: "edited" }])).toEqual(["items:Harbor"]);
        expect(subjectsOfChanges(db, [{ item: "w_200", kind: "edited" }])).toEqual(["items"]);
        db.close();
    });

    test("the count of changes outside the journal grows while nobody listens, and not for a journal write", () => {
        const { path, db, make } = store();
        make("w_harbor", "Harbor");
        const feed = createWorkFeed({ path });
        const before = feed.outside();

        make("w_other", "Harbor");
        expect(feed.outside()).toBe(before);
        setWatch(db, { item: "w_harbor", who: "owner", on: true, now: "2026-12-20T09:00:00.000Z" });
        expect(feed.outside()).toBe(before + 1);
        db.close();
    });

    test("the feed names what a batch touched: linked projects too, and no project after a move between them", () => {
        const { path, db, change, make } = store();
        make("w_harbor", "Harbor");
        make("w_lantern", "Lantern");
        const feed = createWorkFeed({ path });
        const seen: WorkChange[] = [];
        feed.head();
        const unsubscribe = feed.subscribe((report) => seen.push(report));
        const report = () => {
            feed.check();
            return [...(seen.at(-1)?.subjects ?? [])].sort();
        };

        change("w_harbor", "commented", { text: "hello" });
        expect(report()).toEqual(["comments:Harbor"]);

        change("w_harbor", "ranked", { rank: "a0" });
        expect(report()).toEqual(["order:Harbor"]);

        // A blocker in another project changes what that project shows.
        change("w_harbor", "linked", { kind: "blocks", to: "w_lantern" });
        expect(report()).toEqual(["tree:Harbor", "tree:Lantern"]);

        change("w_lantern", "edited", { set: { title: "Lamps" } });
        expect(report()).toEqual(["items:Harbor", "items:Lantern"]);

        change("w_harbor", "edited", { set: { project: "Meadow" } });
        expect(report()).toEqual(["items"]);

        unsubscribe();
        db.close();
    });

    test("a watch set or taken off elsewhere is reported, with no item to tell a person about", () => {
        const { path, db, make } = store();
        make("w_harbor", "Harbor");
        setWatch(db, { item: "w_harbor", who: "owner", on: true, now: "2026-12-20T09:00:00.000Z" });
        const feed = createWorkFeed({ path });
        const seen: WorkChange[] = [];
        feed.head();
        const unsubscribe = feed.subscribe((report) => seen.push(report));

        // A watch that was there when the feed started is no news.
        feed.check();
        expect(seen).toEqual([]);

        setWatch(db, { item: "w_harbor", who: "s-other", on: true, now: "2026-12-20T09:01:00.000Z" });
        feed.check();
        setWatch(db, { item: "w_harbor", who: "s-other", on: false, now: "2026-12-20T09:02:00.000Z" });
        feed.check();
        feed.check();
        const watched = { items: [], watched: ["w_harbor"], unnamed: 1, subjects: ["watches:Harbor"] };
        expect(seen).toMatchObject([watched, watched]);

        unsubscribe();
        db.close();
    });

    test("the file of the integrations and the routines is reported as a setting", () => {
        const { path, db } = store();
        const settingsPath = join(dirname(path), "integrations.json");
        const feed = createWorkFeed({ path, settingsPaths: [settingsPath] });
        const seen: WorkChange[] = [];
        feed.head();
        const unsubscribe = feed.subscribe((report) => seen.push(report));

        feed.check();
        expect(seen).toEqual([]);

        writeFileSync(settingsPath, "{}");
        feed.check();
        feed.check();
        expect(seen).toMatchObject([{ items: [], unnamed: 1, subjects: ["settings"] }]);

        unsubscribe();
        db.close();
    });
});
