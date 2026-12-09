import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import type { Item } from "@genesiscz/utils/work/model/item";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { createWorkFeed, type WorkChange } from "@genesiscz/utils/work/store/feed";
import { selectChanges } from "@genesiscz/utils/work/store/rows";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { createWorkHttpHandler } from "./http";

const ORIGIN = "http://127.0.0.1:3078";
const PROJECT = "WebDoorTest";
const feed = createWorkFeed({ pollMs: 3_600_000 });
const handler = createWorkHttpHandler({ allowedOrigins: [ORIGIN, "http://localhost:3078"], feed });

interface Ask {
    origin?: string | null;
    surface?: boolean;
    call?: Record<string, unknown>;
}

async function post(method: string, params: Record<string, unknown>, ask: Ask = {}): Promise<Response> {
    const origin = ask.origin === undefined ? ORIGIN : ask.origin;
    const response = await handler(
        new Request(`${ORIGIN}/api/work/call/${method}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(origin !== null ? { origin } : {}),
                ...(ask.surface === false ? {} : { "x-work-surface": "web" }),
            },
            body: SafeJSON.stringify({ params, call: { project: PROJECT, ...ask.call } }, { strict: true }),
        })
    );

    if (response === null) {
        throw new Error("the handler did not take the path");
    }

    return response;
}

async function data<T>(response: Response): Promise<T> {
    expect(response.status).toBe(200);
    const reply = (await response.json()) as Reply<T>;

    if (!reply.ok) {
        throw new Error(reply.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
    }

    return reply.data;
}

describe("the web door", () => {
    test("a write with the dashboard's origin and the surface header is the owner's at the surface web; a read sees it", async () => {
        const made = await data<{ items: Item[] }>(await post("add", { title: "from the web", type: "epic" }));
        const id = made.items[0].id;
        const child = await data<{ items: Item[] }>(await post("add", { title: "below", type: "task", parent: id }));
        const out = await data<OutlineResult>(await post("outline", { root: id }, { origin: null, surface: false }));
        expect(out.nodes.map((node) => node.ref)).toEqual([id, child.items[0].id]);

        const db = openWorkDb();

        try {
            expect(selectChanges(db, id)[0].actor).toMatchObject({ kind: "owner", harness: "web", project: PROJECT });
        } finally {
            db.close();
        }
    });

    test("a write is refused without the header, without an origin and from another origin; a read from another origin too", async () => {
        const params = { title: "never made", type: "task" };
        expect((await post("add", params, { surface: false })).status).toBe(403);
        expect((await post("add", params, { origin: null })).status).toBe(403);
        expect((await post("add", params, { origin: "https://example.com" })).status).toBe(403);
        expect((await post("list", {}, { origin: "https://example.com" })).status).toBe(403);
        const listed = await data<{ title: string }[]>(await post("list", { project: PROJECT, q: "never" }));
        expect(listed).toEqual([]);
    });

    test("a foreign host name, an unknown method, bad params and a path of another door", async () => {
        const rebound = await handler(new Request("http://evil.example:3078/api/work/healthz"));
        expect(rebound?.status).toBe(403);
        expect((await post("nope", {})).status).toBe(400);
        const bad = await post("add", { title: "", type: "no-such-type" });
        expect(bad.status).toBe(400);
        expect(await bad.json()).toMatchObject({ error: "params" });
        expect(await handler(new Request(`${ORIGIN}/api/other`))).toBeNull();
        expect((await handler(new Request(`${ORIGIN}/api/work/call/list`)))?.status).toBe(405);
        const health = await handler(new Request(`${ORIGIN}/api/work/healthz`));
        expect(await health?.json()).toMatchObject({ ok: true });
    });

    test("the events stream says hello, then reports a write with its item and its request id", async () => {
        const abort = new AbortController();
        const response = await handler(new Request(`${ORIGIN}/api/work/events`, { signal: abort.signal }));
        expect(response?.headers.get("content-type")).toBe("text/event-stream");
        const reader = response?.body?.getReader();
        const decoder = new TextDecoder();
        const next = async (): Promise<string> => decoder.decode((await reader?.read())?.value);

        expect(await next()).toStartWith("event: hello\ndata: {");
        const made = await data<{ items: Item[] }>(
            await post("add", { title: "heard by the tab", type: "task" }, { call: { request: "web-req-1" } })
        );
        feed.check();
        const event = await next();
        expect(event).toStartWith("event: changed\n");
        expect(SafeJSON.parse(event.split("data: ")[1], { strict: true })).toMatchObject({
            items: [made.items[0].id],
            requests: ["web-req-1"],
        });
        abort.abort();
    });

    test("the timer alone reports a write of another connection: the feed watches no folder", async () => {
        const polled = createWorkFeed({ pollMs: 100 });
        const heard = new Promise<WorkChange>((resolve) => {
            const stop = polled.subscribe((change) => {
                stop();
                resolve(change);
            });
        });
        const made = await data<{ items: Item[] }>(await post("add", { title: "heard by the timer", type: "task" }));
        const change = await Promise.race([heard, Bun.sleep(3000).then(() => null)]);
        expect(change?.items).toContain(made.items[0].id);
    });
});

describe("attachments through the web door (ADR 0059)", () => {
    async function attach(
        id: string,
        bytes: Uint8Array<ArrayBuffer>,
        ask: { surface?: boolean } = {}
    ): Promise<Response> {
        const response = await handler(
            new Request(`${ORIGIN}/api/work/attach/${id}?name=${encodeURIComponent("shot one.png")}`, {
                method: "POST",
                headers: {
                    "content-type": "image/png",
                    origin: ORIGIN,
                    ...(ask.surface === false ? {} : { "x-work-surface": "web" }),
                },
                body: new Blob([bytes]),
            })
        );

        if (response === null) {
            throw new Error("the handler did not take the path");
        }

        return response;
    }

    test("a pasted file is copied into the store's folder, the item points at the copy, and the door serves it", async () => {
        const made = await data<{ items: Item[] }>(await post("add", { title: "with a screenshot", type: "bug" }));
        const id = made.items[0].id;
        const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

        expect((await attach(id, bytes, { surface: false })).status).toBe(403);
        await data<{ items: Item[] }>(await attach(id, bytes));

        const shown = await data<{ pointers: { kind: string; target: string; meta?: Record<string, string> }[] }>(
            await post("show", { ref: id }, { origin: null, surface: false })
        );
        const file = shown.pointers.find((pointer) => pointer.kind === "file");
        expect(file?.target).toContain(`/work/attachments/${id}/`);
        expect(file?.target.endsWith("-shot-one.png")).toBe(true);
        expect(file?.meta).toEqual({ label: "shot one.png", mime: "image/png" });

        const name = file?.target.split("/").at(-1) ?? "";
        const served = await handler(new Request(`${ORIGIN}/api/work/attachment/${id}/${name}`));
        expect(served?.status).toBe(200);
        expect(new Uint8Array((await served?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(bytes);

        const escaped = await handler(new Request(`${ORIGIN}/api/work/attachment/${id}/..%2F..%2Fwork.db`));
        expect(escaped?.status).toBe(404);

        await data(await post("unpoint", { ref: id, kind: "file", target: file?.target ?? "" }));
        const after = await data<{ pointers: unknown[] }>(
            await post("show", { ref: id }, { origin: null, surface: false })
        );
        expect(after.pointers).toEqual([]);

        // The copy went with its last pointer (w_tgovp3em).
        expect(existsSync(file?.target ?? "")).toBe(false);
        const gone = await handler(new Request(`${ORIGIN}/api/work/attachment/${id}/${name}`));
        expect(gone?.status).toBe(404);
    });

    test("a copy that another item still points at stays when one pointer goes (w_tgovp3em)", async () => {
        const first = (await data<{ items: Item[] }>(await post("add", { title: "first holder", type: "bug" })))
            .items[0];
        const second = (await data<{ items: Item[] }>(await post("add", { title: "second holder", type: "bug" })))
            .items[0];
        await data(await attach(first.id, new Uint8Array([137, 80, 78, 71, 9, 9])));
        const shown = await data<{ pointers: { kind: string; target: string }[] }>(
            await post("show", { ref: first.id }, { origin: null, surface: false })
        );
        const target = shown.pointers.find((pointer) => pointer.kind === "file")?.target ?? "";
        await data(await post("point", { ref: second.id, kind: "file", target }));

        await data(await post("unpoint", { ref: first.id, kind: "file", target }));
        expect(existsSync(target)).toBe(true);

        await data(await post("unpoint", { ref: second.id, kind: "file", target }));
        expect(existsSync(target)).toBe(false);
    });
});
