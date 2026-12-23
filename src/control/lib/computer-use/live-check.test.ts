import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";
import { checkSchema, runCheck } from "./live-check";
import { readDrive } from "./live-contract";

let folder: string;
let server: ReturnType<typeof Bun.serve>;
let expressions: string[] = [];

/** A web server that also answers as a browser with one tab. */
beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "live-check-"));
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request, self) {
            const { pathname } = new URL(request.url);
            if (pathname === "/tab") {
                return self.upgrade(request, { data: undefined })
                    ? undefined
                    : new Response("no socket", { status: 400 });
            }
            if (pathname === "/json" || pathname === "/json/list") {
                const socket = `ws://127.0.0.1:${self.port}/tab`;
                return Response.json([
                    {
                        id: "1",
                        type: "page",
                        title: "Shop",
                        url: "https://shop.example/cart",
                        webSocketDebuggerUrl: socket,
                    },
                ]);
            }

            if (pathname === "/moved") {
                return new Response(null, { status: 302, headers: { location: "/ready" } });
            }

            return pathname === "/ready" ? new Response("order 12 is paid") : new Response("nothing", { status: 404 });
        },
        websocket: {
            message(socket, message) {
                const { id, method, params } = SafeJSON.parse(String(message), { strict: true }) as {
                    id: number;
                    method: string;
                    params?: { expression?: string };
                };
                if (method !== "Runtime.evaluate") {
                    socket.send(SafeJSON.stringify({ id, result: {} }));
                    return;
                }
                expressions.push(params?.expression ?? "");
                if (params?.expression === "cart.stuck") {
                    return;
                }

                socket.send(
                    SafeJSON.stringify({ id, result: { result: { value: params?.expression === "cart.empty" } } })
                );
            },
        },
    });
});
afterAll(() => {
    server.stop(true);
    rmSync(folder, { recursive: true, force: true });
});

const ask = (check: z.input<typeof checkSchema>) =>
    runCheck(checkSchema.parse(check), { signal: new AbortController().signal, timeoutMs: 10_000 });
const say = (code: string) => [process.execPath, "-e", code];

test("a command passes by its exit code and its output", async () => {
    expect(await ask({ kind: "command", run: say("console.log('3 passed')") })).toMatchObject({
        passed: true,
        output: "3 passed\n",
    });
    expect(await ask({ kind: "command", run: say("console.log('3 passed')"), contains: "4 passed" })).toMatchObject({
        passed: false,
        summary: "the check command did not print the expected text",
    });
    expect(await ask({ kind: "command", run: say("process.exit(3)") })).toMatchObject({
        passed: false,
        summary: "the check command ended with 3, not 0",
    });
    expect(await ask({ kind: "command", run: say("process.exit(3)"), exit: 3 })).toMatchObject({ passed: true });
});

test("a command needs a yes from the caller", () => {
    const drive = { goal: "Run the tests", until: { kind: "command" as const, run: ["true"] } };
    expect(() => readDrive(drive)).toThrow("allow_command: true");
    expect(readDrive({ ...drive, allow_command: true })).toMatchObject({ check: { kind: "command", run: ["true"] } });
    expect(readDrive({ goal: "Save", until: { kind: "file", path: "/tmp/x" } }).until).toBeUndefined();
});

test("a file passes when it is there, has a text, or is gone", async () => {
    const path = join(folder, "report.csv");
    expect(await ask({ kind: "file", path })).toMatchObject({ passed: false, summary: "the file does not exist" });
    expect(await ask({ kind: "file", path, missing: true })).toMatchObject({ passed: true });
    writeFileSync(path, "name,total\nAlice,12\n");
    expect(await ask({ kind: "file", path, contains: "Alice,12" })).toMatchObject({ passed: true });
    expect(await ask({ kind: "file", path, contains: "Bob" })).toMatchObject({ passed: false });
    expect(await ask({ kind: "file", path, missing: true })).toMatchObject({ passed: false });
});

test("an address passes by its status and its text", async () => {
    const url = `http://127.0.0.1:${server.port}`;
    expect(await ask({ kind: "http", url: `${url}/ready`, contains: "is paid" })).toMatchObject({ passed: true });
    expect(await ask({ kind: "http", url: `${url}/other` })).toMatchObject({
        passed: false,
        summary: "the address answered 404, not 200",
    });
    expect(await ask({ kind: "http", url: "http://127.0.0.1:1/" })).toMatchObject({
        passed: false,
        summary: "the http check could not run",
    });
    expect(checkSchema.safeParse({ kind: "http", url: "file:///etc/hosts" }).success).toBe(false);
});

test("the deadline and a stop end a file check that waits for the file system", async () => {
    const stuck = () => new Promise<never>(() => {});
    const slow = spyOn(Bun, "file").mockReturnValue({ stat: stuck, text: stuck } as unknown as Bun.BunFile);
    try {
        const check = checkSchema.parse({ kind: "file", path: join(folder, "slow") });
        const signal = new AbortController().signal;
        expect(await runCheck(check, { signal, timeoutMs: 50 })).toMatchObject({
            passed: false,
            summary: "the file check could not run",
        });
        const stop = new AbortController();
        setTimeout(() => stop.abort(new Error("the user stopped it")), 20);
        await expect(runCheck(check, { signal: stop.signal, timeoutMs: 10_000 })).rejects.toThrow(
            "the user stopped it"
        );
    } finally {
        slow.mockRestore();
    }
});

test("the deadline of a page check also covers the way to the tab", async () => {
    const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
        const check = checkSchema.parse({ kind: "page", port: silent.port, expression: "cart.empty" });
        const started = performance.now();
        expect(await runCheck(check, { signal: new AbortController().signal, timeoutMs: 100 })).toMatchObject({
            passed: false,
            summary: "the page check could not run",
        });
        expect(performance.now() - started).toBeLessThan(2000);
    } finally {
        silent.stop(true);
    }
});

test("a redirect passes when the caller expects one, and is followed otherwise", async () => {
    const url = `http://127.0.0.1:${server.port}/moved`;
    expect(await ask({ kind: "http", url, status: 302 })).toMatchObject({ passed: true });
    expect(await ask({ kind: "http", url, contains: "is paid" })).toMatchObject({ passed: true });
});

test("a stop ends a page check that waits for the page", async () => {
    const stop = new AbortController();
    const check = checkSchema.parse({ kind: "page", url: "shop.example", port: server.port, expression: "cart.stuck" });
    setTimeout(() => stop.abort(new Error("the user stopped it")), 100);
    const started = performance.now();
    await expect(runCheck(check, { signal: stop.signal, timeoutMs: 3000 })).rejects.toThrow("the user stopped it");
    expect(performance.now() - started).toBeLessThan(2000);
});

test("a page passes by an expression in the tab the caller names", async () => {
    expressions = [];
    const page = { kind: "page" as const, url: "shop.example", port: server.port };
    expect(await ask({ ...page, expression: "cart.empty" })).toMatchObject({ passed: true, output: "true" });
    expect(await ask({ ...page, expression: "cart.full" })).toMatchObject({ passed: false });
    expect(expressions).toEqual(["cart.empty", "cart.full"]);
    expect(await ask({ ...page, url: "other.example", expression: "cart.empty" })).toMatchObject({
        passed: false,
        summary: "the page check could not run",
    });
});
