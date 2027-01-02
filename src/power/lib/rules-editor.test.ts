import { describe, expect, test } from "bun:test";
import { createPowerStore } from "@genesiscz/utils/power";
import { createPowerMethods } from "@genesiscz/utils/power/api";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import {
    CANCEL_ANSWER,
    makeScriptedBackend,
    type ScriptedStep,
    step,
} from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { setPromptBackend } from "@genesiscz/utils/testing/prompt-mock";
import type { PowerCli } from "./context";

// Each step names the prompt it answers, so a script that drifts from the editor fails at the first wrong prompt.
const prompts = makeScriptedBackend();
setPromptBackend(prompts.backend);
const { select, multiselect, text, confirm } = step;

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
    return { store, methods, gates: [], tasks: [] };
}

async function edit(script: ScriptedStep[]): Promise<PowerCli> {
    prompts.play(script);
    const cli = powerCli();
    await runRulesEditor(cli);
    expect(prompts.left()).toBe(0);
    return cli;
}

function askedKinds(): string[] {
    return prompts.asked.map((prompt) => prompt.kind);
}

describe("tools macos battery rules, the TTY editor", () => {
    test("a domain default is saved as the domain's preset", async () => {
        const cli = await edit([select("domain"), select("dev"), select("on-battery"), select("done")]);

        expect(cli.store.read().policy.dev.preset).toBe("on-battery");
    });

    test("one gate, then a typed pattern, each get their own rule", async () => {
        const cli = await edit([
            select("gate"),
            select("pre-push.biome"),
            select("off"),
            select("gate"),
            select(""),
            text("pre-push.guard.*"),
            select("on-battery"),
            select("done"),
        ]);
        const gates = cli.store.read().policy.dev.gates;

        expect(gates["pre-push.biome"]).toEqual({ preset: "off" });
        expect(gates["pre-push.guard.*"]).toEqual({ preset: "on-battery" });
    });

    test("a pattern the catalog refuses changes nothing and returns to the menu", async () => {
        const before = powerCli().store.read().revision;
        const cli = await edit([select("gate"), select(""), text("nope"), select("on-battery"), select("done")]);

        expect(cli.store.read().revision).toBe(before);
    });

    test("a new preset of two OR-ed groups, each from the condition prompts", async () => {
        const cli = await edit([
            select("preset"),
            select(""),
            text("editor-low"),
            text("Low or lid closed"),
            multiselect(["batteryBelow"]),
            text("30"),
            confirm(true),
            multiselect(["on", "lidClosed"]),
            select("battery"),
            confirm(true),
            confirm(false),
            select("done"),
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
        const cli = await edit([select("remove"), select("editor-gone"), select("off"), select("done")]);
        const policy = cli.store.read().policy;

        expect(Object.hasOwn(policy.presets, "editor-gone")).toBe(false);
        expect(policy.dev.gates["pre-push.typecheck"]).toEqual({ preset: "off" });
    });

    test("a preview under an assumed power state reads only", async () => {
        const before = powerCli().store.read().revision;
        const cli = await edit([select("preview"), text("ac,90"), select("done")]);

        expect(askedKinds()).toEqual(["select", "text", "select"]);
        expect(cli.store.read().revision).toBe(before);
    });

    test("Escape inside a flow returns to the menu, and Escape at the menu ends the editor", async () => {
        const before = powerCli().store.read().revision;
        const cli = await edit([select("preset"), select(""), text(CANCEL_ANSWER), select(CANCEL_ANSWER)]);

        expect(askedKinds()).toEqual(["select", "select", "text", "select"]);
        expect(cli.store.read().revision).toBe(before);
    });

    test("Escape at 'Add another group' leaves the preset unsaved", async () => {
        const cli = await edit([
            select("preset"),
            select(""),
            text("editor-escaped"),
            text(""),
            multiselect(["batteryBelow"]),
            text("30"),
            confirm(CANCEL_ANSWER),
            select("done"),
        ]);

        expect(Object.hasOwn(cli.store.read().policy.presets, "editor-escaped")).toBe(false);
    });

    test("a script step of the wrong kind fails at that prompt", async () => {
        prompts.play([text("domain")]);
        await expect(runRulesEditor(powerCli())).rejects.toThrow("asked a select");
    });
});
