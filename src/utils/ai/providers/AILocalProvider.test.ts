import { describe, expect, test } from "bun:test";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";

describe("AILocalProvider", () => {
    test("embedBatch method exists and has correct signature", async () => {
        const { AILocalProvider } = await import("./AILocalProvider");
        const provider = new AILocalProvider();

        expect(typeof provider.embedBatch).toBe("function");
        expect(provider.dimensions).toBe(384);
        expect(provider.type).toBe("local-hf");
    });

    test("embedBatch returns empty array for empty input", async () => {
        const { AILocalProvider } = await import("./AILocalProvider");
        const provider = new AILocalProvider();

        const results = await provider.embedBatch([]);

        expect(results).toEqual([]);
    });

    test("the speech model names the language of a sound that has none, not a smaller model", async () => {
        const { AILocalProvider } = await import("./AILocalProvider");
        const provider = new AILocalProvider();
        const asked: string[] = [];
        provider.languages = async (_audio, model) => {
            asked.push(model);
            return [
                { language: "cs", confidence: 0.9 },
                { language: "sk", confidence: 0.1 },
            ];
        };
        const sound = wavOfPcm16(pcm16([new Float32Array(1600)]), 16_000);
        const heard: unknown[] = [];
        // The answer is asked for before the model writes a word, so the test needs no model.
        const stopped = provider.transcribe(sound, {
            model: "test-org/speech",
            confirmLanguage: async (detected) => {
                heard.push(detected);
                throw new Error("enough");
            },
        });
        await expect(stopped).rejects.toThrow("enough");
        expect(asked).toEqual(["test-org/speech"]);
        expect(heard).toMatchObject([
            { language: "cs", driver: "speech model", alternatives: [{}, { language: "sk" }] },
        ]);
    });
});
