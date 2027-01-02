import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { metrics, spoolDir } from "@genesiscz/utils/metrics";
import { poolSession } from "@genesiscz/utils/pool/inside-job";
import type { PowerSignalName } from "@genesiscz/utils/power/signals";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import { Storage } from "@genesiscz/utils/storage";
import { createPowerMethods } from "./api";
import {
    decisionEnv,
    evaluateGate,
    exitCodeOf,
    HELD_EXIT_CODE,
    readOverrides,
    recordPowerSample,
    runGated,
} from "./gate";
import { parsePolicy, policyRevision } from "./policy";
import { wholeReadFailure } from "./reading";
import { applyOpsToRaw, createPowerStore, PolicyOpError, PowerRevisionConflictError, type PowerStore } from "./store";
import type { GateOverrides, PowerInputs } from "./types";

const NO_OVERRIDES: GateOverrides = { force: false, ci: false, outer: null };
let counter = 0;

function freshStore(now?: () => number): { store: PowerStore; storage: Storage } {
    counter++;
    const storage = new Storage(`power-test-${process.pid}-${counter}`);
    return { store: createPowerStore({ storage, now }), storage };
}

function onBattery(percent: number): PowerSnapshot {
    return {
        at: Date.now(),
        signals: {
            battery: {
                ok: true,
                value: {
                    source: "battery",
                    battery: { percent, state: "discharging", minutesToEmpty: 120, minutesToFull: null, cycleCount: 1 },
                    adapter: null,
                    flow: { wallWatts: 0, systemWatts: 18.5, batteryWatts: 18.5 },
                    reader: "ioreg",
                },
            },
        },
    };
}

function fixedStore(raw: unknown): PowerStore {
    const { policy, problems } = parsePolicy(raw);
    const inputs: PowerInputs = { policy, problems, pauses: { pauses: {} }, revision: policyRevision(raw) };
    return {
        configPath: "/nonexistent/config.json",
        statePath: "/nonexistent/power-state.json",
        read: () => inputs,
        apply: async () => inputs,
        pause: async () => inputs.pauses,
        resume: async () => inputs.pauses,
    };
}

function spoolEvents(metric: string): Array<{ metric: string; value: number; dims?: Record<string, unknown> }> {
    metrics.flush();
    const dir = spoolDir();
    if (!existsSync(dir)) {
        return [];
    }

    return readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
        .filter((line) => line.includes(`"metric":"${metric}"`))
        .map((line) => SafeJSON.parse(line, { strict: true }));
}

beforeEach(() => {
    // Inside a job of the pool every check would say `turn`.
    env.testing.unset("GT_POOL_JOB");
});

afterEach(() => {
    env.testing.unset("GT_POWER");
    env.testing.unset("GT_POWER_DECIDED");
    env.testing.unset("GT_POOL_JOB");
});

describe("store", () => {
    test("apply writes only the keys its ops name; a hand-written bad entry survives", async () => {
        const { store, storage } = freshStore();
        await storage.setConfig({
            browser: "Safari",
            power: { dev: { gates: { "pre-push.nope": { preset: "off" } } } },
        });
        const before = store.read();
        expect(before.problems.map((p) => p.path)).toEqual(["power.dev.gates.pre-push.nope"]);

        const after = await store.apply(
            [
                {
                    op: "put-preset",
                    name: "battery-under-90",
                    preset: { holdWhen: [{ on: "battery", batteryBelow: 90 }] },
                },
                { op: "set-domain", domain: "dev", preset: "battery-under-90" },
                { op: "set-gate", key: "pre-push.biome", rule: { preset: "off" } },
                { op: "set-gate", key: "job.*", rule: { preset: "on-battery" } },
            ],
            "test"
        );
        expect(after.policy.dev.preset).toBe("battery-under-90");
        expect(after.policy.tooling.gates["job.*"]).toEqual({ preset: "on-battery" });
        expect(after.revision).not.toBe(before.revision);
        const raw = await storage.getConfig<Record<string, unknown>>();
        expect(raw?.browser).toBe("Safari");
        expect(SafeJSON.stringify(raw?.power)).toContain("pre-push.nope");
    });

    test("a stale expectedRevision refuses the write", async () => {
        const { store } = freshStore();
        const first = await store.apply([{ op: "set-domain", domain: "tooling", preset: "on-battery" }], "test");
        await store.apply([{ op: "clear-domain", domain: "tooling" }], "someone else");
        await expect(
            store.apply([{ op: "set-domain", domain: "dev", preset: "on-battery" }], "hub", {
                expectedRevision: first.revision,
            })
        ).rejects.toBeInstanceOf(PowerRevisionConflictError);
        expect(store.read().policy.dev.preset).toBeUndefined();
    });

    test("ops refuse what the parser would drop", () => {
        expect(() =>
            applyOpsToRaw({}, [{ op: "set-gate", key: "pre-push.placeholder-check", rule: { preset: "off" } }])
        ).toThrow(PolicyOpError);
        expect(() => applyOpsToRaw({}, [{ op: "set-gate", key: "pre-push.biome", rule: { preset: "nope" } }])).toThrow(
            "no preset"
        );
        expect(() =>
            applyOpsToRaw({}, [{ op: "put-preset", name: "off", preset: { holdWhen: [{ on: "battery" }] } }])
        ).toThrow("built-in");
        expect(() => applyOpsToRaw({}, [{ op: "set-domain", domain: "dev", preset: "nope" }])).toThrow("no preset");
        // The editors offer "inherit" and "keep" beside the presets, so a preset of that name could never be picked.
        for (const name of ["inherit", "keep"]) {
            expect(() =>
                applyOpsToRaw({}, [{ op: "put-preset", name, preset: { holdWhen: [{ on: "battery" }] } }])
            ).toThrow("reserved");
        }
    });

    test("a stored preset with a reserved name is reported and not loaded", () => {
        const { policy, problems } = parsePolicy({
            presets: {
                keep: { holdWhen: [{ on: "battery" }] },
                inherit: { holdWhen: [{ on: "battery" }] },
                good: { holdWhen: [{ on: "battery" }] },
            },
        });
        expect(Object.keys(policy.presets)).toEqual(["good"]);
        expect(problems.map((problem) => problem.path)).toEqual(["power.presets.keep", "power.presets.inherit"]);
    });

    test("remove-preset is refused while used, unless replaceWith; seed-gates never overwrites", () => {
        const raw = applyOpsToRaw({}, [
            { op: "put-preset", name: "a", preset: { holdWhen: [{ batteryBelow: 50 }] } },
            { op: "set-gate", key: "daemon.disk-build-purge", rule: { preset: "a" } },
        ]);
        expect(() => applyOpsToRaw(raw, [{ op: "remove-preset", name: "a" }])).toThrow(
            "used by power.tooling.gates.daemon.disk-build-purge"
        );
        const replaced = applyOpsToRaw(raw, [{ op: "remove-preset", name: "a", replaceWith: "on-battery" }]);
        expect(parsePolicy(replaced).policy.tooling.gates["daemon.disk-build-purge"]).toEqual({ preset: "on-battery" });
        expect(parsePolicy(replaced).policy.presets).toEqual({});

        const seeded = applyOpsToRaw(raw, [
            {
                op: "seed-gates",
                rules: [
                    { key: "daemon.disk-build-purge", rule: { holdWhen: [{ batteryBelow: 50 }] } },
                    { key: "daemon.macos-clones-scan", rule: { holdWhen: [{ batteryBelow: 50 }] } },
                ],
            },
        ]);
        const gates = parsePolicy(seeded).policy.tooling.gates;
        expect(gates["daemon.disk-build-purge"]).toEqual({ preset: "a" });
        expect(gates["daemon.macos-clones-scan"]).toEqual({ holdWhen: [{ batteryBelow: 50 }] });
    });

    test("pauses expire and resume clears them", async () => {
        let now = 1_000_000;
        const { store } = freshStore(() => now);
        await store.pause({ scope: "dev", forMs: 60_000, by: "test", reason: "release day" });
        await store.pause({ scope: "all", forMs: null, by: "test" });
        expect(Object.keys(store.read().pauses.pauses).sort()).toEqual(["all", "dev"]);
        await store.resume({ scope: "all", by: "test" });
        expect(Object.keys(store.read().pauses.pauses)).toEqual(["dev"]);
        now += 61_000;
        expect(store.read().pauses.pauses).toEqual({});
    });

    test("a config that does not parse reads as no rules plus a problem", async () => {
        const { store, storage } = freshStore();
        await storage.ensureDirs();
        await Bun.write(storage.getConfigPath(), "{ not json");
        const inputs = store.read();
        expect(inputs.problems[0]?.path).toBe("config.json");
        expect(inputs.policy.dev.gates).toEqual({});
    });
});

describe("gate doors", () => {
    const rules = {
        dev: { preset: "on-battery" },
        tooling: { gates: { "job.*": { holdWhen: [{ batteryBelow: 80 }] } } },
    };

    test("no rule: the gate decides without reading power", async () => {
        const asked: PowerSignalName[][] = [];
        const verdict = await evaluateGate({
            gate: "run.typecheck",
            runtime: {
                store: fixedStore(undefined),
                overrides: NO_OVERRIDES,
                readSignals: async (names) => {
                    asked.push(names);
                    return onBattery(50);
                },
            },
        });
        expect(verdict).toMatchObject({ run: true, why: { kind: "no-rule" } });
        expect(asked).toEqual([]);
    });

    test("a refused direct check exits 75, records gate.held and check.run(held), and never runs the work", async () => {
        let ran = false;
        const result = await runGated(
            {
                gate: "run.test.suite",
                caller: { where: "test", command: "bun run test" },
                work: async () => {
                    ran = true;
                    return { kind: "pass" };
                },
            },
            { store: fixedStore(rules), overrides: NO_OVERRIDES, readSignals: async () => onBattery(42) }
        );
        expect(ran).toBe(false);
        expect(exitCodeOf(result)).toBe(HELD_EXIT_CODE);
        const held = spoolEvents("gate.held").filter((event) => event.dims?.gate === "run.test.suite");
        expect(held.at(-1)?.dims).toMatchObject({
            family: "run",
            domain: "dev",
            action: "refuse",
            preset: "on-battery",
            origin: "domain",
            source: "battery",
            percent: 42,
        });
        const check = spoolEvents("check.run").filter((event) => event.dims?.gate === "run.test.suite");
        expect(check.at(-1)).toMatchObject({ value: 0, dims: { outcome: "held", trigger: "run", check: "test" } });
        expect(check.at(-1)?.dims).not.toHaveProperty("turn");
    });

    test("a held job skips with exit 0; a run gate hands GT_POWER_DECIDED to its work", async () => {
        const held = await runGated(
            {
                gate: "job.build-purge",
                caller: { where: "GenesisClaude", command: "build-purge --apply" },
                work: async () => ({ kind: "pass" }),
            },
            { store: fixedStore(rules), overrides: NO_OVERRIDES, readSignals: async () => onBattery(42) }
        );
        expect(held.ran).toBe(false);
        expect(exitCodeOf(held)).toBe(0);

        let childEnv: Record<string, string> = {};
        const ran = await runGated(
            {
                gate: "run.typecheck",
                caller: { where: "test", command: "bun run typecheck" },
                work: async (envForChild) => {
                    childEnv = envForChild;
                    return { kind: "fail", exitCode: 2 };
                },
            },
            {
                store: fixedStore(undefined),
                overrides: NO_OVERRIDES,
                now: () => 1234,
                readSignals: async () => onBattery(42),
            }
        );
        expect(childEnv).toEqual({ GT_POWER_DECIDED: "run.typecheck@1234" });
        expect(exitCodeOf(ran)).toBe(2);
        const check = spoolEvents("check.run").filter((event) => event.dims?.gate === "run.typecheck");
        expect(check.at(-1)?.dims).toMatchObject({ outcome: "fail", source: "battery", percent: 42 });
    });

    test("env.power: GT_POWER=off forces, GT_POWER_DECIDED passes on unchanged", async () => {
        env.testing.set("GT_POWER", "off");
        env.testing.set("GT_POWER_DECIDED", `pre-push.typecheck@${Date.now()}`);
        const overrides = readOverrides();
        expect(overrides.force).toBe(true);
        expect(overrides.outer?.gate).toBe("pre-push.typecheck");
        const verdict = await evaluateGate({ gate: "run.typecheck", runtime: { store: fixedStore(rules), overrides } });
        expect(verdict).toMatchObject({ run: true, why: { kind: "outer", gate: "pre-push.typecheck" } });
        expect(decisionEnv(verdict, 99)).toEqual({ GT_POWER_DECIDED: `pre-push.typecheck@${overrides.outer?.at}` });
    });

    test("a work that throws is recorded as a failed check.run and the error reaches the caller", async () => {
        // Below a job of `tools pool`, which measures the whole command: the event says so.
        env.testing.set("GT_POOL_JOB", `${process.pid}.${poolSession()}`);
        await expect(
            runGated(
                {
                    gate: "run.lint-biome",
                    caller: { where: "test", command: "bun run lint:biome" },
                    work: async () => {
                        throw new Error("lint crashed");
                    },
                },
                { store: fixedStore(undefined), overrides: NO_OVERRIDES, readSignals: async () => onBattery(42) }
            )
        ).rejects.toThrow("lint crashed");
        const check = spoolEvents("check.run").filter((event) => event.dims?.gate === "run.lint-biome");
        expect(check.at(-1)?.dims).toMatchObject({ outcome: "fail", source: "battery", percent: 42, turn: true });
    });

    test("a finished check never waits for the battery read beside it", async () => {
        const result = await runGated(
            {
                gate: "run.lint-rules",
                caller: { where: "test", command: "bun run lint:rules" },
                work: async () => ({ kind: "pass" }),
            },
            { store: fixedStore(undefined), overrides: NO_OVERRIDES, readSignals: () => new Promise(() => {}) }
        );
        expect(result.ran).toBe(true);
        const check = spoolEvents("check.run").filter((event) => event.dims?.gate === "run.lint-rules");
        expect(check.at(-1)?.dims).toMatchObject({ outcome: "pass" });
        expect(check.at(-1)?.dims?.source ?? null).toBeNull();
    });

    test("recordPowerSample records the four values that are known", () => {
        expect(recordPowerSample(onBattery(64), "sample")).toBe(4);
        const percent = spoolEvents("power.battery_percent").at(-1);
        expect(percent).toMatchObject({
            value: 64,
            dims: { source: "battery", state: "discharging", sampler: "sample" },
        });
    });

    test("the method table: view, apply and pause round-trip through the store", async () => {
        const { store } = freshStore();
        const methods = createPowerMethods({
            store,
            readSignals: async () => onBattery(30),
            daemonTasks: () => ["disk-build-purge"],
            now: () => Date.now(),
            overrides: () => NO_OVERRIDES,
        });
        const applied = await methods.apply({
            ops: [{ op: "set-gate", key: "daemon.disk-build-purge", rule: { preset: "on-battery" } }],
            by: "test",
        });
        expect(applied.gates.find((gate) => gate.info.id === "daemon.disk-build-purge")?.verdict.run).toBe(false);
        const assumed = await methods.view({ assume: { source: "ac", percent: 100 } });
        expect(assumed.assumed).toBe(true);
        expect(assumed.gates.find((gate) => gate.info.id === "daemon.disk-build-purge")?.verdict.run).toBe(true);
        const paused = await methods.pause({ scope: "tooling", forMs: 60_000, by: "test" });
        expect(paused.gates.find((gate) => gate.info.id === "daemon.disk-build-purge")?.verdict).toMatchObject({
            run: true,
            why: { kind: "paused" },
        });
        await expect(methods.apply({ ops: [{ op: "clear-gate", key: "x" }], by: "test" })).rejects.toThrow(
            "not a gate"
        );
    });

    test("a write is confirmed when the power read after it fails", async () => {
        const { store } = freshStore();
        const methods = createPowerMethods({
            store,
            readSignals: async () => {
                throw new Error("the power read took over 10s");
            },
            daemonTasks: () => [],
            now: () => Date.now(),
            overrides: () => NO_OVERRIDES,
        });
        const applied = await methods.apply({
            ops: [{ op: "set-gate", key: "pre-push.biome", rule: { preset: "on-battery" } }],
            by: "test",
        });
        expect(store.read().policy.dev.gates["pre-push.biome"]).toEqual({ preset: "on-battery" });
        expect(wholeReadFailure(applied.read)).toBe("the power read took over 10s");
        const paused = await methods.pause({ scope: "dev", forMs: 60_000, by: "test" });
        expect(Object.keys(paused.pauses.pauses)).toEqual(["dev"]);
        await expect(methods.view({})).rejects.toThrow("took over 10s");
    });
});
