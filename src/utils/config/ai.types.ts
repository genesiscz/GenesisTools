// ── Account types (from account-types.ts) ──

export type AIProvider =
    | "anthropic" // API key (sk-ant-api...)
    | "anthropic-sub" // Claude Max/Pro OAuth subscription
    | "openai" // API key (sk-...)
    | "openai-sub" // Codex subscription (future)
    | "google"
    | "groq"
    | "elevenlabs"
    | "zyphra"
    | "huggingface"
    | "xai" // API key (xai-...)
    | "grok-sub"; // Grok CLI subscription (JWT live-read from ~/.grok/auth.json; the Grok CLI owns refresh)

export interface AIAccountTokens {
    apiKey?: string; // Standard API key
    /** Env variable NAME holding the API key — a live reference, the key is never copied into the config. Used when `apiKey` is unset. */
    apiKeyEnv?: string;
    /** Subscription CLI auth file to live-read tokens from — grok-sub: Grok CLI format (default `~/.grok/auth.json`); openai-sub: Codex CLI `auth.json`. Reference, never copied; wins over stored tokens. */
    authFile?: string;
    accessToken?: string; // OAuth access token
    refreshToken?: string; // OAuth refresh token
    expiresAt?: number; // Access token expiry (Unix ms)
    /** Refresh-grant expiry (Unix ms) from `refresh_token_expires_in` — when this passes, the account needs a browser re-login. */
    refreshExpiresAt?: number;
    longLivedToken?: string; // Long-lived OAuth token from `claude setup-token` (sk-ant-oat01-...); passed via CLAUDE_CODE_OAUTH_TOKEN
    /** Expiry of `longLivedToken` (Unix ms) — known only when we minted it ourselves (`login-long --setup-token`), never for a pasted one. */
    longLivedTokenExpiresAt?: number;
}

/**
 * A second, independent OAuth grant for the same Anthropic account —
 * injected into the macOS keychain by `tools claude start --keychain` so
 * Claude Code runs fully logged-in, without fighting the primary token
 * chain that usage polling refreshes (refresh tokens are single-use).
 *
 * A type alias rather than an interface on purpose: the v4 `secondary` schema is
 * loose, so its inferred type carries an index signature, and TypeScript grants
 * an implicit index signature to an alias but never to an interface (an
 * interface can be augmented later, so it cannot be proven closed). The v3→v4
 * migration assigns this straight across (review t19).
 */
export type AISecondaryLogin = {
    accessToken: string;
    refreshToken: string;
    expiresAt?: number; // Unix ms
    scopes?: string[];
    subscriptionType?: string | null; // keychain claudeAiOauth field ("max" | "pro" | null)
    rateLimitTier?: string | null;
    accountUuid?: string; // Anthropic account uuid — the keychain sync-back match key
    emailAddress?: string;
    organizationUuid?: string;
};

export interface AIAccountEntry {
    name: string;
    provider: AIProvider;
    tokens: AIAccountTokens;
    secondary?: AISecondaryLogin;
    label?: string; // e.g. "max 20x", "pro"
    apps?: string[]; // which tools use this: ["ask", "claude"]
    /**
     * `subscription_created_at` from the OAuth profile. The original signup,
     * not the current charge: a plan change moves Stripe's billing day and
     * this stamp stays put. The projection uses `billingAnchor`.
     */
    subscriptionCreatedAt?: string;
    /**
     * Hand-set billing day (`tools claude anchor`). Wins over the profile
     * stamp, which the profile endpoint will never correct — it has no
     * period-end field.
     */
    subscriptionAnchorOverride?: string;
    /**
     * When a profile poll watched the status return to `active`. A re-bought
     * subscription keeps the original `subscription_created_at`, so this stamp
     * is the cycle we actually observed.
     */
    subscriptionReactivatedAt?: string;
    /**
     * Identity fingerprint, written on every successful login. A long-lived setup
     * token cannot read the profile, so this is the only thing that can prove a
     * pasted token belongs to THIS entry rather than a sibling account. Compared
     * against the live `anthropic-organization-id` header — see
     * `claude/lib/account-fingerprint.ts`.
     */
    organizationUuid?: string;
    /** `account.uuid` from the OAuth profile. Only an OAuth login can supply it. */
    accountUuid?: string;
    /**
     * `organization.organization_type` from the OAuth profile: "claude_max",
     * "claude_pro", "claude_free", … A free org cannot run Claude Code at all
     * (inference answers `oauth_not_allowed_for_organization`), which the usage
     * buckets do NOT reveal — some free orgs still serve healthy-looking limits.
     */
    subscriptionPlan?: string;
    /** `organization.subscription_status` from the OAuth profile ("active", "canceled", …). */
    subscriptionStatus?: string;
    /** When the plan fields were last read from the profile (Unix ms). */
    subscriptionCheckedAt?: number;
    /**
     * When a live probe CONTRADICTED the stored plan reading: the org still
     * permits OAuth, so it cannot be the dead free org the plan fields describe.
     *
     * Recorded rather than erasing those fields, because the write-back path
     * deliberately ignores `undefined` (a partial update must never wipe stored
     * data), and because "we saw evidence against this" is the honest statement
     * — the probe proves the org is alive but cannot name the new plan.
     */
    planContradictedAt?: number;
}

// ── Task types (from types.ts) ──

export type AIProviderType =
    | "cloud"
    | "local-hf"
    | "darwinkit"
    | "coreml"
    | "ollama"
    | "google"
    | "openai"
    | "groq"
    | "openrouter"
    | "assemblyai"
    | "deepgram"
    | "gladia"
    | "xai"
    | "elevenlabs"
    | "macos"
    | "supertonic"
    | "zonos3"
    | "zyphra"
    | "gpu";
export type AITask = "transcribe" | "translate" | "summarize" | "classify" | "embed" | "sentiment" | "tts";

/** All provider types that route to a cloud API (including the "cloud" auto-select alias) */
export const CLOUD_PROVIDER_TYPES: ReadonlySet<AIProviderType> = new Set([
    "cloud",
    "openai",
    "groq",
    "openrouter",
    "assemblyai",
    "deepgram",
    "gladia",
    "xai",
    "elevenlabs",
    "zyphra",
    "gpu",
]);

export function isCloudProvider(type: AIProviderType): boolean {
    return CLOUD_PROVIDER_TYPES.has(type);
}

export interface TaskConfig {
    provider: AIProviderType;
    model?: string;
}

// ── New unified config types ──

/** Per-app defaults (e.g. ask tool's preferred provider/model) */
export interface AppDefaults {
    provider?: string;
    model?: string;
    temperature?: number;
    maxTokens?: number;
    streaming?: boolean;
    embeddingProvider?: string;
    embeddingModel?: string;
}

/** Per-app settings, namespaced under apps.<name> */
export interface AppConfig {
    defaults?: AppDefaults;
}

/** Provider registry entry -- controls env-variable auto-detection */
export interface ProviderConfig {
    enabled: boolean;
    envVariable: string; // e.g. "ANTHROPIC_API_KEY" -- predefined, matches providers.ts
}

/** Root shape of ~/.genesis-tools/ai/config.json */
export interface AIConfigData {
    _schemaVersion: number; // idempotency marker for migrations
    accounts: AIAccountEntry[];
    defaultAccounts: Record<string, string>; // context -> account name
    tasks: Record<string, TaskConfig>;
    apps: Record<string, AppConfig>; // e.g. { ask: { defaults: {...} } }
    providers: Record<string, ProviderConfig>; // e.g. { anthropic: { enabled: true, envVariable: "..." } }
}
