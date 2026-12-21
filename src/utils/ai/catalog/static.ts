import { GROK_STATIC_CATALOG } from "../grok/models-static";
import { OPENAI_FAMILY_MODELS, OPENAI_SUB_STATIC_CATALOG, type WhamModelRecord } from "../openai/sub-models-static";
import type { Capability } from "../providers/capabilities";
import { withCacheRateDefaults } from "./cache-rates";
import type { CatalogEntry, CatalogSource, ModelFamily, ModelPricing, PricingRule } from "./types";

/**
 * The hand-curated model list, for every provider.
 *
 * Before this file the same facts lived in five places — an Anthropic-only
 * registry, a Grok catalog, a WHAM catalog, an xAI fallback array inside
 * ai-proxy, and `KNOWN_MODELS` in ask, which was two Anthropic generations
 * behind and still shipping to users. Provider-specific operational data
 * (probe status, picker speed hints) deliberately stays with its provider;
 * what lives here is what every consumer needs: id, window, price, capability.
 *
 * `pricing` is the public list price and only present where a committed price
 * exists. Absent pricing means "unknown", never "free". The ai-proxy client
 * ledger keeps its own invoicing table on purpose — do not source rates from
 * here for that path.
 */

const CHAT: ReadonlySet<Capability> = new Set(["chat", "summarize", "translate"]);

/**
 * "grok-4-fast" → "Grok 4 Fast". The display name for providers that ship ids
 * and no marketing names, and the fallback for any id the catalog does not
 * carry — one derivation, so a picker and a pricing table never disagree.
 */
export function formatModelDisplayName(id: string): string {
    return id
        .split("-")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");
}

/** Opus 4.5 and later — Anthropic dropped Opus to $5/$25 at 4.5 and kept it there. */
const OPUS_4_PRICING: ModelPricing = {
    inputPer1M: 5,
    outputPer1M: 25,
    cachedCreatePer1M: 6.25,
    cachedReadPer1M: 0.5,
};

/** Opus 4.1 predates the price drop. */
const OPUS_4_1_PRICING: ModelPricing = {
    inputPer1M: 15,
    outputPer1M: 75,
    cachedCreatePer1M: 18.75,
    cachedReadPer1M: 1.5,
};

const SONNET_4_PRICING: ModelPricing = {
    inputPer1M: 3,
    outputPer1M: 15,
    cachedCreatePer1M: 3.75,
    cachedReadPer1M: 0.3,
};

/**
 * Sonnet 4.5 surcharges long context: its 1M window was a beta bolted onto a 200K model,
 * and requests past 200K bill at double.
 *
 * Its tiers must not be copied onto other models. Anthropic's pricing page says "Claude
 * 4.6 and later models include the full 1M token context window at standard
 * pricing (a 900k-token request is billed at the same per-token rate as a
 * 9k-token request)", and LiteLLM prices them the same way (verified against
 * docs.claude.com/en/docs/about-claude/pricing and the LiteLLM feed on 2026-07-29).
 * The one later exception is Haiku 5.5, whose own page bills every rate at 5x past
 * 100,000 tokens; its band is declared on its entry below, from that page.
 */
const SONNET_4_5_PRICING: ModelPricing = {
    ...SONNET_4_PRICING,
    inputPer1MAbove200k: 6,
    outputPer1MAbove200k: 22.5,
    cachedCreatePer1MAbove200k: 7.5,
    cachedReadPer1MAbove200k: 0.6,
    // 200_001, not 200_000: the band is inclusive and the surcharge applies to
    // requests OVER 200K, so a request of exactly 200K still bills at base.
    rules: [
        {
            ctxFrom: 200_001,
            inputPer1M: 6,
            outputPer1M: 22.5,
            cachedCreatePer1M: 7.5,
            cachedReadPer1M: 0.6,
        },
    ],
};

/**
 * Anthropic bills a one-hour cache write at 2x the input rate (a five-minute write is 1.25x), in
 * every context band and service tier. The static entries carry only the five-minute rate, so the
 * one-hour rate is derived here for provider anthropic alone, from the input rate of the same
 * base or rule. Cross-checked 2026-10-14 against LiteLLM's `cache_creation_input_token_cost_above_1hr`
 * (claude-opus-5 $10, claude-sonnet-4-5 $6, claude-haiku-4-5 $2) and OpenRouter's
 * `input_cache_write_1h` (claude-opus-latest $8, claude-haiku-latest $0.20 and $1 above 100K).
 */
function withAnthropicHourWrites(pricing: ModelPricing): ModelPricing {
    return {
        ...pricing,
        cachedCreate1hPer1M: pricing.cachedCreate1hPer1M ?? pricing.inputPer1M * 2,
        ...(pricing.rules
            ? {
                  rules: pricing.rules.map((rule) =>
                      rule.inputPer1M === undefined || rule.cachedCreate1hPer1M !== undefined
                          ? rule
                          : { ...rule, cachedCreate1hPer1M: rule.inputPer1M * 2 }
                  ),
              }
            : {}),
    };
}

function anthropic(entry: {
    id: string;
    family: ModelFamily;
    displayName: string;
    contextWindow: number;
    thinking: CatalogEntry["thinking"];
    pricing?: ModelPricing;
    aliases?: string[];
    releasedAt?: string;
    flags?: CatalogEntry["flags"];
}): CatalogEntry {
    return {
        ...entry,
        ...(entry.pricing ? { pricing: withAnthropicHourWrites(entry.pricing) } : {}),
        provider: "anthropic",
        capabilities: CHAT,
        // Every Claude model in this list takes client-side tools; the Messages
        // API has priced a tool-use system prompt for each one since Opus 4.
        flags: { tools: true, ...entry.flags },
        source: "static",
    };
}

/**
 * Newest first — this order is the Anthropic subscription catalog order.
 * Verified live against GET api.anthropic.com/v1/models (2026-07-12); refresh
 * via fetchAnthropicSubModels() when Anthropic ships a new family.
 */
const ANTHROPIC_ENTRIES: CatalogEntry[] = [
    anthropic({
        id: "claude-opus-5-6",
        family: "opus",
        displayName: "Claude Opus 5.6",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // Opus 5.5's prices, fast mode included (platform.claude.com/docs/en/models/opus-5-6 and the
        // pricing page, read 2026-12-21).
        pricing: {
            inputPer1M: 4,
            outputPer1M: 20,
            cachedCreatePer1M: 5,
            cachedReadPer1M: 0.2,
            rules: [
                { serviceTier: "fast", inputPer1M: 8, outputPer1M: 40, cachedCreatePer1M: 10, cachedReadPer1M: 0.4 },
            ],
        },
        aliases: ["opus"],
        releasedAt: "2026-12-21",
        flags: { native1m: true, cli: { label: "Opus 5.6 (1M native)" } },
    }),
    anthropic({
        id: "claude-opus-5-5",
        family: "opus",
        displayName: "Claude Opus 5.5",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // Fast mode (Claude API only) bills 2x standard, and the caching multipliers apply on top
        // of the fast input rate: writes 1.25x, reads 0.05x (platform.claude.com pricing page).
        pricing: {
            inputPer1M: 4,
            outputPer1M: 20,
            cachedCreatePer1M: 5,
            cachedReadPer1M: 0.2,
            rules: [
                { serviceTier: "fast", inputPer1M: 8, outputPer1M: 40, cachedCreatePer1M: 10, cachedReadPer1M: 0.4 },
            ],
        },
        releasedAt: "2026-09-22",
        flags: { native1m: true, cli: { label: "Opus 5.5 (1M native)" } },
    }),
    anthropic({
        id: "claude-opus-5",
        family: "opus",
        displayName: "Claude Opus 5",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // Fast mode (research preview) bills 2x standard (platform.claude.com pricing page, 2026-12-21).
        pricing: {
            inputPer1M: 5,
            outputPer1M: 25,
            cachedCreatePer1M: 6.25,
            cachedReadPer1M: 0.5,
            rules: [
                { serviceTier: "fast", inputPer1M: 10, outputPer1M: 50, cachedCreatePer1M: 12.5, cachedReadPer1M: 1 },
            ],
        },
        releasedAt: "2026-07-24",
        flags: { native1m: true, cli: { label: "Opus 5 (1M native)" } },
    }),
    anthropic({
        id: "claude-sonnet-5-6",
        family: "sonnet",
        displayName: "Claude Sonnet 5.6",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // Sonnet 5.5's prices; no fast mode (platform.claude.com/docs/en/models/sonnet-5-6, read 2026-12-21).
        pricing: { inputPer1M: 2, outputPer1M: 10, cachedCreatePer1M: 2.5, cachedReadPer1M: 0.1 },
        aliases: ["sonnet"],
        releasedAt: "2026-12-21",
        flags: { native1m: true, cli: { label: "Sonnet 5.6 (1M native)" } },
    }),
    anthropic({
        id: "claude-sonnet-5-5",
        family: "sonnet",
        displayName: "Claude Sonnet 5.5",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // Sonnet 5's $2/$10 carried over (platform.claude.com/docs/en/models/sonnet-5-5, 2026-09-28).
        // Cache reads halved to $0.10 on 2026-10-07, with the Haiku 5.5 launch (anthropic.com/claude-haiku-5-5).
        pricing: {
            inputPer1M: 2,
            outputPer1M: 10,
            cachedCreatePer1M: 2.5,
            cachedReadPer1M: 0.1,
            rules: [{ to: "2026-10-06", cachedReadPer1M: 0.2 }],
        },
        releasedAt: "2026-09-28",
        flags: { native1m: true, cli: { label: "Sonnet 5.5 (1M native)" } },
    }),
    anthropic({
        id: "claude-sonnet-5",
        family: "sonnet",
        displayName: "Claude Sonnet 5",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // The introductory $2/$10 became permanent on 2026-08-10, and the $3/$15 once set for
        // 2026-09-01 no longer applies (anthropic.com/news/claude-sonnet-5, edit of 2026-08-10).
        // Cache rates follow from $2: writes 1.25x, reads 0.1x (platform.claude.com pricing page).
        pricing: {
            inputPer1M: 2,
            outputPer1M: 10,
            cachedCreatePer1M: 2.5,
            cachedReadPer1M: 0.2,
        },
        // 1M is the base window, so there is no 200K mode to suffix back up.
        flags: { native1m: true, cli: { label: "Sonnet 5 (1M native)" } },
    }),
    anthropic({
        id: "claude-fable-5-2",
        family: "fable",
        displayName: "Claude Fable 5.2",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // $8/$40, down from Fable 5.1's $10/$50; cache writes 1.25x and reads 0.025x of input, as on 5.1.
        // Fast mode, new on Fable with 5.2, bills $16/$80 (platform.claude.com/docs/en/models/fable-5-2, 2026-11-10).
        pricing: {
            inputPer1M: 8,
            outputPer1M: 40,
            cachedCreatePer1M: 10,
            cachedReadPer1M: 0.2,
            rules: [
                { serviceTier: "fast", inputPer1M: 16, outputPer1M: 80, cachedCreatePer1M: 20, cachedReadPer1M: 0.4 },
            ],
        },
        aliases: ["fable"],
        releasedAt: "2026-11-09",
        flags: { native1m: true, cli: { label: "Fable 5.2 (1M native)" } },
    }),
    anthropic({
        id: "claude-fable-5-1",
        family: "fable",
        displayName: "Claude Fable 5.1",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // Fable 5.1 cut cache reads to a quarter of Fable 5's $1 (platform.claude.com, 2026-09-23).
        pricing: { inputPer1M: 10, outputPer1M: 50, cachedCreatePer1M: 12.5, cachedReadPer1M: 0.25 },
        flags: { native1m: true, cli: { label: "Fable 5.1 (1M native)" } },
    }),
    anthropic({
        id: "claude-fable-5",
        family: "fable",
        displayName: "Claude Fable 5",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: { inputPer1M: 10, outputPer1M: 50, cachedCreatePer1M: 12.5, cachedReadPer1M: 1 },
        flags: { native1m: true, cli: { label: "Fable 5 (1M native)" } },
    }),
    // Mythos is served only to approved organisations; any other account gets an API error for these ids. Each version
    // has the prices of the Fable of the same number (platform.claude.com/docs/en/about-claude/pricing, 2026-12-21).
    anthropic({
        id: "claude-mythos-5-2",
        family: "mythos",
        displayName: "Claude Mythos 5.2",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: {
            inputPer1M: 8,
            outputPer1M: 40,
            cachedCreatePer1M: 10,
            cachedReadPer1M: 0.2,
            rules: [
                { serviceTier: "fast", inputPer1M: 16, outputPer1M: 80, cachedCreatePer1M: 20, cachedReadPer1M: 0.4 },
            ],
        },
        aliases: ["mythos"],
        flags: { native1m: true, cli: { label: "Mythos 5.2 (approved accounts only)" } },
    }),
    anthropic({
        id: "claude-mythos-5-1",
        family: "mythos",
        displayName: "Claude Mythos 5.1",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: { inputPer1M: 10, outputPer1M: 50, cachedCreatePer1M: 12.5, cachedReadPer1M: 0.25 },
        flags: { native1m: true, cli: { label: "Mythos 5.1 (approved accounts only)" } },
    }),
    anthropic({
        id: "claude-mythos-5",
        family: "mythos",
        displayName: "Claude Mythos 5",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: { inputPer1M: 10, outputPer1M: 50, cachedCreatePer1M: 12.5, cachedReadPer1M: 1 },
        flags: { native1m: true, cli: { label: "Mythos 5 (approved accounts only)" } },
    }),
    anthropic({
        id: "claude-opus-4-8",
        family: "opus",
        displayName: "Claude Opus 4.8",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: OPUS_4_PRICING,
        flags: { supports1m: true, cli: { label: "Opus 4.8" } },
    }),
    anthropic({
        id: "claude-opus-4-7",
        family: "opus",
        displayName: "Claude Opus 4.7",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: OPUS_4_PRICING,
        flags: { supports1m: true, cli: { label: "Opus 4.7" } },
    }),
    anthropic({
        id: "claude-sonnet-4-6",
        family: "sonnet",
        displayName: "Claude Sonnet 4.6",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: SONNET_4_PRICING,
        flags: { supports1m: true, cli: { label: "Sonnet 4.6" } },
    }),
    anthropic({
        id: "claude-opus-4-6",
        family: "opus",
        displayName: "Claude Opus 4.6",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        pricing: OPUS_4_PRICING,
        flags: { supports1m: true, cli: { label: "Opus 4.6" } },
    }),
    anthropic({
        id: "claude-opus-4-5-20251101",
        family: "opus",
        displayName: "Claude Opus 4.5",
        contextWindow: 200_000,
        thinking: "reasoning",
        pricing: OPUS_4_PRICING,
        flags: { cli: { id: "claude-opus-4-5", label: "Opus 4.5" } },
    }),
    anthropic({
        id: "claude-haiku-5-5",
        family: "haiku",
        displayName: "Claude Haiku 5.5",
        contextWindow: 1_000_000,
        thinking: "reasoning",
        // platform.claude.com/docs/en/models/haiku-5-5 (2026-10-07): every rate is 5x for a prompt over
        // 100,000 tokens, applied to the whole request.
        pricing: {
            inputPer1M: 0.1,
            outputPer1M: 0.5,
            cachedCreatePer1M: 0.125,
            cachedReadPer1M: 0.01,
            rules: [
                {
                    ctxFrom: 100_001,
                    inputPer1M: 0.5,
                    outputPer1M: 2.5,
                    cachedCreatePer1M: 0.625,
                    cachedReadPer1M: 0.05,
                },
            ],
        },
        aliases: ["haiku"],
        releasedAt: "2026-10-07",
        flags: { native1m: true, cli: { label: "Haiku 5.5 (1M native)" } },
    }),
    anthropic({
        id: "claude-haiku-4-5-20251001",
        family: "haiku",
        displayName: "Claude Haiku 4.5",
        contextWindow: 200_000,
        thinking: "none",
        pricing: { inputPer1M: 1, outputPer1M: 5, cachedCreatePer1M: 1.25, cachedReadPer1M: 0.1 },
        flags: { cli: { id: "claude-haiku-4-5", label: "Haiku 4.5" } },
    }),
    anthropic({
        id: "claude-3-5-haiku",
        family: "haiku",
        displayName: "Claude 3.5 Haiku",
        contextWindow: 200_000,
        thinking: "none",
        pricing: { inputPer1M: 0.8, outputPer1M: 4, cachedCreatePer1M: 1.0, cachedReadPer1M: 0.08 },
        // Retired from the pickers, kept for id resolution: `tools ai-spend`
        // still prices historical Claude Code transcripts that name it, and
        // those rates used to be a literal table in `ai-spend/lib/pricing.ts`.
        flags: { hidden: true },
    }),
    anthropic({
        id: "claude-sonnet-4-5-20250929",
        family: "sonnet",
        displayName: "Claude Sonnet 4.5",
        contextWindow: 200_000,
        thinking: "reasoning",
        pricing: SONNET_4_5_PRICING,
        flags: { cli: { id: "claude-sonnet-4-5", label: "Sonnet 4.5" } },
    }),
    anthropic({
        id: "claude-opus-4-1-20250805",
        family: "opus",
        displayName: "Claude Opus 4.1",
        contextWindow: 200_000,
        thinking: "reasoning",
        pricing: OPUS_4_1_PRICING,
    }),
];

/**
 * xAI's chat models, id + window only. Speed hints, probe status and picker
 * curation stay in `grok/models.ts`: those describe how the proxy operates a
 * model, not what the model is.
 *
 * 131_072 is xAI's default window; entries deviating from it say so. Verified
 * against xAI docs / LiteLLM 2026-07.
 */
const XAI_WINDOWS: Record<string, number> = {
    "grok-4.7": 500_000,
    "grok-4.7-build-fast": 256_000,
    "grok-4.6": 500_000,
    "grok-4.5": 500_000,
    "grok-4.3": 1_000_000,
    "grok-4-fast": 2_000_000,
    "grok-4-fast-reasoning": 2_000_000,
    "grok-4-fast-non-reasoning": 2_000_000,
    "grok-4.20-0309-reasoning": 1_000_000,
    "grok-4.20-0309-non-reasoning": 1_000_000,
    "grok-4.20-multi-agent-0309": 1_000_000,
    "grok-build-0.1": 256_000,
};

const XAI_DEFAULT_WINDOW = 131_072;

const XAI_VISION_MODELS = new Set(["grok-4.7", "grok-4.6", "grok-4.5", "grok-4.3"]);

/** id → thinking mode; anything unlisted reasons optionally. */
const XAI_THINKING: Record<string, CatalogEntry["thinking"]> = {
    "grok-build": "reasoning",
    "grok-4.7-build-fast": "reasoning",
    "grok-composer-2.5-fast": "reasoning",
    "grok-build-0.1": "reasoning",
    "grok-code-fast": "none",
    "grok-code-fast-1": "none",
    "grok-code-fast-1-0825": "none",
    "grok-3-mini": "none",
    "grok-3-fast": "none",
    "grok-3-fast-latest": "none",
    "grok-3-mini-fast": "none",
    "grok-3-mini-fast-latest": "none",
    "grok-4-fast": "none",
    "grok-4-fast-reasoning": "reasoning",
    "grok-4-fast-non-reasoning": "none",
    "grok-4-1-fast": "none",
    "grok-4-1-fast-reasoning": "reasoning",
    "grok-4-1-fast-non-reasoning": "none",
    "grok-4.20-0309-reasoning": "reasoning",
    "grok-4.20-0309-non-reasoning": "none",
};

/**
 * Derived, never copied. `GROK_STATIC_CATALOG` is the authoritative xAI list
 * (its records carry probe status, speed and visibility that this generic view
 * has no field for), so a hand-maintained duplicate here goes stale the first
 * time a model is added there and nothing catches it.
 */
const XAI_IDS = GROK_STATIC_CATALOG.map((model) => model.id);

/**
 * One xAI list price: the short-context rates, the long-context rates that bill the WHOLE request
 * once its prompt reaches `longFrom`, and priority processing at 2x either band (billed only when
 * the response says `service_tier: priority`; the page offers it on the API models, not on the
 * plan-only Fast). The US regional endpoint's 1.1x is not modelled: nothing records which endpoint
 * served a call.
 */
function xaiPricing(options: {
    input: number;
    cached: number;
    output: number;
    long: { input: number; cached: number; output: number };
    longFrom?: number;
    priority?: boolean;
}): ModelPricing {
    const { input, cached, output, long, longFrom = 200_000, priority = true } = options;
    // xAI lists no cache-write price: a token written to the cache bills as plain input.
    const rates = (scale: number, band: { input: number; cached: number; output: number }) => ({
        inputPer1M: band.input * scale,
        outputPer1M: band.output * scale,
        cachedReadPer1M: band.cached * scale,
        cachedCreatePer1M: band.input * scale,
    });
    const short = { input, cached, output };
    const longRule: PricingRule = { ctxFrom: longFrom, ...rates(1, long) };

    return {
        ...rates(1, short),
        rules: priority
            ? [
                  longRule,
                  { serviceTier: "priority", ...rates(2, short) },
                  { serviceTier: "priority", ctxFrom: longFrom, ...rates(2, long) },
              ]
            : [longRule],
    };
}

const GROK_4_6_PRICING = xaiPricing({ input: 2, cached: 0.5, output: 6, long: { input: 4, cached: 1, output: 12 } });
const GROK_4_3_PRICING = xaiPricing({
    input: 1.25,
    cached: 0.2,
    output: 2.5,
    long: { input: 2.5, cached: 0.4, output: 5 },
});

/**
 * xAI list prices, from docs.x.ai/developers/pricing (read 2026-10-14). The standard models bill
 * their long-context rates "once its prompt reaches the model's long context threshold" of 200k,
 * so the band starts AT 200_000.
 *
 * Grok 4.7 Fast runs only in Grok Build and Cursor and is billed through the plan, so its entry is
 * the API-equivalent rate the same page lists for it: $4 / $1 cached / $12, and $6 / $1.50 / $18
 * once "a request's prompt exceeds 200k tokens". That section says EXCEEDS, unlike the
 * standard table, so its band starts at 200_001.
 */
const XAI_PRICING: Record<string, ModelPricing> = {
    "grok-4.7": GROK_4_6_PRICING,
    "grok-4.6": GROK_4_6_PRICING,
    "grok-4.5": xaiPricing({ input: 2, cached: 0.3, output: 6, long: { input: 4, cached: 0.6, output: 12 } }),
    "grok-build-0.1": xaiPricing({ input: 1, cached: 0.2, output: 2, long: { input: 2, cached: 0.4, output: 4 } }),
    "grok-4.3": GROK_4_3_PRICING,
    "grok-4.20-0309-reasoning": GROK_4_3_PRICING,
    "grok-4.20-0309-non-reasoning": GROK_4_3_PRICING,
    "grok-4.20-multi-agent-0309": GROK_4_3_PRICING,
    "grok-4.7-build-fast": xaiPricing({
        input: 4,
        cached: 1,
        output: 12,
        long: { input: 6, cached: 1.5, output: 18 },
        longFrom: 200_001,
        priority: false,
    }),
};

const XAI_ENTRIES: CatalogEntry[] = XAI_IDS.map((id) => ({
    id,
    provider: "xai",
    displayName: formatModelDisplayName(id),
    contextWindow: XAI_WINDOWS[id] ?? XAI_DEFAULT_WINDOW,
    capabilities: CHAT,
    thinking: XAI_THINKING[id] ?? "optional",
    ...(XAI_VISION_MODELS.has(id) ? { inputModalities: ["text", "image"] } : {}),
    ...(XAI_PRICING[id] ? { pricing: XAI_PRICING[id] } : {}),
    // Both xAI paths the proxy serves advertise tool support unconditionally
    // (`supportsTools: true` in ai-proxy's xai and grok meta builders).
    flags: { tools: true },
    source: "static" as const,
}));

function openAiAliases(id: string): string[] | undefined {
    const aliases = Object.entries(OPENAI_FAMILY_MODELS)
        .filter(([, slug]) => slug === id)
        .map(([name]) => name);
    return aliases.length ? aliases : undefined;
}

/**
 * Derived from `OPENAI_SUB_STATIC_CATALOG`, which is the authoritative WHAM list
 * (its records also carry visibility and modality fields this generic view has
 * no home for). Copying the seven ids here meant a refresh via
 * `fetchWhamModels()` updated one list and silently left this one behind.
 *
 * The openai-sub plugin's live model list maps its WHAM records through the same
 * function, so the picker's live list and the catalog cannot describe one model twice.
 */
export function openAiSubCatalogEntry(record: WhamModelRecord, source: CatalogSource = "static"): CatalogEntry {
    return {
        id: record.slug,
        aliases: openAiAliases(record.slug),
        inputModalities: record.inputModalities,
        displayName: record.displayName,
        contextWindow: record.contextWindow,
        provider: "openai-sub",
        capabilities: CHAT,
        // ai-proxy advertises every WHAM record with `supportsTools: true`.
        flags: { tools: true },
        source,
    };
}

const OPENAI_SUB_ENTRIES: CatalogEntry[] = OPENAI_SUB_STATIC_CATALOG.map((record) => openAiSubCatalogEntry(record));

/**
 * The API-key providers whose model facts used to live in ask's `KNOWN_MODELS`.
 *
 * Ids, context windows and rates are verified against the LiteLLM feed
 * (2026-07-29) — the source this spec names — and the list is refreshed to the
 * generation each vendor actually serves today: the old copy still offered
 * Gemini 1.5 and Llama 3.1 405B, both long retired. Each provider's own live
 * endpoint remains the catalog of record; this is the offline floor.
 *
 * Non-chat surfaces (codex, -pro, realtime, audio, tts, transcribe, search,
 * embeddings) stay out on purpose — ask filters them from the live lists too.
 */
interface ApiModelSeed {
    id: string;
    displayName: string;
    contextWindow: number;
    pricing: ModelPricing;
    thinking: CatalogEntry["thinking"];
    aliases?: string[];
    releasedAt?: string;
    maxOutput?: number;
    inputModalities?: string[];
    /** Absent means text-only unless inputModalities is set. */
    vision?: boolean;
}

function apiEntries(provider: string, seeds: ApiModelSeed[], flags?: CatalogEntry["flags"]): CatalogEntry[] {
    return seeds.map(({ vision, ...seed }) => ({
        ...seed,
        provider,
        capabilities: CHAT,
        ...(vision ? { inputModalities: ["text", "image"] } : {}),
        ...(flags ? { flags } : {}),
        source: "static" as const,
    }));
}

/** Tool support matches what `KNOWN_MODELS` claimed for these two providers. */
const TOOL_CAPABLE = { tools: true };

// OpenAI pricing and model pages, verified 2026-12-16: https://developers.openai.com/api/docs/pricing
// Reprice the whole prompt above 272K, including cache tokens. GPT-5.4 and 5.5 fall back to
// Standard on long Fast requests and bill a cache write as ordinary input.
function openAiPricing(options: {
    input: number;
    output: number;
    cached: number;
    /** GPT-5.4 and 5.5 have standard processing above 272K even when Fast was requested. */
    shortFastMultiplier?: number;
    writeAtInputRate?: boolean;
    ultrafast?: "standard" | "promotional";
    promo?: { from: string; to: string; input: number; output: number; cached: number };
}): ModelPricing {
    const rules: PricingRule[] = [];
    const rates = (multiplier: number, long: boolean) => {
        const input = options.input * multiplier * (long ? 2 : 1);
        return {
            inputPer1M: input,
            outputPer1M: options.output * multiplier * (long ? 1.5 : 1),
            // Scale in mills so the 3× rate for $0.10 is exactly $0.30.
            cachedReadPer1M: (options.cached * 1000 * multiplier * (long ? 2 : 1)) / 1000,
            cachedCreatePer1M: options.writeAtInputRate ? input : input * 1.25,
        };
    };
    const long = { ctxFrom: 272_001 };

    if (options.shortFastMultiplier) {
        rules.push({ serviceTier: "priority", ...rates(options.shortFastMultiplier, false) });
    }

    rules.push({ ...long, ...rates(1, true) });
    const addTier = (tier: { serviceTier: string; from?: string }, multiplier: number) => {
        rules.push({ ...tier, ...rates(multiplier, false) }, { ...tier, ...long, ...rates(multiplier, true) });
    };

    for (const serviceTier of ["batch", "flex"]) {
        addTier({ serviceTier }, 0.5);
    }

    if (!options.shortFastMultiplier) {
        addTier({ serviceTier: "priority" }, 2);
    }

    if (options.ultrafast) {
        const tier = { serviceTier: "ultrafast" };
        if (options.ultrafast === "promotional") {
            addTier(tier, 3);
            // March 1 at midnight Pacific, before daylight saving time begins.
            addTier({ ...tier, from: "2027-03-01T08:00:00.000Z" }, 6);
        } else {
            addTier(tier, 6);
        }
    }

    if (options.promo) {
        const { from, to, ...discount } = options.promo;
        const { promo: _promo, ...parent } = options;
        // Keep the parent's Fast, ultrafast and cache-write options; replace only the three rates.
        const { rules: tiers, ...standard } = openAiPricing({ ...parent, ...discount });
        rules.push({ from, to, ...standard }, ...(tiers ?? []).map((rule) => ({ from, to, ...rule })));
    }

    return { ...rates(1, false), rules };
}

/**
 * GPT-5.5 Pro and 5.4 Pro: no cached-input discount and no Fast tier, 2x input and 1.5x output above 272K, half price
 * on Batch and Flex (developers.openai.com/api/docs/pricing, 2026-12-21).
 */
const GPT_5_PRO_PRICING: ModelPricing = {
    inputPer1M: 30,
    outputPer1M: 180,
    cachedReadPer1M: 30,
    rules: [
        { ctxFrom: 272_001, inputPer1M: 60, outputPer1M: 270, cachedReadPer1M: 60 },
        ...["batch", "flex"].flatMap((serviceTier) => [
            { serviceTier, inputPer1M: 15, outputPer1M: 90, cachedReadPer1M: 15 },
            { serviceTier, ctxFrom: 272_001, inputPer1M: 30, outputPer1M: 135, cachedReadPer1M: 30 },
        ]),
    ],
};

const OPENAI_ENTRIES: CatalogEntry[] = apiEntries(
    "openai",
    [
        {
            // https://developers.openai.com/api/docs/models/gpt-6.3-astra (2026-12-16)
            id: OPENAI_FAMILY_MODELS.astra,
            aliases: openAiAliases(OPENAI_FAMILY_MODELS.astra),
            displayName: "GPT-6.3 Astra",
            releasedAt: "2026-12-11",
            contextWindow: 1_050_000,
            maxOutput: 128_000,
            thinking: "reasoning",
            inputModalities: ["text", "image", "audio"],
            pricing: openAiPricing({ input: 8, output: 40, cached: 0.4 }),
        },
        {
            id: "gpt-6.2-astra",
            displayName: "GPT-6.2 Astra",
            releasedAt: "2026-11-17",
            contextWindow: 1_050_000,
            maxOutput: 128_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 8, output: 40, cached: 0.4, ultrafast: "promotional" }),
            vision: true,
        },
        {
            id: OPENAI_FAMILY_MODELS.sol,
            aliases: openAiAliases(OPENAI_FAMILY_MODELS.sol),
            displayName: "GPT-6.2 Sol",
            releasedAt: "2026-11-17",
            contextWindow: 1_050_000,
            maxOutput: 128_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 2, output: 10, cached: 0.1, ultrafast: "promotional" }),
            vision: true,
        },
        {
            id: "gpt-6-astra",
            displayName: "GPT-6 Astra",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 10, output: 50, cached: 1, ultrafast: "standard" }),
            vision: true,
        },
        {
            id: "gpt-6.1-terra",
            displayName: "GPT-6.1 Terra",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 1, output: 5, cached: 0.05 }),
            vision: true,
        },
        {
            id: "gpt-6.1-sol",
            displayName: "GPT-6.1 Sol",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 2, output: 10, cached: 0.1, ultrafast: "standard" }),
            vision: true,
        },
        {
            id: "gpt-6-sol",
            displayName: "GPT-6 Sol",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 2, output: 10, cached: 0.2 }),
            vision: true,
        },
        {
            id: "gpt-6-luna",
            displayName: "GPT-6 Luna",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 0.1, output: 0.5, cached: 0.01 }),
            vision: true,
        },
        {
            id: "gpt-5.6-sol",
            displayName: "GPT-5.6 Sol",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({
                input: 5,
                output: 30,
                cached: 0.5,
                // OpenAI's Aug 21 promotion ended when regular rates resumed on Nov 30.
                promo: { from: "2026-08-21", to: "2026-11-29", input: 4, output: 20, cached: 0.4 },
            }),
            vision: true,
        },
        {
            id: "gpt-5.6-terra",
            displayName: "GPT-5.6 Terra",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 2, output: 12, cached: 0.2 }),
            vision: true,
        },
        {
            id: "gpt-5.6-luna",
            displayName: "GPT-5.6 Luna",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({ input: 0.2, output: 1.2, cached: 0.02 }),
            vision: true,
        },
        {
            id: "gpt-5.6",
            displayName: "GPT-5.6",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 5, outputPer1M: 30, cachedReadPer1M: 0.5, cachedCreatePer1M: 6.25 },
            vision: true,
        },
        {
            id: "gpt-5.5",
            displayName: "GPT-5.5",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({
                input: 5,
                output: 30,
                cached: 0.5,
                writeAtInputRate: true,
                shortFastMultiplier: 2.5,
            }),
            vision: true,
        },
        {
            id: "gpt-5.5-pro",
            displayName: "GPT-5.5 Pro",
            contextWindow: 1_050_000,
            maxOutput: 128_000,
            thinking: "reasoning",
            pricing: GPT_5_PRO_PRICING,
            vision: true,
        },
        {
            id: "gpt-5.4-pro",
            displayName: "GPT-5.4 Pro",
            contextWindow: 1_050_000,
            maxOutput: 128_000,
            thinking: "reasoning",
            pricing: GPT_5_PRO_PRICING,
            vision: true,
        },
        {
            // The Instant model behind ChatGPT, a moving id (developers.openai.com/api/docs/models/chat-latest).
            id: "chat-latest",
            displayName: "ChatGPT Latest",
            contextWindow: 400_000,
            maxOutput: 128_000,
            thinking: "none",
            pricing: { inputPer1M: 5, outputPer1M: 30, cachedReadPer1M: 0.5 },
            vision: true,
        },
        {
            // Deprecated: OpenAI shuts it down on 2027-04-01 and names gpt-6.2-sol as its replacement.
            id: "gpt-5.3-codex",
            displayName: "GPT-5.3 Codex",
            contextWindow: 400_000,
            maxOutput: 128_000,
            thinking: "reasoning",
            pricing: {
                inputPer1M: 1.75,
                outputPer1M: 14,
                cachedReadPer1M: 0.175,
                rules: [{ serviceTier: "priority", inputPer1M: 3.5, outputPer1M: 28, cachedReadPer1M: 0.35 }],
            },
            vision: true,
        },
        {
            id: "gpt-5.2-pro",
            displayName: "GPT-5.2 Pro",
            contextWindow: 400_000,
            maxOutput: 128_000,
            thinking: "reasoning",
            pricing: {
                inputPer1M: 21,
                outputPer1M: 168,
                cachedReadPer1M: 21,
                rules: [{ serviceTier: "batch", inputPer1M: 10.5, outputPer1M: 84, cachedReadPer1M: 10.5 }],
            },
            vision: true,
        },
        {
            id: "gpt-5.4",
            displayName: "GPT-5.4",
            contextWindow: 1_050_000,
            thinking: "reasoning",
            pricing: openAiPricing({
                input: 2.5,
                output: 15,
                cached: 0.25,
                writeAtInputRate: true,
                shortFastMultiplier: 2,
            }),
            vision: true,
        },
        {
            id: "gpt-5.4-mini",
            displayName: "GPT-5.4 Mini",
            contextWindow: 400_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 0.75, outputPer1M: 4.5, cachedReadPer1M: 0.075 },
            vision: true,
        },
        {
            id: "gpt-5.4-nano",
            displayName: "GPT-5.4 Nano",
            contextWindow: 400_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 0.2, outputPer1M: 1.25, cachedReadPer1M: 0.02 },
            vision: true,
        },
        {
            id: "gpt-5.2",
            displayName: "GPT-5.2",
            contextWindow: 400_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 1.75, outputPer1M: 14, cachedReadPer1M: 0.175 },
            vision: true,
        },
        {
            id: "gpt-5.1",
            displayName: "GPT-5.1",
            contextWindow: 400_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 1.25, outputPer1M: 10, cachedReadPer1M: 0.125 },
            vision: true,
        },
        {
            id: "gpt-5",
            displayName: "GPT-5",
            contextWindow: 400_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 1.25, outputPer1M: 10, cachedReadPer1M: 0.125 },
            vision: true,
        },
        {
            id: "gpt-5-mini",
            displayName: "GPT-5 Mini",
            contextWindow: 400_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 0.25, outputPer1M: 2, cachedReadPer1M: 0.025 },
            vision: true,
        },
        {
            id: "gpt-5-nano",
            displayName: "GPT-5 Nano",
            contextWindow: 400_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 0.05, outputPer1M: 0.4, cachedReadPer1M: 0.005 },
            vision: true,
        },
        {
            id: "gpt-4.1",
            displayName: "GPT-4.1",
            contextWindow: 1_047_576,
            thinking: "none",
            pricing: { inputPer1M: 2, outputPer1M: 8, cachedReadPer1M: 0.5 },
            vision: true,
        },
        {
            id: "gpt-4.1-mini",
            displayName: "GPT-4.1 Mini",
            contextWindow: 1_047_576,
            thinking: "none",
            pricing: { inputPer1M: 0.4, outputPer1M: 1.6, cachedReadPer1M: 0.1 },
            vision: true,
        },
        {
            id: "gpt-4o",
            displayName: "GPT-4o",
            contextWindow: 128_000,
            thinking: "none",
            pricing: { inputPer1M: 2.5, outputPer1M: 10, cachedReadPer1M: 1.25 },
            vision: true,
        },
        {
            id: "gpt-4o-mini",
            displayName: "GPT-4o Mini",
            contextWindow: 128_000,
            thinking: "none",
            pricing: { inputPer1M: 0.15, outputPer1M: 0.6, cachedReadPer1M: 0.075 },
            vision: true,
        },
        // o-series: reasoning, text-only — the vision claim KNOWN_MODELS made for
        // the gpt families was never made for these.
        {
            id: "o3",
            displayName: "o3",
            contextWindow: 200_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 2, outputPer1M: 8, cachedReadPer1M: 0.5 },
        },
        {
            id: "o4-mini",
            displayName: "o4 Mini",
            contextWindow: 200_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 1.1, outputPer1M: 4.4, cachedReadPer1M: 0.275 },
        },
        {
            id: "o3-mini",
            displayName: "o3 Mini",
            contextWindow: 200_000,
            thinking: "reasoning",
            pricing: { inputPer1M: 1.1, outputPer1M: 4.4, cachedReadPer1M: 0.55 },
        },
    ],
    TOOL_CAPABLE
);

/**
 * Gemini 3.8 Flash and 3.6 Flash share one price sheet: a launch price through 2026-12-31, the list price after it,
 * and a Priority tier at 1.8x of each (ai.google.dev/gemini-api/docs/pricing, 2026-11-10). The list price is the
 * base, so a call without a date is never given the launch discount.
 */
const GEMINI_FLASH_LIST = { inputPer1M: 1.5, outputPer1M: 7.5, cachedReadPer1M: 0.15 };
const GEMINI_FLASH_LAUNCH = { inputPer1M: 0.75, outputPer1M: 3.75, cachedReadPer1M: 0.075 };
const GEMINI_FLASH_PRIORITY = { inputPer1M: 2.7, outputPer1M: 13.5, cachedReadPer1M: 0.27 };
const GEMINI_FLASH_PRIORITY_LAUNCH = { inputPer1M: 1.35, outputPer1M: 6.75, cachedReadPer1M: 0.135 };
const GEMINI_FLASH_LAUNCH_ENDS = "2026-12-31";
const GEMINI_FLASH_PRICING: ModelPricing = {
    ...GEMINI_FLASH_LIST,
    rules: [
        { to: GEMINI_FLASH_LAUNCH_ENDS, ...GEMINI_FLASH_LAUNCH },
        { serviceTier: "priority", ...GEMINI_FLASH_PRIORITY },
        { serviceTier: "priority", to: GEMINI_FLASH_LAUNCH_ENDS, ...GEMINI_FLASH_PRIORITY_LAUNCH },
    ],
};

interface GeminiRates {
    inputPer1M: number;
    outputPer1M: number;
    cachedReadPer1M: number;
}

/**
 * Gemini 4: caching is implicit and its writes are free until 2027-01-12, then they bill 1.25x the input rate of the
 * request's tier (ai.google.dev/gemini-api/docs/pricing, 2026-12-21).
 */
function gemini4Pricing(standard: GeminiRates, priority: GeminiRates): ModelPricing {
    const from = "2027-01-12";
    return {
        ...standard,
        rules: [
            { from, cachedCreatePer1M: standard.inputPer1M * 1.25 },
            { serviceTier: "priority", ...priority },
            { serviceTier: "priority", from, cachedCreatePer1M: priority.inputPer1M * 1.25 },
        ],
    };
}

const GEMINI_CARBON_PRICING = gemini4Pricing(
    { inputPer1M: 4, outputPer1M: 20, cachedReadPer1M: 0.2 },
    { inputPer1M: 7.2, outputPer1M: 36, cachedReadPer1M: 0.36 }
);
/** Gemini Helium and Gemini Hydrogen share one price sheet. */
const GEMINI_HELIUM_PRICING = gemini4Pricing(
    { inputPer1M: 1.5, outputPer1M: 7.5, cachedReadPer1M: 0.075 },
    { inputPer1M: 2.7, outputPer1M: 13.5, cachedReadPer1M: 0.135 }
);

/** Ids are the bare Gemini API names; LiteLLM keys them behind a `gemini/` route prefix. */
const GOOGLE_ENTRIES: CatalogEntry[] = apiEntries(
    "google",
    [
        {
            id: "gemini-4-carbon",
            displayName: "Gemini 4 Carbon",
            contextWindow: 1_048_576,
            thinking: "reasoning",
            pricing: GEMINI_CARBON_PRICING,
            releasedAt: "2026-11-10",
            vision: true,
        },
        {
            id: "gemini-4-neon",
            displayName: "Gemini 4 Neon",
            contextWindow: 1_048_576,
            thinking: "reasoning",
            pricing: gemini4Pricing(
                { inputPer1M: 3, outputPer1M: 15, cachedReadPer1M: 0.15 },
                { inputPer1M: 5.4, outputPer1M: 27, cachedReadPer1M: 0.27 }
            ),
            releasedAt: "2026-11-18",
            vision: true,
        },
        {
            // Google's id has no version number.
            id: "gemini-helium",
            displayName: "Gemini Helium",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: GEMINI_HELIUM_PRICING,
            releasedAt: "2026-12-18",
            vision: true,
        },
        {
            id: "gemini-4-hydrogen",
            displayName: "Gemini 4 Hydrogen",
            contextWindow: 1_048_576,
            thinking: "reasoning",
            pricing: GEMINI_HELIUM_PRICING,
            releasedAt: "2026-11-12",
            vision: true,
        },
        // Since 2026-12-15 Google routes Argon to Carbon, at the same rates. Its launch price ended on 2026-11-30;
        // the `to` rules keep that price for usage booked before.
        {
            id: "gemini-4-argon",
            displayName: "Gemini 4 Argon",
            contextWindow: 1_048_576,
            thinking: "reasoning",
            pricing: {
                ...GEMINI_CARBON_PRICING,
                rules: [
                    { to: "2026-11-30", inputPer1M: 2, outputPer1M: 10, cachedReadPer1M: 0.1 },
                    ...(GEMINI_CARBON_PRICING.rules ?? []),
                    {
                        serviceTier: "priority",
                        to: "2026-11-30",
                        inputPer1M: 3.6,
                        outputPer1M: 18,
                        cachedReadPer1M: 0.18,
                    },
                ],
            },
            vision: true,
        },
        {
            id: "gemini-3.8-flash",
            displayName: "Gemini 3.8 Flash",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: GEMINI_FLASH_PRICING,
            vision: true,
        },
        // Google routes 3.7 Flash to 3.8 Flash.
        {
            id: "gemini-3.7-flash",
            displayName: "Gemini 3.7 Flash",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: GEMINI_FLASH_PRICING,
            vision: true,
        },
        {
            id: "gemini-3.6-flash",
            displayName: "Gemini 3.6 Flash",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: GEMINI_FLASH_PRICING,
            vision: true,
        },
        {
            id: "gemini-3.5-flash-lite",
            displayName: "Gemini 3.5 Flash Lite",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: {
                inputPer1M: 0.3,
                outputPer1M: 2.5,
                cachedReadPer1M: 0.03,
                rules: [{ serviceTier: "priority", inputPer1M: 0.54, outputPer1M: 4.5, cachedReadPer1M: 0.05 }],
            },
            vision: true,
        },
        // Off Google's pricing page since 3.6 Flash; the endpoint stays and serves 3.6 Flash.
        {
            id: "gemini-3.5-flash",
            displayName: "Gemini 3.5 Flash",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: { inputPer1M: 1.5, outputPer1M: 9, cachedReadPer1M: 0.15 },
            vision: true,
        },
        {
            id: "gemini-3.1-pro-preview",
            displayName: "Gemini 3.1 Pro (preview)",
            contextWindow: 1_048_576,
            thinking: "reasoning",
            // The whole request bills at the higher band once the prompt passes 200K tokens.
            pricing: {
                inputPer1M: 2,
                outputPer1M: 12,
                cachedReadPer1M: 0.2,
                rules: [
                    { ctxFrom: 200_001, inputPer1M: 4, outputPer1M: 18, cachedReadPer1M: 0.4 },
                    { serviceTier: "priority", inputPer1M: 3.6, outputPer1M: 21.6, cachedReadPer1M: 0.36 },
                    {
                        serviceTier: "priority",
                        ctxFrom: 200_001,
                        inputPer1M: 7.2,
                        outputPer1M: 32.4,
                        cachedReadPer1M: 0.72,
                    },
                ],
            },
            vision: true,
        },
        {
            id: "gemini-3-flash-preview",
            displayName: "Gemini 3 Flash (preview)",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: {
                inputPer1M: 0.5,
                outputPer1M: 3,
                cachedReadPer1M: 0.05,
                rules: [{ serviceTier: "priority", inputPer1M: 0.9, outputPer1M: 5.4, cachedReadPer1M: 0.09 }],
            },
            vision: true,
        },
        {
            id: "gemini-3.1-flash-lite",
            displayName: "Gemini 3.1 Flash Lite",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: { inputPer1M: 0.25, outputPer1M: 1.5, cachedReadPer1M: 0.025 },
            vision: true,
        },
        {
            id: "gemini-3-pro-preview",
            displayName: "Gemini 3 Pro (preview)",
            contextWindow: 1_048_576,
            thinking: "reasoning",
            pricing: { inputPer1M: 2, outputPer1M: 12, cachedReadPer1M: 0.2 },
            vision: true,
        },
        {
            id: "gemini-2.5-pro",
            displayName: "Gemini 2.5 Pro",
            contextWindow: 1_048_576,
            thinking: "reasoning",
            // From 2026-12-01 Google routes this id to Gemini 3.8 Flash and bills it at that model's rates
            // (ai.google.dev/gemini-api/docs/deprecations, 2026-11-10). gemini-2.5-flash moves to 3.5 Flash-Lite
            // on the same day, whose standard rates equal the ones it has here.
            pricing: {
                inputPer1M: 1.25,
                outputPer1M: 10,
                cachedReadPer1M: 0.125,
                rules: [
                    { from: "2026-12-01", ...GEMINI_FLASH_LIST },
                    { from: "2026-12-01", to: GEMINI_FLASH_LAUNCH_ENDS, ...GEMINI_FLASH_LAUNCH },
                    { serviceTier: "priority", from: "2026-12-01", ...GEMINI_FLASH_PRIORITY },
                    {
                        serviceTier: "priority",
                        from: "2026-12-01",
                        to: GEMINI_FLASH_LAUNCH_ENDS,
                        ...GEMINI_FLASH_PRIORITY_LAUNCH,
                    },
                ],
            },
            vision: true,
        },
        {
            id: "gemini-2.5-flash",
            displayName: "Gemini 2.5 Flash",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: { inputPer1M: 0.3, outputPer1M: 2.5, cachedReadPer1M: 0.03 },
            vision: true,
        },
        {
            id: "gemini-2.5-flash-lite",
            displayName: "Gemini 2.5 Flash Lite",
            contextWindow: 1_048_576,
            thinking: "optional",
            pricing: { inputPer1M: 0.1, outputPer1M: 0.4, cachedReadPer1M: 0.01 },
            vision: true,
        },
    ],
    TOOL_CAPABLE
);

/**
 * Groq ids carry the upstream vendor's namespace, which is what the Groq API
 * expects verbatim. No tool flag: `KNOWN_MODELS` never claimed function calling
 * for Groq, and absent means unverified, not unsupported.
 */
// Prices and limits: console.groq.com/docs/models, 2026-12-21. The first entry is what a bare `groq` resolves to.
const GROQ_ENTRIES: CatalogEntry[] = apiEntries("groq", [
    {
        id: "openai/gpt-oss-120b",
        displayName: "GPT-OSS 120B",
        contextWindow: 131_072,
        maxOutput: 65_536,
        thinking: "optional",
        pricing: { inputPer1M: 0.33, outputPer1M: 0.71, cachedReadPer1M: 0.17 },
    },
    {
        id: "openai/gpt-oss-20b",
        displayName: "GPT-OSS 20B",
        contextWindow: 131_072,
        maxOutput: 65_536,
        thinking: "optional",
        pricing: { inputPer1M: 0.17, outputPer1M: 0.36, cachedReadPer1M: 0.09 },
    },
    {
        // Groq has no cached-input price for it, so a cached token bills at the input rate.
        id: "qwen/qwen3.8-27b",
        displayName: "Qwen 3.8 27B",
        contextWindow: 131_072,
        maxOutput: 16_384,
        thinking: "optional",
        pricing: { inputPer1M: 0.8, outputPer1M: 4, cachedReadPer1M: 0.8 },
        vision: true,
    },
    // Shut down for ordinary accounts (the two Llama models are Enterprise only since 2026-08-16); they stay for the
    // cost of past usage.
    {
        id: "llama-3.3-70b-versatile",
        displayName: "Llama 3.3 70B Versatile",
        contextWindow: 128_000,
        thinking: "none",
        pricing: { inputPer1M: 0.59, outputPer1M: 0.79 },
    },
    {
        id: "llama-3.1-8b-instant",
        displayName: "Llama 3.1 8B Instant",
        contextWindow: 128_000,
        thinking: "none",
        pricing: { inputPer1M: 0.05, outputPer1M: 0.08 },
    },
    {
        id: "moonshotai/kimi-k2-instruct-0905",
        displayName: "Kimi K2 Instruct",
        contextWindow: 262_144,
        thinking: "none",
        pricing: { inputPer1M: 1, outputPer1M: 3, cachedReadPer1M: 0.5 },
    },

    {
        id: "qwen/qwen3-32b",
        displayName: "Qwen3 32B",
        contextWindow: 131_000,
        thinking: "optional",
        pricing: { inputPer1M: 0.29, outputPer1M: 0.59 },
    },
]);

/**
 * Jev, the TypeSafe decision model. Billed per input token only; output is free. $42 per billion
 * input tokens, verified 2026-09-28 on docs.typesafe.ai/models (`jev-1.13.0`: "$42 / $0.042" per
 * Btok / Mtok, "Charged per input token. Output tokens are free.") and on Vercel's model page for
 * `typesafe-ai/jev` (shown rounded as $0.04/M).
 *
 * The providers are the ids `recordUsage` receives from the Jev evaluator (`jev-${provider}`), so
 * every Jev call is priced at write time from this one table. Hidden, and `classify` only: Jev
 * returns probabilities, never text, so no chat picker may offer it.
 */
const JEV_PRICING: ModelPricing = { inputPer1M: 0.042, outputPer1M: 0 };

function jev(entry: { id: string; provider: "jev-typesafe" | "jev-vercel"; displayName: string }): CatalogEntry {
    return {
        ...entry,
        contextWindow: 64_000,
        capabilities: new Set(["classify"]),
        thinking: "none",
        pricing: JEV_PRICING,
        flags: { hidden: true },
        source: "static",
    };
}

const JEV_ENTRIES: CatalogEntry[] = [
    jev({ id: "jev-1.13.0", provider: "jev-typesafe", displayName: "Jev 1.13" }),
    jev({ id: "jev-latest", provider: "jev-typesafe", displayName: "Jev (latest)" }),
    jev({ id: "typesafe-ai/jev", provider: "jev-vercel", displayName: "Jev via AI Gateway" }),
];

/** Every entry carries its provider family's cache-rate default (`cache-rates.ts`) where its price list has none. */
export const STATIC_CATALOG: CatalogEntry[] = [
    ...ANTHROPIC_ENTRIES,
    ...XAI_ENTRIES,
    ...OPENAI_SUB_ENTRIES,
    ...OPENAI_ENTRIES,
    ...GOOGLE_ENTRIES,
    ...GROQ_ENTRIES,
    ...JEV_ENTRIES,
].map((entry) => (entry.pricing ? { ...entry, pricing: withCacheRateDefaults(entry.pricing, entry.provider) } : entry));

/**
 * Strip a trailing date (`-YYYYMMDD`) or `-latest` variant suffix so dated ids
 * resolve to their base model. Boundary-safe by construction — never an
 * open-ended prefix match (which once billed grok-4.5 at grok-4's rate).
 * Returns null when the id carries no such suffix.
 */
export function stripModelVariantSuffix(id: string): string | null {
    const match = id.match(/^(.+)-(?:\d{8}|latest)$/);
    return match ? match[1] : null;
}

/** Dated snapshot ids (…-YYYYMMDD); pickers hide these in favor of the family head. */
export function isDatedModelId(id: string): boolean {
    return /-\d{8}$/.test(id);
}

/**
 * Input modalities for a catalog model. Every current Anthropic model accepts
 * text + images, so entries only carry `inputModalities` when they deviate.
 */
export function inputModalitiesFor(model: CatalogEntry): string[] | undefined {
    if (model.inputModalities) {
        return model.inputModalities;
    }

    return model.provider === "anthropic" ? ["text", "image"] : undefined;
}

export function byProvider(provider: string): CatalogEntry[] {
    return STATIC_CATALOG.filter((model) => model.provider === provider);
}

/**
 * Exact id first, then aliases — so "opus" and the dated id both resolve.
 *
 * Pass `provider` whenever the caller knows which one it is billing. One id can
 * name two different products: `gpt-5.4` is a 272K Codex-subscription model and
 * a 1.05M OpenAI API model, and an unscoped lookup silently returns whichever
 * sits earlier in the list.
 */
export function byId(id: string, provider?: string): CatalogEntry | undefined {
    const pool = provider === undefined ? STATIC_CATALOG : byProvider(provider);

    return pool.find((model) => model.id === id) ?? pool.find((model) => (model.aliases ?? []).includes(id));
}

export function byCapability(capability: Capability): CatalogEntry[] {
    return STATIC_CATALOG.filter((model) => model.capabilities.has(capability));
}

/** alias → concrete id, for every model of that provider carrying aliases. */
export function aliasMapFor(provider: string): Record<string, string> {
    const map: Record<string, string> = {};

    for (const model of byProvider(provider)) {
        for (const alias of model.aliases ?? []) {
            map[alias] = model.id;
        }
    }

    return map;
}

/** The static list price. The async ladder in `pricing.ts` falls back to this. */
export function staticPricingFor(id: string): ModelPricing | undefined {
    return byId(id)?.pricing;
}
