import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import type { MediaAsk } from "../catalog/media/types";
import { AiConfigStore } from "../config/AiConfigStore";
import { CONFIG_VERSION } from "../config/schema";
import { wordsOfCharacters } from "../providers/elevenlabs/word-times";
import { higgsfieldCliMedia, higgsfieldCliModel, type RunTool } from "../providers/plugins/higgsfield-cli/model";
import { type DriveDeps, driveOrder } from "./drive";
import { finishOrder, wishFor } from "./make";
import { videoMaker } from "./makers";
import { fingerprintOf, heldUsd, type MediaOrder } from "./order";
import { giveYes, setLimit } from "./person";
import { fileRefOf, placeOrder, readRef, saveOrder } from "./store";

/**
 * Each paid provider against a service that is a function of this file: start, end, refusal, too many requests and a
 * lost answer. The shapes are those of the providers' documents of 2026-12-28; nothing here was ever sent to them.
 */

interface Sent {
    method: string;
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
}

type Reply = (sent: Sent) => Response | Error;

let home: string;
let sent: Sent[] = [];
let reply: Reply = () => new Error("The test did not say what the service answers");
const realFetch = globalThis.fetch;

function parsed(body: unknown): Record<string, unknown> {
    return typeof body === "string" && body.startsWith("{") ? SafeJSON.parse(body, { strict: true }) : {};
}

const service = Object.assign(
    async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = input instanceof Request ? input.url : String(input);
        const one = { method: init.method ?? "GET", url, headers: new Headers(init.headers), body: parsed(init.body) };
        sent.push(one);
        const answer = reply(one);

        if (answer instanceof Error) {
            throw answer;
        }

        return answer;
    },
    { preconnect: () => {} }
);

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "gt-media-providers-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
    globalThis.fetch = service;
    sent = [];
    const accounts = ["xai", "openrouter", "higgsfield", "byteplus", "elevenlabs"].map((provider) => ({
        id: `acc_${provider}`,
        name: provider,
        provider,
        enabled: true,
        billing: { mode: "metered" },
        credentials: { apiKey: "test-id:test-secret" },
        useEnvApiKey: false,
    }));
    mkdirSync(join(home, ".genesis-tools", "ai"), { recursive: true });
    const config = { version: CONFIG_VERSION, _schemaVersion: 3, accounts, defaults: {} };
    writeFileSync(join(home, ".genesis-tools", "ai", "config.json"), SafeJSON.stringify(config));
    AiConfigStore.invalidate();
    await setLimit(20);
});
afterEach(() => {
    globalThis.fetch = realFetch;
    env.testing.unset("GENESIS_TOOLS_HOME");
    AiConfigStore.invalidate();
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(SafeJSON.stringify(body), { status, headers });
const movie = () => new Response("movie bytes");
const reset = () => Object.assign(new Error("closed"), { code: "ECONNRESET" });
const posts = () => sent.filter(({ method, url }) => method === "POST" && !url.includes("upload"));

function picture(text = "a picture"): { path: string; sha: string } {
    const path = join(home, `${text.replaceAll(" ", "-")}.png`);
    writeFileSync(path, text);
    return fileRefOf(path);
}

const asks = (more: Partial<MediaAsk> = {}): MediaAsk => ({
    kind: "video",
    prompt: "drops rise in warm air",
    seconds: 4,
    aspect: "9:16",
    size: "720p",
    sound: false,
    ...more,
});

/** Places the order with a yes and drives it until it rests or waits for a minute. */
async function order(
    provider: string,
    model: string,
    ask: MediaAsk,
    more: Partial<DriveDeps> = {}
): Promise<MediaOrder> {
    const wish = await wishFor({ scope: "test/providers", account: `acc_${provider}`, provider, model, ask });
    await giveYes([wish], fingerprintOf([wish]));
    const { order: placed } = await placeOrder(wish);
    const stop = new AbortController();
    const changed = ({ notBefore }: MediaOrder) => {
        if (notBefore !== null && Date.parse(notBefore) - Date.now() > 30_000) {
            stop.abort();
        }
    };
    return finishOrder(placed.id, {
        app: "test",
        signal: stop.signal,
        changed,
        checkEveryMs: 1,
        fetch: service,
        ...more,
    });
}

interface Case {
    provider: string;
    model: string;
    /** The answer to the paid request, and the two states after it. */
    started: unknown;
    working: unknown;
    done: unknown;
    /** What the paid request says beside the words. */
    body: Record<string, unknown>;
    cost: { usd: number; source: "supplied" | "catalog" };
    refusal: { answer: () => Response; usd: number | null };
    /** A refusal of the finished work. Null: the order holds its most, because nobody says if it was paid. */
    late: { answer: unknown; usd: number | null };
}

const CASES: Case[] = [
    {
        provider: "xai",
        model: "grok-imagine-video-1.5-lite",
        started: { request_id: "r1" },
        working: { status: "pending" },
        done: { status: "done", video: { url: "https://files.test/a.mp4", respect_moderation: true } },
        body: { duration: 4, aspect_ratio: "9:16", resolution: "720p", generate_audio: false },
        cost: { usd: 0.12, source: "catalog" },
        refusal: { answer: () => json({ error: "against the usage guidelines" }, 400), usd: 0.05 },
        late: {
            answer: { status: "done", video: { url: "https://files.test/a.mp4", respect_moderation: false } },
            usd: 0.12,
        },
    },
    {
        provider: "higgsfield",
        model: "alibaba/happy-wan",
        started: { status: "queued", request_id: "r1" },
        working: { status: "in_progress", request_id: "r1" },
        done: { status: "completed", request_id: "r1", video: { url: "https://files.test/a.mp4" } },
        body: { duration: 4, aspect_ratio: "9:16", resolution: "720p", generate_audio: false },
        cost: { usd: 0.4, source: "catalog" },
        refusal: { answer: () => json({ detail: "rejected input" }, 400), usd: null },
        late: { answer: { status: "nsfw", request_id: "r1" }, usd: 0 },
    },
    {
        provider: "openrouter",
        model: "google/veo-3.1",
        started: { id: "r1", polling_url: "https://openrouter.ai/api/v1/videos/r1", status: "pending" },
        working: { id: "r1", status: "in_progress" },
        done: { id: "r1", status: "completed", urls: ["https://files.test/a.mp4"], usage: { cost: 0.81 } },
        body: { model: "google/veo-3.1", duration: 4, aspect_ratio: "9:16", resolution: "720p", generate_audio: false },
        cost: { usd: 0.81, source: "supplied" },
        refusal: { answer: () => json({ error: { code: 403, message: "flagged: violence" } }, 403), usd: 0 },
        late: { answer: { id: "r1", status: "failed", error: "rejected by content moderation" }, usd: null },
    },
    {
        provider: "byteplus",
        model: "dreamina-seedance-2-6-261215",
        started: { id: "r1" },
        working: { id: "r1", status: "running" },
        done: { id: "r1", status: "succeeded", content: { video_url: "https://files.test/a.mp4" } },
        body: { duration: 4, ratio: "9:16", resolution: "720p", generate_audio: false },
        cost: { usd: 1.012, source: "catalog" },
        refusal: { answer: () => json({ error: { code: "InputTextSensitiveContentDetected" } }, 400), usd: 0 },
        late: {
            answer: { id: "r1", status: "failed", error: { code: "OutputVideoSensitiveContentDetected" } },
            usd: 0,
        },
    },
];

describe.each(CASES)("$provider", ({ provider, model, started, working, done, body, cost, refusal, late }) => {
    /** One paid request, one "still working", then the end. */
    const serving = (end: unknown): Reply => {
        let questions = 0;
        return ({ method, url }) => {
            if (method === "POST") {
                return json(started);
            }

            if (url.startsWith("https://files.test")) {
                return movie();
            }

            questions++;
            return json(questions === 1 ? working : end);
        };
    };

    test("start and end: one paid request with the key of the order, and the file is here", async () => {
        reply = serving(done);
        const made = await order(provider, model, asks());
        expect(made).toMatchObject({ state: "ready", cost, booked: true, file: { bytes: 11, mediaType: "video/mp4" } });
        expect(posts()).toHaveLength(1);
        expect(posts()[0]?.body).toMatchObject(body);
        expect(posts()[0]?.headers.get("idempotency-key")).toBe(made.key);
        expect(posts()[0]?.headers.get("authorization")).toContain("test-id:test-secret");
        // The key of the account goes to the service and never to the place where the file lies.
        const file = sent.find(({ url }) => url.startsWith("https://files.test"));
        expect(file?.headers.get("authorization") ?? null).toBeNull();
    });

    test("a refusal ends it, with what the service charges for that", async () => {
        reply = refusal.answer;
        const refused = await order(provider, model, asks());
        expect(refused).toMatchObject({ state: "failed", cost: refusal.usd === null ? null : { usd: refusal.usd } });
        expect([posts().length, heldUsd(refused)]).toEqual([1, refusal.usd ?? 0]);
    });

    test("a refusal of the finished work", async () => {
        reply = serving(late.answer);
        const refused = await order(provider, model, asks());
        expect(refused.state).toBe("failed");
        expect([posts().length, heldUsd(refused)]).toEqual([1, late.usd ?? refused.quote.maxUsd ?? -1]);
        expect(refused.why?.text.includes("did not say if it was paid")).toBe(late.usd === null);
    });

    test("too many requests: it waits as long as the service says, and holds nothing", async () => {
        reply = () => json({ error: "slow down" }, 429, { "retry-after": "90" });
        const waits = await order(provider, model, asks());
        expect([waits.state, posts().length, heldUsd(waits)]).toEqual(["queued", 1, 0]);
        expect(Date.parse(waits.notBefore ?? "") - Date.now()).toBeGreaterThan(80_000);
    });

    test("a lost answer: the same request again where the service knows its key, else a person", async () => {
        const knows = provider === "higgsfield" || provider === "openrouter";
        const after = serving(done);
        reply = (one) => (posts().length === 1 && one.method === "POST" ? reset() : after(one));
        const left = await order(provider, model, asks(), { waitMs: 1 });
        expect(left.state).toBe(knows ? "ready" : "unsure");
        expect(posts()).toHaveLength(knows ? 2 : 1);
        expect(new Set(posts().map(({ headers }) => headers.get("idempotency-key")))).toEqual(new Set([left.key]));
        expect(new Set(posts().map(({ body: one }) => SafeJSON.stringify(one))).size).toBe(1);
        expect(heldUsd(left)).toBeGreaterThan(0);
    });

    test("the settings of the model cannot change the length that was paid for", async () => {
        reply = serving(done);
        await order(provider, model, asks({ options: { duration: 15, model: "dearer", prompt: "other" } }));
        expect(posts()[0]?.body).toMatchObject({ duration: 4, ...body });
        expect(SafeJSON.stringify(posts()[0]?.body)).toContain("drops rise in warm air");
        // Where the address names the model, the body has no say in it.
        expect(posts()[0]?.url.includes(model) || posts()[0]?.body.model === model).toBe(true);
    });
});

describe("pictures that go into a video", () => {
    test("xAI: a first and a last picture without a ratio, or references with one, and never both", async () => {
        const finished = { video: { url: "https://files.test/a" } };
        reply = ({ method }) => (method === "POST" ? json({ request_id: "r1" }) : json(finished));
        const model = "grok-imagine-video-1.5";
        const [firstFrame, lastFrame] = [picture("one"), picture("two")];
        const between = await order("xai", model, asks({ firstFrame, lastFrame }));
        expect(between.quote).toMatchObject({ usd: 0.58 });
        const dataUrl = { url: expect.stringMatching(/^data:image\/png;base64,/) };
        expect(posts()[0]?.body).toMatchObject({ image: dataUrl, last_frame: dataUrl });
        expect(posts()[0]?.body).not.toHaveProperty("aspect_ratio");

        const guided = await order("xai", model, asks({ references: [firstFrame, lastFrame] }));
        expect(guided.state).toBe("ready");
        expect(posts()[1]?.body).toMatchObject({ reference_images: [dataUrl, dataUrl], aspect_ratio: "9:16" });

        const both = asks({ firstFrame, references: [lastFrame] });
        await expect(order("xai", model, both)).rejects.toThrow("cannot go together");
        await expect(order("xai", model, asks({ lastFrame, size: "1080p" }))).rejects.toThrow("only 480p and 720p");
        expect(posts()).toHaveLength(2);
    });

    test("Higgsfield: a picture is uploaded once, without the key, also when the paid request goes out twice", async () => {
        const upload = {
            public_url: "https://cdn.test/a.png",
            upload_url: "https://storage.test/upload",
            upload_headers: { "x-tag": "t" },
        };
        reply = ({ method, url }) => {
            if (url.endsWith("/files/generate-upload-url")) {
                return json(upload);
            }

            if (method === "PUT" || url.startsWith("https://files.test")) {
                return movie();
            }

            if (method === "POST") {
                return posts().length === 1 ? reset() : json({ request_id: "r1", status: "queued" });
            }

            return json({ status: "completed", video: { url: "https://files.test/a.mp4" } });
        };
        const made = await order("higgsfield", "alibaba/happy-wan", asks({ firstFrame: picture() }), { waitMs: 1 });
        expect(made.state).toBe("ready");
        expect(posts().map(({ url }) => url)).toEqual(
            Array(2).fill("https://api.higgsfield.ai/alibaba/happy-wan/image-to-video")
        );
        expect(posts()[1]?.body).toEqual(posts()[0]?.body ?? {});
        expect(posts()[0]?.body).toMatchObject({ image_url: "https://cdn.test/a.png" });
        const puts = sent.filter(({ method }) => method === "PUT");
        expect([puts.length, puts[0]?.headers.get("authorization") ?? null, puts[0]?.headers.get("x-tag")]).toEqual([
            1,
            null,
            "t",
        ]);
    });

    test("Higgsfield: a new process sends the same address with the same key, so a crash makes no second bill", async () => {
        const jobs = new Map<string, string>();
        let uploads = 0;
        reply = ({ method, url, headers, body }) => {
            if (url.endsWith("/files/generate-upload-url")) {
                uploads++;
                const upload_url = "https://storage.test/upload";
                return json({ public_url: `https://cdn.test/${uploads}.png`, upload_url, upload_headers: {} });
            }

            if (method === "PUT" || url.startsWith("https://files.test")) {
                return movie();
            }

            if (method === "POST") {
                const key = headers.get("idempotency-key") ?? "";
                const known = jobs.get(key);
                jobs.set(key, known ?? SafeJSON.stringify(body));

                // The service took the first one, and its answer never came. Its documents refuse the key with other words.
                return known === undefined
                    ? reset()
                    : known === SafeJSON.stringify(body)
                      ? json({ request_id: "r1", status: "queued" })
                      : json({ detail: "the key was used with another body" }, 422);
            }

            return json({ status: "completed", video: { url: "https://files.test/a.mp4" } });
        };
        const lost = await order("higgsfield", "alibaba/happy-wan", asks({ firstFrame: picture() }));
        expect(lost.state).toBe("sending");
        saveOrder({ ...lost, notBefore: null });
        const signal = new AbortController().signal;
        const made = await finishOrder(lost.id, { app: "test", signal, checkEveryMs: 1, fetch: service });
        expect([made.state, made.why, uploads, jobs.size]).toEqual(["ready", null, 1, 1]);
    });

    test("Higgsfield: an upload that fails was never paid, so the order waits and holds nothing", async () => {
        reply = () => reset();
        const waits = await order("higgsfield", "alibaba/happy-wan", asks({ firstFrame: picture() }));
        expect([waits.state, posts().length, heldUsd(waits)]).toEqual(["queued", 0, 0]);
    });

    test("OpenRouter: a result behind the key is loaded with it, and only from its own host", async () => {
        let host = "https://openrouter.ai";
        reply = ({ method, url }) => {
            if (method === "POST") {
                return json({ id: "r1" });
            }

            return url.includes("/content")
                ? movie()
                : json({ status: "completed", unsigned_urls: [`${host}/api/v1/videos/r1/content?index=0`] });
        };
        expect(await order("openrouter", "google/veo-3.1", asks())).toMatchObject({
            state: "ready",
            file: { bytes: 11 },
        });
        expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer test-id:test-secret");

        host = "https://elsewhere.test";
        const stop = new AbortController();
        const changed = ({ why }: MediaOrder) => why?.text.includes("another host") && stop.abort();
        const left = await order("openrouter", "google/veo-3.1", asks({ prompt: "b" }), {
            signal: stop.signal,
            changed,
        });
        expect(left.state).toBe("running");
        expect(sent.some(({ url }) => url.startsWith("https://elsewhere.test"))).toBe(false);
    });
});

describe("a picture of xAI", () => {
    const ask: MediaAsk = { kind: "image", prompt: "a cloud", aspect: "9:16", size: "1k" };
    const make = (more: Partial<MediaAsk> = {}) => order("xai", "grok-imagine-image", { ...ask, ...more });

    test("one request, its price, and references as an edit", async () => {
        reply = () => json({ data: [{ b64_json: Buffer.from("png").toString("base64") }] });
        expect(await make()).toMatchObject({
            state: "ready",
            cost: { usd: 0.02, source: "catalog" },
            file: { bytes: 3 },
        });
        expect(posts()[0]).toMatchObject({
            url: "https://api.x.ai/v1/images/generations",
            body: { aspect_ratio: "9:16", resolution: "1k", n: 1 },
        });
        expect(posts()[0]?.headers.get("idempotency-key")).toBeTruthy();
        const two = await make({ references: [picture("one"), picture("two")] });
        expect([two.cost?.usd, posts()[1]?.url]).toEqual([0.024, "https://api.x.ai/v1/images/edits"]);
        expect(posts()[1]?.body.images).toHaveLength(2);
    });

    test.each([
        ["refused before the work", () => json({ error: "usage guidelines" }, 400), "failed", 0.05],
        ["filtered after the work", () => json({ data: [{ respect_moderation: false }] }), "failed", 0.02],
        ["too many requests", () => json({}, 429, { "retry-after": "90" }), "queued", 0],
        ["a server error", () => json({}, 500), "unsure", 0.05],
        ["a lost answer", reset, "unsure", 0.05],
        ["an answer without a picture", () => json({ data: [{}] }), "unsure", 0.05],
    ] as const)("%s", async (_name, answer, state, held) => {
        reply = answer;
        const left = await make();
        expect([left.state, posts().length, heldUsd(left)]).toEqual([state, 1, held]);
    });
});

describe("a voice of ElevenLabs", () => {
    const say = () =>
        order("elevenlabs", "eleven_v4", { kind: "speech", prompt: "Ahoj, mraku.", voice: "v1", language: "cs" });
    const characters = [..."Ahoj, mraku."];
    const alignment = {
        characters,
        character_start_times_seconds: characters.map((_, index) => index / 10),
        character_end_times_seconds: characters.map((_, index) => (index + 1) / 10),
    };

    test("one request that names the times of the words", async () => {
        reply = () => json({ audio_base64: Buffer.from("sound").toString("base64"), alignment });
        const made = await say();
        expect(made).toMatchObject({
            state: "ready",
            file: { bytes: 5, mediaType: "audio/mpeg" },
            cost: { usd: 0.00096 },
        });
        expect(made.words).toEqual([
            { word: "Ahoj,", start: 0, end: 0.5 },
            { word: "mraku.", start: 0.6, end: 1.2 },
        ]);
        expect(posts()[0]?.url).toStartWith("https://api.elevenlabs.io/v1/text-to-speech/v1/with-timestamps?");
        expect(posts()[0]?.body).toMatchObject({ model_id: "eleven_v4", language_code: "cs" });
    });

    test.each([
        ["an empty account", () => json({ detail: { status: "quota_exceeded" } }, 401), "failed", "empty"],
        ["a wrong key", () => json({ detail: "no" }, 401), "failed", "auth"],
        ["too many requests", () => json({}, 429, { "retry-after": "90" }), "queued", "busy"],
        ["a server error", () => json({}, 500), "unsure", "unknown"],
        ["a lost answer", reset, "unsure", "unknown"],
    ] as const)("%s: one request and no second one", async (_name, answer, state, code) => {
        reply = answer;
        const left = await say();
        expect([left.state, left.why?.code, posts().length]).toEqual([state, code, 1]);
    });

    test("a letter without a time ends a word and breaks nothing", () => {
        const times = { characters: ["a", "b"], character_start_times_seconds: [0], character_end_times_seconds: [1] };
        expect(wordsOfCharacters(times)).toEqual([{ word: "a", start: 0, end: 1 }]);
    });
});

describe("the tool of Higgsfield, for the credits of its web plan", () => {
    const model = "seedance_2_5";
    let calls: string[][] = [];
    let created: () => { code: number; stdout: string; stderr: string };
    let listed: unknown[] = [];
    let ended: unknown = { id: "h1", status: "completed", result_url: "https://files.test/a.mp4" };
    const said = (value: unknown) => ({ code: 0, stdout: SafeJSON.stringify(value), stderr: "" });
    const refused = (stderr: string) => ({ code: 1, stdout: "", stderr });
    const run: RunTool = async (args) => {
        calls.push([...args]);
        const answers = {
            cost: () => said({ credits: 35 }),
            create: created,
            list: () => said(listed),
            get: () => said(ended),
        };
        return answers[args[1] as keyof typeof answers]();
    };

    beforeEach(() => {
        [calls, listed] = [[], []];
        ended = { id: "h1", status: "completed", result_url: "https://files.test/a.mp4" };
        created = () => said({ id: "h1" });
        reply = movie;
    });

    async function make(yesCredits = 35): Promise<MediaOrder> {
        const features = higgsfieldCliMedia(run);
        const ask = asks({ sound: undefined, firstFrame: picture() });
        const asked = await features.quote?.({ ask, model, context: { account: { id: "acc_h" } } as never });
        const quote = { usd: null, maxUsd: null, credits: asked?.credits ?? null };
        const wish = {
            scope: "test",
            accountId: "acc_h",
            provider: "higgsfield-cli",
            model,
            ask,
            costs: "quota" as const,
            quote,
        };
        const yes = { ...wish, quote: { ...quote, credits: yesCredits } };
        await giveYes([yes], fingerprintOf([yes]));
        const { order: placed } = await placeOrder(wish);
        const bind = async () => videoMaker({ model: higgsfieldCliModel(run, model), features, readFile: readRef });
        const find = (lost: MediaOrder) =>
            features.find?.({ order: lost, context: {} as never }) ?? Promise.resolve(null);
        const made = async () => ({ repeat: features.repeat, find, bind });
        const stop = new AbortController();
        const changed = ({ notBefore }: MediaOrder) =>
            Date.parse(notBefore ?? "") - Date.now() > 30_000 && stop.abort();
        const deps = { app: "test", signal: stop.signal, changed, checkEveryMs: 1, waitMs: 1, made, fetch: service };
        return (await driveOrder(placed.id, deps)) ?? placed;
    }

    const creates = () => calls.filter(([, verb]) => verb === "create");

    test("start and end, with the credits in the order and no dollars", async () => {
        const made = await make();
        expect(made).toMatchObject({ state: "ready", quote: { credits: 35 }, cost: null, booked: true });
        const [first] = creates();
        expect(first?.slice(0, 9)).toEqual([
            "generate",
            "create",
            model,
            "--prompt",
            "drops rise in warm air",
            "--aspect_ratio",
            "9:16",
            "--duration",
            "4",
        ]);
        expect(first?.at(-3)).toBe("--start-image");
        expect(first).not.toContain("--wait");
    });

    test("no yes for that many credits: the tool is not asked to make anything", async () => {
        expect(await make(20)).toMatchObject({ state: "queued", why: { code: "yes" } });
        expect(creates()).toEqual([]);
    });

    test.each([
        ["an empty plan", "insufficient credits", "empty"],
        ["an old login", "Session expired. Run: higgsfield auth login", "auth"],
    ] as const)("%s ends it", async (_name, stderr, code) => {
        created = () => refused(stderr);
        expect(await make()).toMatchObject({ state: "failed", why: { code } });
        expect(creates()).toHaveLength(1);
    });

    test("refused content", async () => {
        ended = { id: "h1", status: "nsfw" };
        expect(await make()).toMatchObject({ state: "failed", why: { code: "refused" } });
    });

    test("a lost answer: its own list is searched, and two candidates are a question for a person", async () => {
        created = () => refused("connection closed");
        const mine = {
            id: "h7",
            prompt: "drops rise in warm air",
            created_at: new Date(Date.now() + 60_000).toISOString(),
        };
        const old = { ...mine, id: "h0", created_at: "2026-01-01T00:00:00Z" };
        listed = [mine, old, { ...mine, id: "h8", prompt: "other" }];
        expect(await make()).toMatchObject({ state: "ready", operation: { id: "h7" } });
        expect(creates()).toHaveLength(1);
    });

    test("a lost answer that the list does not show", async () => {
        created = () => refused("connection closed");
        expect(await make()).toMatchObject({ state: "unsure" });
        expect(creates()).toHaveLength(1);
    });
});
