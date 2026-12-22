import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { queryUsage } from "@genesiscz/utils/ai/usage";
import { toLanguageModelUsage } from "@genesiscz/utils/ask/usage-tokens";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";

const generateObjectMock = mock();
const streamObjectMock = mock();

// The real module underneath, so every export the import graph names still exists (provider
// plugins import error classes such as APICallError); only the four calls are replaced.
const realAi = await import("ai");

mock.module("ai", () => ({
    ...realAi,
    generateObject: (...args: unknown[]) => generateObjectMock(...args),
    streamObject: (...args: unknown[]) => streamObjectMock(...args),
    generateText: () => {
        throw new Error("generateText should not be called by callLLMStructured");
    },
    streamText: () => {
        throw new Error("streamText should not be called by callLLMStructured");
    },
}));

const fakeProviderChoice = {
    provider: { name: "fakeprov", type: "openai", provider: "openai", systemPromptPrefix: undefined },
    model: { id: "fake-model" },
} as unknown as Parameters<typeof import("@genesiscz/utils/ai/core/call").callLLMStructured>[0]["providerChoice"];

mock.module("@genesiscz/utils/ask/types/provider", () => ({
    getLanguageModel: () => "MOCK_MODEL",
}));

mock.module("@genesiscz/utils/ai/prompt-caching", () => ({
    buildProviderOptions: () => ({}),
}));

beforeEach(() => {
    generateObjectMock.mockReset();
    streamObjectMock.mockReset();
});

afterEach(() => {
    generateObjectMock.mockReset();
    streamObjectMock.mockReset();
});

async function* partialsOf(...values: unknown[]): AsyncGenerator<unknown> {
    for (const value of values) {
        yield value;
    }
}

describe("callLLMStructured", () => {
    it("books each answer in the usage log, also one that did not fit the schema, and hands on the abort signal", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        const usage = toLanguageModelUsage({ inputTokens: 1000, outputTokens: 100, totalTokens: 1100 });
        const options = {
            systemPrompt: "s",
            userPrompt: "u",
            schema: z.object({ a: z.string() }),
            app: "structured-ledger-fixture",
            abortSignal: new AbortController().signal,
            providerChoice: {
                provider: { name: "work", type: "anthropic", provider: "anthropic", systemPromptPrefix: undefined },
                model: { id: "claude-sonnet-5" },
            } as unknown as typeof fakeProviderChoice,
        };
        const from = new Date(Date.now() - 60_000).toISOString();
        const booked = () =>
            queryUsage({ from, to: new Date(Date.now() + 60_000).toISOString(), app: options.app }).total.events;

        generateObjectMock.mockResolvedValueOnce({ object: { a: "b" }, usage });
        expect((await callLLMStructured(options)).costUsd).toBeGreaterThan(0);
        expect(generateObjectMock.mock.calls[0][0]).toMatchObject({ abortSignal: options.abortSignal });
        expect(booked()).toBe(1);

        generateObjectMock.mockRejectedValueOnce(
            new realAi.NoObjectGeneratedError({
                text: "no JSON here",
                usage,
                finishReason: "stop",
                response: { id: "r", timestamp: new Date(), modelId: "claude-sonnet-5" },
            })
        );
        await expect(callLLMStructured(options)).rejects.toThrow();
        expect(booked()).toBe(2);
    });

    it("books a stream that gave no object beside the call that replaced it, each at the provider's own charge", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        const usage = toLanguageModelUsage({ inputTokens: 1000, outputTokens: 100, totalTokens: 1100 });
        const charge = (cost: number) => ({ openrouter: { usage: { cost } } });
        const noObject = () =>
            new realAi.NoObjectGeneratedError({
                text: "no JSON here",
                usage,
                finishReason: "stop",
                response: { id: "r", timestamp: new Date(), modelId: "fake-model" },
            });
        const failed = (...partials: unknown[]) => {
            const object = Promise.reject(noObject());
            object.catch(() => {});
            return {
                partialObjectStream: partialsOf(...partials),
                object,
                usage: Promise.resolve(usage),
                providerMetadata: Promise.resolve(charge(0.25)),
            };
        };
        const options = {
            systemPrompt: "s",
            userPrompt: "u",
            schema: z.object({ a: z.string() }),
            app: "structured-stream-ledger-fixture",
            providerChoice: fakeProviderChoice,
            onPartial: () => {},
        };
        const from = new Date(Date.now() - 60_000).toISOString();
        const booked = () => {
            const to = new Date(Date.now() + 60_000).toISOString();
            const { events, costUsd } = queryUsage({ from, to, app: options.app }).total;
            return { events, costUsd };
        };

        streamObjectMock.mockReturnValueOnce(failed());
        generateObjectMock.mockResolvedValueOnce({ object: { a: "b" }, usage, providerMetadata: charge(0.5) });
        expect(await callLLMStructured(options)).toMatchObject({ object: { a: "b" }, costUsd: 0.75 });
        expect(booked()).toEqual({ events: 2, costUsd: 0.75 });

        streamObjectMock.mockReturnValueOnce({
            partialObjectStream: partialsOf({ a: "b" }),
            object: Promise.resolve({ a: "b" }),
            usage: Promise.resolve(usage),
            providerMetadata: Promise.resolve(charge(1)),
        });
        expect((await callLLMStructured(options)).costUsd).toBe(1);
        expect(booked()).toEqual({ events: 3, costUsd: 1.75 });

        // After the first chunk nothing replaces the call, and its one row is booked once.
        streamObjectMock.mockReturnValueOnce(failed({ a: 1 }));
        await expect(callLLMStructured(options)).rejects.toThrow();
        expect(booked()).toEqual({ events: 4, costUsd: 2 });
    });

    it("returns the typed object, JSON-stringified content, and usage", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        const fakeUsage = toLanguageModelUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
        generateObjectMock.mockResolvedValueOnce({
            object: { tldr: "hello", points: ["a", "b"] },
            usage: fakeUsage,
        });

        const schema = z.object({
            tldr: z.string(),
            points: z.array(z.string()),
        });
        const result = await callLLMStructured({
            systemPrompt: "you summarise",
            userPrompt: "go",
            providerChoice: fakeProviderChoice,
            schema,
        });

        expect(result.object).toEqual({ tldr: "hello", points: ["a", "b"] });
        expect(result.content).toBe(SafeJSON.stringify({ tldr: "hello", points: ["a", "b"] }, null, 2));
        expect(result.usage).toEqual(fakeUsage);
        expect(generateObjectMock).toHaveBeenCalledTimes(1);
        const args = generateObjectMock.mock.calls[0][0] as Record<string, unknown>;
        expect(args.system).toBe("you summarise");
        expect(args.prompt).toBe("go");
        expect(args.schema).toBe(schema);
    });

    it("propagates the AI SDK error", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        generateObjectMock.mockRejectedValueOnce(new Error("schema mismatch"));

        await expect(
            callLLMStructured({
                systemPrompt: "x",
                userPrompt: "y",
                providerChoice: fakeProviderChoice,
                schema: z.object({ a: z.string() }),
            })
        ).rejects.toThrow("schema mismatch");
    });

    it("streams partials through onPartial and resolves the final object", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        const fakeUsage = toLanguageModelUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
        streamObjectMock.mockReturnValueOnce({
            partialObjectStream: partialsOf({ tldr: "he" }, { tldr: "hello" }),
            object: Promise.resolve({ tldr: "hello" }),
            usage: Promise.resolve(fakeUsage),
        });

        const partials: unknown[] = [];
        const result = await callLLMStructured({
            systemPrompt: "x",
            userPrompt: "y",
            providerChoice: fakeProviderChoice,
            schema: z.object({ tldr: z.string() }),
            onPartial: (partial) => partials.push(partial),
        });

        expect(partials).toEqual([{ tldr: "he" }, { tldr: "hello" }]);
        expect(result.object).toEqual({ tldr: "hello" });
        expect(result.usage).toEqual(fakeUsage);
        expect(generateObjectMock).not.toHaveBeenCalled();
    });

    it("falls back to generateObject when streaming fails before the first chunk", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        streamObjectMock.mockImplementationOnce(() => {
            throw new Error("streaming unsupported");
        });
        generateObjectMock.mockResolvedValueOnce({ object: { tldr: "fallback" }, usage: undefined });

        const partials: unknown[] = [];
        const result = await callLLMStructured({
            systemPrompt: "x",
            userPrompt: "y",
            providerChoice: fakeProviderChoice,
            schema: z.object({ tldr: z.string() }),
            onPartial: (partial) => partials.push(partial),
        });

        expect(partials).toEqual([]);
        expect(result.object).toEqual({ tldr: "fallback" });
        expect(generateObjectMock).toHaveBeenCalledTimes(1);
    });

    it("falls back to generateObject when the stream errors during iteration before the first chunk", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        async function* emptyFailingStream(): AsyncGenerator<unknown> {
            throw new Error("stream failed before first chunk");
            // biome-ignore lint/correctness/noUnreachable: generator shape needs a yield
            yield undefined;
        }
        streamObjectMock.mockReturnValueOnce({
            partialObjectStream: emptyFailingStream(),
            object: Promise.reject(new Error("unused")).catch(() => undefined),
            usage: Promise.resolve(undefined),
        });
        generateObjectMock.mockResolvedValueOnce({ object: { tldr: "fallback" }, usage: undefined });

        const partials: unknown[] = [];
        const result = await callLLMStructured({
            systemPrompt: "x",
            userPrompt: "y",
            providerChoice: fakeProviderChoice,
            schema: z.object({ tldr: z.string() }),
            onPartial: (partial) => partials.push(partial),
        });

        expect(partials).toEqual([]);
        expect(result.object).toEqual({ tldr: "fallback" });
        expect(generateObjectMock).toHaveBeenCalledTimes(1);
    });

    it("propagates a mid-stream error after the first chunk (no fallback)", async () => {
        const { callLLMStructured } = await import("@genesiscz/utils/ai/core/call");
        async function* failingStream(): AsyncGenerator<unknown> {
            yield { tldr: "he" };
            throw new Error("stream died");
        }

        const rejectedObject = Promise.reject(new Error("stream died"));
        const rejectedUsage = Promise.reject(new Error("stream died"));
        rejectedObject.catch(() => {});
        rejectedUsage.catch(() => {});
        streamObjectMock.mockReturnValueOnce({
            partialObjectStream: failingStream(),
            object: rejectedObject,
            usage: rejectedUsage,
        });

        await expect(
            callLLMStructured({
                systemPrompt: "x",
                userPrompt: "y",
                providerChoice: fakeProviderChoice,
                schema: z.object({ tldr: z.string() }),
                onPartial: () => {},
            })
        ).rejects.toThrow("stream died");
        expect(generateObjectMock).not.toHaveBeenCalled();
    });
});
