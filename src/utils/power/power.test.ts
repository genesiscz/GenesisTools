import { describe, expect, test } from "bun:test";
import type { BatterySignal } from "@genesiscz/utils/macos/power";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import { buildPowerView, parseAssume, toPolicyOp } from "./api";
import { checkGateKey, gateInfo, listGates } from "./catalog";
import { conditionText, evaluateCondition } from "./conditions";
import { decide, describeHold, neededSignals, OUTER_DECISION_TTL_MS } from "./decide";
import { diffSnapshots, policyThresholds } from "./events";
import { parseConditionText, parsePolicy, policyRevision, presetDef, withSeededGates } from "./policy";
import { BUILTIN_PRESETS } from "./presets";
import type { GateOverrides, PowerInputs, PowerPolicy } from "./types";

const NOW = 1_800_000_000_000;
const NO_OVERRIDES: GateOverrides = { force: false, ci: false, outer: null };

function battery(input: {
    source: BatterySignal["source"];
    percent: number;
    adapterWatts?: number;
    wallWatts?: number;
}): BatterySignal {
    const onBattery = input.source === "battery";
    return {
        source: input.source,
        battery: {
            percent: input.percent,
            state: onBattery ? "discharging" : "charging",
            minutesToEmpty: null,
            minutesToFull: null,
            cycleCount: 10,
        },
        adapter: onBattery ? null : { ratedWatts: input.adapterWatts ?? 140, name: "test adapter" },
        flow: {
            wallWatts: input.wallWatts ?? (onBattery ? 0 : 60),
            systemWatts: 20,
            batteryWatts: onBattery ? 20 : -40,
        },
        reader: "ioreg",
    };
}

function snap(signals: PowerSnapshot["signals"]): PowerSnapshot {
    return { at: NOW, signals };
}

const ON_BATTERY_64 = snap({ battery: { ok: true, value: battery({ source: "battery", percent: 64 }) } });
const ON_AC_100 = snap({ battery: { ok: true, value: battery({ source: "ac", percent: 100 }) } });

/** Martin's sketch of an aggressive config, domain-nested (spec delta 1). */
const AGGRESSIVE = {
    presets: {
        "battery-under-90": {
            description: "On battery and under 90%",
            holdWhen: [{ on: "battery", batteryBelow: 90 }],
        },
        "battery-or-low": { holdWhen: [{ on: "battery" }, { batteryBelow: 50 }] },
        "small-charger": { holdWhen: [{ on: "battery" }, { adapterWattsBelow: 60 }] },
    },
    dev: {
        preset: "battery-under-90",
        gates: {
            "pre-commit.*": { preset: "off" },
            "pre-push.biome": { preset: "off" },
            "run.test.files": { preset: "off" },
            "run.test.suite": { preset: "on-battery" },
            "run.lint-rules.all": { preset: "small-charger" },
        },
    },
    tooling: {
        preset: "on-battery",
        gates: {
            "daemon.services-idle-reap": { preset: "off" },
            "daemon.disk-build-purge": { preset: "battery-or-low" },
            "job.*": { preset: "on-battery" },
        },
    },
};

function inputsOf(raw: unknown, pauses: PowerInputs["pauses"] = { pauses: {} }): PowerInputs {
    const { policy, problems } = parsePolicy(raw);
    return { policy, problems, pauses, revision: policyRevision(raw) };
}

describe("catalog", () => {
    test("static, ungated, open and unknown gates", () => {
        expect(gateInfo("pre-push.typecheck")).toMatchObject({
            family: "pre-push",
            domain: "dev",
            action: "skip",
            check: "typecheck",
            ungated: null,
        });
        expect(gateInfo("pre-push.placeholder-check")?.ungated).toContain("personal-data");
        expect(gateInfo("daemon.anything")).toMatchObject({ family: "daemon", domain: "tooling", action: "defer" });
        expect(typeof gateInfo("daemon.power-sample")?.ungated).toBe("string");
        expect(gateInfo("run.test.suite")?.action).toBe("refuse");
        expect(gateInfo("pre-push.nope")).toBeNull();
        expect(gateInfo("nofamily.x")).toBeNull();
        expect(gateInfo("pre-push")).toBeNull();
    });

    test("gate keys: exact ids, patterns, ungated ids", () => {
        expect(checkGateKey("pre-push.guard.*")).toMatchObject({ ok: true, pattern: true, domain: "dev" });
        expect(checkGateKey("job.*")).toMatchObject({ ok: true, domain: "tooling" });
        expect(checkGateKey("pre-push.placeholder-check").ok).toBe(false);
        expect(checkGateKey("*").ok).toBe(false);
        expect(checkGateKey("bogus.*").ok).toBe(false);
        // A closed family's pattern must cover one of its gates; an open family takes any prefix.
        expect(checkGateKey("pre-push.gaurd.*")).toMatchObject({
            ok: false,
            message: expect.stringContaining("covers no"),
        });
        expect(checkGateKey("daemon.not-yet.*")).toMatchObject({ ok: true, pattern: true });
    });

    test("listGates adds daemon tasks and jobs", () => {
        const ids = listGates({ daemonTasks: ["disk-build-purge"], jobs: ["x"] }).map((info) => info.id);
        expect(ids).toContain("daemon.disk-build-purge");
        expect(ids).toContain("job.x");
        expect(ids).toContain("pre-commit.biome");
        expect(ids).toContain("commit-msg.check-commits");
    });
});

describe("parsePolicy", () => {
    test("the shipped default (no power key) has no rules and no problems", () => {
        const { policy, problems } = parsePolicy(undefined);
        expect(problems).toEqual([]);
        expect(policy).toEqual({ presets: {}, dev: { gates: {} }, tooling: { gates: {} } });
    });

    test("the aggressive config parses whole", () => {
        const { policy, problems } = parsePolicy(AGGRESSIVE);
        expect(problems).toEqual([]);
        expect(policy.dev.preset).toBe("battery-under-90");
        expect(Object.keys(policy.tooling.gates)).toEqual([
            "daemon.services-idle-reap",
            "daemon.disk-build-purge",
            "job.*",
        ]);
    });

    test("each bad entry is dropped on its own with a problem", () => {
        const { policy, problems } = parsePolicy({
            presets: {
                off: { holdWhen: [{ on: "battery" }] },
                empty: { holdWhen: [] },
                blank: { holdWhen: [{}] },
                typo: { holdWhen: [{ onn: "battery" }] },
                good: { holdWhen: [{ lidClosed: true }] },
            },
            dev: {
                preset: "missing",
                gates: {
                    "pre-push.placeholder-check": { preset: "off" },
                    "job.build-purge": { preset: "off" },
                    "pre-push.nope": { preset: "off" },
                    "pre-push.biome": { preset: "dangling" },
                    "pre-push.typecheck": { preset: "good" },
                },
            },
            extra: true,
        });
        const paths = problems.map((problem) => problem.path).sort();
        expect(paths).toEqual([
            "power.dev.gates.job.build-purge",
            "power.dev.gates.pre-push.biome",
            "power.dev.gates.pre-push.nope",
            "power.dev.gates.pre-push.placeholder-check",
            "power.dev.preset",
            "power.extra",
            "power.presets.blank",
            "power.presets.empty",
            "power.presets.off",
            "power.presets.typo",
        ]);
        expect(problems.find((p) => p.path === "power.dev.gates.job.build-purge")?.message).toContain(
            "belongs to tooling"
        );
        expect(Object.keys(policy.presets)).toEqual(["good"]);
        expect(policy.dev.gates).toEqual({ "pre-push.typecheck": { preset: "good" } });
        expect(policy.dev.preset).toBeUndefined();
    });

    test("the revision is stable across key order", () => {
        expect(policyRevision({ a: 1, b: { c: 2, d: 3 } })).toBe(policyRevision({ b: { d: 3, c: 2 }, a: 1 }));
        expect(policyRevision(undefined)).not.toBe(policyRevision({}));
    });

    test("condition text round-trips through the CLI tokens", () => {
        const parsed = parseConditionText("on=battery,below=90,lid-closed,keep-awake-by=Amphetamine|caffeinate");
        expect(parsed).toEqual({
            ok: true,
            condition: { on: "battery", batteryBelow: 90, lidClosed: true, keepAwakeBy: ["Amphetamine", "caffeinate"] },
        });
        if (parsed.ok) {
            expect(conditionText(parsed.condition)).toBe(
                "on=battery,below=90,lid-closed,keep-awake-by=Amphetamine|caffeinate"
            );
        }

        expect(parseConditionText("nope=1").ok).toBe(false);
        expect(parseConditionText("below=150").ok).toBe(false);
    });

    test("a process name holding | or , round-trips as one name", () => {
        const condition = { keepAwakeBy: ["Foo|Bar", "a,b", "back\\slash", "Amphetamine"] };
        const text = conditionText(condition);
        expect(text).toBe("keep-awake-by=Foo\\|Bar|a\\,b|back\\\\slash|Amphetamine");
        expect(parseConditionText(text)).toEqual({ ok: true, condition });
        expect(parseConditionText("on=battery,keep-awake-by=Amphetamine|caffeinate")).toEqual({
            ok: true,
            condition: { on: "battery", keepAwakeBy: ["Amphetamine", "caffeinate"] },
        });
    });

    test("an empty number and a word that is not true or false are refused", () => {
        expect(parseConditionText("wall-below=")).toMatchObject({
            ok: false,
            message: expect.stringContaining("number"),
        });
        expect(parseConditionText("wall-below= ").ok).toBe(false);
        expect(parseConditionText("wall-below=0")).toEqual({ ok: true, condition: { wallWattsBelow: 0 } });
        expect(parseConditionText("lid-closed=flase")).toMatchObject({
            ok: false,
            message: expect.stringContaining("true or false"),
        });
        expect(parseConditionText("lid-closed=false")).toEqual({ ok: true, condition: { lidClosed: false } });
        expect(parseConditionText("lid-closed")).toEqual({ ok: true, condition: { lidClosed: true } });
    });

    test("a built-in preset handed out by presetDef or the view is a copy", () => {
        const def = presetDef({ presets: {} }, "on-battery");
        if (!def) {
            throw new Error("on-battery is a built-in preset");
        }

        def.holdWhen[0].on = "ac";
        expect(presetDef({ presets: {} }, "on-battery")?.holdWhen).toEqual([{ on: "battery" }]);
        const view = buildPowerView({
            inputs: inputsOf(undefined),
            snapshot: ON_BATTERY_64,
            gates: [],
            overrides: NO_OVERRIDES,
            now: NOW,
        });
        const shown = view.presets.find((preset) => preset.name === "on-battery");
        if (!shown) {
            throw new Error("the view lists on-battery");
        }

        shown.def.holdWhen[0].on = "ac";
        expect(BUILTIN_PRESETS["on-battery"].holdWhen).toEqual([{ on: "battery" }]);
    });
});

describe("decide", () => {
    const aggressive = inputsOf(AGGRESSIVE);

    test("no rule: runs without reading power", () => {
        const inputs = inputsOf(undefined);
        const plan = { gate: "pre-push.typecheck" as const, inputs, overrides: NO_OVERRIDES, now: NOW };
        expect(neededSignals(plan).size).toBe(0);
        expect(decide({ ...plan, snapshot: snap({}) })).toMatchObject({ run: true, why: { kind: "no-rule" } });
    });

    test("the dev default holds a pre-push stage on battery at 64%, with the exact sentence", () => {
        const verdict = decide({
            gate: "pre-push.typecheck",
            inputs: aggressive,
            snapshot: ON_BATTERY_64,
            overrides: NO_OVERRIDES,
            now: NOW,
        });
        expect(verdict.run).toBe(false);
        if (verdict.run) {
            return;
        }

        expect(verdict.hold.action).toBe("skip");
        expect(
            describeHold(verdict, {
                where: "GenesisTools pre-push",
                command: "bun run typecheck --prefer-tsc-rs",
                rerun: "GT_POWER=off git push",
            })
        ).toBe(
            'warning: pre-push.typecheck at GenesisTools pre-push did not run "bun run typecheck --prefer-tsc-rs" because the Mac is on battery and the battery is at 64% (under 90%) (preset "battery-under-90", the dev default). GT_POWER=off git push runs it anyway.'
        );
    });

    test("on AC nothing in the aggressive config holds except the full audit on a small charger", () => {
        for (const gate of [
            "pre-push.typecheck",
            "run.test.suite",
            "daemon.disk-build-purge",
            "job.build-purge",
        ] as const) {
            expect(
                decide({ gate, inputs: aggressive, snapshot: ON_AC_100, overrides: NO_OVERRIDES, now: NOW }).run
            ).toBe(true);
        }

        const small = snap({ battery: { ok: true, value: battery({ source: "ac", percent: 100, adapterWatts: 30 }) } });
        const audit = decide({
            gate: "run.lint-rules.all",
            inputs: aggressive,
            snapshot: small,
            overrides: NO_OVERRIDES,
            now: NOW,
        });
        expect(audit.run).toBe(false);
    });

    test("exact entry beats a pattern, a longer pattern beats a shorter one, off runs", () => {
        const inputs = inputsOf({
            dev: {
                gates: {
                    "pre-push.*": { preset: "on-battery" },
                    "pre-push.guard.*": { preset: "off" },
                    "pre-push.guard.logging-guard": { holdWhen: [{ batteryBelow: 70 }] },
                },
            },
        });
        const of = (gate: "pre-push.guard.logging-guard" | "pre-push.guard.pid-safety-guard" | "pre-push.biome") =>
            decide({ gate, inputs, snapshot: ON_BATTERY_64, overrides: NO_OVERRIDES, now: NOW });
        expect(of("pre-push.guard.logging-guard")).toMatchObject({
            run: false,
            hold: { rule: { preset: null, origin: { kind: "gate", key: "pre-push.guard.logging-guard" } } },
        });
        expect(of("pre-push.guard.pid-safety-guard")).toMatchObject({ run: true, why: { kind: "off" } });
        expect(of("pre-push.biome")).toMatchObject({
            run: false,
            hold: { rule: { preset: "on-battery", origin: { key: "pre-push.*" } } },
        });
    });

    test("force, CI, a fresh outer decision and a pause run; a stale outer decision does not", () => {
        const base = { gate: "run.test.suite" as const, inputs: aggressive, snapshot: ON_BATTERY_64, now: NOW };
        expect(decide({ ...base, overrides: { ...NO_OVERRIDES, force: true } })).toMatchObject({
            run: true,
            why: { kind: "forced" },
        });
        expect(decide({ ...base, overrides: { ...NO_OVERRIDES, ci: true } })).toMatchObject({
            run: true,
            why: { kind: "ci" },
        });
        expect(
            decide({ ...base, overrides: { ...NO_OVERRIDES, outer: { gate: "pre-push.typecheck", at: NOW - 1000 } } })
        ).toMatchObject({
            run: true,
            why: { kind: "outer", gate: "pre-push.typecheck" },
        });
        expect(
            decide({
                ...base,
                overrides: { ...NO_OVERRIDES, outer: { gate: "x.y", at: NOW - OUTER_DECISION_TTL_MS - 1 } },
            }).run
        ).toBe(false);
        const paused = inputsOf(AGGRESSIVE, { pauses: { dev: { at: NOW - 10, until: NOW + 60_000, by: "test" } } });
        expect(decide({ ...base, inputs: paused, overrides: NO_OVERRIDES })).toMatchObject({
            run: true,
            why: { kind: "paused", scope: "dev" },
        });
        const expired = inputsOf(AGGRESSIVE, { pauses: { all: { at: NOW - 10, until: NOW - 1, by: "test" } } });
        expect(decide({ ...base, inputs: expired, overrides: NO_OVERRIDES }).run).toBe(false);
        const otherScope = inputsOf(AGGRESSIVE, { pauses: { tooling: { at: NOW - 10, until: null, by: "test" } } });
        expect(decide({ ...base, inputs: otherScope, overrides: NO_OVERRIDES }).run).toBe(false);
    });

    test("ungated and unknown gates always run", () => {
        const inputs = inputsOf({ dev: { preset: "on-battery" }, tooling: { preset: "on-battery" } });
        expect(
            decide({
                gate: "pre-push.placeholder-check",
                inputs,
                snapshot: ON_BATTERY_64,
                overrides: NO_OVERRIDES,
                now: NOW,
            })
        ).toMatchObject({ why: { kind: "ungated" } });
        expect(
            decide({ gate: "daemon.power-sample", inputs, snapshot: ON_BATTERY_64, overrides: NO_OVERRIDES, now: NOW })
        ).toMatchObject({ run: true, why: { kind: "ungated" } });
        expect(
            decide({ gate: "pre-push.nope", inputs, snapshot: ON_BATTERY_64, overrides: NO_OVERRIDES, now: NOW })
        ).toMatchObject({ why: { kind: "unknown-gate" } });
    });

    test("a seeded rule holds a gate without an entry, and never replaces an entry the user set", () => {
        const check = checkGateKey("daemon.disk-cold-compress");
        if (!check.ok) {
            throw new Error(check.message);
        }

        const seeds = [{ key: check.key, rule: { holdWhen: [{ batteryBelow: 70 }] } }];
        const seeded = (inputs: PowerInputs): PowerInputs => ({
            ...inputs,
            policy: withSeededGates(inputs.policy, seeds),
        });
        const verdict = decide({
            gate: "daemon.disk-cold-compress",
            inputs: seeded(inputsOf(undefined)),
            snapshot: ON_BATTERY_64,
            overrides: NO_OVERRIDES,
            now: NOW,
        });
        expect(verdict).toMatchObject({
            run: false,
            hold: { action: "defer", rule: { origin: { kind: "gate", key: "daemon.disk-cold-compress" } } },
        });
        if (!verdict.run) {
            expect(
                describeHold(verdict, { where: "daemon task disk-cold-compress", command: "cold-compress" })
            ).toContain("The daemon tries again later.");
        }

        const entry = inputsOf({ tooling: { gates: { "daemon.disk-cold-compress": { preset: "off" } } } });
        expect(
            decide({
                gate: "daemon.disk-cold-compress",
                inputs: seeded(entry),
                snapshot: ON_BATTERY_64,
                overrides: NO_OVERRIDES,
                now: NOW,
            }).run
        ).toBe(true);
    });

    test("a failed signal never matches and the gate runs with the reason", () => {
        const inputs = inputsOf({ dev: { preset: "on-battery" } });
        const failed = snap({ battery: { ok: false, reason: "ioreg took longer than 5000 ms" } });
        const verdict = decide({ gate: "run.typecheck", inputs, snapshot: failed, overrides: NO_OVERRIDES, now: NOW });
        expect(verdict).toMatchObject({ run: true, why: { kind: "power-unknown" } });
        if (verdict.run && verdict.why.kind === "power-unknown") {
            expect(verdict.why.reasons[0]).toContain("ioreg took longer");
        }
    });

    test("in-use holds while somebody works, never behind a locked screen, and an unknown idle time counts as used", () => {
        const at = (idleSeconds: number | null, locked: boolean | null) =>
            evaluateCondition({ inUse: 10 }, snap({ presence: { ok: true, value: { idleSeconds, locked } } })).match;
        expect(at(599, false)).toBe(true);
        expect(at(600, false)).toBe(false);
        expect(at(5, true)).toBe(false);
        expect(at(null, null)).toBe(true);
        expect(evaluateCondition({ inUse: 10 }, snap({}))).toMatchObject({ match: false });
        expect(parseConditionText("in-use=10")).toEqual({ ok: true, condition: { inUse: 10 } });
        expect(conditionText({ inUse: 10 })).toBe("in-use=10");
        expect(parseAssume("away")).toEqual({ ok: true, assume: { inUse: false } });
    });

    test("signal conditions read only their own signal", () => {
        const inputs = inputsOf({
            presets: {
                lid: { holdWhen: [{ lidClosed: true }] },
                awake: { holdWhen: [{ keepAwakeBy: ["amphetamine"] }] },
                quiet: { holdWhen: [{ lowPowerMode: true }, { thermalNotNominal: true }] },
                wall: { holdWhen: [{ wallWattsBelow: 30, systemWattsAbove: 10 }] },
            },
            dev: {
                gates: {
                    "run.typecheck": { preset: "lid" },
                    "run.lint-biome": { preset: "awake" },
                    "run.lint-dashboard": { preset: "quiet" },
                    "run.test.files": { preset: "wall" },
                },
            },
        });
        const plan = (gate: "run.typecheck" | "run.lint-biome" | "run.lint-dashboard" | "run.test.files") => ({
            gate,
            inputs,
            overrides: NO_OVERRIDES,
            now: NOW,
        });
        expect([...neededSignals(plan("run.typecheck"))]).toEqual(["lid"]);
        expect([...neededSignals(plan("run.lint-dashboard"))].sort()).toEqual(["powerMode", "thermal"]);
        expect([...neededSignals(plan("run.test.files"))]).toEqual(["battery"]);

        const lidClosed = snap({ lid: { ok: true, value: { lidClosed: true } } });
        expect(decide({ ...plan("run.typecheck"), snapshot: lidClosed })).toMatchObject({
            run: false,
            hold: { reasons: ["the lid is closed"] },
        });
        const amph = snap({
            keepAwake: {
                ok: true,
                value: {
                    active: true,
                    by: ["Amphetamine"],
                    owners: [
                        {
                            pid: 1,
                            name: "Amphetamine",
                            assertion: "PreventUserIdleSystemSleep",
                            label: null,
                            system: false,
                        },
                    ],
                },
            },
        });
        expect(decide({ ...plan("run.lint-biome"), snapshot: amph })).toMatchObject({
            run: false,
            hold: { reasons: ["Amphetamine keeps the Mac awake"] },
        });
        const hot = snap({
            powerMode: { ok: true, value: { mode: "automatic" } },
            thermal: { ok: true, value: { level: "2", cpuSpeedLimit: 70, nominal: false } },
        });
        expect(decide({ ...plan("run.lint-dashboard"), snapshot: hot })).toMatchObject({
            run: false,
            hold: { matched: { thermalNotNominal: true } },
        });
        const weakWall = snap({ battery: { ok: true, value: battery({ source: "ac", percent: 80, wallWatts: 20 }) } });
        expect(decide({ ...plan("run.test.files"), snapshot: weakWall }).run).toBe(false);
    });
});

describe("events", () => {
    test("transitions between two readings", () => {
        const prev = snap({
            battery: { ok: true, value: battery({ source: "ac", percent: 52 }) },
            lid: { ok: true, value: { lidClosed: false } },
            keepAwake: { ok: true, value: { active: true, by: ["caffeinate"], owners: [] } },
            powerMode: { ok: true, value: { mode: "automatic" } },
        });
        const next = snap({
            battery: { ok: true, value: battery({ source: "battery", percent: 48 }) },
            lid: { ok: true, value: { lidClosed: true } },
            keepAwake: { ok: true, value: { active: true, by: ["Amphetamine"], owners: [] } },
            powerMode: { ok: false, reason: "pmset failed" },
        });
        const events = diffSnapshots(prev, next, [50, 90]).map((event) => [
            event.kind,
            event.from,
            event.to,
            event.detail,
        ]);
        expect(events).toEqual(
            [
                ["source", "ac", "battery"],
                ["charge", "charging", "discharging"],
                ["battery-threshold", ">=50", "<50", "50%"],
                ["lid", "open", "closed"],
                ["keep-awake", "stopped", "started", "Amphetamine"],
                ["keep-awake", "started", "stopped", "caffeinate"],
            ].map((row) => (row.length === 3 ? [...row, null] : row))
        );
    });

    test("the thermal state leaving nominal at the same level is one event", () => {
        const thermal = (nominal: boolean): PowerSnapshot =>
            snap({ thermal: { ok: true, value: { level: "nominal", cpuSpeedLimit: nominal ? null : 80, nominal } } });
        const events = diffSnapshots(thermal(true), thermal(false), []).map((event) => [
            event.kind,
            event.from,
            event.to,
        ]);
        expect(events).toEqual([["thermal", "nominal", "throttled"]]);
        expect(diffSnapshots(thermal(true), thermal(true), [])).toEqual([]);
    });

    test("thresholds come from every preset and inline rule", () => {
        expect(policyThresholds(inputsOf(AGGRESSIVE).policy)).toEqual([50, 90]);
        const inline: PowerPolicy = {
            presets: {},
            dev: { gates: { "run.typecheck": { holdWhen: [{ batteryBelow: 30 }] } } },
            tooling: { gates: {} },
        };
        expect(policyThresholds(inline)).toEqual([30]);
    });
});

describe("api", () => {
    test("parseAssume", () => {
        expect(parseAssume("battery,40")).toEqual({ ok: true, assume: { source: "battery", percent: 40 } });
        expect(parseAssume("ac,lid-closed,keep-awake=Amphetamine|caffeinate,adapter=30")).toEqual({
            ok: true,
            assume: { source: "ac", lidClosed: true, keepAwakeBy: ["Amphetamine", "caffeinate"], adapterWatts: 30 },
        });
        expect(parseAssume("sideways").ok).toBe(false);
    });

    test("the view under an assumed battery shows what each gate decides", () => {
        const view = buildPowerView({
            inputs: inputsOf(AGGRESSIVE),
            snapshot: ON_BATTERY_64,
            gates: listGates({ daemonTasks: ["disk-build-purge", "services-idle-reap"] }),
            overrides: NO_OVERRIDES,
            now: NOW,
        });
        const summary = Object.fromEntries(view.gates.map((gate) => [gate.info.id, gate.verdict.run]));
        expect(summary["pre-push.typecheck"]).toBe(false);
        expect(summary["pre-push.biome"]).toBe(true);
        expect(summary["pre-push.placeholder-check"]).toBe(true);
        expect(summary["daemon.services-idle-reap"]).toBe(true);
        expect(summary["daemon.disk-build-purge"]).toBe(false);
        expect(view.presets.find((preset) => preset.name === "on-battery")?.usedBy).toEqual([
            "run.test.suite",
            "tooling",
            "job.*",
        ]);
        expect(view.schema.type).toBe("object");
    });

    test("toPolicyOp checks gate keys", () => {
        expect(toPolicyOp({ op: "set-gate", key: "pre-push.biome", rule: { preset: "off" } })).toEqual({
            op: "set-gate",
            key: "pre-push.biome",
            rule: { preset: "off" },
        });
        expect(() => toPolicyOp({ op: "clear-gate", key: "pre-push.placeholder-check" })).toThrow("never held");
    });
});

describe("power sources and assumptions read exactly", () => {
    test("a rule for wall power does not match while a UPS feeds the Mac", () => {
        const ups = snap({ battery: { ok: true, value: battery({ source: "ups", percent: 80 }) } });
        const ac = snap({ battery: { ok: true, value: battery({ source: "ac", percent: 80 }) } });

        expect(evaluateCondition({ on: "ac" }, ups).match).toBe(false);
        expect(evaluateCondition({ on: "battery" }, ups).match).toBe(false);
        expect(evaluateCondition({ on: "ac" }, ac).match).toBe(true);
    });

    test.each(["adapter=30=40", "ac=battery", "lid-closed=false", "hot=no"])("parseAssume refuses %s", (text) => {
        expect(parseAssume(text).ok).toBe(false);
    });
});
