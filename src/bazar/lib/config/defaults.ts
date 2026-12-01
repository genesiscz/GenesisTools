import type { BazarConfig, NotifyThrottle, ProfileNotifyConfig } from "@app/bazar/lib/config/types";

export const DEFAULT_THROTTLE: NotifyThrottle = {
    maxPerRun: 5,
    maxPerDay: 25,
    perListingCooldownMinutes: 60,
    perSellerPerHour: 3,
    freshWithinHours: 6,
    digestOverflow: true,
};

export const DEFAULT_PROFILE_NOTIFY: ProfileNotifyConfig = {
    rules: [],
    throttle: DEFAULT_THROTTLE,
    health: { afterFailedRuns: 3 },
};

/** Design 8. Search "ps5" in the console category and classify locally: no "ps5 pro" query, no price filter. */
export const DEFAULT_CONFIG: BazarConfig = {
    schemaVersion: 1,
    global: {
        run: { confirmPerRun: 40, detailPerRun: 20, minRowsShare: 0.5, maxSkipShare: 0.2 },
        http: { timeoutMs: 20_000 },
        snapshots: { keepAllDays: 14, keepDailyDays: 365 },
        requestLog: { enabled: true, keepDays: 7 },
    },
    sources: {
        bazos: {
            enabled: true,
            route: "api",
            pacing: { minGapMs: 3000, jitterMs: 1500, cooldownMinutes: 10 },
            sweep: { everyMinutes: 15, fullEveryMinutes: 180 },
            options: { pageLimit: 210, appUserAgent: false },
        },
        sbazar: { enabled: true, sweep: { everyMinutes: 15, fullEveryMinutes: 60 }, options: { pageLimit: 200 } },
        datart: { enabled: true, sweep: { everyMinutes: 15, fullEveryMinutes: 0 }, options: {} },
    },
    profiles: {
        ps5: {
            enabled: true,
            targets: ["ps5_pro"],
            queries: {
                bazos: [{ section: "PC", category: 25, query: "ps5" }],
                sbazar: [{ phrase: "ps5", categoryId: 816 }],
                datart: [{ urls: ["https://www.datart.cz/herni-konzole-playstation-5.html"] }],
            },
            bands: { ps5_pro: { minCzk: 25_000, maxCzk: 45_000 }, ps5_slim: { minCzk: 8000, maxCzk: 21_000 } },
            notify: {
                rules: [
                    {
                        id: "new-pro",
                        events: ["created", "relisted"],
                        classes: ["ps5_pro"],
                        minConfidence: 0.6,
                        price: { maxCzk: 36_000, includeUnknown: true },
                    },
                    { id: "pro-drop", events: ["price_changed"], classes: ["ps5_pro"], minDropPercent: 3 },
                    { id: "pro-restock", events: ["restocked"], classes: ["ps5_pro"], timeSensitive: true },
                ],
                throttle: DEFAULT_THROTTLE,
                health: { afterFailedRuns: 3 },
            },
        },
    },
};
