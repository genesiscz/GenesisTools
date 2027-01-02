import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import {
    createPowerStore,
    type GateVerdict,
    gateInfo,
    listGates,
    noteAnswers,
    type PowerLogEntry,
    type PowerMemory,
    parsePolicy,
} from "@genesiscz/utils/power";
import { assumeSnapshot, buildPowerView, createPowerMethods } from "@genesiscz/utils/power/api";
import { noteHold } from "@genesiscz/utils/power/log";
import * as signals from "@genesiscz/utils/power/signals";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import { formatMinutes, formatWatts } from "@genesiscz/utils/power/words";
import { setBackend } from "@genesiscz/utils/prompts/p";
import { makeTestBackend } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { getBackend } from "@genesiscz/utils/prompts/p/backend";
import { Storage } from "@genesiscz/utils/storage";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { stripAnsi } from "@genesiscz/utils/string";
import { captureOutput } from "@genesiscz/utils/test/capture-out";
import { Command } from "commander";
import { registerBatteryCommand } from "./commands";
import { parseDurationFlag, presetOp, ruleSetOp, ruleSetOps } from "./lib/args";
import * as context from "./lib/context";
import { explainGate } from "./lib/explain";
import { daemonEvery, matchGates, pauseLines, powerRows, presetText, statusLine } from "./lib/format";
import { GATE_NAMES, gateTitle } from "./lib/gates";
import { filterLog, logLines, moment, period } from "./lib/log-view";
import { runMonitor } from "./lib/monitor";
import { findWork } from "./lib/work";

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
        expect(
            assumeSnapshot({ base: onBattery, assume: { keepAwakeBy: ["work", "work"] }, now: 0 }).signals.keepAwake
        ).toMatchObject({ value: { by: ["work"] } });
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

describe("tools power monitor", () => {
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

describe("tools power pause and resume, under the older name too", () => {
    test("each confirmation says when the power status could not be read after the write", async () => {
        const store = createPowerStore({ storage: new Storage(`battery-pause-${process.pid}`) });
        const methods = createPowerMethods({
            store,
            readSignals: () => Promise.reject(new Error("pmset timed out")),
            daemonTasks: () => [],
            now: Date.now,
        });
        const open = spyOn(context, "openPower").mockResolvedValue({ store, methods, gates: [], tasks: [] });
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

describe("names", () => {
    const gates = listGates({
        daemonTasks: ["share-md-auto-sync", "disk-build-purge", "nobody-named-it"],
        names: GATE_NAMES,
    }).map((info) => ({ info }));
    const ids = (name: string) => findWork(gates, name).map(({ info }) => info.id);

    test("each name belongs to one gate that exists, and says what the work does", () => {
        expect(new Set(GATE_NAMES.map(({ id }) => id)).size).toBe(GATE_NAMES.length);
        for (const { id, title, explain } of GATE_NAMES) {
            expect(gateInfo(id)?.domain).toBe("tooling");
            expect(title.length).toBeGreaterThan(3);
            expect(explain.endsWith(".")).toBe(true);
        }
    });

    test("work is found by its title in any case, by its task, by its id, and by nothing else", () => {
        expect(ids("published NOTES")).toEqual(["daemon.share-md-auto-sync"]);
        expect(ids("share-md-auto-sync")).toEqual(["daemon.share-md-auto-sync"]);
        expect(ids("daemon.share-md-auto-sync")).toEqual(["daemon.share-md-auto-sync"]);
        expect(ids("published")).toEqual([]);
        expect(gateTitle("daemon.nobody-named-it")).toBe("daemon.nobody-named-it");
    });

    test("a job that only its own script knows is found by its id, and no other one is listed for it", async () => {
        const { gates: known } = await context.openPower("job.nobody-named-this");

        expect(findWork(known, "job.nobody-named-this").map(({ info }) => info.id)).toEqual(["job.nobody-named-this"]);
        expect((await context.openPower("job.")).gates).toHaveLength(known.length - 1);
        expect((await context.openPower("job.*")).gates).toHaveLength(known.length - 1);
        expect((await context.openPower("nonsense")).gates).toHaveLength(known.length - 1);
    });

    test("rules set takes a name, and one name sets the task and the job behind it", () => {
        const set = (target: string) => ruleSetOps({ target, value: "off", gates });

        expect(set("Build folder clean-up")).toEqual({
            ok: true,
            value: expect.arrayContaining([
                { op: "set-gate", key: "daemon.disk-build-purge", rule: { preset: "off" } },
                { op: "set-gate", key: "job.build-purge", rule: { preset: "off" } },
            ]),
        });
        expect(set("dev")).toEqual({ ok: true, value: [{ op: "set-domain", domain: "dev", preset: "off" }] });
        expect(set("Battery samples").ok).toBe(false);
        expect(set("nonsense")).toEqual({ ok: false, message: expect.stringContaining("is not a gate") });
    });
});

describe("the log in words", () => {
    const at = (hours: number, minutes: number, day = 31) => new Date(2026, 11, day, hours, minutes).getTime();
    const low = "the battery is at 33% (under 50%)";
    const change = {
        kind: "change",
        at: at(18, 9),
        mac: "battery → charger, 33 %",
        free: ["daemon.ai-usage-poll", "daemon.share-md-auto-sync"],
        held: [],
        still: [
            { gate: "daemon.disk-build-purge", because: low },
            { gate: "job.build-purge", because: low },
        ],
    } satisfies PowerLogEntry;
    const entries: PowerLogEntry[] = [
        {
            kind: "hold",
            at: at(17, 40),
            gate: "pre-push.typecheck",
            because: "the Mac is on battery",
            where: "pre-push",
        },
        change,
    ];
    const plain = (lines: string[]) => lines.map(stripAnsi);

    test("newest first, with names, one line for each reason", () => {
        expect(plain(logLines(entries, at(20, 0)))).toEqual([
            "Thursday 31 December",
            "18:09  battery → charger, 33 %",
            "       may run again  AI account limits, Published notes",
            `       still waits    Build folder clean-up: ${low}`,
            "17:40  pre-push",
            "       did not run    Typecheck changed projects: the Mac is on battery",
        ]);
    });

    test("the checks that one push left out are one row, and the next push is another", () => {
        const hold = (minute: number, gate: string, where = "GenesisTools pre-push"): PowerLogEntry => ({
            kind: "hold",
            at: at(17, minute),
            gate,
            because: "the Mac is on battery",
            where,
        });

        expect(
            plain(
                logLines(
                    [
                        hold(10, "pre-push.biome"),
                        hold(11, "pre-push.typecheck"),
                        hold(12, "run.typecheck", "GenesisTools"),
                        hold(40, "pre-push.biome"),
                        hold(46, "pre-push.typecheck"),
                    ],
                    at(20, 0)
                )
            )
        ).toEqual([
            "Thursday 31 December",
            "17:46  GenesisTools pre-push",
            "       did not run    Typecheck changed projects: the Mac is on battery",
            "17:40  GenesisTools pre-push",
            "       did not run    Biome on the changed files: the Mac is on battery",
            "17:12  GenesisTools",
            "       did not run    Typecheck changed projects: the Mac is on battery",
            "17:10  GenesisTools pre-push",
            "       did not run    Biome on the changed files, Typecheck changed projects: the Mac is on battery",
        ]);
    });

    test("--job keeps what changed for that work, --only keeps one kind", () => {
        expect(filterLog(entries, { gates: ["daemon.ai-usage-poll"] })).toEqual([
            { ...change, free: ["daemon.ai-usage-poll"], still: [] },
        ]);
        expect(filterLog(entries, { gates: ["daemon.disk-build-purge"] })).toEqual([]);
        expect(filterLog(entries, { kind: "hold" })).toEqual([entries[0]]);
    });

    test("--only holds leaves out what waits, and --only changes the checks", async () => {
        const now = Date.now();
        const held: GateVerdict[] = (["job.log-command", "run.typecheck"] as const).map((gate) => ({
            gate,
            run: false,
            hold: {
                action: "skip",
                domain: gate === "run.typecheck" ? "dev" : "tooling",
                family: gate === "run.typecheck" ? "run" : "job",
                rule: { preset: null, holdWhen: [], origin: { kind: "domain", domain: "tooling" } },
                matched: { on: "battery" },
                reasons: ["of a test"],
                snapshot: onBattery,
            },
        }));
        await noteAnswers({ verdicts: held, snapshot: onBattery, now });
        for (const verdict of held) {
            if (!verdict.run && verdict.gate === "run.typecheck") {
                noteHold({ verdict, where: "the log command", now });
            }
        }
        const printed = async (...args: string[]) => {
            const program = new Command();
            registerBatteryCommand(program);
            const { stdout } = await captureOutput(async () => {
                await program.parseAsync(["battery", "log", ...args], { from: "user" });
            });
            return stdout;
        };

        const holds = await printed("--only", "holds");
        expect(holds).toContain("the log command");
        expect(holds).not.toContain("job.log-command");
        const changes = await printed("--only", "changes");
        expect(changes).toContain("Waits now");
        expect(changes).toContain("job.log-command");
        expect(changes).not.toContain("the log command");
        const one = await printed("--job", "job.log-command");
        expect(one).toContain("job.log-command");
        expect(one).not.toContain("Waits now");
    });

    test("a time of today has no day", () => {
        expect(moment(at(17, 31), at(20, 0))).toBe("17:31");
        expect(period({ from: at(17, 31), to: at(18, 1) }, at(9, 0, 30))).toBe("31 December, 17:31 to 18:01");
    });

    test("the same day of another year is not today, and says its year", () => {
        const nextYear = new Date(2027, 11, 31, 20, 0).getTime();

        expect(moment(at(17, 31), nextYear)).toBe("31 December 2026, 17:31");
        expect(plain(logLines(entries, nextYear))[0]).toBe("Thursday, 31 December 2026");
    });

    test("a change between two checks of one push does not split their row", () => {
        const hold = (minute: number): PowerLogEntry => ({
            kind: "hold",
            at: at(17, minute),
            gate: "pre-push.biome",
            because: "the Mac is on battery",
            where: "pre-push",
        });
        const lines = logLines([hold(40), { ...change, at: at(17, 41) }, hold(42)], at(20, 0));

        expect(plain(lines).filter((line) => line.endsWith("pre-push"))).toHaveLength(1);
    });
});

describe("explain", () => {
    const now = new Date(2026, 11, 31, 20, 0).getTime();

    function explain(percent: number, memory: PowerMemory = { source: null, gates: {} }) {
        const policy = parsePolicy({
            presets: { quiet: { holdWhen: [{ on: "battery", batteryBelow: 70 }, { inUse: 10 }] } },
            tooling: { preset: "quiet" },
        }).policy;
        const [gate] = buildPowerView({
            inputs: { policy, problems: [], pauses: { pauses: {} }, revision: "r" },
            snapshot: assumeSnapshot({
                base: onBattery,
                assume: { source: "battery", percent, inUse: false },
                now,
            }),
            gates: listGates({ daemonTasks: ["share-md-auto-sync"], names: GATE_NAMES }).filter(
                ({ id }) => id === "daemon.share-md-auto-sync"
            ),
            overrides: { force: false, ci: false, outer: null },
            now,
        }).gates;
        const task = {
            name: "share-md-auto-sync",
            command: "true",
            every: "every 10 minutes",
            retries: 0,
            enabled: true,
        };
        const { title, explain: words, rows } = explainGate({ gate, task, memory, now, isOnly: true });
        return { title, explain: words, ...Object.fromEntries(rows) };
    }

    test("what it waits for, by whose rule, and the command that changes it", () => {
        expect(explain(80)).toMatchObject({
            title: "Published notes",
            explain: expect.stringContaining("web copy"),
            Runs: "every 10 minutes",
            Now: "it may run",
            "Waits when":
                "the Mac is on battery and the battery is under 70%, or somebody used the Mac in the last 10 min",
            Rule: 'preset "quiet", your default for background work',
            "When it waits":
                "the daemon asks again every 15 minutes; after 20 hours it runs although somebody uses the Mac",
            "Last waited": "not since the log began",
            "Change it": expect.stringContaining('rules set "Published notes" <preset|off|inherit>'),
        });
    });

    test("work that nobody asked to start does not wait, also when it would not start now", () => {
        expect(explain(64)).toMatchObject({
            Now: "it would not start now, because the Mac is on battery and the battery is at 64% (under 70%)",
        });
    });

    test("why it waits now, and since when", () => {
        const since = new Date(2026, 11, 30, 17, 31).getTime();
        const memory: PowerMemory = {
            source: "battery",
            gates: { "daemon.share-md-auto-sync": { held: { since, because: "the Mac is on battery" }, last: null } },
        };

        expect(explain(64, memory)).toMatchObject({
            Now: "it waits, because the Mac is on battery and the battery is at 64% (under 70%)",
            "Last waited": "since 30 December, 17:31, because the Mac is on battery",
        });
    });
});

describe("tools macos battery gate, which scripts outside this repository call", () => {
    async function exitCodeOf(gate: string, percent: number): Promise<number> {
        const store = createPowerStore();
        await store.apply([{ op: "set-domain", domain: "tooling", preset: "on-battery" }], "a test");
        const source = percent < 100 ? "battery" : "ac";
        const snapshot = assumeSnapshot({ base: onBattery, assume: { source, percent }, now: Date.now() });
        const read = spyOn(signals, "readPowerSignals").mockResolvedValue(snapshot);
        const before = process.exitCode;
        process.exitCode = 0;

        try {
            const program = new Command();
            registerBatteryCommand(program);
            // The test run itself is the work of a gate that decided already.
            await env.testing.withOverrides({ GT_POWER: "", GT_POWER_DECIDED: "", CI: "" }, async () => {
                await program.parseAsync(["battery", "gate", gate, "--command", "x"], { from: "user" });
            });
            return Number(process.exitCode);
        } finally {
            process.exitCode = before ?? 0;
            read.mockRestore();
        }
    }

    test("75 when the rules hold it, 0 when it may run, 2 for a gate that is none of its business", async () => {
        expect(await exitCodeOf("job.build-purge", 40)).toBe(75);
        expect(await exitCodeOf("job.build-purge", 100)).toBe(0);
        expect(await exitCodeOf("daemon.disk-build-purge", 40)).toBe(2);
        expect(await exitCodeOf("nonsense", 40)).toBe(2);
    });
});

test.skipIf(process.platform !== "darwin")("a command that shows the power writes no last input", async () => {
    const lastInput = toolDataDir("power", "last-input.json");
    rmSync(lastInput, { force: true });
    const { signals } = await context.readSignals(["presence"]);
    expect(signals.presence?.ok).toBe(true);
    expect(existsSync(lastInput)).toBe(false);
});
