import { AsyncQueue } from "@genesiscz/utils/agent-harness/async-queue";
import type { Evaluator } from "@genesiscz/utils/ai/evaluation/service";
import { abortableSleep } from "@genesiscz/utils/async";
import { OperationBudget } from "@genesiscz/utils/operation-budget";
import { z } from "zod";
import { controlChatAccount, requireControlModels } from "../model-policy";
import { appNamed } from "./live-apps";
import { type LiveBridge, windowMissing } from "./live-bridge";
import { type ConfirmAdapter, nativeConfirm } from "./live-confirm";
import {
    appSchema,
    awaitCleared,
    batch,
    type Change,
    type Condition,
    changesSchema,
    condition,
    type Drive,
    type DriveHooks,
    type driveSchema,
    framesSchema,
    type LiveStep,
    type liveOptions,
    name,
    predictionSchema,
    type QueuePlan,
    readDrive,
    type StepPlan,
    type selector,
    stepSchema,
} from "./live-contract";
import { LiveDecision, type LiveDecisionAdapter } from "./live-decision";
import { driveWindow, frameFor } from "./live-drive";
import { finishText } from "./live-grounding";
import type { HandsDriver } from "./live-hands";
import { type InstantStep, readInstant, runInstant } from "./live-instant";
import type { PlanMemory } from "./live-memory";
import { nativeStep } from "./live-native";
import { pagePrompt, readPage } from "./live-page";
import { livePlanner, type PlannerFactory } from "./live-planner";
import { predictContinuation, type ScheduledStep } from "./live-prediction";
import { hidePicture, requireOpenApp } from "./live-privacy";
import { type ChoiceProvider, choiceId, selectedIds, streamChoices } from "./live-provider";
import { runQueue } from "./live-queue";
import { isQuestion } from "./live-risk";
import { STOPPED_ON_SCREEN, type StatusAdapter } from "./live-status";
import { undoChanges } from "./live-undo";
import { type VisionFactory, visionAdapter } from "./live-vision";
import type { ComputerElement, ComputerState, ComputerUse } from "./session";

export type { LiveStep } from "./live-contract";

const streamingPlan = z
    .object({
        model: z.string().trim().min(1).max(300),
        goal: z.string().trim().min(1).max(4000),
        choices: z
            .array(z.object({ id: choiceId, description: name, step: stepSchema }).strict())
            .min(1)
            .max(50),
    })
    .strict()
    .refine(
        (plan) => new Set(plan.choices.map((choice) => choice.id)).size === plan.choices.length,
        "Duplicate choice ID"
    );

type DriveInput = z.input<typeof driveSchema>;
/** One model call for each action. */
export type StepResult = Awaited<ReturnType<typeof driveWindow>>;
/** One model call for a list of steps. */
export type QueueResult = Awaited<ReturnType<typeof runQueue>>;
/** A goal that was one plain command. No model was asked. */
export type InstantResult = NonNullable<Awaited<ReturnType<typeof runInstant>>>;

const routineSchema = z.object({ version: z.literal(1), app: appSchema, steps: batch }).strict();
type LiveRoutine = z.infer<typeof routineSchema>;

function parameterize(steps: LiveStep[], values?: Record<string, string>) {
    const keys: string[] = [];
    const bound = steps.map((step, index) => {
        if (step.op !== "set" && step.op !== "type" && step.op !== "paste") {
            return step;
        }
        const key = `input${index + 1}`;
        keys.push(key);
        const original = step.op === "set" ? step.value : step.text;
        const token = `{{${key}}}`;
        if (values && (original !== token || !Object.hasOwn(values, key))) {
            throw new Error(`Missing routine parameter ${key}`);
        }
        const value = values ? values[key] : token;
        const expect =
            "value" in step.expect && step.expect.value === original ? { ...step.expect, value } : step.expect;
        return step.op === "set" ? { ...step, value, expect } : { ...step, text: value, expect };
    });
    if (values && Object.keys(values).length !== keys.length) {
        throw new Error("Unexpected routine parameters");
    }
    return { keys, steps: batch.parse(bound) };
}

function unique(state: ComputerState, target: z.infer<typeof selector>): ComputerElement | undefined {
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

/** An app that just started has no window in the accessibility tree yet. That is a reason to look again, not to fail. */
async function untilWindow<T>(budget: OperationBudget, look: () => Promise<T>): Promise<T> {
    for (;;) {
        try {
            return await look();
        } catch (error) {
            const details = error instanceof Error && "details" in error ? error.details : undefined;
            if (!windowMissing(details) || budget.remaining() < 400) {
                throw error;
            }

            await abortableSleep(150, budget.signal);
        }
    }
}

interface Workplace {
    app: string;
    computer: ComputerUse;
    bridge: LiveBridge;
    /** What the user calls it. `app` can be a process number. */
    name?: string;
    windowId?: number;
    pid?: number;
    /** The process that `open` has let pass. */
    opened?: number;
}

/** How a session gets the apps it works in. One app belongs to one session at a time. */
export interface AppDoor {
    open(app: string): Pick<Workplace, "computer" | "bridge">;
    /** Starts the app in the background when it does not run. */
    start(app: string, budget: OperationBudget): Promise<void>;
    release(app: string): void;
}

export class LiveSession {
    private readonly lifetime = new AbortController();
    private busy = false;
    private readonly decision: LiveDecision;
    private readonly home: Workplace;
    /** Where the session works now. Only a queue leaves the first app, and it comes back at its end. */
    private at: Workplace;
    private readonly places = new Map<string, Workplace>();
    private disposed = false;
    private history: z.output<typeof framesSchema> = [];
    private steering?: AsyncQueue<string>;
    /** What "again" repeats. */
    private last?: InstantStep;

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
        private readonly apps: AppDoor,
        private readonly evaluate: Evaluator,
        private readonly provider: ChoiceProvider = streamChoices,
        apple?: () => LiveDecisionAdapter,
        private readonly vision: VisionFactory = visionAdapter,
        private readonly planner: PlannerFactory = livePlanner,
        private readonly confirm: ConfirmAdapter = nativeConfirm,
        private readonly status?: StatusAdapter,
        private readonly memory?: PlanMemory
    ) {
        this.decision = new LiveDecision(options.planner ?? (options.jev ? { kind: "jev" } : { kind: "apple" }), {
            evaluate,
            chat: provider,
            apple,
        });
        this.home = { app: options.app, ...apps.open(options.app), windowId: options.window_id };
        this.at = this.home;
        this.places.set(options.app, this.home);
    }

    private get computer() {
        return this.at.computer;
    }

    private get bridge() {
        return this.at.bridge;
    }

    /** `dialogs`: the caller knows that a sheet has the window to itself. */
    private accept(state: ComputerState, dialogs = false) {
        if (state.authenticationRequired) {
            throw new Error("Authentication requires the user. Live execution stopped.");
        }
        const { at } = this;
        at.windowId ??= state.window.id;
        at.pid ??= state.pid;
        at.name ??= state.appName;
        if (
            state.pid !== at.pid ||
            state.window.id !== at.windowId ||
            state.unreadableSubtrees ||
            state.page.total !== state.elements.length ||
            state.elements.some((row) => (row.modal && !dialogs) || row.childrenUnreadable)
        ) {
            throw new Error("Live window changed, is incomplete or contains a modal. Inspect before continuing.");
        }
        return state;
    }

    /** One checked observation, with the pixels and the words in them when the caller asks for them. */
    private async look(
        budget: OperationBudget,
        { picture, words, dialogs }: { picture: boolean; words: boolean; dialogs?: boolean }
    ) {
        const { at } = this;
        const first = at === this.home && at.windowId === undefined;
        return this.accept(
            await untilWindow(budget, () =>
                this.computer.get_app_state({
                    app: at.app,
                    window_id: at.windowId,
                    window_index: first ? this.options.window_index : undefined,
                    // Nobody can name the window of an app that a run goes to later.
                    front_window: at !== this.home || this.options.front_window,
                    image: picture,
                    perception: words ? "ocr" : undefined,
                    element_limit: 4000,
                    signal: budget.signal,
                    timeout_ms: budget.remaining(),
                })
            ),
            dialogs
        );
    }

    private async read(budget: OperationBudget, visual = true, drive = false) {
        const words = visual && this.options.perception === "ocr";
        const state = await this.look(budget, { picture: drive || words, words });
        if (words && !state.visual) {
            throw new Error("OCR evidence unavailable");
        }
        if (this.options.frame_rate && !drive) {
            const report = await this.captureFrames(budget, this.options.frame_rate);
            if (!report.ok) {
                throw new Error(report.error ?? "Window capture failed");
            }
        }
        return state;
    }

    private async captureFrames(budget: OperationBudget, fps: number) {
        const report = await this.bridge.run({
            args: ["frames", String(fps)],
            signal: budget.signal,
            timeoutMs: budget.remaining(),
        });
        if (report.ok) {
            this.history = framesSchema.parse(report.frames);
        }
        return report;
    }

    /** The signal of a call, which also ends when the session closes. */
    private until(signal?: AbortSignal) {
        return signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    }

    private async exclusive<T>(run: (budget: OperationBudget) => Promise<T>, signal?: AbortSignal, maxActions = 50) {
        if (this.busy || this.disposed) {
            throw new Error("Live session busy or closed");
        }
        this.busy = true;
        const budget = new OperationBudget({
            timeoutMs: this.options.timeout_ms,
            maxActions,
            signal: this.until(signal),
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
        const visual = conditions.some((c) => "ocr" in c);
        if (!state.visual && visual) {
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
            // If only a known value is outstanding, let Swift watch that element
            // cheaply between notifications. Never use a hint as proof of success.
            const only = conditions.length === 1 ? conditions[0] : undefined;
            const candidate =
                only && "target" in only && only.value !== undefined ? unique(state, only.target) : undefined;
            const watch =
                candidate &&
                typeof candidate.value === "string" &&
                !candidate.truncated?.includes("value") &&
                only &&
                "target" in only &&
                candidate.value !== only.value
                    ? candidate.index
                    : undefined;
            const ms = budget.remaining();
            const result = await this.bridge.run({
                args: [
                    "wake",
                    String(Math.min(watch === undefined ? 250 : 750, ms)),
                    ...(watch === undefined ? [] : [String(watch)]),
                ],
                signal: budget.signal,
                timeoutMs: ms,
            });
            if (!result.ok) {
                throw new Error(result.error ?? "Live observer failed");
            }
            state = await this.read(budget, visual);
        }
    }

    race(conditions: Condition[], signal?: AbortSignal) {
        const choices = z.array(condition).min(1).max(16).parse(conditions);
        this.checkVision(choices);
        return this.exclusive(
            async (budget) =>
                this.wait(
                    await this.read(
                        budget,
                        choices.some((c) => "ocr" in c)
                    ),
                    choices,
                    budget
                ),
            signal
        );
    }

    /** Return a portable, editable routine only after all steps verified.
     * Input literals are replaced with positional parameters. No local persistence. */
    async learn(steps: LiveStep[], signal?: AbortSignal) {
        const plan = batch.parse(steps);
        const result = await this.execute(plan, () => plan, signal, "learn");
        if (!result.ok) {
            return result;
        }
        const template = parameterize(plan);
        const routine: LiveRoutine = { version: 1, app: this.options.app, steps: template.steps };
        return { ...result, routine, parameters: template.keys };
    }

    async replay(routine: LiveRoutine, values: Record<string, string> = {}, signal?: AbortSignal) {
        const parsed = routineSchema.parse(routine);
        if (parsed.app !== this.options.app) {
            throw new Error("Routine belongs to another application");
        }
        return this.run(parameterize(parsed.steps, z.record(z.string(), z.string()).parse(values)).steps, signal);
    }

    async run(steps: LiveStep[], signal?: AbortSignal) {
        const plan = batch.parse(steps);
        return this.execute(plan, () => plan, signal);
    }

    drive(
        input: DriveInput & { model?: { kind: "apple" }; pace?: "step"; instant: false },
        signal?: AbortSignal,
        hooks?: DriveHooks
    ): Promise<StepResult>;
    drive(
        input: DriveInput,
        signal?: AbortSignal,
        hooks?: DriveHooks
    ): Promise<StepResult | QueueResult | InstantResult>;
    async drive(
        input: DriveInput,
        signal?: AbortSignal,
        hooks: DriveHooks = {}
    ): Promise<StepResult | QueueResult | InstantResult> {
        const plan = readDrive(input);
        const shown = this.status?.begin(plan.goal, hooks.cleared);
        if (!shown) {
            return this.play(plan, signal, hooks);
        }
        // A press of Stop can cut a step in the middle, and the error of that step says nothing to the user.
        const why = (error: string) => (shown.stopped.aborted ? STOPPED_ON_SCREEN : error);
        try {
            const result = await this.play(plan, signal ? AbortSignal.any([signal, shown.stopped]) : shown.stopped, {
                ...hooks,
                onProgress(progress) {
                    shown.progress(progress);
                    hooks.onProgress?.(progress);
                },
            });
            if (!result.ok) {
                result.error = why(result.error);
            }
            const answer = "answer" in result ? result.answer : undefined;
            shown.end({ ok: result.ok, text: result.ok ? answer : result.error });
            return result;
        } catch (error) {
            const text = why(error instanceof Error ? error.message : "The run failed");
            shown.end({ ok: false, text });
            throw shown.stopped.aborted ? new Error(text) : error;
        }
    }

    private async play(
        plan: StepPlan | QueuePlan,
        signal: AbortSignal | undefined,
        hooks: DriveHooks
    ): Promise<StepResult | QueueResult | InstantResult> {
        if (this.options.planner || this.options.jev) {
            throw new Error("Specify drive.model for vision. Session planners only select text choices.");
        }
        const instant = await this.instant(plan, signal, hooks);
        if (instant) {
            return instant;
        }
        this.checkVision(plan.until ? [plan.until] : []);
        if (plan.pace === "queue") {
            const steering = new AsyncQueue<string>();
            return this.exclusive(
                async (budget) => {
                    this.steering = steering;
                    return runQueue(plan, {
                        ...hooks,
                        ...this.hands(budget),
                        observe: async (picture) =>
                            this.open(await this.look(budget, { picture, words: picture, dialogs: true })),
                        enter: (app) => this.enter(app, plan.apps, budget),
                        steering,
                        planner: await this.planner(plan.model),
                        memory: plan.instant ? this.memory : undefined,
                        satisfied: (state) => Boolean(plan.until && holds(state, plan.until)),
                    });
                },
                signal,
                plan.max_actions
            ).finally(() => {
                if (this.steering === steering) {
                    this.steering = undefined;
                    this.at = this.home;
                }
            });
        }
        await awaitCleared(hooks, this.until(signal));
        if (plan.model.kind === "chat") {
            await controlChatAccount(plan.model.model);
        } else {
            await requireControlModels();
        }
        return this.exclusive(
            (budget) =>
                driveWindow(plan, {
                    onProgress: hooks.onProgress,
                    budget,
                    model: this.vision(plan.model),
                    computer: this.computer,
                    bridge: this.bridge,
                    read: async () => {
                        const state = await this.read(budget, true, true);
                        return plan.model.kind === "apple" ? state : this.open(state);
                    },
                    accept: (state) => this.accept(state),
                    satisfied: (state) => Boolean(plan.until && holds(state, plan.until)),
                    startFrames: async () => (await this.captureFrames(budget, this.options.frame_rate ?? 30)).ok,
                    stopFrames: this.options.frame_rate
                        ? undefined
                        : async () => {
                              await this.bridge.run({
                                  args: ["stop-frames"],
                                  timeoutMs: budget.remaining(),
                                  signal: budget.signal,
                              });
                          },
                }),
            signal,
            plan.max_actions
        );
    }

    /** What a model would get of this window for this goal. Nothing leaves this Mac, and nothing is pressed. */
    preview(goal: string, { picture, apps }: { picture: boolean; apps?: string[] }, signal?: AbortSignal) {
        return this.exclusive(async (budget) => {
            const state = await this.look(budget, { picture, words: picture, dialogs: true });
            const open = picture ? await hidePicture(await frameFor(state, this.computer), state) : undefined;
            const refused = await requireOpenApp(this.at.app, state.appName, state.bundleId).then(
                () => undefined,
                (error: unknown) => (error instanceof Error ? error.message : "This app is private.")
            );
            return {
                prompt: pagePrompt({
                    goal,
                    page: readPage(state),
                    done: [],
                    question: isQuestion(goal),
                    picture,
                    apps,
                }),
                /** Places blacked out in the picture. */
                hidden: open?.hidden ?? 0,
                ...(open ? { picture: open.frame.bytes } : {}),
                ...(refused ? { refused } : {}),
            };
        }, signal);
    }

    /** Runs a goal that is one plain command. Returns nothing when a model has to read it. */
    private async instant(plan: Drive, signal: AbortSignal | undefined, hooks: DriveHooks) {
        const proof = plan.until || plan.check || finishText(plan);
        if (!plan.instant || proof || plan.guide || plan.max_actions === 0) {
            return undefined;
        }
        const step = readInstant(plan.goal, { apps: [this.options.app, ...plan.apps], last: this.last });
        if (!step) {
            return undefined;
        }
        await awaitCleared(hooks, this.until(signal));
        // A call that is refused as busy must not move the hands of the run that is under way.
        const result = await this.exclusive(
            async (budget) => {
                try {
                    return await runInstant(step, plan, {
                        ...this.hands(budget),
                        onProgress: hooks.onProgress,
                        enter: (app) => this.enter(app, plan.apps, budget),
                    });
                } finally {
                    this.at = this.home;
                }
            },
            signal,
            1
        );
        if (result?.ok) {
            this.last = step;
        }

        return result;
    }

    /** A model outside this Mac reads this window from here on, so its app must not be a private one. */
    private async open(state: ComputerState) {
        const { at } = this;
        if (at.opened !== state.pid) {
            await requireOpenApp(at.app, state.appName, state.bundleId);
            at.opened = state.pid;
        }

        return state;
    }

    /** Another app that the caller named. It opens in the background, and only once. */
    private async enter(app: string, allowed: string[], budget: OperationBudget) {
        const home = this.home.name ?? this.options.app;
        const name = appNamed(app, [home, this.options.app, ...allowed]);
        if (!name) {
            return allowed.length
                ? `This run may go only to ${[home, ...allowed].join(", ")}.`
                : "This run works in one app. The caller names the others.";
        }
        let place = name === home ? this.home : this.places.get(name);
        if (!place) {
            await requireOpenApp(name);
            await this.apps.start(name, budget);
            place = { app: name, ...this.apps.open(name) };
            this.places.set(name, place);
        }
        this.at = place;
        return undefined;
    }

    private hands(budget: OperationBudget): Omit<HandsDriver, "satisfied"> {
        return {
            budget,
            confirm: this.confirm,
            place: () => this.at,
            goTo: (windowId) => {
                this.at.windowId = windowId;
            },
            observe: (picture) => this.look(budget, { picture, words: picture, dialogs: true }),
            accept: (state) => this.accept(state, true),
        };
    }

    /** Takes back the `changes` of a drive, newest first. Each row says if the old state is there again. */
    undo(changes: Change[], signal?: AbortSignal) {
        const list = changesSchema.parse(changes);
        return this.exclusive((budget) => undoChanges(list, { ...this.hands(budget), satisfied: () => false }), signal);
    }

    /**
     * New words of the user for the drive that runs now: a correction, an addition, or "stop". The step under way
     * ends, the rest of the list is dropped, and the planner writes a new one.
     */
    steer(words: string) {
        const text = z.string().trim().min(1).max(4000).parse(words);
        if (!this.steering) {
            throw new Error('Nothing to steer. Only a drive at pace "queue" takes new words while it runs.');
        }
        this.steering.push(text);
    }

    async predict(input: z.input<typeof predictionSchema>, signal?: AbortSignal) {
        const parsed = predictionSchema.parse(input);
        this.checkVision(parsed.choices.map((c) => c.when));
        const schedule = predictContinuation(parsed, this.decision);
        const plan = [...parsed.prefix, ...parsed.choices.flatMap((c) => c.steps)];
        const result = await this.execute(plan, schedule.steps, signal, "predict");
        return { ...result, prediction: schedule.trace };
    }

    async stream(input: z.input<typeof streamingPlan>, signal?: AbortSignal) {
        const { model, goal, choices } = streamingPlan.parse(input);
        await requireControlModels();
        const byId = new Map(choices.map((c) => [c.id, c.step]));
        const provider = this.provider;
        return this.execute(
            choices.map((c) => c.step),
            async function* (budget) {
                budget.take("request");
                const descriptions = choices.map(({ id, description }) => ({ id, description }));
                for await (const id of selectedIds(
                    { model, goal, choices: descriptions, signal: budget.signal },
                    provider
                )) {
                    const step = byId.get(id);
                    if (!step) {
                        throw new Error("Unknown live choice");
                    }
                    yield step;
                }
            },
            signal,
            "stream"
        );
    }

    private async execute(
        plan: LiveStep[],
        source: (budget: OperationBudget) => Iterable<ScheduledStep> | AsyncIterable<ScheduledStep>,
        signal?: AbortSignal,
        mode: "run" | "learn" | "predict" | "stream" = "run"
    ) {
        for (const step of plan) {
            if (step.op !== "click" || !step.fallback) {
                continue;
            }
            if (!this.options.jev && !this.options.planner) {
                throw new Error("Select a planner or enable jev:true to authorize semantic target fallback");
            }
            if (step.fallback.provider && !this.options.jev) {
                throw new Error("A per-step provider is only for legacy jev:true. Select the session planner instead.");
            }
        }
        this.checkVision(
            plan.flatMap((step) =>
                step.op === "click_ocr" ? [step.expect, { ocr: step.text }] : "expect" in step ? [step.expect] : []
            )
        );
        return this.exclusive(async (budget) => {
            let completed = 0;
            type Delivery = {
                step: number;
                route: string;
                effect: "already_satisfied" | "not_started" | "unknown" | "dispatched";
            };
            const deliveries: Delivery[] = [];
            let effect: "none" | "dispatched" | "unknown" | "not_started" = "none";
            try {
                const first = plan[0];
                const needsImage =
                    (mode === "run" || mode === "learn") &&
                    (first.op === "click_ocr" || (first.op === "wait" && "ocr" in first.expect));
                let state = await this.read(budget, needsImage);
                for await (const step of source(budget)) {
                    budget.remaining();
                    effect = "none";
                    if (step.op === "guard") {
                        // The original observation may predate both inference and changes
                        // caused by the prefix. Never wait for a wrong prediction to become true.
                        state = await this.read(budget, step.image);
                        if (!holds(state, step.when)) {
                            throw new Error("Predicted state did not match. No continuation was dispatched.");
                        }
                        continue;
                    }

                    if (mode === "stream") {
                        // The model answered after the last read, and a streamed step carries no guard of its own.
                        state = await this.read(
                            budget,
                            step.op === "click_ocr" || ("expect" in step && "ocr" in step.expect)
                        );
                    }

                    let expected: Condition;
                    if (step.op === "click_ocr") {
                        expected = step.expect;
                        if (!state.visual) {
                            state = await this.read(budget);
                        }
                        const match = region(state, step.text);
                        if (!match) {
                            throw new Error("Missing OCR target");
                        }
                        budget.take("action");
                        effect = "unknown";
                        const delivery: Delivery = {
                            step: completed,
                            route: match.element_ref ? "covered-ax" : "ocr",
                            effect,
                        };
                        deliveries.push(delivery);
                        const result = await this.computer.click({
                            app: this.options.app,
                            window_id: this.at.windowId,
                            ...(match.element_ref ? { element_ref: match.element_ref } : { region_ref: match.ref }),
                            background: true,
                            signal: budget.signal,
                            timeout_ms: budget.remaining(),
                        });
                        effect = result.action.effect;
                        delivery.effect = effect;
                        if (!result.ok || !result.state) {
                            throw new Error(result.error ?? "Visual action refresh unavailable");
                        }
                        state = this.accept(result.state);
                    } else if (step.op !== "wait") {
                        if (
                            step.op === "click" &&
                            step.delivery === "window" &&
                            "ocr" in step.expect &&
                            !state.visual
                        ) {
                            state = await this.read(budget);
                        }
                        let resolvedTarget = step.target;
                        let row = unique(state, step.target);
                        if (!row && step.op === "click" && step.fallback) {
                            const { allowed, intent, provider } = step.fallback;
                            const candidates = allowed.flatMap((target) => {
                                const element = unique(state, target);
                                if (!element?.enabled || !element.actions.some((a) => a.raw === "AXPress")) {
                                    return [];
                                }
                                return [
                                    {
                                        target,
                                        element,
                                        description: [element.role, target.label, target.identifier]
                                            .filter(Boolean)
                                            .join(" ")
                                            .slice(0, 500),
                                    },
                                ];
                            });
                            if (new Set(candidates.map((c) => c.element.ref)).size !== candidates.length) {
                                throw new Error("Duplicate live fallback candidates");
                            }
                            if (candidates.length) {
                                budget.take("request");
                                const adapter = provider
                                    ? new LiveDecision(
                                          { kind: "jev", provider },
                                          { evaluate: this.evaluate, chat: this.provider }
                                      )
                                    : this.decision;
                                await adapter.authorize();
                                const index = await adapter.choose({
                                    goal: intent,
                                    descriptions: candidates.map((c) => c.description),
                                    timeoutMs: budget.remaining(),
                                    signal: budget.signal,
                                });
                                const chosen = candidates[index];
                                // Inference may outlive the observation. Bind by the original selector
                                // and reject a changed control before submitting a fresh native ref.
                                state = await this.read(budget, step.delivery === "window" && "ocr" in step.expect);
                                const current = unique(state, chosen.target);
                                if (
                                    !current?.enabled ||
                                    current.role !== chosen.element.role ||
                                    current.label !== chosen.element.label ||
                                    current.identifier !== chosen.element.identifier ||
                                    !current.actions.some((a) => a.raw === "AXPress")
                                ) {
                                    throw new Error("Chosen control changed during prediction");
                                }
                                resolvedTarget = chosen.target;
                                row = current;
                            }
                        }
                        if (!row?.enabled) {
                            throw new Error("Missing or disabled live target");
                        }
                        const operation = nativeStep(step.op, step, { computer: this.computer, state, row, budget });
                        expected = operation.expect;
                        if (operation.route === "window" && holds(state, expected)) {
                            throw new Error("Window delivery requires an observable change after the click");
                        }
                        if (mode === "learn" && step.op === "click") {
                            // Persist the admitted selector only. Replaying a learned routine
                            // never grants new permission to contact the chooser.
                            plan[completed] = {
                                op: "click",
                                target: resolvedTarget,
                                expect: step.expect,
                                ...(step.delivery ? { delivery: step.delivery } : {}),
                            };
                        }
                        const delivery: Delivery = {
                            step: completed,
                            route: operation.route,
                            effect: operation.send ? "not_started" : "already_satisfied",
                        };
                        deliveries.push(delivery);
                        if (operation.send) {
                            budget.take("action");
                            effect = "unknown";
                            delivery.effect = effect;
                            const result = await operation.send();
                            effect = result.action.effect;
                            delivery.effect = effect;
                            if (!result.ok || !result.state) {
                                throw new Error(result.error ?? "Action refresh unavailable");
                            }
                            state = this.accept(result.state);
                        }
                    } else {
                        expected = step.expect;
                    }
                    state = (await this.wait(state, [expected], budget)).state;
                    completed++;
                    effect = "none";
                }
                if (!completed) {
                    throw new Error("No live choice selected");
                }
                return { ok: true as const, completed, state, deliveries, metrics: budget.snapshot() };
            } catch (error) {
                return {
                    ok: false as const,
                    completed,
                    deliveries,
                    effect,
                    error: error instanceof Error ? error.message : String(error),
                    metrics: budget.snapshot(),
                };
            }
        }, signal);
    }

    /** False when a new session is needed for the next command. */
    get usable() {
        return !this.lifetime.signal.aborted && this.home.bridge.open;
    }

    get timings() {
        return this.bridge.timings.slice();
    }

    close() {
        this.lifetime.abort();
        this.decision.close();
        for (const { bridge } of this.places.values()) {
            bridge.close();
        }
        if (!this.busy) {
            this.dispose();
        }
    }

    private dispose() {
        if (!this.disposed) {
            this.disposed = true;
            for (const { app, computer } of this.places.values()) {
                computer.close_session();
                this.apps.release(app);
            }
        }
    }
}
