import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PowerSnapshot } from "@genesiscz/utils/macos/power";
import { GATE_FAMILIES, gateInfo, type PowerInputs, parsePolicy } from "@genesiscz/utils/power";
import { descendantPids } from "@genesiscz/utils/process/processes";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import {
    forwardSignals,
    HOOK_SEQUENCES,
    heldVerdicts,
    hookGates,
    hookSignals,
    planHook,
    signalTree,
    stageGate,
} from "./hook-stage";

const ROOT = join(import.meta.dir, "../..");
const NOW = 1_765_000_000_000;
const NO_OVERRIDES = { force: false, ci: false, outer: null };

function inputs(power: unknown): PowerInputs {
    const { policy, problems } = parsePolicy(power);
    return { policy, problems, pauses: { pauses: {} }, revision: "test" };
}

const ON_BATTERY_50: PowerSnapshot = {
    at: NOW,
    signals: {
        battery: {
            ok: true,
            value: {
                source: "battery",
                battery: {
                    percent: 50,
                    state: "discharging",
                    minutesToEmpty: null,
                    minutesToFull: null,
                    cycleCount: null,
                },
                adapter: null,
                flow: { wallWatts: null, systemWatts: null, batteryWatts: null },
                reader: "ioreg",
            },
        },
    },
};

/** The stage names the pre-push hook passes to `stage` and `run_guard`, as the runner sees them. */
function prePushStages(): string[] {
    const hook = readFileSync(join(ROOT, ".githooks/pre-push"), "utf8");
    const stages = [...hook.matchAll(/^\s*(?:if ! )?(?:.*\| )?stage ([\w-]+) /gm)].map((m) => m[1]);
    const guards = [...hook.matchAll(/^\s*run_guard ([\w-]+) /gm)].map((m) => `guard:${m[1]}`);
    return [...stages, ...guards];
}

describe("signalTree", () => {
    test("a deadline kill reaches the processes a stage started, not only the stage", async () => {
        const child = Bun.spawn(["sh", "-c", "sleep 30 & wait"], {
            stdio: ["ignore", "ignore", "ignore"],
            env: process.env,
        });
        let started: number[] = [];
        for (let tries = 0; tries < 100 && started.length === 0; tries++) {
            await Bun.sleep(20);
            started = descendantPids(child.pid);
        }

        expect(started.length).toBeGreaterThan(0);
        signalTree(child, "SIGKILL");
        await child.exited;
        for (let tries = 0; tries < 100 && started.some(isProcessAlive); tries++) {
            await Bun.sleep(20);
        }

        expect(started.filter(isProcessAlive)).toEqual([]);
    });
});

describe("forwardSignals", () => {
    test("a finished stage keeps no signal handler", () => {
        const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
        const counts = () => signals.map((signal) => process.listenerCount(signal));
        const before = counts();
        const stop = forwardSignals({ pid: process.pid, kill: () => {} });
        expect(counts()).toEqual(before.map((count) => count + 1));
        stop();
        expect(counts()).toEqual(before);
    });
});

describe("the hooks and the gate catalog", () => {
    test("a hook with no sequence is refused, not reported as passed", () => {
        const home = mkdtempSync(join(tmpdir(), "hook-stage-"));
        const run = Bun.spawnSync([process.execPath, join(ROOT, "scripts/ci/hook-stage.ts"), "sequence", "pre-push"], {
            cwd: ROOT,
            env: { ...process.env, GENESIS_TOOLS_HOME: home },
        });

        expect(run.exitCode).toBe(2);
        expect(run.stdout.toString()).not.toContain("passed");
    });

    test("every pre-push stage is a catalog member or ungated, and every pre-push gate has a stage", () => {
        const stages = prePushStages();
        expect(stages).toContain("typecheck");
        expect(stages).toContain("guard:logging-guard");
        const gates = stages.map((stage) => stageGate("pre-push", stage));
        for (const gate of gates) {
            expect(gateInfo(gate), `${gate} is not in the pre-push family of the catalog`).not.toBeNull();
        }

        expect([...new Set(gates)].sort()).toEqual(hookGates("pre-push").sort());
    });

    test("every pre-commit sequence row is a catalog member, and every pre-commit gate has a row", () => {
        const gates = HOOK_SEQUENCES["pre-commit"].map((row) => stageGate("pre-commit", row.stage));
        for (const gate of gates) {
            expect(gateInfo(gate), `${gate} is not in the pre-commit family of the catalog`).not.toBeNull();
        }

        expect(gates.sort()).toEqual(hookGates("pre-commit").sort());
        expect(readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8")).toContain(
            "exec bun scripts/ci/hook-stage.ts sequence pre-commit"
        );
    });

    test("a guard stage maps to the guard member", () => {
        expect(stageGate("pre-push", "guard:entrypoint-imports")).toBe("pre-push.guard.entrypoint-imports");
        expect(stageGate("pre-commit", "biome-dashboard")).toBe("pre-commit.biome-dashboard");
        expect(Object.keys(GATE_FAMILIES["pre-push"].ungated).sort()).toEqual([
            "assistant-private-check",
            "placeholder-check",
            "stack-children",
        ]);
    });
});

describe("planHook", () => {
    const holdTypecheck = inputs({ dev: { gates: { "pre-push.typecheck": { holdWhen: [{ on: "battery" }] } } } });

    test("no rule reads no signal and holds nothing", () => {
        const empty = inputs(undefined);
        expect(hookSignals({ hook: "pre-push", inputs: empty, overrides: NO_OVERRIDES, now: NOW })).toEqual([]);
        const plan = planHook({
            hook: "pre-push",
            inputs: empty,
            overrides: NO_OVERRIDES,
            now: NOW,
            snapshot: { at: NOW, signals: {} },
            profile: true,
        });
        expect(heldVerdicts(plan)).toEqual([]);
    });

    test("one read serves every gate: a battery rule holds its gate and never an ungated stage", () => {
        expect(hookSignals({ hook: "pre-push", inputs: holdTypecheck, overrides: NO_OVERRIDES, now: NOW })).toEqual([
            "battery",
        ]);
        const plan = planHook({
            hook: "pre-push",
            inputs: holdTypecheck,
            overrides: NO_OVERRIDES,
            now: NOW,
            snapshot: ON_BATTERY_50,
            profile: true,
        });
        expect(heldVerdicts(plan).map((verdict) => verdict.gate)).toEqual(["pre-push.typecheck"]);
        expect(plan.verdicts["pre-push.placeholder-check"]).toMatchObject({ run: true, why: { kind: "ungated" } });
        expect(plan.verdicts["pre-push.biome"]).toMatchObject({ run: true, why: { kind: "no-rule" } });
    });

    test("GT_POWER=off, CI and an outer decision read nothing and hold nothing", () => {
        for (const overrides of [
            { ...NO_OVERRIDES, force: true },
            { ...NO_OVERRIDES, ci: true },
            { ...NO_OVERRIDES, outer: { gate: "pre-push.typecheck", at: NOW - 1000 } },
        ]) {
            expect(hookSignals({ hook: "pre-push", inputs: holdTypecheck, overrides, now: NOW })).toEqual([]);
            const plan = planHook({
                hook: "pre-push",
                inputs: holdTypecheck,
                overrides,
                now: NOW,
                snapshot: ON_BATTERY_50,
                profile: true,
            });
            expect(heldVerdicts(plan)).toEqual([]);
        }
    });
});
