import { isAbsolute } from "node:path";
import { evaluationProviderSchema } from "@genesiscz/utils/ai/evaluation/types";
import { untilAborted, withTimeout } from "@genesiscz/utils/async";
import { z } from "zod";
import { type Check, checkSchema } from "./live-check";

export const appSchema = z.string().trim().min(1).max(300);
export const plannerSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("apple") }).strict(),
    z.object({ kind: z.literal("jev"), provider: evaluationProviderSchema.optional() }).strict(),
    z.object({ kind: z.literal("chat"), model: z.string().trim().min(1).max(300) }).strict(),
]);
export type Planner = z.infer<typeof plannerSchema>;

export const liveOptions = z
    .object({
        app: appSchema,
        jev: z.boolean().default(false),
        planner: plannerSchema.optional(),
        window_index: z.number().int().nonnegative().optional(),
        frame_rate: z.number().int().min(1).max(30).optional(),
        perception: z.literal("ocr").optional(),
        window_id: z.number().int().positive().optional(),
        front_window: z
            .boolean()
            .default(false)
            .describe("Without a window selector: of several windows, the one in front"),
        timeout_ms: z.number().int().min(1).max(120000).default(10000),
    })
    .strict()
    .refine((o) => !o.jev || !o.planner, "Choose either planner or the legacy jev flag")
    .refine((o) => o.window_index === undefined || o.window_id === undefined, "Choose one window selector");

export const name = z.string().min(1).max(500);
export const selector = z
    .object({ identifier: name.optional(), label: name.optional(), role: name.optional() })
    .strict()
    .refine((s) => s.identifier !== undefined || s.label !== undefined, "Name the exact label or identifier");
const axCondition = z
    .object({
        target: selector,
        value: z.union([z.string().max(500), z.number(), z.boolean()]).optional(),
        focused: z.boolean().optional(),
        selected: z.boolean().optional(),
        expanded: z.boolean().optional(),
    })
    .strict();
const visualText = z.string().min(1).max(499);
export const condition = z.union([axCondition, z.object({ ocr: visualText }).strict()]);
const visionModel = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("apple") }).strict(),
    z
        .object({ kind: z.literal("chat"), model: z.string().trim().min(1).max(300), share_window: z.literal(true) })
        .strict(),
    /** One warm conversation for the whole run, on a subscription that offers one. */
    z
        .object({ kind: z.literal("session"), model: z.string().trim().min(1).max(300), share_window: z.literal(true) })
        .strict(),
]);
export type DriveModel = z.infer<typeof visionModel>;
/** Models that pick one action for one picture. */
export type VisionModel = Extract<DriveModel, { kind: "apple" | "chat" }>;
/** Models that write a list of steps. */
export type PlannerModel = Extract<DriveModel, { kind: "chat" | "session" }>;

export const driveSchema = z
    .object({
        goal: z.string().trim().min(1).max(4000),
        model: visionModel.default({ kind: "apple" }),
        until: z
            .union([condition, checkSchema])
            .optional()
            .describe(
                "The proof that ends the run: a control or text of the window, or a check outside it (command, file, http, page)"
            ),
        allow_command: z
            .boolean()
            .default(false)
            .describe("Needed for until.kind command: that check starts a program on this Mac"),
        max_actions: z.number().int().min(0).max(50).optional().describe("Default: 8 at pace step, 20 at pace queue"),
        allow_points: z.boolean().default(true),
        pace: z
            .enum(["step", "queue"])
            .optional()
            .describe(
                "step: one model call for each action. queue: the model writes a list of named steps that run while it writes. Default: step for apple, queue for the others"
            ),
        strict: z.boolean().default(false).describe("queue: check the whole window before every action"),
        compose: z.boolean().default(false).describe("queue: allow typed text that is not in the goal"),
        confirm: z
            .enum(["ask", "refuse"])
            .default("ask")
            .describe("queue: ask the user on screen before a step whose label reads as risky, or stop there"),
        takeover: z
            .enum(["resume", "stop"])
            .default("resume")
            .describe("queue: what happens after the user worked in the window"),
        picture: z
            .enum(["auto", "always", "never"])
            .default("auto")
            .describe("queue: when the model gets a picture and not only names and text"),
        apps: z
            .array(appSchema)
            .max(8)
            .default([])
            .describe("queue: other apps this run may go to, by name. Their windows go to the model too"),
        earlier: z
            .array(z.string().trim().min(1).max(1000))
            .max(4)
            .default([])
            .describe("queue: what the user asked before this goal, oldest first. The goal may refer to it"),
        guide: z
            .string()
            .max(1000)
            .refine(isAbsolute, "The folder of a guide needs a full path")
            .optional()
            .describe(
                "queue: write the steps that ran as guide.md with a marked picture for each control, into this new or empty folder"
            ),
        instant: z
            .boolean()
            .default(true)
            .describe(
                "Run a goal that names one plain command (scroll down, next tab, click Save, a menu item, in English or Czech) at once and without a model, and a goal that worked before from its kept steps. A plain command is not used when until or guide is set"
            ),
    })
    .strict();
type DriveInput = z.output<typeof driveSchema>;
/** A drive with its defaults filled in: they depend on the model. */
export type Drive = Omit<DriveInput, "until"> & {
    /** Something in the window. */
    until?: Condition;
    /** Something outside the window. */
    check?: Check;
    max_actions: number;
};
/** What a caller hears of a run, and when the run may begin to act. */
export interface DriveHooks {
    /** Nothing is pressed before this resolves. A queue plans meanwhile, so a dropped run leaves no trace. */
    cleared?: Promise<unknown>;
    /** How long a run that is ready waits for `cleared`. */
    clearedMs?: number;
    onProgress?(progress: DriveProgress): void;
}
/** A sentence that is still spoken ends long before this. */
const CLEARED_MS = 120_000;
/** Waits until the caller allows input. A wait without an end would keep the session busy for good. */
export async function awaitCleared({ cleared, clearedMs = CLEARED_MS }: DriveHooks, signal: AbortSignal) {
    if (cleared) {
        await withTimeout(untilAborted(cleared, signal), clearedMs, new Error("The run was never cleared to act"));
    }
}
/** What a run does right now, for a person who watches it. */
export type DriveProgress =
    /** This step starts. */
    | { kind: "step"; step: string }
    /** The steps that are written and wait for their turn, in order. */
    | { kind: "queue"; steps: string[] }
    /** Nothing moves until the model, the answer of the user, or the user's own work in the window is done. */
    | { kind: "wait"; for: "model" | "yes" | "user" };
export type StepPlan = Drive & { pace: "step"; model: VisionModel };
export type QueuePlan = Drive & { pace: "queue"; model: PlannerModel };

export function readDrive(input: z.input<typeof driveSchema>): StepPlan | QueuePlan {
    const { until: proof, ...rest } = driveSchema.parse(input);
    if (proof && "kind" in proof && proof.kind === "command" && !rest.allow_command) {
        throw new Error("This check starts a program on this Mac. Set allow_command: true to allow it.");
    }
    const plan = { ...rest, ...(proof && "kind" in proof ? { check: proof } : { until: proof }) };
    const { model } = plan;
    const pace = plan.pace ?? (model.kind === "apple" ? "step" : "queue");
    if (pace === "queue") {
        if (model.kind === "apple") {
            throw new Error(
                'The on-device model picks one action at a time. Use pace: "step", or a chat or session model.'
            );
        }

        return { ...plan, pace, model, max_actions: plan.max_actions ?? 20 };
    }
    if (plan.guide) {
        throw new Error('A guide is written from a list of steps. Use pace: "queue", with a chat or session model.');
    }
    if (model.kind === "session") {
        throw new Error('A session model writes lists of steps. Use pace: "queue", or a chat model.');
    }

    return { ...plan, pace, model, max_actions: plan.max_actions ?? 8 };
}

export const framesSchema = z
    .array(
        z.object({
            sequence: z.number().int().positive(),
            captured: z.number().finite(),
            width: z.number().positive(),
            height: z.number().positive(),
            changed: z.array(z.tuple([z.number(), z.number(), z.number(), z.number()])),
        })
    )
    .max(4);
const action = { target: selector, expect: condition };
export const stepSchema = z.discriminatedUnion("op", [
    z.object({ op: z.literal("wait"), expect: condition }).strict(),
    z
        .object({
            op: z.literal("click"),
            ...action,
            delivery: z.enum(["ax", "window"]).optional(),
            fallback: z
                .object({
                    intent: z.string().trim().min(1).max(4000),
                    allowed: z.array(selector).min(1).max(32),
                    provider: evaluationProviderSchema.optional(),
                })
                .strict()
                .optional(),
        })
        .strict(),
    z.object({ op: z.literal("click_ocr"), text: visualText, expect: condition }).strict(),
    z.object({ op: z.literal("set_checked"), target: selector, checked: z.boolean() }).strict(),
    z.object({ op: z.literal("select_tab"), target: selector }).strict(),
    z
        .object({
            op: z.literal("adjust"),
            target: selector,
            direction: z.enum(["increment", "decrement"]),
            value: z.string().min(1).max(500),
        })
        .strict(),
    z.object({ op: z.literal("focus"), ...action }).strict(),
    z.object({ op: z.literal("set"), ...action, value: z.string().max(16000) }).strict(),
    z.object({ op: z.literal("paste"), ...action, text: z.string().max(16000) }).strict(),
    z
        .object({
            op: z.literal("type"),
            ...action,
            text: z
                .string()
                .min(1)
                .max(256)
                .regex(/^[^\n\r]+$/),
        })
        .strict(),
    z.object({ op: z.literal("key"), ...action, key: z.string().min(1).max(200) }).strict(),
    z.object({ op: z.literal("scroll"), ...action, direction: z.enum(["up", "down", "left", "right"]) }).strict(),
]);
export const batch = z.array(stepSchema).min(1).max(50);
export type LiveStep = z.input<typeof stepSchema>;
export type Condition = z.infer<typeof condition>;

export const predictionSchema = z
    .object({
        goal: z.string().trim().min(1).max(4000),
        prefix: z.array(stepSchema).max(49).default([]),
        choices: z
            .array(
                z
                    .object({
                        id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/),
                        description: name.trim().min(1),
                        when: condition,
                        steps: batch,
                    })
                    .strict()
            )
            .min(1)
            .max(32),
    })
    .strict()
    .superRefine(({ prefix, choices }, ctx) => {
        const reject = (message: string) => ctx.addIssue({ code: "custom", message });
        if (
            new Set(choices.map((c) => c.id)).size !== choices.length ||
            new Set(choices.map((c) => c.description)).size !== choices.length
        ) {
            reject("Prediction IDs and descriptions must be unique");
        }
        if (choices.some((c) => prefix.length + c.steps.length > 50)) {
            reject("A predicted path cannot exceed 50 steps including the prefix");
        }
        if ([...prefix, ...choices.flatMap((c) => c.steps)].some((step) => step.op === "click" && step.fallback)) {
            reject("Use exact selectors inside predictions. Only one model decision is allowed.");
        }
    });

/** The window of a change that was not made in the first one. Undo works only there. */
const where = z.string().min(1).max(700).optional();
/** What one step changed, in names, so another session can take it back. */
const changeSchema = z.discriminatedUnion("kind", [
    z
        .object({
            kind: z.literal("text"),
            name: z.string().min(1).max(500),
            nth: z.number().int().positive().optional(),
            before: z.string().max(16_000),
            after: z.string().max(16_000),
            where,
        })
        .strict(),
    z
        .object({
            kind: z.literal("toggle"),
            name: z.string().min(1).max(500),
            nth: z.number().int().positive().optional(),
            before: z.boolean(),
            where,
        })
        .strict(),
    /** A step without a safe opposite. It is named, so nobody believes that it was taken back. */
    z.object({ kind: z.literal("other"), step: z.string().min(1).max(1000) }).strict(),
]);
export type Change = z.infer<typeof changeSchema>;
export const changesSchema = z.array(changeSchema).min(1).max(50);
