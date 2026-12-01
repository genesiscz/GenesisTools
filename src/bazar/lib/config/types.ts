import type { PacingConfig, SweepConfig } from "@app/bazar/lib/sources/types";
import type { EventKind } from "@app/bazar/lib/types";

/** The axes are the source and the profile. The channel axis stays in the notify config (tools notify). */
export interface BazarConfig {
    schemaVersion: 1;
    global: GlobalConfig;
    /** Keyed by source id. A source missing here runs on its own defaults. */
    sources: Record<string, SourceConfig>;
    /** Keyed by profile id. */
    profiles: Record<string, ProfileConfig>;
}

export interface GlobalConfig {
    run: {
        /** Probes per run for listings that left a complete read. */
        confirmPerRun: number;
        /** Detail fetches per run for unknown console candidates. */
        detailPerRun: number;
        minRowsShare: number;
        maxSkipShare: number;
    };
    http: { timeoutMs: number };
    snapshots: { keepAllDays: number; keepDailyDays: number };
    /** Every fetch in full (request, response headers and body, timing, error) under requests/<day>/. */
    requestLog: { enabled: boolean; keepDays: number };
}

/** The same meaning for every source. options is the source's own type, parsed by the source. */
export interface SourceConfig {
    enabled: boolean;
    route?: string;
    pacing?: Partial<PacingConfig>;
    sweep?: Partial<SweepConfig>;
    options?: unknown;
}

export interface ProfileConfig {
    enabled: boolean;
    targets?: string[];
    /** Per source id: the queries in that source's own shape. */
    queries: Record<string, unknown[]>;
    bands?: Record<string, { minCzk: number; maxCzk: number }>;
    notify: ProfileNotifyConfig;
}

export interface NotifyRule {
    id: string;
    events: EventKind[];
    classes: string[];
    minConfidence?: number;
    price?: { maxCzk?: number; includeUnknown: boolean };
    /** price_changed only: measured against the lowest price already announced for this listing. */
    minDropPercent?: number;
    timeSensitive?: boolean;
}

export interface NotifyThrottle {
    maxPerRun: number;
    maxPerDay: number;
    perListingCooldownMinutes: number;
    perSellerPerHour: number;
    freshWithinHours: number;
    digestOverflow: boolean;
}

export interface ProfileNotifyConfig {
    rules: NotifyRule[];
    throttle: NotifyThrottle;
    health: { afterFailedRuns: number };
}
