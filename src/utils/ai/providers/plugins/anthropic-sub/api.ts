import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { UpstreamStatusError } from "@genesiscz/utils/ai/http-auth";
import type { AbsentLimit } from "@genesiscz/utils/ai/providers/account-features";
import { recordUsageEvent } from "@genesiscz/utils/ai/usage/events/record";
import {
    applyPollGateOutcomes,
    blockedEntry,
    failureStreak,
    isTransportFailure,
    loadPollGate,
    type PollGate,
    PollSuppressed,
    pruneGate,
} from "@genesiscz/utils/ai/usage-poll/poll-gate";
import { resolveAccountToken } from "@genesiscz/utils/claude/subscription-auth";
import { longLivedTokenUsable } from "@genesiscz/utils/claude/token-verify";
import { logger } from "@genesiscz/utils/logger";
import { resolveSecret } from "@genesiscz/utils/security";
import { type ProbeBudget, ProbeBudgetExceeded } from "./probe-budget";
import { fableReadingDue, fetchUsageFromHeaders, isHeaderReading, mergeHeaderReading } from "./quota-headers";
import {
    billingAnchor,
    isAnchorDue,
    isLongLivedProfileDue,
    planAllowsClaudeCode,
    refreshProfileWithLongLivedToken,
    refreshSubscriptionProfile,
    revalidateStalePlan,
} from "./subscription";

export type { AccountInfo, KeychainCredentials } from "@genesiscz/utils/claude/auth";

/** Plugin id every gate key and every recorded row for this provider carries. */
export const ANTHROPIC_SUB = "anthropic-sub";

export class RetryableApiError extends Error {
    readonly statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.name = "RetryableApiError";
        this.statusCode = statusCode;
    }
}

/**
 * The account was not polled at all: its plan cannot run Claude Code, or it is
 * inside a failure backoff. Distinct from a fetch failure because it must NOT
 * count as one — counting a skip as a failure would ratchet the backoff up
 * forever without a single request ever being sent.
 */
export class PollSuppressedError extends PollSuppressed {
    /** Epoch ms of the next attempt, or 0 when recovery is plan-driven. */
    readonly retryAt: number;

    constructor(reason: string, retryAt = 0) {
        super(reason);
        this.name = "PollSuppressedError";
        this.retryAt = retryAt;
    }
}

/** The usage API's org-level 403 — the subscription behind this login is gone. */
const SUBSCRIPTION_EXPIRED_ERROR_RE = /not allowed for this org/i;

export function isSubscriptionExpiredError(error: string | undefined): boolean {
    return error !== undefined && SUBSCRIPTION_EXPIRED_ERROR_RE.test(error);
}

/**
 * Accounts a cached poll found org-blocked, by name. Checks the sticky flag
 * first, then both places an error string can hide: the live error and the
 * stale-backfill reason (shared-cache replays the last good usage and moves
 * the error into `stale.reason`).
 */
export function orgBlockedAccounts(accounts: AccountUsage[] | undefined): Set<string> {
    const blocked = new Set<string>();

    for (const account of accounts ?? []) {
        if (
            account.orgBlocked ||
            isSubscriptionExpiredError(account.error) ||
            isSubscriptionExpiredError(account.stale?.reason)
        ) {
            blocked.add(account.accountName);
        }
    }

    return blocked;
}

export interface UsageBucket {
    utilization: number;
    resets_at: string | null;
}

export interface ExtraUsageBucket {
    is_enabled: boolean;
    monthly_limit: number | null;
    used_credits: number | null;
    utilization: number | null;
    currency?: string | null;
    decimal_places?: number | null;
    disabled_reason?: string | null;
}

export interface ApiLimitScope {
    model: { id: string | null; display_name: string | null } | null;
    surface: string | null;
}

export interface ApiLimit {
    kind: string;
    group?: string;
    percent: number;
    severity: string;
    resets_at: string | null;
    scope: ApiLimitScope | null;
    is_active: boolean;
}

export interface ApiSpendMoney {
    amount_minor: number;
    currency: string;
    exponent: number;
}

export interface ApiSpend {
    used: ApiSpendMoney | null;
    limit: ApiSpendMoney | null;
    percent: number;
    severity: string;
    enabled: boolean;
    disabled_reason?: string | null;
    cap: { money: ApiSpendMoney | null; credits: unknown | null } | null;
    balance?: unknown | null;
    auto_reload?: unknown | null;
}

export interface UsageResponse {
    /**
     * The 5-hour window. `null` on a fresh reading: the account has no 5-hour limit (since 2026-10-31 some
     * accounts carry only the weekly windows). Rows written before that never hold null; read the state with
     * `fiveHourState` (`limits.ts`), never from this field alone.
     */
    five_hour: UsageBucket | null;
    seven_day: UsageBucket;
    seven_day_opus?: UsageBucket | null;
    seven_day_sonnet?: UsageBucket | null;
    seven_day_oauth_apps?: UsageBucket | null;
    /** The Fable weekly window as the rate-limit headers name it (`7d_oi`); never sent by the usage endpoint. */
    seven_day_overage_included?: UsageBucket | null;
    extra_usage?: ExtraUsageBucket | null;
    limits?: ApiLimit[];
    spend?: ApiSpend | null;
    member_dashboard_available?: boolean;
    [key: string]: unknown;
}

export interface AccountStaleInfo {
    /** Epoch ms of the successful fetch that produced the attached `usage`. */
    lastSuccessAt: number;
    /** Why live data is unavailable (per-account fetch error, lock timeout, …). */
    reason: string;
}

export interface AccountUsage {
    accountName: string;
    label?: string;
    /** Profile signup stamp. Not the current charge day once a plan change moved it. */
    subscriptionCreatedAt?: string;
    /**
     * The day the projection uses: manual override, else a reactivation we
     * watched, else `subscriptionCreatedAt`.
     */
    billingAnchor?: string;
    /**
     * `organization_type` from the OAuth profile. A free org cannot run Claude
     * Code even while its usage buckets look healthy, so this is carried into
     * scoring alongside the buckets.
     */
    subscriptionPlan?: string;
    /** `subscription_status` from the OAuth profile ("active", "canceled", …). */
    subscriptionStatus?: string;
    /** Unix ms of the last profile read that set the plan fields above. A contradiction newer than this wins. */
    subscriptionCheckedAt?: number;
    /** A live probe contradicted the plan fields above — see usage/subscription.ts. */
    planContradictedAt?: number;
    /** Refresh-grant expiry (Unix ms) — past this the account needs a browser re-login. */
    refreshExpiresAt?: number;
    usage?: UsageResponse;
    /**
     * Windows the account does not have, copied from the snapshot (`AccountUsageSnapshot.absentLimits`), so
     * the snapshot-to-row-to-snapshot round trip keeps them. `fiveHourState(usage)` answers the same question
     * from the reading itself.
     */
    absentLimits?: AbsentLimit[];
    error?: string;
    /** The OAuth path failed though `usage` came from the long-lived token's rate-limit headers. */
    oauthFailure?: string;
    /** Epoch ms the reading was taken, when an earlier header reading is served again. */
    readAt?: number;
    /**
     * Present when `usage` is served from an older successful fetch because the
     * live fetch failed. Consumers should render the data with a staleness
     * indicator instead of hiding it; writers (history DB, notifications) must
     * skip stale entries.
     */
    stale?: AccountStaleInfo;
    /**
     * The usage API answered with the org-level 403 for this account: the
     * subscription behind the login is gone. STICKY across polls that end in
     * 401/429, because a dead org answers inconsistently and inferring the
     * block from the last error alone would let a single 429 erase it (and
     * re-arm the force-refresh below). Cleared by a successful fetch.
     */
    orgBlocked?: boolean;
}

export function isUsageBucket(value: unknown): value is UsageBucket {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }

    return "resets_at" in value;
}

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

/**
 * Ceiling on ONE usage request. `signal` is optional and the poll never passes one, so
 * without a deadline a stalled TCP connection holds the whole round: the daemon awaits
 * `Promise.allSettled` over every account, and the poll gate stays unwritten meanwhile.
 * Well under the daemon task's own 60s timeout.
 */
const USAGE_TIMEOUT_MS = 20_000;

export async function fetchUsage(
    accessToken: string,
    signal?: AbortSignal,
    accountHint?: string,
    /** `probe`: a diagnostic read, which records no usage event. */
    options: { probe?: boolean } = {}
): Promise<UsageResponse> {
    const tag = accountHint ? `[usage:${accountHint}]` : "[usage]";

    logger.debug(`${tag} fetching ${USAGE_URL}`);

    const deadline = AbortSignal.timeout(USAGE_TIMEOUT_MS);
    const res = await fetch(USAGE_URL, {
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "anthropic-beta": "oauth-2025-04-20",
            Accept: "application/json",
        },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });

    if (res.status === 401 || res.status === 429) {
        const body = await res.text().catch(() => "");

        // 429 is routine under shared polling — debug keeps it out of consoles. The event table keeps it findable.
        if (res.status === 429) {
            logger.debug(`${tag} 429 rate-limited: ${body.slice(0, 200)}`);
            const retryAfterSec = Number(res.headers.get("retry-after"));

            if (!options.probe) {
                recordUsageEvent({
                    provider: ANTHROPIC_SUB,
                    accountName: accountHint ?? null,
                    source: "usage-client",
                    kind: "usage-429",
                    retryAfterMs: Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : null,
                });
            }
        } else {
            logger.warn(`${tag} 401 auth failed: ${body.slice(0, 200)}`);
        }

        throw new RetryableApiError(res.status, `Usage API ${res.status}: ${body.slice(0, 200)}`);
    }

    if (!res.ok) {
        const body = await res.text().catch(() => "");
        logger.error(`${tag} HTTP ${res.status}: ${body.slice(0, 200)}`);
        // The status rides on the error so the poll gate can tell an Anthropic outage
        // (every account gets the same 5xx in the same round) from a dead account.
        throw new UpstreamStatusError(res.status, `Usage API ${res.status}: ${body.slice(0, 200)}`);
    }

    logger.debug(`${tag} OK (${res.status})`);
    return res.json() as Promise<UsageResponse>;
}

export interface FetchAllAccountsOptions {
    accountFilter?: string | string[];
    signal?: AbortSignal;
    /**
     * Accounts the last poll found org-blocked. Their 403 is a subscription
     * fact, not a token fact: a freshly minted token draws the identical 403,
     * so the 401/429 force-refresh retry must be skipped for them. Otherwise
     * every poll that happens to draw a 429 burns a single-use refresh token.
     * A plain fetch is still attempted, so a renewed subscription recovers on
     * the next poll with no intervention.
     */
    orgBlocked?: ReadonlySet<string>;
}

/** The account fields every result row carries, fetched or not. */
function identityOf(account: AccountEntry) {
    return {
        accountName: account.name,
        label: account.label,
        subscriptionCreatedAt: account.subscriptionCreatedAt,
        billingAnchor: billingAnchor(account),
        subscriptionPlan: account.subscriptionPlan,
        subscriptionStatus: account.subscriptionStatus,
        subscriptionCheckedAt: account.subscriptionCheckedAt,
        planContradictedAt: account.planContradictedAt,
        refreshExpiresAt: account.credentials.refreshExpiresAt,
    };
}

function planReason(account: AccountEntry): string {
    return `plan is ${account.subscriptionPlan ?? "unknown"} (${account.subscriptionStatus ?? "unknown"}). Claude Code needs a paid subscription`;
}

export interface PollAccountArgs {
    account: AccountEntry;
    gate: PollGate;
    now: number;
    signal?: AbortSignal;
    orgBlocked?: ReadonlySet<string>;
    /**
     * Diagnosis only. The refresh grant is single-use, so a probe reads the stored token,
     * never rotates it, and never takes the 429 "rotate and retry" unlock. It also skips
     * the 6-hourly profile re-read, which WRITES the plan fields back to the config.
     */
    probe?: boolean;
    /** The account's previous reading (the last round): reused inside the interval, merged into a fresh one. */
    previousUsage?: UsageResponse;
    /** Epoch ms of that reading. */
    previousFetchedAt?: number;
    /** The poll gate blocks the refresh path: read the headers only, never resolve or refresh a token. */
    headersOnly?: boolean;
    /** The header reading's probe budget; the persisted one (`WEEKLY_PROBE_CAPS`) when absent. */
    probeBudget?: ProbeBudget;
}

/**
 * At most one header reading per account in this interval: the same freshness as the usage endpoint
 * path. A header reading is an inference request, so the per-minute daemon and every interactive round
 * would otherwise send one each; a round inside the interval serves the last reading again, stamped
 * with the time it was taken. 5 s under two minutes, so a daemon tick that lands a little early still
 * reads. Its cost is capped by the probe budget (`WEEKLY_PROBE_CAPS`).
 */
export const HEADER_READING_INTERVAL_MS = 2 * 60_000 - 5_000;

/** The long-lived token when a header reading may stand in for the usage endpoint. Never in a probe. */
async function headerReadingToken(account: AccountEntry, probe: boolean | undefined): Promise<string | undefined> {
    if (probe || !account.credentials.longLivedToken) {
        return undefined;
    }

    // Resolved here, where the header reading spends it.
    const longLivedToken = await resolveSecret(account.credentials.longLivedToken);
    const tokens = { longLivedToken, longLivedTokenExpiresAt: account.credentials.longLivedTokenExpiresAt };

    if (!longLivedToken || !longLivedTokenUsable(tokens)) {
        return undefined;
    }

    return longLivedToken;
}

/**
 * One account's poll, including the two gates that decide whether it is polled
 * at all:
 *
 *  1. a failure backoff (persisted, so it survives the per-minute daemon
 *     process) skips EVERYTHING — no token resolve, no profile read, no usage
 *     request;
 *  2. a plan the OAuth profile says cannot run Claude Code skips the usage
 *     request but still allows the 6-hourly profile re-read, because that read
 *     is the only way a renewed subscription is ever noticed.
 */
export async function pollAccount(args: PollAccountArgs): Promise<AccountUsage> {
    const { account, gate, now, signal, probe } = args;
    const tag = `[usage:${account.name}]`;

    const blocked = blockedEntry(gate, account.name, now);
    // A probe never re-reads the profile: `refreshSubscriptionProfile` and
    // `revalidateStalePlan` both WRITE the plan fields back into the config.
    const anchorDue = !probe && isAnchorDue(account, now);

    // A dead-plan reading can only be refreshed by a profile read, and a profile
    // read needs a live OAuth grant — so an account whose refresh token died keeps
    // claiming "plan expired" through a renewal, forever. The long-lived token can
    // still prove the org is alive, which retires the contradicted reading. Gated
    // on `anchorDue` so this costs one probe per recheck window, not one per poll.
    if (anchorDue && !planAllowsClaudeCode(account)) {
        await revalidateStalePlan(account, now);
    }

    const planDead = !planAllowsClaudeCode(account);

    if (blocked) {
        // A dead plan outranks the poll-gate string: invalid_grant is why we
        // stopped fetching, not what the row should say. Keep skipping the
        // network (the gate still holds) but surface the plan.
        if (planDead && !anchorDue) {
            throw new PollSuppressedError(planReason(account));
        }

        throw new PollSuppressedError(blocked.reason, blocked.blockedUntil);
    }

    if (planDead && !anchorDue) {
        throw new PollSuppressedError(planReason(account));
    }

    // The rate-limit headers of a max_tokens:0 request answer the same two windows with the
    // long-lived token alone (quota-headers.ts). A FALLBACK: only the usage endpoint returns the
    // Fable and other scoped limits, so the headers answer only when the OAuth path cannot.
    //
    // A header reading may START the 5-hour window of an idle account (a reading after a closed window
    // showed 0 % and a reset 5 hours out, 4 of 4 times on 2026-09-28). Martin allows that, so a closed
    // window no longer holds the reading back: waiting kept accounts stale for hours while in use.
    // An idle account with a 5-hour limit still gets the 5h headers, so since 2026-10-31 a reading
    // without them means the account has no 5-hour limit (`five_hour: null`, `fiveHourState`).
    const longLived = await headerReadingToken(account, probe);
    const viaHeaders = async (why: string, extra: { oauthFailure?: string } = {}): Promise<AccountUsage> => {
        if (longLived && isLongLivedProfileDue(account, now)) {
            await refreshProfileWithLongLivedToken(account, longLived, now);
        }

        const readAt = args.previousFetchedAt;
        const reused =
            isHeaderReading(args.previousUsage) && readAt !== undefined && now - readAt < HEADER_READING_INTERVAL_MS
                ? args.previousUsage
                : undefined;
        logger.debug(`${tag} usage from the rate-limit headers${reused ? " (the last reading, reused)" : ""}: ${why}`);
        const read = async (): Promise<UsageResponse> => {
            try {
                return await fetchUsageFromHeaders(longLived ?? "", {
                    signal,
                    account: account.name,
                    withFable: fableReadingDue(args.previousUsage, now),
                    ...(args.probeBudget ? { budget: args.probeBudget } : {}),
                });
            } catch (err) {
                // A spent probe budget is not a failure of the account: the poll skips it (the last
                // snapshot stays) instead of backing the account off.
                if (err instanceof ProbeBudgetExceeded) {
                    throw new PollSuppressedError(err.message);
                }

                throw err;
            }
        };
        const usage = reused ?? mergeHeaderReading(await read(), args.previousUsage, args.previousFetchedAt, now);
        return {
            ...identityOf(account),
            usage,
            ...(extra.oauthFailure ? { oauthFailure: extra.oauthFailure } : {}),
            ...(reused ? { readAt } : {}),
        } satisfies AccountUsage;
    };

    // The gate blocks the refresh path (a dead grant): only the headers may answer, never a resolve.
    if (args.headersOnly) {
        if (!longLived) {
            throw new PollSuppressedError("the refresh path is backing off and there is no usable long-lived token");
        }

        return viaHeaders("the refresh path is backing off");
    }

    // ONE token resolve per account per poll. The profile read used to resolve
    // its own, which doubled every refresh attempt for dead-grant accounts.
    let resolved: Awaited<ReturnType<typeof resolveAccountToken>>;

    try {
        resolved = await resolveAccountToken(account.id, probe ? { noRefresh: true } : undefined);
    } catch (err) {
        // No OAuth pair, or its refresh grant died: the long-lived token still reads the windows.
        if (!longLived) {
            throw err;
        }

        const detail = err instanceof Error ? err.message : String(err);
        return viaHeaders(`no usable OAuth token (${detail})`, { oauthFailure: detail });
    }

    const { token, refreshed: tokenRefreshed } = resolved;

    if (tokenRefreshed) {
        logger.debug(`${tag} token was refreshed before fetch`);
    }

    if (anchorDue) {
        // Mutates `account` in place on success, so the plan check below sees
        // the fresh reading — this is the recovery path for a renewed plan.
        await refreshSubscriptionProfile(account, token, now);
    }

    if (!planAllowsClaudeCode(account)) {
        throw new PollSuppressedError(planReason(account));
    }

    try {
        const usage = await fetchUsage(token, signal, account.name, { probe });
        return { ...identityOf(account), usage } satisfies AccountUsage;
    } catch (err) {
        // A probe stops here: the unlock below SPENDS the single-use refresh grant, and
        // diagnosing an account must never be the thing that rotates its credential.
        if (!(err instanceof RetryableApiError) || probe || args.orgBlocked?.has(account.name)) {
            logger.debug(`${tag} fetch failed: ${err instanceof Error ? err.message : err}`);
            throw err;
        }

        // The usage endpoint allows exactly 5 requests per access token
        // (verified empirically 2026-07-11: fresh token = 5x 200 then 429,
        // no refill, strictly per-token). Rotating the token on 429 is the
        // intended unlock — resolveAccountToken's on-disk staleAccessToken
        // check keeps concurrent consumers to one rotation per exhausted
        // token. 401 (token rejected) takes the same path.
        logger.debug(`${tag} got ${err.statusCode}, attempting force-refresh`);

        let freshToken: string;
        let refreshed: boolean;

        try {
            ({ token: freshToken, refreshed } = await resolveAccountToken(account.id, {
                staleAccessToken: token,
                forceRefresh: true,
            }));
        } catch (refreshErr) {
            // A dead refresh token (invalid_grant / cooldown) must not
            // upgrade a routine 429 into a hard auth error. The access
            // token still answers once the limit clears — appending the
            // refresh failure put `invalid_grant` in the row, and the
            // ranker then marked a live account login-expired until the
            // next 200. A 401 is already an auth failure; only that one
            // keeps the refresh detail.
            const detail = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
            logger.debug(`${tag} token refresh after ${err.statusCode} failed: ${detail}`);

            // The OAuth pair is dead; a long-lived token is a separate grant and still reads the two
            // windows. The failure rides along, so the gate still backs the dead refresh off.
            if (longLived) {
                return viaHeaders(`usage endpoint ${err.statusCode}, then the refresh failed (${detail})`, {
                    oauthFailure: detail,
                });
            }

            if (err.statusCode === 429) {
                throw err;
            }

            throw new RetryableApiError(err.statusCode, `${err.message} (token refresh failed: ${detail})`);
        }

        if (!refreshed) {
            logger.debug(`${tag} force-refresh did not produce a new token, re-throwing ${err.statusCode}`);
            throw err;
        }

        logger.debug(`${tag} retrying with refreshed token`);
        const usage = await fetchUsage(freshToken, signal, account.name, { probe });
        return { ...identityOf(account), usage } satisfies AccountUsage;
    }
}

export async function fetchAllAccountsUsage(opts: FetchAllAccountsOptions = {}): Promise<AccountUsage[]> {
    const { accountFilter, signal } = opts;
    const { AiConfigStore } = await import("@genesiscz/utils/ai/config/AiConfigStore");
    let accounts = (await AiConfigStore.load()).accounts({ provider: "anthropic-sub" });

    if (typeof accountFilter === "string") {
        accounts = accounts.filter((a) => a.name === accountFilter);
    } else if (Array.isArray(accountFilter)) {
        const filterSet = new Set(accountFilter);
        accounts = accounts.filter((a) => filterSet.has(a.name));
    }

    // Logged-out accounts (no OAuth pair — e.g. after `tools claude logout`)
    // are invisible to polling: they can't fetch usage and would only render
    // permanent error rows.
    // Presence of the credential is metadata: no vault read decides who is logged out.
    const loggedIn = (a: AccountEntry) => Boolean(a.credentials.accessToken || a.credentials.refreshToken);
    const loggedOut = accounts.filter((a) => !loggedIn(a));
    if (loggedOut.length > 0) {
        logger.debug(`[usage] skipping logged-out account(s): ${loggedOut.map((a) => a.name).join(", ")}`);
        accounts = accounts.filter(loggedIn);
    }

    if (accounts.length === 0) {
        return [];
    }

    logger.debug(`[usage] polling ${accounts.length} account(s): ${accounts.map((a) => a.name).join(", ")}`);

    const now = Date.now();
    const storedGate = await loadPollGate(ANTHROPIC_SUB);
    // Pruning is only safe on an UNFILTERED poll: a filtered one knows nothing
    // about the accounts it excluded and would wipe their backoff.
    const gate =
        accountFilter === undefined
            ? pruneGate(
                  storedGate,
                  accounts.map((a) => a.name)
              )
            : storedGate;
    // A prune that dropped entries is itself a reason to rewrite the file.
    let gateDirty = Object.keys(gate).length !== Object.keys(storedGate).length;

    const results = await Promise.allSettled(
        accounts.map((account) => pollAccount({ account, gate, now, signal, orgBlocked: opts.orgBlocked }))
    );

    const gateSuccesses: string[] = [];
    const gateFailures: Array<{ account: string; reason: string; transport?: boolean }> = [];

    const usages = results.map((r, i) => {
        const account = accounts[i];

        if (r.status === "fulfilled") {
            if (gate[account.name]) {
                gateSuccesses.push(account.name);
                gateDirty = true;
            }

            return r.value;
        }

        const suppressed = r.reason instanceof PollSuppressedError;
        const reason = suppressed ? suppressedReason(r.reason) : String(r.reason);

        if (suppressed) {
            logger.debug(`[usage:${account.name}] not polled: ${reason}`);
        } else {
            // Classified from the thrown Error, not the string: a dropped wifi
            // must not ratchet an account-level block (see poll-gate).
            gateFailures.push({
                account: account.name,
                reason: String(r.reason),
                transport: isTransportFailure(r.reason),
            });
            gateDirty = true;

            // Only the FIRST failure in a streak is worth a console line. After
            // that the backoff is doing its job and repeating the same error
            // every minute just pollutes whatever TUI happens to be running.
            const repeat = failureStreak(gate[account.name]) > 0;
            const line = `[usage:${account.name}] fetch failed: ${reason}`;

            if (repeat) {
                logger.debug(line);
            } else {
                logger.error(line);
            }
        }

        return {
            ...identityOf(account),
            error: reason,
            orgBlocked: isSubscriptionExpiredError(reason) || opts.orgBlocked?.has(account.name),
        } satisfies AccountUsage;
    });

    if (gateDirty) {
        await applyPollGateOutcomes({
            provider: ANTHROPIC_SUB,
            successes: gateSuccesses,
            failures: gateFailures,
            now,
            knownAccounts: accountFilter === undefined ? accounts.map((a) => a.name) : undefined,
        });
    }

    return usages;
}

function suppressedReason(err: PollSuppressedError): string {
    if (err.retryAt <= 0) {
        return err.message;
    }

    return `${err.message} (paused until ${new Date(err.retryAt).toISOString()})`;
}
