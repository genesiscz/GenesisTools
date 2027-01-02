import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmdirSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTimeout } from "@genesiscz/utils/async";
import * as cli from "@genesiscz/utils/cli";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { readProcessCommand } from "@genesiscz/utils/process-identity";
import { CHILD_STDIN_HIGH_WATER_BYTES, connectChildStdio } from "./child-stdio";
import { JSON_RPC_ERRORS, RPC_CANCELLED, RpcError } from "./errors";
import { failedCallLevel, LineBuffer, Outbox, RpcPeer, type RpcPeerOptions, type RpcProgress } from "./peer";
import {
    launchService,
    readLiveServiceEntry,
    type ServiceHost,
    type ServiceHostOptions,
    serviceEntryPath,
    serviceSocketPath,
    serviceWorkingDir,
    startServiceHost,
    stopService,
} from "./service-host";
import { RpcSocketClient, type RpcSocketClientOptions } from "./socket-client";
import { type RpcConnection, RpcSocketServer } from "./socket-server";

interface Role {
    role?: "host" | "client";
}

const opened: Array<{ close(): void }> = [];

afterEach(() => {
    for (const item of opened.splice(0)) {
        item.close();
    }
});

function serve(
    call: ConstructorParameters<typeof RpcSocketServer<Role>>[0]["call"],
    supersedes?: (method: string) => string | undefined
) {
    const socket = join(mkdtempSync(join(tmpdir(), "rpc-")), "s.sock");
    const connections: RpcConnection<Role>[] = [];
    const server = new RpcSocketServer<Role>({
        socket,
        state: () => ({}),
        call,
        ...(supersedes ? { supersedes } : {}),
        onOpen: (connection) => connections.push(connection),
        logScope: "rpc-test",
        label: "rpc test",
    });
    opened.push({
        close: () => {
            server.endConnections();
            server.stopListening();
        },
    });
    return { socket, server, connections };
}

const roleOf = (params: unknown): Role["role"] =>
    typeof params === "object" && params !== null && Reflect.get(params, "role") === "host" ? "host" : "client";

async function connect(socket: string, onRequest?: RpcSocketClientOptions["onRequest"]) {
    const client = await RpcSocketClient.connect({
        socket,
        logScope: "rpc-test",
        label: "rpc test",
        ...(onRequest ? { onRequest } : {}),
    });
    opened.push(client);
    return client;
}

test("error replies retain the remote stack and issue in both RPC dialects", async () => {
    for (const jsonrpcField of [true, false]) {
        const peer = new RpcPeer({
            write: (bytes) => bytes.length,
            handle: async () => null,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "fixture",
            dialect: { jsonrpcField },
        });
        const pending = peer.request("fixture");
        const rejected = pending.catch((error: unknown) => error);
        const stack = "Error: refused\n    at origin (/fixture/source.ts:12:3)";
        const issue = { tool: "fixture", title: "Original refusal" };
        peer.receive(
            Buffer.from(
                SafeJSON.stringify({
                    ...(jsonrpcField ? { jsonrpc: "2.0" } : {}),
                    id: 1,
                    error: { code: 1042, message: "refused", data: { reason: "fixture" }, stack, issue },
                }) + "\n"
            )
        );
        const error = await rejected;
        expect(error).toBeInstanceOf(RpcError);
        expect(error).toMatchObject({ code: 1042, message: "refused", data: { reason: "fixture" }, stack, issue });
        const legacy = peer.request("legacy").catch((error: unknown) => error);
        peer.receive(
            Buffer.from(
                SafeJSON.stringify({
                    ...(jsonrpcField ? { jsonrpc: "2.0" } : {}),
                    id: 2,
                    error: { code: 1043, message: "legacy" },
                }) + "\n"
            )
        );
        expect(await legacy).toMatchObject({ code: 1043, message: "legacy", issue: undefined });
        peer.close("done");
    }
});

test("a handler failure sends its cause stack and issue, and the peer answers the next request", async () => {
    const sent: string[] = [];
    const cause = new Error("capture failed");
    cause.stack = "Error: capture failed\n    at origin (/fixture/source.ts:12:3)";
    const peer = new RpcPeer({
        write: (bytes) => {
            sent.push(bytes.toString("utf8"));
            return bytes.length;
        },
        handle: async ({ method }) => {
            if (method === "fail") {
                throw new RpcError(
                    1042,
                    "refused",
                    { reason: "fixture" },
                    { cause, issue: { title: "Original refusal" } }
                );
            }
            return { ok: true };
        },
        invalid: "answer",
        log: logger.scoped("rpc-test").log,
        label: "fixture",
        tool: "fixture",
    });
    try {
        peer.receive(Buffer.from(`${SafeJSON.stringify({ jsonrpc: "2.0", id: 41, method: "fail" })}\n`));
        await peer.queue;
        expect(SafeJSON.parse(sent[0], { strict: true })).toEqual({
            jsonrpc: "2.0",
            id: 41,
            error: {
                code: 1042,
                message: "refused",
                data: { reason: "fixture" },
                stack: cause.stack,
                issue: { tool: "fixture", title: "Original refusal" },
            },
        });
        peer.receive(Buffer.from(`${SafeJSON.stringify({ jsonrpc: "2.0", id: 42, method: "next" })}\n`));
        await peer.queue;
        expect(SafeJSON.parse(sent[1], { strict: true })).toEqual({ jsonrpc: "2.0", id: 42, result: { ok: true } });
    } finally {
        peer.close("done");
    }
});

test("an outgoing error reply carries stack and issue only with errorEvidence, whatever the jsonrpc field says", async () => {
    const cause = new Error("capture failed");
    cause.stack = "Error: capture failed\n    at origin (/fixture/source.ts:12:3)";

    for (const errorEvidence of [true, false]) {
        for (const jsonrpcField of [true, false]) {
            const sent: string[] = [];
            const peer = new RpcPeer({
                write: (bytes) => {
                    sent.push(bytes.toString("utf8"));
                    return bytes.length;
                },
                handle: async () => {
                    throw new RpcError(
                        1042,
                        "refused",
                        { reason: "fixture" },
                        { cause, issue: { title: "Original refusal" } }
                    );
                },
                invalid: "answer",
                log: logger.scoped("rpc-test").log,
                label: "fixture",
                tool: "fixture",
                dialect: { errorEvidence, jsonrpcField },
            });

            try {
                const call = { id: 5, method: "fail", ...(jsonrpcField ? { jsonrpc: "2.0" } : {}) };
                peer.receive(Buffer.from(`${SafeJSON.stringify(call)}\n`));
                await peer.queue;
                const error = Reflect.get(SafeJSON.parse(sent[0] ?? "", { strict: true }), "error");

                expect(error).toMatchObject({ code: 1042, message: "refused", data: { reason: "fixture" } });
                expect("stack" in error).toBe(errorEvidence);
                expect("issue" in error).toBe(errorEvidence);
            } finally {
                peer.close("done");
            }
        }
    }
});

describe("the supersede lane of a peer", () => {
    function lanePeer(handle: RpcPeerOptions["handle"]) {
        const replies = new Map<unknown, unknown>();
        const peer = new RpcPeer({
            write: (bytes) => {
                for (const line of bytes.toString("utf8").split("\n").filter(Boolean)) {
                    const reply = SafeJSON.parse(line, { strict: true });
                    replies.set(Reflect.get(reply, "id"), Reflect.get(reply, "error") ?? Reflect.get(reply, "result"));
                }

                return bytes.length;
            },
            handle,
            supersedes: (method) => (method === "cut" ? "cut" : undefined),
            ahead: (method) => method === "stop",
            aside: (method) => method.startsWith("read"),
            invalid: "answer",
            log: logger.scoped("rpc-test").log,
            label: "fixture",
        });
        const frame = (id: number, method: string) =>
            `${SafeJSON.stringify({ jsonrpc: "2.0", id, method, params: { n: id } })}\n`;
        return { peer, replies, frame };
    }

    test("a Stop is answered while the call before it still runs, and every other call waits for its turn", async () => {
        const slow = Promise.withResolvers<void>();
        const { peer, replies, frame } = lanePeer(async ({ method }) => {
            await (method === "load" ? slow.promise : undefined);
            return method;
        });
        peer.receive(Buffer.from(frame(1, "load") + frame(2, "status") + frame(3, "stop")));
        await Bun.sleep(5);
        expect([...replies]).toEqual([[3, "stop"]]);
        slow.resolve();
        await withTimeout(peer.queue, 5_000);
        expect([...replies]).toEqual([
            [3, "stop"],
            [1, "load"],
            [2, "status"],
        ]);
    });

    test("the calls after a long read go on, and the next long read waits for it and starts in its turn", async () => {
        const slow = Promise.withResolvers<void>();
        const first = Promise.withResolvers<void>();
        const started: string[] = [];
        const { peer, replies, frame } = lanePeer(async ({ method }) => {
            started.push(method);
            await (method === "edit one" ? first.promise : method === "read one" ? slow.promise : undefined);
            return method;
        });
        peer.receive(
            Buffer.from(frame(1, "edit one") + frame(2, "read one") + frame(3, "read two") + frame(4, "edit two"))
        );
        await Bun.sleep(5);
        expect(started).toEqual(["edit one"]);
        first.resolve();
        await Bun.sleep(5);
        expect([...replies.values()]).toEqual(["edit one", "edit two"]);
        expect(started).not.toContain("read two");
        slow.resolve();
        await Bun.sleep(5);
        expect([...replies.values()]).toEqual(["edit one", "edit two", "read one", "read two"]);
    });

    test("a call beside the queue that is refused at once is only answered", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-ahead-"));
        const refuse = async () => {
            throw new RpcError(1042, "refused at once");
        };
        const server = new RpcSocketServer<object>({
            socket: join(dir, "s"),
            state: () => ({}),
            // The refusal comes back through a second async function, which looks at it one turn later.
            call: async () => refuse(),
            ahead: () => true,
            logScope: "rpc-test",
            label: "fixture",
        });

        try {
            const client = await RpcSocketClient.connect({
                socket: join(dir, "s"),
                logScope: "rpc-test",
                label: "fixture",
            });
            await expect(client.call("stop")).rejects.toThrow("refused at once");
            await expect(client.call("stop")).rejects.toThrow("refused at once");
            client.close();
        } finally {
            server.endConnections();
            server.stopListening();
        }
    });

    test("a newer call cancels the one that runs and the one that waits; the waiting one never starts", async () => {
        const started: number[] = [];
        const firstStarted = Promise.withResolvers<void>();
        const { peer, replies, frame } = lanePeer(async ({ method, params }, context) => {
            const n = Number(Reflect.get(Object(params), "n"));
            started.push(n);

            if (method === "cut" && n < 3) {
                firstStarted.resolve();
                await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
            }

            return { n };
        });

        try {
            peer.receive(Buffer.from(frame(1, "cut")));
            await withTimeout(firstStarted.promise, 5_000);
            // One chunk: the second call waits behind the first when the third arrives, whatever the timing.
            peer.receive(Buffer.from(frame(2, "cut") + frame(3, "cut")));
            peer.receive(Buffer.from(frame(4, "status")));
            await withTimeout(peer.queue, 5_000);

            expect([1, 2].map((id) => Reflect.get(Object(replies.get(id)), "code"))).toEqual([
                RPC_CANCELLED,
                RPC_CANCELLED,
            ]);
            expect(replies.get(3)).toEqual({ n: 3 });
            expect(replies.get(4)).toEqual({ n: 4 });
            expect(started).toEqual([1, 3, 4]);
        } finally {
            peer.close("done");
        }
    });

    test("a handler whose promise settles inside its abort listener still answers RPC_CANCELLED", async () => {
        const firstStarted = Promise.withResolvers<void>();
        const { peer, replies, frame } = lanePeer(({ params }, context) => {
            if (Reflect.get(Object(params), "n") === 1) {
                firstStarted.resolve();
                return new Promise((resolve) =>
                    context.signal.addEventListener("abort", () => resolve({ late: true }), { once: true })
                );
            }

            return Promise.resolve({ n: 2 });
        });

        try {
            peer.receive(Buffer.from(frame(1, "cut")));
            await withTimeout(firstStarted.promise, 5_000);
            peer.receive(Buffer.from(frame(2, "cut")));
            await withTimeout(peer.queue, 5_000);

            expect(Reflect.get(Object(replies.get(1)), "code")).toBe(RPC_CANCELLED);
            expect(replies.get(2)).toEqual({ n: 2 });
        } finally {
            peer.close("done");
        }
    });
});

describe("the JSON-RPC socket server, both directions", () => {
    test("the server asks a client that said hello as host, and the reply comes back by id", async () => {
        const { socket, connections } = serve(async ({ method, params, connection }) => {
            if (method === "hello") {
                connection.state.role = roleOf(params);
                return { ok: true };
            }

            const host = connections.find((each) => each.state.role === "host");

            if (!host) {
                throw new RpcError(1017, "no host");
            }

            return host.request("render.still", params);
        });
        const host = await connect(socket, async ({ method, params }) => ({ method, echoed: params }));
        await host.call("hello", { role: "host" });
        const caller = await connect(socket);

        expect(await caller.call<unknown>("render.still", { atSeconds: 2 })).toEqual({
            method: "render.still",
            echoed: { atSeconds: 2 },
        });
        expect(connections.map((each) => each.state.role)).toEqual(["host", undefined]);
        // The kernel names the process of each connection; Windows answers null.
        const own = process.platform === "win32" ? null : process.pid;
        expect(connections.map((each) => each.peerPid)).toEqual([own, own]);
    });

    test("progress restarts the caller's deadline and reaches it; a cancel stops the other side's work", async () => {
        const { socket, connections } = serve(async () => null);
        const started = Promise.withResolvers<void>();
        const stopped = Promise.withResolvers<void>();
        const client = await connect(socket, async (incoming, context) => {
            if (incoming.method === "slow") {
                for (const fraction of [0.25, 0.5]) {
                    context.progress({ fraction, label: "rendering" });
                }

                return { done: true };
            }

            started.resolve();
            await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
            stopped.resolve();
            return { late: true };
        });
        await client.call("subscribe", {});
        const [connection] = connections;
        const updates: RpcProgress[] = [];
        // Which deadlines run, not how long the work takes: a margin of a few milliseconds fails on a busy Mac.
        const DEADLINE_MS = 60_003;
        const running: unknown[] = [];
        const seen: Array<{ started: number; running: number }> = [];
        let begun = 0;
        const [start, end] = [globalThis.setTimeout, globalThis.clearTimeout];
        const starts = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
            const timer = start(run, ms);

            if (ms === DEADLINE_MS) {
                begun++;
                running.push(timer);
            }

            return timer;
        }) as typeof setTimeout);
        const ends = spyOn(globalThis, "clearTimeout").mockImplementation(((timer?: Timer) => {
            if (running.includes(timer)) {
                running.splice(running.indexOf(timer), 1);
            }

            end(timer);
        }) as typeof clearTimeout);

        try {
            const slow = connection.request<unknown>(
                "slow",
                {},
                {
                    timeoutMs: DEADLINE_MS,
                    onProgress: (update) => {
                        updates.push(update);
                        seen.push({ started: begun, running: running.length });
                    },
                }
            );
            expect(await slow).toEqual({ done: true });
        } finally {
            starts.mockRestore();
            ends.mockRestore();
        }

        // Each progress ended the deadline before it and began a new one, and the answer ended the last.
        expect(seen).toEqual([
            { started: 2, running: 1 },
            { started: 3, running: 1 },
        ]);
        expect(running).toEqual([]);
        expect(updates).toEqual([
            { fraction: 0.25, label: "rendering" },
            { fraction: 0.5, label: "rendering" },
        ]);

        const controller = new AbortController();
        const waiting = connection.request("export", {}, { signal: controller.signal });
        await started.promise;
        controller.abort();
        await expect(waiting).rejects.toMatchObject({ code: RPC_CANCELLED });
        await stopped.promise;
    });

    test("a client's cancel answers its running call with 1013 and the next call still runs", async () => {
        const { socket } = serve(async ({ method, context }) => {
            if (method === "export") {
                await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
            }

            return { method };
        });
        const client = await connect(socket);
        const controller = new AbortController();
        const exporting = client.call("export", {}, { signal: controller.signal });
        await Bun.sleep(10);
        controller.abort();

        await expect(exporting).rejects.toMatchObject({ code: RPC_CANCELLED });
        expect(await client.call<unknown>("status")).toEqual({ method: "status" });
    });

    test("a newer call of a supersede lane on the socket cancels the older one that runs", async () => {
        const started: number[] = [];
        const firstStarted = Promise.withResolvers<void>();
        const { socket } = serve(
            async ({ method, params, context }) => {
                const n = Number(Reflect.get(Object(params), "n"));
                started.push(n);

                if (n === 1) {
                    firstStarted.resolve();
                    await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
                }

                return { method, n };
            },
            (method) => (method === "cut" ? "cut" : undefined)
        );
        const client = await connect(socket);
        const first = client.call("cut", { n: 1 });
        await withTimeout(firstStarted.promise, 5_000);
        const second = client.call("cut", { n: 2 });

        const outcomes = await Promise.allSettled([first, second]);
        const status = await client.call<unknown>("status", { n: 3 });

        expect(
            outcomes.map((one) => (one.status === "fulfilled" ? one.value : Reflect.get(one.reason, "code")))
        ).toEqual([RPC_CANCELLED, { method: "cut", n: 2 }]);
        expect(status).toEqual({ method: "status", n: 3 });
        expect(started).toEqual([1, 2, 3]);
    });

    test("a client that goes rejects the server's waiting request", async () => {
        const { socket, connections } = serve(async () => null);
        const client = await connect(socket, async () => new Promise(() => undefined));
        await client.call("subscribe", {});
        const waiting = connections[0].request("render.export", {});
        client.close();

        await expect(waiting).rejects.toThrow();
    });
});

test("disconnect settles an abort-ignoring handler and skips queued mutations", async () => {
    const started = Promise.withResolvers<void>();
    const calls: string[] = [];
    const peer = new RpcPeer({
        write: (bytes) => bytes.length,
        invalid: "answer",
        log: logger.scoped("rpc-test").log,
        label: "test",
        handle: async ({ method }) => {
            calls.push(method);
            started.resolve();
            return new Promise(() => undefined);
        },
    });
    peer.receive(Buffer.from('{"jsonrpc":"2.0","id":1,"method":"hang"}\n{"jsonrpc":"2.0","id":2,"method":"mutate"}\n'));
    await started.promise;
    peer.close("disconnected");
    await peer.queue;
    expect(calls).toEqual(["hang"]);
});

// An internal RpcError (a failed live microphone change) and a refused notification were logged at debug only, so
// neither reached the console; a notification gets no reply, so nobody heard of it.
test("a failed call is a warning when it is internal, info for a notification, and debug for a refused request", () => {
    const refused = new RpcError(1001, "no such display");
    expect(failedCallLevel(refused, false)).toBe("debug");
    expect(failedCallLevel(refused, true)).toBe("info");
    expect(failedCallLevel(new RpcError(JSON_RPC_ERRORS.internal, "the mic did not change"), false)).toBe("warn");
    expect(failedCallLevel(new Error("boom"), false)).toBe("warn");
});

test("a peer logs a refused notification at info and a refused request at debug", async () => {
    const log = logger.scoped("rpc-test").log;
    const info = spyOn(log, "info");
    const debug = spyOn(log, "debug");
    try {
        const peer = new RpcPeer({
            write: (bytes) => bytes.length,
            invalid: "answer",
            log,
            label: "test",
            handle: async () => {
                throw new RpcError(1001, "no such display");
            },
        });
        peer.receive(
            Buffer.from('{"jsonrpc":"2.0","method":"audio.mute"}\n{"jsonrpc":"2.0","id":1,"method":"audio.mute"}\n')
        );
        await peer.queue;
        expect(info.mock.calls.map((call) => call[1])).toContain("test call refused");
        expect(debug.mock.calls.map((call) => call[1])).toContain("test call refused");
    } finally {
        info.mockRestore();
        debug.mockRestore();
    }
});

test("RPC frames are bounded across fragments and normal lines still decode", () => {
    const lines = new LineBuffer();
    expect(lines.push(Buffer.from("ok\npart"))).toEqual(["ok"]);
    expect(lines.push(Buffer.from("ial\n"))).toEqual(["partial"]);
    lines.push(Buffer.alloc(8 * 1024 * 1024, 97));
    expect(() => lines.push(Buffer.from("a"))).toThrow("exceeds");
});

test("an oversized socket frame ends both adapters and removes the server connection", async () => {
    const socket = join(mkdtempSync(join(tmpdir(), "rpc-limit-")), "s.sock");
    let closes = 0;
    const server = new RpcSocketServer({
        socket,
        state: () => ({}),
        call: async () => null,
        logScope: "rpc-test",
        label: "rpc limit",
        onClose: () => {
            closes++;
        },
    });
    opened.push({
        close: () => {
            server.endConnections();
            server.stopListening();
        },
    });
    const client = await connect(socket);
    const closed = Promise.withResolvers<void>();
    let notifications = 0;
    client.onClose(() => {
        notifications++;
        closed.resolve();
    });
    client.notify("oversized", { text: "a".repeat(8 * 1024 * 1024) });
    await closed.promise;
    expect(client.closed).toBe(true);
    expect(server.connections).toHaveLength(0);
    expect(closes).toBe(1);
    expect(notifications).toBe(1);
});

test("an oversized server frame closes the client and rejects its pending call once", async () => {
    const { socket, connections } = serve(async () => new Promise(() => undefined));
    const client = await connect(socket);
    const closed = Promise.withResolvers<void>();
    let notifications = 0;
    client.onClose(() => {
        notifications++;
        closed.resolve();
    });
    const pending = client.call("hang").catch((error: unknown) => error);
    connections[0].notify("oversized", { text: "a".repeat(8 * 1024 * 1024) });
    await closed.promise;
    expect(client.closed).toBe(true);
    expect(await pending).toBeInstanceOf(Error);
    expect(notifications).toBe(1);
});

describe("the outbox of a reader that stops reading", () => {
    test("holds what the socket did not take and sends it, in order, on the next drain", () => {
        let room = 0;
        const sent: string[] = [];
        const outbox = new Outbox((bytes) => {
            const taken = Math.min(room, bytes.length);
            sent.push(bytes.subarray(0, taken).toString());
            room -= taken;
            return taken;
        });
        outbox.send("one\n");
        outbox.send("two\n");
        expect(outbox.pending).toBe(8);

        room = 6;
        outbox.flush();
        expect(sent.join("")).toBe("one\ntw");
        expect(outbox.pending).toBe(2);

        room = 100;
        outbox.flush();
        expect(sent.join("")).toBe("one\ntwo\n");
        expect(outbox.pending).toBe(0);
    });

    test("past its limit it reports once and drops that message and every later one", () => {
        const full: number[] = [];
        const outbox = new Outbox(
            () => 0,
            (bytes) => full.push(bytes),
            10
        );
        outbox.send("12345\n");
        outbox.send("abcd\n");
        outbox.send("more\n");

        expect(full).toEqual([11]);
        expect(outbox.pending).toBe(0);
    });

    test("a peer whose other side stopped reading closes and asks for its socket to end", async () => {
        let ended = 0;
        const peer = new RpcPeer({
            write: () => 0,
            invalid: "answer",
            log: logger.scoped("rpc-test").log,
            label: "test",
            handle: async () => null,
            onBacklogFull: () => {
                ended += 1;
            },
        });
        const waiting = peer.request("render.export", {}, { timeoutMs: 60_000 });
        const frame = { text: "x".repeat(1024 * 1024) };

        for (let index = 0; index < 10; index++) {
            peer.notify("frame", frame);
        }

        expect(ended).toBe(1);
        expect(peer.closed).toBe(true);
        await expect(waiting).rejects.toThrow("stopped reading");
    });
});

describe("a peer on a child's stdio", () => {
    function childPipe() {
        const written: string[] = [];
        let stdout!: ReadableStreamDefaultController<Uint8Array>;
        return {
            written,
            emit: (text: string) => stdout.enqueue(new TextEncoder().encode(text)),
            end: () => stdout.close(),
            child: {
                stdin: { write: (chunk: string) => written.push(chunk) },
                stdout: new ReadableStream<Uint8Array>({
                    start(controller) {
                        stdout = controller;
                    },
                }),
            },
        };
    }

    test("the end of stdout rejects every waiting request with the exit reason", async () => {
        const pipe = childPipe();
        const exited = Promise.withResolvers<number>();
        const { peer } = connectChildStdio({
            child: { ...pipe.child, exited: exited.promise },
            exitReason: (code) => `the agent exited with code ${code}`,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const first = peer.request("one", {}, { timeoutMs: 60_000 });
        const second = peer.request("two", {}, { timeoutMs: 60_000 });

        const outcomes = Promise.allSettled([first, second]);

        pipe.end();
        exited.resolve(3);

        expect((await outcomes).map((outcome) => outcome.status === "rejected" && String(outcome.reason))).toEqual([
            "Error: the agent exited with code 3",
            "Error: the agent exited with code 3",
        ]);
        expect(peer.closed).toBe(true);
    });

    test("a last reply without a newline before the end of stdout still resolves its call", async () => {
        const pipe = childPipe();
        const { peer } = connectChildStdio({
            child: pipe.child,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const answered = peer.request("one", {}, { timeoutMs: 60_000 });
        const left = peer.request("two", {}, { timeoutMs: 60_000 });
        const outcomes = Promise.allSettled([answered, left]);

        pipe.emit('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
        pipe.end();

        const [first, second] = await outcomes;
        expect(first).toEqual({ status: "fulfilled", value: { ok: true } });
        expect(second.status === "rejected" && String(second.reason)).toBe("Error: agent closed its stdout");
    });

    test("an exit that settles before the last reply is read still lets that reply resolve its call", async () => {
        const pipe = childPipe();
        const exited = Promise.withResolvers<number>();
        const { peer, ended } = connectChildStdio({
            child: { ...pipe.child, exited: exited.promise },
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const answered = peer.request("one", {}, { timeoutMs: 60_000 });
        const left = peer.request("two", {}, { timeoutMs: 60_000 });
        const outcomes = Promise.allSettled([answered, left]);

        exited.resolve(0);
        await Bun.sleep(0);
        expect(peer.closed).toBe(false);
        pipe.emit('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n');
        pipe.end();

        const [first, second] = await outcomes;
        expect(first).toEqual({ status: "fulfilled", value: { ok: true } });
        expect(second.status === "rejected" && String(second.reason)).toBe("Error: agent exited with code 0");
        await ended;
        expect(peer.closed).toBe(true);
    });

    test("an exit whose stdout stays open (a grandchild holds it) ends the connection after the grace", async () => {
        const pipe = childPipe();
        const { peer, ended } = connectChildStdio({
            child: { ...pipe.child, exited: Promise.resolve(9) },
            exitGraceMs: 20,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const waiting = peer.request("one", {}, { timeoutMs: 60_000 });

        await ended;
        expect(peer.closed).toBe(true);
        await expect(waiting).rejects.toThrow("agent exited with code 9");
    });

    test("the grace that ends an exit with stdout still open cancels the stdout read before ended settles", async () => {
        const order: string[] = [];
        const { ended } = connectChildStdio({
            child: {
                stdin: { write: () => undefined },
                // A grandchild holds the pipe: nothing comes and it never ends, until the reader cancels it.
                stdout: new ReadableStream<Uint8Array>({
                    cancel(reason) {
                        order.push(`cancelled: ${String(reason)}`);
                    },
                }),
                exited: Promise.resolve(9),
            },
            exitGraceMs: 20,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });

        await ended.then(() => order.push("ended"));
        expect(order).toEqual(["cancelled: agent exited with code 9", "ended"]);
    });

    /** A child whose stdin writes each wait for the test to finish their flush, one promise per write. */
    function heldPipe() {
        const pipe = childPipe();
        const flushes: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
        const stdin = {
            write: (chunk: string) => pipe.written.push(chunk),
            flush: () => {
                const flush = Promise.withResolvers<void>();
                flushes.push(flush);
                return flush.promise;
            },
        };
        return { pipe, flushes, child: { ...pipe.child, stdin } };
    }

    test("a failed write closes the peer, and a later finished write sends nothing its outbox still held", async () => {
        const { pipe, flushes, child } = heldPipe();
        const { peer, written } = connectChildStdio({
            child,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const third = "z".repeat(Math.floor(CHILD_STDIN_HIGH_WATER_BYTES / 3) + 1);
        const calls = ["one", "two", "three"].map((method) => peer.request(method, { third }, { timeoutMs: 60_000 }));
        const outcomes = Promise.allSettled(calls);
        const waiting = written();
        waiting.catch(() => undefined);

        await Bun.sleep(0);
        expect(pipe.written).toHaveLength(2);
        expect(flushes).toHaveLength(2);
        flushes[0]?.reject(new Error("stdin broke"));
        await expect(waiting).rejects.toThrow("stdin broke");
        expect(peer.closed).toBe(true);
        flushes[1]?.resolve();
        await Bun.sleep(0);

        expect((await outcomes).map((outcome) => outcome.status)).toEqual(["rejected", "rejected", "rejected"]);
        expect(pipe.written).toHaveLength(2);
    });

    test("written() rejects when the outbox dropped a message it covers, though the write in flight finished", async () => {
        const { flushes, child } = heldPipe();
        const { peer, written } = connectChildStdio({
            child,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const frame = { text: "x".repeat(1024 * 1024) };

        peer.notify("first", {});

        for (let index = 0; index < 10; index++) {
            peer.notify("frame", frame);
        }

        const waiting = written();
        waiting.catch(() => undefined);
        await Bun.sleep(0);
        expect(flushes).toHaveLength(1);
        flushes[0]?.resolve();

        expect(peer.closed).toBe(true);
        await expect(waiting).rejects.toThrow("agent closed before its messages were written");
    });

    test("written() waits for the messages sent before it, not for one sent while it waits", async () => {
        const { pipe, flushes, child } = heldPipe();
        const { peer, written } = connectChildStdio({
            child,
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        let done = false;

        peer.notify("answer", {});
        const earlier = written().then(() => {
            done = true;
        });
        peer.notify("later", {});
        await Bun.sleep(0);
        expect(pipe.written).toHaveLength(2);

        flushes[0]?.resolve();
        await earlier;
        expect(done).toBe(true);
        expect(flushes).toHaveLength(2);
        flushes[1]?.resolve();
        peer.close("done");
    });

    test("a child that stops reading its stdin reaches the backlog limit and its connection ends", async () => {
        const pipe = childPipe();
        const { peer } = connectChildStdio({
            child: {
                ...pipe.child,
                // The pipe is full and stays full: no flush ever finishes.
                stdin: {
                    write: (chunk: string) => pipe.written.push(chunk),
                    flush: () => new Promise<never>(() => {}),
                },
            },
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const waiting = peer.request("render.export", {}, { timeoutMs: 60_000 });
        const frame = { text: "x".repeat(1024 * 1024) };

        for (let index = 0; index < 10; index++) {
            peer.notify("frame", frame);
        }

        expect(peer.closed).toBe(true);
        await expect(waiting).rejects.toThrow("stopped reading");
        expect(pipe.written).toHaveLength(1);
    });

    test("past the high-water mark a message waits for the writes before it, in order, and written() waits for it", async () => {
        const pipe = childPipe();
        const flushes: Array<() => void> = [];
        const { peer, written } = connectChildStdio({
            child: {
                ...pipe.child,
                stdin: {
                    write: (chunk: string) => pipe.written.push(chunk),
                    flush: () => new Promise<void>((resolve) => flushes.push(resolve)),
                },
            },
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            handle: async () => null,
        });
        const half = "y".repeat(CHILD_STDIN_HIGH_WATER_BYTES / 2 + 1);
        const methods = () => pipe.written.map((line) => Reflect.get(SafeJSON.parse(line, { strict: true }), "method"));
        let done = false;

        peer.notify("one", { half });
        peer.notify("two", { half });
        peer.notify("three", { half });
        const all = written().then(() => {
            done = true;
        });

        for (const expected of [["one"], ["one", "two"], ["one", "two", "three"]]) {
            await Bun.sleep(0);
            expect(methods()).toEqual(expected);
            expect(done).toBe(false);
            flushes.shift()?.();
        }

        await all;
        expect(done).toBe(true);
        expect(peer.closed).toBe(false);
        peer.close("done");
    });

    test("a dialect without the jsonrpc field writes none and reads messages without it", async () => {
        const pipe = childPipe();
        const notifications: string[] = [];
        const { peer, written } = connectChildStdio({
            child: pipe.child,
            dialect: { jsonrpcField: false, cancel: false, progress: false },
            invalid: "ignore",
            log: logger.scoped("rpc-test").log,
            label: "agent",
            onNotification: ({ method }) => notifications.push(method),
            handle: async ({ method }) => ({ answered: method }),
        });
        const reply = peer.request<{ ok: boolean }>("thread/read", { threadId: "t" });

        pipe.emit('{"method":"turn/started","params":{}}\n{"id":"s-1","method":"approve","params":{}}\n');
        pipe.emit('{"id":1,"result":{"ok":true}}\n');

        expect(await reply).toEqual({ ok: true });
        await Bun.sleep(0);
        await written();
        expect(notifications).toEqual(["turn/started"]);
        expect(pipe.written.map((line) => SafeJSON.parse(line, { strict: true }))).toEqual([
            { id: 1, method: "thread/read", params: { threadId: "t" } },
            { id: "s-1", result: { answered: "approve" } },
        ]);
        expect(pipe.written.join("")).not.toContain("jsonrpc");
        peer.close("done");
    });
});

describe("the service host (service-host.ts)", () => {
    const hosted: Array<ServiceHost<Role>> = [];

    afterEach(() => {
        for (const host of hosted.splice(0)) {
            host.stop("test end");
        }
    });

    async function host(dir: string, options: Partial<ServiceHostOptions<Role>> = {}) {
        const start = await startServiceHost<Role>({
            dir,
            label: "test service",
            logScope: "rpc-test",
            protocol: 7,
            code: "code-a",
            state: () => ({}),
            call: async ({ method, params, connection }) => {
                if (method === "hello") {
                    connection.state.role = roleOf(params);
                }

                return { method };
            },
            idleMs: 0,
            rivalWaitMs: 500,
            ...options,
        });

        if (start.status === "started") {
            hosted.push(start.host);
        }

        return start;
    }

    // 2026-12-01: the hub server kept the run folder the daemon started it in, and after the daemon removed that
    // folder every tool it started failed with ENOENT on the launcher. A launched service must not inherit it.
    test("a launch starts the service in a folder of its own, so a starter folder that is removed later cannot break its spawns", async () => {
        const before = process.cwd();
        const starter = mkdtempSync(join(tmpdir(), "rpc-launch-starter-"));
        const dir = join(mkdtempSync(join(tmpdir(), "rpc-launch-")), "service");
        const given: Array<string | undefined> = [];
        const spawn = spyOn(cli, "spawnToolDetached").mockImplementation((_args, options) => {
            given.push(options?.cwd);
            // The service the launcher would start: it answers in this process.
            void host(dir);
            return process.pid;
        });
        try {
            process.chdir(starter);
            const launch = await launchService({
                dir,
                command: ["fixture", "serve"],
                gates: join(dir, "start-gates"),
                label: "test service",
                timeoutMs: 2000,
            });
            expect(launch.status).toBe("started");
            expect(given).toEqual([serviceWorkingDir(dir)]);
            rmdirSync(starter);
            // What a tool start from the service does: a spawn with its folder as the cwd.
            const spawned = Bun.spawnSync(["/bin/pwd"], { cwd: serviceWorkingDir(dir), env: process.env });
            expect(spawned.exitCode).toBe(0);
            expect(realpathSync(spawned.stdout.toString().trim())).toBe(realpathSync(serviceWorkingDir(dir)));
            expect(statSync(serviceWorkingDir(dir)).mode & 0o777).toBe(0o700);
        } finally {
            process.chdir(before);
            spawn.mockRestore();
        }
    });

    test("a start writes service.json with its protocol and code; a second start in the folder answers running", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const first = await host(dir);

        expect(first.status).toBe("started");
        expect(readLiveServiceEntry(dir)).toMatchObject({ protocol: 7, code: "code-a", pid: process.pid });
        expect(await host(dir)).toMatchObject({ status: "running", entry: { pid: process.pid } });
    });

    // The service reads private data for whoever connects, and `hello` is no login: another account on this Mac must
    // not reach its folder or its socket, whether the start makes the folder or finds it open (umask 022).
    test("a start leaves its folder owner-only (0700) and its socket owner-only (0600)", async () => {
        const base = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const made = join(base, "made");
        const found = join(base, "found");
        mkdirSync(found, { mode: 0o755 });
        chmodSync(found, 0o755);

        for (const dir of [made, found]) {
            expect((await host(dir)).status).toBe("started");
            expect(statSync(dir).mode & 0o777).toBe(0o700);
            expect(statSync(serviceSocketPath(dir)).mode & 0o777).toBe(0o600);
        }
    });

    test("failed entry publication closes its socket and releases the claim for a retry", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-failed-entry-"));
        const entry = serviceEntryPath(dir);
        mkdirSync(entry);
        try {
            await expect(host(dir)).rejects.toThrow();
            expect(existsSync(serviceSocketPath(dir))).toBe(false);
            expect(statSync(entry).isDirectory()).toBe(true);
        } finally {
            rmdirSync(entry);
        }

        expect((await host(dir)).status).toBe("started");
    });

    test("subscribe reaches onSubscribe with its own params, and emit passes the service's filter", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const seen: unknown[] = [];
        const start = await host(dir, { onSubscribe: (_connection, params) => seen.push(params) });

        if (start.status !== "started") {
            throw new Error("the host did not start");
        }

        const client = await connect(serviceSocketPath(dir));
        const heard: unknown[] = [];
        client.onNotification((notification) => heard.push(notification));
        await client.call("hello", { role: "host" });
        await client.call("subscribe", { events: ["thing.changed"], meeting: "m1" });
        start.host.emit("thing.changed", { n: 1 }, (connection) => connection.state.role === "client");
        start.host.emit("thing.changed", { n: 2 }, (connection) => connection.state.role === "host");
        await client.call("hello", { role: "host" });

        expect(seen).toEqual([{ events: ["thing.changed"], meeting: "m1" }]);
        expect(heard).toEqual([{ method: "thing.changed", params: { n: 2 } }]);
    });

    test("unsubscribe ends the subscription; a filter that does not read is refused and keeps the one before", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const start = await host(dir, {
            onSubscribe: (_connection, params) => {
                if (typeof params === "object" && params !== null && Reflect.get(params, "meeting") === "") {
                    throw new RpcError(JSON_RPC_ERRORS.invalidParams, "subscribe: meeting: too small");
                }
            },
        });

        if (start.status !== "started") {
            throw new Error("the host did not start");
        }

        const client = await connect(serviceSocketPath(dir));
        const heard: unknown[] = [];
        client.onNotification((notification) => heard.push(notification));
        await client.call("subscribe", { events: ["thing.changed"] });
        await expect(client.call("subscribe", { events: "thing.changed" })).rejects.toMatchObject({ code: -32602 });
        await expect(client.call("subscribe", { meeting: "" })).rejects.toMatchObject({ code: -32602 });
        start.host.emit("thing.changed", { n: 1 });
        start.host.emit("other.changed", { n: 2 });
        expect(await client.call<{ events: string[] }>("unsubscribe", {})).toEqual({ events: [] });
        start.host.emit("thing.changed", { n: 3 });
        await client.call("hello", { role: "client" });

        expect(heard).toEqual([{ method: "thing.changed", params: { n: 1 } }]);
    });

    test("service.json names the source root it was given", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        await host(dir, { sourceRoot: "/checkouts/genesis tools/" });

        expect(readLiveServiceEntry(dir)?.sourceRoot).toBe("/checkouts/genesis tools/");
    });

    test("a service.json whose pid now runs another command reads as no service, and stop signals nothing", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const entry = {
            version: 1,
            protocol: 7,
            pid: process.pid,
            pidCommand: "bun meetings serve (a process this pid ran before)",
            socket: serviceSocketPath(dir),
            startedAt: "2026-11-09T20:00:00.000Z",
            codeStamp: 0,
        };
        writeFileSync(serviceEntryPath(dir), SafeJSON.stringify(entry, { strict: true }));

        expect(readLiveServiceEntry(dir)).toBeUndefined();
        expect(await stopService(dir)).toEqual({ status: "none" });
        writeFileSync(
            serviceEntryPath(dir),
            SafeJSON.stringify({ ...entry, pidCommand: readProcessCommand(process.pid) }, { strict: true })
        );
        expect(readLiveServiceEntry(dir)?.pid).toBe(process.pid);
    });

    test("stop signals the verified service process and waits until it is gone", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const child = Bun.spawn(["sh", "-c", "echo up; read line"], {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "ignore",
            env: process.env,
        });
        opened.push({ close: () => child.kill() });
        // Before its first output the process may still be starting, and Linux then shows another command for it.
        await child.stdout.getReader().read();
        const pidCommand = readProcessCommand(child.pid);
        const entry = {
            version: 1,
            protocol: 7,
            pid: child.pid,
            ...(pidCommand ? { pidCommand } : {}),
            socket: serviceSocketPath(dir),
            startedAt: "2026-11-09T20:00:00.000Z",
            codeStamp: 0,
        };
        writeFileSync(serviceEntryPath(dir), SafeJSON.stringify(entry, { strict: true }));

        expect(await stopService(dir, { timeoutMs: 3_000 })).toMatchObject({
            status: "stopped",
            entry: { pid: child.pid },
        });
        expect(await child.exited).not.toBe(0);
    });

    test("an idle service with no connection stops and removes its files", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const start = await host(dir, { idleMs: 1, checkEveryMs: 20 });

        if (start.status !== "started") {
            throw new Error("the host did not start");
        }

        expect(await start.host.stopped).toBe("idle");
        expect(readLiveServiceEntry(dir)).toBeUndefined();
        expect(existsSync(serviceSocketPath(dir))).toBe(false);
    });

    test("a service with a live connection does not stop for idleness", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const start = await host(dir, { idleMs: 1, checkEveryMs: 20 });

        if (start.status !== "started") {
            throw new Error("the host did not start");
        }

        const client = await connect(serviceSocketPath(dir));
        await client.call("hello", { role: "client" });
        const outcome = await Promise.race([start.host.stopped, Bun.sleep(120).then(() => "running")]);

        expect(outcome).toBe("running");
        expect(start.host.connections).toHaveLength(1);
    });

    /** A module this process loaded under a root of its own, written a minute ago, and a way to change it. */
    async function loadedModule() {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "rpc-host-src-")));
        const module = join(root, "loaded.ts");
        writeFileSync(module, "export const loaded = true;\n");
        const earlier = new Date(Date.now() - 60_000);
        utimesSync(module, earlier, earlier);
        await import(module);
        return {
            root,
            change: () => {
                const later = new Date(Date.now() + 60_000);
                utimesSync(module, later, later);
            },
        };
    }

    async function started(dir: string, options: Partial<ServiceHostOptions<Role>>) {
        const start = await host(dir, options);

        if (start.status !== "started") {
            throw new Error("the host did not start");
        }

        return start.host;
    }

    const outcome = (stopped: Promise<string>, ms: number) =>
        Promise.race([stopped, Bun.sleep(ms).then(() => "still running")]);

    test("a socket it is given is where it listens and what service.json names; a stop removes it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const socket = join(dir, "own.sock");
        const service = await started(dir, { socket });

        expect(readLiveServiceEntry(dir)?.socket).toBe(socket);
        expect(existsSync(serviceSocketPath(dir))).toBe(false);
        const client = await connect(socket);
        expect(await client.call<{ method: string }>("hello", { role: "client" })).toEqual({ method: "hello" });
        service.stop("test");
        expect(existsSync(socket)).toBe(false);
    });

    test("a source root it does not publish is still watched: service.json leaves it out, and its change stops the service", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const loaded = await loadedModule();
        const service = await started(dir, { sourceRoot: loaded.root, publishSourceRoot: false, checkEveryMs: 15 });

        expect(readLiveServiceEntry(dir)).not.toHaveProperty("sourceRoot");
        expect(await outcome(service.stopped, 100)).toBe("still running");
        loaded.change();
        expect(await outcome(service.stopped, 1_000)).toBe("code-changed");
    });

    test("keepAlive.idle holds back only the idle exit, keepAlive.codeChange only the exit on a code change", async () => {
        let idleKept = true;
        const idle = await started(mkdtempSync(join(tmpdir(), "rpc-host-")), {
            idleMs: 1,
            checkEveryMs: 15,
            keepAlive: { idle: () => idleKept, codeChange: () => true },
        });
        expect(await outcome(idle.stopped, 120)).toBe("still running");
        idleKept = false;
        expect(await outcome(idle.stopped, 1_000)).toBe("idle");

        let codeKept = true;
        const loaded = await loadedModule();
        const changed = await started(mkdtempSync(join(tmpdir(), "rpc-host-")), {
            sourceRoot: loaded.root,
            checkEveryMs: 15,
            keepAlive: { idle: () => true, codeChange: () => codeKept },
        });
        loaded.change();
        expect(await outcome(changed.stopped, 120)).toBe("still running");
        codeKept = false;
        expect(await outcome(changed.stopped, 1_000)).toBe("code-changed");
    });

    test("onCheck runs at each check, and onStopping runs before the connections end and before onStopped", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        let checks = 0;
        const order: string[] = [];
        let connectionsAtStopping = -1;
        const service = await started(dir, {
            checkEveryMs: 15,
            onCheck: () => {
                checks += 1;
            },
            onStopping: (reason) => {
                order.push(`stopping ${reason}`);
                connectionsAtStopping = service.connections.filter((connection) => !connection.closed).length;
            },
            onStopped: (reason) => order.push(`stopped ${reason}`),
        });
        const client = await connect(serviceSocketPath(dir));
        await client.call("hello", { role: "client" });
        await Bun.sleep(80);
        service.stop("test");

        expect(checks).toBeGreaterThanOrEqual(2);
        expect(order).toEqual(["stopping test", "stopped test"]);
        expect(connectionsAtStopping).toBe(1);
    });

    test("an onStopping or onStopped hook that throws still ends the connections, removes the files and settles stopped", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rpc-host-"));
        const service = await started(dir, {
            onStopping: () => {
                throw new Error("the stopping hook broke");
            },
            onStopped: () => {
                throw new Error("the stopped hook broke");
            },
        });
        const client = await connect(serviceSocketPath(dir));
        await client.call("hello", { role: "client" });

        service.stop("test");

        expect(await outcome(service.stopped, 1_000)).toBe("test");
        expect(service.connections.filter((connection) => !connection.closed)).toHaveLength(0);
        expect(existsSync(serviceEntryPath(dir))).toBe(false);
        expect(existsSync(serviceSocketPath(dir))).toBe(false);
    });
});
