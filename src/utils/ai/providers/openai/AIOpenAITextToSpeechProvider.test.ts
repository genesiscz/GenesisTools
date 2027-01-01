import { describe, expect, test } from "bun:test";
import { env } from "@genesiscz/utils/env";
import { skip } from "@genesiscz/utils/test/skip";
import { AIOpenAITextToSpeechProvider } from "./AIOpenAITextToSpeechProvider";

describe("AIOpenAITextToSpeechProvider", () => {
    test("has correct type", () => {
        const p = new AIOpenAITextToSpeechProvider();
        expect(p.type).toBe("openai");
    });

    test("supports tts only", () => {
        const p = new AIOpenAITextToSpeechProvider();
        expect(p.supports("tts")).toBe(true);
        expect(p.supports("transcribe")).toBe(false);
    });

    test("isAvailable reflects OPENAI_API_KEY", async () => {
        const p = new AIOpenAITextToSpeechProvider();
        expect(await p.isAvailable()).toBe(env.ai.openai.hasKey());
    });

    test("synthesize rejects text over 4096 chars", async () => {
        const p = new AIOpenAITextToSpeechProvider();
        const longText = "a".repeat(4097);
        await expect(p.synthesize(longText)).rejects.toThrow(/4096-character/);
    });

    test("listVoices() returns tts-1 voices by default", async () => {
        const p = new AIOpenAITextToSpeechProvider();
        const voices = await p.listVoices();
        const ids = voices.map((v) => v.id);
        expect(ids).toContain("alloy");
        expect(ids).toContain("nova");
    });

    test("listVoices({ model: 'gpt-4o-mini-tts' }) includes additional voices", async () => {
        const p = new AIOpenAITextToSpeechProvider();
        const voices = await p.listVoices({ model: "gpt-4o-mini-tts" });
        const ids = voices.map((v) => v.id);
        expect(ids).toContain("alloy");
        expect(ids).toContain("ash");
        expect(ids).toContain("verse");
    });

    test("listVoices() without a model in the call lists the voices of the configured model", async () => {
        const p = new AIOpenAITextToSpeechProvider({ modelId: "gpt-4o-mini-tts" });
        expect((await p.listVoices()).map((v) => v.id)).toContain("verse");
        expect((await p.listVoices({ model: "tts-1" })).map((v) => v.id)).not.toContain("verse");
    });

    // Live integration test — short utterance round-trip. Gated on RUN_REAL_APIS
    // as well as the key: a key being present in the environment is not consent
    // to spend it (and a key without the audio scope fails the whole suite).
    test.skipIf(skip.realApis || !env.ai.openai.getKey())(
        "synthesize() returns audio bytes for a short utterance (requires OPENAI_API_KEY)",
        async () => {
            const p = new AIOpenAITextToSpeechProvider();
            const result = await p.synthesize("Test", { voice: "alloy", format: "mp3" });
            expect(result.audio.length).toBeGreaterThan(100);
            expect(result.contentType).toMatch(/audio/);
        }
    );
});
