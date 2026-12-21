/**
 * Static USD-per-1M-token pricing for cost estimation on the client ledger.
 * EXACT id match, with one boundary-safe fallback: a trailing `-YYYYMMDD` /
 * `-latest` suffix is stripped and the exact lookup retried. Never an
 * open-ended prefix match — that once billed grok-4.5 at grok-4's 7.5x higher
 * rate. Unknown model → undefined (ledger records tokens, adds $0, CLI marks
 * the estimate incomplete) — better unpriced than wrongly priced.
 *
 * Rates: public list prices, re-verified 2026-09-30. Update deliberately; this table is
 * the invoicing source of truth. Cost is booked at WRITE time (see
 * client-ledger), so date-bounded rules resolve against the booking date and a
 * later table edit never rewrites past invoices.
 */
import { stripModelVariantSuffix } from "@genesiscz/utils/ai/catalog";

interface RatePair {
    inputUsdPerMTok: number;
    outputUsdPerMTok: number;
}

/**
 * Conditional rate override. A rule matches when ALL of its bounds hold;
 * the first matching rule wins, else the model's base rates apply.
 * Both providers with context premiums (Anthropic 1M, xAI) bill the ENTIRE
 * request at the higher rate once the prompt crosses the threshold, so a
 * matching context rule reprices the whole request, not just the excess.
 */
interface PriceRule extends RatePair {
    /** Booking date >= from (ISO date, inclusive). */
    from?: string;
    /** Booking date < to (ISO date, exclusive). */
    to?: string;
    /** prompt_tokens > contextFrom. */
    contextFrom?: number;
    /** prompt_tokens <= contextTo. */
    contextTo?: number;
}

interface ModelRate extends RatePair {
    rules?: PriceRule[];
}

const LONG_CONTEXT_THRESHOLD = 200_000;
const OPENAI_LONG_CONTEXT = 272_000;

const OPUS_45_PLUS: ModelRate = { inputUsdPerMTok: 5, outputUsdPerMTok: 25 };
const OPUS_PRE_45: ModelRate = { inputUsdPerMTok: 15, outputUsdPerMTok: 75 };
const SONNET_4_FLAT: ModelRate = { inputUsdPerMTok: 3, outputUsdPerMTok: 15 };
const SONNET_4_LONG_CTX: ModelRate = {
    inputUsdPerMTok: 3,
    outputUsdPerMTok: 15,
    rules: [{ contextFrom: LONG_CONTEXT_THRESHOLD, inputUsdPerMTok: 6, outputUsdPerMTok: 22.5 }],
};
const HAIKU_4_5: ModelRate = { inputUsdPerMTok: 1, outputUsdPerMTok: 5 };
const GROK_4: ModelRate = { inputUsdPerMTok: 3, outputUsdPerMTok: 15 };
const GROK_4_FAST: ModelRate = { inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.5 };
const GROK_CODE_FAST: ModelRate = { inputUsdPerMTok: 0.2, outputUsdPerMTok: 1.5 };
const GROK_4_20: ModelRate = { inputUsdPerMTok: 2, outputUsdPerMTok: 6 };

/**
 * Groups share one rate across every exact id they cover. Dated / `-latest`
 * variants need no entry — stripModelVariantSuffix folds them onto the base id.
 * `claude-opus-4-20250514` (Opus 4.0) IS listed exactly: its stripped base
 * would be the unrelated newer opus-4 line.
 */
const RATE_GROUPS: Array<{ ids: string[]; rate: ModelRate }> = [
    // $10/$50 list for both. The $25/$125 this row carried until 2026-09-23 was Mythos Preview's
    // price, copied in when the table was first written (cf69a6b0c) and never Fable's.
    { ids: ["claude-fable-5-2", "claude-mythos-5-2"], rate: { inputUsdPerMTok: 8, outputUsdPerMTok: 40 } },
    {
        ids: ["claude-fable-5-1", "claude-fable-5", "claude-mythos-5-1", "claude-mythos-5"],
        rate: { inputUsdPerMTok: 10, outputUsdPerMTok: 50 },
    },
    { ids: ["claude-opus-5-6", "claude-opus-5-5"], rate: { inputUsdPerMTok: 4, outputUsdPerMTok: 20 } },
    {
        ids: ["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5"],
        rate: OPUS_45_PLUS,
    },
    { ids: ["claude-opus-4-1", "claude-opus-4-20250514"], rate: OPUS_PRE_45 },
    // Sonnet 5's launch $2/$10 became permanent on 2026-08-10; Sonnet 5.5 and 5.6 kept it. Until 2026-09-30 this
    // row billed Sonnet 5 at $3/$15 from 2026-09-01, a rise Anthropic had already cancelled.
    {
        ids: ["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5"],
        rate: { inputUsdPerMTok: 2, outputUsdPerMTok: 10 },
    },
    { ids: ["claude-sonnet-4-6"], rate: SONNET_4_FLAT },
    { ids: ["claude-sonnet-4-5"], rate: SONNET_4_LONG_CTX },
    {
        // Every rate is 5x for a prompt over 100,000 tokens, applied to the whole request.
        ids: ["claude-haiku-5-5"],
        rate: {
            inputUsdPerMTok: 0.1,
            outputUsdPerMTok: 0.5,
            rules: [{ contextFrom: 100_000, inputUsdPerMTok: 0.5, outputUsdPerMTok: 2.5 }],
        },
    },
    { ids: ["claude-haiku-4-5"], rate: HAIKU_4_5 },
    // https://developers.openai.com/api/docs/pricing, verified 2026-12-16. The whole request changes above 272K.
    {
        ids: ["gpt-6.3-astra", "gpt-6.2-astra"],
        rate: {
            inputUsdPerMTok: 8,
            outputUsdPerMTok: 40,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 16, outputUsdPerMTok: 60 }],
        },
    },
    {
        ids: ["gpt-6-astra"],
        rate: {
            inputUsdPerMTok: 10,
            outputUsdPerMTok: 50,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 20, outputUsdPerMTok: 75 }],
        },
    },
    {
        // These Sol versions differ only in cached input, which the ledger does not separate.
        ids: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"],
        rate: {
            inputUsdPerMTok: 2,
            outputUsdPerMTok: 10,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 4, outputUsdPerMTok: 15 }],
        },
    },
    {
        ids: ["gpt-6.1-terra"],
        rate: {
            inputUsdPerMTok: 1,
            outputUsdPerMTok: 5,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 2, outputUsdPerMTok: 7.5 }],
        },
    },
    {
        ids: ["gpt-6-luna"],
        rate: {
            inputUsdPerMTok: 0.1,
            outputUsdPerMTok: 0.5,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.75 }],
        },
    },
    {
        ids: ["gpt-5.6-sol"],
        rate: {
            inputUsdPerMTok: 5,
            outputUsdPerMTok: 30,
            rules: [
                // First match wins. The promotion's long band must precede its ordinary rate.
                {
                    from: "2026-08-21",
                    to: "2026-11-30",
                    contextFrom: OPENAI_LONG_CONTEXT,
                    inputUsdPerMTok: 8,
                    outputUsdPerMTok: 30,
                },
                { from: "2026-08-21", to: "2026-11-30", inputUsdPerMTok: 4, outputUsdPerMTok: 20 },
                { contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 10, outputUsdPerMTok: 45 },
            ],
        },
    },
    {
        ids: ["gpt-5.6-terra"],
        rate: {
            inputUsdPerMTok: 2,
            outputUsdPerMTok: 12,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 4, outputUsdPerMTok: 18 }],
        },
    },
    {
        ids: ["gpt-5.6-luna"],
        rate: {
            inputUsdPerMTok: 0.2,
            outputUsdPerMTok: 1.2,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.8 }],
        },
    },
    {
        ids: ["gpt-5.5"],
        rate: {
            inputUsdPerMTok: 5,
            outputUsdPerMTok: 30,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 10, outputUsdPerMTok: 45 }],
        },
    },
    { ids: ["gpt-5.6"], rate: { inputUsdPerMTok: 5, outputUsdPerMTok: 30 } },
    {
        ids: ["gpt-5.4"],
        rate: {
            inputUsdPerMTok: 2.5,
            outputUsdPerMTok: 15,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 5, outputUsdPerMTok: 22.5 }],
        },
    },
    { ids: ["gpt-5.4-mini"], rate: { inputUsdPerMTok: 0.75, outputUsdPerMTok: 4.5 } },
    { ids: ["gpt-5.4-nano"], rate: { inputUsdPerMTok: 0.2, outputUsdPerMTok: 1.25 } },
    {
        ids: ["gpt-5.5-pro", "gpt-5.4-pro"],
        rate: {
            inputUsdPerMTok: 30,
            outputUsdPerMTok: 180,
            rules: [{ contextFrom: OPENAI_LONG_CONTEXT, inputUsdPerMTok: 60, outputUsdPerMTok: 270 }],
        },
    },
    { ids: ["gpt-5.2-pro"], rate: { inputUsdPerMTok: 21, outputUsdPerMTok: 168 } },
    { ids: ["chat-latest"], rate: { inputUsdPerMTok: 5, outputUsdPerMTok: 30 } },
    { ids: ["gpt-5.2", "gpt-5.3-codex"], rate: { inputUsdPerMTok: 1.75, outputUsdPerMTok: 14 } },
    { ids: ["gpt-5.1", "gpt-5", "gpt-5-codex"], rate: { inputUsdPerMTok: 1.25, outputUsdPerMTok: 10 } },
    { ids: ["gpt-5-mini"], rate: { inputUsdPerMTok: 0.25, outputUsdPerMTok: 2 } },
    { ids: ["gpt-5-nano"], rate: { inputUsdPerMTok: 0.05, outputUsdPerMTok: 0.4 } },
    { ids: ["gpt-4.1", "o3"], rate: { inputUsdPerMTok: 2, outputUsdPerMTok: 8 } },
    { ids: ["gpt-4.1-mini"], rate: { inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.6 } },
    { ids: ["gpt-4o"], rate: { inputUsdPerMTok: 2.5, outputUsdPerMTok: 10 } },
    { ids: ["gpt-4o-mini"], rate: { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 } },
    { ids: ["o3-mini", "o4-mini"], rate: { inputUsdPerMTok: 1.1, outputUsdPerMTok: 4.4 } },
    {
        ids: ["grok-4.7", "grok-4.6", "grok-4.5"],
        rate: {
            inputUsdPerMTok: 2,
            outputUsdPerMTok: 6,
            rules: [{ contextFrom: LONG_CONTEXT_THRESHOLD, inputUsdPerMTok: 4, outputUsdPerMTok: 12 }],
        },
    },
    {
        // Grok 4.7 Fast is plan-billed in Grok Build, with no public API rate: 2x grok-4.7, 1.5x above 200K.
        ids: ["grok-4.7-build-fast"],
        rate: {
            inputUsdPerMTok: 4,
            outputUsdPerMTok: 12,
            rules: [{ contextFrom: LONG_CONTEXT_THRESHOLD, inputUsdPerMTok: 6, outputUsdPerMTok: 18 }],
        },
    },
    {
        ids: ["grok-4.3"],
        rate: {
            inputUsdPerMTok: 1.25,
            outputUsdPerMTok: 2.5,
            rules: [{ contextFrom: LONG_CONTEXT_THRESHOLD, inputUsdPerMTok: 2.5, outputUsdPerMTok: 5 }],
        },
    },
    { ids: ["grok-4.20", "grok-4.20-multi-agent", "grok-4.20-0309-reasoning"], rate: GROK_4_20 },
    { ids: ["grok-4", "grok-4-0709"], rate: GROK_4 },
    {
        ids: [
            "grok-4-fast",
            "grok-4-fast-reasoning",
            "grok-4-fast-non-reasoning",
            "grok-4-1-fast",
            "grok-4-1-fast-reasoning",
            "grok-4-1-fast-non-reasoning",
            "grok-4.1-fast",
            "grok-4.1-fast-reasoning",
        ],
        rate: GROK_4_FAST,
    },
    { ids: ["grok-code-fast", "grok-code-fast-1"], rate: GROK_CODE_FAST },
];

const MODEL_RATES: ReadonlyMap<string, ModelRate> = new Map(
    RATE_GROUPS.flatMap((group) => group.ids.map((id): [string, ModelRate] => [id, group.rate]))
);

/** Exact model ids this table prices — coverage checks read this, not the rates. */
export function billedModelIds(): string[] {
    return [...MODEL_RATES.keys()];
}

/**
 * Billed ids absent from today's curated catalogs: retired models, undated cli
 * forms, or dot-variant upstream ids still seen in usage.
 */
export function legacyBilledIds(): string[] {
    return [
        "claude-opus-4-20250514",
        "claude-opus-4-1",
        "claude-opus-4-5",
        "claude-sonnet-4-5",
        "claude-haiku-4-5",
        "grok-4.1-fast",
        "grok-4.1-fast-reasoning",
        "grok-4.20-0309-reasoning",
    ];
}

function findRate(upstreamModel: string): ModelRate | undefined {
    const exact = MODEL_RATES.get(upstreamModel);

    if (exact) {
        return exact;
    }

    const base = stripModelVariantSuffix(upstreamModel);
    return base ? MODEL_RATES.get(base) : undefined;
}

export function estimateCostUsd(
    upstreamModel: string,
    usage: { prompt_tokens?: number; completion_tokens?: number },
    at: Date = new Date()
): number | undefined {
    const rate = findRate(upstreamModel);

    if (!rate) {
        return undefined;
    }

    const input = usage.prompt_tokens ?? 0;
    const output = usage.completion_tokens ?? 0;
    const pair = resolvePair(rate, input, at);
    return (input / 1_000_000) * pair.inputUsdPerMTok + (output / 1_000_000) * pair.outputUsdPerMTok;
}

function resolvePair(rate: ModelRate, promptTokens: number, at: Date): RatePair {
    const day = at.toISOString().slice(0, 10);

    for (const rule of rate.rules ?? []) {
        if (rule.from && day < rule.from) {
            continue;
        }

        if (rule.to && day >= rule.to) {
            continue;
        }

        if (rule.contextFrom != null && promptTokens <= rule.contextFrom) {
            continue;
        }

        if (rule.contextTo != null && promptTokens > rule.contextTo) {
            continue;
        }

        return rule;
    }

    return rate;
}
