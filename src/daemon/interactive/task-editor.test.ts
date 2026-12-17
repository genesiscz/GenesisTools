import { describe, expect, test } from "bun:test";
import { createPowerStore } from "@genesiscz/utils/power";
import { CANCEL_ANSWER, makeScriptedBackend, step } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { setPromptBackend } from "@genesiscz/utils/testing/prompt-mock";

// Each step names the prompt it answers, so a script that drifts from the editor fails at the first wrong prompt.
const prompts = makeScriptedBackend();
setPromptBackend(prompts.backend);

const { getTask } = await import("../lib/config");
const { runTaskEditor, saveEditedTask } = await import("./task-editor");

/** Name, command, schedule, retries, description, then the power rule, default retention, create. */
function queue(name: string, power: string | typeof CANCEL_ANSWER): void {
    prompts.play([
        step.text(name),
        step.text("echo hi"),
        step.text("every 5 minutes"),
        step.select("3"),
        step.text(""),
        step.select(power),
        step.confirm(true),
        step.confirm(true),
    ]);
}

function askedKinds(): string[] {
    return prompts.asked.map((prompt) => prompt.kind);
}

describe("the daemon task editor asks for the power rule of the task's gate", () => {
    test("a preset becomes the rule of daemon.<name>, saved with the task", async () => {
        queue("editor-preset", "on-battery");
        const edited = await runTaskEditor();

        expect(askedKinds()).toEqual(["text", "text", "text", "select", "text", "select", "confirm", "confirm"]);
        expect(edited?.powerOp).toEqual({
            op: "set-gate",
            key: "daemon.editor-preset",
            rule: { preset: "on-battery" },
        });

        if (!edited) {
            throw new Error("the editor returned no task");
        }

        await saveEditedTask(edited, "task-editor test");
        expect((await getTask("editor-preset"))?.command).toBe("echo hi");
        expect(createPowerStore().read().policy.tooling.gates["daemon.editor-preset"]).toEqual({
            preset: "on-battery",
        });
    });

    test("inherit on a gate without a rule changes nothing in the power rules", async () => {
        queue("editor-inherit", "inherit");
        const edited = await runTaskEditor();

        expect(edited?.powerOp).toBeNull();
        expect(edited?.task.name).toBe("editor-inherit");
    });

    test("inherit on a gate with its own rule clears the entry", async () => {
        await createPowerStore().apply(
            [{ op: "set-gate", key: "daemon.editor-clear", rule: { preset: "on-battery" } }],
            "task-editor test"
        );
        queue("editor-clear", "inherit");
        const edited = await runTaskEditor();

        expect(edited?.powerOp).toEqual({ op: "clear-gate", key: "daemon.editor-clear" });
    });

    test("Escape at the power rule creates no task", async () => {
        queue("editor-cancel", CANCEL_ANSWER);

        expect(await runTaskEditor()).toBeNull();
        expect(askedKinds()).toHaveLength(6);
    });

    test("the inherit hint names the rule inherit keeps, a pattern included", async () => {
        const store = createPowerStore();
        await store.apply([{ op: "set-gate", key: "daemon.*", rule: { preset: "on-battery" } }], "task-editor test");
        try {
            queue("editor-hint", "inherit");
            await runTaskEditor();
            const power = prompts.asked.find((prompt) => prompt.message.startsWith("Power rule"));
            const inherit = power?.options?.find((option) => option.value === "inherit");

            expect(inherit?.hint).toBe("the rule for daemon.*: on-battery");
        } finally {
            await store.apply([{ op: "clear-gate", key: "daemon.*" }], "task-editor test");
        }
    });
});
