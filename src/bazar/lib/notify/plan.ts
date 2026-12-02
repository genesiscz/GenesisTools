import type { NotifyRule, NotifyThrottle } from "@app/bazar/lib/config/types";
import type { EventKind, Price } from "@app/bazar/lib/types";

/** One event as the planner sees it: the listing, its effective class and the price facts. */
export interface NotifyCandidate {
    eventId: number;
    runId: number;
    kind: EventKind;
    at: string;
    listingId: number;
    key: string;
    /** The first listing of a repost chain: the same seller posting the same Pro again does not ping again. */
    rootKey: string;
    sellerKey: string | null;
    class: string | null;
    confidence: number | null;
    flags: string[];
    price: Price;
    oldPrice: Price | null;
    title: string;
    url: string;
    locality: string | null;
    sourceLabel: string;
    /** The lowest price a channel already took for this root listing, the price-drop baseline (price_changed only). */
    lowestAnnouncedCzk: number | null;
}

/** A notification already reserved (sent, failed or with an unknown outcome). */
export interface SentRow {
    dedupeKey: string;
    ruleId: string;
    rootKey: string | null;
    sellerKey: string | null;
    reservedAt: string;
}

export interface PlannedNotification {
    dedupeKey: string;
    ruleId: string;
    timeSensitive: boolean;
    candidate: NotifyCandidate;
}

export type HoldReason =
    | "no_rule"
    | "low_confidence"
    | "price_above_max"
    | "price_unknown"
    | "not_a_drop"
    | "drop_too_small"
    | "stale"
    | "duplicate"
    | "listing_cooldown"
    | "seller_hourly_cap"
    | "daily_cap"
    | "run_cap";

export interface HeldEvent {
    eventId: number;
    key: string;
    kind: EventKind;
    ruleId: string | null;
    reason: HoldReason;
}

export interface NotifyPlan {
    profile: string;
    send: PlannedNotification[];
    /** Over maxPerRun with digestOverflow: one digest message carries them. */
    digest: PlannedNotification[];
    held: HeldEvent[];
}

function exactCzk(price: Price | null): number | null {
    return price?.kind === "exact" ? price.czk : null;
}

/** The listing's own flag: the listed amount is a reservation deposit, not the price of the console. */
export const DEPOSIT_PRICE_FLAG = "deposit_price";

/**
 * The price a rule may match on and a baseline may store. A deposit is not the price, so a listing flagged
 * deposit_price has none: a price ceiling never matches on it and it never counts as a drop.
 */
export function matchCzk(c: Pick<NotifyCandidate, "price" | "flags">): number | null {
    return c.flags.includes(DEPOSIT_PRICE_FLAG) ? null : exactCzk(c.price);
}

/** Dedupe key: created/relisted per root listing, restocked per flip run (G8), a price drop per new price. */
export function dedupeKeyFor(input: { profile: string; ruleId: string; candidate: NotifyCandidate }): string {
    const { profile, ruleId, candidate: c } = input;
    const base = `${profile}/${ruleId}/${c.rootKey}`;

    if (c.kind === "created" || c.kind === "relisted") {
        return base;
    }

    if (c.kind === "restocked") {
        return `${base}/run-${c.runId}`;
    }

    if (c.kind === "price_changed") {
        return `${base}/${exactCzk(c.price) ?? "unknown"}`;
    }

    return `${base}/${c.kind}/${c.eventId}`;
}

type RuleCheck = { ok: true } | { ok: false; reason: HoldReason };

function checkRule(rule: NotifyRule, c: NotifyCandidate): RuleCheck {
    if (rule.minConfidence !== undefined && (c.confidence ?? 0) < rule.minConfidence) {
        return { ok: false, reason: "low_confidence" };
    }

    if (rule.price) {
        const czk = matchCzk(c);

        if (czk === null && !rule.price.includeUnknown) {
            return { ok: false, reason: "price_unknown" };
        }

        if (czk !== null && rule.price.maxCzk !== undefined && czk > rule.price.maxCzk) {
            return { ok: false, reason: "price_above_max" };
        }
    }

    if (c.kind === "price_changed") {
        const next = matchCzk(c);
        // Measured from the lowest price the user was told, so small steps add up; the old price only before any
        // announcement.
        const base = c.lowestAnnouncedCzk ?? exactCzk(c.oldPrice);

        if (next === null || base === null || next >= base) {
            return { ok: false, reason: "not_a_drop" };
        }

        const dropPercent = ((base - next) / base) * 100;

        if (rule.minDropPercent !== undefined && dropPercent < rule.minDropPercent) {
            return { ok: false, reason: "drop_too_small" };
        }
    }

    return { ok: true };
}

/**
 * Pure. Matches each event against the rules (first matching rule wins), then applies the throttles in order:
 * freshness, dedupe against history, per-listing cooldown, per-seller hourly cap, daily cap, per-run cap (the
 * overflow goes to one digest when digestOverflow is on). sentToday counts messages (a digest is one); history holds
 * every earlier reservation, because a dedupe key never expires, while the throttles read only its recent rows. Returns what to send and, for every event it held back,
 * the reason.
 */
export function planNotifications(input: {
    profile: string;
    events: readonly NotifyCandidate[];
    rules: readonly NotifyRule[];
    throttle: NotifyThrottle;
    sentToday: number;
    history: readonly SentRow[];
    now: Date;
}): NotifyPlan {
    const { throttle, now } = input;
    const plan: NotifyPlan = { profile: input.profile, send: [], digest: [], held: [] };
    const nowMs = now.getTime();
    const knownKeys = new Set(input.history.map((h) => h.dedupeKey));
    const accepted: Array<{ rootKey: string; sellerKey: string | null; at: number }> = input.history.map((h) => ({
        rootKey: h.rootKey ?? "",
        sellerKey: h.sellerKey,
        at: Date.parse(h.reservedAt),
    }));
    let planned = 0;

    for (const c of [...input.events].sort((a, b) => a.eventId - b.eventId)) {
        const hold = (reason: HoldReason, ruleId: string | null) =>
            plan.held.push({ eventId: c.eventId, key: c.key, kind: c.kind, ruleId, reason });
        const rule = input.rules.find(
            (r) => r.events.includes(c.kind) && c.class !== null && r.classes.includes(c.class)
        );

        if (!rule) {
            hold("no_rule", null);
            continue;
        }

        const check = checkRule(rule, c);

        if (!check.ok) {
            hold(check.reason, rule.id);
            continue;
        }

        if (nowMs - Date.parse(c.at) > throttle.freshWithinHours * 3_600_000) {
            hold("stale", rule.id);
            continue;
        }

        const dedupeKey = dedupeKeyFor({ profile: input.profile, ruleId: rule.id, candidate: c });

        if (knownKeys.has(dedupeKey)) {
            hold("duplicate", rule.id);
            continue;
        }

        const cooldownFrom = nowMs - throttle.perListingCooldownMinutes * 60_000;

        if (accepted.some((a) => a.rootKey === c.rootKey && a.at >= cooldownFrom)) {
            hold("listing_cooldown", rule.id);
            continue;
        }

        const hourFrom = nowMs - 3_600_000;

        if (
            c.sellerKey !== null &&
            accepted.filter((a) => a.sellerKey === c.sellerKey && a.at >= hourFrom).length >= throttle.perSellerPerHour
        ) {
            hold("seller_hourly_cap", rule.id);
            continue;
        }

        const overflow = plan.send.length >= throttle.maxPerRun;
        // An item joining a digest that is already planned costs no new message, so the daily cap does not stop it.
        const messageCost = overflow && throttle.digestOverflow && plan.digest.length > 0 ? 0 : 1;

        if (messageCost > 0 && input.sentToday + planned >= throttle.maxPerDay) {
            hold("daily_cap", rule.id);
            continue;
        }

        const item: PlannedNotification = {
            dedupeKey,
            ruleId: rule.id,
            timeSensitive: rule.timeSensitive ?? false,
            candidate: c,
        };

        if (overflow && !throttle.digestOverflow) {
            hold("run_cap", rule.id);
            continue;
        }

        knownKeys.add(dedupeKey);
        accepted.push({ rootKey: c.rootKey, sellerKey: c.sellerKey, at: nowMs });

        if (!overflow) {
            plan.send.push(item);
            planned++;
            continue;
        }

        if (plan.digest.length === 0) {
            planned++;
        }

        plan.digest.push(item);
    }

    return plan;
}
