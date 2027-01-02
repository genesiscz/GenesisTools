import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { speechEngineFor } from "../providers/speech-engines";
import { toldStream } from "../providers/speech-request";
import { queryUsage } from "../usage";
import { queryCalls } from "../usage/calls";
import { bookSpeech } from "./speech-booking";

/** Each request to a voice service gets one row, with its account, model, characters, price and time. The service is played. */

const realFetch = globalThis.fetch;
let asked: string[] = [];
let answers: Array<() => Response> = [];

beforeEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "gt-speech-booking-")));
    asked = [];
    answers = [];
    const play = async (input: string | URL | Request) => {
        asked.push(input instanceof Request ? input.url : String(input));
        const answer = answers.shift();

        if (!answer) {
            throw new Error("400 the test has no answer for this request");
        }

        return answer();
    };
    globalThis.fetch = Object.assign(play, { preconnect: () => {} });
});

afterEach(() => {
    globalThis.fetch = realFetch;
    env.testing.unset("GENESIS_TOOLS_HOME");
});

const DAY_MS = 86_400_000;
const around = () => ({
    from: new Date(Date.now() - DAY_MS).toISOString(),
    to: new Date(Date.now() + DAY_MS).toISOString(),
});
const rows = () => queryUsage(around()).events;
const sound =
    (headers: Record<string, string> = {}) =>
    () =>
        new Response(new Uint8Array([1, 2, 3]), { headers });
const engineOf = (provider: string, modelId?: string) => {
    const engine = speechEngineFor(provider, { apiKey: "fixture-key", ...(modelId ? { modelId } : {}) });

    if (!engine) {
        throw new Error(`no engine for ${provider}`);
    }

    return engine;
};

const TEXT = "Good evening, this is a test.";

describe("a row for each paid request", () => {
    test("ElevenLabs: the price of the list, and the credits that the service names", async () => {
        answers = [sound({ "character-cost": "29" })];
        const booking = bookSpeech({ app: "say", provider: "elevenlabs", accountId: "acc_work", text: TEXT });
        await engineOf("elevenlabs").synthesize(TEXT, { voice: "v1", onRequest: booking.onRequest });
        await booking.done();

        expect(rows()).toHaveLength(1);
        expect(rows()[0]).toMatchObject({
            app: "say",
            accountId: "acc_work",
            provider: "elevenlabs",
            modelId: "eleven_multilingual_v2",
            costSource: "catalog",
            meta: { kind: "tts", use: "speech", about: `It says "${TEXT}".`, characters: TEXT.length, credits: 29 },
        });
        expect(rows()[0]?.costUsd).toBeCloseTo((TEXT.length / 1000) * 0.08, 10);
        expect(rows()[0]?.meta?.ms).toBeNumber();
    });

    test("xAI: a request that was refused stands there with its reason, and the repeated one with its price", async () => {
        answers = [() => new Response("key sk-secret is over its limit", { status: 500 }), sound()];
        const booking = bookSpeech({ app: "say", provider: "xai", accountId: "acc_x", text: TEXT });
        await engineOf("xai").synthesize(TEXT, { voice: "eve", tries: 2, onRequest: booking.onRequest });
        await booking.done();

        const [lost, paid] = rows();
        expect(rows()).toHaveLength(2);
        expect(lost).toMatchObject({ modelId: "xai-tts", meta: { failed: "The service answered 500." } });
        expect(lost?.costUsd).toBeUndefined();
        expect(SafeJSON.stringify(lost)).not.toContain("secret");
        expect(paid?.costUsd).toBeCloseTo((TEXT.length / 1000) * 0.015, 10);
        expect(paid?.meta?.run).toBe(lost?.meta?.run);
    }, 20_000);

    test("OpenAI: a refused stream keeps its status, and nothing of the answer", async () => {
        answers = [() => new Response("key sk-secret is not allowed", { status: 401 })];
        const booking = bookSpeech({ app: "say", provider: "openai", accountId: "acc_o", text: TEXT });
        const stream = engineOf("openai").synthesizeStream?.(TEXT, { onRequest: booking.onRequest });
        const read = async () => {
            for await (const chunk of stream?.audio ?? []) {
                expect(chunk).toBeUndefined();
            }
        };
        await expect(read()).rejects.toThrow("sk-secret");
        await booking.done();

        expect(rows()[0]?.meta?.failed).toBe("The service answered 401.");
    });

    test("an error that a service sends in its stream does not reach the row", async () => {
        const booking = bookSpeech({ app: "say", provider: "xai", accountId: "acc_x", text: TEXT });
        const refused = toldStream(
            { model: "xai-tts", characters: 3, before: async () => {}, onRequest: booking.onRequest },
            async function* () {
                yield* [];
                throw new Error("xAI TTS error: key sk-secret is over its limit");
            }
        );
        const read = async () => {
            for await (const chunk of refused) {
                expect(chunk).toBeUndefined();
            }
        };
        await expect(read()).rejects.toThrow("sk-secret");
        await booking.done();

        expect(rows()[0]?.meta?.failed).toBe("The request failed, and the service named no status.");
        expect(SafeJSON.stringify(rows()[0])).not.toContain("secret");
    });

    test("the marks of the cues are counted, because the service gets them too", async () => {
        answers = [sound()];
        const booking = bookSpeech({ app: "say", provider: "xai", text: "[whisper] Good evening." });
        await engineOf("xai").synthesize("[whisper] Good evening.", { voice: "eve", onRequest: booking.onRequest });
        await booking.done();
        expect(rows()[0]).toMatchObject({ accountId: "unknown" });
        expect(Number(rows()[0]?.meta?.characters)).toBeGreaterThan("Good evening.".length);
    });

    test("a stream is booked also when the listener stops after the first sound", async () => {
        answers = [sound({ "character-cost": "15" })];
        const booking = bookSpeech({ app: "say", provider: "elevenlabs", accountId: "acc_work", text: TEXT });
        const stream = engineOf("elevenlabs", "eleven_flash_v2_5").synthesizeStream?.(TEXT, {
            voice: "v1",
            onRequest: booking.onRequest,
        });

        for await (const chunk of stream?.audio ?? []) {
            expect(chunk.byteLength).toBeGreaterThan(0);
            break;
        }

        await booking.done();
        expect(rows()).toHaveLength(1);
        expect(rows()[0]).toMatchObject({ modelId: "eleven_flash_v2_5", meta: { credits: 15 } });
        expect(rows()[0]?.meta?.failed).toBeUndefined();
        expect(rows()[0]?.costUsd).toBeCloseTo((TEXT.length / 1000) * 0.04, 10);
    });

    test("a model that nobody has read a price for has no price, which is never free", async () => {
        answers = [sound()];
        const booking = bookSpeech({ app: "say", provider: "openai", accountId: "acc_o", text: TEXT });
        await engineOf("openai", "gpt-4o-mini-tts").synthesize(TEXT, { onRequest: booking.onRequest });
        await booking.done();
        expect(rows()[0]).toMatchObject({ modelId: "gpt-4o-mini-tts" });
        expect(rows()[0]?.costUsd).toBeUndefined();
    });

    test("a text that is too long is refused here, so nothing is booked", async () => {
        const booking = bookSpeech({ app: "say", provider: "xai", text: TEXT });
        const long = engineOf("xai").synthesize("a".repeat(15_001), { onRequest: booking.onRequest });
        await expect(long).rejects.toThrow("15000-character");
        await booking.done();
        expect([rows(), asked]).toEqual([[], []]);
    });

    test("`tools ai usage calls` shows what was said, by which account and for how much", async () => {
        answers = [sound(), sound()];

        for (const text of ["One.", "Two."]) {
            const booking = bookSpeech({ app: "say", provider: "xai", accountId: "acc_x", text });
            await engineOf("xai").synthesize(text, { voice: "eve", onRequest: booking.onRequest });
            await booking.done();
        }

        const { data } = await queryCalls(
            { since: "1d", runs: "5" },
            { accounts: async () => [], now: new Date(Date.now() + 1000) }
        );
        expect(data.rows).toMatchObject([{ tool: "say", use: "speech", accountId: "acc_x", calls: 2, unpriced: 0 }]);
        expect(data.total.costUsd).toBeCloseTo((8 / 1000) * 0.015, 10);
        expect(data.runs.map(({ about }) => about).sort()).toEqual(['It says "One.".', 'It says "Two.".']);
    });
});
