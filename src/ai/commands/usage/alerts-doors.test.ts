import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentSessionRow } from "@app/ai/lib/sessions/agent-session-rows";
import { withSessionCost } from "@app/ai/lib/sessions/session-cost";
import { ackAlerts, queryAlertRules, queryAlerts, testAlertRule } from "@app/ai/lib/usage/alerts-query";
import { recordRoundAndAlert } from "@app/ai/lib/usage/alerts-tick";
import { queryBudgets, removeBudget, setBudget } from "@app/ai/lib/usage/budgets-query";
import { digestDays, mergeDigestRows } from "@app/ai/lib/usage/digest-query";
import { queryEvents } from "@app/ai/lib/usage/events-query";
import { queryHealth, querySeries } from "@app/ai/lib/usage/limits-query";
import { mergeAlertsConfig } from "@genesiscz/utils/ai/usage/alerts/config";
import { UsageAlertsStore } from "@genesiscz/utils/ai/usage/alerts/log";
import type { AlertChannel, AlertChannelTable, StoredAlert } from "@genesiscz/utils/ai/usage/alerts/types";
import { UsageQueryError } from "@genesiscz/utils/ai/usage/contract";
import { UsageEventsStore } from "@genesiscz/utils/ai/usage/events/store";
import { PollRunsStore } from "@genesiscz/utils/ai/usage/poll-runs/store";
import type { DailyRow } from "@genesiscz/utils/ai/usage/rollup/daily";
import type { UsageDashboardConfig } from "@genesiscz/utils/ai/usage-poll/dashboard-config";
import { UsageLimitsDb } from "@genesiscz/utils/ai/usage-poll/limits-db";
import { removeDbFile } from "@genesiscz/utils/fs";
import { aiSessionReportCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { SafeJSON } from "@genesiscz/utils/json";
import { tmpdir } from "@genesiscz/utils/paths";
import { Storage } from "@genesiscz/utils/storage/storage";

/**
 * The doors of steps U5 to U7 over a migrated store file: each answers its `usage.<verb>@1` envelope through a
 * read-only connection, the diagnostics never write, and `ack` is the one verb that does. Handles are invented.
 */

const NOW = new Date("2026-11-03T10:00:00.000Z");
let counter = 0;
let path: string;
let limits: UsageLimitsDb;

function readOnly(): Database {
    return new Database(path, { readonly: true });
}

function dashboard(alerts: Parameters<typeof mergeAlertsConfig>[0] = {}): UsageDashboardConfig {
    return {
        refreshInterval: 60,
        prominentBuckets: {},
        hiddenBuckets: {},
        hiddenAccounts: [],
        defaultTab: 0,
        historyLayout: "stacked",
        notifications: { enabled: true, inTui: true, macos: true, sound: "Purr" },
        alerts: mergeAlertsConfig(alerts),
        budgets: { global: {}, providers: {} },
        providers: {},
        dataRetentionDays: 30,
        paceScope: "pooled",
    };
}

function alert(store: UsageAlertsStore, account: string, firedAt: Date): StoredAlert {
    return store.insert(
        {
            rule: "threshold",
            provider: "anthropic-sub",
            accountId: `acc_${account}`,
            accountName: account,
            windowKind: "session",
            windowKey: "five_hour",
            dedupeKey: `threshold:anthropic-sub:acc_${account}:five_hour`,
            cycle: "2026-11-03T13:00:00.000Z",
            severity: 80,
            level: "critical",
            title: "AI Usage Alert",
            message: `${account}: 5h 85%`,
        },
        { firedAt, channels: ["macos"] }
    );
}

beforeEach(() => {
    path = join(tmpdir(), `ai-usage-doors-${process.pid}-${++counter}.sqlite`);
    limits = new UsageLimitsDb(path);
});

afterEach(() => {
    limits.close();
    removeDbFile(path);
});

describe("tools ai usage alerts", () => {
    test("list answers usage.alerts@1 with the open count, filtered by rule and account", async () => {
        const store = new UsageAlertsStore(limits.connection());
        alert(store, "work", new Date(NOW.getTime() - 60_000));
        alert(store, "shop", new Date(NOW.getTime() - 120_000));

        const envelope = await queryAlerts({ account: ["work"], rule: ["threshold"] }, { open: readOnly, now: NOW });

        expect(envelope.schema).toBe("usage.alerts@1");
        expect(envelope.data.unacked).toBe(1);
        expect(envelope.data.alerts.map((row) => row.accountName)).toEqual(["work"]);
        expect(envelope.selector.accounts).toEqual([
            { provider: "anthropic-sub", accountId: "acc_work", accountName: "work" },
        ]);
    });

    test("an unknown rule is refused with the value list", async () => {
        const refusal = await queryAlerts({ rule: ["nope"] }, { open: readOnly, now: NOW }).catch(
            (err: unknown) => err
        );

        expect(refusal).toBeInstanceOf(UsageQueryError);
        expect(refusal).toMatchObject({ details: { given: "nope", enumFlag: { flag: "--rule" } } });
    });

    test("ack marks the named alerts once and refuses a call with nothing to acknowledge", () => {
        const store = new UsageAlertsStore(limits.connection());
        const first = alert(store, "work", NOW);
        alert(store, "shop", NOW);

        expect(ackAlerts({ ids: [String(first.id)] }, { db: limits, now: NOW }).data).toEqual({ acked: 1 });
        expect(ackAlerts({ ids: [], all: true }, { db: limits, now: NOW }).data).toEqual({ acked: 1 });
        expect(() => ackAlerts({ ids: [] }, { db: limits, now: NOW })).toThrow(UsageQueryError);
        expect(() => ackAlerts({ ids: ["x"] }, { db: limits, now: NOW })).toThrow(UsageQueryError);
    });

    test("rules shows each rule's settings as they apply, with the providers that turn it off", async () => {
        const config = dashboard({ providers: { "openai-sub": { rules: { "rate-limited": { enabled: false } } } } });
        const envelope = await queryAlertRules({ config: async () => config, now: NOW });
        const rateLimited = envelope.data.rules.find((rule) => rule.id === "rate-limited");

        expect(envelope.schema).toBe("usage.alerts.rules@1");
        expect(envelope.data.rules.map((rule) => rule.id)).toEqual([
            "threshold",
            "predicted-exhaust",
            "limit-state-change",
            "health",
            "rate-limited",
            "budget",
        ]);
        expect(rateLimited).toMatchObject({ enabled: true, channels: ["inbox"], offFor: ["openai-sub"] });
        expect(rateLimited?.settings).toEqual({ count: 3, windowMinutes: 10 });
    });

    test("test judges one rule without recording, and --send tries the rule's channels", async () => {
        new PollRunsStore(limits.connection()).recordRound(
            [
                {
                    snapshot: {
                        provider: "anthropic-sub",
                        accountId: "acc_work",
                        accountName: "work",
                        fetchedAt: "",
                        limits: [],
                    },
                    source: "endpoint",
                },
            ],
            new Date(NOW.getTime() - 40 * 60_000)
        );
        const delivered: StoredAlert[] = [];
        const inbox: AlertChannel = {
            id: "inbox",
            interrupts: false,
            deliver: async (card) => void delivered.push(card),
        };
        const macos: AlertChannel = { id: "macos", interrupts: true, deliver: async () => {} };
        const channels: AlertChannelTable = { inbox, macos };
        const config = dashboard({ rules: { health: { channels: ["inbox"] } } });

        const envelope = await testAlertRule(
            "health",
            { send: true },
            { open: readOnly, now: NOW, config: async () => config, channels }
        );

        expect(envelope.schema).toBe("usage.alerts.test@1");
        expect(envelope.data.candidates.map((candidate) => [candidate.dedupeKey, candidate.fires])).toEqual([
            ["health:poller-down", true],
        ]);
        expect(envelope.data.sent).toEqual(["inbox"]);
        expect(delivered.map((card) => card.title)).toEqual(["Usage was not measured"]);
        expect(new UsageAlertsStore(limits.connection()).hasRule("health")).toBe(false);
    });
});

describe("tools ai usage alerts test --account", () => {
    test("an event-backed rule reports and sends only the selected account's findings", async () => {
        const events = new UsageEventsStore(limits.connection());

        for (const account of ["work", "shop"]) {
            for (const minute of [8, 5, 2]) {
                events.insert({
                    provider: "openai-sub",
                    accountName: account,
                    source: "ai-proxy",
                    kind: "rate-limited",
                    at: new Date(NOW.getTime() - minute * 60_000),
                });
            }
        }

        const delivered: StoredAlert[] = [];
        const inbox: AlertChannel = {
            id: "inbox",
            interrupts: false,
            deliver: async (card) => void delivered.push(card),
        };
        const channels: AlertChannelTable = {
            inbox,
            macos: { id: "macos", interrupts: true, deliver: async () => {} },
        };
        const config = dashboard({ rules: { "rate-limited": { channels: ["inbox"] } } });

        const envelope = await testAlertRule(
            "rate-limited",
            { account: ["work"], send: true },
            { open: readOnly, now: NOW, config: async () => config, channels }
        );

        expect(envelope.data.candidates.map((candidate) => candidate.accountName)).toEqual(["work"]);
        expect(delivered.map((card) => card.accountName)).toEqual(["work"]);
    });
});

describe("tools ai usage events and limits health", () => {
    test("events answers usage.events@1 with counts per kind", async () => {
        const store = new UsageEventsStore(limits.connection());
        store.insert({
            provider: "anthropic-sub",
            accountName: "work",
            source: "usage-client",
            kind: "usage-429",
            at: NOW,
        });
        store.bumpHourly({
            provider: "anthropic-sub",
            accountName: "work",
            model: "haiku",
            source: "probe-budget",
            kind: "probe",
            day: "2026-11-03",
            by: 4,
            at: NOW,
        });

        const envelope = await queryEvents({ since: "1h" }, { open: readOnly, now: new Date(NOW.getTime() + 60_000) });

        expect(envelope.schema).toBe("usage.events@1");
        expect(envelope.data.counts).toEqual({ "usage-429": 1, probe: 4 });
        expect(envelope.window?.label).toBe("since 1h");
    });

    test("a bad --agg suggests the whole series command once, from the CLI or with no argv", async () => {
        const argv = process.argv;
        const suggestion = async () => {
            const err = await querySeries({ agg: "median" }).catch((error: unknown) => error);
            return err instanceof UsageQueryError ? err.message : "";
        };

        try {
            process.argv = ["bun", "tools", "usage", "limits", "series", "--agg", "median"];
            expect(await suggestion()).toContain("tools ai usage limits series --agg last");
            expect(await suggestion()).not.toContain("usage usage");
            process.argv = ["bun", "mcp"];
            expect(await suggestion()).toContain("tools ai usage limits series --agg last");
        } finally {
            process.argv = argv;
        }
    });

    test("a missing store is a warning on every diagnostic door, never a crash", async () => {
        const none = () => undefined;

        expect((await queryEvents({}, { open: none, now: NOW })).warnings.map((w) => w.code)).toEqual(["no-store"]);
        expect((await queryAlerts({}, { open: none, now: NOW })).warnings.map((w) => w.code)).toEqual(["no-store"]);

        const health = await queryHealth({}, { open: none, now: NOW, heartbeatAgeMs: () => null });

        expect(health.schema).toBe("usage.limits.health@1");
        expect(health.warnings.map((w) => w.code)).toEqual(["daemon-down", "no-runs"]);
    });

    test("health reads the recorded rounds through the read-only connection", async () => {
        new PollRunsStore(limits.connection()).recordRound(
            [
                {
                    snapshot: {
                        provider: "anthropic-sub",
                        accountId: "acc_work",
                        accountName: "work",
                        fetchedAt: "",
                        limits: [],
                    },
                    source: "endpoint",
                },
            ],
            new Date(NOW.getTime() - 60_000)
        );

        const work = {
            id: "acc_work",
            name: "work",
            provider: "anthropic-sub",
            enabled: true,
            billing: { mode: "subscription" as const },
            credentials: {},
            useEnvApiKey: false,
        };
        const health = await queryHealth(
            { since: "1h", provider: ["anthropic-sub"] },
            { open: readOnly, now: NOW, heartbeatAgeMs: () => 20_000, accounts: async () => [work] }
        );

        expect(health.data.daemon).toEqual({
            heartbeatAgeMs: 20_000,
            alive: true,
            lastRoundAt: new Date(NOW.getTime() - 60_000).toISOString(),
        });
        expect(health.warnings).toEqual([]);
        // The read path: the selected account's runs through the SQL bound, and its current state.
        expect(health.data.accounts.map((account) => [account.accountName, account.outcome])).toEqual([["work", "ok"]]);
        expect(health.data.accounts[0].coveragePct).toBeGreaterThan(0);
    });
});

describe("the daemon tick", () => {
    test("records the round's runs, seeds from the old trackers on the first tick, and fires only what is new", async () => {
        const delivered: StoredAlert[] = [];
        const macos: AlertChannel = {
            id: "macos",
            interrupts: true,
            deliver: async (card) => void delivered.push(card),
        };
        const inbox: AlertChannel = {
            id: "inbox",
            interrupts: false,
            deliver: async (card) => void delivered.push(card),
        };
        const window = (key: string, kind: "session" | "weekly", percent: number) => ({
            key,
            label: key,
            kind,
            percentUsed: percent,
            resetsAt: "2026-11-03T13:00:00.000Z",
        });
        const work = {
            provider: "anthropic-sub",
            accountId: "acc_work",
            accountName: "work",
            fetchedAt: NOW.toISOString(),
            limits: [window("five_hour", "session", 85), window("seven_day", "weekly", 45)],
        };
        const tick = (now: Date) =>
            recordRoundAndAlert({
                db: limits,
                snapshots: [work],
                config: dashboard(),
                storage: new Storage("ai-usage"),
                now,
                channels: { macos, inbox },
                // The notifier already announced 80 % on the 5h window this cycle; the weekly one never.
                trackers: async () => ({
                    "acc_work:five_hour": {
                        lastNotifiedThreshold: 80,
                        lastResetEpoch: Date.parse("2026-11-03T13:00:00.000Z"),
                    },
                }),
            });

        const first = await tick(NOW);

        expect(first.runs).toEqual({ extended: 0, started: 1 });
        expect(first.seeded).toBe(1);
        expect(first.fired.map((alert) => `${alert.windowKey}@${alert.severity}`)).toEqual(["seven_day@40"]);

        const second = await tick(new Date(NOW.getTime() + 60_000));

        expect(second).toMatchObject({ runs: { extended: 1, started: 0 }, seeded: 0, fired: [] });
        expect(delivered.map((card) => card.windowKey)).toEqual(["seven_day"]);
    });

    const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
    const workSnapshot = (now: Date) => ({
        provider: "anthropic-sub",
        accountId: "acc_work",
        accountName: "work",
        fetchedAt: now.toISOString(),
        limits: [],
    });
    /** One daemon tick of the `work` account with no windows; `fail` makes its alert pass throw after the poll run. */
    const tick = ({ now, fail = false }: { now: Date; fail?: boolean }) => {
        const quiet: AlertChannel = { id: "inbox", interrupts: false, deliver: async () => {} };

        return recordRoundAndAlert({
            db: limits,
            snapshots: [workSnapshot(now)],
            config: dashboard(),
            storage: new Storage("ai-usage"),
            now,
            channels: { macos: { ...quiet, id: "macos" }, inbox: quiet },
            trackers: async () => {
                if (fail) {
                    throw new Error("tracker file unreadable");
                }

                return {};
            },
        });
    };
    const refusedProbe = (when: Date) =>
        new UsageEventsStore(limits.connection()).insert({
            provider: "anthropic-sub",
            accountName: "work",
            model: "haiku",
            source: "probe-budget",
            kind: "probe-refused",
            detail: "the account probe budget of 7 days is spent",
            at: when,
        });

    test("a tick whose alert pass failed leaves its events to the next pass", async () => {
        expect((await tick({ now: at(0) })).fired).toEqual([]);
        refusedProbe(at(30));
        await expect(tick({ now: at(60), fail: true })).rejects.toThrow("tracker file unreadable");

        const next = await tick({ now: at(120) });

        expect(next.fired.map((alert) => alert.dedupeKey)).toEqual(["health:probe-budget:anthropic-sub:work:haiku"]);
        expect((await tick({ now: at(180) })).fired).toEqual([]);
    });

    test("an alert pass that fails before any pass finished leaves its events to the next pass", async () => {
        // An older build polled, so a poll run exists, but no alert pass ever recorded its cursor.
        new PollRunsStore(limits.connection()).recordRound(
            [{ snapshot: workSnapshot(at(0)), source: "endpoint" }],
            at(0)
        );
        refusedProbe(at(30));
        await expect(tick({ now: at(60), fail: true })).rejects.toThrow("tracker file unreadable");

        const next = await tick({ now: at(120) });

        expect(next.fired.map((alert) => alert.dedupeKey)).toEqual(["health:probe-budget:anthropic-sub:work:haiku"]);
    });

    test("events older than the event lookback but after the cursor still reach the pass that catches up", async () => {
        const hours = (n: number) => at(n * 3600);

        expect((await tick({ now: at(0) })).fired).toEqual([]);
        refusedProbe(hours(3));
        // Every pass fails for over an hour after the refusal, so it falls out of the one-hour event lookback.
        await expect(tick({ now: hours(3.1), fail: true })).rejects.toThrow("tracker file unreadable");
        await expect(tick({ now: hours(4.15), fail: true })).rejects.toThrow("tracker file unreadable");

        const next = await tick({ now: hours(4.2) });

        expect(next.fired.map((alert) => alert.dedupeKey)).toEqual(["health:probe-budget:anthropic-sub:work:haiku"]);
    });

    test("the very first tick failing leaves the events before it to the next pass", async () => {
        refusedProbe(at(30));
        await expect(tick({ now: at(60), fail: true })).rejects.toThrow("tracker file unreadable");

        const next = await tick({ now: at(120) });

        expect(next.fired.map((alert) => alert.dedupeKey)).toEqual(["health:probe-budget:anthropic-sub:work:haiku"]);
    });
});

describe("tools ai usage budgets and digest", () => {
    test("a spend target is set and removed through the config store, and list shows it with today's spend", async () => {
        await setBudget({ spendDaily: "30" });
        const listed = await queryBudgets({}, { now: NOW, open: () => undefined, todaySpend: async () => [] });

        expect(listed.schema).toBe("usage.budgets@1");
        expect(listed.data.spend).toEqual([{ scope: "global", dailyUsd: 30, todayUsd: 0, ratio: 0 }]);

        await removeBudget({ spend: true });
        const after = await queryBudgets({}, { now: NOW, open: () => undefined, todaySpend: async () => [] });

        expect(after.data.spend).toEqual([]);
        await expect(setBudget({ kind: "daily" })).rejects.toThrow(UsageQueryError);
        // The account filter goes through the shared selector: an account nobody configured is refused, not empty.
        await expect(
            queryBudgets({ account: ["nobody"] }, { now: NOW, open: () => undefined, todaySpend: async () => [] })
        ).rejects.toThrow(UsageQueryError);
    });

    test("list answers from a history file the usage poll never reached: no usage_snapshots is no samples", async () => {
        await setBudget({ spendDaily: "30" });
        // Indexed session history, but no usage poll yet: the history file exists, its usage tables do not.
        const historyOnly = new Database(":memory:");

        try {
            const listed = await queryBudgets({}, { now: NOW, open: () => historyOnly, todaySpend: async () => [] });

            expect(listed.data.spend).toEqual([{ scope: "global", dailyUsd: 30, todayUsd: 0, ratio: 0 }]);
        } finally {
            await removeBudget({ spend: true });
        }
    });

    test("--day defaults to yesterday and --week to the Monday-to-Sunday week before this one", () => {
        expect(digestDays({ opts: {}, now: NOW, tz: "UTC" })).toEqual({ period: "day", days: ["2026-11-02"] });
        expect(digestDays({ opts: { week: true }, now: NOW, tz: "UTC" }).days).toEqual([
            "2026-10-26",
            "2026-10-27",
            "2026-10-28",
            "2026-10-29",
            "2026-10-30",
            "2026-10-31",
            "2026-11-01",
        ]);
        expect(digestDays({ opts: { week: "2026-11-05" }, now: NOW, tz: "UTC" }).days[0]).toBe("2026-11-02");
    });

    test("a finished day the rollup kept wins over a partly pruned rebuild; today and another zone's days do not", () => {
        const row = (day: string, peakPct: number, tz = "UTC"): DailyRow => ({
            provider: "anthropic-sub",
            accountId: "acc_work",
            accountName: "work",
            bucket: "five_hour",
            kind: "session",
            day,
            tz,
            startPct: 0,
            endPct: peakPct,
            peakPct,
            resets: 0,
            cyclesOver90: 0,
            readings: 1,
            minutesMeasured: 60,
            availability: "limited",
        });
        // 11-01 at the retention edge: the rollup kept its morning peak of 90, the readings left only 20.
        const merged = mergeDigestRows({
            fresh: [row("2026-11-01", 20), row("2026-11-03", 30)],
            stored: [row("2026-11-01", 90), row("2026-11-03", 10), row("2026-10-31", 50, "Europe/Prague")],
            tz: "UTC",
            today: "2026-11-03",
        });

        expect(merged.rows.map((r) => [r.day, r.peakPct]).sort()).toEqual([
            ["2026-11-01", 90],
            ["2026-11-03", 30],
        ]);
        expect(merged.otherZones).toEqual(["Europe/Prague"]);

        // A slot that changed kind that day: the kept session row does not hide the fresh weekly one.
        const slot = mergeDigestRows({
            fresh: [{ ...row("2026-11-01", 5), kind: "weekly" }],
            stored: [row("2026-11-01", 90)],
            tz: "UTC",
            today: "2026-11-03",
        });

        expect(slot.rows.map((r) => [r.kind, r.peakPct]).sort()).toEqual([
            ["session", 90],
            ["weekly", 5],
        ]);
    });

    test("a session window takes no daily allowance: budgets set refuses it before writing", async () => {
        await expect(setBudget({ account: ["work"], kind: "session", daily: "10" })).rejects.toThrow(
            "--daily does not apply to a session window"
        );
    });

    test("a session report hint quotes the id, so a path-derived id never becomes shell syntax", () => {
        expect(aiSessionReportCommand("a1b2-c3")).toBe("tools ai sessions report a1b2-c3");
        expect(aiSessionReportCommand("x; rm -rf ~")).toBe("tools ai sessions report 'x; rm -rf ~'");
    });

    test("--week starts on the local Monday in a zone far from UTC", () => {
        for (const tz of ["Pacific/Kiritimati", "Pacific/Tongatapu", "Pacific/Pago_Pago"]) {
            const { days } = digestDays({ opts: { week: "2026-11-05" }, now: NOW, tz });

            expect({ tz, first: days[0], last: days.at(-1) }).toEqual({ tz, first: "2026-11-02", last: "2026-11-08" });
        }
    });
});

describe("tools ai usage sessions --cost", () => {
    test("adds only spentUsd, usdPerHour and coldRebuildUsd to a row, every other field kept as it was", async () => {
        const file = join(tmpdir(), `gt-session-cost-${process.pid}.jsonl`);
        const usage = {
            input_tokens: 0,
            output_tokens: 1_000_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        };
        await Bun.write(
            file,
            `${SafeJSON.stringify({ type: "assistant", timestamp: "2026-11-03T09:30:00Z", message: { id: "m1", model: "claude-sonnet-4-5", usage } })}\n`
        );
        const row: AgentSessionRow = {
            provider: "claude",
            sessionId: "s1",
            title: null,
            cwd: "/repo",
            cwdShort: "~/repo",
            project: null,
            mtime: NOW.getTime(),
            model: "claude-sonnet-4-5",
            account: null,
            filePath: file,
            contextTokens: 100_000,
            cacheLifetimeSec: 3600,
        };
        const [costed] = await withSessionCost([row], { now: NOW.getTime() });

        expect(Object.keys(costed ?? {}).filter((key) => !(key in row))).toEqual([
            "spentUsd",
            "usdPerHour",
            "coldRebuildUsd",
        ]);
        expect(costed).toMatchObject(row);
        expect(costed?.spentUsd).toBeGreaterThan(0);
        expect(costed?.usdPerHour).toBe(costed?.spentUsd ?? null);
        expect(costed?.coldRebuildUsd).toBeGreaterThan(0);
        removeDbFile(file);
    });

    test("a second ask reads only what the transcript gained, and an ask without a cache write leaves the store alone", async () => {
        const file = join(tmpdir(), `gt-session-cost-grow-${process.pid}.jsonl`);
        const path = `${file}.store.json`;
        const line = (id: string, at: string) =>
            `${SafeJSON.stringify({ type: "assistant", timestamp: at, message: { id, model: "claude-sonnet-4-5", usage: { input_tokens: 0, output_tokens: 1_000_000 } } })}\n`;
        const padding = `${" ".repeat(400)}\n`;
        const first = line("m1", "2026-11-03T05:00:00Z");
        const row: AgentSessionRow = {
            provider: "claude",
            sessionId: "s1",
            title: null,
            cwd: "/repo",
            cwdShort: "~/repo",
            project: null,
            mtime: NOW.getTime(),
            model: "claude-sonnet-4-5",
            account: null,
            filePath: file,
        };
        const ask = async (cacheWrite: boolean) => {
            const [costed] = await withSessionCost([row], { now: NOW.getTime(), path, cacheWrite });
            return costed;
        };

        await Bun.write(file, first + padding);
        const one = (await ask(false))?.spentUsd ?? 0;
        expect(one).toBeGreaterThan(0);
        expect(await Bun.file(path).exists()).toBe(false);
        await ask(true);

        const second = line("m2", "2026-11-03T09:30:00Z");
        await Bun.write(file, first + padding + second);
        const two = await ask(true);
        expect(two?.spentUsd).toBeCloseTo(one * 2, 6);
        expect(two?.usdPerHour).toBeCloseTo(one, 6);

        // The first line no longer holds a call, and the bytes before the cursor stay: the file was written anew.
        await Bun.write(file, `${" ".repeat(first.length - 1)}\n${padding}${second}`);
        expect((await ask(true))?.spentUsd).toBeCloseTo(one, 6);
        removeDbFile(file);
        removeDbFile(path);
    });

    test("calls that are read again behind a Grok call without a model are counted once", async () => {
        const folder = join(tmpdir(), `gt-session-cost-held-${process.pid}`);
        const updates = join(folder, "updates.jsonl");
        const path = join(folder, "store.json");
        const usage = { inputTokens: 1000, outputTokens: 1000 };
        const turn = (event: string, modelUsage?: Record<string, unknown>) =>
            `${SafeJSON.stringify({
                params: {
                    sessionId: "g1",
                    update: {
                        sessionUpdate: "turn_completed",
                        usage: { ...usage, ...(modelUsage ? { modelUsage } : {}) },
                    },
                    _meta: { eventId: event, agentTimestampMs: NOW.getTime() - 5 * 3_600_000 },
                },
            })}\n`;
        // More priced calls than stay replaceable, all older than an hour.
        const priced = Array.from({ length: 60 }, (_, i) => turn(`e${i}`, { "grok-4.6": usage }));
        await Bun.write(updates, turn("pending") + priced.join(""));
        const row: AgentSessionRow = {
            provider: "grok",
            sessionId: "g1",
            title: null,
            cwd: "/repo",
            cwdShort: "~/repo",
            project: null,
            mtime: NOW.getTime(),
            model: null,
            account: null,
            filePath: join(folder, "chat_history.jsonl"),
        };
        const ask = async () => (await withSessionCost([row], { now: NOW.getTime(), path }))[0]?.spentUsd;

        const first = await ask();
        expect(first).toBeGreaterThan(0);
        expect(await ask()).toBe(first ?? null);
        removeDbFile(path);
        removeDbFile(updates);
    });

    test("calls that never get a model do not pile up in the store", async () => {
        const folder = join(tmpdir(), `gt-session-cost-unnamed-${process.pid}`);
        const filePath = join(folder, "rollout-2026-11-03T04-00-00-thread.jsonl");
        const path = join(folder, "store.json");
        const calls = Array.from({ length: 60 }, (_, i) =>
            SafeJSON.stringify({
                timestamp: new Date(NOW.getTime() - 5 * 3_600_000 + i * 1000).toISOString(),
                type: "event_msg",
                payload: {
                    type: "token_count",
                    info: {
                        total_token_usage: { input_tokens: (i + 1) * 100, output_tokens: i + 1 },
                        last_token_usage: { input_tokens: 100, output_tokens: 1 },
                    },
                },
            })
        );
        await Bun.write(filePath, `${calls.join("\n")}\n`);
        const row: AgentSessionRow = {
            provider: "codex",
            sessionId: "c1",
            title: null,
            cwd: "/repo",
            cwdShort: "~/repo",
            project: null,
            mtime: NOW.getTime(),
            model: null,
            account: null,
            filePath,
        };
        await withSessionCost([row], { now: NOW.getTime(), path });
        const stored: { transcripts: Record<string, { recent: Array<{ model: string }> }> } =
            await Bun.file(path).json();
        const kept = stored.transcripts[filePath].recent;
        expect(kept.length).toBe(50);
        expect(kept[0].model).toBe("unknown");
        removeDbFile(path);
        removeDbFile(filePath);
    });
});
