import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, fstatSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Experimental_VideoModelV4 as VideoModelV4 } from "@ai-sdk/provider";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { vaultPurpose } from "@genesiscz/utils/security/vault-purpose";
import { atomicWriteIo } from "@genesiscz/utils/storage/atomic-file";
import { APICallError } from "ai";
import { mediaOffers } from "../catalog/media";
import type { MediaAsk, MediaOffer } from "../catalog/media/types";
import { quoteMedia, shapeProblems } from "../catalog/media/types";
import { AiConfigStore } from "../config/AiConfigStore";
import { type AccountEntry, CONFIG_VERSION } from "../config/schema";
import type { MediaFailure, ProviderPlugin } from "../providers/plugin-types";
import { _resetBuiltInPluginsForTest, registerBuiltInPlugins } from "../providers/plugins";
import { _resetPluginsForTest, providerPlugin, registerPlugin } from "../providers/registry";
import { queryUsage } from "../usage";
import { type Checked, type DriveDeps, driveOrder, type Maker, type Started } from "./drive";
import { admit, admitNow, nextStep, type Repeat, refusedStart, reserve } from "./gate";
import { costsOf, madeOf, makeMedia, vaultReason, wishFor } from "./make";
import { videoMaker } from "./makers";
import { fingerprintOf, heldUsd, type MediaOrder, servedBy, usdText, type Wish, type YesItem } from "./order";
import { giveYes, setLimit, settleOrder } from "./person";
import { fileRefOf, listOrders, placeOrder, readOrder, readRef, saveOrder, writeLimit } from "./store";

/** What a paid order may and may not do, without a process of its own. The crashes are in crash.test.ts. */

let home: string;
let outside: string[] = [];
const realFetch = globalThis.fetch;

/** 🛑 A test of this folder never talks to a service: the request is written down and refused. */
function noNetwork(): void {
    const refuse = async (input: string | URL | Request) => {
        outside.push(input instanceof Request ? input.url : String(input));
        throw new Error("A test tried to reach the network");
    };
    globalThis.fetch = Object.assign(refuse, { preconnect: () => {} });
}

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gt-media-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
    AiConfigStore.invalidate();
    outside = [];
    noNetwork();
});
afterEach(() => {
    globalThis.fetch = realFetch;
    env.testing.unset("GENESIS_TOOLS_HOME");
    AiConfigStore.invalidate();
});

const ISO = "2026-12-28T05:00:00.000Z";
const order = (more: Partial<MediaOrder> = {}): MediaOrder => ({
    version: 1,
    id: "mo_1",
    recipe: "r1",
    take: 1,
    scope: "test",
    accountId: "acc_a",
    provider: "fake",
    model: "m1",
    ask: { kind: "video", prompt: "a", seconds: 5 },
    costs: "money",
    quote: { usd: 0.16, maxUsd: 0.16, credits: null },
    state: "queued",
    key: "k",
    keySentAt: null,
    operation: null,
    notBefore: null,
    yesId: null,
    stoppedAt: null,
    uploads: {},
    cost: null,
    why: null,
    file: null,
    words: null,
    booked: false,
    askedAt: ISO,
    sentAt: null,
    endedAt: null,
    ...more,
});
const other = (more: Partial<MediaOrder>) =>
    order({ id: "mo_2", recipe: "r2", sentAt: "2026-12-10T10:00:00.000Z", ...more });

describe("the gate", () => {
    const yes = (more: Partial<YesItem> = {}) => [
        {
            id: "yes_1",
            at: ISO,
            items: [
                {
                    ...{ recipe: "r1", take: 1, accountId: "acc_a", maxUsd: 0.16, credits: null, seconds: 5 },
                    ...{ order: null, overAt: null },
                    ...more,
                },
            ],
        },
    ];
    const limit = (usd: number) => ({ version: 1 as const, usd, since: "2026-12-01T00:00:00.000Z" });
    const ask = (input: Partial<Parameters<typeof admit>[0]>) => {
        const answer = admit({ order: order(), orders: [], limit: limit(5), yeses: yes(), ...input });
        return answer.ok ? answer.yesId : answer.code;
    };
    const quoted = (maxUsd: number | null) => ({ usd: maxUsd, maxUsd, credits: null });
    const plan = (credits: number | null) => order({ costs: "quota", quote: { ...quoted(null), credits } });

    test.each([
        ["a limit and the yes for exactly this part", {}, "yes_1"],
        ["a limit of 0", { limit: limit(0) }, "limit"],
        [
            "a free part at a limit of 0 without a yes",
            { order: order({ costs: "free" }), limit: limit(0), yeses: [] },
            null,
        ],
        ["no price is never free", { order: order({ quote: quoted(null) }) }, "price"],
        ["a price of 0 on an account that costs is a mistake", { order: order({ quote: quoted(0) }) }, "price"],
        ["a price below 0 frees no room", { order: order({ quote: quoted(-1) }) }, "price"],
        ["no yes", { yeses: [] }, "yes"],
        ["the yes was for the first take", { order: order({ take: 2 }) }, "yes"],
        ["a yes does not lift a stop", { order: order({ stoppedAt: ISO }) }, "yes"],
        ["the yes was for another account", { yeses: yes({ accountId: "acc_b" }) }, "yes"],
        ["the yes was for other words", { order: order({ recipe: "r9" }) }, "yes"],
        ["the price rose after the yes", { order: order({ quote: quoted(0.2) }) }, "yes"],
        ["the price fell after the yes", { order: order({ quote: quoted(0.1) }) }, "yes_1"],
        ["a subscription without a yes", { order: plan(35), yeses: [], limit: limit(0) }, "yes"],
        [
            "a subscription with a yes needs no limit",
            { order: plan(35), yeses: yes({ credits: 35 }), limit: limit(0) },
            "yes_1",
        ],
        [
            "a subscription that asks for more credits than the yes",
            { order: plan(70), yeses: yes({ credits: 35 }) },
            "yes",
        ],
        ["a subscription without a price in credits", { order: plan(null) }, "yes_1"],
        [
            "a longer video of a subscription that names no price",
            { order: { ...plan(null), ask: { ...order().ask, seconds: 30 } } },
            "yes",
        ],
        [
            "a subscription that named its credits and does not any more",
            { order: plan(null), yeses: yes({ credits: 35 }) },
            "yes",
        ],
        ["the yes let this order go before", { yeses: yes({ order: "mo_1" }) }, "yes_1"],
        ["the yes let another order go before", { yeses: yes({ order: "mo_9" }) }, "yes"],
        ["the yes is over", { yeses: yes({ overAt: ISO }) }, "yes"],
    ] satisfies Array<[string, Partial<Parameters<typeof admit>[0]>, string | null]>)("%s", (_name, input, answer) => {
        expect(ask(input)).toBe(answer);
    });

    test.each([
        ["unsure, at its most", { state: "unsure" }, "limit"],
        [
            "running, and sent before the limit was set",
            { state: "running", sentAt: "2026-11-01T00:00:00.000Z" },
            "limit",
        ],
        [
            "sending, and sent before the limit was set",
            { state: "sending", sentAt: "2026-11-01T00:00:00.000Z" },
            "limit",
        ],
        ["ready, at what was paid", { state: "ready", cost: { usd: 0.4, source: "supplied" } }, "limit"],
        ["ready for less than its most", { state: "ready", cost: { usd: 0.3, source: "supplied" } }, "yes_1"],
        [
            "ready, and paid before the limit was set",
            { state: "ready", cost: { usd: 9, source: "supplied" }, sentAt: "2026-11-01T00:00:00.000Z" },
            "yes_1",
        ],
        ["failed before the service took it", { state: "failed" }, "yes_1"],
        ["taken and failed, and nobody said if it was paid", { state: "failed", operation: { id: "x" } }, "limit"],
        [
            "taken and failed, and not paid",
            { state: "failed", operation: { id: "x" }, cost: { usd: 0, source: "supplied" } },
            "yes_1",
        ],
        ["queued", { state: "queued", sentAt: null }, "yes_1"],
        ["a subscription", { state: "running", costs: "quota" }, "yes_1"],
    ] satisfies Array<[string, Partial<MediaOrder>, string]>)(
        "beside an order of 0.40 that is %s",
        (_name, more, answer) => {
            const beside = other({ quote: quoted(0.4), ...more });
            expect(ask({ limit: limit(0.5), orders: [beside, order()] })).toBe(answer);
        }
    );

    test("a paid request leaves at one place, and only the door makes a permit", async () => {
        const root = join(import.meta.dir, "../../../..");
        const found: Record<string, string[]> = { start: [], sdk: [], permit: [] };
        const places = {
            start: /await maker\.start\(/,
            sdk: /experimental_(?:start|generate)Video\(/,
            permit: /new StartPermit\(/,
        };

        for (const folder of ["src/utils/ai", "src/ai", "src/clips"]) {
            for await (const path of new Bun.Glob(`${folder}/**/*.ts`).scan({ cwd: root })) {
                if (path.endsWith(".test.ts")) {
                    continue;
                }

                const text = await Bun.file(join(root, path)).text();

                for (const [name, pattern] of Object.entries(places)) {
                    found[name]?.push(
                        ...text
                            .split(pattern)
                            .slice(1)
                            .map(() => path)
                    );
                }
            }
        }

        expect(found).toMatchObject({
            start: ["src/utils/ai/media/drive.ts"],
            sdk: ["src/utils/ai/media/makers.ts"],
            permit: ["src/utils/ai/media/gate.ts"],
        });
    });

    test("what comes next after a crash", () => {
        const key: Repeat = { how: "same-key", hours: 24 };
        const next = (more: Partial<MediaOrder>, repeat: Repeat, now = "2026-12-28T06:00:00.000Z") =>
            nextStep(order({ keySentAt: ISO, ...more }), repeat, new Date(now));
        expect([
            next({ state: "queued" }, { how: "ask" }),
            next({ state: "queued", notBefore: "2026-12-28T06:05:00.000Z" }, { how: "ask" }),
            next({ state: "sending" }, key),
            next({ state: "sending" }, { how: "search" }),
            next({ state: "sending" }, { how: "ask" }),
            next({ state: "running", operation: { id: "r1" } }, { how: "ask" }),
            next({ state: "unsure" }, key),
            next({ state: "ready" }, key),
        ]).toEqual(["start", "wait", "start-again", "search", "unsure", "check", "rest", "rest"]);
        expect(next({ state: "sending" }, key, "2026-12-30T06:00:00.000Z")).toBe("unsure");
        expect(next({ state: "sending" }, key, "2026-12-27T06:00:00.000Z")).toBe("unsure");
        expect(next({ state: "sending", keySentAt: null }, key)).toBe("unsure");
        expect(next({ state: "sending", costs: "free" }, { how: "ask" })).toBe("start-again");
        const stoppedAt = ISO;
        // After a stop nothing leaves any more: what was never sent rests, and what may have been sent is a question.
        expect([
            next({ state: "queued", stoppedAt }, key),
            next({ state: "queued", stoppedAt, notBefore: "2026-12-28T06:05:00.000Z" }, key),
            next({ state: "sending", stoppedAt }, key),
            next({ state: "sending", stoppedAt }, { how: "search" }),
            next({ state: "sending", stoppedAt, costs: "free" }, { how: "ask" }),
            next({ state: "running", stoppedAt, operation: { id: "r1" } }, key),
        ]).toEqual(["rest", "rest", "unsure", "search", "rest", "check"]);
        expect([refusedStart("queued"), refusedStart("sending")]).toEqual(["queued", "unsure"]);
    });
});

const quote = { usd: 0.5, maxUsd: 0.5, credits: null };
const wish = (prompt = "a", more: Partial<Wish> = {}): Wish => ({
    scope: "test/drive",
    accountId: "acc_a",
    provider: "fake",
    model: "m1",
    ask: { kind: "video", prompt, seconds: 5 },
    costs: "money",
    quote,
    ...more,
});
const yesTo = (...wishes: Wish[]) => giveYes(wishes, fingerprintOf(wishes));
const orderFile = (id: string) => join(home, ".genesis-tools/ai/media/orders", `${id}.json`);

describe("a wish, its order and its yes", () => {
    test("the content of a picture is in the recipe, its path and the seconds are not", async () => {
        const picture = (path: string, sha: string) => ({ ask: { ...wish().ask, firstFrame: { path, sha } } });
        const first = (await placeOrder(wish("a", picture("/one.png", "s1")))).order;
        expect((await placeOrder(wish("a", picture("/two.png", "s1")))).order.id).toBe(first.id);
        expect((await placeOrder(wish("a", picture("/one.png", "s2")))).isNew).toBe(true);
    });

    test("a take that is long enough serves a shorter shot, and a longer one gets the next take", async () => {
        const seconds = (value: number) => ({ ask: { ...wish().ask, seconds: value } });
        const { order: made } = await placeOrder(wish());
        const file = { path: "/x.mp4", sha: "s", bytes: 1, mediaType: "video/mp4", seconds: 5 };
        saveOrder({ ...made, state: "ready", keySentAt: ISO, file });
        expect((await placeOrder(wish("a", seconds(4)))).order.id).toBe(made.id);
        expect(servedBy(listOrders(), wish("a", seconds(8)))).toMatchObject({ order: null, take: 2 });
        expect((await placeOrder(wish("a", seconds(8)))).order.take).toBe(2);
    });

    test("an order that was never sent takes the newest price, one that was sent keeps its own", async () => {
        const dearer = wish("a", { quote: { ...quote, usd: 0.7, maxUsd: 0.7 }, accountId: "acc_b" });
        const { order: placed } = await placeOrder(wish());
        expect((await placeOrder(dearer)).order).toMatchObject({
            id: placed.id,
            accountId: "acc_b",
            quote: { maxUsd: 0.7 },
        });
        saveOrder({ ...placed, state: "running", keySentAt: ISO, operation: { id: "x" } });
        expect((await placeOrder(dearer)).order).toMatchObject({ accountId: "acc_a", quote: { maxUsd: 0.5 } });
    });

    test("a shorter order on its way does not serve a longer wish, and no second take is written by itself", async () => {
        const seconds = (value: number) => ({ ask: { ...wish().ask, seconds: value } });
        const { order: made } = await placeOrder(wish());

        for (const state of ["running", "sending", "unsure"] as const) {
            saveOrder({ ...made, state, keySentAt: ISO, operation: state === "running" ? { id: "x" } : null });
            await expect(placeOrder(wish("a", seconds(8)))).rejects.toThrow(`is ${state} with 5 s, and this needs 8 s`);
            expect((await placeOrder(wish("a", seconds(4)))).order.id).toBe(made.id);
        }

        expect(listOrders()).toHaveLength(1);
        expect((await placeOrder(wish("a", { ...seconds(8), take: 2 }))).order.take).toBe(2);
    });

    test("a yes to a longer shot is for the take that it really gets", async () => {
        const seconds = (value: number) => ({ ask: { ...wish().ask, seconds: value } });
        const { order: short } = await placeOrder(wish());
        saveOrder({ ...short, state: "ready" });
        await setLimit(5);
        await yesTo(wish("a", seconds(8)));
        const { order: long } = await placeOrder(wish("a", seconds(8)));
        expect(long.take).toBe(2);
        expect(admitNow(long)).toMatchObject({ ok: true });
    });

    test("an amount that a person agrees to is never shown lower than it is", () => {
        expect([1.1132, 1.1, 0, 2.5, 0.00001, 1.11321].map(usdText)).toEqual([
            "$1.1132",
            "$1.10",
            "$0.00",
            "$2.50",
            "$0.0001",
            "$1.1133",
        ]);
        const quote = { usd: 1.1132, maxUsd: 1.1132, credits: null };
        const limit = { version: 1 as const, usd: 5, since: "" };
        const asked = admit({ order: order({ quote }), orders: [], limit, yeses: [] });
        expect(asked).toMatchObject({ text: expect.stringContaining("at $1.1132 yet") });
    });

    test("a yes is only for the bill that was shown, whatever the order of its parts", async () => {
        const dearer = wish("a", { quote: { ...quote, maxUsd: 0.7 } });
        expect(fingerprintOf([wish("a"), wish("b")])).toBe(fingerprintOf([wish("b"), wish("a")]));
        expect(() => giveYes([dearer], fingerprintOf([wish()]))).toThrow("The bill changed");
    });

    test("a yes is for one order, also when its file is lost", async () => {
        await setLimit(5);
        await yesTo(wish());
        const { order: first } = await placeOrder(wish());
        expect(await driveOrder(first.id, deps(maker([running], [{ is: "landed", piece }])))).toMatchObject({
            state: "ready",
        });
        renameSync(orderFile(first.id), join(home, "lost.json"));
        const { order: second } = await placeOrder(wish());
        expect([second.id === first.id, second.take]).toEqual([false, 1]);
        const rests = await driveOrder(second.id, deps(maker([])));
        expect([rests?.state, rests?.why?.code]).toEqual(["queued", "yes"]);
        // Also when the first one was lost before it was sent.
        await yesTo(wish("b"));
        const { order: third } = await placeOrder(wish("b"));
        renameSync(orderFile(third.id), join(home, "lost.json"));
        expect(admitNow((await placeOrder(wish("b"))).order)).toMatchObject({ ok: false, code: "yes" });
    });

    test("an order that cannot be read stops the money, because it could be a paid one", async () => {
        await setLimit(5);
        await yesTo(wish());
        const { order: placed } = await placeOrder(wish());
        writeFileSync(orderFile("mo_broken"), "{}");
        await expect(driveOrder(placed.id, deps(maker([])))).rejects.toThrow("mo_broken.json does not fit its schema");
        expect(readOrder(placed.id).state).toBe("queued");
    });
});

/** Answers in turn. What is asked for beyond them is a request too many. */
function maker(starts: Started[], checks: Checked[] = []): Maker & { sent: MediaOrder[] } {
    const sent: MediaOrder[] = [];
    return {
        sent,
        async start(permit) {
            sent.push(permit.order);
            const answer = starts.shift();

            if (!answer) {
                throw new Error("one request too many");
            }

            return answer;
        },
        async check() {
            const answer = checks.shift();

            if (!answer) {
                throw new Error("offline");
            }

            return answer;
        },
    };
}

function deps(by: Maker, repeat: Repeat = { how: "ask" }, more: Partial<DriveDeps> = {}): DriveDeps {
    const signal = new AbortController().signal;
    return { app: "test", signal, checkEveryMs: 1, made: async () => ({ repeat, bind: async () => by }), ...more };
}

const running: Started = { is: "running", operation: { id: "j1" } };
const piece = { data: { bytes: new Uint8Array([1, 2]) }, mediaType: "video/mp4", seconds: 5 };
const failure = (code: MediaFailure["code"], more: Partial<MediaFailure> = {}) =>
    ({ is: "failed", failure: { code, text: code, ...more } }) as const;
const soon = () => new Date(Date.now() + 5).toISOString();

describe("what goes to the disk", () => {
    test("Windows, which refuses to sync a folder, writes all the same", () => {
        const platform = process.platform;
        const realSync = atomicWriteIo.fsyncSync;
        atomicWriteIo.fsyncSync = (fd) => {
            if (fstatSync(fd).isDirectory()) {
                throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
            }

            realSync(fd);
        };
        Object.defineProperty(process, "platform", { value: "win32" });

        try {
            expect(writeLimit(3).usd).toBe(3);
        } finally {
            Object.defineProperty(process, "platform", { value: platform });
            atomicWriteIo.fsyncSync = realSync;
        }
    });

    test("an account whose pictures are ordered declares no picture for ai.image, which asks nobody", () => {
        registerBuiltInPlugins();
        expect(["openai", "xai"].filter((id) => providerPlugin(id).capabilities.has("image"))).toEqual([]);
    });
});

describe("driving an order", () => {
    let placed: MediaOrder;

    beforeEach(async () => {
        await setLimit(5);
        await yesTo(wish());
        placed = (await placeOrder(wish())).order;
    });

    const usage = () => {
        const now = Date.now();
        const day = 86_400_000;
        return queryUsage({ from: new Date(now - day).toISOString(), to: new Date(now + day).toISOString() }).events;
    };

    test("the file is kept under its content, and the price of the list is booked as such", async () => {
        const by = maker([running], [{ is: "running" }, { is: "landed", piece }]);
        const done = await driveOrder(placed.id, deps(by));
        expect(done).toMatchObject({
            state: "ready",
            cost: { usd: 0.5, source: "catalog" },
            booked: true,
            words: null,
        });
        expect(readRef({ path: done?.file?.path ?? "", sha: done?.file?.sha ?? "" })).toHaveLength(2);
        const about = { orderId: placed.id, use: "movie", run: placed.id, about: 'It makes a movie: "a".' };
        expect(usage()).toMatchObject([{ costUsd: 0.5, costSource: "catalog", meta: about }]);
        expect(usage()[0]?.meta?.ms).toBeNumber();
    });

    test("a result that landed before a crash is booked with the time that it took", async () => {
        const sentAt = new Date(Date.now() - 5_000).toISOString();
        const endedAt = new Date().toISOString();
        const cost = { usd: 0.5, source: "catalog" } as const;
        saveOrder({ ...placed, state: "ready", sentAt, endedAt, cost, booked: false });
        await driveOrder(placed.id, deps(maker([])));
        expect(usage()[0]?.meta?.ms).toBe(Date.parse(endedAt) - Date.parse(sentAt));
    });

    test("an order that may have been sent is not held for less when the price fell since", async () => {
        const now = new Date().toISOString();
        const cheaper = { usd: 0.3, maxUsd: 0.3, credits: null };
        const repeat: Repeat = { how: "same-key", hours: 24 };
        const sent = () => saveOrder({ ...placed, state: "sending", keySentAt: now, sentAt: now });

        sent();
        const gone: DriveDeps["made"] = async () => ({
            repeat,
            quote: cheaper,
            problem: "The model ended.",
            bind: async () => maker([]),
        });
        await driveOrder(placed.id, deps(maker([]), repeat, { made: gone }));
        expect(readOrder(placed.id)).toMatchObject({ state: "unsure", quote: { usd: 0.5, maxUsd: 0.5 } });

        sent();
        await setLimit(0);
        await reserve(placed.id, { repeat, quote: cheaper });
        expect(readOrder(placed.id)).toMatchObject({ state: "unsure", quote: { usd: 0.5, maxUsd: 0.5 } });
        expect((await settleOrder(placed.id, "paid")).cost).toMatchObject({ usd: 0.5 });
    });

    test("a stopped order that a yes still covers is asked about again", async () => {
        saveOrder({ ...placed, stoppedAt: ISO });
        expect(admitNow(readOrder(placed.id))).toMatchObject({ ok: false, code: "yes" });
        await yesTo(wish());
        expect(admitNow(readOrder(placed.id))).toMatchObject({ ok: true });
    });

    test("a clock that was set back takes no order out of the limit", async () => {
        const since = new Date(Date.now() + 3_600_000).toISOString();
        const limit = { version: 1, usd: 0.6, since };
        writeFileSync(join(home, ".genesis-tools/ai/media/limit.json"), SafeJSON.stringify(limit));
        await driveOrder(placed.id, deps(maker([running], [{ is: "landed", piece }])));
        await yesTo(wish("b"));
        const { order: second } = await placeOrder(wish("b"));
        expect(await driveOrder(second.id, deps(maker([])))).toMatchObject({ state: "queued", why: { code: "limit" } });
    });

    test("a refused content keeps the words of the service in the order only, and its fee is booked", async () => {
        const text = "It refused the content of key sk-secret.";
        const by = maker([failure("refused", { text, chargedUsd: 0.05 })]);
        const done = await driveOrder(placed.id, deps(by));
        expect(done).toMatchObject({ state: "failed", why: { text }, cost: { usd: 0.05 } });
        expect(usage()).toMatchObject([
            { costUsd: 0.05, costSource: "supplied", meta: { failed: "The order failed: refused." } },
        ]);
        expect(SafeJSON.stringify(usage())).not.toContain("secret");
        expect(await driveOrder(placed.id, deps(by))).toMatchObject({ state: "failed" });
        expect(by.sent.length).toBe(1);
    });

    test("taken and then failed without a word about the charge: it holds its most until a person looks", async () => {
        const done = await driveOrder(placed.id, deps(maker([running], [failure("failed", { text: "Broken." })])));
        expect(done?.why?.text).toBe("Broken. The service did not say if it was paid.");
        expect(heldUsd(readOrder(placed.id))).toBe(0.5);
        await settleOrder(placed.id, "not-paid");
        expect(heldUsd(readOrder(placed.id))).toBe(0);
        await expect(settleOrder(placed.id, "not-paid")).rejects.toThrow("nothing to settle");
        expect(usage()).toEqual([]);
    });

    test("too many questions are no too many orders: nothing is sent again", async () => {
        const by = maker([running], [failure("busy"), { is: "landed", piece }]);
        expect(await driveOrder(placed.id, deps(by))).toMatchObject({ state: "ready" });
        expect(by.sent.length).toBe(1);
    });

    test("a question that fails ends nothing, and the reason stands in the order meanwhile", async () => {
        const seen: Array<string | undefined> = [];
        const by = maker([running], []);
        const stop = new AbortController();
        const changed = ({ why }: MediaOrder) => {
            seen.push(why?.text);

            if (why) {
                stop.abort();
            }
        };
        const left = await driveOrder(placed.id, deps(by, undefined, { signal: stop.signal, changed }));
        expect(left).toMatchObject({ state: "running", operation: { id: "j1" } });
        expect(seen.at(-1)).toBe("It goes on, but asking for it failed: offline");
    });

    test("after a lost answer the same key is sent, and too many requests keeps the money held", async () => {
        const keySentAt = new Date(Date.now() - 3_600_000).toISOString();
        saveOrder({ ...placed, state: "sending", sentAt: soon(), keySentAt });
        const states: string[] = [];
        const by = maker([failure("busy", { retryAt: soon() }), running], [{ is: "landed", piece }]);
        const changed = (now: MediaOrder) => states.push(`${now.state} ${heldUsd(now)}`);
        await driveOrder(placed.id, deps(by, { how: "same-key", hours: 24 }, { changed }));
        expect(states).toEqual(["sending 0.5", "sending 0.5", "sending 0.5", "running 0.5", "ready 0.5"]);
        expect(by.sent.map((now) => [now.key, now.keySentAt])).toEqual(Array(2).fill([placed.key, keySentAt]));
    });

    test("after a lost answer a refusal of the same key proves nothing about the first one", async () => {
        saveOrder({ ...placed, state: "sending", sentAt: soon(), keySentAt: new Date().toISOString() });
        const by = maker([failure("auth", { text: "Wrong key." })]);
        const left = await driveOrder(placed.id, deps(by, { how: "same-key", hours: 24 }));
        expect([left?.state, heldUsd(readOrder(placed.id))]).toEqual(["unsure", 0.5]);
    });

    test("a lost answer while we live is handled as after a crash: the same key again, or the list of the service", async () => {
        const unknown: Started = { is: "unknown", text: "HTTP 503" };
        const twice = maker([unknown, running], [{ is: "landed", piece }]);
        const again: Repeat = { how: "same-key", hours: 24 };
        expect(await driveOrder(placed.id, deps(twice, again, { waitMs: 1 }))).toMatchObject({ state: "ready" });
        expect(twice.sent.map(({ key }) => key)).toEqual([placed.key, placed.key]);

        await yesTo(wish("b"));
        const { order: listed } = await placeOrder(wish("b"));
        const once = maker([unknown], [{ is: "landed", piece }]);
        const find = async () => ({ id: "j9" });
        const made = async () => ({ repeat: { how: "search" } as const, find, bind: async () => once });
        expect(await driveOrder(listed.id, { ...deps(once), waitMs: 1, made })).toMatchObject({
            operation: { id: "j9" },
        });
        expect(once.sent.length).toBe(1);
    });

    test("a maker that breaks is a lost answer, and for a free part only a failure", async () => {
        const broken = maker([]);
        expect(await driveOrder(placed.id, deps(broken))).toMatchObject({ state: "unsure" });
        const { order: free } = await placeOrder(wish("free", { costs: "free" }));
        expect(await driveOrder(free.id, deps(maker([])))).toMatchObject({ state: "failed" });
    });

    test("a result that the service threw away is paid and gone", async () => {
        const answer = async () => new Response("", { status: 410 });
        const by = maker([running], [{ is: "landed", piece: { ...piece, data: { url: "https://x.test/a.mp4" } } }]);
        const transport = Object.assign(answer, { preconnect: () => {} });
        const done = await driveOrder(placed.id, deps(by, undefined, { fetch: transport }));
        expect(done).toMatchObject({ state: "failed", why: { code: "gone" }, cost: { usd: 0.5 }, booked: true });
    });

    test("an account whose key cannot be read sends nothing and stays in the queue", async () => {
        const made = async () => ({
            repeat: { how: "ask" } as const,
            bind: () => Promise.reject(new Error("vault is locked")),
        });
        const left = await driveOrder(placed.id, { ...deps(maker([])), made });
        expect(left).toMatchObject({ state: "queued", why: { code: "auth", text: "vault is locked" }, sentAt: null });
    });
});

/** A model of the SDK whose start answers with what the test gives. */
function model(start: () => unknown): VideoModelV4 & { sent: Array<Record<string, unknown>> } {
    const sent: Array<Record<string, unknown>> = [];
    return {
        specificationVersion: "v4",
        provider: "fake",
        modelId: "m1",
        maxVideosPerCall: 1,
        sent,
        async doStart(options) {
            sent.push({ ...options });
            const answer = start();

            if (answer instanceof Error) {
                throw answer;
            }

            const response = { timestamp: new Date(), modelId: "m1", headers: undefined };
            return { operation: { id: "j1" }, warnings: [], response };
        },
        async doStatus() {
            throw new Error("never");
        },
    };
}

const http = (statusCode: number, responseHeaders?: Record<string, string>) =>
    new APICallError({ message: "said no", url: "https://x.test", requestBodyValues: {}, statusCode, responseHeaders });

describe("the paid request of a video", () => {
    beforeEach(async () => {
        await setLimit(5);
    });

    async function start(answer: () => unknown, ask: Partial<MediaAsk> = {}) {
        const full = wish("a", { ask: { ...wish().ask, ...ask } });
        await yesTo(full);
        const { order: placed } = await placeOrder(full);
        const by = model(answer);
        const stop = new AbortController();
        const changed = ({ state }: MediaOrder) => state !== "sending" && stop.abort();
        const real = videoMaker({ model: by, readFile: readRef });
        const done = await driveOrder(placed.id, deps(real, undefined, { signal: stop.signal, changed }));
        return { done, sent: by.sent, key: placed.key };
    }

    test("carries the key of the order and whole seconds", async () => {
        const { done, sent, key } = await start(() => "ok", { seconds: 4.2, size: "720p" });
        expect(done?.state).toBe("running");
        expect(sent).toMatchObject([{ duration: 5, providerOptions: { fake: { resolution: "720p" } } }]);
        expect(sent[0]?.headers).toMatchObject({ "idempotency-key": key });
    });

    test.each([
        ["500", http(500), "unsure"],
        ["409", http(409), "unsure"],
        ["a broken connection", Object.assign(new Error("closed"), { code: "ECONNRESET" }), "unsure"],
        ["400", http(400), "failed"],
        ["401", http(401), "failed"],
        ["429", http(429), "queued"],
        ["no connection at all", Object.assign(new Error("no"), { code: "ConnectionRefused" }), "queued"],
    ] as const)("is sent once when the answer is %s", async (_name, error, state) => {
        const { done, sent } = await start(() => error);
        expect([done?.state, sent.length]).toEqual([state, 1]);
    });

    test("waits as long as the service says", async () => {
        const { done } = await start(() => http(429, { "retry-after": "120" }));
        const waits = Date.parse(done?.notBefore ?? "") - Date.now();
        expect(waits).toBeGreaterThan(110_000);
        expect(waits).toBeLessThan(121_000);
    });

    test("does not leave when the picture is not the one of the yes any more", async () => {
        const path = join(home, "first.png");
        writeFileSync(path, "one");
        const firstFrame = fileRefOf(path);
        writeFileSync(path, "two");
        const { done, sent } = await start(() => "ok", { firstFrame });
        expect([done?.state, done?.why?.code, sent.length]).toEqual(["failed", "bad-ask", 0]);
    });
});

const account = (provider: string, more: Partial<AccountEntry> = {}): AccountEntry => ({
    id: `acc_${provider.replaceAll("-", "_")}`,
    name: provider,
    provider,
    enabled: true,
    billing: { mode: "metered" },
    credentials: { apiKey: "test-key" },
    useEnvApiKey: false,
    ...more,
});

function writeAccounts(accounts: AccountEntry[]): void {
    const dir = join(home, ".genesis-tools", "ai");
    mkdirSync(dir, { recursive: true });
    const config = { version: CONFIG_VERSION, _schemaVersion: 3, accounts, defaults: {} };
    writeFileSync(join(dir, "config.json"), SafeJSON.stringify(config, null, 2));
    AiConfigStore.invalidate();
}

/** An ask that this row can do, as large as it goes. */
function largestAsk({ kind, shape }: MediaOffer): MediaAsk {
    return {
        kind,
        prompt: "a cloud",
        seconds: kind === "video" ? (shape.seconds?.max ?? 5) : undefined,
        size: shape.sizes?.at(-1),
        aspect: shape.aspects?.[0],
        language: shape.languages?.[0],
        voice: kind === "speech" ? (shape.voices?.[0] ?? "voice-a") : undefined,
    };
}

const videoRow: MediaOffer = {
    provider: "fake",
    model: "m1",
    kind: "video",
    title: "Fake",
    shape: { seconds: { min: 1, max: 10 }, sizes: ["720p"], firstFrame: true, references: 2 },
    price: [{ size: "720p", per: "second", usd: 0.01, perInputPictureUsd: 0.002 }],
    refusalUsd: 0.05,
    readAt: "2026-12-28",
};

describe("the rows of the catalog", () => {
    const paid = () => mediaOffers().filter(({ provider }) => providerPlugin(provider).kind === "api-key");

    test("no row leaves this Mac without a limit file, also with a yes", async () => {
        const providers = [...new Set(paid().map(({ provider }) => provider))];
        writeAccounts(providers.map((provider) => account(provider)));

        for (const offer of paid()) {
            const { provider, model: name } = offer;
            const ask = largestAsk(offer);
            const full = {
                scope: "test/rows",
                account: `acc_${provider.replaceAll("-", "_")}`,
                provider,
                model: name,
                ask,
            };
            const row = await wishFor(full);
            expect([name, row.costs]).toEqual([name, "money"]);
            await yesTo(row);
            const left = await makeMedia(row, { app: "test", signal: new AbortController().signal });
            expect([name, left.state, left.why?.code === "limit" || left.why?.code === "price"]).toEqual([
                name,
                "queued",
                true,
            ]);
        }

        expect(paid().length).toBeGreaterThan(9);
        expect(outside).toEqual([]);
    });

    test("each row says when it was read, and each voice says what it allows", () => {
        for (const offer of mediaOffers()) {
            expect(offer.readAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            expect([offer.model, (offer.voice?.why.length ?? 0) > 0]).toEqual([offer.model, offer.kind === "speech"]);
            expect(shapeProblems(offer, largestAsk(offer), offer.readAt)).toEqual([]);
        }
    });

    test("an estimated price holds more than it names, and silence about sound pays the price with sound", () => {
        const rowOf = (provider: string) => mediaOffers().find((offer) => offer.provider === provider) ?? videoRow;
        const ask: MediaAsk = { kind: "video", prompt: "a", seconds: 4, size: "720p" };
        expect(quoteMedia(rowOf("byteplus"), ask)).toMatchObject({ usd: 1.012, maxUsd: 1.1132 });
        const veo = rowOf("openrouter");
        const usd = (sound?: boolean) => quoteMedia(veo, { ...ask, sound }).usd;
        expect([usd(), usd(true), usd(false)]).toEqual([1.6, 1.6, 0.8]);
        expect(shapeProblems(veo, { ...ask, seconds: 5 }, "2026-12-28")).toEqual(["it makes 4, 6, 8 s"]);
    });

    test("the most that a part can cost covers the fee for a refusal and every picture that goes in", () => {
        const picture = { path: "/a.png", sha: "s" };
        const ask: MediaAsk = {
            kind: "video",
            prompt: "a",
            seconds: 2.1,
            size: "720p",
            firstFrame: picture,
            references: [picture],
        };
        const row = videoRow;
        expect(quoteMedia(row, ask)).toEqual({ usd: 0.034, maxUsd: 0.05, credits: null });
        expect(quoteMedia(row, { ...ask, size: undefined })).toEqual({ usd: null, maxUsd: null, credits: null });
        expect(quoteMedia(row, { ...ask, seconds: undefined }).maxUsd).toBeNull();
    });
});

describe("an order and its account", () => {
    test("the dearer of the provider and the account counts, so a key marked free still costs money", () => {
        const costs = (
            kind: "api-key" | "subscription" | "local" | "gateway",
            mode: "free" | "metered" | "subscription"
        ) => costsOf({ kind }, { billing: { mode } });
        expect([costs("api-key", "free"), costs("api-key", "subscription"), costs("subscription", "metered")]).toEqual([
            "money",
            "money",
            "money",
        ]);
        expect([costs("subscription", "free"), costs("gateway", "free"), costs("gateway", "metered")]).toEqual([
            "quota",
            "quota",
            "money",
        ]);
        expect(costs("local", "metered")).toBe("free");
    });

    test("an order that calls a paid account free does not start", async () => {
        writeAccounts([account("elevenlabs")]);
        const lie = wish("a", { accountId: "acc_elevenlabs", provider: "elevenlabs", model: "any", costs: "free" });
        const { order: placed } = await placeOrder(lie);
        const left = await driveOrder(placed.id, { ...deps(maker([])), made: (now) => madeOf(now) });
        expect(left).toMatchObject({ state: "queued", why: { code: "bad-ask" } });
        expect(left?.why?.text).toContain('says "free"');
        expect(outside).toEqual([]);
    });

    test("the key of an account is read only when the gate would let the order go", async () => {
        const apiKey = { type: "secure" as const, path: "ai/acc_elevenlabs/apiKey" };
        writeAccounts([account("elevenlabs", { credentials: { apiKey } })]);
        const ask: MediaAsk = { kind: "speech", prompt: "Ahoj", voice: "v1", language: "cs" };
        const wanted = await wishFor({
            scope: "t",
            account: "elevenlabs",
            provider: "elevenlabs",
            model: "eleven_v4",
            ask,
        });
        const make = () => makeMedia(wanted, { app: "test", signal: new AbortController().signal });
        const vault = join(home, ".genesis-tools", "security");
        await yesTo(wanted);
        expect([(await make()).why?.code, existsSync(vault)]).toEqual(["limit", false]);
        await setLimit(1);
        expect((await make()).why?.code).toBe("auth");
        expect(outside).toEqual([]);
    });

    test("the window that asks for the vault key names the service, the part and the price", async () => {
        const reasons: Array<string | undefined> = [];
        const row: MediaOffer = { ...videoRow, provider: "test-video", title: "Test Movie" };
        const plugin: ProviderPlugin = {
            id: "test-video",
            kind: "api-key",
            capabilities: new Set(["video"]),
            credential: { fields: ["apiKey"], envKeys: [] },
            media: { offers: [row], repeat: { how: "ask" } },
            bind: async () => {
                reasons.push(vaultPurpose());
                throw new Error("locked");
            },
        };
        registerBuiltInPlugins();
        registerPlugin(plugin);

        try {
            writeAccounts([account("test-video")]);
            const ask: MediaAsk = { kind: "video", prompt: "drops\nrise", seconds: 5, size: "720p" };
            const wanted = await wishFor({
                scope: "t",
                account: "test-video",
                provider: "test-video",
                model: "m1",
                ask,
            });
            await yesTo(wanted);
            await setLimit(1);
            const left = await makeMedia(wanted, { app: "test", signal: new AbortController().signal });
            expect(left.why).toEqual({ code: "auth", text: "locked" });
            const running = { ...left, state: "running" as const, costs: "quota" as const };
            expect(vaultReason(running, "Test Movie")).toContain("which is ordered already");
        } finally {
            _resetPluginsForTest();
            _resetBuiltInPluginsForTest();
        }

        expect(reasons).toEqual(['order a video of 5 s from Test Movie (test-video) for at most $0.05: "drops rise"']);
    });

    test("this Mac speaks for free, without an account and without a yes", async () => {
        const spoken = await wishFor({
            scope: "t",
            provider: "macos",
            model: "system",
            ask: { kind: "speech", prompt: "Ahoj" },
        });
        expect(spoken).toMatchObject({ accountId: "this-mac", costs: "free", quote: { usd: 0 } });
    });
});
