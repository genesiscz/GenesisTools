import { generatePkcePair } from "@genesiscz/utils/ai/oauth/pkce";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { claudeJsonPath } from "@genesiscz/utils/providers/session-paths";

export interface OAuthProfileAccount {
    uuid: string;
    full_name: string;
    display_name: string;
    email: string;
    has_claude_max: boolean;
    has_claude_pro: boolean;
    created_at: string;
}

export interface OAuthProfileOrganization {
    uuid: string;
    name: string;
    organization_type: string;
    billing_type: string;
    rate_limit_tier: string;
    has_extra_usage_enabled: boolean;
    subscription_status: string;
    subscription_created_at: string;
}

export interface OAuthProfileResponse {
    account: OAuthProfileAccount;
    organization: OAuthProfileOrganization;
}

export interface ClaudeJsonAccount {
    accountUuid?: string;
    emailAddress?: string;
    displayName?: string;
    organizationUuid?: string;
    billingType?: string;
}

export interface AccountInfo {
    api?: OAuthProfileResponse;
    claudeJson?: ClaudeJsonAccount;
}

export interface KeychainCredentials {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number; // Unix timestamp in ms
    scopes?: string[];
    subscriptionType?: string;
    rateLimitTier?: string;
    account: AccountInfo;
}

// Claude Code's official OAuth client ID
export const CLAUDE_CODE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
// Endpoints + scopes mirror Claude Code (verified against the 2.1.206 binary;
// migrated off claude.ai/console.anthropic.com in CC 2.1.6+).
const AUTH_URL = "https://claude.com/cai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";

// Full scopes in Claude Code's order (its WJo union for normal login)
const FULL_SCOPES =
    "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

/**
 * The scopes `login-long` mints a 1-year token for. Claude Code's own `setup-token` asks for `user:inference` alone,
 * and the server refuses a custom `expires_in` for the full login set ("Invalid expiry for scope", 2026-07-24), but
 * it granted a 1-year token for this pair on 2026-11-19. `user:profile` lets Claude Code read the profile and the
 * model catalog (its bootstrap call answers 403 without it); it reaches Claude Code as CLAUDE_CODE_OAUTH_SCOPES
 * (`pinnedLaunchEnv`). Code Mode does not need it (2.1.354).
 */
export const PROFILE_SCOPE = "user:profile";
export const LONG_LIVED_SCOPES = `user:inference ${PROFILE_SCOPE}`;

/** What Claude Code asks for on a setup-token exchange. */
export const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

/**
 * Deadline for one token-endpoint round trip.
 *
 * Sized to fit inside `NETWORKED_LOCK_WAIT_MS`: `resolveAccountToken` retries the
 * refresh up to three times with a 1 s delay, so the worst case a waiting caller
 * can see is 3 × 15 s + 2 s = 47 s, still under the 60 s it is willing to wait.
 */
export const TOKEN_REQUEST_TIMEOUT_MS = 15_000;

// We do NOT send a custom `expires_in` on the normal login exchange. Claude Code's setup-token
// flow does, but the server refuses it for the scopes a normal login requests —
// first "Custom expires_in not allowed for scope 'user:mcp_servers'", then, with
// that scope dropped, "Invalid expiry for scope" (verified 2026-07-24). Every
// attempt fell back to the server default anyway, so asking only cost a round
// trip and a scary log line. Access tokens land at 8h and the refresh loop
// renews them; `refresh_token_expires_in` governs the grant itself.

const KNOWN_TOKEN_PREFIXES = ["sk-ant-oat01-", "sk-ant-ort01-", "sk-ant-api03-", "sk-ant-sid01-"] as const;

/**
 * Redacted shape of a token-endpoint response, logged so the lifetime the server
 * actually grants is answerable from logs alone — `expires_in` for the access
 * token, `refresh_token_expires_in` for the grant behind it. Never logs a token
 * value: only lengths and the non-secret `sk-ant-oatNN-` style prefix.
 */
function describeTokenResponse(data: Record<string, unknown>): Record<string, unknown> {
    const describeToken = (value: unknown) => {
        if (typeof value !== "string") {
            return value === undefined ? "absent" : `non-string(${typeof value})`;
        }

        // A FIXED whitelist, not a pattern: `sk-ant-[a-z0-9]+-` would happily echo
        // an arbitrarily long segment of credential material if the shape ever
        // changes. Anything unrecognized is reported as a shape, never a value.
        const prefix = KNOWN_TOKEN_PREFIXES.find((known) => value.startsWith(known)) ?? "<unrecognized-prefix>";
        return `${prefix}[len ${value.length}]`;
    };

    const expiresIn = data.expires_in;
    const grantedFor =
        typeof expiresIn === "number" ? `${(expiresIn / 3600).toFixed(1)}h (${(expiresIn / 86400).toFixed(1)}d)` : null;

    const refreshExpiresIn = data.refresh_token_expires_in;

    return {
        keys: Object.keys(data).sort(),
        expires_in: expiresIn,
        expires_in_human: grantedFor,
        // Separate server-side field: proof that the request-side expires_in
        // governs the ACCESS token only, never the grant's own lifetime.
        refresh_token_expires_in: refreshExpiresIn,
        refresh_token_expires_in_human:
            typeof refreshExpiresIn === "number" ? `${(refreshExpiresIn / 86400).toFixed(1)}d` : null,
        token_type: data.token_type,
        scope: data.scope,
        access_token: describeToken(data.access_token),
        refresh_token: describeToken(data.refresh_token),
    };
}

export interface PKCEChallenge {
    verifier: string;
    challenge: string;
    state: string;
}

export interface OAuthTokens {
    accessToken: string;
    refreshToken: string;
    expiresAt: number; // Unix timestamp in ms
    /**
     * When the REFRESH grant itself dies (Unix ms), from the server's
     * `refresh_token_expires_in`. Independent of `expiresAt` — this is the one
     * that turns an account into `invalid_grant` and forces a browser re-login.
     */
    refreshExpiresAt?: number;
    scopes: string[];
    account?: { uuid: string; email: string };
    organization?: { uuid: string; name: string };
}

/**
 * Claude OAuth client for managing authentication flows.
 * Handles PKCE generation, authorization URL creation, token exchange, and refresh.
 */
export class ClaudeOAuthClient {
    private pendingSession: { verifier: string; state: string } | null = null;

    /**
     * Start a new OAuth login flow.
     * Opens the authorization URL and stores session for code exchange.
     */
    async startLogin(scopes: string = FULL_SCOPES): Promise<string> {
        const pkce = await this.generatePKCE();
        this.pendingSession = { verifier: pkce.verifier, state: pkce.state };

        const params = new URLSearchParams({
            code: "true",
            client_id: CLAUDE_CODE_CLIENT_ID,
            response_type: "code",
            redirect_uri: REDIRECT_URI,
            scope: scopes,
            code_challenge: pkce.challenge,
            code_challenge_method: "S256",
            state: pkce.state,
        });

        return `${AUTH_URL}?${params.toString()}`;
    }

    /**
     * Exchange the authorization code for tokens.
     * Call this after the user authorizes and pastes the code.
     */
    async exchangeCode(codeInput: string, opts: { expiresIn?: number } = {}): Promise<OAuthTokens> {
        if (!this.pendingSession) {
            throw new Error("No pending OAuth session. Call startLogin() first.");
        }

        // Kept until the exchange SUCCEEDS: a mistyped/mis-pasted code must not
        // burn the PKCE session and force the whole browser flow again.
        const { verifier } = this.pendingSession;

        // Claude returns "code#state" format
        const [code, state] = codeInput.includes("#") ? codeInput.split("#") : [codeInput, ""];

        const body: Record<string, unknown> = {
            grant_type: "authorization_code",
            client_id: CLAUDE_CODE_CLIENT_ID,
            code,
            state,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
        };

        // Only ever set for a LONG_LIVED_SCOPES grant — see the note above.
        if (opts.expiresIn !== undefined) {
            body.expires_in = opts.expiresIn;
        }

        const res = await fetch(TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: SafeJSON.stringify(body),
        });

        if (!res.ok) {
            const text = await res.text();
            throw new Error(`Token exchange failed: ${res.status} ${text}`);
        }

        this.pendingSession = null;

        const data = await res.json();
        logger.info({ response: describeTokenResponse(data) }, "[oauth] authorization_code exchange response");
        const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
        const refreshExpiresIn =
            typeof data.refresh_token_expires_in === "number" ? data.refresh_token_expires_in : undefined;
        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresAt: Date.now() + expiresIn * 1000,
            refreshExpiresAt: refreshExpiresIn === undefined ? undefined : Date.now() + refreshExpiresIn * 1000,
            scopes: (data.scope ?? "").split(" ").filter(Boolean),
            account: data.account ? { uuid: data.account.uuid, email: data.account.email_address } : undefined,
            organization: data.organization
                ? { uuid: data.organization.uuid, name: data.organization.name }
                : undefined,
        };
    }

    /**
     * Refresh tokens using a refresh token.
     * WARNING: This invalidates the old refresh token.
     */
    async refresh(refreshToken: string): Promise<OAuthTokens> {
        const res = await fetch(TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: SafeJSON.stringify({
                grant_type: "refresh_token",
                refresh_token: refreshToken,
                client_id: CLAUDE_CODE_CLIENT_ID,
            }),
            // This call runs INSIDE the AI config lock, so an unbounded request
            // holds that lock for as long as the socket stays open and every
            // other account's refresh waits behind it. The lock's stale-breaker
            // cannot help: the holder is alive, just wedged.
            signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
        });

        if (!res.ok) {
            const text = await res.text();
            throw new Error(`Token refresh failed: ${res.status} ${text}`);
        }

        const data = await res.json();
        logger.debug({ response: describeTokenResponse(data) }, "[oauth] refresh_token exchange response");
        const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
        const refreshExpiresIn =
            typeof data.refresh_token_expires_in === "number" ? data.refresh_token_expires_in : undefined;
        return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresAt: Date.now() + expiresIn * 1000,
            refreshExpiresAt: refreshExpiresIn === undefined ? undefined : Date.now() + refreshExpiresIn * 1000,
            scopes: (data.scope ?? "").split(" ").filter(Boolean),
        };
    }

    /**
     * Check if tokens need refresh (expired or expiring within buffer).
     */
    needsRefresh(expiresAt: number, bufferMs: number = 5 * 60 * 1000): boolean {
        return Date.now() + bufferMs >= expiresAt;
    }

    private generatePKCE(): Promise<PKCEChallenge> {
        return generatePkcePair();
    }
}

// Singleton instance for convenience
export const claudeOAuth = new ClaudeOAuthClient();

// Legacy function exports for backwards compatibility
export async function startOAuthLogin(scopes: string = FULL_SCOPES) {
    const authUrl = await claudeOAuth.startLogin(scopes);
    return { authUrl, verifier: "", state: "" }; // verifier/state managed internally now
}

export async function exchangeOAuthCode(codeInput: string, _verifier?: string) {
    return claudeOAuth.exchangeCode(codeInput);
}

const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
/** The usage poll waits for this read, and its daemon task ends after 60 s. */
const PROFILE_TIMEOUT_MS = 10_000;

export async function fetchOAuthProfile(accessToken: string): Promise<OAuthProfileResponse | undefined> {
    try {
        const res = await fetch(PROFILE_URL, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "anthropic-beta": "oauth-2025-04-20",
                Accept: "application/json",
            },
            signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
        });

        if (!res.ok) {
            logger.debug({ status: res.status }, "[claude] the OAuth profile request was refused");
            return undefined;
        }

        return (await res.json()) as OAuthProfileResponse;
    } catch (error) {
        logger.debug({ error }, "[claude] the OAuth profile request failed");
        return undefined;
    }
}

export async function getClaudeJsonAccount(): Promise<ClaudeJsonAccount | undefined> {
    try {
        const file = Bun.file(claudeJsonPath());
        const data = await file.json();
        const acct = data?.oauthAccount;
        if (!acct) {
            return undefined;
        }
        return {
            accountUuid: acct.accountUuid,
            emailAddress: acct.emailAddress,
            displayName: acct.displayName,
            organizationUuid: acct.organizationUuid,
            billingType: acct.billingType,
        };
    } catch {
        return undefined;
    }
}

export async function getKeychainCredentials(): Promise<KeychainCredentials | null> {
    try {
        const proc = Bun.spawn({
            cmd: ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
            stdout: "pipe",
            stderr: "pipe",
        });
        const text = await new Response(proc.stdout).text();
        const exitCode = await proc.exited;
        if (exitCode !== 0 || !text.trim()) {
            return null;
        }

        const data = SafeJSON.parse(text.trim(), { strict: true });
        const oauth = data.claudeAiOauth;
        if (!oauth?.accessToken) {
            return null;
        }

        const [api, claudeJson] = await Promise.all([fetchOAuthProfile(oauth.accessToken), getClaudeJsonAccount()]);

        return {
            accessToken: oauth.accessToken,
            refreshToken: oauth.refreshToken,
            expiresAt: oauth.expiresAt,
            scopes: oauth.scopes,
            subscriptionType: oauth.subscriptionType,
            rateLimitTier: oauth.rateLimitTier,
            account: { api, claudeJson },
        };
    } catch {
        return null;
    }
}
