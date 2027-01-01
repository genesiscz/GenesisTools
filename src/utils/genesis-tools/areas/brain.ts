/**
 * The `brain` area: every method of `brainApi` as an action, made from the method table. Each action has only a
 * `native` way, which calls the brain tool's door (`registerBrainDoor`). Who calls decides what is read: a person gets
 * every source that is on, an agent only what the owner opened to a model.
 */
import { type BrainMethodName, brainMethods } from "@genesiscz/utils/brain/api";
import { brainDoor } from "@genesiscz/utils/brain/door";
import { defineAction, defineArea } from "@genesiscz/utils/genesis-tools/actions/define";
import { z } from "zod";

/**
 * A question reads six places, each within 20 seconds. A written answer waits for a model after that, and the first one
 * for the owner's yes to an AI account, whose window stays open for 3 minutes.
 */
const BUDGET_MS: Record<BrainMethodName, number> = {
    ask: 45_000,
    answer: 330_000,
    notes: 15_000,
    sources: 15_000,
    use: 15_000,
    start: 30_000,
};

function actionOf<TArgs extends z.ZodType, TData extends z.ZodType>(method: {
    name: BrainMethodName;
    doc: string;
    params: TArgs;
    result: TData;
}) {
    const { name } = method;
    const result = z.object({
        ok: z.boolean(),
        data: method.result.optional(),
        error: z.string().optional(),
        fix: z.string().optional(),
    });

    return defineAction({
        summary: method.doc,
        args: method.params,
        result,
        timeoutMs: BUDGET_MS[name],
        native: async (ctx) => {
            const door = brainDoor();

            if (door === null) {
                return ctx.pass("the brain door is not registered in this process");
            }

            // The door carries data as unknown; the method's own schema says what it is.
            return result.parse(await door.call(name, ctx.args, ctx.facts.isAgent() ? "model" : "owner"));
        },
    });
}

// Written out, each from its own method, so every action keeps that method's arguments and result.
const actions = {
    ask: actionOf(brainMethods.ask),
    answer: actionOf(brainMethods.answer),
    notes: actionOf(brainMethods.notes),
    sources: actionOf(brainMethods.sources),
    use: actionOf(brainMethods.use),
    start: actionOf(brainMethods.start),
} satisfies Record<BrainMethodName, unknown>;

export const brain = defineArea({
    area: "brain",
    summary: "One question to everything on this Mac, and the owner's own notes",
    actions,
});

declare module "@genesiscz/utils/genesis-tools/actions/registry" {
    interface GenesisToolsAreas {
        brain: typeof brain;
    }
}
