import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    appendFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { registerBuiltInPlugins } from "@genesiscz/utils/ai/providers/plugins";
import { CLAUDE_ALL_ACCOUNT_ID, UNBOUND_ACCOUNT_ID } from "@genesiscz/utils/ai/usage";
import { claudeDriver, codexDriver, grokDriver } from "@genesiscz/utils/ai/usage/spend/drivers";
import { isolateAgentHomeEnv, toolsHomeFixture } from "@genesiscz/utils/ai/usage/spend/drivers/test-env";
import {
    type BuildMonitorOptions,
    buildMonitorReport,
    findRecentTranscripts,
    localDayString,
    type MonitorReport,
    mondayOfWeek,
    readTail,
} from "@genesiscz/utils/ai/usage/spend/monitor";
import { DEFAULT_PRICING } from "@genesiscz/utils/ai/usage/spend/pricing";
import type { PricingTable } from "@genesiscz/utils/ai/usage/spend/types";
import { compressBytes } from "@genesiscz/utils/compress/zstd";
import { SafeJSON } from "@genesiscz/utils/json";
import { Storage } from "@genesiscz/utils/storage/storage";
import { monitorEnvelope } from "./register";

// CLAUDE_CONFIG_DIR / CODEX_HOME / GROK_HOME would drag real transcript trees
// into every fixture-home assertion below.
isolateAgentHomeEnv();

// claude-3-5-haiku (literal legacy rates): input $0.8/M, output $4/M, cacheWrite $1.0/M, cacheRead $0.08/M.
const MODEL = "claude-3-5-haiku";

function line(id: string, iso: string, usage: Record<string, number>): string {
    return `${SafeJSON.stringify({
        type: "assistant",
        timestamp: iso,
        cwd: "/tmp/proj",
        sessionId: "s1",
        message: { id, model: MODEL, usage },
    })}\n`;
}

describe("local time helpers", () => {
    test("localDayString uses local clock fields", () => {
        expect(localDayString(new Date(2026, 0, 5, 0, 30))).toBe("2026-01-05");
        expect(localDayString(new Date(2026, 11, 31, 23, 59))).toBe("2026-12-31");
    });

    test("mondayOfWeek returns the local Monday midnight (Monday week start)", () => {
        // 2026-08-27 is a Thursday; 2026-08-30 a Sunday — both map to Monday 2026-08-24.
        expect(localDayString(mondayOfWeek(new Date(2026, 7, 27, 15, 0)))).toBe("2026-08-24");
        expect(localDayString(mondayOfWeek(new Date(2026, 7, 30, 1, 0)))).toBe("2026-08-24");
        // A Monday maps to itself.
        expect(localDayString(mondayOfWeek(new Date(2026, 7, 24, 0, 0)))).toBe("2026-08-24");
        const monday = mondayOfWeek(new Date(2026, 7, 27, 15, 42));
        expect([monday.getHours(), monday.getMinutes()]).toEqual([0, 0]);
    });
});

describe("monitor report", () => {
    let home: string;
    let mainFile: string;
    let oldFile: string;

    // The suite writes real transcript trees; leaving them behind accumulates
    // across runs and lets one run's files leak into the next one's roots.
    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "ai-spend-monitor-"));
        const projDir = join(home, ".claude", "projects", "p1");
        const subDir = join(projDir, "subagents");
        const cfgDir = join(home, ".config", "claude", "projects", "p2");
        mkdirSync(subDir, { recursive: true });
        mkdirSync(cfgDir, { recursive: true });

        const now = new Date();
        const iso = now.toISOString();
        mainFile = join(projDir, "s1.jsonl");
        // msg-a duplicated with huge usage — dedup must keep the first.
        writeFileSync(
            mainFile,
            line("msg-a", iso, { input_tokens: 1_000_000 }) +
                line("msg-a", iso, { input_tokens: 999_000_000 }) +
                line("msg-b", iso, { output_tokens: 500_000, cache_read_input_tokens: 1_000_000 })
        );
        // Subagent transcript nests deeper — must be found by recursion.
        writeFileSync(join(subDir, "sub.jsonl"), line("msg-c", iso, { output_tokens: 100_000 }));
        // Second root: ~/.config/claude/projects.
        writeFileSync(join(cfgDir, "x.jsonl"), line("msg-d", iso, { input_tokens: 250_000 }));

        // A transcript last touched WAY before the week start must never be opened.
        oldFile = join(projDir, "old.jsonl");
        writeFileSync(oldFile, line("msg-old", "2026-01-01T10:00:00Z", { output_tokens: 900_000_000 }));
        const old = new Date("2026-01-02T00:00:00Z");
        utimesSync(oldFile, old, old);
    });

    test("a cache that cannot be written costs the next run a parse, never this run its report", () => {
        const storage = new Storage("ai-spend-unwritable");
        // A folder where the cache file belongs: the rename over it fails, as every write does on a full disk.
        mkdirSync(join(storage.getCacheDir(), "monitor-cache.json", "occupied"), { recursive: true });
        const options = { home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0, checkpointMs: 0 };

        expect(buildMonitorReport(options).today.cost).toBeCloseTo(3.48, 5);
        expect(buildMonitorReport(options).parsedFiles).toBe(3);
    });

    test("pins today/week numbers, skips the old file, recurses both roots", () => {
        const opened: string[] = [];
        const report = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            readTailFn: (path, _offset, _size) => {
                opened.push(path);

                return readFileSync(path, "utf8");
            },
        });

        // msg-a: 1M input = $0.80 · msg-b: 0.5M out = $2.00 + 1M cacheRead = $0.08
        // msg-c: 0.1M out = $0.40 · msg-d: 0.25M input = $0.20 → $3.48 total
        expect(report.today.cost).toBeCloseTo(3.48, 5);
        expect(report.today.tokens).toBe(2_850_000);
        // Every fixture event is stamped "now", so week == today.
        expect(report.week).toEqual(report.today);
        expect(report.todayDate).toBe(localDayString(new Date()));
        expect(report.weekStart).toBe(localDayString(mondayOfWeek(new Date())));
        expect(report.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);

        // The stale file was never opened (mtime pruning), and 3 recent files were.
        expect(opened.some((p) => p.includes("old.jsonl"))).toBe(false);
        expect(report.recentFiles).toBe(3);
        expect(report.parsedFiles).toBe(3);
    });

    test("second run is a full cache hit; appended lines parse only the tail", () => {
        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage: new Storage("ai-spend"), sweepTtlMs: 0 });

        const second = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
        });
        expect(second.parsedFiles).toBe(0);
        expect(second.today.cost).toBeCloseTo(3.48, 5);

        // Append one event → exactly one file re-parses, from a non-zero offset.
        const offsets: number[] = [];
        appendFileSync(mainFile, line("msg-e", new Date().toISOString(), { output_tokens: 1_000_000 }));

        const third = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            readTailFn: (path, offset, _size) => {
                offsets.push(offset);

                return readFileSync(path, "utf8").slice(offset);
            },
        });
        expect(third.parsedFiles).toBe(1);
        expect(offsets).toHaveLength(1);
        expect(offsets[0]).toBeGreaterThan(0);
        expect(third.today.cost).toBeCloseTo(3.48 + 4.0, 5);
        expect(third.today.tokens).toBe(3_850_000);
    });

    test("a file longer than one read window is read window by window and counted the same", () => {
        const reads: Array<{ path: string; bytes: number }> = [];
        const report = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            readWindowBytes: 100,
            readTailFn: (path, offset, end) => {
                reads.push({ path, bytes: end - offset });

                return readTail(path, offset, end);
            },
        });

        expect(report.today.cost).toBeCloseTo(3.48, 5);
        expect(report.today.tokens).toBe(2_850_000);
        // Every fixture line is 100 to 400 bytes long, so a window doubles until it holds one line, never further.
        expect(reads.filter((read) => read.path === mainFile).length).toBeGreaterThan(3);
        expect(Math.max(...reads.map((read) => read.bytes))).toBeLessThanOrEqual(400);
    });

    test("yesterday and the last 7 days come from the same day sums, and day 8 is out", () => {
        const dir = join(home, ".claude", "projects", "p3");
        mkdirSync(dir, { recursive: true });
        // One clock for the fixtures, the report and the expectations: a midnight falling between
        // them would otherwise move a fixture across a window boundary.
        const now = new Date();
        const at = (daysAgo: number): Date => {
            const date = new Date(now);
            date.setDate(date.getDate() - daysAgo);
            date.setHours(12, 0, 0, 0);

            return date;
        };
        // 1M input tokens = $0.80 each, as in the fixture above.
        writeFileSync(
            join(dir, "history.jsonl"),
            line("msg-y", at(1).toISOString(), { input_tokens: 1_000_000 }) +
                line("msg-5", at(5).toISOString(), { input_tokens: 1_000_000 }) +
                line("msg-8", at(8).toISOString(), { input_tokens: 1_000_000 })
        );

        const report = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            now,
        });

        expect(report.yesterdayDate).toBe(localDayString(at(1)));
        expect(report.last7dStart).toBe(localDayString(at(6)));
        expect(report.yesterday.tokens).toBe(1_000_000);
        expect(report.yesterday.cost).toBeCloseTo(0.8, 6);
        // Today's fixture (2.85M, $3.48) plus yesterday and five days ago; eight days ago is out.
        expect(report.last7d.tokens).toBe(4_850_000);
        expect(report.last7d.cost).toBeCloseTo(5.08, 5);
        expect(report.agents.claude.last7d).toEqual(report.last7d);
        expect(report.today.tokens).toBe(2_850_000);

        const weekStart = localDayString(mondayOfWeek(now));
        const inWeek = [1, 5].filter((daysAgo) => localDayString(at(daysAgo)) >= weekStart).length;
        expect(report.week.tokens).toBe(2_850_000 + inWeek * 1_000_000);
    });

    test("copied Claude turns count once across files on cold, warm and appended reads", () => {
        const storage = new Storage("ai-spend");
        const copied = join(home, ".claude", "projects", "p1", "fork.jsonl");
        writeFileSync(copied, readFileSync(mainFile, "utf8"));
        const opts = { home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0, drivers: [claudeDriver] };
        const cold = buildMonitorReport(opts);
        const warm = buildMonitorReport(opts);
        expect(cold.today.tokens).toBe(2_850_000);
        expect(warm.today.tokens).toBe(cold.today.tokens);
        expect(warm.parsedFiles).toBe(0);
        appendFileSync(copied, line("new-unique", new Date().toISOString(), { input_tokens: 12 }));
        expect(buildMonitorReport(opts).today.tokens).toBe(cold.today.tokens + 12);
    });

    test("an old cache is discarded, and the current one it writes is reused", () => {
        const storage = new Storage("ai-spend");
        const cacheFile = join(storage.getCacheDir(), "monitor-cache.json");

        // A v3 row has no accountId, so its day sums cannot be attributed. The
        // file is dropped rather than reported under a guessed account.
        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        const written = SafeJSON.parse(readFileSync(cacheFile, "utf8"), { strict: true }) as { version: number };
        expect(written.version).toBe(12);

        // 10 is the last version before Claude's fast-tier rates: its rows hold standard-rate costs.
        for (const version of [5, 10, 11]) {
            writeFileSync(cacheFile, SafeJSON.stringify({ ...written, version }, { strict: true }));
            const afterDowngrade = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
            expect(afterDowngrade.parsedFiles).toBe(3);
            expect(afterDowngrade.today.cost).toBeCloseTo(3.48, 5);
        }

        // Negative control: the v4 cache it just wrote IS reused.
        const afterV4 = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        expect(afterV4.parsedFiles).toBe(0);
        expect(afterV4.today.cost).toBeCloseTo(3.48, 5);
    });

    test("rows of another shape under the current version are re-parsed, never a crash", () => {
        const storage = new Storage("ai-spend");
        const cacheFile = join(storage.getCacheDir(), "monitor-cache.json");

        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        const written = SafeJSON.parse(readFileSync(cacheFile, "utf8"), { strict: true }) as {
            agents: Record<string, { files: Record<string, Record<string, unknown>> }>;
        };

        // The shape of a v7 file written before the rows held `events`: `days` and no `events`.
        for (const entry of Object.values(written.agents.claude?.files ?? {})) {
            delete entry.events;
            entry.days = { "2026-10-05": { cost: 999, tokens: 1 } };
        }

        writeFileSync(cacheFile, SafeJSON.stringify(written, { strict: true }));
        const healed = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        expect(healed.parsedFiles).toBe(3);
        expect(healed.today.cost).toBeCloseTo(3.48, 5);

        // Negative control: the rows it wrote back are the right shape and ARE reused.
        const reused = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        expect(reused.parsedFiles).toBe(0);
        expect(reused.today.cost).toBeCloseTo(3.48, 5);
    });

    test("a row whose events are malformed is dropped and re-parsed by a forced sweep, inside the sweep TTL", () => {
        const storage = new Storage("ai-spend");
        const cacheFile = join(storage.getCacheDir(), "monitor-cache.json");

        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        const written = SafeJSON.parse(readFileSync(cacheFile, "utf8"), { strict: true }) as {
            agents: Record<string, { files: Record<string, Record<string, unknown>> }>;
        };

        for (const entry of Object.values(written.agents.claude?.files ?? {})) {
            entry.events = [null];
        }

        writeFileSync(cacheFile, SafeJSON.stringify(written, { strict: true }));
        const healed = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 60 * 60 * 1000 });
        expect(healed.parsedFiles).toBe(3);
        expect(healed.today.cost).toBeCloseTo(3.48, 5);
    });

    test("fast path within sweep TTL catches appends, new siblings, and new project dirs", () => {
        const storage = new Storage("ai-spend");
        const iso = new Date().toISOString();
        // Rebase the cache on THIS home with a forced sweep, then stay inside the TTL.
        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });

        appendFileSync(mainFile, line("msg-f", iso, { output_tokens: 1_000_000 }));
        writeFileSync(
            join(home, ".claude", "projects", "p1", "s2.jsonl"),
            line("msg-g", iso, { input_tokens: 1_000_000 })
        );
        const p3 = join(home, ".claude", "projects", "p3");
        mkdirSync(p3, { recursive: true });
        writeFileSync(join(p3, "y.jsonl"), line("msg-h", iso, { input_tokens: 500_000 }));

        const second = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 60 * 60 * 1000 });
        expect(second.parsedFiles).toBe(3);
        // +$4.00 append, +$0.80 sibling, +$0.40 new project dir on top of $3.48.
        expect(second.today.cost).toBeCloseTo(8.68, 5);
        expect(second.today.tokens).toBe(2_850_000 + 1_000_000 + 1_000_000 + 500_000);
    });

    test("a run that dies in the second agent keeps the first agent's rows", () => {
        const codexDir = join(home, ".codex", "sessions", "2026", "01", "01");
        mkdirSync(codexDir, { recursive: true });
        writeFileSync(join(codexDir, "rollout-x.jsonl"), "{}\n");
        const storage = new Storage("ai-spend");

        expect(() =>
            buildMonitorReport({
                home,
                pricing: DEFAULT_PRICING,
                storage,
                drivers: [claudeDriver, codexDriver],
                readTailFn: (path, _offset, _size) => {
                    if (path.includes(".codex")) {
                        throw new Error("killed");
                    }

                    return readFileSync(path, "utf8");
                },
            })
        ).toThrow("killed");

        const second = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, drivers: [claudeDriver] });
        expect(second.parsedFiles).toBe(0);
        expect(second.today.cost).toBeCloseTo(3.48, 5);
    });

    test("a run that dies in the middle of a long parse keeps the files it finished", () => {
        const storage = new Storage("ai-spend");
        let reads = 0;

        expect(() =>
            buildMonitorReport({
                home,
                pricing: DEFAULT_PRICING,
                storage,
                drivers: [claudeDriver],
                checkpointMs: 0,
                readTailFn: (path, _offset, _size) => {
                    if (++reads === 3) {
                        throw new Error("killed");
                    }

                    return readFileSync(path, "utf8");
                },
            })
        ).toThrow("killed");

        const second = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, drivers: [claudeDriver] });
        expect(second.parsedFiles).toBe(1);
        expect(second.today.cost).toBeCloseTo(3.48, 5);
    });

    test("a sweep over its time budget keeps the known files and sweeps again next time", () => {
        const storage = new Storage("ai-spend");
        const run = (extra: Partial<BuildMonitorOptions>): MonitorReport =>
            buildMonitorReport({
                home,
                pricing: DEFAULT_PRICING,
                storage,
                drivers: [claudeDriver],
                sweepTtlMs: 0,
                ...extra,
            });
        const sweptAt = (): number =>
            SafeJSON.parse(readFileSync(join(storage.getCacheDir(), "monitor-cache.json"), "utf8"), { strict: true })
                .agents.claude.sweepAt;
        run({});
        const before = sweptAt();

        const cut = run({ sweepBudgetMs: 0 });
        expect(cut.recentFiles).toBe(3);
        expect(cut.today.cost).toBeCloseTo(3.48, 5);
        expect(sweptAt()).toBeLessThanOrEqual(before);
        expect(run({}).recentFiles).toBe(3);
    });

    test("sweeps that each run out of time go on where the last one stopped, and together reach every folder", () => {
        const storage = new Storage("ai-spend");
        const cache = () =>
            SafeJSON.parse(readFileSync(join(storage.getCacheDir(), "monitor-cache.json"), "utf8"), { strict: true })
                .agents.claude;
        const run = (sweepBudgetMs?: number): MonitorReport =>
            buildMonitorReport({
                home,
                pricing: DEFAULT_PRICING,
                storage,
                drivers: [claudeDriver],
                sweepTtlMs: 0,
                sweepBudgetMs,
            });
        run();
        const known = cache().sweepAt;

        // In a known project, but in folders no transcript was in: only a sweep finds these.
        for (const folder of ["a", "m", "z"]) {
            mkdirSync(join(home, ".claude", "projects", "p1", folder, "deep"), { recursive: true });
            const text = line(`msg-new-${folder}`, new Date().toISOString(), { output_tokens: 250_000 });
            writeFileSync(join(home, ".claude", "projects", "p1", folder, "deep", "new.jsonl"), text);
        }

        const seen: number[] = [];

        // Each run reads one folder: the two roots, the two projects, the subagents and the six new ones.
        for (let part = 0; part < 14 && cache().sweepAt === known; part++) {
            seen.push(run(0).recentFiles);
        }

        expect(cache().sweepAt).toBeGreaterThan(known);
        expect(cache().unfinished).toBeUndefined();
        expect(seen).toEqual([...seen].sort((a, b) => a - b));
        expect(seen.at(-1)).toBe(6);
        expect(run().today.cost).toBeCloseTo(3.48 + 3, 5);
    });

    test("a run that dies between two files of a stopped sweep loses neither", () => {
        const storage = new Storage("ai-spend");
        const sweptAt = (): number =>
            SafeJSON.parse(readFileSync(join(storage.getCacheDir(), "monitor-cache.json"), "utf8"), { strict: true })
                .agents.claude.sweepAt;
        const run = (extra: Partial<BuildMonitorOptions>): MonitorReport =>
            buildMonitorReport({
                home,
                pricing: DEFAULT_PRICING,
                storage,
                drivers: [claudeDriver],
                sweepTtlMs: 0,
                ...extra,
            });
        run({});
        const known = sweptAt();

        // Two files in folders of their own, then empty folders for the walk to stop in.
        for (const folder of ["a", "b", "c1", "c2", "c3", "c4", "c5"]) {
            mkdirSync(join(home, ".claude", "projects", "p1", folder));
        }

        for (const folder of ["a", "b"]) {
            const text = line(`msg-new-${folder}`, new Date().toISOString(), { output_tokens: 250_000 });
            writeFileSync(join(home, ".claude", "projects", "p1", folder, "new.jsonl"), text);
        }

        // A clock that moves by one per look: the budget is then a number of folders.
        let ticks = 0;
        const clock = spyOn(performance, "now").mockImplementation(() => ++ticks);
        let reads = 0;

        try {
            expect(() =>
                run({
                    sweepBudgetMs: 7,
                    checkpointMs: 0,
                    readTailFn: (path) => {
                        if (++reads === 2) {
                            throw new Error("killed");
                        }

                        return readFileSync(path, "utf8");
                    },
                })
            ).toThrow("killed");
        } finally {
            clock.mockRestore();
        }

        let recent = 0;

        for (let part = 0; part < 20 && sweptAt() === known; part++) {
            recent = run({ sweepBudgetMs: 0 }).recentFiles;
        }

        expect(sweptAt()).toBeGreaterThan(known);
        expect(recent).toBe(5);
    });

    test("a pass between sweeps stops at the budget too, and a project it did not finish stays new", () => {
        const storage = new Storage("ai-spend");
        const run = (extra: Partial<BuildMonitorOptions>): MonitorReport =>
            buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, drivers: [claudeDriver], ...extra });
        run({ sweepTtlMs: 0 });
        const project = join(home, ".claude", "projects", "p-new");
        mkdirSync(project);
        writeFileSync(join(project, "n.jsonl"), line("msg-n", new Date().toISOString(), { output_tokens: 250_000 }));

        expect(run({ sweepBudgetMs: 0 }).recentFiles).toBe(3);
        expect(run({}).recentFiles).toBe(4);
    });

    test("a run that changed nothing does not rewrite the cache, and a run that parsed does", () => {
        const storage = new Storage("ai-spend");
        const cacheFile = join(storage.getCacheDir(), "monitor-cache.json");
        const ttl = 60 * 60 * 1000;
        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        // The cache is replaced atomically, so a write shows up as a new inode.
        const written = statSync(cacheFile).ino;

        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: ttl });
        expect(statSync(cacheFile).ino).toBe(written);

        appendFileSync(mainFile, line("msg-dirty", new Date().toISOString(), { output_tokens: 10 }));
        expect(buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: ttl }).parsedFiles).toBe(1);
        expect(statSync(cacheFile).ino).not.toBe(written);
    });

    test("a transcript that only got a new time is not read again; other bytes of the same length are", () => {
        const storage = new Storage("ai-spend");
        const cacheFile = join(storage.getCacheDir(), "monitor-cache.json");
        const ttl = 60 * 60 * 1000;
        const opened: number[] = [];
        const run = () =>
            buildMonitorReport({
                home,
                pricing: DEFAULT_PRICING,
                storage,
                sweepTtlMs: ttl,
                readTailFn: (path, offset, size) => {
                    opened.push(offset);
                    return readFileSync(path, "utf8").slice(offset, size);
                },
            });
        run();
        const written = statSync(cacheFile).ino;
        opened.length = 0;

        const later = new Date(Date.now() + 3_600_000);
        utimesSync(mainFile, later, later);
        const touched = run();
        expect({ opened, parsed: touched.parsedFiles }).toEqual({ opened: [], parsed: 0 });
        expect(touched.today.cost).toBeCloseTo(3.48, 5);
        expect(statSync(cacheFile).ino).toBe(written);

        writeFileSync(
            mainFile,
            readFileSync(mainFile, "utf8").replace('"input_tokens":1000000', '"input_tokens":3000000')
        );
        const rewritten = run();
        expect({ opened, parsed: rewritten.parsedFiles }).toEqual({ opened: [0], parsed: 1 });
        expect(rewritten.today.cost).toBeCloseTo(3.48 + 1.6, 5);
    });

    test("the claude roots and findRecentTranscripts never look outside the fixed roots", () => {
        const roots = claudeDriver.roots(home);
        expect(roots).toEqual([join(home, ".claude", "projects"), join(home, ".config", "claude", "projects")]);

        const files = findRecentTranscripts(roots, Date.now() - 60_000, claudeDriver);
        expect(files.every((f) => f.startsWith(roots[0]) || f.startsWith(roots[1]))).toBe(true);
        expect(files.some((f) => f.endsWith("old.jsonl"))).toBe(false);
    });

    test("nested roots yield each transcript once, so its events are never counted twice", () => {
        const outer = join(home, ".claude", "projects");
        const inner = join(outer, "p1");
        const files = findRecentTranscripts([outer, inner], Date.now() - 60_000, claudeDriver);

        expect(files.length).toBe(new Set(files).size);
        expect(files.filter((f) => f.startsWith(inner)).length).toBe(
            findRecentTranscripts([inner], Date.now() - 60_000, claudeDriver).length
        );
    });

    test("a timestamp-less record does not burn its id for the real record that follows", () => {
        const iso = new Date().toISOString();
        // Claude Code rewrites a streaming message in place, so the same id can appear
        // first without a timestamp and again complete. Counting the first one into the
        // dedup frontier would make the second — the billable one — invisible forever.
        writeFileSync(
            join(home, ".claude", "projects", "p1", "stream.jsonl"),
            `${SafeJSON.stringify({
                type: "assistant",
                cwd: "/tmp/proj",
                sessionId: "s9",
                message: { id: "msg-stream", model: MODEL, usage: { output_tokens: 250_000 } },
            })}\n${line("msg-stream", iso, { output_tokens: 250_000 })}`
        );

        const report = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
        });

        // 0.25M output at $4/M = $1.00, counted exactly once on top of the $3.48 fixture.
        expect(report.today.cost).toBeCloseTo(4.48, 5);
        expect(report.today.tokens).toBe(2_850_000 + 250_000);
    });
});

describe("multi-agent monitor report", () => {
    let home: string;

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "ai-spend-agents-"));
        const iso = new Date().toISOString();

        const claudeDir = join(home, ".claude", "projects", "p1");
        mkdirSync(claudeDir, { recursive: true });
        // 1M input on claude-3-5-haiku = $0.80.
        writeFileSync(join(claudeDir, "s1.jsonl"), line("msg-a", iso, { input_tokens: 1_000_000 }));

        const codexDir = join(home, ".codex", "sessions", "2026", "08", "27");
        mkdirSync(codexDir, { recursive: true });
        // gpt-5: $1.25 in · $10 out · $0.125 cacheRead per Mtok.
        // 1M uncached in + 1M cacheRead + 0.1M out = 1.25 + 0.125 + 1.00 = $2.375
        writeFileSync(
            join(codexDir, "rollout-2026-08-27T09-00-00-synthetic.jsonl"),
            `${SafeJSON.stringify({
                timestamp: iso,
                type: "turn_context",
                payload: { turn_id: "t1", cwd: "/tmp/proj", model: "gpt-5" },
            })}\n${SafeJSON.stringify({
                timestamp: iso,
                type: "event_msg",
                payload: {
                    type: "token_count",
                    info: {
                        total_token_usage: {
                            input_tokens: 2_000_000,
                            cached_input_tokens: 1_000_000,
                            output_tokens: 100_000,
                            total_tokens: 2_100_000,
                        },
                        last_token_usage: {
                            input_tokens: 2_000_000,
                            cached_input_tokens: 1_000_000,
                            output_tokens: 100_000,
                            total_tokens: 2_100_000,
                        },
                    },
                },
            })}\n`
        );

        const grokDir = join(home, ".grok", "sessions", "%2Ftmp%2Fproj", "sess-grok-1");
        mkdirSync(grokDir, { recursive: true });
        // 500_000_000 ticks / 1e10 = $0.05, recorded by grok itself: its plan metering, not the list price.
        writeFileSync(
            join(grokDir, "updates.jsonl"),
            `${SafeJSON.stringify({
                timestamp: Math.floor(Date.now() / 1000),
                method: "_x.ai/session/update",
                params: {
                    sessionId: "sess-grok-1",
                    update: {
                        sessionUpdate: "turn_completed",
                        usage: {
                            modelUsage: {
                                "grok-4.6-build": {
                                    inputTokens: 100_000,
                                    outputTokens: 2_000,
                                    cachedReadTokens: 60_000,
                                    costUsdTicks: 500_000_000,
                                },
                            },
                        },
                    },
                    _meta: { eventId: "evt-1", agentTimestampMs: Date.now() },
                },
            })}\n`
        );
        // events.jsonl sits next to it and must never be read.
        writeFileSync(join(grokDir, "events.jsonl"), `${SafeJSON.stringify({ nonsense: true })}\n`);
    });

    test("splits today/week per agent and sums them at the top level", () => {
        const opened: string[] = [];
        const report = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            readTailFn: (path, _offset, _size) => {
                opened.push(path);

                return readFileSync(path, "utf8");
            },
        });

        expect(report.agents.claude.today.cost).toBeCloseTo(0.8, 6);
        expect(report.agents.claude.today.tokens).toBe(1_000_000);
        expect(report.agents.codex.today.cost).toBeCloseTo(2.375, 6);
        expect(report.agents.codex.today.tokens).toBe(2_100_000);
        // grok-4.6 list rate: 40K input x $2 + 60K cached x $0.50 + 2K output x $6.
        expect(report.agents.grok.today.cost).toBeCloseTo(0.122, 8);
        expect(report.agents.grok.today.tokens).toBe(102_000);

        expect(report.today.cost).toBeCloseTo(0.8 + 2.375 + 0.122, 6);
        expect(report.today.tokens).toBe(1_000_000 + 2_100_000 + 102_000);
        expect(report.week).toEqual(report.today);

        // One transcript per agent, and grok's events.jsonl was never opened.
        expect(report.recentFiles).toBe(3);
        expect(report.parsedFiles).toBe(3);
        expect(opened.some((path) => path.endsWith("events.jsonl"))).toBe(false);
    });

    test("the cache is keyed per agent — a second run parses nothing", () => {
        const storage = new Storage("ai-spend");
        const run = (): MonitorReport => buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });

        const first = run();
        const second = run();

        expect(second.parsedFiles).toBe(0);
        expect(second.today.cost).toBeCloseTo(first.today.cost, 10);
        expect(second.agents).toEqual(first.agents);
    });

    test("a driver subset reports only the agents it scanned, never stale cached ones", () => {
        const storage = new Storage("ai-spend");
        const all = buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0 });
        expect(all.agents.codex.today.tokens).toBe(2_100_000);
        expect(all.agents.grok.today.tokens).toBe(102_000);

        // Codex and Grok day sums are now cached. Asking for claude alone must not
        // report them, and must not fold them into the top-level totals either.
        const claudeOnly = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage,
            sweepTtlMs: 0,
            drivers: [claudeDriver],
        });

        const zero = { cost: 0, tokens: 0 };
        const empty = { today: zero, yesterday: zero, week: zero, last7d: zero };
        expect(claudeOnly.agents.codex).toEqual(empty);
        expect(claudeOnly.agents.grok).toEqual(empty);
        expect(claudeOnly.today.cost).toBeCloseTo(0.8, 6);
        expect(claudeOnly.today.tokens).toBe(1_000_000);
    });

    test("a tail ending mid-line is re-read whole once the writer completes it", () => {
        const storage = new Storage("ai-spend");
        const codexFile = join(
            home,
            ".codex",
            "sessions",
            "2026",
            "08",
            "27",
            "rollout-2026-08-27T09-00-00-synthetic.jsonl"
        );
        const iso = new Date().toISOString();
        const nextEvent = SafeJSON.stringify({
            timestamp: iso,
            type: "event_msg",
            payload: {
                type: "token_count",
                info: {
                    total_token_usage: {
                        input_tokens: 3_000_000,
                        cached_input_tokens: 1_000_000,
                        output_tokens: 100_000,
                    },
                    last_token_usage: { input_tokens: 1_000_000, output_tokens: 0, total_tokens: 1_000_000 },
                },
            },
        });

        buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0, drivers: [codexDriver] });

        // Append HALF of a line, exactly as a stat landing mid-write would observe.
        const split = Math.floor(nextEvent.length / 2);
        appendFileSync(codexFile, nextEvent.slice(0, split));

        const partial = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage,
            sweepTtlMs: 0,
            drivers: [codexDriver],
        });
        // The fragment is not parseable, so nothing new is counted yet.
        expect(partial.agents.codex.today.tokens).toBe(2_100_000);

        // The writer finishes the line. Its FIRST half must not have been consumed.
        appendFileSync(codexFile, `${nextEvent.slice(split)}\n`);

        const complete = buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage,
            sweepTtlMs: 0,
            drivers: [codexDriver],
        });
        // +1M uncached input on gpt-5 = +$1.25 on top of $2.375.
        expect(complete.agents.codex.today.tokens).toBe(2_100_000 + 1_000_000);
        expect(complete.agents.codex.today.cost).toBeCloseTo(2.375 + 1.25, 6);
    });

    test("a compressed rollout that changes is parsed whole again, each event counted once", () => {
        const storage = new Storage("ai-spend");
        const dir = join(home, ".codex", "sessions", "2026", "08", "27");
        const plain = join(dir, "rollout-2026-08-27T09-00-00-synthetic.jsonl");
        const text = readFileSync(plain, "utf8");
        renameSync(plain, join(home, "rollout-moved-aside.jsonl"));
        const compressed = `${plain}.zst`;
        writeFileSync(compressed, compressBytes(text));
        const run = () =>
            buildMonitorReport({ home, pricing: DEFAULT_PRICING, storage, sweepTtlMs: 0, drivers: [codexDriver] });

        expect(run().agents.codex.today.tokens).toBe(2_100_000);

        const nextEvent = SafeJSON.stringify({
            timestamp: new Date().toISOString(),
            type: "event_msg",
            payload: {
                type: "token_count",
                info: {
                    total_token_usage: {
                        input_tokens: 3_000_000,
                        cached_input_tokens: 1_000_000,
                        output_tokens: 100_000,
                    },
                    last_token_usage: { input_tokens: 1_000_000, output_tokens: 0, total_tokens: 1_000_000 },
                },
            },
        });
        const before = statSync(compressed).size;
        writeFileSync(compressed, compressBytes(`${text}${nextEvent}\n`));
        expect(statSync(compressed).size).toBeGreaterThan(before);

        expect(run().agents.codex.today.tokens).toBe(2_100_000 + 1_000_000);
        const unchanged = run();
        expect(unchanged.parsedFiles).toBe(0);
        expect(unchanged.agents.codex.today.tokens).toBe(2_100_000 + 1_000_000);
    });

    test("grok's roots follow GROK_HOME even when the fixture home has its own tree", () => {
        expect(grokDriver.roots(home)).toEqual([
            join(home, ".grok", "sessions"),
            join(toolsHomeFixture(), ".genesis-tools", "grok", "worker-home", "sessions"),
        ]);
        expect(codexDriver.roots(home)).toEqual([
            join(home, ".codex", "sessions"),
            join(home, ".codex", "archived_sessions"),
        ]);
    });
});

/**
 * Regression test: the monitor path never called resolvePrice, so it billed every
 * event at the catalog's list rate and ignored the dated promotions and
 * long-context bands aggregate.ts already honoured. `ModelPriceEntry` extends
 * `ModelPrice`, so dropping the rules type-checked silently.
 *
 * Drives buildMonitorReport, not resolvePrice — a test of the resolver alone
 * would pass both before and after the fix.
 */
describe("monitor honours dated and context-banded pricing", () => {
    let home: string;

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    beforeEach(async () => {
        home = mkdtempSync(join(tmpdir(), "ai-spend-rules-"));
        const projDir = join(home, ".claude", "projects", "p1");
        mkdirSync(projDir, { recursive: true });
        await Bun.write(
            join(projDir, "s1.jsonl"),
            line("msg-r", new Date().toISOString(), { input_tokens: 1_000_000 })
        );
    });

    test("a dated rule beats the list rate for an event inside its window", () => {
        // List rate $100/1M; a rule in force since 2020 drops input to $1/1M.
        const ruled: PricingTable = {
            [MODEL]: {
                input: 100,
                output: 100,
                cacheWrite: 100,
                cacheRead: 100,
                rules: [{ from: "2020-01-01", inputPer1M: 1, outputPer1M: 1 }],
            },
        };

        const report = buildMonitorReport({
            home,
            pricing: ruled,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            readTailFn: (path) => readFileSync(path, "utf8"),
        });

        // 1M input tokens: $1 under the rule, $100 if the rules are dropped.
        expect(report.today.cost).toBeCloseTo(1, 5);
    });

    test("the context band is picked by the event's own prompt size", () => {
        // Two disjoint bands over the same list rate. The fixture event carries
        // 1M input and no cache tokens, so only the lower band may apply. A caller
        // that forgets contextTokens matches neither band and falls back to $100/1M.
        const banded: PricingTable = {
            [MODEL]: {
                input: 100,
                output: 100,
                cacheWrite: 100,
                cacheRead: 100,
                rules: [
                    { ctxTo: 1_999_999, inputPer1M: 2 },
                    { ctxFrom: 2_000_000, inputPer1M: 50 },
                ],
            },
        };

        const report = buildMonitorReport({
            home,
            pricing: banded,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            readTailFn: (path) => readFileSync(path, "utf8"),
        });

        // $2 in the matching band; $50 in the wrong one, $100 with no band at all.
        expect(report.today.cost).toBeCloseTo(2, 5);
    });
});

/**
 * The account dimension, end to end: the real drivers ask the real plugins for
 * each account's `spendScope`, so a fixture home bound to an account has to come
 * back tagged with that account's id. A fake driver would prove only that the
 * merge works, not that the three plugins agree with it.
 */
describe("monitor account rows", () => {
    /** Fixture handles only — never a live account name. */
    const WORK = "acc_work";
    const SHOP = "acc_shop";

    let home: string;
    let homes: { work: string; shop: string; loose: string };
    let accounts: AccountEntry[];

    function codexAccount(id: string, name: string, codexHome: string): AccountEntry {
        return {
            id,
            name,
            provider: "openai-sub",
            credentials: { authFile: join(codexHome, "auth.json") },
        } as AccountEntry;
    }

    /** gpt-5: $10/M output. One turn_context to pin the model, one token_count. */
    function codexRollout(iso: string, outputTokens: number): string {
        const usage = {
            input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: outputTokens,
            total_tokens: outputTokens,
        };

        return `${SafeJSON.stringify({
            timestamp: iso,
            type: "turn_context",
            payload: { turn_id: "t1", cwd: "/tmp/proj", model: "gpt-5" },
        })}\n${SafeJSON.stringify({
            timestamp: iso,
            type: "event_msg",
            payload: { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } },
        })}\n`;
    }

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    beforeEach(() => {
        // ai-spend runs in its own process, so the drivers only see spendScope
        // once the plugins are registered — same call register.ts makes.
        registerBuiltInPlugins();

        home = mkdtempSync(join(tmpdir(), "ai-spend-accounts-"));
        homes = {
            work: join(home, ".codex-work"),
            shop: join(home, ".codex-shop"),
            loose: join(home, ".codex-loose"),
        };

        const iso = new Date().toISOString();
        const claudeDir = join(home, ".claude", "projects", "p1");
        mkdirSync(claudeDir, { recursive: true });
        // 1M input on claude-3-5-haiku = $0.80.
        writeFileSync(join(claudeDir, "s1.jsonl"), line("msg-a", iso, { input_tokens: 1_000_000 }));

        // 0.1M / 0.2M / 0.4M gpt-5 output = $1.00 / $2.00 / $4.00.
        for (const [dir, outputTokens] of [
            [homes.work, 100_000],
            [homes.shop, 200_000],
            [homes.loose, 400_000],
        ] as const) {
            const sessions = join(dir, "sessions", "2026", "09", "04");
            mkdirSync(sessions, { recursive: true });
            writeFileSync(
                join(sessions, "rollout-2026-09-04T09-00-00-synthetic.jsonl"),
                codexRollout(iso, outputTokens)
            );
        }

        accounts = [codexAccount(WORK, "work", homes.work), codexAccount(SHOP, "shop", homes.shop)];
    });

    function run(extra: Partial<BuildMonitorOptions> = {}): MonitorReport {
        return buildMonitorReport({
            home,
            pricing: DEFAULT_PRICING,
            storage: new Storage("ai-spend"),
            sweepTtlMs: 0,
            drivers: [claudeDriver, codexDriver],
            ...extra,
        });
    }

    test("two bound codex homes report as their own accounts and still sum to the top level", () => {
        const report = run({ accounts });
        const byId = new Map((report.accounts ?? []).map((row) => [row.accountId, row]));

        expect(byId.get(WORK)?.accountName).toBe("work");
        expect(byId.get(WORK)?.today.cost).toBeCloseTo(1, 6);
        expect(byId.get(WORK)?.today.tokens).toBe(100_000);
        expect(byId.get(SHOP)?.accountName).toBe("shop");
        expect(byId.get(SHOP)?.today.cost).toBeCloseTo(2, 6);
        expect(byId.get(SHOP)?.provider).toBe("openai-sub");
        // The loose home is not in the config and was not discovered, so it is
        // not walked at all — no row, and no money.
        expect(byId.has(UNBOUND_ACCOUNT_ID)).toBe(false);
        expect(report.agents.codex.today.cost).toBeCloseTo(3, 6);
        expect(report.today.cost).toBeCloseTo(0.8 + 3, 6);
    });

    test("claude stays ONE row however many anthropic accounts exist", () => {
        const anthropic = (id: string, name: string): AccountEntry =>
            ({ id, name, provider: "anthropic-sub", credentials: {} }) as AccountEntry;
        const report = run({ accounts: [...accounts, anthropic("acc_a", "work"), anthropic("acc_b", "personal")] });
        const claudeRows = (report.accounts ?? []).filter((row) => row.source === "claude");

        expect(claudeRows).toHaveLength(1);
        expect(claudeRows[0].accountId).toBe(CLAUDE_ALL_ACCOUNT_ID);
        expect(claudeRows[0].accountName).toBe("claude (all accounts)");
        expect(claudeRows[0].today).toEqual(report.agents.claude.today);
        // Emitting the shared tree once per account would have tripled it.
        expect(report.agents.claude.today.tokens).toBe(1_000_000);
    });

    test("--all-homes counts a home no account claims, under the unbound row", () => {
        const report = run({ accounts, discoveredHomes: { codex: [{ home: homes.loose }] } });
        const byId = new Map((report.accounts ?? []).map((row) => [row.accountId, row]));

        expect(byId.get(UNBOUND_ACCOUNT_ID)?.today.cost).toBeCloseTo(4, 6);
        expect(byId.get(UNBOUND_ACCOUNT_ID)?.source).toBe("codex");
        expect(report.agents.codex.today.cost).toBeCloseTo(7, 6);

        // 🛑 The four leaves the Genesis app decodes strictly must stay numbers
        // at their own keys, and must still be the sum across every home.
        const envelope = SafeJSON.parse(SafeJSON.stringify(monitorEnvelope(report), { strict: true }), {
            strict: true,
        }) as { today: { cost: unknown; tokens: unknown }; week: { cost: unknown; tokens: unknown } };

        expect(typeof envelope.today.cost).toBe("number");
        expect(typeof envelope.today.tokens).toBe("number");
        expect(typeof envelope.week.cost).toBe("number");
        expect(typeof envelope.week.tokens).toBe("number");
        expect(envelope.today.cost).toBeCloseTo(0.8 + 7, 6);
    });

    test("a home that leaves the root set is dropped on the next run, warm cache and all", () => {
        const storage = new Storage("ai-spend");
        const withLoose = run({ accounts, discoveredHomes: { codex: [{ home: homes.loose }] }, storage });

        expect(withLoose.agents.codex.today.cost).toBeCloseTo(7, 6);

        // Warm cache and an hour of TTL left, so only the changed root set can
        // force the re-sweep that drops the loose home's cached rows. Without
        // it the fast path reseeds from every cached file and its $4 survives,
        // relabelled unbound.
        const withoutLoose = run({ accounts, storage, sweepTtlMs: 60 * 60 * 1000 });
        const byId = new Map((withoutLoose.accounts ?? []).map((row) => [row.accountId, row]));

        expect(withoutLoose.agents.codex.today.cost).toBeCloseTo(3, 6);
        expect(byId.has(UNBOUND_ACCOUNT_ID)).toBe(false);
        // Negative control: the two bound homes still report from the cache.
        expect(byId.get(WORK)?.today.cost).toBeCloseTo(1, 6);
        expect(byId.get(SHOP)?.today.cost).toBeCloseTo(2, 6);
    });

    test("a home that leaves the root set is dropped also when the sweep runs out of time", () => {
        const storage = new Storage("ai-spend");
        run({ accounts, discoveredHomes: { codex: [{ home: homes.loose }] }, storage });

        const cut = run({ accounts, storage, sweepBudgetMs: 0 });
        expect(cut.agents.codex.today.cost).toBeCloseTo(3, 6);
        expect((cut.accounts ?? []).some((row) => row.accountId === UNBOUND_ACCOUNT_ID)).toBe(false);
    });

    test("a home that a stopped sweep read and that then leaves the root set is dropped between two sweeps", () => {
        const storage = new Storage("ai-spend");
        const discoveredHomes = { codex: [{ home: homes.loose }] };
        run({ accounts, storage });
        // Folders after the one with the rollout, so the sweep has read that file and is still not done.
        mkdirSync(join(homes.loose, "sessions", "9998", "empty"), { recursive: true });
        mkdirSync(join(homes.loose, "sessions", "9999", "empty"), { recursive: true });
        let cost = 0;

        for (let part = 0; part < 20 && cost < 6; part++) {
            cost = run({ accounts, discoveredHomes, storage, sweepBudgetMs: 0 }).agents.codex.today.cost;
        }

        expect(cost).toBeCloseTo(7, 6);
        const without = run({ accounts, storage, sweepTtlMs: 60 * 60 * 1000 });
        expect(without.agents.codex.today.cost).toBeCloseTo(3, 6);
    });
    test("--account restricts the totals as well as the breakdown", () => {
        const report = run({ accounts, accountIds: [WORK] });

        expect((report.accounts ?? []).map((row) => row.accountId)).toEqual([WORK]);
        expect(report.today.cost).toBeCloseTo(1, 6);
        expect(report.agents.claude.today.tokens).toBe(0);
    });

    test("a caller that never mentions accounts gets no accounts key at all", () => {
        const report = run();

        expect(report.accounts).toBeUndefined();
        expect(report.today.cost).toBeCloseTo(0.8, 6);
    });
});

describe("readTail on a compressed rollout (.jsonl.zst)", () => {
    test("reads the whole text once and has no tail after it: the file never grows", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-spend-zst-"));
        const path = join(dir, "rollout-2026-10-01T09-00-00-thread.jsonl.zst");
        const text = '{"type":"event_msg"}\n{"type":"turn_context"}\n';
        writeFileSync(path, compressBytes(text));
        const size = statSync(path).size;

        expect(readTail(path, 0, size)).toBe(text);
        expect(readTail(path, Buffer.byteLength(text), size)).toBe("");
    });
});
