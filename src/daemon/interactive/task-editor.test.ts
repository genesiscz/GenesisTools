import { describe, expect, test } from "bun:test";
import { createPowerStore } from "@genesiscz/utils/power";
import { CANCEL_ANSWER, makeTestBackend } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { setPromptBackend } from "@genesiscz/utils/testing/prompt-mock";

const answers: unknown[] = [];
const asked: string[] = [];
const answer = (kind: string): unknown => {
    asked.push(kind);
    return answers.shift();
};

// The scripted answers are untyped on purpose: each prompt hands back what the test queued, CANCEL included.
setPromptBackend({
    ...makeTestBackend(),
    select: async () => answer("select") as never,
    text: async () => answer("text") as never,
    confirm: async () => answer("confirm") as never,
});

const { getTask } = await import("../lib/config");
const { runTaskEditor, saveEditedTask } = await import("./task-editor");

/** Name, command, schedule, retries, description, then the power rule, default retention, create. */
function queue(name: string, power: unknown): void {
    answers.length = 0;
    asked.length = 0;
    answers.push(name, "echo hi", "every 5 minutes", "3", "", power, true, true);
}

describe("the daemon task editor asks for the power rule of the task's gate", () => {
    test("a preset becomes the rule of daemon.<name>, saved with the task", async () => {
        queue("editor-preset", "on-battery");
        const edited = await runTaskEditor();

        expect(asked).toEqual(["text", "text", "text", "select", "text", "select", "confirm", "confirm"]);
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
        expect(asked).toHaveLength(6);
    });
});
