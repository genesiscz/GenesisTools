import {
    type LegacyFlatUsage,
    usageCacheReadTokens,
    usageCacheWriteTokens,
    usageInputNoCacheTokens,
} from "@genesiscz/utils/ask/usage-tokens";
import type { LanguageModelUsage } from "ai";

/**
 * Pure cost math for LLM calls. Pricing DATA does not live here — canonical
 * per-model rates come from `@genesiscz/utils/ai/catalog` (`pricingFor`, which
 * walks static → LiteLLM → OpenRouter). The ai-proxy client ledger keeps its own
 * deliberate static table in `src/ai-proxy/lib/billing/pricing.ts`
 * (deterministic invoicing).
 */
export interface TokenPricing {
    inputPer1M: number;
    outputPer1M: number;
}

/**
 * Cache and long-context rates, all optional. An absent long-context rate bills the base rate; an absent cache rate
 * bills 0. The catalog fills a cache rate from its provider family's default (`catalog/cache-rates.ts`) before a
 * price reaches here.
 */
export interface CallPricing extends TokenPricing {
    cachedReadPer1M?: number;
    cachedCreatePer1M?: number;
    /** A one-hour cache write (Anthropic: 2x input); absent bills those writes at `cachedCreatePer1M`. */
    cachedCreate1hPer1M?: number;
    inputPer1MAbove200k?: number;
    outputPer1MAbove200k?: number;
    cachedReadPer1MAbove200k?: number;
    cachedCreatePer1MAbove200k?: number;
}

export interface LlmCallCostOpts {
    pricing: TokenPricing | undefined;
    inputTokens: number;
    outputTokens: number;
}

/** USD for a made part: so much for each second, picture or 1,000 letters. The rates stand in `catalog/media/<provider>.ts`. */
export function mediaCostUsd(usdPerUnit: number, units: number): number {
    return Math.round(usdPerUnit * units * 1e6) / 1e6;
}

/** USD for one LLM call. null = no pricing known for the model. */
export function estimateLlmCallCostUsd({ pricing, inputTokens, outputTokens }: LlmCallCostOpts): number | null {
    if (!pricing) {
        return null;
    }

    return (inputTokens / 1_000_000) * pricing.inputPer1M + (outputTokens / 1_000_000) * pricing.outputPer1M;
}

/**
 * USD for one call, from a real ai-sdk usage object.
 *
 * Unlike `estimateLlmCallCostUsd` (two token counts, flat rates) this prices the
 * four token classes a provider actually reports. The base input deliberately
 * uses `usageInputNoCacheTokens`: ai@7's anthropic provider folds cache tokens
 * into the top-level `inputTokens`, so billing on that field would charge cache
 * tokens twice, once at the full rate and once at the cache rate.
 *
 * Long-context tiers re-rate the WHOLE call once the prompt crosses 200k,
 * matching how Anthropic and Google publish them: the band is measured on the
 * full context (cache reads included), and there is no marginal "first 200k at
 * the cheap rate".
 */
export function calculateCallCostUsd(
    pricing: CallPricing | undefined,
    usage: LanguageModelUsage | LegacyFlatUsage | undefined,
    /**
     * The share of the usage's cache writes that were one-hour writes. A SUBSET of the cache-write
     * tokens, never on top of them: ai-sdk usage has one cache-write count, and Anthropic bills the
     * one-hour part at its own rate.
     */
    split: { cacheWrite1hTokens?: number } = {}
): number | null {
    if (!pricing) {
        return null;
    }

    const inputTokens = usageInputNoCacheTokens(usage);
    const outputTokens = usage?.outputTokens ?? 0;
    const cachedReadTokens = usageCacheReadTokens(usage);
    const cachedCreateTokens = usageCacheWriteTokens(usage);

    const hasTieredPricing =
        pricing.inputPer1MAbove200k != null ||
        pricing.outputPer1MAbove200k != null ||
        pricing.cachedReadPer1MAbove200k != null ||
        pricing.cachedCreatePer1MAbove200k != null;

    const flat = (tokens: number, per1M: number): number => (tokens / 1_000_000) * per1M;

    // The band is measured on the FULL prompt — cache reads and writes count
    // toward context length even though they bill at their own rates. Gating on
    // the cache-excluded count alone meant a 400k prompt served mostly from
    // cache never crossed the band. And once crossed, vendors re-rate every
    // token class wholesale; the old marginal split (first 200k at the base
    // rate) under-reported every banded call.
    const totalInputTokens = inputTokens + cachedReadTokens + cachedCreateTokens;
    const crossed = hasTieredPricing && (totalInputTokens > 200_000 || outputTokens > 200_000);

    const rate = (basePer1M: number, abovePer1M?: number): number =>
        crossed && abovePer1M != null ? abovePer1M : basePer1M;

    const inputCost = flat(inputTokens, rate(pricing.inputPer1M, pricing.inputPer1MAbove200k));
    const outputCost = flat(outputTokens, rate(pricing.outputPer1M, pricing.outputPer1MAbove200k));
    const cachedReadCost = pricing.cachedReadPer1M
        ? flat(cachedReadTokens, rate(pricing.cachedReadPer1M, pricing.cachedReadPer1MAbove200k))
        : 0;
    const hourWrites = Math.min(Math.max(0, split.cacheWrite1hTokens ?? 0), cachedCreateTokens);
    const cachedCreateCost = pricing.cachedCreatePer1M
        ? flat(cachedCreateTokens - hourWrites, rate(pricing.cachedCreatePer1M, pricing.cachedCreatePer1MAbove200k)) +
          flat(
              hourWrites,
              pricing.cachedCreate1hPer1M ?? rate(pricing.cachedCreatePer1M, pricing.cachedCreatePer1MAbove200k)
          )
        : 0;

    return inputCost + outputCost + cachedReadCost + cachedCreateCost;
}

/**
 * USD for a duration-billed speech call. Null when the model has no per-second
 * list price. The rate itself comes from the catalog (`speech.ts`), not from here.
 */
export function speechDurationCostUsd(usdPerSecond: number | null, durationSec: number): number | null {
    if (usdPerSecond === null || !Number.isFinite(usdPerSecond) || !Number.isFinite(durationSec) || durationSec < 0) {
        return null;
    }

    return usdPerSecond * durationSec;
}

/** ~150 spoken words/min ≈ 200 tokens/min — token estimate for speech of a given length. */
const SPEECH_TOKENS_PER_SEC = 3.3;

export function estimateSpeechTokens(durationSec: number): number {
    return Math.round(durationSec * SPEECH_TOKENS_PER_SEC);
}
