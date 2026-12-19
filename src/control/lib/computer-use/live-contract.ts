import { evaluationProviderSchema } from "@genesiscz/utils/ai/evaluation/types";
import { z } from "zod";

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
]);
export type VisionModel = z.infer<typeof visionModel>;

export const driveSchema = z
    .object({
        goal: z.string().trim().min(1).max(4000),
        model: visionModel.default({ kind: "apple" }),
        until: condition.optional(),
        max_actions: z.number().int().min(0).max(16).default(8),
        allow_points: z.boolean().default(true),
    })
    .strict();
export type Drive = z.output<typeof driveSchema>;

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
