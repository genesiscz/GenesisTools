import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { type ServedStill, StillServer } from "./still-server";

const asked = (atSeconds: number): ServedStill => ({ path: "/a.edit.json", atSeconds, out: "/a.jpg", width: 540 });
let server: StillServer | undefined;

/** A process that answers each line as the app does; `body` gets the question as `q`. */
const running = (body: string) => () =>
    spawn(
        process.execPath,
        [
            "-e",
            `for await (const line of console) { const q = JSON.parse(line); const say = (a) => console.log(JSON.stringify(a)); ${body} }`,
        ],
        { stdio: ["pipe", "pipe", "pipe"], env: process.env }
    );

afterEach(() => server?.stop());

/** An app from before `--stills`: it answers one picture without an id, when `go` says so, and ends. */
const older = "setTimeout(() => { say({ ok: true, width: 1, height: 2 }); process.exit(0); }, 150);";
const never = () => new Promise<never>(() => {});

test("one process draws picture after picture, and each answer goes to its question", async () => {
    let started = 0;
    const start = running("say({ id: q.id, ok: true, width: q.width, height: q.atSeconds });");
    server = new StillServer(() => {
        started += 1;
        return start();
    });
    const sizes = await Promise.all([1, 2, 3].map((at) => server?.draw(asked(at))));
    expect(sizes).toEqual([1, 2, 3].map((height) => ({ width: 540, height })));
    expect(started).toBe(1);
});

test("a line that is no answer ends nothing, and the answer after it counts", async () => {
    server = new StillServer(
        running("console.log('CoreText: a note of a framework'); say({ id: q.id, ok: true, width: 1, height: 2 });")
    );
    expect(await server.draw(asked(1))).toEqual({ width: 1, height: 2 });
});

test("a picture that fails says why, and the next one is drawn", async () => {
    server = new StillServer(
        running(
            "say(q.atSeconds > 5 ? { id: q.id, ok: false, error: 'no such edit' } : { id: q.id, ok: true, width: 1, height: 2 });"
        )
    );
    await expect(server.draw(asked(9))).rejects.toThrow("no such edit");
    expect(await server.draw(asked(1))).toEqual({ width: 1, height: 2 });
});

test("a process that ends fails its picture, and the next picture starts another process", async () => {
    server = new StillServer(
        running("if (q.atSeconds > 5) process.exit(3); say({ id: q.id, ok: true, width: 1, height: 2 });")
    );
    await expect(server.draw(asked(9))).rejects.toThrow("could not be drawn");
    expect(await server.draw(asked(1))).toEqual({ width: 1, height: 2 });
});

test("an app from before the server draws the first picture, and each later one in a run of its own", async () => {
    const alone: number[] = [];
    server = new StillServer(
        running("say({ ok: true, width: 1080, height: 1920 }); process.exit(0);"),
        async (request) => {
            alone.push(request.atSeconds);
            return { ok: true, width: 1080, height: 1920 };
        }
    );
    expect(await server.draw(asked(1))).toEqual({ width: 1080, height: 1920 });
    expect(await server.draw(asked(2))).toEqual({ width: 1080, height: 1920 });
    expect(alone).toEqual([2]);
});

test("the answer of an older app belongs to the picture that started it, also when nobody waits for that one", async () => {
    const alone: number[] = [];
    server = new StillServer(running(older), async (request) => {
        alone.push(request.atSeconds);
        return { ok: true, width: 3, height: 4 };
    });
    const leave = new AbortController();
    const first = server.draw(asked(1), leave.signal);
    const second = server.draw(asked(2));
    leave.abort();

    await expect(first).rejects.toThrow("nobody waits");
    expect(await second).toEqual({ width: 3, height: 4 });
    expect(alone).toEqual([2]);
});

test("a single run of an older app is ended by the caller's signal", async () => {
    let ended = false;
    server = new StillServer(
        running("say({ ok: true, width: 1, height: 2 }); process.exit(0);"),
        (_request, signal) => {
            signal?.addEventListener("abort", () => {
                ended = true;
            });
            return never();
        }
    );
    await server.draw(asked(1));
    const leave = new AbortController();
    const picture = server.draw(asked(2), leave.signal);
    leave.abort(new Error("cancelled"));

    await expect(picture).rejects.toThrow("cancelled");
    expect(ended).toBe(true);
});

test("a stop ends the single runs, and draws no waiting picture another way", async () => {
    const alone: number[] = [];
    server = new StillServer(running("say({ ok: true, width: 1, height: 2 }); process.exit(0);"), (request) => {
        alone.push(request.atSeconds);
        return never();
    });
    await server.draw(asked(1));
    const single = server.draw(asked(2));
    server.stop();
    await expect(single).rejects.toThrow("stopped");

    // The queued path: the process is told to stop while a picture waits for it.
    server = new StillServer(running(""), (request) => {
        alone.push(request.atSeconds);
        return never();
    });
    const queued = server.draw(asked(3));
    server.stop();
    await expect(queued).rejects.toThrow("could not be drawn");
    expect(alone).toEqual([2]);
});

test("a hanging picture still ends its process when its caller has left", async () => {
    let child: ReturnType<ReturnType<typeof running>> | undefined;
    server = new StillServer(
        () => {
            child = running("")();
            return child;
        },
        undefined,
        200
    );
    const leave = new AbortController();
    const picture = server.draw(asked(1), leave.signal);
    const closed = new Promise((done) => child?.once("close", done));
    leave.abort();

    await expect(picture).rejects.toThrow("nobody waits");
    await closed;
});
