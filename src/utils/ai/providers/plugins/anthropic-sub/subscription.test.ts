import { describe, expect, mock, spyOn, test } from "bun:test";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import {
    billingAnchor,
    formatCoarseSpan,
    formatCzechDateTime,
    formatRelativeSpan,
    formatRenewsAt,
    formatRenewsAtFull,
    isAnchorDue,
    nextRenewalDate,
    planAllowsClaudeCode,
    planRenewalWarning,
    refreshProfileWithLongLivedToken,
    refreshSubscriptionProfile,
} from "./subscription";

// Local time on purpose: nextRenewalDate builds candidates with the local-time
// Date constructor, so the anchors and expectations must share that frame.
const NOW = new Date(2026, 6, 24, 20, 0, 0);

describe("nextRenewalDate", () => {
    test("rolls forward to this month when the anchor day is still ahead", () => {
        const next = nextRenewalDate(new Date(2026, 0, 28, 9, 44).toISOString(), NOW);
        expect(next?.getMonth()).toBe(6);
        expect(next?.getDate()).toBe(28);
    });

    test("rolls to next month once the anchor day has passed", () => {
        const next = nextRenewalDate(new Date(2026, 0, 6, 9, 44).toISOString(), NOW);
        expect(next?.getMonth()).toBe(7);
        expect(next?.getDate()).toBe(6);
    });

    test("clamps a 31st anchor into a short month", () => {
        // From 2026-09-15, the next occurrence of a 31st anchor is September 30.
        const from = new Date(2026, 8, 15, 12, 0);
        const next = nextRenewalDate(new Date(2026, 0, 31, 9, 44).toISOString(), from);
        expect(next?.getMonth()).toBe(8);
        expect(next?.getDate()).toBe(30);
    });

    test("preserves seconds so a renewal seconds away does not skip a month", () => {
        const anchor = new Date(2026, 0, 24, 20, 0, 30);
        const next = nextRenewalDate(anchor.toISOString(), NOW);
        expect(next?.getMonth()).toBe(6);
        expect(next?.getSeconds()).toBe(30);
    });

    test("an anchor exactly at now rolls to next month (strictly future)", () => {
        const next = nextRenewalDate(new Date(2026, 0, 24, 20, 0, 0).toISOString(), NOW);
        expect(next?.getMonth()).toBe(7);
    });

    test("a malformed anchor yields null", () => {
        expect(nextRenewalDate("not-a-date", NOW)).toBeNull();
    });
});

describe("formatCoarseSpan", () => {
    test("days above 24h", () => {
        expect(formatCoarseSpan(NOW, new Date(NOW.getTime() + 28 * 86_400_000))).toBe("28d");
    });

    test("hours below a day", () => {
        expect(formatCoarseSpan(NOW, new Date(NOW.getTime() + 7 * 3_600_000))).toBe("7h");
    });

    test("minutes in the last hour", () => {
        expect(formatCoarseSpan(NOW, new Date(NOW.getTime() + 12 * 60_000))).toBe("12m");
    });

    test("a past target floors at one minute rather than going negative", () => {
        expect(formatCoarseSpan(NOW, new Date(NOW.getTime() - 5_000))).toBe("1m");
    });
});

describe("formatRelativeSpan", () => {
    test("days and hours", () => {
        expect(formatRelativeSpan(NOW, new Date(NOW.getTime() + 28 * 86_400_000 + 21 * 3_600_000))).toBe("28d 21h");
    });

    test("hours and minutes", () => {
        expect(formatRelativeSpan(NOW, new Date(NOW.getTime() + 5 * 3_600_000 + 20 * 60_000))).toBe("5h 20m");
    });
});

describe("formatCzechDateTime", () => {
    test("pads day, month, hour and minute", () => {
        expect(formatCzechDateTime(new Date(2026, 7, 6, 9, 4))).toBe("06.08.2026 09:04");
    });
});

describe("billingAnchor", () => {
    test("a manual day wins over the profile signup and a reactivation", () => {
        expect(
            billingAnchor({
                subscriptionCreatedAt: "2024-09-24T20:25:12.466Z",
                subscriptionReactivatedAt: "2026-06-01T00:00:00.000Z",
                subscriptionAnchorOverride: "2026-07-07T10:00:00.000Z",
            })
        ).toBe("2026-07-07T10:00:00.000Z");
    });

    test("a reactivation we watched beats a signup stamp that never moves", () => {
        expect(
            billingAnchor({
                subscriptionCreatedAt: "2024-09-24T20:25:12.466Z",
                subscriptionReactivatedAt: "2026-07-07T10:00:00.000Z",
            })
        ).toBe("2026-07-07T10:00:00.000Z");
    });
});

describe("formatRenewsAt / formatRenewsAtFull", () => {
    test("the projection is marked as one, and the last week is a warning", () => {
        const anchor = new Date(2026, 0, 28, 9, 44).toISOString();
        expect(formatRenewsAt(anchor, NOW)).toBe("ends ~28.07");
        expect(formatRenewsAtFull(anchor, NOW)).toContain("ends ~28.07.2026");
        expect(planRenewalWarning(anchor, NOW)).toMatch(/^⚠ plan ends ~28\.07 \(in ~\d+d\)$/);
        expect(planRenewalWarning(new Date(2026, 0, 6, 9, 44).toISOString(), NOW)).toBeNull();
        expect(formatRenewsAt(undefined, NOW)).toBeNull();
    });
});

describe("planAllowsClaudeCode: a contradicted reading", () => {
    // Observed on a live account, 2026-08-29. Its refresh grant was dead, so the profile
    // re-read that would have noticed the renewal could never run and the stale
    // "claude_free (canceled)" sustained itself indefinitely.
    test("a live probe overrides a stored dead plan", () => {
        expect(
            planAllowsClaudeCode({
                subscriptionPlan: "claude_free",
                subscriptionStatus: "canceled",
                planContradictedAt: 2000,
            })
        ).toBe(true);
    });

    test("a profile read NEWER than the contradiction wins again", () => {
        // The account really did lapse after the probe saw it alive. The fresh
        // reading is authoritative; a stale contradiction must not outrank it.
        expect(
            planAllowsClaudeCode({
                subscriptionPlan: "claude_free",
                subscriptionStatus: "canceled",
                planContradictedAt: 2000,
                subscriptionCheckedAt: 3000,
            })
        ).toBe(false);
    });

    test("no contradiction leaves a dead plan dead", () => {
        expect(planAllowsClaudeCode({ subscriptionPlan: "claude_free", subscriptionStatus: "canceled" })).toBe(false);
    });

    test("a contradiction does not disturb a healthy account", () => {
        expect(planAllowsClaudeCode({ subscriptionPlan: "claude_max", subscriptionStatus: "active" })).toBe(true);
    });
});

describe("revalidateStalePlan", () => {
    test("a vault that cannot be read is an inconclusive probe, never a thrown poll", async () => {
        const security = await import("@genesiscz/utils/security");
        mock.module("@genesiscz/utils/security", () => ({
            ...security,
            resolveSecret: async () => {
                throw new Error("fixture: the vault is locked");
            },
        }));
        const { revalidateStalePlan } = await import("./subscription");
        const account: AccountEntry = {
            id: "acc_work",
            name: "work",
            provider: "anthropic-sub",
            enabled: true,
            billing: { mode: "subscription" },
            credentials: { longLivedToken: { type: "secure", path: "ai/acc_work/longLivedToken" } },
            useEnvApiKey: false,
            subscriptionPlan: "claude_free",
        };

        expect(await revalidateStalePlan(account)).toBe("unknown");
        expect(account.subscriptionPlan).toBe("claude_free");
    });
});

describe("a refused profile read and the anchor backoff", () => {
    const invented = (name: string): AccountEntry => ({
        id: `id-${name}`,
        name,
        provider: "anthropic-sub",
        credentials: {},
        enabled: true,
        billing: { mode: "subscription" },
        useEnvApiKey: false,
    });

    test("the long-lived read keeps its own daily stamp and leaves the account due for a re-check", async () => {
        const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 403 }));

        try {
            const longLived = invented("invented-long-lived");
            await refreshProfileWithLongLivedToken(longLived, "invented-token", NOW.getTime());

            expect(longLived.longLivedProfileFailedAt).toBe(NOW.getTime());
            expect(isAnchorDue(longLived, NOW.getTime())).toBe(true);

            const oauth = invented("invented-oauth");
            expect(await refreshSubscriptionProfile(oauth, "invented-token", NOW.getTime())).toBe(false);
            expect(isAnchorDue(oauth, NOW.getTime())).toBe(false);
        } finally {
            fetched.mockRestore();
        }
    });
});
