import { defineApi, type MethodDescriptor } from "@genesiscz/utils/api-descriptor";
import { WATCH_DRIVER_IDS } from "@genesiscz/utils/fs/watch-driver/registry";
import { AREAS } from "@genesiscz/utils/genesis-tools/areas";
import { requestViewSchema } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import {
    noticeInputSchema,
    noticeQueuedSchema,
    requestOutcomeSchema,
    requestSchema,
} from "@genesiscz/utils/genesis-tools/areas/person/request";
import { WORKTREE_UNAVAILABLE } from "@genesiscz/utils/genesis-tools/worktree/types";
import { RESEED_REASONS } from "@genesiscz/utils/git/status-inventory";
import { z } from "zod";

const statusEntrySchema = z.object({
    kind: z.enum(["changed", "renamed", "unmerged", "untracked", "ignored"]),
    path: z.string(),
    origPath: z.string().optional(),
    index: z.string(),
    worktree: z.string(),
    score: z.number().optional(),
    submodule: z.string().optional(),
});
const inventoryCostSchema = z.object({
    cpuMs: z.number(),
    gitRuns: z.number(),
    fullStatus: z.boolean(),
    fenceMs: z.number(),
    cpuShared: z.boolean().optional(),
});
export const worktreeSnapshotSchema = z.union([
    z.object({
        state: z.literal("ok"),
        mark: z.string(),
        head: z.string().nullable(),
        entries: z.array(statusEntrySchema),
        source: z.enum(["inventory", "seed", "reseed"]),
        reseed: z.enum(RESEED_REASONS).optional(),
        changed: z.array(z.object({ path: z.string(), exists: z.boolean() })).nullable(),
        verifiedMsAgo: z.number(),
        cost: inventoryCostSchema,
    }),
    z.object({ state: z.literal("unavailable"), reason: z.enum(WORKTREE_UNAVAILABLE) }),
]);
export const worktreeWatchersSchema = z.array(
    z.object({
        root: z.string(),
        driver: z.enum(WATCH_DRIVER_IDS),
        openedAt: z.string(),
        lastAnswerAt: z.string().nullable(),
        instance: z.string(),
        counters: z.object({
            answers: z.number(),
            seeds: z.number(),
            reseeds: z.object({
                "git-state": z.number(),
                "ignore-rules": z.number(),
                "too-many-paths": z.number(),
                "fresh-instance": z.number(),
                recrawl: z.number(),
                overflow: z.number(),
                drift: z.number(),
            }),
            reconciles: z.number(),
            drifts: z.number(),
            fenceTimeouts: z.number(),
        }),
    })
);

export const skippedWaySchema = z.object({
    way: z.string(),
    code: z.string(),
    reason: z.string(),
    fix: z.object({ command: z.string(), sentence: z.string() }).nullable(),
});
export function actionOutcomeSchema(result: z.ZodType): z.ZodType {
    return z.union([
        z.object({ status: z.literal("ran"), via: z.string(), value: result, skipped: z.array(skippedWaySchema) }),
        z.object({
            status: z.literal("unreachable"),
            skipped: z.array(skippedWaySchema),
            manual: z.string().nullable(),
        }),
    ]);
}
export const stateValueSchema = z.object({
    value: z.unknown(),
    at: z.string().datetime(),
    source: z.enum(["build", "app", "probe"]),
    build: z.string().optional(),
    stale: z.boolean().optional(),
});
export const explainSchema = z.object({
    id: z.string(),
    summary: z.string(),
    ways: z.array(
        z.object({
            way: z.string(),
            needsKnown: z.boolean(),
            needs: z.array(
                z.object({
                    need: z.string(),
                    ok: z.boolean(),
                    code: z.string().optional(),
                    reason: z.string().optional(),
                    fix: z.object({ command: z.string(), sentence: z.string() }).nullable().optional(),
                    from: z.enum(["state", "probe"]),
                })
            ),
        })
    ),
    first: z.string().nullable(),
    config: z.record(z.string(), z.unknown()),
});

const actionMethods: MethodDescriptor[] = Object.entries(AREAS).flatMap(([area, definition]) =>
    Object.entries(definition.actions).map(([name, action]) => ({
        name: `${area}.${name}`,
        params: action.args,
        result: actionOutcomeSchema(action.result),
        doc: action.summary,
        effect: "reversible" as const,
        reaches: ["user"] as const,
    }))
);
export const serviceMethods = [
    {
        name: "hello",
        params: z.object({
            methods: z.array(z.enum(["request.present"])).default([]),
            caller: z.enum(["person", "agent", "face"]).default("person"),
        }),
        result: z.object({ protocol: z.literal(1), methods: z.array(z.string()) }),
        doc: "Register the methods this face serves",
        effect: "read",
    },
    {
        name: "actions.run",
        params: z.object({
            id: z.string(),
            args: z.unknown().optional(),
            timeoutMs: z.number().int().min(1).optional(),
        }),
        result: actionOutcomeSchema(z.unknown()),
        doc: "Run an action with the caller's deadline, which travels apart from the action's args",
        effect: "reversible",
        reaches: ["user"],
    },
    {
        name: "actions.explain",
        params: z.object({ id: z.string(), fresh: z.boolean().default(false), args: z.unknown().optional() }),
        result: explainSchema,
        doc: "Explain an action without running it",
        effect: "read",
    },
    {
        name: "config.get",
        params: z.object({ path: z.string() }),
        result: z.unknown(),
        doc: "Read resolved config",
        effect: "read",
    },
    {
        name: "config.set",
        params: z.object({ path: z.string(), value: z.unknown() }),
        result: z.object({ changed: z.literal(true) }),
        doc: "Store one validated config value",
        effect: "reversible",
    },
    {
        name: "config.unset",
        params: z.object({ path: z.string() }),
        result: z.object({ changed: z.literal(true) }),
        doc: "Remove a config override",
        effect: "reversible",
    },
    {
        name: "state.report",
        params: z.object({ area: z.string(), key: z.string(), value: stateValueSchema }),
        result: z.object({ reported: z.literal(true) }),
        doc: "Report a measured fact",
        effect: "reversible",
    },
    {
        name: "requests.post",
        params: z.object({
            input: noticeInputSchema,
            timeoutMs: z.number().int().min(1).max(600_000).default(120_000),
        }),
        result: requestViewSchema,
        doc: "Append a notice request",
        effect: "reversible",
    },
    {
        name: "requests.get",
        params: z.object({ id: z.string() }),
        result: requestViewSchema.nullable(),
        doc: "Read one request",
        effect: "read",
    },
    {
        name: "requests.list",
        params: z.object({ limit: z.number().int().min(1).max(1000).default(100) }),
        result: z.array(requestViewSchema),
        doc: "Read recent requests",
        effect: "read",
    },
    {
        name: "requests.present",
        params: z.object({ id: z.string(), takesFocus: z.boolean().optional() }),
        result: requestOutcomeSchema,
        doc: "Show a waiting request to the person and record their answer once",
        effect: "reversible",
        reaches: ["user"] as const,
    },
    {
        name: "requests.withdraw",
        params: z.object({ id: z.string() }),
        result: requestOutcomeSchema,
        doc: "Withdraw an unanswered request",
        effect: "reversible",
    },
    {
        name: "requests.notice",
        params: z.object({ id: z.string() }),
        result: noticeQueuedSchema,
        doc: "Show a waiting request's first notification after a short quiet, as one banner with the requests that come with it",
        effect: "reversible",
        reaches: ["user"] as const,
    },
    {
        name: "worktree.snapshot",
        params: z.object({
            root: z.string(),
            driver: z.enum(WATCH_DRIVER_IDS),
            since: z.string().optional(),
            fenceMs: z.number().int().min(1).max(5_000).optional(),
            releaseIdleMs: z.number().int().min(0).optional(),
        }),
        result: worktreeSnapshotSchema,
        doc: "The Git status of a worktree kept current by a file watcher; the first call opens the watch and answers opening",
        effect: "read",
    },
    {
        name: "worktree.watchers",
        params: z.object({}),
        result: worktreeWatchersSchema,
        doc: "The worktrees this service watches, with their counters; opens no root",
        effect: "read",
    },
] as const satisfies readonly MethodDescriptor[];
export const genesisToolsApi = defineApi({
    id: "genesis-tools",
    global: "gt",
    title: "GenesisTools actions",
    summary: "Actions, requests, config and state",
    methods: [...actionMethods, ...serviceMethods],
});
export const requestPresentApi = defineApi({
    id: "genesis-tools-face",
    global: "face",
    title: "Request face",
    summary: "The service calls a connected face",
    methods: [
        {
            name: "request.present",
            params: requestSchema,
            result: requestOutcomeSchema,
            doc: "Show a notice and return the person's answer",
            effect: "reversible",
        },
    ],
});
export const serviceEvents = {
    ...Object.fromEntries(
        Object.entries(AREAS).flatMap(([area, definition]) =>
            Object.entries("events" in definition ? (definition.events ?? {}) : {}).map(([name, schema]) => [
                `${area}.${name}`,
                z.object({ payload: schema, at: z.string().datetime() }),
            ])
        )
    ),
    "request.changed": requestViewSchema,
    "config.changed": z.object({ path: z.string(), value: z.unknown().optional() }),
    "state.changed": z.object({ area: z.string(), key: z.string(), value: stateValueSchema.nullable() }),
};
