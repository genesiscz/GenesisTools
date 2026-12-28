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
