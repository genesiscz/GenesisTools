import { OperationBudget } from "@genesiscz/utils/operation-budget";
import { z } from "zod";
import type { LiveBridge } from "./live-bridge";
import { appSchema } from "./schemas";
import type { ComputerElement, ComputerState, ComputerUse } from "./session";

export const liveOptions = z
    .object({
        app: appSchema,
        frame_rate: z.number().int().min(1).max(30).optional(),
        perception: z.literal("ocr").optional(),
        window_id: z.number().int().positive().optional(),
        timeout_ms: z.number().int().min(1).max(120000).default(10000),
    })
    .strict();

const name = z.string().min(1).max(500);
const selector = z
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
const condition = z.union([axCondition, z.object({ ocr: visualText }).strict()]);
const framesSchema = z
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
const stepSchema = z.discriminatedUnion("op", [
    z.object({ op: z.literal("wait"), expect: condition }).strict(),
    z.object({ op: z.literal("click"), ...action }).strict(),
    z.object({ op: z.literal("click_ocr"), text: visualText, expect: condition }).strict(),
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
const batch = z.array(stepSchema).min(1).max(50);
export type LiveStep = z.input<typeof stepSchema>;
type Condition = z.infer<typeof condition>;

function unique(state: ComputerState, target: z.infer<typeof selector>) {
    const matches = state.elements.filter(
        (row) =>
            row.visible !== false &&
            (target.identifier === undefined || row.identifier === target.identifier) &&
            (target.label === undefined || (!row.truncated?.includes("label") && row.label === target.label)) &&
            (target.role === undefined || row.role === target.role)
    );
    if (matches.length > 1) {
        throw new Error("Ambiguous live target");
    }
    return matches[0];
}

function region(state: ComputerState, text: string) {
    const matches = state.visual?.regions.filter((row) => row.text === text) ?? [];
    if (matches.length > 1) {
        throw new Error("Ambiguous OCR target");
    }
    return matches[0];
}

function holds(state: ComputerState, expected: Condition) {
    if ("ocr" in expected) {
        return region(state, expected.ocr) !== undefined;
    }
    const row = unique(state, expected.target);
    return (
        row !== undefined &&
        (expected.value === undefined || (!row.truncated?.includes("value") && row.value === expected.value)) &&
        (expected.focused === undefined || (row.focusKnown && row.focused === expected.focused)) &&
        (expected.selected === undefined || row.selected === expected.selected) &&
        (expected.expanded === undefined || row.expanded === expected.expanded)
    );
}

export class LiveSession {
    private readonly lifetime = new AbortController();
    private busy = false;
    private windowId?: number;
    private pid?: number;
    private disposed = false;
    private history: z.output<typeof framesSchema> = [];

    get frames() {
        return structuredClone(this.history);
    }

    private checkVision(conditions: Condition[]) {
        if (!this.options.perception && conditions.some((c) => "ocr" in c)) {
            throw new Error("Enable perception: ocr before requesting visual evidence");
        }
    }
    constructor(
        private readonly options: z.output<typeof liveOptions>,
        private readonly computer: ComputerUse,
        private readonly bridge: LiveBridge,
        private readonly release: () => void
    ) {
        this.windowId = options.window_id;
    }

    private accept(state: ComputerState) {
        this.windowId ??= state.window.id;
        this.pid ??= state.pid;
        if (
            state.pid !== this.pid ||
            state.window.id !== this.windowId ||
            state.unreadableSubtrees ||
            state.page.total !== state.elements.length ||
            state.elements.some((row) => row.modal || row.childrenUnreadable)
        ) {
            throw new Error("Live window changed, is incomplete or contains a modal. Inspect before continuing.");
        }
        return state;
    }

    private async read(budget: OperationBudget) {
        const state = this.accept(
            await this.computer.get_app_state({
                app: this.options.app,
                window_id: this.windowId,
                image: this.options.perception === "ocr",
                perception: this.options.perception,
                element_limit: 4000,
                signal: budget.signal,
                timeout_ms: budget.remaining(),
            })
        );
        if (this.options.perception && !state.visual) {
            throw new Error("OCR evidence unavailable");
        }
        if (this.options.frame_rate) {
            const report = await this.bridge.run({
                args: ["frames", String(this.options.frame_rate)],
                signal: budget.signal,
                timeoutMs: budget.remaining(),
            });
            if (!report.ok) {
                throw new Error(report.error ?? "Window capture failed");
            }
            this.history = framesSchema.parse(report.frames);
        }
        return state;
    }

    private async exclusive<T>(run: (budget: OperationBudget) => Promise<T>, signal?: AbortSignal) {
        if (this.busy || this.disposed) {
            throw new Error("Live session busy or closed");
        }
        this.busy = true;
        const budget = new OperationBudget({
            timeoutMs: this.options.timeout_ms,
            maxActions: 50,
            signal: signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
        });
        try {
            return await run(budget);
        } finally {
            this.busy = false;
            if (this.lifetime.signal.aborted) {
                this.dispose();
            }
        }
    }

    observe(signal?: AbortSignal) {
        return this.exclusive((budget) => this.read(budget), signal);
    }

    private async wait(state: ComputerState, conditions: Condition[], budget: OperationBudget) {
        if (!state.visual && conditions.some((c) => "ocr" in c)) {
            state = await this.read(budget);
        }
        for (;;) {
            const matches = conditions.flatMap((c, index) => (holds(state, c) ? [index] : []));
            if (matches.length > 1) {
                throw new Error("Multiple live outcomes matched");
            }
            if (matches.length === 1) {
                return { state, index: matches[0] };
            }
            const ms = budget.remaining();
            const result = await this.bridge.run({
                args: ["wake", String(Math.min(250, ms))],
                signal: budget.signal,
                timeoutMs: ms,
            });
            if (!result.ok) {
                throw new Error(result.error ?? "Live observer failed");
            }
            state = await this.read(budget);
        }
    }

    race(conditions: Condition[], signal?: AbortSignal) {
        const choices = z.array(condition).min(1).max(16).parse(conditions);
        this.checkVision(choices);
        return this.exclusive(async (budget) => this.wait(await this.read(budget), choices, budget), signal);
    }

    private dispatch(
        step: Exclude<LiveStep, { op: "wait" | "click_ocr" }>,
        row: ComputerElement,
        budget: OperationBudget
    ) {
        const target = {
            app: this.options.app,
            element_ref: row.ref,
            window_id: this.windowId,
            signal: budget.signal,
            timeout_ms: budget.remaining(),
        };
        switch (step.op) {
            case "click":
                return this.computer.click({ ...target, background: true });
            case "focus":
                return this.computer.focus(target);
            case "set":
                return this.computer.set_value({ ...target, value: step.value });
            case "paste":
                return this.computer.paste({ ...target, text: step.text });
            case "type":
                return this.computer.type_text({ ...target, text: step.text });
            case "key":
                return this.computer.press_key({ ...target, key: step.key, activate: false });
            case "scroll":
                return this.computer.scroll({ ...target, direction: step.direction, seconds: 0 });
        }
    }

    async run(steps: LiveStep[], signal?: AbortSignal) {
        const plan = batch.parse(steps);
        this.checkVision(
            plan.flatMap((step) => (step.op === "click_ocr" ? [step.expect, { ocr: step.text }] : [step.expect]))
        );
        return this.exclusive(async (budget) => {
            let completed = 0;
            let effect: "none" | "dispatched" | "unknown" | "not_started" = "none";
            try {
                let state = await this.read(budget);
                for (const step of plan) {
                    effect = "none";
                    if (step.op === "click_ocr") {
                        if (!state.visual) {
                            state = await this.read(budget);
                        }
                        const match = region(state, step.text);
                        if (!match) {
                            throw new Error("Missing OCR target");
                        }
                        budget.take("action");
                        effect = "unknown";
                        const result = await this.computer.click({
                            app: this.options.app,
                            window_id: this.windowId,
                            ...(match.element_ref ? { element_ref: match.element_ref } : { region_ref: match.ref }),
                            background: true,
                            signal: budget.signal,
                            timeout_ms: budget.remaining(),
                        });
                        effect = result.action.effect;
                        if (!result.ok || !result.state) {
                            throw new Error(result.error ?? "Visual action refresh unavailable");
                        }
                        state = this.accept(result.state);
                    } else if (step.op !== "wait") {
                        const row = unique(state, step.target);
                        if (!row?.enabled) {
                            throw new Error("Missing or disabled live target");
                        }
                        budget.take("action");
                        effect = "unknown";
                        const result = await this.dispatch(step, row, budget);
                        effect = result.action.effect;
                        if (!result.ok || !result.state) {
                            throw new Error(result.error ?? "Action refresh unavailable");
                        }
                        state = this.accept(result.state);
                    }
                    state = (await this.wait(state, [step.expect], budget)).state;
                    completed++;
                }
                return { ok: true as const, completed, state, metrics: budget.snapshot() };
            } catch (error) {
                return {
                    ok: false as const,
                    completed,
                    effect,
                    error: error instanceof Error ? error.message : String(error),
                    metrics: budget.snapshot(),
                };
            }
        }, signal);
    }

    get timings() {
        return this.bridge.timings.slice();
    }

    close() {
        this.lifetime.abort();
        this.bridge.close();
        if (!this.busy) {
            this.dispose();
        }
    }

    private dispose() {
        if (!this.disposed) {
            this.disposed = true;
            this.computer.close_session();
            this.release();
        }
    }
}
