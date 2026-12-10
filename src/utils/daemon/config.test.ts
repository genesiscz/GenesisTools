import { describe, expect, spyOn, test } from "bun:test";
import { logger } from "@genesiscz/utils/logger";
import type { DaemonTask } from "./types";

describe("loadConfig every-field validation", () => {
    test("warns and filters out a task with a malformed every field", async () => {
        const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});

        try {
            const { validateTasks } = await import("./config");

            const tasks: DaemonTask[] = [
                {
                    name: "bad-task",
                    command: "echo hi",
                    every: "not-a-valid-interval",
                    retries: 0,
                    enabled: true,
                },
            ];

            const filtered = validateTasks(tasks);

            expect(warnSpy).toHaveBeenCalled();
            expect(filtered).toEqual([]);
        } finally {
            warnSpy.mockRestore();
        }
    });
});

describe("loadConfig task-name validation", () => {
    test("drops a hand-edited name that registerTask would refuse, so two tasks cannot share one log folder", async () => {
        const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});

        try {
            const { validateTasks } = await import("./config");
            const task = (name: string): DaemonTask => ({
                name,
                command: "echo hi",
                every: "every 1 hour",
                retries: 0,
                enabled: true,
            });

            const kept = validateTasks([task("sync/mail"), task("sync_mail"), task("up..dir"), task("plain")]);

            expect(kept.map((entry) => entry.name)).toEqual(["sync_mail", "plain"]);
            expect(warnSpy).toHaveBeenCalledTimes(2);
        } finally {
            warnSpy.mockRestore();
        }
    });
});

describe("validateTaskPatch battery minimum", () => {
    test("accepts 1 to 100 and null, refuses anything else", async () => {
        const { validateTaskPatch } = await import("./config");

        expect(validateTaskPatch({ minBatteryPercent: 50 })).toEqual([]);
        expect(validateTaskPatch({ minBatteryPercent: null })).toEqual([]);
        expect(validateTaskPatch({ minBatteryPercent: 0 })).toHaveLength(1);
        expect(validateTaskPatch({ minBatteryPercent: 101 })).toHaveLength(1);
        expect(validateTaskPatch({ minBatteryPercent: 49.5 })).toHaveLength(1);
    });
});

describe("migrateDaemonPower", () => {
    /** A task as stored before the power rules: `power` is no longer a field of DaemonTask. */
    function task(name: string, power?: { minBatteryPercent?: number }): DaemonTask {
        return Object.assign(
            { name, command: "true", every: "every 1 hour", retries: 0, enabled: true },
            power ? { power } : {}
        );
    }

    test("moves each battery minimum into its gate rule, keeps a rule the user set, removes task.power, and a second run changes nothing", async () => {
        const { getTask, hasLegacyPower, migrateDaemonPower, upsertTask } = await import("./config");
        const { createPowerStore } = await import("@genesiscz/utils/power");
        const store = createPowerStore();
        await upsertTask(task("mig-a", { minBatteryPercent: 40 }));
        await upsertTask(task("mig-b", { minBatteryPercent: 30 }));
        await upsertTask(task("mig-c"));
        await store.apply([{ op: "set-gate", key: "daemon.mig-b", rule: { preset: "off" } }], "test");

        const first = await migrateDaemonPower({ store });

        expect(first.seeded.sort()).toEqual(["mig-a", "mig-b"]);
        expect(first.removed.sort()).toEqual(["mig-a", "mig-b"]);
        const gates = store.read().policy.tooling.gates;
        expect(gates["daemon.mig-a"]).toEqual({ holdWhen: [{ batteryBelow: 40 }] });
        expect(gates["daemon.mig-b"]).toEqual({ preset: "off" });
        expect(gates["daemon.mig-c"]).toBeUndefined();
        expect(hasLegacyPower((await getTask("mig-a")) ?? {})).toBe(false);
        expect(hasLegacyPower((await getTask("mig-b")) ?? {})).toBe(false);

        const revision = store.read().revision;
        const second = await migrateDaemonPower({ store });
        expect(second).toEqual({ seeded: [], removed: [] });
        expect(store.read().revision).toBe(revision);
    });

    test("a crash between the two writes repeats harmlessly: the rule stays, the field goes", async () => {
        const { getTask, hasLegacyPower, migrateDaemonPower, upsertTask } = await import("./config");
        const { createPowerStore } = await import("@genesiscz/utils/power");
        const store = createPowerStore();
        await upsertTask(task("mig-crash", { minBatteryPercent: 25 }));
        // The first write of an interrupted run: the seed landed, task.power is still there.
        await store.apply(
            [{ op: "seed-gates", rules: [{ key: "daemon.mig-crash", rule: { holdWhen: [{ batteryBelow: 25 }] } }] }],
            "test"
        );
        const revision = store.read().revision;

        const result = await migrateDaemonPower({ store });

        expect(result.removed).toEqual(["mig-crash"]);
        expect(store.read().revision).toBe(revision);
        expect(hasLegacyPower((await getTask("mig-crash")) ?? {})).toBe(false);
    });
});

describe("updateTask battery minimum", () => {
    test("N writes the rule of daemon.<task>, off writes the off preset, and task.power goes", async () => {
        const { getTask, hasLegacyPower, updateTask, upsertTask } = await import("./config");
        const { createPowerStore } = await import("@genesiscz/utils/power");
        const store = createPowerStore();
        await upsertTask(
            Object.assign(
                { name: "upd-power", command: "true", every: "every 1 hour", retries: 0, enabled: true },
                { power: { minBatteryPercent: 10 } }
            )
        );

        await updateTask("upd-power", { minBatteryPercent: 60 }, { store });
        expect(store.read().policy.tooling.gates["daemon.upd-power"]).toEqual({ holdWhen: [{ batteryBelow: 60 }] });
        expect(hasLegacyPower((await getTask("upd-power")) ?? {})).toBe(false);

        await updateTask("upd-power", { minBatteryPercent: null }, { store });
        expect(store.read().policy.tooling.gates["daemon.upd-power"]).toEqual({ preset: "off" });
    });

    test("an unknown task writes no rule", async () => {
        const { updateTask } = await import("./config");
        const { createPowerStore } = await import("@genesiscz/utils/power");
        const store = createPowerStore();

        await expect(updateTask("upd-missing", { minBatteryPercent: 60 }, { store })).rejects.toThrow("not found");
        expect(store.read().policy.tooling.gates["daemon.upd-missing"]).toBeUndefined();
    });
});
