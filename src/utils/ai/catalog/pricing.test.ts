import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { withCacheRateDefaults } from "./cache-rates";
import { type LiteLLMModelPricing, LiteLLMPricingFetcher, liteLLMPricingFetcher } from "./litellm";
import {
    clearPricingCache,
    convertOpenRouterPricing,
    effectivePricing,
    pricingCacheSize,
    pricingFor,
    pricingForCall,
} from "./pricing";
import { byId } from "./static";
import type { ModelPricing } from "./types";

/**
 * Network is stubbed out: these tests pin the LADDER (which source answers,
 * and for which provider), not live rates. Live-rate verification stays in
 * `DynamicPricing.test.ts`'s network-gated block.
 */
const realFetch = globalThis.fetch;

beforeEach(() => {
    clearPricingCache();
    globalThis.fetch = (async () => {
        throw new Error("network disabled in pricing ladder tests");
    }) as unknown as typeof fetch;
});

afterEach(() => {
    globalThis.fetch = realFetch;
    clearPricingCache();
});

describe("pricing ladder", () => {
    test("static answers for the provider that owns the model", async () => {
        const pricing = await pricingFor("anthropic", "claude-sonnet-5-6");

        expect(pricing).toEqual({
            inputPer1M: 2,
            outputPer1M: 10,
            cachedCreatePer1M: 2.5,
            cachedCreate1hPer1M: 4,
            cachedReadPer1M: 0.1,
        });
    });

    /**
     * The bug this pins: `pricingFor("openrouter", "claude-opus-5")` used to
     * return Anthropic's direct list price — the wrong vendor's rate for the
     * route actually being billed. A gateway-routed model must resolve through
     * the live feeds (here disabled, so: unknown), never the static entry of a
     * DIFFERENT provider.
     */
    test("Haiku 5.5 bills 5x above 100K prompt tokens, and Sonnet 5.5 cache reads halved on 2026-10-07", async () => {
        const haiku = await pricingFor("anthropic", "claude-haiku-5-5");
        const sonnet = await pricingFor("anthropic", "claude-sonnet-5-5");

        expect(haiku && effectivePricing(haiku, { contextTokens: 100_000 })).toMatchObject({
            inputPer1M: 0.1,
            outputPer1M: 0.5,
            cachedReadPer1M: 0.01,
        });
        expect(haiku && effectivePricing(haiku, { contextTokens: 100_001 })).toMatchObject({
            inputPer1M: 0.5,
            outputPer1M: 2.5,
            cachedReadPer1M: 0.05,
            cachedCreatePer1M: 0.625,
        });
        expect(sonnet && effectivePricing(sonnet, { at: new Date("2026-10-06T12:00:00Z") }).cachedReadPer1M).toBe(0.2);
        expect(sonnet && effectivePricing(sonnet, { at: new Date("2026-10-07T12:00:00Z") }).cachedReadPer1M).toBe(0.1);
    });

    test("Gemini 4 bills cache writes from 2027-01-12, and Gemini 3.1 Pro doubles its input above 200K", async () => {
        const neon = await pricingFor("google", "gemini-4-neon");
        const pro = await pricingFor("google", "gemini-3.1-pro-preview");
        const before = new Date("2027-01-11T12:00:00Z");
        const after = new Date("2027-01-12T12:00:00Z");

        expect(neon && effectivePricing(neon, { at: before })).toMatchObject({ inputPer1M: 3, outputPer1M: 15 });
        expect(neon && effectivePricing(neon, { at: before }).cachedCreatePer1M).toBeUndefined();
        expect(neon && effectivePricing(neon, { at: after }).cachedCreatePer1M).toBeCloseTo(3.75, 10);
        expect(neon && effectivePricing(neon, { at: after, serviceTier: "priority" }).cachedCreatePer1M).toBeCloseTo(
            6.75,
            10
        );
        expect(pro && effectivePricing(pro, { contextTokens: 200_000 }).inputPer1M).toBe(2);
        expect(pro && effectivePricing(pro, { contextTokens: 200_001 })).toMatchObject({
            inputPer1M: 4,
            outputPer1M: 18,
            cachedReadPer1M: 0.4,
        });
    });

    test("GPT-5.5 Pro has no cached discount and bills 2x input above 272K", async () => {
        const pro = await pricingFor("openai", "gpt-5.5-pro");

        expect(pro && effectivePricing(pro, { contextTokens: 272_000 })).toMatchObject({
            inputPer1M: 30,
            outputPer1M: 180,
            cachedReadPer1M: 30,
        });
        expect(pro && effectivePricing(pro, { contextTokens: 272_001 })).toMatchObject({
            inputPer1M: 60,
            outputPer1M: 270,
        });
    });

    test("every Mythos version has the prices of the Fable of the same number", async () => {
        for (const version of ["5", "5-1", "5-2"]) {
            const mythos = await pricingFor("anthropic", `claude-mythos-${version}`);

            expect(mythos).toBeDefined();
            expect(mythos).toEqual(await pricingFor("anthropic", `claude-fable-${version}`));
        }
    });

    test("Fable 5.2 fast mode bills 2x, and Gemini launch prices end on their dates", async () => {
        const fable = await pricingFor("anthropic", "claude-fable-5-2");
        const argon = await pricingFor("google", "gemini-4-argon");
        const flash = await pricingFor("google", "gemini-3.8-flash");

        expect(fable && effectivePricing(fable, { serviceTier: "fast" })).toMatchObject({
            inputPer1M: 16,
            outputPer1M: 80,
            cachedReadPer1M: 0.4,
        });
        expect(argon && effectivePricing(argon, { at: new Date("2026-11-30T23:00:00Z") }).inputPer1M).toBe(2);
        expect(argon && effectivePricing(argon, { at: new Date("2026-12-01T00:00:00Z") }).inputPer1M).toBe(4);
        expect(flash && effectivePricing(flash, { at: new Date("2026-12-31T12:00:00Z") }).outputPer1M).toBe(3.75);
        expect(flash && effectivePricing(flash, { at: new Date("2027-01-01T00:00:00Z") }).outputPer1M).toBe(7.5);
    });

    test("Gemini Priority bills 1.8x of the price of its day, and 2.5 Pro takes 3.8 Flash rates from 2026-12-01", async () => {
        const argon = await pricingFor("google", "gemini-4-argon");
        const flash = await pricingFor("google", "gemini-3.6-flash");
        const lite = await pricingFor("google", "gemini-3.5-flash-lite");
        const pro = await pricingFor("google", "gemini-2.5-pro");
        const priority = (at: string) => ({ serviceTier: "priority", at: new Date(at) });

        expect(argon && effectivePricing(argon, priority("2026-11-15T12:00:00Z")).inputPer1M).toBe(3.6);
        expect(argon && effectivePricing(argon, priority("2026-12-01T00:00:00Z")).inputPer1M).toBe(7.2);
        expect(flash && effectivePricing(flash, priority("2026-12-31T12:00:00Z")).outputPer1M).toBe(6.75);
        expect(flash && effectivePricing(flash, priority("2027-01-01T00:00:00Z")).outputPer1M).toBe(13.5);
        expect(lite && effectivePricing(lite, { serviceTier: "priority" }).inputPer1M).toBe(0.54);

        expect(pro && effectivePricing(pro, { at: new Date("2026-11-30T23:00:00Z") })).toMatchObject({
            inputPer1M: 1.25,
            outputPer1M: 10,
        });
        expect(pro && effectivePricing(pro, { at: new Date("2026-12-01T00:00:00Z") })).toMatchObject({
            inputPer1M: 0.75,
            outputPer1M: 3.75,
            cachedReadPer1M: 0.075,
        });
        expect(pro && effectivePricing(pro, { at: new Date("2027-01-01T00:00:00Z") })).toMatchObject({
            inputPer1M: 1.5,
            outputPer1M: 7.5,
        });
        expect(pro && effectivePricing(pro, priority("2026-12-15T00:00:00Z")).inputPer1M).toBe(1.35);
        // A priority call before the reroute has no published 2.5 Pro priority rate here, so it stays at the base.
        expect(pro && effectivePricing(pro, priority("2026-11-15T00:00:00Z")).inputPer1M).toBe(1.25);
    });

    test("a static entry never prices another provider's route", async () => {
        expect(await pricingFor("openrouter", "claude-opus-5")).toBeUndefined();
        expect(await pricingFor("openai", "claude-opus-5")).toBeUndefined();
    });

    test("the Grok subscription is xAI itself, so it reads xAI's static price", async () => {
        for (const provider of ["grok", "grok-sub", "xai"]) {
            expect(await pricingFor(provider, "grok-4.7-build-fast")).toMatchObject({ inputPer1M: 4, outputPer1M: 12 });
        }
    });

    /**
     * Sonnet 4.5 bills >200K context at double, and the static entry is what
     * answers for a dated id — so if the tier fields are missing here, every
     * long-context estimate for that model is half the real cost.
     */
    test("the long-context tier survives the ladder for a dated sonnet id", async () => {
        const pricing = await pricingFor("anthropic", "claude-sonnet-4-5-20250929");

        expect(pricing?.inputPer1MAbove200k).toBe(6);
        expect(pricing?.outputPer1MAbove200k).toBe(22.5);
        expect(pricing?.cachedCreatePer1MAbove200k).toBe(7.5);
        expect(pricing?.cachedReadPer1MAbove200k).toBe(0.6);
        // Base rates are untouched by the tier.
        expect(pricing?.inputPer1M).toBe(3);
        expect(pricing?.outputPer1M).toBe(15);
    });

    /**
     * The inverse, and the reason this is not a blanket "every Sonnet is
     * tiered": Anthropic serves 1M context at standard rates from 4.6 on, so
     * asserting a surcharge there would over-bill by 2x.
     */
    test("models Anthropic serves at flat 1M pricing carry no tier", async () => {
        for (const id of [
            "claude-sonnet-4-6",
            "claude-opus-5",
            "claude-sonnet-5",
            "claude-fable-5",
            "claude-fable-5-1",
            "claude-fable-5-2",
        ]) {
            const pricing = await pricingFor("anthropic", id);

            expect(pricing?.inputPer1MAbove200k).toBeUndefined();
            expect(pricing?.outputPer1MAbove200k).toBeUndefined();
        }
    });

    /**
     * Same id, two products, two rates: the Codex-subscription `gpt-5.4` carries
     * no per-token price while the OpenAI API model does. Resolving the wrong
     * one silently prices a paid API call at nothing.
     */
    test("a shared id is priced by the provider being billed", async () => {
        expect(await pricingForCall("openai", "gpt-5.4")).toEqual({
            inputPer1M: 2.5,
            outputPer1M: 15,
            cachedReadPer1M: 0.25,
            cachedCreatePer1M: 2.5,
        });
        expect(await pricingFor("openai-sub", "gpt-5.4")).toBeUndefined();
    });

    test("OpenAI prices the full prompt including cached tokens at the applicable tier", async () => {
        for (const [model, input, output, cached, write] of [
            ["astra", 8, 40, 0.4, 10],
            ["gpt-6.2-astra", 8, 40, 0.4, 10],
            ["sol", 2, 10, 0.1, 2.5],
            ["gpt-6-astra", 10, 50, 1, 12.5],
            ["gpt-6.1-sol", 2, 10, 0.1, 2.5],
            ["gpt-5.6-sol", 5, 30, 0.5, 6.25],
        ] as const) {
            for (const [serviceTier, scale] of [
                ["default", 1],
                ["priority", 2],
                ["fast", 2],
                ["batch", 0.5],
                ["flex", 0.5],
            ] as const) {
                for (const contextTokens of [272_000, 272_001]) {
                    const long = contextTokens > 272_000;
                    const factor = scale * (long ? 2 : 1);
                    expect(await pricingForCall("openai", model, { serviceTier, contextTokens })).toMatchObject({
                        inputPer1M: input * factor,
                        outputPer1M: output * scale * (long ? 1.5 : 1),
                        cachedReadPer1M: cached * factor,
                        cachedCreatePer1M: write * factor,
                    });
                }
            }
        }
    });

    test("only the 6.2 Ultrafast promotion changes at midnight Pacific", async () => {
        const before = { at: new Date("2027-03-01T07:59:59Z"), contextTokens: 300_000, serviceTier: "ultrafast" };
        const after = { ...before, at: new Date("2027-03-01T08:00:00Z") };
        expect(await pricingForCall("openai", "gpt-6.2-astra", before)).toMatchObject({
            inputPer1M: 48,
            outputPer1M: 180,
        });
        expect(await pricingForCall("openai", "gpt-6.2-astra", after)).toMatchObject({
            inputPer1M: 96,
            outputPer1M: 360,
        });
        expect(await pricingForCall("openai", "sol", before)).toMatchObject({ inputPer1M: 12, cachedReadPer1M: 0.6 });
        expect(await pricingForCall("openai", "sol", after)).toMatchObject({ inputPer1M: 24, cachedReadPer1M: 1.2 });
        expect(await pricingForCall("openai", "gpt-6-astra", before)).toMatchObject({
            inputPer1M: 120,
            outputPer1M: 450,
        });
        expect(await pricingForCall("openai", "astra", before)).toMatchObject({ inputPer1M: 16, outputPer1M: 60 });
    });

    test("legacy Fast rates fall back to Standard above the long-context threshold", async () => {
        const fast = { serviceTier: "priority" };
        expect(await pricingForCall("openai", "gpt-5.5", fast)).toMatchObject({ inputPer1M: 12.5, outputPer1M: 75 });
        expect(await pricingForCall("openai", "gpt-5.4", { ...fast, contextTokens: 272_000 })).toMatchObject({
            inputPer1M: 5,
            outputPer1M: 30,
        });
        expect(await pricingForCall("openai", "gpt-5.4", { ...fast, contextTokens: 272_001 })).toMatchObject({
            inputPer1M: 5,
            outputPer1M: 22.5,
            cachedCreatePer1M: 5,
        });
    });

    test("GPT-5.6 Sol promotional rates only apply within their original dates", async () => {
        const model = "gpt-5.6-sol";
        const fast = (day: string) =>
            pricingForCall("openai", model, { serviceTier: "fast", contextTokens: 300_000, at: new Date(day) });
        expect(await fast("2026-08-20")).toMatchObject({ inputPer1M: 20, outputPer1M: 90 });
        expect(await fast("2026-08-21")).toMatchObject({ inputPer1M: 16, outputPer1M: 60 });
        expect(await fast("2026-11-29")).toMatchObject({ inputPer1M: 16, outputPer1M: 60 });
        expect(await fast("2026-11-30")).toMatchObject({ inputPer1M: 20, outputPer1M: 90 });
    });

    test("unknown pricing is undefined, never zero", async () => {
        // gpt-5.6-sol is in the static catalog WITHOUT pricing (subscription
        // model); the ladder must not invent a rate for it.
        expect(await pricingFor("openai-sub", "gpt-5.6-sol")).toBeUndefined();
    });

    test("resolved prices cache; unknown ones are retried", async () => {
        await pricingFor("anthropic", "claude-opus-5");
        expect(pricingCacheSize()).toBe(1);

        await pricingFor("openrouter", "whatever/unknown");
        // Unknown stays uncached so a later run with network can still resolve it.
        expect(pricingCacheSize()).toBe(1);
    });

    test("openrouter per-token quotes convert to per-1M", () => {
        expect(
            convertOpenRouterPricing({ prompt: "0.0000025", completion: 0.00001, cache_read: "0.00000125" })
        ).toEqual({
            inputPer1M: 2.5,
            outputPer1M: 10,
            cachedReadPer1M: 1.25,
        });
        // Absent means UNKNOWN, never free (the invariant in catalog/types.ts).
        // This used to assert `{inputPer1M: 0, outputPer1M: 0}`, which is a
        // truthy object: it got cached for an hour and booked calls at $0,
        // indistinguishable from a genuinely free model.
        expect(convertOpenRouterPricing({})).toBeUndefined();
        expect(convertOpenRouterPricing({ prompt: "0.0000025" })).toBeUndefined();
    });

    // A real free route quotes "0", which must survive as a priced zero rather
    // than being confused with an absent field.
    test("an explicit zero quote stays a priced zero", () => {
        expect(convertOpenRouterPricing({ prompt: "0", completion: "0" })).toEqual({
            inputPer1M: 0,
            outputPer1M: 0,
        });
    });

    /**
     * `parseFloat(s) * 1_000_000` answers `0.19999999999999998` for this input,
     * and 70 of OpenRouter's 410 models quote rates of that shape.
     */
    test("conversion carries no double-rounding noise", () => {
        expect(convertOpenRouterPricing({ prompt: "0.0000002", completion: "0.000000021" })).toEqual({
            inputPer1M: 0.2,
            outputPer1M: 0.021,
        });
    });

    /**
     * `openrouter/auto` and four sibling meta routes quote `-1`. The old
     * converter scaled that to `inputPer1M: -1_000_000`, which then SUBTRACTED
     * from every cost aggregate for a cache hour.
     */
    test("a -1 sentinel price is unknown, not a negative rate", () => {
        expect(convertOpenRouterPricing({ prompt: "-1", completion: "-1" })).toBeUndefined();
        expect(convertOpenRouterPricing({ prompt: "0.000001", completion: "-1" })).toBeUndefined();
    });

    test("the one-hour cache-write quote becomes cachedCreate1hPer1M", () => {
        expect(
            convertOpenRouterPricing({ prompt: "0.000004", completion: "0.00002", input_cache_write_1h: "0.000008" })
        ).toMatchObject({ cachedCreate1hPer1M: 8 });
    });

    test("the cache-write quote becomes cachedCreatePer1M", () => {
        expect(
            convertOpenRouterPricing({
                prompt: "0.000002",
                completion: "0.00001",
                input_cache_read: "0.0000002",
                input_cache_write: "0.0000025",
            })
        ).toEqual({
            inputPer1M: 2,
            outputPer1M: 10,
            cachedReadPer1M: 0.2,
            cachedCreatePer1M: 2.5,
        });
    });

    /**
     * `pricing.overrides` is a context-banded rate array the old converter
     * dropped, which under-billed long-context calls on 59 models by ~2x. The
     * feed lists bands ascending, so `effectivePricing`'s later-match-wins
     * ordering picks the highest band a request qualifies for.
     */
    test("context-banded overrides become pricing rules", () => {
        const pricing = convertOpenRouterPricing({
            prompt: "0.00000003",
            completion: "0.00000013",
            overrides: [
                { min_prompt_tokens: 32_000, prompt: "0.0000001", completion: "0.0000004" },
                { min_prompt_tokens: 256_000, prompt: "0.0000002", completion: "0.0000008" },
            ],
        });

        expect(pricing?.rules).toEqual([
            { ctxFrom: 32_000, inputPer1M: 0.1, outputPer1M: 0.4 },
            { ctxFrom: 256_000, inputPer1M: 0.2, outputPer1M: 0.8 },
        ]);
        expect(effectivePricing(pricing as ModelPricing, { contextTokens: 10_000 }).inputPer1M).toBe(0.03);
        expect(effectivePricing(pricing as ModelPricing, { contextTokens: 100_000 }).inputPer1M).toBe(0.1);
        expect(effectivePricing(pricing as ModelPricing, { contextTokens: 300_000 }).inputPer1M).toBe(0.2);
    });

    test("an override with no lower bound or no rate is dropped", () => {
        const pricing = convertOpenRouterPricing({
            prompt: "0.000001",
            completion: "0.000002",
            overrides: [{ prompt: "0.000009" }, { min_prompt_tokens: 128_000 }],
        });

        expect(pricing?.rules).toBeUndefined();
    });

    /**
     * Bug 2, pinned: the ladder used to ask OpenRouter for a synthesized
     * `${provider}/${modelId}`, so a direct Anthropic call could be priced at
     * OpenRouter's resale rate. The openrouter rung must fire for openrouter
     * only — the second half is the negative control proving it still fires.
     */
    test("a direct provider call never reaches the OpenRouter feed", async () => {
        const urls: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            urls.push(String(input));
            throw new Error("network disabled in pricing ladder tests");
        }) as unknown as typeof fetch;

        expect(await pricingFor("anthropic", "claude-absent-from-every-catalog")).toBeUndefined();
        expect(urls.filter((url) => url.includes("openrouter.ai"))).toEqual([]);

        expect(await pricingFor("openrouter", "anthropic/claude-absent-from-every-catalog")).toBeUndefined();
        expect(urls.filter((url) => url.includes("openrouter.ai")).length).toBe(1);
    });
});

describe("effectivePricing", () => {
    const base: ModelPricing = { inputPer1M: 3, outputPer1M: 15, cachedReadPer1M: 0.3 };

    test("pricing without rules passes through unchanged", () => {
        expect(effectivePricing(base)).toEqual(base);
        expect(effectivePricing({ ...base, rules: [] }, { at: new Date("2026-07-29") })).toEqual(base);
    });

    test("the resolved price carries no rules, so it cannot be applied twice", () => {
        const withRule: ModelPricing = { ...base, rules: [{ to: "2026-08-31", inputPer1M: 2 }] };
        const resolved = effectivePricing(withRule, { at: new Date("2026-07-29") });

        expect(resolved.rules).toBeUndefined();
        expect(effectivePricing(resolved)).toEqual(resolved);
    });

    test("date windows are inclusive at both ends", () => {
        const promo: ModelPricing = { ...base, rules: [{ from: "2026-08-01", to: "2026-08-31", inputPer1M: 2 }] };
        const on = (day: string) => effectivePricing(promo, { at: new Date(`${day}T12:00:00Z`) }).inputPer1M;

        expect(on("2026-07-31")).toBe(3);
        expect(on("2026-08-01")).toBe(2);
        expect(on("2026-08-31")).toBe(2);
        expect(on("2026-09-01")).toBe(3);
    });

    test("an open-ended window applies on the side it omits", () => {
        const until: ModelPricing = { ...base, rules: [{ to: "2026-08-31", inputPer1M: 2 }] };
        const since: ModelPricing = { ...base, rules: [{ from: "2026-08-01", inputPer1M: 4 }] };

        expect(effectivePricing(until, { at: new Date("2020-01-01") }).inputPer1M).toBe(2);
        expect(effectivePricing(since, { at: new Date("2099-01-01") }).inputPer1M).toBe(4);
    });

    test("context bands are inclusive and only apply when the size is known", () => {
        const tiered: ModelPricing = { ...base, rules: [{ ctxFrom: 200_001, inputPer1M: 6 }] };

        expect(effectivePricing(tiered, { contextTokens: 200_000 }).inputPer1M).toBe(3);
        expect(effectivePricing(tiered, { contextTokens: 200_001 }).inputPer1M).toBe(6);
        // No token count given: the surcharge cannot be justified, so it is not charged.
        expect(effectivePricing(tiered).inputPer1M).toBe(3);
    });

    test("an upper context bound closes the band", () => {
        const banded: ModelPricing = { ...base, rules: [{ ctxFrom: 100, ctxTo: 200, inputPer1M: 9 }] };

        expect(effectivePricing(banded, { contextTokens: 99 }).inputPer1M).toBe(3);
        expect(effectivePricing(banded, { contextTokens: 100 }).inputPer1M).toBe(9);
        expect(effectivePricing(banded, { contextTokens: 200 }).inputPer1M).toBe(9);
        expect(effectivePricing(banded, { contextTokens: 201 }).inputPer1M).toBe(3);
    });

    test("a dated rule needs a date, or it does not apply", () => {
        const promo: ModelPricing = { ...base, rules: [{ to: "2026-08-31", inputPer1M: 2 }] };

        expect(effectivePricing(promo).inputPer1M).toBe(3);
    });

    test("a rule overrides only the fields it names", () => {
        const promo: ModelPricing = { ...base, rules: [{ to: "2026-08-31", inputPer1M: 2 }] };
        const resolved = effectivePricing(promo, { at: new Date("2026-07-29") });

        expect(resolved.inputPer1M).toBe(2);
        expect(resolved.outputPer1M).toBe(15);
        expect(resolved.cachedReadPer1M).toBe(0.3);
    });

    test("later matching rules win field by field", () => {
        const stacked: ModelPricing = {
            ...base,
            rules: [
                { ctxFrom: 200_001, inputPer1M: 6, outputPer1M: 22.5 },
                { to: "2026-08-31", inputPer1M: 2 },
            ],
        };
        const resolved = effectivePricing(stacked, { at: new Date("2026-07-29"), contextTokens: 300_000 });

        // The promo, being later, wins input; the tier still owns output.
        expect(resolved.inputPer1M).toBe(2);
        expect(resolved.outputPer1M).toBe(22.5);
    });

    test("window and band on one rule must BOTH match", () => {
        const both: ModelPricing = { ...base, rules: [{ to: "2026-08-31", ctxFrom: 200_001, inputPer1M: 7 }] };

        expect(effectivePricing(both, { at: new Date("2026-07-29"), contextTokens: 300_000 }).inputPer1M).toBe(7);
        expect(effectivePricing(both, { at: new Date("2026-09-29"), contextTokens: 300_000 }).inputPer1M).toBe(3);
        expect(effectivePricing(both, { at: new Date("2026-07-29"), contextTokens: 1_000 }).inputPer1M).toBe(3);
    });
});

describe("catalog entries carrying rules", () => {
    /**
     * The introductory $2/$10 became permanent on 2026-08-10; the $3/$15 once scheduled for
     * 2026-09-01 never took effect. The old dated rule kept billing $3/$15 from September on.
     */
    test("Sonnet 5 bills $2/$10 on both sides of the cancelled 2026-09-01 switch", () => {
        const pricing = byId("claude-sonnet-5", "anthropic")?.pricing;

        if (!pricing) {
            throw new Error("claude-sonnet-5 is missing from the catalog");
        }

        for (const at of ["2026-07-29T12:00:00Z", "2026-09-01T00:00:00Z", "2026-09-24T00:00:00Z"]) {
            expect(effectivePricing(pricing, { at: new Date(at) })).toEqual({
                inputPer1M: 2,
                outputPer1M: 10,
                cachedCreatePer1M: 2.5,
                cachedCreate1hPer1M: 4,
                cachedReadPer1M: 0.2,
            });
        }
    });

    /**
     * The compat fields and the rule describe the same surcharge, so they must
     * never drift apart — this fails the moment someone edits one of them alone.
     */
    test("Sonnet 4.5's context rule agrees with its Above200k fields", () => {
        const pricing = byId("claude-sonnet-4-5-20250929", "anthropic")?.pricing;

        if (!pricing) {
            throw new Error("claude-sonnet-4-5-20250929 is missing from the catalog");
        }

        const long = effectivePricing(pricing, { contextTokens: 300_000 });

        // Compared as a whole so the check cannot pass by both sides being
        // undefined, which is how a consistency assertion quietly goes vacuous.
        expect({
            input: long.inputPer1M,
            output: long.outputPer1M,
            cachedRead: long.cachedReadPer1M,
            cachedCreate: long.cachedCreatePer1M,
        }).toEqual({
            input: 6,
            output: 22.5,
            cachedRead: 0.6,
            cachedCreate: 7.5,
        });
        expect({
            input: pricing.inputPer1MAbove200k,
            output: pricing.outputPer1MAbove200k,
            cachedRead: pricing.cachedReadPer1MAbove200k,
            cachedCreate: pricing.cachedCreatePer1MAbove200k,
        }).toEqual({
            input: 6,
            output: 22.5,
            cachedRead: 0.6,
            cachedCreate: 7.5,
        });

        // Below the threshold it is the plain Sonnet rate.
        expect(effectivePricing(pricing, { contextTokens: 200_000 }).inputPer1M).toBe(3);
    });

    test("models with no conditional pricing resolve to their base rate", () => {
        const sonnet = byId("claude-sonnet-5-6", "anthropic")?.pricing;

        if (!sonnet) {
            throw new Error("claude-sonnet-5-6 is missing from the catalog");
        }

        expect(effectivePricing(sonnet, { at: new Date("2026-12-21"), contextTokens: 900_000 })).toEqual(sonnet);
    });
});

describe("withCacheRateDefaults", () => {
    test("each provider family fills only the cache rates its price list leaves out", () => {
        const bare: ModelPricing = { inputPer1M: 4, outputPer1M: 20 };

        expect(withCacheRateDefaults(bare, "anthropic")).toEqual({
            ...bare,
            cachedCreatePer1M: 5,
            cachedReadPer1M: 0.4,
        });
        expect(withCacheRateDefaults({ ...bare, cachedReadPer1M: 1 }, "anthropic").cachedReadPer1M).toBe(1);
        expect(withCacheRateDefaults(bare, "openai")).toEqual({ ...bare, cachedCreatePer1M: 4 });
        expect(withCacheRateDefaults(bare, "xai")).toEqual(bare);
    });

    test("a LiteLLM feed price keeps a published zero cache rate, and only an absent one takes the default", async () => {
        const feed: Record<string, LiteLLMModelPricing> = {
            "anthropic/claude-feed-fixture-free-cache": {
                ...litellmPrice(4, 20),
                cache_creation_input_token_cost: 0,
                cache_read_input_token_cost: 0,
            },
            "anthropic/claude-feed-fixture-bare": litellmPrice(4, 20),
        };
        const lookup = spyOn(liteLLMPricingFetcher, "getModelPricing").mockImplementation(
            async (name: string) => feed[name] ?? null
        );

        try {
            expect(await pricingFor("anthropic", "claude-feed-fixture-free-cache")).toMatchObject({
                inputPer1M: 4,
                cachedCreatePer1M: 0,
                cachedReadPer1M: 0,
            });
            expect(await pricingFor("anthropic", "claude-feed-fixture-bare")).toMatchObject({
                inputPer1M: 4,
                cachedCreatePer1M: 5,
                cachedReadPer1M: 0.4,
            });
        } finally {
            lookup.mockRestore();
        }
    });

    test("the LiteLLM conversion keeps every explicit zero rate and leaves an absent one out", () => {
        const converted = new LiteLLMPricingFetcher({ offline: true }).convertToModelPricing({
            ...litellmPrice(0, 0),
            cache_creation_input_token_cost: 0,
            cache_creation_input_token_cost_above_1hr: 0,
            cache_read_input_token_cost: 0,
            input_cost_per_token_above_200k_tokens: 0,
            output_cost_per_token_above_200k_tokens: 0,
            cache_read_input_token_cost_above_200k_tokens: 0,
            cache_creation_input_token_cost_above_200k_tokens: 0,
        });

        expect(converted).toEqual({
            inputPer1M: 0,
            outputPer1M: 0,
            cachedReadPer1M: 0,
            cachedCreatePer1M: 0,
            cachedCreate1hPer1M: 0,
            inputPer1MAbove200k: 0,
            outputPer1MAbove200k: 0,
            cachedReadPer1MAbove200k: 0,
            cachedCreatePer1MAbove200k: 0,
        });
        expect(new LiteLLMPricingFetcher({ offline: true }).convertToModelPricing(litellmPrice(4, 20))).toEqual({
            inputPer1M: 4,
            outputPer1M: 20,
        });
    });
});

describe("pricingForCall", () => {
    /**
     * `pricingFor` answers with rules unapplied by design, and three production
     * cost paths priced that answer directly, so a dated rule was declared in the
     * catalog and never charged. This is the resolved entry point they use.
     */
    test("resolves the rules that pricingFor leaves unapplied", async () => {
        clearPricingCache();
        const raw = await pricingFor("anthropic", "claude-opus-5-5");
        const fast = await pricingForCall("anthropic", "claude-opus-5-5", { serviceTier: "fast" });
        const standard = await pricingForCall("anthropic", "claude-opus-5-5", {});

        expect(raw?.rules?.length).toBeGreaterThan(0);
        expect(fast?.rules).toBeUndefined();
        expect(fast?.inputPer1M).toBe(2 * (raw?.inputPer1M as number));
        expect(standard?.inputPer1M).toBe(raw?.inputPer1M as number);
    });

    test("an unpriced model stays undefined rather than becoming an empty rate", async () => {
        expect(await pricingForCall("nobody", "no-such-model")).toBeUndefined();
    });
});

function litellmPrice(inputPer1M: number, outputPer1M: number): LiteLLMModelPricing {
    return { input_cost_per_token: inputPer1M / 1e6, output_cost_per_token: outputPer1M / 1e6 };
}

function fetcher(models: Record<string, LiteLLMModelPricing>): LiteLLMPricingFetcher {
    return new LiteLLMPricingFetcher({ offline: true, offlineLoader: async () => models });
}

describe("LiteLLMPricingFetcher.getModelPricing", () => {
    test("a provider-routed name falls back to the same model, never to a shorter model it contains", async () => {
        const models = {
            "gpt-4": litellmPrice(30, 60),
            "gpt-4o-mini": litellmPrice(0.15, 0.6),
            "gpt-4o": litellmPrice(2.5, 10),
        };

        const found = await fetcher(models).getModelPricing("openrouter/openai/gpt-4o");

        expect(found?.input_cost_per_token).toBe(2.5 / 1e6);
    });

    test("a model with no entry of its own is not priced as a different model", async () => {
        const models = { "gpt-4": litellmPrice(30, 60), "gpt-4o-mini": litellmPrice(0.15, 0.6) };

        expect(await fetcher(models).getModelPricing("gpt-4o")).toBeNull();
    });

    test("a dated release falls back to its undated entry, and a provider-routed name to a dated entry", async () => {
        const undated = await fetcher({ "gpt-4o": litellmPrice(2.5, 10) }).getModelPricing("gpt-4o-2024-08-06");
        const dated = await fetcher({ "claude-sonnet-4-5-20250929": litellmPrice(3, 15) }).getModelPricing(
            "anthropic/claude-sonnet-4-5"
        );

        expect(undated?.input_cost_per_token).toBe(2.5 / 1e6);
        expect(dated?.input_cost_per_token).toBe(3 / 1e6);
    });

    test("LiteLLM's one-hour cache-write rate becomes cachedCreate1hPer1M", () => {
        const pricing = fetcher({}).convertToModelPricing({
            ...litellmPrice(5, 25),
            cache_creation_input_token_cost: 6.25 / 1e6,
            cache_creation_input_token_cost_above_1hr: 10 / 1e6,
        });

        expect(pricing.cachedCreatePer1M).toBeCloseTo(6.25, 10);
        expect(pricing.cachedCreate1hPer1M).toBeCloseTo(10, 10);
        expect(fetcher({}).convertToModelPricing(litellmPrice(5, 25)).cachedCreate1hPer1M).toBeUndefined();
    });
});
