/**
 * The `work` area (work-items P7): every method of `workApi` as an action, made by one helper from the method
 * table, so the table stays the single source. Each action has only a `native` way, which calls the work tool's door
 * (`registerWorkDoor`); a process with no door passes with the reason. A successful write emits `work.changed`.
 */
import { defineAction, defineArea } from "@genesiscz/utils/genesis-tools/actions/define";
import { type WorkMethodName, workMethods } from "@genesiscz/utils/work/api";
import { workDoor } from "@genesiscz/utils/work/door";
import { replySchemaOf } from "@genesiscz/utils/work/wire";
import { z } from "zod";

/** The per-call options of a door, one key beside the method's own params (no method has a param of that name). */
const callSchema = z
    .object({
        request: z.string().optional().describe("a request id; a repeat with the same id returns the first reply"),
        dryRun: z.boolean().optional(),
        ownerSaid: z.string().optional().describe("the owner's words, when the owner asked for this write"),
        override: z
            .string()
            .optional()
            .describe("why this session does a write that a role rule refuses; the journal keeps it"),
        project: z.string().optional().describe("the project the calling surface shows; its rules apply"),
    })
    .optional();

export const workChangedSchema = z.object({
    method: z.string(),
    /** The ids the write touched, when its reply names them. */
    items: z.array(z.string()),
});

function itemsOf(data: unknown): string[] {
    if (typeof data !== "object" || data === null || !("items" in data) || !Array.isArray(data.items)) {
        return [];
    }

    return data.items.flatMap((item: unknown) =>
        typeof item === "object" && item !== null && "id" in item && typeof item.id === "string" ? [item.id] : []
    );
}

/** The first draft of a model waits for the owner's yes to an AI account, whose window stays open for 3 minutes. */
const BUDGET_MS: Partial<Record<WorkMethodName, number>> = { reminderWrite: 330_000 };

function actionOf(name: WorkMethodName) {
    const method = workMethods[name];
    return defineAction({
        summary: method.doc,
        args: method.params.extend({ call: callSchema }),
        result: replySchemaOf(method.result),
        ...(BUDGET_MS[name] === undefined ? {} : { timeoutMs: BUDGET_MS[name] }),
        native: async (ctx) => {
            const door = workDoor();

            if (door === null) {
                return ctx.pass("the work door is not registered in this process");
            }

            const { call, ...params } = ctx.args;
            const write = method.effect !== "read";

            // Inside the service the process is not the caller. A person at a surface writes as the owner; an agent
            // has no session the service could record, so its writes go through `tools work` or the MCP tools.
            if (ctx.service !== null && write && ctx.facts.isAgent()) {
                return ctx.pass(
                    "an agent writes through the work CLI or the work_* MCP tools, which record its session"
                );
            }

            const { project: surfaceProject, ...options } = call ?? {};
            const own = (params as { project?: unknown }).project;
            const project = surfaceProject ?? (typeof own === "string" ? own : "unknown");
            const reply = await door.call(name, params, {
                ...options,
                ...(ctx.service !== null && !ctx.facts.isAgent()
                    ? { caller: { kind: "surface" as const, project, surface: "hub" } }
                    : {}),
            });

            if (reply.ok && write && call?.dryRun !== true) {
                const changed =
                    name !== "configSet" ||
                    (typeof reply.data === "object" &&
                        reply.data !== null &&
                        "changed" in reply.data &&
                        Array.isArray(reply.data.changed) &&
                        reply.data.changed.length > 0);

                if (changed) {
                    ctx.emit("changed", { method: name, items: itemsOf(reply.data) });
                }
            }

            return reply;
        },
    });
}

type Method<M extends WorkMethodName> = (typeof workMethods)[M];

type Shape<M extends WorkMethodName> = Method<M>["params"] extends z.ZodObject<infer TShape> ? TShape : never;

type Data<M extends WorkMethodName> = Method<M>["result"] extends infer TData extends z.ZodType ? TData : never;

type WorkAction<M extends WorkMethodName> = ReturnType<
    typeof defineAction<z.ZodObject<Shape<M> & { call: typeof callSchema }>, ReturnType<typeof replySchemaOf<Data<M>>>>
>;

// Each action keeps the arguments and result of its own method. `fromEntries` loses the keys, so the type names them.
const actions = Object.fromEntries(
    (Object.keys(workMethods) as WorkMethodName[]).map((name) => [name, actionOf(name)])
) as { [M in WorkMethodName]: WorkAction<M> };

export const work = defineArea({
    area: "work",
    summary: "Work items: handoffs, tasks and spotted items of the work store",
    events: { changed: workChangedSchema },
    actions,
});

declare module "@genesiscz/utils/genesis-tools/actions/registry" {
    interface GenesisToolsAreas {
        work: typeof work;
    }
}
