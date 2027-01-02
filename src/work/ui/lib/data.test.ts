import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { triggerPort } from "@app/work/triggers";
import { failureWords, readErrorWords, refusalWords } from "@app/work/ui/components/Failure";
import { enterRow } from "@app/work/ui/components/pickers/data";
import { templatesBack } from "@app/work/ui/features/power/use-templates";
import { globalNotices, type NoticeConfig, noticeSummary, overrideWords } from "@app/work/ui/features/settings/notice";
import { acceptWeek, putBack as putWeekBack } from "@app/work/ui/features/week/week-writes";
import { isOwnRequest, WORK_READ_NAMES, WorkCallError, WorkOfflineError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { notifyRestoreParams, planUndo, workKeys, workQuery, workQueryClient, writeWork } from "@app/work/ui/lib/hooks";
import { applyWorkChange, changeBatch, pacedCall } from "@app/work/ui/lib/live";
import { moveInOutline, outlineParams, patchOutline, refineOutline } from "@app/work/ui/lib/outline";
import { invalidateWork, invalidateWritten, showsAny, touchedBy } from "@app/work/ui/lib/subjects";
import { retag, tagsOfRefs, typedTags } from "@app/work/ui/lib/tags";
import { putBack, workUndo } from "@app/work/ui/lib/undo";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { workMethods } from "@genesiscz/utils/work/api";
import { callWork, type WorkSession } from "@genesiscz/utils/work/handlers";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import { setWorkNotifyConfig } from "@genesiscz/utils/work/rules/load";
import type { WorkContext } from "@genesiscz/utils/work/service";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { createWorkFeed, type WorkChange } from "@genesiscz/utils/work/store/feed";
import { SUBJECT_NAMES } from "@genesiscz/utils/work/store/subjects";
import type { WorkTemplate } from "@genesiscz/utils/work/templates";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import { QueryClient } from "@tanstack/react-query";

function node(ref: string, depth: number, above: string | null, extra: Partial<OutlineNode> = {}): OutlineNode {
    return {
        ref,
        state: "open",
        type: "task",
        title: ref,
        project: "demo",
        key: ref,
        above,
        via: above === null ? "root" : "parent",
        depth,
        children: 0,
        rollup: { total: 0, open: 0, states: {} },
        match: true,
        tags: [],
        updatedTs: "2026-12-07T12:00:00.000Z",
        createdTs: "2026-12-07T12:00:00.000Z",
        stateSinceTs: "2026-12-07T12:00:00.000Z",
        blockedBy: 0,
        blocks: 0,
        ready: false,
        ...(above !== null ? { parent: above } : {}),
        ...extra,
    };
}

function rollup(states: Partial<Record<ItemState, number>>, open: number) {
    return { total: Object.values(states).reduce((sum, count) => sum + count, 0), open, states };
}

/** Two epics: w_a holds w_a1 (with w_a1x below it) and w_a2; w_b holds w_b1. */
function sample(): OutlineResult {
    return {
        project: "demo",
        truncated: false,
        nodes: [
            node("w_a", 0, null, { type: "epic", children: 2, rollup: rollup({ open: 2, done: 1 }, 2), rank: "a" }),
            node("w_a1", 1, "w_a", { key: "w_a>w_a1", children: 1, rollup: rollup({ done: 1 }, 0), rank: "b" }),
            node("w_a1x", 2, "w_a1", { key: "w_a>w_a1>w_a1x", state: "done", rank: "c" }),
            node("w_a2", 1, "w_a", { key: "w_a>w_a2", rank: "d", for: "human", due: "2026-12-10" }),
            node("w_b", 0, null, { type: "epic", children: 1, rollup: rollup({ open: 1 }, 1), rank: "e" }),
            node("w_b1", 1, "w_b", { key: "w_b>w_b1", rank: "f" }),
        ],
    };
}

const refs = (result: OutlineResult) => result.nodes.map((entry) => `${"  ".repeat(entry.depth)}${entry.ref}`);
const byRef = (result: OutlineResult, ref: string) => result.nodes.find((entry) => entry.ref === ref) as OutlineNode;

describe("the outline in the cache", () => {
    test("the URL's search becomes the params of the read, and nothing else", () => {
        expect(outlineParams("demo", {})).toEqual({ project: "demo" });
        expect(
            outlineParams("demo", { under: "w_a", state: ["open"], tag: ["ui"], q: "tree", closed: true, for: "human" })
        ).toEqual({ project: "demo", root: "w_a", state: ["open"], tag: ["ui"], q: "tree", closed: true });
    });

    test("a filter the store does not take keeps a failed node only as the path to a match", () => {
        const untouched = sample();
        expect(refineOutline(untouched, {})).toBe(untouched);

        const forHuman = refineOutline(sample(), { for: "human" });
        expect(refs(forHuman)).toEqual(["w_a", "  w_a2"]);
        expect(byRef(forHuman, "w_a").match).toBe(false);
        expect(byRef(forHuman, "w_a2").match).toBe(true);

        expect(refs(refineOutline(sample(), { dueFrom: "2026-12-11" }))).toEqual([]);
        expect(refs(refineOutline(sample(), { dueTo: "2026-12-10" }))).toEqual(["w_a", "  w_a2"]);
    });

    test("a move carries the subtree to the new parent, at the asked place, with the counts of both paths", () => {
        const moved = moveInOutline(sample(), { ref: "w_a1", parent: "w_b", before: "w_b1" });

        expect(refs(moved)).toEqual(["w_a", "  w_a2", "w_b", "  w_a1", "    w_a1x", "  w_b1"]);
        expect(byRef(moved, "w_a1")).toMatchObject({ above: "w_b", parent: "w_b", via: "parent", key: "w_b>w_a1" });
        expect(byRef(moved, "w_a1x").key).toBe("w_b>w_a1>w_a1x");
        expect(byRef(moved, "w_a")).toMatchObject({ children: 1, rollup: rollup({ open: 1 }, 1) });
        expect(byRef(moved, "w_b")).toMatchObject({ children: 2, rollup: rollup({ open: 2, done: 1 }, 2) });
    });

    test("a move out of every parent makes a root, and a move with no place keeps the rank's place", () => {
        const root = moveInOutline(sample(), { ref: "w_a1", parent: null });
        expect(refs(root)).toEqual(["w_a", "  w_a2", "w_a1", "  w_a1x", "w_b", "  w_b1"]);
        expect(byRef(root, "w_a1")).toMatchObject({ above: null, via: "root", depth: 0, key: "w_a1" });
        expect(byRef(root, "w_a1").parent).toBeUndefined();

        const after = moveInOutline(sample(), { ref: "w_a1", parent: "w_a", after: "w_a2" });
        expect(refs(after)).toEqual(["w_a", "  w_a2", "  w_a1", "    w_a1x", "w_b", "  w_b1"]);
        expect(byRef(after, "w_a").rollup).toEqual(rollup({ open: 2, done: 1 }, 2));
    });

    test("a move the outline cannot show leaves it as it is", () => {
        const before = sample();
        expect(moveInOutline(before, { ref: "w_a1", parent: "w_elsewhere" })).toBe(before);
        expect(moveInOutline(before, { ref: "w_a", parent: "w_a1" })).toBe(before);
        expect(moveInOutline(before, { ref: "w_missing", parent: null })).toBe(before);
    });

    test("a changed state moves the counts of every node above", () => {
        const input = sample();
        const done = patchOutline(input, ["w_a2"], { state: "done" });
        expect(byRef(done, "w_a2").state).toBe("done");
        expect(byRef(done, "w_a").rollup).toEqual(rollup({ open: 1, done: 2 }, 1));
        // A node the patch does not touch keeps its identity, so its row does not render again.
        expect(byRef(done, "w_b")).toBe(byRef(input, "w_b"));

        const same = sample();
        expect(patchOutline(same, ["w_missing"], { state: "done" })).toBe(same);
    });
});

describe("the undo of a saved template list", () => {
    const one = (id: string, name: string): WorkTemplate => ({ id, name, type: "task", fields: {} });

    test("takes back only the templates still as the save left them", () => {
        const before = [one("a", "A"), one("b", "B")];
        const written = [one("a", "A2"), one("c", "C")];
        const current = [one("a", "A3"), one("c", "C"), one("d", "D")];

        expect(templatesBack({ current, written, before })).toEqual({
            next: [one("a", "A3"), one("b", "B"), one("d", "D")],
            kept: ['the template "A3"'],
        });
    });
});

describe("the undo of a whole document", () => {
    test("puts a value back only while it is what the write left, key by key and entry by entry", () => {
        const before = {
            global: { theme: "dark", density: "cozy" },
            views: [
                { id: "a", name: "A" },
                { id: "b", name: "B" },
            ],
        };
        const written = { global: { theme: "light", density: "compact" }, views: [{ id: "a", name: "A2" }] };
        const current = {
            global: { theme: "light", density: "roomy" },
            views: [
                { id: "a", name: "A2" },
                { id: "c", name: "C" },
            ],
        };

        expect(putBack({ before, written, current })).toEqual({
            value: {
                global: { theme: "dark", density: "roomy" },
                views: [
                    { id: "a", name: "A" },
                    { id: "b", name: "B" },
                    { id: "c", name: "C" },
                ],
            },
            kept: ["global density"],
        });
    });
});

describe("a write through the web door", () => {
    const realFetch = globalThis.fetch;
    const sent: { url: string; body: { params: unknown; call: { request?: string; project?: string } } }[] = [];

    function answer(reply: unknown, status = 200, during?: () => void): void {
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                sent.push({ url: String(input), body: SafeJSON.parse(String(init?.body), { strict: true }) });
                during?.();
                return new Response(SafeJSON.stringify(reply), { status });
            },
            { preconnect: realFetch.preconnect }
        );
    }

    /** A store of one item: `show` reads what the returned object holds now, every other call is taken. */
    function store(start: { title: string; parent: string; body?: string }) {
        const held = { rev: 1, ...start };
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                sent.push({ url: String(input), body: SafeJSON.parse(String(init?.body), { strict: true }) });
                const data = String(input).endsWith("/show")
                    ? { item: { ...held, id: "w_a2", tags: [], fields: {} }, ancestors: [{ ref: held.parent }] }
                    : { items: [] };
                return Response.json({ v: 1, verb: "show", ok: true, data, diagnostics: [], next: [] });
            },
            { preconnect: realFetch.preconnect }
        );
        return held;
    }

    function seeded(): { client: QueryClient; key: readonly unknown[] } {
        const client = new QueryClient();
        const key = workKeys.method("outline", { project: "demo" });
        client.setQueryData(key, sample());
        return { client, key };
    }

    afterEach(() => {
        globalThis.fetch = realFetch;
        sent.length = 0;
    });

    test("a refused write leaves what a later write put in the cache", async () => {
        const { client, key } = seeded();
        const reply = {
            v: 1,
            verb: "finish",
            ok: false,
            diagnostics: [{ code: "REFUSED", severity: "error", message: "no" }],
            next: [],
        };
        answer(reply, 200, () => {
            client.setQueryData<OutlineResult>(key, (old) => old && patchOutline(old, ["w_b1"], { state: "active" }));
        });

        await writeWork(client, "finish", {
            params: { ref: "w_a2", proof: "ran it" },
            optimistic: (outline) => patchOutline(outline, ["w_a2"], { state: "done" }),
        }).catch(() => undefined);

        expect(byRef(client.getQueryData(key) as OutlineResult, "w_b1").state).toBe("active");
    });

    test("an undo that a reopen refuses in part asks again only for the items still to reopen", async () => {
        const asked: string[] = [];
        let refusals = 1;
        globalThis.fetch = Object.assign(
            async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
                const body = SafeJSON.parse(String(init?.body), { strict: true }) as { params: { ref: string } };
                asked.push(body.params.ref);
                const refused = body.params.ref === "w_b1" && refusals-- > 0;
                return Response.json({
                    v: 1,
                    verb: "reopen",
                    ok: !refused,
                    data: {},
                    diagnostics: refused ? [{ code: "REFUSED", severity: "error", message: "not yet" }] : [],
                    next: [],
                });
            },
            { preconnect: realFetch.preconnect }
        );
        const plan = await planUndo(new QueryClient(), "finish", { refs: ["w_a2", "w_b1"] }, {});
        const entry = plan?.({ data: {} });

        await expect(entry?.undo()).rejects.toThrow("not yet");
        await entry?.undo();
        expect(asked).toEqual(["w_a2", "w_b1", "w_b1"]);
    });

    test("a move shows in the cached outline before the reply, carries a request id, and leaves the cache stale", async () => {
        const { client, key } = seeded();
        let aboveDuringCall: string | null | undefined;
        answer({ v: 1, verb: "move", ok: true, data: { items: [] }, diagnostics: [], next: [] }, 200, () => {
            aboveDuringCall = byRef(client.getQueryData(key) as OutlineResult, "w_a1").above;
        });

        const reply = await writeWork(client, "move", {
            params: { ref: "w_a1", parent: "w_b" },
            call: { project: "demo" },
            optimistic: (outline) => moveInOutline(outline, { ref: "w_a1", parent: "w_b" }),
        });
        expect(aboveDuringCall).toBe("w_b");
        expect(reply.ok).toBe(true);
        expect(sent).toHaveLength(1);
        expect(sent[0].url).toBe("/api/work/call/move");
        expect(sent[0].body.params).toEqual({ ref: "w_a1", parent: "w_b" });
        expect(sent[0].body.call.project).toBe("demo");
        expect(isOwnRequest(sent[0].body.call.request ?? "")).toBe(true);
        expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    });

    test("the undo of a reorder puts the item back under its parent, read the way the outline names it (X-01)", async () => {
        const { client, key } = seeded();
        // A real outline names a row's parent by `above` and `via`; its rows carry no `parent` field.
        const outline = client.getQueryData(key) as OutlineResult;
        client.setQueryData(key, { ...outline, nodes: outline.nodes.map(({ parent: _parent, ...rest }) => rest) });
        const plan = await planUndo(
            client,
            "move",
            { ref: "w_a2", parent: "w_a", before: "w_a1" },
            { project: "demo" }
        );
        const entry = plan?.({ data: {} });
        store({ title: "w_a2", parent: "w_a" });
        await entry?.undo();
        expect(sent.at(-1)?.body.params).toEqual({ ref: "w_a2", parent: "w_a", after: "w_a1" });
    });

    test("an undo and a redo of an edit write only the fields nobody changed since", async () => {
        const held = store({ title: "Old title", body: "Old text", parent: "w_a" });
        const plan = await planUndo(new QueryClient(), "edit", { ref: "w_a2", title: "New", body: "Cut" }, {});
        Object.assign(held, { title: "New", body: "Cut", rev: 2 });
        const entry = plan?.({ data: { items: [{ id: "w_a2", title: "New", body: "Cut", tags: [], fields: {} }] } });
        held.body = "Written later";

        expect(await entry?.undo()).toEqual({ kept: ['the text of "New"'] });
        expect(sent.at(-1)?.body.params).toEqual({ ref: "w_a2", title: "Old title", ifRev: 2 });

        Object.assign(held, { title: "Renamed by hand" });
        const calls = sent.length;
        expect(await entry?.redo?.()).toEqual({
            kept: ['the title of "Renamed by hand"', 'the text of "Renamed by hand"'],
        });
        // Only the read: nothing may be written.
        expect(sent.slice(calls).map((call) => call.url)).toEqual(["/api/work/call/show"]);
    });

    test("the undo of a move leaves an item someone moved elsewhere since", async () => {
        const { client } = seeded();
        const plan = await planUndo(client, "move", { ref: "w_a2", parent: "w_b" }, { project: "demo" });
        const entry = plan?.({ data: {} });
        store({ title: "Later", parent: "w_c" });

        expect(await entry?.undo()).toEqual({ kept: ['the place of "Later"'] });
        expect(sent.map((call) => call.url)).toEqual(["/api/work/call/show"]);
    });

    test("a refused move puts the old rows back and throws the store's diagnostic", async () => {
        const { client, key } = seeded();
        const before = client.getQueryData(key) as OutlineResult;
        answer({
            v: 1,
            verb: "move",
            ok: false,
            diagnostics: [{ code: "PARENT_CYCLE", severity: "error", message: "w_b is below w_a1." }],
            next: [],
        });

        const write = writeWork(client, "move", {
            params: { ref: "w_a1", parent: "w_b" },
            optimistic: (outline) => moveInOutline(outline, { ref: "w_a1", parent: "w_b" }),
        });

        const error = await write.catch((thrown: unknown) => thrown);
        expect(error).toBeInstanceOf(WorkCallError);
        expect((error as WorkCallError).diagnostics[0].code).toBe("PARENT_CYCLE");
        expect((error as WorkCallError).message).toBe("w_b is below w_a1.");
        expect(client.getQueryData<OutlineResult>(key)).toEqual(before);
    });

    test("a refusal of the door itself also puts the old rows back, and a dry run touches no cache", async () => {
        const { client, key } = seeded();
        const before = client.getQueryData(key) as OutlineResult;
        answer({ error: "surface", message: "A write needs the x-work-surface header." }, 403);

        const error = await writeWork(client, "finish", {
            params: { ref: "w_a2", proof: "ran it" },
            optimistic: (outline) => patchOutline(outline, ["w_a2"], { state: "done" }),
        }).catch((thrown: unknown) => thrown);
        expect((error as WorkCallError).status).toBe(403);
        expect(client.getQueryData<OutlineResult>(key)).toEqual(before);

        const fresh = seeded();
        answer({ v: 1, verb: "move", ok: true, data: { items: [] }, diagnostics: [], next: [], dryRun: true });
        await writeWork(fresh.client, "move", {
            params: { ref: "w_a1", parent: "w_b" },
            call: { dryRun: true },
            optimistic: (outline) => moveInOutline(outline, { ref: "w_a1", parent: "w_b" }),
        });
        expect(byRef(fresh.client.getQueryData(fresh.key) as OutlineResult, "w_a1").above).toBe("w_a");
        expect(fresh.client.getQueryState(fresh.key)?.isInvalidated).toBe(false);
        expect(sent.at(-1)?.body.call.request).toBeUndefined();
    });

    test("a paced call runs at once, keeps one call made inside its time and runs it when the time is over", async () => {
        let runs = 0;
        const paced = pacedCall(() => {
            runs += 1;
        }, 20);

        paced.call();
        paced.call();
        paced.call();
        expect(runs).toBe(1);
        await Bun.sleep(150);
        expect(runs).toBe(2);
        paced.call();
        paced.call();
        paced.cancel();
        await Bun.sleep(150);
        expect(runs).toBe(3);
    });

    test("the live link drops the echo of this tab's write and marks the rest stale by item", async () => {
        const { client, key } = seeded();
        const shown = workKeys.method("show", { ref: "w_a2" });
        const other = workKeys.method("show", { ref: "w_b1" });
        client.setQueryData(shown, { item: { id: "w_a2" }, children: [] });
        client.setQueryData(other, { item: { id: "w_b1" }, children: [] });
        answer({ v: 1, verb: "comment", ok: true, data: { items: [] }, diagnostics: [], next: [] });
        await writeWork(client, "comment", { params: { ref: "w_a2", text: "seen" } });
        const own = sent[0].body.call.request ?? "";
        client.setQueryData(key, sample());

        expect(applyWorkChange(client, { seq: 2, items: ["w_a2"], requests: [own], unnamed: 0 })).toBe("echo");
        expect(client.getQueryState(key)?.isInvalidated).toBe(false);

        // The same report with a change that names no request: another surface wrote in the same moment.
        client.setQueryData(shown, { item: { id: "w_a2" }, children: [] });
        client.setQueryData(other, { item: { id: "w_b1" }, children: [] });
        expect(applyWorkChange(client, { seq: 3, items: ["w_a2"], requests: [own], unnamed: 1 })).toBe("stale");
        expect(client.getQueryState(key)?.isInvalidated).toBe(true);
        expect(client.getQueryState(shown)?.isInvalidated).toBe(true);
        expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    });
});

describe("subjects of live reads", () => {
    const realFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    const harbor = { project: "Harbor" };
    const reads = {
        projects: workKeys.method("projects", {}),
        harbor: workKeys.method("outline", harbor),
        everywhere: workKeys.method("outline", { all: true }),
        lantern: workKeys.method("outline", { project: "Lantern" }),
        count: workKeys.method("count", harbor),
        latest: workKeys.method("list", { project: "Harbor", order: "updated" }),
        list: workKeys.method("list", harbor),
        facets: workKeys.method("facets", harbor),
        watching: workKeys.method("watching", {}),
        about: workKeys.method("about", {}),
        shown: workKeys.method("show", { ref: "w_a2" }),
        unrelated: workKeys.method("show", { ref: "w_b1" }),
    };

    /** The names of the reads that a report of another surface leaves stale. */
    function staleAfter(change: Parameters<typeof applyWorkChange>[1]): string[] {
        const client = new QueryClient();

        for (const key of Object.values(reads)) {
            client.setQueryData(key, key === reads.shown ? { item: { id: "w_a2" } } : {});
        }

        applyWorkChange(client, change);
        return Object.entries(reads)
            .filter(([, key]) => client.getQueryState(key)?.isInvalidated === true)
            .map(([name]) => name);
    }

    const report = { seq: 2, items: ["w_a2"], requests: [], unnamed: 1 };

    test("a comment, a rank and an edit each leave only the reads that show them stale", () => {
        expect(staleAfter({ ...report, subjects: ["comments:Harbor"] })).toEqual([
            "harbor",
            "everywhere",
            "latest",
            "facets",
            "shown",
        ]);
        expect(staleAfter({ ...report, subjects: ["order:Harbor"] })).toEqual([
            "harbor",
            "everywhere",
            "latest",
            "list",
            "shown",
        ]);
        expect(staleAfter({ ...report, subjects: ["items:Harbor"] })).toEqual([
            "projects",
            "harbor",
            "everywhere",
            "count",
            "latest",
            "list",
            "facets",
            "shown",
        ]);
        expect(staleAfter({ ...report, subjects: ["items:Lantern"] })).toEqual([
            "projects",
            "everywhere",
            "lantern",
            "shown",
        ]);
        expect(staleAfter({ ...report, subjects: ["watches:Harbor"] })).toContain("watching");
    });

    test("a server that names no subjects leaves every read stale, but only the item pages that name the item", () => {
        expect(staleAfter(report)).toEqual(Object.keys(reads).filter((name) => name !== "unrelated"));
    });

    test("a watch set elsewhere reads the watch list and the page of that item", () => {
        const stale = staleAfter({ ...report, items: [], watched: ["w_a2"], subjects: ["watches:Harbor"] });

        expect(stale).toContain("watching");
        expect(stale).toContain("shown");
        expect(stale).not.toContain("unrelated");
        expect(stale).not.toContain("count");
    });

    test("a write of many calls marks what its receipts name, and one without a receipt marks everything", () => {
        const call = (subjects: string[]) => ({
            v: 1 as const,
            verb: "comment",
            ok: true as const,
            data: {},
            diagnostics: [],
            next: [],
            receipt: { changes: subjects.length === 0 ? [] : [1], subjects, replayed: false },
        });
        const batch = (data: unknown[]) => ({ ...call([]), verb: "batch", data, receipt: undefined });

        expect(touchedBy(batch([call(["items:Harbor"]), call(["tree:Harbor"]), call([])]))).toEqual({
            subjects: ["items:Harbor", "tree:Harbor"],
        });
        expect(touchedBy(batch([call([])]))).toBeNull();
        expect(touchedBy(batch([call(["items:Harbor"]), { ...call([]), receipt: undefined }]))).toEqual({});
    });

    test("every read that shows the journal goes stale for some subject", () => {
        const everything = [...SUBJECT_NAMES];
        const quiet = WORK_READ_NAMES.filter((name) => !showsAny(name, {}, everything));

        expect(quiet.map(String).sort()).toEqual([
            "about",
            "aiUsage",
            "connectorCheck",
            "myGet",
            "openers",
            "people",
            "readers",
            "uiGet",
        ]);
        expect(showsAny("a-method-of-a-newer-table", {}, ["items"])).toBe(true);
        expect([showsAny("integrations", {}, ["settings"]), showsAny("routines", {}, ["settings"])]).toEqual([
            true,
            true,
        ]);
    });

    test("a write of this tab marks stale by its receipt, and one that changed nothing marks nothing", async () => {
        const client = new QueryClient();
        const prime = () => {
            for (const key of Object.values(reads)) {
                client.setQueryData(key, {});
            }
        };
        const stale = () =>
            Object.entries(reads)
                .filter(([, key]) => client.getQueryState(key)?.isInvalidated === true)
                .map(([name]) => name);
        const replyWith = (receipt: { changes: number[]; subjects?: string[]; replayed: boolean }) => {
            const reply = { v: 1, verb: "comment", ok: true, data: { items: [] }, diagnostics: [], next: [], receipt };
            globalThis.fetch = Object.assign(async () => Response.json(reply), { preconnect: realFetch.preconnect });
        };
        const comment = () => writeWork(client, "comment", { params: { ref: "w_a2", text: "seen" } });

        prime();
        replyWith({ changes: [], subjects: [], replayed: false });
        await comment();
        expect(stale()).toEqual([]);

        replyWith({ changes: [9], subjects: ["watches:Harbor"], replayed: false });
        await comment();
        expect(stale()).toEqual(["harbor", "everywhere", "latest", "watching", "shown", "unrelated"]);

        prime();
        replyWith({ changes: [10], replayed: false });
        await comment();
        expect(stale()).toEqual(Object.keys(reads));
    });
});

const unused = (): never => {
    throw new Error("no read of this test calls it");
};

/** A store with invented items, and one door to it: the owner at his own surface. */
function staleStore() {
    const folder = makeTempDir("work-stale-");
    const path = join(folder, "work.db");
    const configPath = join(folder, "config.json");
    const db = openWorkDb(path);
    let made = 0;
    let now = "2026-12-10T12:00:00.000Z";
    const context = (project: string): WorkContext => ({
        db,
        project,
        actor: {
            kind: "owner",
            harness: "web",
            sessionId: null,
            sessionTitle: null,
            model: null,
            host: null,
            subagentId: null,
            project,
            // A folder that exists and is in no repository: the config read has no repository layer.
            repoRoot: folder,
            branch: null,
            commitSha: null,
        },
        ports: {
            legacy: { write: async () => ({ ok: false }), check: async (actions) => actions.map(() => ({ ok: true })) },
            delivery: { place: async () => null, deliver: async () => ({ outcome: "unknown", to: null, at: "" }) },
            triggers: triggerPort(),
            connectors: {
                show: async () => ({ enabled: true, status: "ready", ways: [], settings: {} }),
                syncDeps: unused,
                check: unused,
                use: unused,
                outside: unused,
            },
        },
        now: () => now,
        random: () => `r${String(made++).padStart(7, "0")}`,
    });
    const go = (method: string, params: Record<string, unknown>) => {
        const session: WorkSession = {
            ctx: context(typeof params.project === "string" ? params.project : "App"),
            call: {},
            configPath,
            alive: async () => null,
            context: async () => {
                throw new Error("no session context in this test");
            },
            sessionIndex: { recent: () => [], named: () => new Map() },
            threadTitles: async () => new Map(),
        };
        return callWork(method, params, session);
    };
    const add = async (title: string, extra: Record<string, unknown> = {}) => {
        const reply = await go("add", { title, type: "task", ...extra });
        const id = reply.ok ? (reply.data as { items: { id: string }[] }).items[0]?.id : undefined;

        if (id === undefined) {
            throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
        }

        return id;
    };

    return {
        db,
        path,
        configPath,
        go,
        add,
        later: () => {
            now = "2026-12-30T12:00:00.000Z";
        },
    };
}

describe("a write and the reads that it changes", () => {
    test("each read with another answer is marked stale, in the tab that wrote and in a second tab", async () => {
        const { db, path, configPath, go, add, later } = staleStore();
        const app = await add("Send the offer", { severity: "high", tags: ["urgent"] });
        const wait = await add("Sign the contract", { waitingFor: "Alice", waitingWhat: "answer" });
        await add("Send the logo", { waitingFor: "Carol", waitingWhat: "answer" });
        const moving = await add("Move me");
        const plan = await add("Plan me", { severity: "high" });
        // An epic of another project with one item of App three levels below it: the ends of no link near the top
        // are in App, and a list of App under the epic still changes when the chain breaks.
        const epic = await add("The launch", { type: "epic", project: "Other" });
        const other = await add("Check the logo", { project: "Other", parent: epic });
        const below = await add("Draw the logo", { project: "Other", parent: other });
        const leaf = await add("Print the logo");
        // A move under a parent of another project leaves the item in its own.
        await go("move", { ref: leaf, parent: below });
        const find = await add("Reply about the invoice");
        db.run("UPDATE items SET state = 'spotted', fields = json_set(fields, '$.origin', json(?)) WHERE id = ?", [
            SafeJSON.stringify({ key: "mail:1", label: "Mail", glyph: "mail", place: "Invoice", at: "2026-12-10" }),
            find,
        ]);
        // An agent works on the find, and it is paired with nothing left to send.
        const agent = SafeJSON.stringify({ kind: "agent", harness: "claude", sessionId: "s-1", sessionTitle: "Mail" });
        db.run("UPDATE items SET worker = ? WHERE id = ?", [agent, find]);
        db.run(
            "INSERT INTO pairings (item, connector, remote_key, born, origin, state, updated_ts) VALUES (?, 'fake', 'F-1', 'here', '{}', 'synced', ?)",
            [find, "2026-12-10T12:00:00.000Z"]
        );
        db.run("INSERT INTO cursors (consumer, seq) SELECT 'sync', MAX(seq) FROM changes");
        later();

        const week = { from: "2027-01-04", withoutCalendar: true };
        const reads: [string, Record<string, unknown>][] = [
            ["list", { project: "App" }],
            ["list", { project: "App", under: epic, deep: true }],
            ["count", { project: "App" }],
            ["outline", { project: "App" }],
            ["show", { ref: app }],
            ["facets", { project: "App" }],
            ["triage", {}],
            ["week", week],
            ["waits", {}],
            ["tags", { all: true }],
            ["sprints", { project: "App" }],
            ["config", {}],
            ["triggers", {}],
            ["watching", {}],
            ["list", { project: "App", fields: ["ref", "updated"] }],
            ["sessions", {}],
            ["connectorShow", { connector: "fake", project: "App" }],
        ];
        const writes: [string, Record<string, unknown>][] = [
            ["comment", { ref: find, text: "seen" }],
            ["move", { ref: moving, project: "Other" }],
            ["move", { ref: other, parent: null }],
            ["reminded", { who: "Alice" }],
            ["edit", { ref: wait, waitingFor: "Bob", waitingWhat: "answer" }],
            ["edit", { ref: wait, waitingFor: "Alice", title: "Sign the new contract" }],
            ["weekAccept", { items: [{ ref: plan, start: "2027-01-05", due: "2027-01-06" }] }],
            ["watch", { ref: app }],
            ["link", { ref: app, kind: "related", to: other }],
            ["tagSet", { name: "urgent", color: "#aa0000" }],
            ["sprintSet", { project: "App", name: "One", start: "2027-01-04", end: "2027-01-10" }],
            ["machineSet", { path: "reminders.wait.afterDays", value: 40 }],
            ["machineSet", { path: "week.from", value: "10:00" }],
            ["machineSet", { path: "triggers.everyMinutes", value: 30 }],
            ["configSet", { scope: "global", notify: { type: "bug", action: "due", level: "off" } }],
        ];
        const feed = createWorkFeed({ path, settingsPaths: [configPath] });
        const reports: WorkChange[] = [];
        feed.head();
        feed.subscribe((report) => reports.push(report));

        const answers = async () => {
            const out: string[] = [];

            for (const [method, params] of reads) {
                const reply = await go(method, params);
                const data = reply.ok ? reply.data : reply.diagnostics;
                out.push(SafeJSON.stringify(data, (key: string, value: unknown) => (key === "head" ? 0 : value)) ?? "");
            }

            return out;
        };
        const keys = reads.map(([method, params]) => ["work", method, params]);
        const tabs = { writing: new QueryClient(), second: new QueryClient() };
        let before = await answers();
        const missed: string[] = [];

        for (const [method, params] of writes) {
            for (const client of Object.values(tabs)) {
                for (const [index, key] of keys.entries()) {
                    client.setQueryData(key, SafeJSON.parse(before[index] ?? "null", { strict: true }));
                }
            }

            const reply = await go(method, params);
            expect([method, reply.ok ? [] : reply.diagnostics]).toEqual([method, []]);
            feed.check();
            invalidateWritten(tabs.writing, reply);
            const batch = changeBatch();

            for (const report of reports.splice(0)) {
                batch.add(report);
            }

            if (batch.pending) {
                invalidateWork(tabs.second, batch.take());
            }

            const after = await answers();
            const changed = [...keys.entries()].filter(([index]) => after[index] !== before[index]);
            // A write that changes no answer here would prove nothing.
            expect(changed.length > 0 ? "" : `nothing changed by ${method} ${SafeJSON.stringify(params)}`).toBe("");

            for (const [index, key] of changed) {
                for (const [tab, client] of Object.entries(tabs)) {
                    if (client.getQueryState(key)?.isInvalidated !== true) {
                        missed.push(`${method} ${tab}: ${SafeJSON.stringify(reads[index])}`);
                    }
                }
            }

            before = after;
        }

        expect(missed).toEqual([]);
        db.close();
        // Fifteen writes, each with seventeen reads before and after: a loaded machine needs more than five seconds.
    }, 30_000);

    test("a report that names no subjects makes the whole batch stale, whatever the others name", () => {
        const batch = changeBatch();
        const report = { seq: 1, items: ["w_a2"], requests: [], unnamed: 1 };
        batch.add({ ...report, subjects: ["comments:Harbor"] });
        batch.add(report);
        batch.add({ ...report, items: [], subjects: ["tags"] });

        expect(batch.take()).toEqual({ items: ["w_a2"], subjects: undefined });
        expect(batch.pending).toBe(false);
        batch.add({ ...report, items: [], subjects: ["tags"] });
        // A report with no item still waits: a hidden tab reads it when it shows again.
        expect(batch.pending).toBe(true);
        expect(batch.take()).toEqual({ items: [], subjects: ["tags"] });
    });
});

describe("a read that fails again (Y-01)", () => {
    const realFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    test("keeps the rows of its last read, and its line says from when without claiming more", async () => {
        const client = workQueryClient();
        const query = workQuery("outline", { project: "demo" });
        const key = workKeys.method("outline", { project: "demo" });
        client.setQueryData(key, sample());
        const readAt = client.getQueryState(key)?.dataUpdatedAt ?? 0;
        globalThis.fetch = Object.assign(
            async () => {
                throw new TypeError("Failed to fetch");
            },
            { preconnect: realFetch.preconnect }
        );

        await expect(client.fetchQuery({ ...query, staleTime: 0, retry: false })).rejects.toBeInstanceOf(
            WorkOfflineError
        );

        const state = client.getQueryState(key);
        expect(state?.status).toBe("error");
        expect(client.getQueryData<OutlineResult>(key)).toEqual(sample());
        expect(state?.dataUpdatedAt).toBe(readAt);
        expect(readErrorWords({ what: "The items", error: state?.error, kept: true, keptAt: readAt })).toEqual({
            lead: `The items could not be read again; this is from ${formatDate(new Date(readAt).toISOString(), "dayTime")}.`,
            detail: "The dashboard server cannot be reached.",
        });
        // With nothing read yet, no line says that the screen kept anything.
        expect(readErrorWords({ what: "The items", error: state?.error })).toEqual({
            lead: "The items could not be read.",
            detail: "The dashboard server cannot be reached.",
        });
        expect(readErrorWords({ error: state?.error }).lead).toBe("Not read: the dashboard server cannot be reached.");
        expect(readErrorWords({ error: state?.error, kept: true })).toEqual({
            lead: "Not read again; this is from the last read.",
            detail: "The dashboard server cannot be reached.",
        });
    });
});

describe("the words of a failed write (Y-04)", () => {
    test("say Not saved once, and promise kept words only where something was typed", () => {
        const offline = new WorkOfflineError("edit", "write", new TypeError("Failed to fetch"));
        const dropped = `Not saved: "Backup restore drill" keeps its due day. ${refusalWords(offline)}`;

        expect(dropped).toBe(
            'Not saved: "Backup restore drill" keeps its due day. The dashboard server cannot be reached.'
        );
        expect(failureWords(offline)).toBe(
            "Not saved: the dashboard server cannot be reached. What you typed stays here; try again when it is back."
        );
        expect(failureWords(offline, "saved", false)).toBe(
            "Not saved: the dashboard server cannot be reached. Try again when it is back."
        );
        expect(
            refusalWords(new WorkCallError("edit", [{ code: "x", severity: "error", message: "It is closed." }]))
        ).toBe("It is closed.");
    });
});

describe("pages and the shell (Y-03)", () => {
    test("no page is split into a chunk that the first click fetches from the server", () => {
        const routes = join(import.meta.dir, "..", "routes");
        const split = readdirSync(routes)
            .filter((name) => name.endsWith(".tsx"))
            .filter((name) => {
                const text = readFileSync(join(routes, name), "utf8");
                return text.includes("createFileRoute(") && !text.includes("codeSplitGroupings: []");
            });

        expect(split).toEqual([]);
    });
});

describe("bulk tags", () => {
    test("the tags of a large selection are read a few items at a time", async () => {
        const realFetch = globalThis.fetch;
        let running = 0;
        let most = 0;
        globalThis.fetch = Object.assign(
            async (): Promise<Response> => {
                running += 1;
                most = Math.max(most, running);
                await Bun.sleep(1);
                running -= 1;
                return Response.json({
                    v: 1,
                    verb: "show",
                    ok: true,
                    data: { item: { tags: ["ui"] } },
                    diagnostics: [],
                    next: [],
                });
            },
            { preconnect: realFetch.preconnect }
        );

        try {
            const refs = Array.from({ length: 40 }, (_, index) => `w_${index}`);
            const found = await tagsOfRefs(refs, "demo");
            expect(found.size).toBe(40);
            expect(most).toBeLessThanOrEqual(6);
        } finally {
            globalThis.fetch = realFetch;
        }
    });

    test("reads typed tags once each and names a change only when the list changes", () => {
        expect(typedTags(" ui, release ,ui,, ")).toEqual(["ui", "release"]);
        expect(retag(["ui"], ["ui", "release"], "add")).toEqual(["ui", "release"]);
        expect(retag(["ui", "release"], ["ui"], "add")).toBeUndefined();
        expect(retag(["ui", "release"], ["ui", "docs"], "remove")).toEqual(["release"]);
        expect(retag(["release"], ["ui"], "remove")).toBeUndefined();
    });
});

describe("notice levels on the settings page (w_5lsrxr8m)", () => {
    const config: NoticeConfig = {
        project: "demo",
        rows: [
            {
                type: "bug",
                notify: [
                    {
                        action: "due",
                        resolved: { level: "banner", from: "config.project" },
                        editor: {
                            builtInLevel: "inbox",
                            layers: [
                                { layer: "default", value: "inbox" },
                                { layer: "config.global", value: "inbox" },
                                { layer: "config.project", value: "banner" },
                            ],
                        },
                    },
                ],
            },
            {
                type: "task",
                notify: [
                    {
                        action: "due",
                        resolved: { level: "off", from: "config.global" },
                        editor: {
                            builtInLevel: "inbox",
                            layers: [
                                { layer: "default", value: "inbox" },
                                { layer: "config.global", value: "off" },
                            ],
                        },
                    },
                ],
            },
            {
                type: "idea",
                notify: [
                    {
                        action: "due",
                        resolved: { level: "inbox", from: "default" },
                        editor: {
                            builtInLevel: "inbox",
                            layers: [{ layer: "default", value: "inbox" }, { layer: "config.global" }],
                        },
                    },
                ],
            },
        ],
    };

    test("a level that differs by type shows as mixed, and a project rule that wins is named", () => {
        const notices = globalNotices(config, "due");
        expect(notices.map((notice) => [notice.type, notice.level])).toEqual([
            ["bug", "inbox"],
            ["task", "off"],
            ["idea", "inbox"],
        ]);
        expect(noticeSummary(notices)).toEqual({
            level: undefined,
            words: "Mixed: off for task; inbox for every other type.",
        });
        expect(overrideWords(config.project, notices)).toBe("In demo, bug gets banner from its own rules.");
        expect(noticeSummary(notices.filter((notice) => notice.type !== "task")).level).toBe("inbox");
        expect(globalNotices(config, "triggered")).toEqual([]);
    });

    test("undo of a global notice write sends a restore the method table takes, and the file is as before", async () => {
        const configPath = join(makeTempDir("work-notice-undo-"), "config.json");
        writeFileSync(
            configPath,
            SafeJSON.stringify({ version: 2, global: { rules: { notify: { bug: { due: "off" } } } } })
        );
        const stored = () => SafeJSON.parse(readFileSync(configPath, "utf8"), { strict: true });
        const before = stored();
        const params = { scope: "global", notify: { type: "*", action: "due", level: "banner" } } as const;
        const written = await setWorkNotifyConfig({ configPath, ...params });

        if (!written.ok) {
            throw new Error(written.problem);
        }

        expect(written.changed.length).toBeGreaterThan(1);
        const back = workMethods.configSet.params.parse(notifyRestoreParams(params, written));
        expect(back.restore?.every((cell) => cell.action === "due")).toBe(true);
        expect(await setWorkNotifyConfig({ configPath, ...back })).toMatchObject({ ok: true });
        // The restore removes each cell the write added and each type object it leaves empty, so the file is exact.
        expect(stored()).toStrictEqual(before);
        // A write that changed nothing has no undo.
        expect(notifyRestoreParams(params, { changed: [], file: configPath })).toBeUndefined();
    });
});

describe("the person picker's Enter", () => {
    test("a name typed in full wins over a longer name listed first", () => {
        const rows = [
            { value: "Anna", face: { text: "Anna" } },
            { value: "Ann", face: { text: "Ann" } },
        ];

        expect(enterRow(rows, "ann").row?.value).toBe("Ann");
        expect(enterRow(rows, "an").row?.value).toBe("Anna");
    });
});

describe("the writes of the week page", () => {
    const realFetch = globalThis.fetch;
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const planned = { start: "2027-01-05", due: "2027-01-05" };
    const row = (ref: string) => ({ ref, ...planned, before: { start: null, due: "2027-01-08" } });
    const done = (data: unknown) => ({ v: 1, verb: "x", ok: true, data, diagnostics: [], next: [] });
    const refused = (code: string, completed: unknown[]) => ({
        v: 1,
        verb: "x",
        ok: false,
        diagnostics: [
            { code: "BATCH_STOPPED", severity: "error", message: "stopped", data: { completed } },
            { code, severity: "error", message: "the row was refused" },
        ],
        next: [],
    });

    function answer(replyTo: (method: string) => unknown): void {
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const method = String(input).split("/").at(-1) ?? "";
                const body = SafeJSON.parse(String(init?.body), { strict: true }) as {
                    params: Record<string, unknown>;
                };
                calls.push({ method, params: body.params });
                return Response.json(replyTo(method));
            },
            { preconnect: realFetch.preconnect }
        );
    }

    const shown = () => done({ item: { rev: 4, fields: planned } });

    afterEach(() => {
        globalThis.fetch = realFetch;
        calls.length = 0;
        workUndo.clear();
    });

    test("an undo names the revision it read, and a change in the meantime is told with what went back", async () => {
        answer((method) => (method === "show" ? shown() : refused("REV_CONFLICT", [done({})])));

        await expect(putWeekBack(new QueryClient(), [row("w_a"), row("w_b")])).rejects.toThrow(
            "w_b changed in the meantime, so the undo stopped there. Put back before it: w_a."
        );
        expect(calls.at(-1)?.params.calls).toMatchObject([{ params: { ifRev: 4 } }, { params: { ifRev: 4 } }]);
    });

    test("an accept that stops half way still gets an undo for the rows it wrote", async () => {
        answer(() => refused("REV_CONFLICT", [row("w_a")]));

        await expect(acceptWeek(new QueryClient(), [row("w_a"), row("w_b")])).rejects.toThrow("the row was refused");
        expect(workUndo.peekUndo()?.label).toBe("Planned 1 item");
    });

    test("a refused accept that wrote nothing gets no undo", async () => {
        answer(() => refused("DUE_LATER", []));

        await expect(acceptWeek(new QueryClient(), [row("w_a")])).rejects.toThrow("the row was refused");
        expect(workUndo.peekUndo()).toBeUndefined();
    });

    test("a redo adds no second undo", async () => {
        answer(() => done({ items: [row("w_a")] }));
        await acceptWeek(new QueryClient(), [row("w_a")]);
        const first = workUndo.peekUndo();

        await first?.redo?.();

        expect(workUndo.peekUndo()).toBe(first);
    });
});
