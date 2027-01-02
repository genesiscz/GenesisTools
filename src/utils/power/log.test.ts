import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { GateId } from "./catalog";
import { enforceGate, runGated } from "./gate";
import {
    changeOf,
    noteAnswers,
    type PowerLogPaths,
    type PowerMemory,
    readPowerLog,
    readPowerMemory,
    waitingGates,
} from "./log";
import { emptyPolicy } from "./policy";
import type { PowerSnapshot } from "./snapshot";
import type { GateVerdict, RunWhy } from "./types";

const NOON = new Date(2026, 11, 31, 12, 0).getTime();
const MINUTE = 60_000;
let counter = 0;
let paths: Required<PowerLogPaths>;

beforeEach(() => {
    counter++;
    const dir = join(tmpdir(), `power-log-${process.pid}-${counter}`);
    mkdirSync(dir, { recursive: true });
    paths = { logs: join(dir, "logs"), memory: join(dir, "power", "held.json") };
});

function mac(source: "ac" | "battery", percent: number): PowerSnapshot {
    return {
        at: NOON,
        signals: {
            battery: {
                ok: true,
                value: {
                    source,
                    battery: {
                        percent,
                        state: source === "ac" ? "charging" : "discharging",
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
}

const runs = (gate: GateId, why: RunWhy = { kind: "no-rule" }): GateVerdict => ({ gate, run: true, why });
const clear = (gate: GateId) =>
    runs(gate, {
        kind: "clear",
        rule: { preset: "on-battery", holdWhen: [], origin: { kind: "domain", domain: "tooling" } },
    });

function waits(gate: GateId, because = "the Mac is on battery"): GateVerdict {
    return {
        gate,
        run: false,
        hold: {
            action: "defer",
            domain: "tooling",
            family: "daemon",
            rule: { preset: "on-battery", holdWhen: [], origin: { kind: "domain", domain: "tooling" } },
            matched: { on: "battery" },
            reasons: [because],
            snapshot: mac("battery", 80),
        },
    };
}

describe("the change log of the power rules", () => {
    test("one line when jobs begin to wait, none while nothing changes, one when they are free again", async () => {
        const both = [waits("daemon.notes"), waits("daemon.build", "the battery is at 40% (under 50%)")];
        await noteAnswers({ verdicts: [clear("daemon.notes")], snapshot: mac("ac", 100), now: NOON }, paths);
        expect(readPowerLog({ since: 0, paths })).toEqual([]);

        await noteAnswers({ verdicts: both, snapshot: mac("battery", 40), now: NOON + MINUTE }, paths);
        await noteAnswers({ verdicts: both, snapshot: mac("battery", 39), now: NOON + 2 * MINUTE }, paths);
        await noteAnswers(
            { verdicts: [clear("daemon.notes"), both[1]], snapshot: mac("ac", 41), now: NOON + 3 * MINUTE },
            paths
        );

        expect(readPowerLog({ since: 0, paths })).toEqual([
            {
                kind: "change",
                at: NOON + MINUTE,
                mac: "battery, 40 %",
                free: [],
                held: [
                    { gate: "daemon.notes", because: "the Mac is on battery" },
                    { gate: "daemon.build", because: "the battery is at 40% (under 50%)" },
                ],
                still: [],
            },
            {
                kind: "change",
                at: NOON + 3 * MINUTE,
                mac: "battery → charger, 41 %",
                free: ["daemon.notes"],
                held: [],
                still: [{ gate: "daemon.build", because: "the battery is at 40% (under 50%)" }],
            },
        ]);
        expect(readPowerMemory(paths).gates).toEqual({
            "daemon.notes": {
                held: null,
                last: { from: NOON + MINUTE, to: NOON + 3 * MINUTE, because: "the Mac is on battery" },
                at: NOON + 3 * MINUTE,
            },
            "daemon.build": {
                held: { since: NOON + MINUTE, because: "the battery is at 40% (under 50%)" },
                last: null,
                at: NOON + MINUTE,
            },
        });
    });

    test("a pause and a changed rule say that it was not the Mac", () => {
        const memory: PowerMemory = {
            source: "battery",
            gates: { "daemon.notes": { held: { since: 1, because: "x" }, last: null } },
        };
        const textOf = (why: RunWhy) =>
            changeOf({ memory, verdicts: [runs("daemon.notes", why)], snapshot: mac("battery", 40), now: 2 })?.entry;

        expect(textOf({ kind: "paused", scope: "all", until: null })).toMatchObject({
            mac: "battery, 40 %, the rules are paused",
        });
        expect(textOf({ kind: "no-rule" })).toMatchObject({ mac: "battery, 40 %, the rules changed" });
    });

    test.each<RunWhy>([
        { kind: "forced" },
        { kind: "ci" },
        { kind: "outer", gate: "job.build-purge", at: 1 },
        {
            kind: "power-unknown",
            reasons: [],
            rule: { preset: null, holdWhen: [], origin: { kind: "domain", domain: "tooling" } },
        },
    ])("an answer that says nothing about the Mac frees nobody: $kind", (why) => {
        const memory: PowerMemory = {
            source: null,
            gates: { "job.x": { held: { since: 1, because: "x" }, last: null } },
        };
        expect(changeOf({ memory, verdicts: [runs("job.x", why)], snapshot: mac("ac", 1), now: 2 })).toBeNull();
    });

    test("a task that was switched off waits for nothing, which is no line; a job keeps waiting", async () => {
        await noteAnswers(
            { verdicts: [waits("daemon.notes"), waits("job.own-script")], snapshot: mac("battery", 40), now: NOON },
            paths
        );
        const now = NOON + MINUTE;
        const tasks = new Set(["daemon.build"]);

        expect(await noteAnswers({ verdicts: [], snapshot: mac("battery", 40), now, tasks }, paths)).toBeNull();
        expect(waitingGates(readPowerMemory(paths))).toEqual(["job.own-script"]);
        expect(readPowerMemory(paths).gates["daemon.notes"]?.last?.to).toBe(now);
        expect(readPowerLog({ since: 0, paths })).toHaveLength(1);
    });

    test("processes that see one change at the same moment write it once", async () => {
        const input = { verdicts: [waits("daemon.notes")], snapshot: mac("battery", 40), now: NOON };
        await Promise.all([noteAnswers(input, paths), noteAnswers(input, paths), noteAnswers(input, paths)]);

        expect(readPowerLog({ since: 0, paths })).toHaveLength(1);
    });

    test("two days are read oldest first, and a change that nobody read the battery for says so", async () => {
        const tomorrow = NOON + 24 * 60 * MINUTE;
        const away: PowerSnapshot = {
            at: 0,
            signals: { presence: { ok: true, value: { idleSeconds: 9, locked: true } } },
        };
        await noteAnswers({ verdicts: [clear("daemon.notes")], snapshot: away, now: tomorrow }, paths);
        await noteAnswers({ verdicts: [waits("daemon.notes")], snapshot: away, now: NOON }, paths);
        await noteAnswers({ verdicts: [clear("daemon.notes")], snapshot: away, now: tomorrow }, paths);

        expect(readPowerLog({ since: 0, paths }).map(({ at, ...entry }) => [at, "mac" in entry && entry.mac])).toEqual([
            [NOON, "the battery was not read"],
            [tomorrow, "the battery was not read"],
        ]);
    });

    test("a log that cannot be written never stops the work", async () => {
        writeFileSync(join(paths.logs, "..", "file"), "");
        const broken = { logs: paths.logs, memory: join(paths.logs, "..", "file", "held.json") };

        expect(
            await noteAnswers({ verdicts: [waits("daemon.notes")], snapshot: mac("battery", 40), now: NOON }, broken)
        ).toBeNull();
    });

    test("a line that the day log refused is written by the next answer, once", async () => {
        const blocked = join(paths.logs, "..", "blocked");
        writeFileSync(blocked, "");
        const input = { verdicts: [waits("daemon.notes")], snapshot: mac("battery", 40), now: NOON };
        await noteAnswers(input, { logs: blocked, memory: paths.memory });
        expect(waitingGates(readPowerMemory(paths))).toEqual(["daemon.notes"]);

        await noteAnswers(input, paths);
        await noteAnswers(input, paths);
        expect(readPowerLog({ since: 0, paths })).toHaveLength(1);
        expect(readPowerMemory(paths).pending).toBeUndefined();
    });

    test("a line that reached the day log before the memory failed is not written again", async () => {
        const input = { verdicts: [waits("daemon.notes")], snapshot: mac("battery", 40), now: NOON };
        const entry = await noteAnswers(input, paths);
        if (!entry) {
            throw new Error("expected a line");
        }

        writeFileSync(paths.memory, SafeJSON.stringify({ ...readPowerMemory(paths), pending: entry }));
        await noteAnswers(input, paths);

        expect(readPowerLog({ since: 0, paths })).toHaveLength(1);
        expect(readPowerMemory(paths).pending).toBeUndefined();
    });

    test("a wait keeps its start and takes the newest reason, without a line", async () => {
        const snapshot = mac("battery", 40);
        await noteAnswers({ verdicts: [waits("job.x")], snapshot, now: NOON }, paths);
        const hot = [waits("job.x", "the Mac is hot")];
        expect(await noteAnswers({ verdicts: hot, snapshot, now: NOON + MINUTE }, paths)).toBeNull();

        expect(readPowerMemory(paths).gates["job.x"]?.held).toEqual({ since: NOON, because: "the Mac is hot" });
        expect(readPowerLog({ since: 0, paths })).toHaveLength(1);
    });

    test("an answer that is older than the one on disk changes nothing", async () => {
        const snapshot = mac("battery", 40);
        await noteAnswers({ verdicts: [waits("job.x")], snapshot, now: NOON }, paths);
        await noteAnswers({ verdicts: [clear("job.x")], snapshot, now: NOON + 2 * MINUTE }, paths);
        const memory = readPowerMemory(paths);

        expect(changeOf({ memory, verdicts: [waits("job.x")], snapshot, now: NOON + MINUTE })).toBeNull();
    });

    test("a line of another shape is left out, and only the asked days are read", async () => {
        await noteAnswers({ verdicts: [waits("daemon.notes")], snapshot: mac("battery", 40), now: NOON }, paths);
        const [day] = readdirSync(paths.logs);
        expect(day).toBe("2026-12-31-power.jsonl");
        const path = join(paths.logs, day);
        writeFileSync(path, `{"kind":"later"}\nno json\n${readFileSync(path, "utf8")}`);

        expect(readPowerLog({ since: NOON, paths })).toHaveLength(1);
        expect(readPowerLog({ since: NOON + 1, paths })).toEqual([]);
    });
});

describe("enforceGate", () => {
    test("a job notes its own answer, and a held check on code is one line", async () => {
        const now = Date.now();
        const policy = emptyPolicy();
        policy.tooling.preset = "on-battery";
        policy.dev.preset = "on-battery";
        const inputs = { policy, problems: [], pauses: { pauses: {} }, revision: "r" };
        const runtime = {
            store: {
                configPath: "",
                statePath: "",
                read: () => inputs,
                apply: async () => inputs,
                pause: async () => inputs.pauses,
                resume: async () => inputs.pauses,
            },
            readSignals: async () => mac("battery", 40),
            overrides: { force: false, ci: false, outer: null },
        };

        expect((await enforceGate("job.power-log-test", { where: "a test", command: "x" }, runtime)).run).toBe(false);
        expect((await enforceGate("run.typecheck", { where: "a test", command: "x" }, runtime)).run).toBe(false);
        const gated = { gate: "job.power-log-gated", caller: { where: "a test", command: "x" } } as const;
        expect((await runGated({ ...gated, work: async () => ({ kind: "pass" }) }, runtime)).verdict.run).toBe(false);

        expect(readPowerMemory().gates["job.power-log-gated"]?.held?.because).toBe("the Mac is on battery");
        expect(Object.keys(readPowerMemory().gates)).not.toContain("run.typecheck");

        expect(readPowerMemory().gates["job.power-log-test"]?.held?.because).toBe("the Mac is on battery");
        const entries = readPowerLog({ since: now });
        expect(entries.find((entry) => entry.kind === "hold")).toMatchObject({
            gate: "run.typecheck",
            where: "a test",
        });
        expect(
            entries.some(
                (entry) => entry.kind === "change" && entry.held.some(({ gate }) => gate === "job.power-log-test")
            )
        ).toBe(true);
    });
});
