import { describe, expect, test } from "bun:test";
import { type EffortRange, effortRange } from "./efforts";
import { effectivePricing } from "./pricing";
import { MODEL_ROLES } from "./roles";
import {
    aliasMapFor,
    byCapability,
    byId,
    byProvider,
    inputModalitiesFor,
    isDatedModelId,
    STATIC_CATALOG,
    staticPricingFor,
    stripModelVariantSuffix,
} from "./static";

describe("static catalog", () => {
    test("effort ranges include each possible union endpoint", () => {
        const upper: EffortRange<"low", "high" | "max"> = "max";
        const lower: EffortRange<"low" | "high", "max"> = "low";
        expect(effortRange("low", "max")).toContain(upper);
        expect(effortRange("low", "max")).toContain(lower);
    });

    /**
     * Uniqueness is per provider, not global: `gpt-5.4` names both a 272K
     * Codex-subscription model and a 1.05M OpenAI API model, and both are real.
     * What must never happen is one provider listing an id twice.
     */
    test("ids are unique within a provider", () => {
        const seen = new Map<string, string[]>();

        for (const entry of STATIC_CATALOG) {
            const key = `${entry.provider}/${entry.id}`;
            seen.set(key, [...(seen.get(key) ?? []), entry.displayName]);
        }

        expect([...seen.entries()].filter(([, names]) => names.length > 1)).toEqual([]);
    });

    /**
     * The shadowing this guards: an unscoped `byId` returns whichever entry sits
     * earlier in the list, so asking for the OpenAI API's `gpt-5.4` used to hand
     * back the subscription record with a quarter of the real context window.
     */
    test("a shared id resolves per provider", () => {
        expect(byId("gpt-5.4", "openai")?.contextWindow).toBe(1_050_000);
        expect(byId("gpt-5.4", "openai-sub")?.contextWindow).toBe(272_000);
        expect(byId("gpt-5.4", "anthropic")).toBeUndefined();
    });

    test("every provider that used to keep its own list is represented", () => {
        // Anthropic came from models/registry, xai from grok/models plus
        // ai-proxy's XAI_STATIC_CHAT_MODELS, openai-sub from openai/sub-models.
        expect(byProvider("anthropic").length).toBeGreaterThan(0);
        expect(byProvider("xai").length).toBeGreaterThan(0);
        expect(byProvider("openai-sub").length).toBeGreaterThan(0);
        expect(byProvider("nonexistent")).toEqual([]);
    });

    test("entries carry a window and a capability set", () => {
        for (const entry of STATIC_CATALOG) {
            expect(entry.contextWindow).toBeGreaterThan(0);
            expect(entry.capabilities.size).toBeGreaterThan(0);
            expect(entry.source).toBe("static");
        }
    });

    test("lookup resolves both concrete ids and aliases", () => {
        expect(byId("claude-opus-5")?.displayName).toBe("Claude Opus 5");
        expect(byId("claude-opus-5-5")?.displayName).toBe("Claude Opus 5.5");
        expect(byId("opus")?.id).toBe("claude-opus-5-6");
        expect(byId("sonnet")?.id).toBe("claude-sonnet-5-6");
        expect(byId("claude-sonnet-5")?.displayName).toBe("Claude Sonnet 5");
        expect(byId("claude-sonnet-5-5")?.pricing).toMatchObject({ inputPer1M: 2, outputPer1M: 10 });
        expect(byId("haiku")?.id).toBe("claude-haiku-5-5");
        expect(byId("claude-haiku-4-5-20251001")?.displayName).toBe("Claude Haiku 4.5");
        // 6.1 Sol keeps 6 Sol's list price and halves cached input.
        expect(byId("gpt-6.1-sol", "openai")?.pricing).toMatchObject({
            inputPer1M: 2,
            outputPer1M: 10,
            cachedReadPer1M: 0.1,
        });
        expect(byId("gpt-6-sol", "openai")?.pricing).toMatchObject({ cachedReadPer1M: 0.2 });
        expect(byId("gpt-6.1-sol", "openai-sub")?.id).toBe("gpt-6.1-sol");
        // 6.1 Terra is half of 6.1 Sol on every field.
        expect(byId("gpt-6.1-terra", "openai")?.pricing).toMatchObject({
            inputPer1M: 1,
            outputPer1M: 5,
            cachedReadPer1M: 0.05,
            cachedCreatePer1M: 1.25,
        });
        expect(byId("gpt-6.1-terra", "openai-sub")?.contextWindow).toBe(500_000);
        // Plan-billed only, so no feed prices it; the catalog carries the API-equivalent 2x grok-4.7.
        expect(byId("grok-4.7-build-fast", "xai")?.pricing).toMatchObject({ inputPer1M: 4, outputPer1M: 12 });
        expect(byId("not-a-model")).toBeUndefined();
    });

    test("each OpenAI route gives Astra and Sol exactly one current target", () => {
        for (const provider of ["openai", "openai-sub"]) {
            for (const [alias, id] of [
                ["astra", "gpt-6.3-astra"],
                ["sol", "gpt-6.2-sol"],
            ] as const) {
                const owners = byProvider(provider).filter((entry) => entry.aliases?.includes(alias));
                expect(owners.map((entry) => entry.id)).toEqual([id]);
                expect(byId(alias, provider)?.id).toBe(id);
            }
            expect(byId("gpt-6.2-astra", provider)?.id).toBe("gpt-6.2-astra");
            expect(byId("gpt-6-astra", provider)?.id).toBe("gpt-6-astra");
            expect(byId("astra", provider)?.inputModalities).toEqual(["text", "image", "audio"]);
        }
        expect(byId("astra", "openai")).toMatchObject({
            contextWindow: 1_050_000,
            maxOutput: 128_000,
            thinking: "reasoning",
        });
        expect(byId("astra", "openai-sub")?.contextWindow).toBe(272_000);
        expect(byId("sol", "openai-sub")?.contextWindow).toBe(500_000);
    });

    test("aliases map per provider and never leak across providers", () => {
        expect(aliasMapFor("anthropic")).toMatchObject({ opus: "claude-opus-5-6", haiku: "claude-haiku-5-5" });
        expect(aliasMapFor("xai")).toEqual({});
    });

    test("capability filtering reaches every chat model; only Jev is classify-only", () => {
        const classifyOnly = byCapability("classify").filter((model) => !model.capabilities.has("chat"));
        expect(classifyOnly.map((model) => `${model.provider}/${model.id}`)).toEqual([
            "jev-typesafe/jev-1.13.0",
            "jev-typesafe/jev-latest",
            "jev-vercel/typesafe-ai/jev",
        ]);
        expect(classifyOnly.every((model) => model.flags?.hidden)).toBe(true);
        expect(byCapability("chat").length).toBe(STATIC_CATALOG.length - classifyOnly.length);
        expect(byCapability("image")).toEqual([]);
    });

    /**
     * Absent pricing means unknown, never free — a subscription-only model with
     * a $0 rate would silently report free usage.
     */
    test("pricing is present where committed and absent otherwise", () => {
        expect(staticPricingFor("claude-opus-5")).toEqual({
            inputPer1M: 5,
            outputPer1M: 25,
            cachedCreatePer1M: 6.25,
            cachedCreate1hPer1M: 10,
            cachedReadPer1M: 0.5,
            rules: [
                {
                    serviceTier: "fast",
                    inputPer1M: 10,
                    outputPer1M: 50,
                    cachedCreatePer1M: 12.5,
                    cachedCreate1hPer1M: 20,
                    cachedReadPer1M: 1,
                },
            ],
        });
        // A one-hour cache write is 2x input in every tier, so Fast mode's write follows its doubled input.
        expect(staticPricingFor("claude-opus-5-5")).toEqual({
            inputPer1M: 4,
            outputPer1M: 20,
            cachedCreatePer1M: 5,
            cachedCreate1hPer1M: 8,
            cachedReadPer1M: 0.2,
            rules: [
                {
                    serviceTier: "fast",
                    inputPer1M: 8,
                    outputPer1M: 40,
                    cachedCreatePer1M: 10,
                    cachedCreate1hPer1M: 16,
                    cachedReadPer1M: 0.4,
                },
            ],
        });
        expect(staticPricingFor("claude-opus-5-6")).toEqual(staticPricingFor("claude-opus-5-5"));
        expect(staticPricingFor("claude-sonnet-5-6")).toEqual({
            inputPer1M: 2,
            outputPer1M: 10,
            cachedCreatePer1M: 2.5,
            cachedCreate1hPer1M: 4,
            cachedReadPer1M: 0.1,
        });
        const opus55 = staticPricingFor("claude-opus-5-5");
        expect(opus55 && effectivePricing(opus55, { serviceTier: "fast" })).toEqual({
            inputPer1M: 8,
            outputPer1M: 40,
            cachedCreatePer1M: 10,
            cachedCreate1hPer1M: 16,
            cachedReadPer1M: 0.4,
        });
        expect(staticPricingFor("gpt-5.6-sol")).toBeUndefined();
    });

    /**
     * The suffix strip is boundary-anchored on purpose: an open-ended prefix
     * match once billed grok-4.5 at grok-4's rate.
     */
    test("variant suffixes strip only at a real boundary", () => {
        expect(stripModelVariantSuffix("claude-opus-4-5-20251101")).toBe("claude-opus-4-5");
        expect(stripModelVariantSuffix("grok-3-fast-latest")).toBe("grok-3-fast");
        expect(stripModelVariantSuffix("grok-4.5")).toBeNull();
        // A minor version is not a date: Opus 5.5 must never fold onto Opus 5.
        expect(stripModelVariantSuffix("claude-opus-5-5")).toBeNull();
        expect(isDatedModelId("claude-sonnet-4-5-20250929")).toBe(true);
        expect(isDatedModelId("claude-sonnet-5")).toBe(false);
    });

    test("input modalities default per provider and deviate per entry", () => {
        const opus = byId("claude-opus-5");
        const grok45 = byId("grok-4.5");
        const grok46 = byId("grok-4.6");
        const grok3 = byId("grok-3");

        expect(opus && inputModalitiesFor(opus)).toEqual(["text", "image"]);
        expect(grok45 && inputModalitiesFor(grok45)).toEqual(["text", "image"]);
        expect(grok46 && inputModalitiesFor(grok46)).toEqual(["text", "image"]);
        expect(grok46?.contextWindow).toBe(500_000);
        expect(grok3 && inputModalitiesFor(grok3)).toBeUndefined();
    });

    /**
     * The stale-catalog regression this phase exists to prevent: `KNOWN_MODELS`
     * in ask was two Anthropic generations behind and still shipped to users.
     */
    test("the current Anthropic generation is present", () => {
        for (const id of [
            "claude-opus-5-6",
            "claude-opus-5-5",
            "claude-opus-5",
            "claude-sonnet-5-6",
            "claude-sonnet-5-5",
            "claude-sonnet-5",
            "claude-haiku-5-5",
            "claude-fable-5",
            "claude-fable-5-1",
            "claude-fable-5-2",
        ]) {
            expect(byId(id)?.provider).toBe("anthropic");
        }
    });
});

describe("model roles", () => {
    /** `openai.chat` is OpenAI's own moving id (`gpt-5-chat-latest`), which the catalog has no entry for yet. */
    test("every pinned role names a catalog model of its provider", () => {
        for (const [provider, id] of [
            ["anthropic", MODEL_ROLES.anthropic.probe],
            ["anthropic", MODEL_ROLES.anthropic.countTokens],
            ["openai", MODEL_ROLES.openai.small],
            ["xai", MODEL_ROLES.xai.default],
        ] as const) {
            expect(byId(id, provider)?.id).toBe(id);
        }
    });
});
