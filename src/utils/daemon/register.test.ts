import { describe, expect, spyOn, test } from "bun:test";

describe("daemon task registration retention default", () => {
    test("a task registered without explicit retention gets a sane default, not undefined", async () => {
        const { registerTask } = await import("./register");
        const { getTask } = await import("./config");

        await registerTask({ name: "test-task", command: "echo hi", every: "every 1 hour", overwrite: true });
        const task = await getTask("test-task");

        expect(task?.retention).toBeDefined();
        expect(task?.retention?.minRuns).toBeGreaterThanOrEqual(1);
        expect(task?.retention?.maxAgeDays).toBeGreaterThan(0);
    });
});

describe("isTaskRegistered", () => {
    test("only reads: it never creates the daemon's folders, so a status command stays read-only", async () => {
        const { isTaskRegistered } = await import("./register");
        const { Storage } = await import("@genesiscz/utils/storage");
        const ensureDirs = spyOn(Storage.prototype, "ensureDirs");

        try {
            expect(await isTaskRegistered("never-registered")).toBe(false);
            expect(ensureDirs).not.toHaveBeenCalled();
        } finally {
            ensureDirs.mockRestore();
        }
    });
});

describe("updateTask", () => {
    test("writes priority and missed-run policy, and null or the default value clears them", async () => {
        const { registerTask } = await import("./register");
        const { getTask, updateTask } = await import("./config");
        await registerTask({ name: "nightly", command: "true", every: "every day at 03:00", overwrite: true });

        await updateTask("nightly", { priority: "low", missedRun: { mode: "retry-at", times: [" 10:00", "12:00"] } });
        expect(await getTask("nightly")).toMatchObject({
            priority: "low",
            missedRun: { mode: "retry-at", times: ["10:00", "12:00"] },
        });

        await updateTask("nightly", { priority: "normal", missedRun: { mode: "asap" }, timeoutMs: 60_000 });
        const cleared = await getTask("nightly");
        expect(cleared?.priority).toBe("normal");
        expect(cleared?.missedRun).toBeUndefined();
        expect(cleared?.timeoutMs).toBe(60_000);
    });

    test("rejects an invalid field and writes nothing", async () => {
        const { registerTask } = await import("./register");
        const { getTask, updateTask } = await import("./config");
        await registerTask({ name: "hourly", command: "true", every: "every 1 hour", overwrite: true });

        await expect(updateTask("hourly", { every: "sometimes", priority: "low" })).rejects.toThrow(/Invalid interval/);
        await expect(updateTask("hourly", { missedRun: { mode: "retry-at", times: ["25:00"] } })).rejects.toThrow(
            /HH:MM/
        );
        await expect(updateTask("hourly", { missedRun: { mode: "retry-at" } })).rejects.toThrow(/at least one time/);
        await expect(updateTask("missing", { priority: "low" })).rejects.toThrow(/not found/);
        await expect(updateTask("hourly", { command: "  ", priority: "low" })).rejects.toThrow(
            /command must not be empty/
        );
        expect((await getTask("hourly"))?.priority).toBeUndefined();
        expect((await getTask("hourly"))?.command).toBe("true");
    });

    test("replaces the command together with the schedule in one write", async () => {
        const { registerTask } = await import("./register");
        const { getTask, updateTask } = await import("./config");
        await registerTask({
            name: "purge",
            command: "case x in y) exec true ;; esac",
            every: "every day at 00:00",
            overwrite: true,
        });

        await updateTask("purge", { command: "exec true", every: "every 2 hours" });
        expect(await getTask("purge")).toMatchObject({ command: "exec true", every: "every 2 hours" });
    });
});

describe("registerTask default priority", () => {
    test("a fresh registration gets the tool's default; a priority the user set, even normal, wins", async () => {
        const { registerTask } = await import("./register");
        const { getTask, updateTask } = await import("./config");
        await registerTask({
            name: "heavy",
            command: "true",
            every: "every day at 04:00",
            priority: "low",
            overwrite: true,
        });
        expect((await getTask("heavy"))?.priority).toBe("low");

        await updateTask("heavy", { priority: "normal" });
        await registerTask({
            name: "heavy",
            command: "true",
            every: "every day at 04:00",
            priority: "low",
            overwrite: true,
        });
        expect((await getTask("heavy"))?.priority).toBe("normal");

        await registerTask({
            name: "plain",
            command: "true",
            every: "every 1 hour",
            priority: "normal",
            overwrite: true,
        });
        expect((await getTask("plain"))?.priority).toBeUndefined();
    });
});

describe("registerTask overwrite", () => {
    test("keeps the priority and missed-run policy the user set", async () => {
        const { registerTask } = await import("./register");
        const { getTask, updateTask } = await import("./config");
        await registerTask({ name: "scan", command: "true", every: "every day at 03:00", overwrite: true });
        await updateTask("scan", { priority: "high", missedRun: { mode: "on-wake" } });

        await registerTask({ name: "scan", command: "echo again", every: "every day at 03:00", overwrite: true });
        expect(await getTask("scan")).toMatchObject({
            command: "echo again",
            priority: "high",
            missedRun: { mode: "on-wake" },
        });
    });
});

describe("registerTask power rule", () => {
    test("seeds the rule of daemon.<task> and keeps a rule the user already set", async () => {
        const { registerTask } = await import("./register");
        const { getTask, hasLegacyPower } = await import("./config");
        const { createPowerStore } = await import("@genesiscz/utils/power");
        const store = createPowerStore();
        const rule = { holdWhen: [{ batteryBelow: 50 }] };

        await registerTask({ name: "reg-power", command: "true", every: "every 1 hour", overwrite: true, power: rule });
        expect(store.read().policy.tooling.gates["daemon.reg-power"]).toEqual(rule);
        expect(hasLegacyPower((await getTask("reg-power")) ?? {})).toBe(false);

        await store.apply([{ op: "set-gate", key: "daemon.reg-power", rule: { preset: "off" } }], "test");
        await registerTask({ name: "reg-power", command: "true", every: "every 1 hour", overwrite: true, power: rule });
        expect(store.read().policy.tooling.gates["daemon.reg-power"]).toEqual({ preset: "off" });
    });

    test("a rule the store refuses leaves no task behind, so the next ensure registers it again", async () => {
        const { registerTask } = await import("./register");
        const { getTask } = await import("./config");

        await expect(
            registerTask({
                name: "reg-refused-rule",
                command: "true",
                every: "every 1 hour",
                power: { preset: "no-such-preset" },
            })
        ).rejects.toThrow("no preset");
        expect(await getTask("reg-refused-rule")).toBeUndefined();
    });

    test("a task name that would make its gate a pattern takes no power rule", async () => {
        const { registerTask } = await import("./register");
        const { checkDaemonGateKey, getTask, updateTask } = await import("./config");
        const rule = { holdWhen: [{ batteryBelow: 50 }] };

        expect(checkDaemonGateKey("*")).toMatchObject({ ok: false, message: expect.stringContaining("pattern") });
        expect(checkDaemonGateKey("group.*").ok).toBe(false);
        await expect(
            registerTask({ name: "group.*", command: "true", every: "every 1 hour", power: rule })
        ).rejects.toThrow("pattern");
        expect(await getTask("group.*")).toBeUndefined();

        await registerTask({ name: "*", command: "true", every: "every 1 hour", overwrite: true });
        await expect(updateTask("*", { minBatteryPercent: 40 })).rejects.toThrow("pattern");
    });

    test("re-registering a task that still carries a battery minimum moves the minimum into the rules first", async () => {
        const { registerTask } = await import("./register");
        const { getTask, hasLegacyPower, upsertTask } = await import("./config");
        const { createPowerStore } = await import("@genesiscz/utils/power");
        // A task as stored before the power rules: `power` is no longer a field of DaemonTask.
        await upsertTask(
            Object.assign(
                { name: "reg-legacy", command: "true", every: "every 1 hour", retries: 0, enabled: true },
                { power: { minBatteryPercent: 35 } }
            )
        );

        await registerTask({ name: "reg-legacy", command: "echo new", every: "every 1 hour", overwrite: true });

        expect(createPowerStore().read().policy.tooling.gates["daemon.reg-legacy"]).toEqual({
            holdWhen: [{ batteryBelow: 35 }],
        });
        const stored = await getTask("reg-legacy");
        expect(stored?.command).toBe("echo new");
        expect(hasLegacyPower(stored ?? {})).toBe(false);
    });
});
