import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { CONFIG_VERSION } from "@genesiscz/utils/ai/config/schema";
import { setLimit } from "@genesiscz/utils/ai/media/person";
import { listOrders, ordersDir, placeOrder, saveOrder } from "@genesiscz/utils/ai/media/store";
import { env } from "@genesiscz/utils/env";
import type { WatcherOptions } from "@genesiscz/utils/fs/watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { setPaused } from "../auto";
import { fakePosting } from "../publishers/test-posting";
import { setScript } from "../studio/script";
import { wordsKey } from "../studio/spoken";
import { newVideo, readVideo } from "../studio/store";
import { sentence, toneFile, yesTo } from "../studio/test-video";
import { FolderWatch } from "./folder-watch";
import type { Changed, ClipsMethod } from "./protocol";
import { type ClipsService, startClipsService } from "./service";
import { asWindow, quietClock, quietMac } from "./test-service";

/** The real service with the real door to the orders. Only the site that speaks is played here, and it counts its bills. */

const VIDEO = "cloud";
const VOICE = { accountId: "acc_elevenlabs", provider: "elevenlabs", model: "eleven_v4", name: "v1" };
const realFetch = globalThis.fetch;
const posting = fakePosting();
let home = "";
let service: ClipsService | undefined;
let client: RpcSocketClient | undefined;
let isAgent = false;
let bills: string[] = [];
let isBusy = false;
let refused = 0;

/** 🛑 Nothing of this test leaves the Mac: what is no call to the service is answered here. */
async function site(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const url = input instanceof Request ? input.url : String(input);

    if (!url.startsWith("https://api.elevenlabs.io/")) {
        throw new Error(`A test tried to reach ${url}`);
    }

    if (isBusy) {
        refused++;
        return new Response("{}", { status: 429, headers: { "retry-after": "3600" } });
    }

    const { text } = SafeJSON.parse(String(init.body), { strict: true });
    bills.push(text);
    const characters = [...text];
    const at = (shift: number) => characters.map((_, index) => (index + shift) / 15);
    return Response.json({
        audio_base64: readFileSync(toneFile(join(home, "tone.wav"), 1)).toString("base64"),
        alignment: { characters, character_start_times_seconds: at(0), character_end_times_seconds: at(1) },
    });
}

const line = (say: string) => {
    const { verdict: _verdict, ...scene } = sentence("s1", say);
    return scene;
};

async function write(say: string): Promise<void> {
    await setScript({
        videoId: VIDEO,
        revision: readVideo(VIDEO).revision,
        change: { scenes: [line(say)], voice: VOICE },
    });
    await yesTo(VIDEO, "s1");
}

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "clips-money-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
    globalThis.fetch = Object.assign(site, { preconnect: () => {} });
    [bills, isBusy, refused, isAgent] = [[], false, 0, false];
    const { accountId: id, provider } = VOICE;
    const account = { id, name: "voices", provider, enabled: true, billing: { mode: "metered" }, useEnvApiKey: false };
    const accounts = [{ ...account, credentials: { apiKey: "test-key" } }];
    mkdirSync(join(home, ".genesis-tools", "ai"), { recursive: true });
    const config = { version: CONFIG_VERSION, _schemaVersion: 3, accounts, defaults: {} };
    writeFileSync(join(home, ".genesis-tools", "ai", "config.json"), SafeJSON.stringify(config));
    AiConfigStore.invalidate();
    await newVideo({ series: "science", question: "Why?", id: VIDEO });
    await write("One cloud.");
});

afterEach(async () => {
    await stop();
    globalThis.fetch = realFetch;
    env.testing.unset("GENESIS_TOOLS_HOME");
    AiConfigStore.invalidate();
    rmSync(home, { recursive: true, force: true });
});

async function stop(): Promise<void> {
    client?.close();
    service?.stop("test");
    await service?.stopped;
    [client, service] = [undefined, undefined];
}

async function start(subscribe?: WatcherOptions["subscribe"]): Promise<void> {
    const start = await startClipsService({
        subscribe,
        mac: quietMac,
        deps: { posting: posting.deps, requireExporter: () => {}, canExport: () => true, clock: quietClock },
        callerReads: {
            ...asWindow,
            self: 0,
            behind: () => (isAgent ? { harness: "claude-code", sessionId: null, pid: 1, by: "ancestor" } : null),
        },
    });

    if (start.status !== "started") {
        throw new Error("The service did not start");
    }

    service = start.service;
    client = await RpcSocketClient.connect({ socket: service.entry.socket, logScope: "test", label: "test" });
}

// biome-ignore lint/suspicious/noExplicitAny: the answers are checked against the protocol by the service itself
const call = (method: ClipsMethod, params: Record<string, unknown> = {}): Promise<any> =>
    client?.call(method, params) ?? Promise.reject(new Error("no service"));
const bill = async () => (await call("studio.make", { videoId: VIDEO, until: "voice" })).bill;
const voice = async () => (await call("studio.get", { videoId: VIDEO, until: "voice" })).needs[0];

async function sayYes(): Promise<string> {
    const { fingerprint } = await bill();
    const yes = await call("studio.yes", { videoId: VIDEO, until: "voice", fingerprint, confirmed: true });
    return yes.jobs[0];
}

async function until(holds: () => boolean): Promise<void> {
    const deadline = Date.now() + 10_000;

    while (!holds()) {
        if (Date.now() > deadline) {
            throw new Error("The test waited too long");
        }

        await Bun.sleep(10);
    }
}

const ended = async (jobId: string) =>
    until(() =>
        ["done", "failed", "cancelled"].includes(service?.jobs.list().find(({ id }) => id === jobId)?.state ?? "")
    );
/** The time of the waiting is over: nobody waits an hour in a test. */
function timeIsOver(): void {
    for (const order of listOrders()) {
        saveOrder({ ...order, notBefore: null });
    }
}

describe("money and the scripts of the Studio", () => {
    test("a yes to the bill of one sentence sends only that one", async () => {
        await setLimit(5);
        await setScript({
            videoId: VIDEO,
            revision: readVideo(VIDEO).revision,
            change: { scenes: [line("One cloud."), { ...line("Two clouds."), id: "s2" }], voice: VOICE },
        });
        await yesTo(VIDEO, "s1");
        await yesTo(VIDEO, "s2");
        await start();
        const asked = { videoId: VIDEO, until: "voice", only: ["s2"] };
        const { fingerprint, parts } = (await call("studio.make", asked)).bill;
        expect(parts.map(({ scene }: { scene: string }) => scene)).toEqual(["s2"]);
        const whole = { videoId: VIDEO, until: "voice", fingerprint, confirmed: true };
        await expect(call("studio.yes", whole)).rejects.toThrow("bill changed");
        const [jobId] = (await call("studio.yes", { ...asked, fingerprint, confirmed: true })).jobs;
        await ended(jobId);
        expect(bills).toEqual(["Two clouds."]);
    });

    test("a part that a person stopped is never paid by a later service, and a new yes makes it", async () => {
        await setLimit(5);
        isBusy = true;
        await start();
        const jobId = await sayYes();
        await until(() => refused === 1 && listOrders()[0]?.notBefore !== null);
        await call("job.cancel", { jobId });
        await ended(jobId);
        await until(() => listOrders()[0]?.stoppedAt !== null);
        await stop();
        [isBusy, refused] = [false, 0];
        timeIsOver();

        await start();
        await Bun.sleep(300);
        expect([bills, service?.jobs.list().filter(({ state }) => state === "queued" || state === "running")]).toEqual([
            [],
            [],
        ]);
        expect(await voice()).toMatchObject({ state: "to-make", why: "You stopped it, and nothing was sent." });
        // The stop is also the end of the yes, so nobody else can send it either.
        const [order] = listOrders();
        await expect(call("job.again", { jobId })).rejects.toThrow("needs a new click");
        expect(order?.why?.code).toBe("stopped");

        await ended(await sayYes());
        expect([bills, (await voice()).state]).toEqual([["One cloud."], "have"]);
    });

    test("words that are gone are not paid when the limit is raised, whoever starts next", async () => {
        await start();
        await ended(await sayYes());
        expect([bills, listOrders()[0]?.why?.code]).toEqual([[], "limit"]);
        await call("studio.set", {
            videoId: VIDEO,
            revision: readVideo(VIDEO).revision,
            change: { scenes: [line("Two clouds.")] },
        });
        await stop();
        await setLimit(5);
        await start();
        await Bun.sleep(300);
        expect(bills).toEqual([]);
        expect(listOrders()[0]?.why?.text).toContain("does not have these words any more");
    });

    test("an order of before that still has its yes does not start for words that are gone", async () => {
        await start();
        await ended(await sayYes());
        await stop();
        // An older version changed the script and knew nothing of orders.
        const path = join(home, ".genesis-tools", "clips", "studio", VIDEO, "video.json");
        writeFileSync(path, readFileSync(path, "utf8").replaceAll("One cloud.", "Two clouds."));
        await setLimit(5);
        await start();
        await Bun.sleep(300);
        expect([bills, listOrders()[0]?.stoppedAt !== null]).toEqual([[], true]);
    });

    test("after the limit was raised the next bill names the part, and one yes makes it", async () => {
        await start();
        await ended(await sayYes());
        expect(await voice()).toMatchObject({
            state: "to-make",
            why: "The spending limit is 0. Only a person can raise it.",
        });
        await setLimit(5);
        expect(await voice()).toMatchObject({ state: "to-make", why: null });
        expect((await bill()).parts).toHaveLength(1);
        await ended(await sayYes());
        expect([bills, (await voice()).state]).toEqual([["One cloud."], "have"]);
    });

    test("two orders of one place both go on after a start", async () => {
        const wish = {
            scope: `clips/studio/${VIDEO}/s1/a/motion`,
            accountId: "acc_x",
            provider: "xai",
            model: "m1",
            ask: { kind: "video" as const, prompt: "a cloud", seconds: 4 },
            costs: "money" as const,
            quote: { usd: 0.5, maxUsd: 0.5, credits: null },
        };

        for (const take of [1, 2]) {
            const { order } = await placeOrder({ ...wish, take });
            saveOrder({ ...order, state: "running", operation: { id: `r${take}` } });
        }

        await setPaused(true);
        await start();
        // Both go on; two jobs that are saved in the same millisecond have no order between them.
        const orders = service?.jobs.saved().map(({ params }) => String(params.orderId));
        expect(orders?.toSorted()).toEqual(
            listOrders()
                .map(({ id }) => id)
                .toSorted()
        );
        expect(service?.jobs.list()).toHaveLength(2);
    });

    test("the service has ended only when its folder is no longer watched, also when the folder is gone", async () => {
        let isWatched = true;
        await start(async () => ({
            unsubscribe: async () => {
                await Bun.sleep(20);
                isWatched = false;
                throw new Error("Unable to remove watcher: Invalid argument");
            },
        }));
        await stop();
        expect(isWatched).toBe(false);
    });

    test("an orders folder that cannot be made is not watched, and the start goes on", async () => {
        rmSync(ordersDir(), { recursive: true, force: true });
        mkdirSync(join(ordersDir(), ".."), { recursive: true });
        writeFileSync(ordersDir(), "a file stands where the folder belongs");
        const watch = new FolderWatch(
            () => {},
            async () => ({ unsubscribe: async () => {} })
        );

        await watch.start();
        await watch.stop();
    });

    test("a system that never lets go of the folder does not hold the end of the service", async () => {
        const watch = new FolderWatch(
            () => {},
            async () => ({ unsubscribe: () => new Promise<void>(() => {}) }),
            10
        );
        await watch.start();
        expect(await Promise.race([watch.stop().then(() => "ended"), Bun.sleep(2_000).then(() => "held")])).toBe(
            "ended"
        );
    });

    test("a part that a command orders is told too, because the orders do not lie in the clips folder", async () => {
        const heard: Changed[] = [];
        const sources = new Map<string, Parameters<NonNullable<WatcherOptions["subscribe"]>>[1]>();
        const watch = new FolderWatch(
            (changes) => heard.push(...changes),
            async (dir, callback) => {
                sources.set(dir, callback);
                return { unsubscribe: async () => {} };
            }
        );
        await watch.start();
        const dir = realpathSync(ordersDir());
        const files = ["mo_6a54da24cec3.json", "mo_33c27b2e40b1.json", ".mo_6a54da24cec3.json.tmp", "notes.json"];
        sources.get(dir)?.(
            null,
            files.map((name) => ({ type: "create", path: join(dir, name) }))
        );
        const end = Date.now() + 5_000;

        while (heard.length === 0 && Date.now() < end) {
            await Bun.sleep(25);
        }

        expect(heard).toEqual([{ what: "studio", id: null }]);
        await watch.stop();
    });

    test("only a person may call a recording his own voice", async () => {
        const path = toneFile(join(home, "me.wav"), 1);
        const sha = new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
        const spoken = { path, sha, of: wordsKey("One cloud.") };
        const set = (more: Record<string, unknown>) =>
            call("studio.set", {
                videoId: VIDEO,
                revision: readVideo(VIDEO).revision,
                change: { scenes: [{ ...line("One cloud."), spoken: { ...spoken, ...more } }] },
            });
        await start();
        isAgent = true;
        client?.close();
        client = await RpcSocketClient.connect({
            socket: service?.entry.socket ?? "",
            logScope: "test",
            label: "agent",
        });
        await expect(set({})).rejects.toThrow("Only a person may say");
        await expect(set({ by: "person" })).rejects.toThrow("Only a person may say");
        isAgent = false;
        expect((await set({})).video.scenes[0].spoken).toEqual({ ...spoken, by: "person" });
        // From then on an agent can change the pictures around it, and not the file behind it.
        isAgent = true;
        expect((await set({ by: null })).video.scenes[0].spoken.by).toBe("person");
        await expect(set({ sha: "another" })).rejects.toThrow("Only a person may say");
    });
});
