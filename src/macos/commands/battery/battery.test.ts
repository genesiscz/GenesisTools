import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import type { PowerSnapshot } from "@genesiscz/utils/macos/power";
import { createPowerStore } from "@genesiscz/utils/power";
import { createPowerMethods } from "@genesiscz/utils/power/api";
import { setBackend } from "@genesiscz/utils/prompts/p";
import { makeTestBackend } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { getBackend } from "@genesiscz/utils/prompts/p/backend";
import { Storage } from "@genesiscz/utils/storage";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { Command } from "commander";
import { parseDurationFlag, presetOp, ruleSetOp } from "./args";
import * as context from "./context";
import {
    daemonEvery,
    formatMinutes,
    formatWatts,
    matchGates,
    pauseLines,
    powerRows,
    presetText,
    statusLine,
} from "./format";
import { registerBatteryCommand } from "./index";
import { runMonitor } from "./monitor";

const onBattery: PowerSnapshot = {
    at: new Date(2026, 11, 8, 20, 15, 3).getTime(),
    signals: {
        battery: {
            ok: true,
            value: {
                source: "battery",
                battery: {
                    percent: 64,
                    state: "discharging",
                    minutesToEmpty: 125,
                    minutesToFull: null,
                    cycleCount: 80,
                },
                adapter: null,
                flow: { wallWatts: 0, systemWatts: 8.24, batteryWatts: -8.4 },
                reader: "ioreg",
            },
        },
        lid: { ok: true, value: { lidClosed: false } },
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
                    { pid: 2, name: "coreaudiod", assertion: "PreventUserIdleSystemSleep", label: null, system: true },
                ],
            },
        },
        powerMode: { ok: false, reason: "pmset timed out" },
    },
};

describe("format", () => {
    test("watts and minutes, with a dash for an unknown value", () => {
        expect(formatWatts(8.24)).toBe("8.2 W");
        expect(formatWatts(null)).toBe("—");
        expect(formatMinutes(null)).toBe("—");
        expect(formatMinutes(125)).toContain("2h");
    });

    test("power rows name every signal, a failed read says why and an unread one says so", () => {
        const rows = new Map(powerRows(onBattery));
        expect(rows.get("Source")).toBe("battery");
        expect(rows.get("Battery")).toBe("64% discharging");
        expect(rows.has("To empty")).toBe(true);
        expect(rows.get("Keep awake")).toBe("by Amphetamine; system: coreaudiod");
        expect(rows.get("Power mode")).toBe("unknown (pmset timed out)");
        expect(rows.get("Thermal")).toBe("not read");
        expect(rows.has("Adapter")).toBe(false);
    });

    test("the monitor line carries the clock, the battery and the keep-awake app", () => {
        const line = statusLine(onBattery);
        expect(line.startsWith("20:15:03 battery 64% discharging")).toBe(true);
        expect(line).toContain("system 8.2 W");
        expect(line).toContain("awake by Amphetamine");
        expect(line).not.toContain("mode");
    });

    test("pause lines: none when active, one per paused scope", () => {
        expect(pauseLines({ pauses: {} })).toEqual([]);
        const lines = pauseLines({ pauses: { dev: { at: 0, until: null, by: "cli", reason: "release day" } } });
        expect(lines).toEqual(["dev: paused until resumed by cli (release day)"]);
    });

    test("preset text joins the OR groups in the CLI form", () => {
        expect(presetText({ holdWhen: [] })).toBe("never holds");
        expect(presetText({ holdWhen: [{ on: "battery", batteryBelow: 90 }, { batteryBelow: 30 }] })).toBe(
            "on=battery,below=90 OR below=30"
        );
    });

    test("daemon every: whole minutes or hours only, at least one minute", () => {
        expect(daemonEvery(600_000)).toBe("every 10 minutes");
        expect(daemonEvery(60_000)).toBe("every 1 minute");
        expect(daemonEvery(7_200_000)).toBe("every 2 hours");
        expect(daemonEvery(30_000)).toBeNull();
    });

    test("matchGates: exact id, a pattern, a family name", () => {
        const gate = (id: string, family: string) => ({ info: { id, family } });
        const gates = [
            gate("pre-push.typecheck", "pre-push"),
            gate("pre-push.guard.logging-guard", "pre-push"),
            gate("run.test.suite", "run"),
        ];
        const ids = (query: string) => matchGates(gates, query).map((g) => g.info.id);
        expect(ids("run.test.suite")).toEqual(["run.test.suite"]);
        expect(ids("pre-push.guard.*")).toEqual(["pre-push.guard.logging-guard"]);
        expect(ids("pre-push")).toEqual(["pre-push.typecheck", "pre-push.guard.logging-guard"]);
        expect(ids("nope")).toEqual([]);
    });
});

describe("args", () => {
    test("rules set: a domain takes a preset or inherit", () => {
        expect(ruleSetOp("dev", "battery-under-90")).toEqual({
            ok: true,
            value: { op: "set-domain", domain: "dev", preset: "battery-under-90" },
        });
        expect(ruleSetOp("tooling", "inherit")).toEqual({ ok: true, value: { op: "clear-domain", domain: "tooling" } });
    });

    test("rules set: a gate or a pattern; off is the built-in preset; an unknown gate is refused", () => {
        expect(ruleSetOp("pre-push.typecheck", "off")).toEqual({
            ok: true,
            value: { op: "set-gate", key: "pre-push.typecheck", rule: { preset: "off" } },
        });
        expect(ruleSetOp("pre-push.guard.*", "inherit")).toEqual({
            ok: true,
            value: { op: "clear-gate", key: "pre-push.guard.*" },
        });
        expect(ruleSetOp("pre-push.nope", "off").ok).toBe(false);
        expect(ruleSetOp("pre-push.placeholder-check", "off").ok).toBe(false);
    });

    test("rules preset: each --when is one OR group; --remove takes --replace-with", () => {
        expect(presetOp({ name: "low", when: ["on=battery,below=90", "below=30"], description: "d" })).toEqual({
            ok: true,
            value: {
                op: "put-preset",
                name: "low",
                preset: { description: "d", holdWhen: [{ on: "battery", batteryBelow: 90 }, { batteryBelow: 30 }] },
            },
        });
        expect(presetOp({ name: "low", when: [], remove: true, replaceWith: "off" })).toEqual({
            ok: true,
            value: { op: "remove-preset", name: "low", replaceWith: "off" },
        });
        expect(presetOp({ name: "low", when: [] }).ok).toBe(false);
        expect(presetOp({ name: "low", when: ["nonsense=1"] }).ok).toBe(false);
        expect(presetOp({ name: "low", when: ["below=40"], replaceWith: "off" }).ok).toBe(false);
    });

    test("duration flags: parsed, refused when empty or under the minimum", () => {
        expect(parseDurationFlag({ flag: "--every", text: "5s", minMs: 1000 })).toEqual({ ok: true, value: 5000 });
        expect(parseDurationFlag({ flag: "--every", text: "abc", minMs: 1000 }).ok).toBe(false);
        expect(parseDurationFlag({ flag: "--every", text: "30s", minMs: 60_000 }).ok).toBe(false);
    });
});

describe("tools macos battery monitor", () => {
    test("a read still running when the duration ends ends the monitor without a late tick", async () => {
        const started = Date.now();
        const result = await runMonitor({
            store: createPowerStore(),
            everyMs: 1_000,
            forMs: 50,
            record: false,
            json: true,
            readSignals: () => new Promise(() => {}),
        });

        expect(result).toEqual({ ticks: 0, events: 0 });
        expect(Date.now() - started).toBeLessThan(2_000);
    });
});

describe("tools macos battery pause and resume", () => {
    test("each confirmation says when the power status could not be read after the write", async () => {
        const store = createPowerStore({ storage: new Storage(`battery-pause-${process.pid}`) });
        const methods = createPowerMethods({
            store,
            readSignals: () => Promise.reject(new Error("pmset timed out")),
            daemonTasks: () => [],
            now: Date.now,
        });
        const open = spyOn(context, "openPower").mockResolvedValue({ store, methods });
        const written: string[] = [];
        const backend = makeTestBackend();
        backend.log.success = (text) => {
            written.push(text);
        };
        const original = getBackend();
        setBackend(backend);

        try {
            for (const verb of ["pause", "start", "resume"]) {
                const program = new Command();
                registerBatteryCommand(program);
                await program.parseAsync(["battery", verb], { from: "user" });
            }
        } finally {
            open.mockRestore();
            setBackend(original);
        }

        const said = written.filter((text) => text.includes("Current power status unavailable (pmset timed out)"));
        expect(said).toHaveLength(3);
    });
});

test.skipIf(process.platform !== "darwin")("a command that shows the power writes no last input", async () => {
    const lastInput = toolDataDir("power", "last-input.json");
    rmSync(lastInput, { force: true });
    const { signals } = await context.readSignals(["presence"]);
    expect(signals.presence?.ok).toBe(true);
    expect(existsSync(lastInput)).toBe(false);
});
