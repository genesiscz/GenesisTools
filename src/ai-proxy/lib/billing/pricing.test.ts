import { describe, expect, it } from "bun:test";
import { billedModelIds, estimateCostUsd, legacyBilledIds } from "@app/ai-proxy/lib/billing/pricing";
import { STATIC_CATALOG } from "@genesiscz/utils/ai/catalog";
import { GROK_STATIC_CATALOG, isCuratedGrokModelId } from "@genesiscz/utils/ai/grok/models";
import { OPENAI_SUB_STATIC_CATALOG } from "@genesiscz/utils/ai/openai/sub-models";

describe("estimateCostUsd", () => {
    it("prices a known model per 1M tokens", () => {
        // grok-4-fast: $0.20/1M in, $0.50/1M out → 1M in + 1M out = $0.70
        expect(estimateCostUsd("grok-4-fast", { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 })).toBeCloseTo(
            0.7,
            10
        );
    });

    it("bills GPT-6 at its own rates, doubling input above 272K", () => {
        const million = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };

        for (const model of ["gpt-6.3-astra", "gpt-6.2-astra"]) {
            expect(estimateCostUsd(model, { prompt_tokens: 272_000, completion_tokens: 1_000 })).toBeCloseTo(2.216, 10);
            expect(estimateCostUsd(model, { prompt_tokens: 272_001, completion_tokens: 1_000 })).toBeCloseTo(
                4.412016,
                10
            );
        }

        for (const model of ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"]) {
            expect(estimateCostUsd(model, { prompt_tokens: 100_000, completion_tokens: 100_000 })).toBeCloseTo(1.2, 10);
            expect(estimateCostUsd(model, million)).toBeCloseTo(4 + 15, 10);
        }
        expect(estimateCostUsd("gpt-6.1-terra", { prompt_tokens: 100_000, completion_tokens: 100_000 })).toBeCloseTo(
            0.6,
            10
        );
        expect(estimateCostUsd("gpt-6.1-terra", million)).toBeCloseTo(2 + 7.5, 10);
        expect(estimateCostUsd("gpt-6-luna", { prompt_tokens: 100_000, completion_tokens: 100_000 })).toBeCloseTo(
            0.06,
            10
        );
        // Above 272K the whole request bills at 2x input and 1.5x output.
        expect(estimateCostUsd("gpt-6-astra", million)).toBeCloseTo(20 + 75, 10);
        expect(estimateCostUsd("grok-4.7", { prompt_tokens: 100_000 })).toBeCloseTo(0.2, 10);
        // The Grok Build fast tier bills at 2x, and 1.5x of the long band above 200K.
        expect(estimateCostUsd("grok-4.7-build-fast", { prompt_tokens: 100_000 })).toBeCloseTo(0.4, 10);
        expect(estimateCostUsd("grok-4.7-build-fast", { prompt_tokens: 300_000 })).toBeCloseTo(1.8, 10);
    });

    it("bills GPT-5.6 at its published rates", () => {
        const small = { prompt_tokens: 100_000, completion_tokens: 100_000 };

        const promo = new Date("2026-11-29T23:59:59Z");
        const regular = new Date("2026-11-30T00:00:00Z");
        const long = { prompt_tokens: 300_000, completion_tokens: 100_000 };
        expect(estimateCostUsd("gpt-5.6-sol", small, promo)).toBeCloseTo(2.4, 10);
        expect(estimateCostUsd("gpt-5.6-sol", long, promo)).toBeCloseTo(5.4, 10);
        expect(estimateCostUsd("gpt-5.6-sol", small, regular)).toBeCloseTo(3.5, 10);
        expect(estimateCostUsd("gpt-5.6-sol", long, regular)).toBeCloseTo(7.5, 10);
        expect(estimateCostUsd("gpt-5.5", long)).toBeCloseTo(7.5, 10);
        expect(estimateCostUsd("gpt-5.4", long)).toBeCloseTo(3.75, 10);
        expect(estimateCostUsd("gpt-5.6-terra", small)).toBeCloseTo(1.4, 10);
        expect(estimateCostUsd("gpt-5.6-luna", small)).toBeCloseTo(0.14, 10);
    });

    it("bills Fable 5.2 at its $8/$40 list price", () => {
        expect(
            estimateCostUsd("claude-fable-5-2", { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 })
        ).toBeCloseTo(48, 10);
    });

    it("bills Fable 5 and 5.1 at their $10/$50 list price", () => {
        for (const id of ["claude-fable-5-1", "claude-fable-5"]) {
            expect(estimateCostUsd(id, { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 })).toBeCloseTo(60, 10);
        }
    });

    it("bills Opus 5.5 and 5.6 at their own rate, not the Opus 5 group's", () => {
        for (const id of ["claude-opus-5-6", "claude-opus-5-5"]) {
            expect(estimateCostUsd(id, { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 })).toBeCloseTo(24, 10);
        }

        expect(
            estimateCostUsd("claude-opus-5", { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 })
        ).toBeCloseTo(30, 10);
    });

    it("bills Haiku 5.5 at $0.10/$0.50, and 5x for the whole request above 100K prompt tokens", () => {
        expect(estimateCostUsd("claude-haiku-5-5", { prompt_tokens: 100_000, completion_tokens: 100_000 })).toBeCloseTo(
            0.06,
            10
        );
        expect(estimateCostUsd("claude-haiku-5-5", { prompt_tokens: 200_000, completion_tokens: 100_000 })).toBeCloseTo(
            0.1 + 0.25,
            10
        );
    });

    it("folds dated / -latest variant ids onto their base model", () => {
        const cost = estimateCostUsd("claude-haiku-4-5-20251001", {
            prompt_tokens: 2_000_000,
            completion_tokens: 0,
        });
        expect(cost).toBeCloseTo(2.0, 10);
        expect(estimateCostUsd("grok-4.5-latest", { prompt_tokens: 100_000 })).toBeCloseTo(0.2, 10);
        expect(estimateCostUsd("grok-4.6", { prompt_tokens: 100_000 })).toBeCloseTo(0.2, 10);
    });

    it("never open-ended-prefix-matches: unknown family variants stay unpriced", () => {
        // grok-4.5 must not fall back to grok-4's rate; bare aliases stay unknown.
        expect(estimateCostUsd("grok-4.5.1", { prompt_tokens: 5 })).toBeUndefined();
        expect(estimateCostUsd("sonnet", { prompt_tokens: 5 })).toBeUndefined();
        expect(estimateCostUsd("claude-sonnet-4", { prompt_tokens: 5 })).toBeUndefined();
    });

    it("returns undefined for unknown models and zero-usage requests", () => {
        expect(estimateCostUsd("mystery-model", { prompt_tokens: 5 })).toBeUndefined();
        expect(estimateCostUsd("grok-4-fast", {})).toBe(0);
    });

    it("bills Sonnet 5, 5.5 and 5.6 at the permanent $2/$10, before and after the cancelled 2026-09-01 rise", () => {
        const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };

        for (const model of ["claude-sonnet-5", "claude-sonnet-5-5", "claude-sonnet-5-6"]) {
            expect(estimateCostUsd(model, usage, new Date("2026-08-15"))).toBeCloseTo(12, 10);
            expect(estimateCostUsd(model, usage, new Date("2026-09-30"))).toBeCloseTo(12, 10);
        }
    });

    it("bills the whole request at long-context rates above the prompt threshold", () => {
        // grok-4.5: $2/$6 flat, $4/$12 once prompt > 200k
        expect(estimateCostUsd("grok-4.5", { prompt_tokens: 200_000, completion_tokens: 0 })).toBeCloseTo(0.4, 10);
        expect(estimateCostUsd("grok-4.5", { prompt_tokens: 300_000, completion_tokens: 100_000 })).toBeCloseTo(
            0.3 * 4 + 0.1 * 12,
            10
        );
    });

    it("prices legacy Opus 4.0 dated ids at the pre-drop rate", () => {
        expect(
            estimateCostUsd("claude-opus-4-20250514", { prompt_tokens: 1_000_000, completion_tokens: 0 })
        ).toBeCloseTo(15, 10);
        expect(estimateCostUsd("claude-opus-4-8", { prompt_tokens: 1_000_000, completion_tokens: 0 })).toBeCloseTo(
            5,
            10
        );
    });
});

describe("billing table coverage", () => {
    // Rates here are deliberately independent of list prices (invoicing source
    // of truth), so this only checks that every priced prefix still names a
    // model somebody can actually call — never that the rates match.
    const grokIds = GROK_STATIC_CATALOG.map((model) => model.id);
    const openAiIds = OPENAI_SUB_STATIC_CATALOG.map((model) => model.slug);
    const catalogIds = [...STATIC_CATALOG.map((model) => model.id), ...grokIds, ...openAiIds, ...legacyBilledIds()];

    /** Sibling proxy tests mock.module the openai catalog process-wide; an empty catalog is a stub, not a gap. */
    function isStubbedProvider(prefix: string): boolean {
        if (prefix.startsWith("gpt")) {
            return openAiIds.length === 0;
        }

        if (prefix.startsWith("grok")) {
            return grokIds.length === 0;
        }

        return false;
    }

    it("has a ledger rate for every curated OpenAI and Codex model", () => {
        const ids = STATIC_CATALOG.filter(
            (model) => model.provider === "openai" || model.provider === "openai-sub"
        ).map((model) => model.id);
        expect(ids).toContain("gpt-6.3-astra");
        expect(ids.filter((id) => !estimateCostUsd(id, { prompt_tokens: 1000 }))).toEqual([]);
    });

    it("prices every current Claude model the catalog advertises", () => {
        // A missing row bills $0: that happened to opus/sonnet/haiku/fable before (track-response.ts).
        const retired = new Set(["claude-3-5-haiku"]);
        const unpriced = STATIC_CATALOG.filter((model) => model.provider === "anthropic" && !retired.has(model.id))
            .map((model) => model.id)
            .filter((id) => estimateCostUsd(id, { prompt_tokens: 1000 }) === undefined);

        expect(unpriced).toEqual([]);
    });

    it("prices only exact ids that match a curated or legacy model id", () => {
        const unmatched = billedModelIds().filter(
            (billedId) => !isStubbedProvider(billedId) && !catalogIds.some((id) => id === billedId)
        );

        expect(unmatched).toEqual([]);
    });

    /**
     * Models with no per-token list price to look up, so $0 is the honest answer
     * rather than a gap. Subscription-only ids are not sold per token at all.
     * Anything else advertised MUST have a rate — see the test below.
     */
    const UNPRICEABLE_GROK_IDS = new Set([
        // Subscription-only: absent from the xAI API catalog, so no public
        // per-token rate exists to charge.
        "grok-composer-2.5-fast",
    ]);

    it("prices every grok model it advertises", () => {
        // The sibling test above only proved priced -> advertised. Nothing proved
        // advertised -> priced, which is how grok-composer-2.5-fast and grok-latest
        // shipped in the picker billing $0 without anyone noticing.
        const priced = new Set(billedModelIds());
        const advertised = GROK_STATIC_CATALOG.map((model) => model.id).filter(isCuratedGrokModelId);

        const gaps = advertised.filter((id) => !priced.has(id) && !UNPRICEABLE_GROK_IDS.has(id));

        expect(gaps).toEqual([]);
    });

    it("does not advertise grok-latest — an alias that cannot be priced or attributed", () => {
        expect(isCuratedGrokModelId("grok-latest")).toBe(false);
    });
});
