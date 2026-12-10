import { describe, expect, test } from "bun:test";
import type { PowerSnapshot } from "@genesiscz/utils/macos/power";
import { createPowerStore } from "@genesiscz/utils/power";
import { createPowerMethods } from "@genesiscz/utils/power/api";
import { CANCEL_ANSWER, makeTestBackend } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { setPromptBackend } from "@genesiscz/utils/testing/prompt-mock";
import type { PowerCli } from "./context";

const answers: unknown[] = [];
const asked: string[] = [];
const answer = (kind: string): unknown => {
    asked.push(kind);
    if (answers.length === 0) {
        throw new Error(`the editor asked one ${kind} more than the test queued`);
    }

    return answers.shift();
};

// The scripted answers are untyped on purpose: each prompt hands back what the test queued, CANCEL included.
setPromptBackend({
    ...makeTestBackend(),
    select: async () => answer("select") as never,
    multiselect: async () => answer("multiselect") as never,
    text: async () => answer("text") as never,
    confirm: async () => answer("confirm") as never,
});

const { runRulesEditor } = await import("./rules-editor");

/** On battery at 40%: the reading every view of these tests decides on. */
function onBattery40(): PowerSnapshot {
    return {
        at: Date.now(),
        signals: {
            battery: {
                ok: true,
                value: {
                    source: "battery",
                    battery: {
                        percent: 40,
                        state: "discharging",
                        minutesToEmpty: 90,
                        minutesToFull: null,
                        cycleCount: 1,
                    },
                    adapter: null,
                    flow: { wallWatts: 0, systemWatts: 9, batteryWatts: 9 },
                    reader: "ioreg",
                },
            },
        },
    };
}

function powerCli(): PowerCli {
    const store = createPowerStore();
    const methods = createPowerMethods({
        store,
        readSignals: async () => onBattery40(),
        daemonTasks: () => ["purge"],
        now: Date.now,
    });
    return { store, methods };
}

async function edit(script: unknown[]): Promise<PowerCli> {
    answers.length = 0;
    asked.length = 0;
    answers.push(...script);
    const cli = powerCli();
    await runRulesEditor(cli);
    expect(answers).toEqual([]);
    return cli;
}

describe("tools macos battery rules, the TTY editor", () => {
    test("a domain default is saved as the domain's preset", async () => {
        const cli = await edit(["domain", "dev", "on-battery", "done"]);

        expect(cli.store.read().policy.dev.preset).toBe("on-battery");
    });

    test("one gate, then a typed pattern, each get their own rule", async () => {
        const cli = await edit(["gate", "pre-push.biome", "off", "gate", "", "pre-push.guard.*", "on-battery", "done"]);
        const gates = cli.store.read().policy.dev.gates;

        expect(gates["pre-push.biome"]).toEqual({ preset: "off" });
        expect(gates["pre-push.guard.*"]).toEqual({ preset: "on-battery" });
    });

    test("a pattern the catalog refuses changes nothing and returns to the menu", async () => {
        const before = powerCli().store.read().revision;
        const cli = await edit(["gate", "", "nope", "on-battery", "done"]);

        expect(cli.store.read().revision).toBe(before);
    });

    test("a new preset of two OR-ed groups, each from the condition prompts", async () => {
        const cli = await edit([
            "preset",
            "",
            "editor-low",
            "Low or lid closed",
            ["batteryBelow"],
            "30",
            true,
            ["on", "lidClosed"],
            "battery",
            true,
            false,
            "done",
        ]);

        expect(cli.store.read().policy.presets["editor-low"]).toEqual({
            description: "Low or lid closed",
            holdWhen: [{ batteryBelow: 30 }, { on: "battery", lidClosed: true }],
        });
    });

    test("removing a preset in use switches its gates to the replacement", async () => {
        await powerCli().store.apply(
            [
                { op: "put-preset", name: "editor-gone", preset: { holdWhen: [{ on: "battery" }] } },
                { op: "set-gate", key: "pre-push.typecheck", rule: { preset: "editor-gone" } },
            ],
            "rules-editor test"
        );
        const cli = await edit(["remove", "editor-gone", "off", "done"]);
        const policy = cli.store.read().policy;

        expect(Object.hasOwn(policy.presets, "editor-gone")).toBe(false);
        expect(policy.dev.gates["pre-push.typecheck"]).toEqual({ preset: "off" });
    });

    test("a preview under an assumed power state reads only", async () => {
        const before = powerCli().store.read().revision;
        const cli = await edit(["preview", "ac,90", "done"]);

        expect(asked).toEqual(["select", "text", "select"]);
        expect(cli.store.read().revision).toBe(before);
    });

    test("Escape inside a flow returns to the menu, and Escape at the menu ends the editor", async () => {
        const before = powerCli().store.read().revision;
        const cli = await edit(["preset", "", CANCEL_ANSWER, CANCEL_ANSWER]);

        expect(asked).toEqual(["select", "select", "text", "select"]);
        expect(cli.store.read().revision).toBe(before);
    });
});
