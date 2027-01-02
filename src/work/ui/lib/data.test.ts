import { restoreTagFacts, restoreTagRow } from "@app/work/ui/features/tags/tags-undo";
import "@genesiscz/utils/work/handlers";
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HandoffDeps } from "@app/handoff/executor";
import { byFor, freshEnv } from "@app/handoff/test-utils";
import { legacyHandoffs } from "@app/work/adapters";
import { failureWords, readErrorWords, refusalWords } from "@app/work/ui/components/Failure";
import { enterRow } from "@app/work/ui/components/pickers/data";
import { templatesBack } from "@app/work/ui/features/power/use-templates";
import { globalNotices, type NoticeConfig, noticeSummary, overrideWords } from "@app/work/ui/features/settings/notice";
import { callWork, isOwnRequest, unwrapWork, WorkCallError, WorkOfflineError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import {
    notifyRestoreParams,
    planUndo,
    restoreComment,
    restoreEdit,
    workKeys,
    workQuery,
    workQueryClient,
    writeWork,
} from "@app/work/ui/lib/hooks";
import { applyWorkChange, pacedCall } from "@app/work/ui/lib/live";
import { moveInOutline, outlineParams, patchOutline, refineOutline } from "@app/work/ui/lib/outline";
import { retag, tagsOfRefs, typedTags } from "@app/work/ui/lib/tags";
import { putBack } from "@app/work/ui/lib/undo";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { workMethods } from "@genesiscz/utils/work/api";
import { callWork as serve, type WorkSession } from "@genesiscz/utils/work/handlers";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { setWorkNotifyConfig } from "@genesiscz/utils/work/rules/load";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import type { TagRow } from "@genesiscz/utils/work/tags";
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
                    ? {
                          item: { ...held, id: "w_a2", tags: [], fields: {} },
                          ancestors: [{ ref: held.parent }],
                          refs: { out: [{ kind: "parent", to: held.parent }] },
                      }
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
        expect(sent.at(-1)?.body.params).toEqual({ ref: "w_a2", parent: "w_a", after: "w_a1", ifParent: "w_a" });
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

describe("an undo never takes back a later change of another writer", () => {
    const realFetch = globalThis.fetch;
    let db: Database;
    let handoffs: HandoffDeps;

    const session: WorkSession = {
        get ctx() {
            return {
                db,
                actor: {
                    kind: "agent" as const,
                    harness: "claude",
                    sessionId: "s1",
                    sessionTitle: "session s1",
                    model: null,
                    host: null,
                    subagentId: null,
                    project: "demo",
                    repoRoot: null,
                    branch: null,
                    commitSha: null,
                },
                project: "demo",
                ports: {
                    legacy: legacyHandoffs(handoffs),
                    delivery: {
                        place: async () => null,
                        deliver: async () => {
                            throw new Error("no delivery in this test");
                        },
                    },
                },
            };
        },
        call: {},
        alive: async () => null,
        context: async () => {
            throw new Error("these calls need no context report");
        },
    };

    /** The web door on a real store in memory. */
    beforeEach(() => {
        const env = freshEnv();
        handoffs = env.depsFor(byFor("s1", "session s1"));
        db = openWorkDb(env.dbPath);
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const method = String(input).split("/").at(-1) ?? "";
                const { params } = SafeJSON.parse(String(init?.body), { strict: true }) as { params: object };
                return Response.json(await serve(method, params, session));
            },
            { preconnect: realFetch.preconnect }
        );
    });

    afterEach(() => {
        globalThis.fetch = realFetch;
        db.close();
    });

    /** A write of another tab or session, straight to the store. */
    async function other(method: string, params: Record<string, unknown>): Promise<unknown> {
        const reply = await serve(method, params, session);

        if (!reply.ok) {
            throw new Error(reply.diagnostics.map((one) => `${one.code}: ${one.message}`).join("; "));
        }

        return reply.data;
    }

    async function added(title: string): Promise<string> {
        return ((await other("add", { type: "task", title })) as { items: { id: string }[] }).items[0].id;
    }

    test("a removed attachment comes back with its words by the undo of the removal", async () => {
        const ref = await added("with a shot");
        const pointer = { kind: "file", target: "/tmp/shots/a.png" };
        await other("point", { ref, ...pointer, label: "The shot", mime: "image/png" });
        const client = new QueryClient();
        const params = { ref, ...pointer };
        const plan = await planUndo(client, "unpoint", params, {});
        const entry = plan?.(await writeWork(client, "unpoint", { params }));
        const held = async () => ((await other("show", { ref })) as ShowResult).pointers;

        expect(await held()).toEqual([]);
        expect(entry?.label).toBe('Removed the attachment "The shot" from "with a shot"');
        await entry?.undo();
        expect((await held())[0]).toMatchObject({ ...pointer, meta: { label: "The shot", mime: "image/png" } });
    });

    /** A parent with three children, and the move of the last one to the front, with its undo. */
    async function reordered() {
        const parent = await added("parent");
        const [a, b, c] = [await added("a"), await added("b"), await added("c")];

        for (const ref of [a, b, c]) {
            await other("move", { ref, parent });
        }

        const client = new QueryClient();
        const outline = async () => unwrapWork("outline", await callWork("outline", { project: "demo" }));
        client.setQueryData(workKeys.method("outline", { project: "demo" }), await outline());
        const order = async () =>
            (await outline()).nodes.filter((entry) => entry.depth === 1).map((entry) => entry.title);
        const params = { ref: c, before: a };
        const plan = await planUndo(client, "move", params, {});
        const entry = plan?.(await writeWork(client, "move", { params }));

        if (entry?.redo === undefined) {
            throw new Error("a move has an undo and a redo");
        }

        return { parent, a, b, c, order, undo: entry.undo, redo: entry.redo };
    }

    test("a move under the same parent is taken back and made again", async () => {
        const { order, undo, redo } = await reordered();
        expect(await order()).toEqual(["c", "a", "b"]);
        expect(await undo()).toBeUndefined();
        expect(await order()).toEqual(["a", "b", "c"]);
        expect(await redo()).toBeUndefined();
        expect(await order()).toEqual(["c", "a", "b"]);
    });

    test("two moves are taken back in turn, with an item of another project between two siblings", async () => {
        const parent = await added("parent");
        const [l, u, v, x] = [await added("l"), await added("u"), await added("v"), await added("x")];

        for (const ref of [l, u, v, x]) {
            await other("move", { ref, parent });
        }

        const outsider = await added("outsider");
        await other("move", { ref: outsider, project: "elsewhere" });
        await other("move", { ref: outsider, after: l, before: u });
        const client = new QueryClient();
        const outline = async () => unwrapWork("outline", await callWork("outline", { project: "demo" }));
        const order = async () =>
            (await outline()).nodes.filter((entry) => entry.depth === 1).map((entry) => entry.title);
        const moved = async (params: { ref: string; before?: string; after?: string }) => {
            client.setQueryData(workKeys.method("outline", { project: "demo" }), await outline());
            const plan = await planUndo(client, "move", params, {});
            return plan?.(await writeWork(client, "move", { params }));
        };

        const first = await moved({ ref: x, before: u });
        const second = await moved({ ref: x, after: v });

        expect(await second?.undo()).toBeUndefined();
        expect(await first?.undo()).toBeUndefined();
        expect(await order()).toEqual(["l", "u", "v", "x"]);
        expect(await first?.redo?.()).toBeUndefined();
        expect(await second?.redo?.()).toBeUndefined();
        expect(await order()).toEqual(["l", "u", "v", "x"]);
    });

    /** Four items under one parent with an item of another project between two, so an undo lands a new rank. */
    async function crowded() {
        const parent = await added("parent");
        const [l, u, v, x] = [await added("l"), await added("u"), await added("v"), await added("x")];

        for (const ref of [l, u, v, x]) {
            await other("move", { ref, parent });
        }

        const outsider = await added("outsider");
        await other("move", { ref: outsider, project: "elsewhere" });
        await other("move", { ref: outsider, after: l, before: u });
        const client = new QueryClient();
        const outline = async () => unwrapWork("outline", await callWork("outline", { project: "demo" }));
        client.setQueryData(workKeys.method("outline", { project: "demo" }), await outline());
        const order = async () =>
            (await outline()).nodes.filter((entry) => entry.depth === 1).map((entry) => entry.title);
        const moves = [
            { ref: x, before: u },
            { ref: x, after: v },
        ];
        const write = (params: (typeof moves)[number]) =>
            writeWork(client, "move", { params, optimistic: (cached) => moveInOutline(cached, params) });
        return { client, order, moves, write };
    }

    for (const together of [false, true]) {
        const when = together ? "while the first is unanswered" : "before the outline is read again";

        test(`two moves are taken back in turn when the second is planned ${when}`, async () => {
            const { client, order, moves, write } = await crowded();
            // Each entry is made from its reply as the reply comes, as a write of the page does it.
            const planned = await planUndo(client, "move", moves[0], {});
            let first = together ? undefined : planned?.(await write(moves[0]));

            if (together) {
                // The optimistic place of the first, which is all the second plan can read.
                client.setQueriesData<OutlineResult>({ queryKey: workKeys.of("outline") }, (old) =>
                    old === undefined ? old : moveInOutline(old, moves[0])
                );
            }

            const next = await planUndo(client, "move", moves[1], {});
            first ??= planned?.(await write(moves[0]));
            const second = next?.(await write(moves[1]));

            expect(await second?.undo()).toBeUndefined();
            expect(await first?.undo()).toBeUndefined();
            expect(await order()).toEqual(["l", "u", "v", "x"]);
        });
    }

    test("a later reorder under the same parent stays", async () => {
        const { b, c, order, undo } = await reordered();
        await other("move", { ref: c, after: b });

        expect(await undo()).toEqual({ kept: ['the place of "c"'] });
        expect(await order()).toEqual(["a", "b", "c"]);
    });

    test("the store refuses a move whose item was reordered between the read and the write", async () => {
        const { a, c } = await reordered();
        const held = ((await other("show", { ref: c })) as { item: { rank: string } }).item.rank;
        await other("move", { ref: c, after: a });
        const reply = await serve("move", { ref: c, before: a, ifRank: held }, session);

        expect(reply.diagnostics.map((one) => one.code)).toEqual(["MOVE_STALE"]);

        const elsewhere = await serve("move", { ref: c, before: a, ifParent: null }, session);
        expect(elsewhere.diagnostics.map((one) => one.code)).toEqual(["MOVE_STALE"]);
    });

    test("the reorder of a handoff member is taken back and made again", async () => {
        const [a, b, parent] = [await added("a"), await added("b"), await added("parent")];
        await other("handoff", { title: "pack", from: [a, b] });
        const client = new QueryClient();
        const outline = async () => unwrapWork("outline", await callWork("outline", { project: "demo" }));
        client.setQueryData(workKeys.method("outline", { project: "demo" }), await outline());
        const params = { ref: b, before: a };
        const plan = await planUndo(client, "move", params, {});
        const entry = plan?.(await writeWork(client, "move", { params }));
        const rank = async (ref: string) => ((await other("show", { ref })) as ShowResult).item.rank ?? "";
        const before = async () => (await rank(b)) < (await rank(a));

        expect(await before()).toBe(true);
        expect(await entry?.undo()).toBeUndefined();
        expect(await before()).toBe(false);
        expect(await entry?.redo?.()).toBeUndefined();
        expect(await before()).toBe(true);

        await other("move", { ref: b, parent });
        expect(await entry?.undo()).toEqual({ kept: ['the place of "b"'] });
    });

    test("the undo of a first member takes its neighbour from its own handoff", async () => {
        const [a, b, c] = [await added("a"), await added("b"), await added("c")];
        await other("handoff", { title: "first pack", from: [c] });
        await other("handoff", { title: "second pack", from: [a, b] });
        const client = new QueryClient();
        const outline = async () => unwrapWork("outline", await callWork("outline", { project: "demo" }));
        client.setQueryData(workKeys.method("outline", { project: "demo" }), await outline());
        const params = { ref: a, after: b };
        const plan = await planUndo(client, "move", params, {});
        const entry = plan?.(await writeWork(client, "move", { params }));
        const rank = async (ref: string) => ((await other("show", { ref })) as ShowResult).item.rank ?? "";

        expect(await entry?.undo()).toBeUndefined();
        expect((await rank(a)) < (await rank(b))).toBe(true);
    });

    async function commented() {
        const ref = await added("talked about");
        await other("comment", { ref, text: "first words" });
        const log = async () => ((await other("show", { ref })) as ShowResult).log;
        const comment = String((await log()).find((change) => change.kind === "commented")?.seq);
        await other("commentEdit", { ref, comment, text: "my words" });
        const text = async () => {
            const line = (await log()).find((change) => change.kind === "commented");
            return Reflect.get(Object(line?.payload), "text") as string;
        };
        return { ref, comment, text };
    }

    test("a comment edit is taken back, and a later edit stays", async () => {
        const { ref, comment, text } = await commented();
        const back = { ref, comment, written: "my words", target: "first words" };
        expect(await restoreComment(new QueryClient(), back)).toBeUndefined();
        expect(await text()).toBe("first words");

        await other("commentEdit", { ref, comment, text: "newer words" });
        expect(await restoreComment(new QueryClient(), back)).toEqual({ kept: ["the comment"] });
        expect(await text()).toBe("newer words");
    });

    test("an edit between the undo's read and its write is refused by the store", async () => {
        const { ref, comment, text } = await commented();
        const door = globalThis.fetch;
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const reply = await door(input, init);

                if (String(input).endsWith("/show")) {
                    await other("commentEdit", { ref, comment, text: "raced words" });
                }

                return reply;
            },
            { preconnect: realFetch.preconnect }
        );
        const back = { ref, comment, written: "my words", target: "first words" };

        expect(await restoreComment(new QueryClient(), back)).toEqual({ kept: ["the comment"] });
        globalThis.fetch = door;
        expect(await text()).toBe("raced words");
    });

    test("a tag fact is taken back, and a change between the read and the write stays", async () => {
        const facts = async () => {
            const { tags } = (await other("tags", { all: true })) as { tags: { saved: boolean; color?: string }[] };
            return [tags[0]?.saved, tags[0]?.color];
        };
        const back = {
            project: "",
            name: "perf",
            scope: "",
            written: { color: "red" },
            target: { color: null },
        };
        await other("tagSet", { name: "perf", saved: true, color: "red" });
        expect(await restoreTagFacts(new QueryClient(), back)).toEqual({ kept: [] });
        expect(await facts()).toEqual([true, undefined]);

        await other("tagSet", { name: "perf", color: "red" });
        const door = globalThis.fetch;
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const reply = await door(input, init);

                if (String(input).endsWith("/tags")) {
                    await other("tagSet", { name: "perf", color: "blue" });
                }

                return reply;
            },
            { preconnect: realFetch.preconnect }
        );
        expect(await restoreTagFacts(new QueryClient(), back)).toEqual({ kept: ['the colour of "perf"'] });
        globalThis.fetch = door;
        expect(await facts()).toEqual([true, "blue"]);
    });

    /** Runs `write` once, right after the undo's first read of `method`. */
    function raceAfter(method: string, write: () => Promise<unknown>): void {
        const door = globalThis.fetch;
        let raced = false;
        globalThis.fetch = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const reply = await door(input, init);

                if (!raced && String(input).endsWith(`/${method}`)) {
                    raced = true;
                    await write();
                }

                return reply;
            },
            { preconnect: realFetch.preconnect }
        );
    }

    async function tagRow(): Promise<TagRow> {
        return ((await other("tags", { all: true })) as { tags: TagRow[] }).tags[0];
    }

    test("a tag row is put back, and a note written between the read and the write stays", async () => {
        await other("tagSet", { name: "perf", saved: true, note: "speed work" });
        const before = await tagRow();
        await other("tagSet", { name: "perf", note: "mine" });
        const back = async () => ({ project: "", row: before, written: { ...(await tagRow()), note: "mine" } });

        expect(await restoreTagRow(new QueryClient(), await back())).toEqual([]);
        expect((await tagRow()).note).toBe("speed work");

        await other("tagSet", { name: "perf", note: "mine" });
        const held = await back();
        raceAfter("tags", () => other("tagSet", { name: "perf", note: "theirs" }));

        expect(await restoreTagRow(new QueryClient(), held)).toEqual(['the tag "perf"']);
        expect((await tagRow()).note).toBe("theirs");
    });

    test("an edit landing between the undo's read and its write is kept, not an error", async () => {
        const ref = await added("Old title");
        await other("edit", { ref, title: "New title" });
        const back = { ref, written: { title: "New title" }, restore: { title: "Old title" } };
        raceAfter("show", () => other("edit", { ref, title: "Their title" }));

        expect(await restoreEdit(new QueryClient(), back)).toEqual({ kept: ['the title of "New title"'] });
        expect(((await other("show", { ref })) as ShowResult).item.title).toBe("Their title");
    });

    test("a re-rank of a crowded spot leaves another move's undo able to run", async () => {
        const { a, b, c, order, undo, redo } = await reordered();
        const rank = async (ref: string) => ((await other("show", { ref })) as ShowResult).item.rank;
        const held = await rank(c);

        // Two items take turns right after c, until the keys at that spot grow too long and c is spread with them.
        for (let at = 0; at < 200 && (await rank(c)) === held; at++) {
            await other("move", { ref: at % 2 === 0 ? b : a, after: c });
        }

        expect(await rank(c)).not.toBe(held);
        const moved = await serve("move", { ref: c, before: a, ifRank: held }, session);
        expect(moved.diagnostics.map((one) => one.code)).toEqual([]);
        expect(await undo()).toBeUndefined();
        expect(await redo()).toBeUndefined();

        // A real reorder after the re-rank still stays.
        await other("move", { ref: c, after: b });
        expect(await undo()).toEqual({ kept: ['the place of "c"'] });
        expect((await order()).length).toBe(3);
    });

    test("tagSet refuses a saved state the tag no longer holds", async () => {
        await other("tagSet", { name: "perf", saved: true });
        const reply = await serve("tagSet", { name: "perf", saved: true, ifSaved: false }, session);

        expect(reply.diagnostics.map((one) => one.code)).toEqual(["TAG_STALE"]);
        expect(reply.diagnostics[0]).toMatchObject({ field: "ifSaved" });
    });
});
