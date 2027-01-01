import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { queryUsage } from "../usage";
import { openOrders } from "./drive";
import { fingerprintOf, type MediaOrder, type Wish } from "./order";
import { giveYes, setLimit, settleOrder, stopOrder } from "./person";
import { placeOrder, readOrder, saveOrder } from "./store";

/**
 * The table of section 3 of the Studio design with real processes: kill -9, SIGSTOP (a laptop that sleeps) and a fake
 * service that counts its bills. The question of each row: is something billed twice, or without a yes?
 */

const quote = { usd: 0.5, maxUsd: 0.5, credits: null };
const wish = (prompt: string, more: Partial<Wish> = {}): Wish => ({
    scope: "test/crash",
    accountId: "acc_x",
    provider: "fake",
    model: "m1",
    ask: { kind: "video", prompt, seconds: 5 },
    costs: "money",
    quote,
    ...more,
});
const yes = (...wishes: Wish[]) => giveYes(wishes, fingerprintOf(wishes));

interface Job {
    id: string;
    prompt: string;
    key: string;
}

let posts: Array<{ key: string; prompt: string }> = [];
let jobs: Job[] = [];
/** Prompts whose paid request gets no answer until the test says so. */
let held = new Set<string>();
/** Prompts whose job runs until the test says so. */
let long = new Set<string>();
let busy = new Set<string>();
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        async fetch(request) {
            const { pathname } = new URL(request.url);

            if (pathname === "/make") {
                const key = request.headers.get("idempotency-key") ?? "";
                const prompt = await request.text();
                posts.push({ key, prompt });

                if (busy.has(prompt)) {
                    return new Response("slow down", { status: 429 });
                }

                const known = jobs.find((job) => job.key === key);
                const job = known ?? { id: `j${jobs.length}`, prompt, key };

                if (!known) {
                    jobs.push(job);
                }

                await until(() => !held.has(prompt), 20_000);
                return Response.json({ id: job.id });
            }

            if (pathname === "/list") {
                return Response.json(jobs);
            }

            const job = jobs.find(({ id }) => pathname === `/job/${id}`);
            return Response.json({ done: job !== undefined && !long.has(job.prompt) });
        },
    });
});
afterAll(() => server.stop(true));

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gt-media-crash-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
    [posts, jobs, held, long, busy] = [[], [], new Set(), new Set(), new Set()];
});
afterEach(() => env.testing.unset("GENESIS_TOOLS_HOME"));

async function until(holds: () => boolean, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!holds()) {
        if (Date.now() > deadline) {
            throw new Error("The test waited too long");
        }

        await Bun.sleep(5);
    }
}

type How = "ask" | "same-key" | "search";

function start({ id }: MediaOrder, how: How = "ask", quoteUsd?: number) {
    const file = join(import.meta.dir, "crash.fixture.ts");
    const args = [`http://localhost:${server.port}`, id, how, ...(quoteUsd ? [String(quoteUsd)] : [])];
    return Bun.spawn(["bun", file, ...args], {
        stdout: "pipe",
        stderr: "inherit",
        // In the process group of a test worker, macOS leaves a child asleep after SIGCONT, so it gets a session of its
        // own. Seen in every run with such a group and in none without; the cause below Bun is not known.
        detached: true,
        env: { ...process.env, GENESIS_TOOLS_HOME: home },
    });
}

const drive = async (order: MediaOrder, how?: How, quoteUsd?: number) =>
    (await new Response(start(order, how, quoteUsd).stdout).text()).trim();
const sent = (prompt: string) => posts.filter((post) => post.prompt === prompt).length;
const bills = (prompt: string) => jobs.filter((job) => job.prompt === prompt).length;

async function placed(prompt: string, more?: Partial<Wish>): Promise<MediaOrder> {
    await yes(wish(prompt, more));
    return (await placeOrder(wish(prompt, more))).order;
}

function booked(): Array<{ costUsd?: number; costSource?: string }> {
    const now = Date.now();
    const day = 86_400_000;
    return queryUsage({ from: new Date(now - day).toISOString(), to: new Date(now + day).toISOString() }).events;
}

describe("a paid order over crashes, sleep and races", () => {
    test("nothing leaves without a limit, without a yes, for another take or for a subscription", async () => {
        const noLimit = await placed("a");
        expect([await drive(noLimit), readOrder(noLimit.id).why?.code]).toEqual(["queued", "limit"]);

        await setLimit(100);
        const { order: noYes } = await placeOrder(wish("b"));
        await yes(wish("c"));
        const { order: secondTake } = await placeOrder(wish("c", { take: 2 }));
        const { order: plan } = await placeOrder(wish("d", { costs: "quota", quote: { ...quote, credits: 35 } }));
        expect(await Promise.all([noYes, secondTake, plan].map((order) => drive(order)))).toEqual(
            Array(3).fill("queued")
        );
        expect([noYes, secondTake, plan].map(({ id }) => readOrder(id).why?.code)).toEqual(Array(3).fill("yes"));
        expect(posts).toEqual([]);
    });

    test("two windows with one wish get one order and one bill", async () => {
        await setLimit(100);
        await yes(wish("a"));
        const [one, two] = await Promise.all([placeOrder(wish("a")), placeOrder(wish("a"))]);
        expect(one.order.id).toBe(two.order.id);
        held.add("a");
        const first = drive(one.order);
        await until(() => sent("a") === 1);
        expect(await drive(two.order)).toBe("locked");
        held.clear();
        expect(await first).toBe("ready");
        expect([sent("a"), bills("a")]).toEqual([1, 1]);
    });

    test.each([
        ["ask", "unsure", 1],
        ["same-key", "ready", 2],
        ["search", "ready", 1],
    ] as const)("kill -9 before the answer, and the service is one to %s", async (how, state, requests) => {
        await setLimit(100);
        const order = await placed("a");
        held.add("a");
        const victim = start(order, how);
        await until(() => sent("a") === 1);
        victim.kill(9);
        await victim.exited;
        held.clear();
        expect(readOrder(order.id).state).toBe("sending");
        expect(await drive(order, how)).toBe(state);
        expect([sent("a"), bills("a")]).toEqual([requests, 1]);
    });

    test("a key that the service has forgotten is not sent again, counted from its first time", async () => {
        await setLimit(100);
        const order = await placed("a");
        const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
        saveOrder({ ...order, state: "sending", sentAt: hoursAgo(1), keySentAt: hoursAgo(25) });
        expect(await drive(order, "same-key")).toBe("unsure");
        expect(posts).toEqual([]);
    });

    test("the limit goes to 0 after a lost answer: unsure, and never back in the queue", async () => {
        await setLimit(100);
        const order = await placed("a");
        saveOrder({
            ...order,
            state: "sending",
            sentAt: new Date().toISOString(),
            keySentAt: new Date().toISOString(),
        });
        await setLimit(0);
        expect(await drive(order, "same-key")).toBe("unsure");
        expect(posts).toEqual([]);
    });

    test("the price rose after the yes, or the words changed: no request, and the bill names the new price", async () => {
        await setLimit(100);
        const order = await placed("a");
        expect(await drive(order, "ask", 0.7)).toBe("queued");
        expect(readOrder(order.id)).toMatchObject({ why: { code: "yes" }, quote: { maxUsd: 0.7 } });
        const { order: other } = await placeOrder(wish("a with other words"));
        expect(await drive(other)).toBe("queued");
        expect(posts).toEqual([]);
    });

    test("kill -9 while it runs: the next process asks for it and sends nothing", async () => {
        await setLimit(100);
        const order = await placed("a");
        long.add("a");
        const victim = start(order);
        await until(() => readOrder(order.id).state === "running");
        victim.kill(9);
        await victim.exited;
        long.clear();
        await setLimit(0);
        expect(await drive(order)).toBe("ready");
        expect(sent("a")).toBe(1);
    });

    test("an owner that sleeps is still the owner", async () => {
        await setLimit(100);
        const order = await placed("a");
        held.add("a");
        const sleeper = start(order, "same-key");
        await until(() => sent("a") === 1);
        sleeper.kill("SIGSTOP");
        expect(await drive(order, "same-key")).toBe("locked");
        held.clear();
        sleeper.kill("SIGCONT");
        expect(await new Response(sleeper.stdout).text()).toBe("ready");
        expect(sent("a")).toBe(1);
    });

    test("a limit of 1.50, one unsure order from before, and six of 0.50 at once: two are made", async () => {
        await setLimit(100);
        const lost = await placed("lost");
        saveOrder({ ...lost, state: "unsure", sentAt: new Date().toISOString() });
        await Bun.sleep(2);
        await setLimit(1.5);
        const orders = await Promise.all(["1", "2", "3", "4", "5", "6"].map((prompt) => placed(prompt)));
        const states = await Promise.all(orders.map((order) => drive(order)));
        expect(states.toSorted()).toEqual(["queued", "queued", "queued", "queued", "ready", "ready"]);
        expect(posts.length).toBe(2);
    });

    test("too many requests: it waits and goes on by itself, and a limit of 0 stops it meanwhile", async () => {
        await setLimit(100);
        busy.add("a").add("b");
        const [free, stopped] = [await placed("a"), await placed("b")];
        const [first, second] = [drive(free), drive(stopped)];
        await until(() => sent("a") === 1 && readOrder(free.id).notBefore !== null);
        busy.delete("a");
        expect(await first).toBe("ready");
        await setLimit(0);
        busy.clear();
        const before = sent("b");
        expect(await second).toBe("queued");
        expect(readOrder(stopped.id).why?.code).toBe("limit");
        expect([bills("a"), sent("b") - before, bills("b")]).toEqual([1, 0, 0]);
    });

    test("a stop while the service says too many requests is kept: no later process sends it without a new yes", async () => {
        await setLimit(100);
        busy.add("a");
        const order = await placed("a");
        const victim = start(order);
        await until(() => readOrder(order.id).notBefore !== null);
        // The person stops it while its process still waits, and that process ends a moment later.
        const stop = stopOrder(order.id);
        await until(() => readFileSync(join(home, ".genesis-tools/ai/media/yes.json"), "utf8").includes('"overAt": "'));
        victim.kill(9);
        await victim.exited;
        expect(await stop).toMatchObject({ state: "queued", why: { code: "stopped" } });
        busy.clear();
        const before = sent("a");
        expect(openOrders("test/")).toEqual([]);
        expect(await drive(order)).toBe("queued");
        expect((await placeOrder(wish("a"))).order.id).toBe(order.id);
        expect(await drive(order)).toBe("queued");
        expect([sent("a") - before, bills("a")]).toEqual([0, 0]);
        await yes(wish("a"));
        expect(await drive(order)).toBe("ready");
        expect(bills("a")).toBe(1);
    });

    test("a stop after a lost answer sends nothing again, also where the same key would be safe", async () => {
        await setLimit(100);
        const order = await placed("a");
        const now = new Date().toISOString();
        saveOrder({ ...order, state: "sending", sentAt: now, keySentAt: now });
        await stopOrder(order.id);
        expect(await drive(order, "same-key")).toBe("unsure");
        expect(posts).toEqual([]);
    });

    test("a stop never ends what the service has taken: it is paid, so its result is fetched", async () => {
        await setLimit(100);
        const order = await placed("a");
        long.add("a");
        const victim = start(order);
        await until(() => readOrder(order.id).state === "running");
        victim.kill(9);
        await victim.exited;
        expect((await stopOrder(order.id)).stoppedAt).toBeNull();
        long.clear();
        expect(openOrders("test/").map(({ id }) => id)).toEqual([order.id]);
        expect([await drive(order), sent("a")]).toEqual(["ready", 1]);
    });

    test("a crash between the file and the usage log is booked once, without a request", async () => {
        await setLimit(100);
        const order = await placed("a");
        await drive(order);
        expect(booked()).toMatchObject([{ costUsd: 0.5, costSource: "supplied" }]);
        saveOrder({ ...readOrder(order.id), booked: false });
        expect(openOrders("test/").map(({ id }) => id)).toEqual([order.id]);
        await drive(order);
        expect([booked().length, readOrder(order.id).booked, sent("a")]).toEqual([1, true, 1]);
    });

    test("only a person settles an unsure order", async () => {
        await setLimit(100);
        const order = await placed("a");
        saveOrder({ ...order, state: "unsure", sentAt: new Date().toISOString(), keySentAt: new Date().toISOString() });
        expect(await drive(order)).toBe("unsure");
        const settled = await settleOrder(order.id, "not-paid");
        expect([settled.state, settled.key === order.key, settled.keySentAt]).toEqual(["queued", false, null]);
        expect(await drive(order)).toBe("ready");
        expect(bills("a")).toBe(1);
    });
});
