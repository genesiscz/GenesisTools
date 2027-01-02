import { describe, expect, test } from "bun:test";
import type { BatterySignal } from "@genesiscz/utils/macos/power";
import { readLoad } from "@genesiscz/utils/system/load";
import { ASSUME_WORDS, assumeSnapshot, parseAssume } from "./assume";
import {
    CONDITION_KEYS,
    CONDITIONS,
    type ConditionKey,
    conditionText,
    describeCondition,
    evaluateCondition,
    type PowerCondition,
} from "./conditions";
import { parseConditionText } from "./policy";
import { POWER_SIGNAL_NAMES } from "./signals";
import type { PowerSignalReads, PowerSnapshot } from "./snapshot";

function battery(change: Partial<BatterySignal> = {}, percent = 40): PowerSignalReads {
    return {
        battery: {
            ok: true,
            value: {
                source: "battery",
                battery: {
                    percent,
                    state: "discharging",
                    minutesToEmpty: null,
                    minutesToFull: null,
                    cycleCount: null,
                },
                adapter: null,
                flow: { wallWatts: 0, systemWatts: 20, batteryWatts: 20 },
                reader: "ioreg",
                ...change,
            },
        },
    };
}

const CHARGER = {
    source: "ac",
    battery: { percent: 90, state: "charging", minutesToEmpty: null, minutesToFull: null, cycleCount: null },
    adapter: { ratedWatts: 30, name: null },
    flow: { wallWatts: 30, systemWatts: 8, batteryWatts: -10 },
} satisfies Partial<BatterySignal>;
const awakeBy = (...names: string[]): PowerSignalReads => ({
    keepAwake: {
        ok: true,
        value: {
            active: names.length > 0,
            by: names,
            owners: names.map((name, pid) => ({ pid, name, assertion: "x", label: null, system: false })),
        },
    },
});
const load = (perCore: number): PowerSignalReads => ({
    load: { ok: true, value: { one: perCore * 16, five: 0, fifteen: 0, cores: 16, perCore } },
});
const used = (idleSeconds: number | null, locked: boolean | null = false): PowerSignalReads => ({
    presence: { ok: true, value: { idleSeconds, locked } },
});

interface Row {
    condition: PowerCondition;
    text: string;
    rule: string;
    holds: PowerSignalReads;
    says: string;
    /** A Mac for which it does not hold, one step beside the limit where there is one. */
    runs: PowerSignalReads;
}

/** A new condition does not compile here until somebody says when it holds and what it says. */
const ROWS: Record<ConditionKey, Row> = {
    on: {
        condition: { on: "battery" },
        text: "on=battery",
        rule: "the Mac is on battery",
        holds: battery(),
        says: "the Mac is on battery",
        runs: battery({ source: "ups" }),
    },
    batteryBelow: {
        condition: { batteryBelow: 50 },
        text: "below=50",
        rule: "the battery is under 50%",
        holds: battery({}, 49),
        says: "the battery is at 49% (under 50%)",
        runs: battery({}, 50),
    },
    adapterWattsBelow: {
        condition: { adapterWattsBelow: 60 },
        text: "adapter-below=60",
        rule: "the charger is rated under 60 W",
        holds: battery(CHARGER),
        says: "the charger is rated 30 W (under 60 W)",
        runs: battery(),
    },
    draining: {
        condition: { draining: true },
        text: "draining",
        rule: "the battery gives power",
        holds: battery({ ...CHARGER, flow: { wallWatts: 30, systemWatts: 35, batteryWatts: 5 } }),
        says: "the battery gives 5 W beside the charger",
        runs: battery(CHARGER),
    },
    lidClosed: {
        condition: { lidClosed: true },
        text: "lid-closed",
        rule: "the lid is closed",
        holds: { lid: { ok: true, value: { lidClosed: true } } },
        says: "the lid is closed",
        runs: { lid: { ok: true, value: { lidClosed: null } } },
    },
    keepAwake: {
        condition: { keepAwake: true },
        text: "keep-awake",
        rule: "an app keeps the Mac awake",
        holds: awakeBy("Amphetamine"),
        says: "Amphetamine keeps the Mac awake",
        runs: awakeBy(),
    },
    keepAwakeBy: {
        condition: { keepAwakeBy: ["amphetamine", "a,b"] },
        text: "keep-awake-by=amphetamine|a\\,b",
        rule: "amphetamine or a,b keeps the Mac awake",
        holds: awakeBy("Zoom", "Amphetamine"),
        says: "Amphetamine keeps the Mac awake",
        runs: awakeBy("Zoom"),
    },
    lowPowerMode: {
        condition: { lowPowerMode: true },
        text: "low-power",
        rule: "Low Power Mode is on",
        holds: { powerMode: { ok: true, value: { mode: "low" } } },
        says: "Low Power Mode is on",
        runs: { powerMode: { ok: true, value: { mode: "high" } } },
    },
    thermalNotNominal: {
        condition: { thermalNotNominal: true },
        text: "hot",
        rule: "the Mac is hot",
        holds: { thermal: { ok: true, value: { level: "serious", cpuSpeedLimit: 60, nominal: false } } },
        says: "the thermal level is serious and the CPU is limited to 60%",
        runs: { thermal: { ok: true, value: { level: "nominal", cpuSpeedLimit: null, nominal: true } } },
    },
    systemWattsAbove: {
        condition: { systemWattsAbove: 19 },
        text: "system-above=19",
        rule: "the Mac draws over 19 W",
        holds: battery(),
        says: "the Mac draws 20 W (over 19 W)",
        runs: battery(CHARGER),
    },
    wallWattsBelow: {
        condition: { wallWattsBelow: 30 },
        text: "wall-below=30",
        rule: "the wall gives under 30 W",
        holds: battery(),
        says: "the wall gives 0 W (under 30 W)",
        runs: battery(CHARGER),
    },
    inUse: {
        condition: { inUse: 10 },
        text: "in-use=10",
        rule: "somebody used the Mac in the last 10 min",
        holds: used(599),
        says: "somebody used the Mac 9 min ago (under 10 min)",
        runs: used(600),
    },
    loadPerCore: {
        condition: { loadPerCore: 2 },
        text: "load=2",
        rule: "the load is over 2 per core",
        holds: load(2.5),
        says: "the load is 2.5 per core (over 2)",
        runs: load(2),
    },
};

const at = (signals: PowerSignalReads): PowerSnapshot => ({ at: 0, signals });

describe("conditions", () => {
    test.each(CONDITION_KEYS)("%s: holds, runs, does not know, and reads back from its own text", (key) => {
        const row = ROWS[key];

        expect(evaluateCondition(row.condition, at(row.holds))).toEqual({ match: true, reasons: [row.says] });
        expect(evaluateCondition(row.condition, at(row.runs))).toEqual({ match: false, unknown: [] });
        const signal = CONDITIONS[key].signal;
        expect(evaluateCondition(row.condition, at({}))).toEqual({
            match: false,
            unknown: [`the ${signal} signal was not read`],
        });
        expect(evaluateCondition(row.condition, at({ [signal]: { ok: false, reason: "gone" } }))).toEqual({
            match: false,
            unknown: [`the ${signal} signal failed: gone`],
        });
        expect(conditionText(row.condition)).toBe(row.text);
        expect(parseConditionText(row.text)).toEqual({ ok: true, condition: row.condition });
        expect(describeCondition(row.condition)).toBe(row.rule);
    });

    test("a locked screen is nobody at the Mac, and a Mac that does not say counts as used", () => {
        expect(evaluateCondition({ inUse: 10 }, at(used(0, true))).match).toBe(false);
        expect(evaluateCondition({ inUse: 10 }, at(used(null)))).toEqual({
            match: true,
            reasons: ["the Mac did not say when it was last used"],
        });
    });

    test.each<[PowerCondition, PowerSignalReads]>([
        [{ systemWattsAbove: 19 }, battery({ flow: { wallWatts: null, systemWatts: null, batteryWatts: null } })],
        [{ wallWattsBelow: 30 }, battery({ flow: { wallWatts: null, systemWatts: null, batteryWatts: null } })],
        [{ lowPowerMode: false }, { powerMode: { ok: true, value: { mode: null } } }],
    ])("a reading without the number is no answer, and never a hold: %j", (condition, signals) => {
        const signal = Object.keys(signals)[0];
        expect(evaluateCondition(condition, at(signals))).toEqual({
            match: false,
            unknown: [`the ${signal} signal has no value for this condition`],
        });
    });

    test("a battery that gives nothing beside the charger is not drained, and a charger counts only while it feeds the Mac", () => {
        const resting = battery({ ...CHARGER, flow: { wallWatts: 30, systemWatts: 30, batteryWatts: 0 } });
        expect(evaluateCondition({ draining: true }, at(resting)).match).toBe(false);
        expect(evaluateCondition({ adapterWattsBelow: 60 }, at(battery({ adapter: CHARGER.adapter }))).match).toBe(
            false
        );
    });

    test("two keys of one condition read as one sentence", () => {
        expect(describeCondition({ on: "battery", batteryBelow: 90 })).toBe(
            "the Mac is on battery and the battery is under 90%"
        );
    });
});

describe("--assume", () => {
    test("the words of every detector are offered, and no two are the same", () => {
        expect(new Set(ASSUME_WORDS).size).toBe(ASSUME_WORDS.length);
        expect(ASSUME_WORDS.length).toBeGreaterThanOrEqual(POWER_SIGNAL_NAMES.length);
    });

    test("a load for each core", () => {
        expect(parseAssume("load=9.5")).toEqual({ ok: true, assume: { loadPerCore: 9.5 } });
        expect(parseAssume("load=much").ok).toBe(false);

        const assumed = assumeSnapshot({ base: null, assume: { loadPerCore: 9.5 }, now: 0 });
        expect(evaluateCondition({ loadPerCore: 9 }, assumed)).toEqual({
            match: true,
            reasons: ["the load is 9.5 per core (over 9)"],
        });
    });

    test("the load is read for each core", () => {
        const { one, cores, perCore } = readLoad();
        expect(cores).toBeGreaterThan(0);
        expect(perCore * cores).toBeCloseTo(one, 6);
    });
});
