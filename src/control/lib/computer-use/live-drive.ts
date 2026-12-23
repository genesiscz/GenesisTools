import { createHash } from "node:crypto";
import { untilAborted } from "@genesiscz/utils/async";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import { profiler } from "@genesiscz/utils/profile";
import { z } from "zod";
import type { LiveBridge } from "./live-bridge";
import { type CheckResult, runCheck } from "./live-check";
import type { DriveHooks, StepPlan } from "./live-contract";
import { dispatchVisual, finishText, groundWindow, isPastGoal, statusText } from "./live-grounding";
import { hidePicture } from "./live-privacy";
import type { Tracking } from "./live-tracking";
import type { VisionAdapter, VisionFrame } from "./live-vision";
import type { ComputerState, ComputerUse } from "./session";

const prof = profiler.scope("control-live");

/** How long a still window may stay still before the model is asked again. */
const PATIENCE = { waitMs: 1500, actionMs: 4000 };
/** How long the native side may look for an object that moves. It waits for two frames, and an object can hide. */
const CHASE_MS = 300;
/** An app needs a moment to take a clicked object away. Until then the picture still shows it near the click. */
const AFTER_CHASE_MS = 400;
/** A repaint is over when no frame arrived for this long. At 30 frames per second a frame takes 33 ms. */
const QUIET_MS = 60;
const SETTLE_LIMIT_MS = 400;
/** Two looks tell a repaint from an object that moves all the time. */
const SETTLE_MOVING_MS = 130;
/** A check outside the window announces nothing, so a still window asks it this often. */
const CHECK_MS = 500;

export interface Driver extends DriveHooks {
    computer: ComputerUse;
    bridge: LiveBridge;
    model: VisionAdapter;
    budget: OperationBudget;
    read: () => Promise<ComputerState>;
    accept: (state: ComputerState) => ComputerState;
    satisfied: (state: ComputerState) => boolean;
    /** False when macOS gives no frames now. The run goes on without them. */
    startFrames: () => Promise<boolean>;
    stopFrames?: () => Promise<void>;
    patience?: typeof PATIENCE;
}
interface Turn {
    captureMs: number;
    groundingMs?: number;
    settleMs?: number;
    elapsedMs?: number;
    modelMs?: number;
    inferenceMs?: number;
    validationMs?: number;
    actionMs?: number;
    op?: string;
    /** What the action was aimed at, in the words the model had. */
    target?: string;
    stale?: boolean;
    /** What was different when an answer came too late: the tree, only the pixels, or nothing but the time. */
    changed?: string;
    /** The object had moved, and the native side clicked it in the newest frame. */
    chased?: boolean;
    source?: "literal" | "vision" | "tracking";
    interrupted?: boolean;
    /** Places blacked out in the picture that left this Mac. */
    hidden?: number;
    effect?: "not_started" | "unknown" | "dispatched";
}

/** The picture the last answer was about, and how long it may stay the same. */
interface Still {
    hash: string;
    until: number;
    after: "wait" | "action";
}

export async function frameFor(state: ComputerState, computer: ComputerUse): Promise<VisionFrame> {
    if (!state.screenshot) {
        throw new Error("Missing live screenshot");
    }
    const bytes = await computer.read_image(state.app);
    return { bytes, url: state.screenshot.url, pngHash: createHash("sha256").update(bytes).digest("hex") };
}

/** Cheap questions to the native observer. None of them can release input. */
export function windowObserver(bridge: LiveBridge, budget: OperationBudget) {
    const call = (args: string[]) => bridge.run({ args, signal: budget.signal, timeoutMs: budget.remaining() });
    async function wake(ms: number) {
        const result = await call(["wake", String(Math.max(1, Math.min(Math.floor(ms), budget.remaining(), 1000)))]);
        if (!result.ok) {
            throw new Error("Window observer failed");
        }
        return result.sequence;
    }

    /** Nothing when the window is exactly as observed, else what is different. */
    async function change() {
        const result = await call(["current"]);
        if (!result.ok || typeof result.current !== "boolean") {
            throw new Error(result.error ?? "Could not validate the live observation");
        }
        return result.current ? undefined : typeof result.changed === "string" ? result.changed : "unknown";
    }
    const current = async () => (await change()) === undefined;

    /**
     * False when the window still looks exactly as observed at `until`. Reads no new picture while it is idle.
     * `pace`: how often to look when no notification comes.
     */
    async function changedBefore(until: number, pace = 250) {
        for (;;) {
            const left = until - performance.now();
            if (left <= 0) {
                return false;
            }
            await wake(Math.min(pace, left));
            if (!(await current())) {
                return true;
            }
        }
    }

    /** Wait for the end of a repaint, so the model does not study a picture that is already old. */
    async function settle(limitMs = SETTLE_LIMIT_MS) {
        const end = performance.now() + limitMs;
        let seen = await wake(1);
        while (performance.now() < end) {
            const next = await wake(QUIET_MS);
            if (next === seen) {
                return;
            }
            seen = next;
        }
    }

    return { call, wake, change, current, changedBefore, settle };
}

/** One in-flight model request. The native stream coalesces changes while the
 * model runs. Only a fresh digest of both AX and pixels can release an action. */
export async function driveWindow(plan: StepPlan, driver: Driver) {
    const { computer, bridge, budget, model, patience = PATIENCE } = driver;
    const trace: Turn[] = [];
    const history: string[] = [];
    const sent = new Map<string, Set<string>>();
    const finish = finishText(plan);
    const satisfied = (state: ComputerState) => (finish ? statusText(state).includes(finish) : driver.satisfied(state));
    let check: CheckResult | undefined;
    const metrics = () => ({ pace: plan.pace, completed: history.length, trace, check, metrics: budget.snapshot() });
    async function proven() {
        if (plan.check) {
            check = await runCheck(plan.check, { signal: budget.signal, timeoutMs: budget.remaining() });
        }

        return check?.passed === true;
    }
    const verified = (state: ComputerState) => ({
        ok: true as const,
        status: "verified" as const,
        verifiedBy: finish ? ("goal_text" as const) : plan.check ? ("check" as const) : ("condition" as const),
        state,
        ...metrics(),
    });
    const observer = windowObserver(bridge, budget);
    async function chase(look: string[]) {
        const result = await observer.call(["chase", String(CHASE_MS), ...look]);
        const isUnsent = result.dispatchState === "not_started" && result.refusal === "tap_changed";
        if (!result.ok && !isUnsent) {
            throw new Error(result.error ?? "The click on the moving object is uncertain. Inspect before continuing.");
        }
        const place = z.object({ x: z.number(), y: z.number() }).safeParse(result).data;
        return result.ok && place ? place : undefined;
    }
    let still: Still | undefined;
    let tracker: Tracking | undefined;
    let chasedAt = Number.NEGATIVE_INFINITY;
    let interruptions = 0;
    let started = false;
    let unsettled = true;
    const stop = new AbortController();
    const signal = AbortSignal.any([budget.signal, stop.signal]);
    // Do not upload or retain any frame during setup. In particular a model
    // selected in advance never gets to see a window with a login or modal.
    const ready = Promise.resolve().then(() => model.prepare?.({ signal, timeoutMs: budget.remaining() }));
    void ready.catch(() => {});
    try {
        for (;;) {
            const start = performance.now();
            budget.remaining();
            const pending = driver.read();
            if (plan.allow_points && plan.max_actions > 0 && trace.length === 0) {
                // Starting the native raster decoder can cost more than an
                // entire tracked click. Overlap it with the first AX capture.
                void loadCanvas().catch(() => {});
            }
            const state = await pending;
            if (satisfied(state) || (await proven())) {
                return verified(state);
            }
            const frame = await frameFor(state, computer);
            let note: string | undefined;
            let withoutWait = false;
            if (still?.hash === frame.pngHash) {
                // Without the frame stream nothing announces a repaint, so look more often.
                const pace = started ? 250 : 50;
                let changed = false;
                for (let until = 0; !changed && until < still.until; ) {
                    until = plan.check ? Math.min(still.until, performance.now() + CHECK_MS) : still.until;
                    changed = await observer.changedBefore(until, pace);
                    if (!changed && (await proven())) {
                        return verified(state);
                    }
                }
                if (changed) {
                    continue;
                }
                // A still window is no proof of loading. Ask again, and say what is known now.
                withoutWait = still.after === "wait";
                note = withoutWait
                    ? "The previous answer was WAIT, but the window did not change since. It is not loading."
                    : "The window did not change after the last action. It may still be loading.";
            }
            still = undefined;
            const turn: Turn = { captureMs: performance.now() - start };
            trace.push(turn);
            const view = await groundWindow(state, frame.bytes, plan, history, {
                tracker,
                note,
                withoutWait,
                tried: sent.get(frame.pngHash),
            });
            turn.groundingMs = performance.now() - start - turn.captureMs;
            prof.record("capture", turn.captureMs);
            prof.record("grounding", turn.groundingMs);
            const isJustClicked = !view.tracked && performance.now() - chasedAt < AFTER_CHASE_MS;
            if (tracker && !note && (!view.offered || isJustClicked)) {
                // The target of a repeated click is gone for a moment. Nobody can find it before it is back.
                turn.source = "tracking";
                turn.op = "wait";
                const until = view.offered ? chasedAt + AFTER_CHASE_MS : performance.now() + patience.actionMs;
                still = { hash: frame.pngHash, until, after: "action" };
                continue;
            }
            let command: string | undefined;
            let decision: ReturnType<typeof view.decode> | undefined = view.exact ?? view.tracked;
            if (decision) {
                turn.source = view.tracked ? "tracking" : "literal";
            } else {
                started ||= await driver.startFrames();
                if (unsettled) {
                    unsettled = false;
                    const settling = performance.now();
                    await observer.settle(view.movable ? SETTLE_MOVING_MS : undefined);
                    const change = await observer.change();
                    const fresh = !change || (change === "pixels" && view.movable);
                    turn.settleMs = performance.now() - settling;
                    prof.record("settle", turn.settleMs);
                    if (!fresh) {
                        turn.op = "settle";
                        continue;
                    }
                }
                await untilAborted(ready, signal);
                turn.source = "vision";
                const open = plan.model.kind === "apple" ? undefined : await hidePicture(frame, state);
                turn.hidden = open?.hidden;
                budget.take("request");
                driver.onProgress?.({ kind: "wait", for: "model" });
                const cancel = new AbortController();
                const modelSignal = AbortSignal.any([signal, cancel.signal]);
                const modelStart = performance.now();
                let finished = false;
                const answer = untilAborted(
                    model.next({
                        frame: open?.frame ?? frame,
                        prompt: view.prompt,
                        codes: view.codes,
                        spoken: view.spoken,
                        signal: modelSignal,
                        timeoutMs: budget.remaining(),
                    }),
                    modelSignal
                ).finally(() => {
                    finished = true;
                    turn.modelMs = performance.now() - modelStart;
                    prof.record("model", turn.modelMs);
                });
                // A notification can invalidate generation while the model
                // is still working. Discard at most two such requests early.
                void answer.catch(() => {});
                while (!finished && interruptions < 2) {
                    const watch = await observer.call(["watch"]);
                    if (!watch.ok) {
                        throw new Error("Live vision observer failed");
                    }
                    if (watch.changed === "pixels" && view.movable) {
                        // An object that moves is still the object of the answer.
                        break;
                    }
                    if (watch.current === false) {
                        cancel.abort();
                        turn.stale = true;
                        turn.changed = typeof watch.changed === "string" ? watch.changed : undefined;
                        turn.interrupted = !finished;
                        break;
                    }
                }
                if (turn.stale) {
                    // The adapter drops this one request. Its process and warm sessions stay.
                    interruptions++;
                    unsettled = true;
                    continue;
                }
                const result = await answer;
                turn.inferenceMs = result.inferenceMs;
                command = result.command;
            }
            let moved: ReturnType<typeof view.chase>;
            if (turn.source !== "literal") {
                const check = performance.now();
                turn.changed = await observer.change();
                turn.validationMs = performance.now() - check;
                prof.record("validation", turn.validationMs);
                if (turn.changed === "pixels") {
                    started ||= await driver.startFrames();
                    moved = started ? view.chase(decision ?? command ?? "") : undefined;
                    decision = moved?.target ?? decision;
                }
                if (turn.changed && !moved) {
                    turn.stale = true;
                    unsettled = true;
                    continue;
                }
            }
            decision ??= view.decode(command ?? "");
            // The description of a typed text holds the text, and a trace never does.
            if (decision.op === "press" || decision.op === "point") {
                turn.target = decision.description;
            }
            if (
                plan.model.kind === "apple" &&
                "description" in decision &&
                isPastGoal(plan.goal, history, decision.description)
            ) {
                decision = { op: plan.until || plan.check || finish ? "wait" : "done" };
            }
            turn.op = decision.op;
            if (decision.op === "stop") {
                const provable = Boolean(plan.until || plan.check || finish);
                if ((withoutWait && history.length > 0) || (provable && !view.offered)) {
                    // No other step fits and an action is on its way: a slow app gets the rest of the time.
                    // A window with nothing to press yet gets it too, when the caller said what ends the run.
                    still = { hash: frame.pngHash, until: performance.now() + budget.remaining(), after: "action" };
                    continue;
                }
                throw new Error("The model found no step in this window that fits the goal.");
            }
            if (decision.op === "done" || decision.op === "answer") {
                if (await proven()) {
                    return verified(state);
                }
                if (plan.until || plan.check || finish) {
                    throw new Error(
                        `The model reported completion without the required evidence${check ? `: ${check.summary}` : ""}`
                    );
                }
                return {
                    ok: true as const,
                    status: "reported" as const,
                    state,
                    ...metrics(),
                    ...(decision.op === "answer" ? { answer: decision.answer } : {}),
                };
            }
            if ("description" in decision) {
                const tried = sent.get(frame.pngHash) ?? new Set<string>();
                if (tried.has(decision.description)) {
                    throw new Error("Repeated action on a previously seen screen");
                }
                tried.add(decision.description);
                sent.set(frame.pngHash, tried);
                budget.take("action");
                driver.onProgress?.({ kind: "step", step: decision.description });
                const before = performance.now();
                turn.effect = "unknown";
                if (moved) {
                    const place = await chase(moved.look);
                    turn.actionMs = performance.now() - before;
                    prof.record("chase", turn.actionMs);
                    turn.elapsedMs = performance.now() - start;
                    turn.effect = place ? "dispatched" : "not_started";
                    if (!place) {
                        turn.stale = true;
                        tried.delete(decision.description);
                        continue;
                    }
                    turn.chased = true;
                    chasedAt = performance.now();
                    tracker =
                        tracker && view.tracked ? { ...tracker, ...place } : view.track({ ...moved.target, ...place });
                    history.push(decision.description);
                    interruptions = 0;
                    continue;
                }
                const result = await dispatchVisual(decision, state, computer, budget);
                turn.actionMs = performance.now() - before;
                prof.record("dispatch", turn.actionMs);
                turn.elapsedMs = performance.now() - start;
                turn.effect = result.action.effect;
                unsettled = true;
                if (!result.ok && turn.effect === "not_started" && result.action.frameInvalidated) {
                    turn.stale = true;
                    tried.delete(decision.description);
                    continue;
                }
                if (!result.ok || !result.state) {
                    throw new Error(
                        result.error ?? "Visual action failed or delivery is uncertain. Inspect before continuing."
                    );
                }
                const after = driver.accept(result.state);
                tracker =
                    tracker && view.tracked && decision.op === "point"
                        ? { ...tracker, x: decision.x, y: decision.y }
                        : view.track(decision);
                history.push(decision.description);
                interruptions = 0;
                if ((finish || (plan.until && "target" in plan.until)) && satisfied(after)) {
                    return verified(after);
                }
            }
            const waiting = decision.op === "wait";
            still = {
                hash: frame.pngHash,
                until: performance.now() + (waiting ? patience.waitMs : patience.actionMs),
                after: waiting ? "wait" : "action",
            };
        }
    } catch (error) {
        return {
            ok: false as const,
            status: "stopped" as const,
            ...metrics(),
            error: error instanceof Error ? error.message : "Visual control failed",
        };
    } finally {
        stop.abort();
        model.close();
        if (started && driver.stopFrames) {
            if (budget.signal.aborted) {
                bridge.close();
            } else {
                await driver.stopFrames().catch(() => bridge.close());
            }
        }
    }
}
