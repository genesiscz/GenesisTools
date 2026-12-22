import { createHash } from "node:crypto";
import { untilAborted } from "@genesiscz/utils/async";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import { profiler } from "@genesiscz/utils/profile";
import type { LiveBridge } from "./live-bridge";
import type { Drive } from "./live-contract";
import { dispatchVisual, finishText, groundWindow, statusText } from "./live-grounding";
import type { Tracking } from "./live-tracking";
import type { VisionAdapter, VisionFrame } from "./live-vision";
import type { ComputerState, ComputerUse } from "./session";

const prof = profiler.scope("control-live");

interface Driver {
    computer: ComputerUse;
    bridge: LiveBridge;
    model: VisionAdapter;
    budget: OperationBudget;
    read: () => Promise<ComputerState>;
    accept: (state: ComputerState) => ComputerState;
    satisfied: (state: ComputerState) => boolean;
    startFrames: () => Promise<void>;
    stopFrames?: () => Promise<void>;
}
interface Turn {
    captureMs: number;
    groundingMs?: number;
    elapsedMs?: number;
    modelMs?: number;
    inferenceMs?: number;
    validationMs?: number;
    actionMs?: number;
    op?: string;
    stale?: boolean;
    source?: "literal" | "vision" | "tracking";
    interrupted?: boolean;
    effect?: "not_started" | "unknown" | "dispatched";
}

async function frameFor(state: ComputerState, computer: ComputerUse): Promise<VisionFrame> {
    if (!state.screenshot) {
        throw new Error("Missing live screenshot");
    }
    const bytes = await computer.read_image(state.app);
    return { bytes, url: state.screenshot.url, pngHash: createHash("sha256").update(bytes).digest("hex") };
}

/** One in-flight model request. The native stream coalesces changes while the
 * model runs. Only a fresh digest of both AX and pixels can release an action. */
export async function driveWindow(plan: Drive, driver: Driver) {
    const { computer, bridge, budget, model } = driver;
    const trace: Turn[] = [];
    const history: string[] = [];
    const sent = new Set<string>();
    const finish = finishText(plan);
    const satisfied = (state: ComputerState) => (finish ? statusText(state).includes(finish) : driver.satisfied(state));
    const metrics = () => ({ completed: history.length, trace, metrics: budget.snapshot() });
    const verified = (state: ComputerState) => ({
        ok: true as const,
        status: "verified" as const,
        verifiedBy: finish ? ("goal_text" as const) : ("condition" as const),
        state,
        ...metrics(),
    });
    const call = (args: string[]) => bridge.run({ args, signal: budget.signal, timeoutMs: budget.remaining() });
    const wake = async (ms: number) => {
        const result = await call(["wake", String(Math.min(ms, budget.remaining()))]);
        if (!result.ok) {
            throw new Error("Window observer failed");
        }
    };
    let previous: string | undefined;
    let waitUntil = 0;
    let tracker: Tracking | undefined;
    let interruptions = 0;
    let started = false;
    const stop = new AbortController();
    const signal = AbortSignal.any([budget.signal, stop.signal]);
    // Do not upload or retain any frame during setup. In particular a model
    // selected in advance never gets to see a window with a login or modal.
    const prepare = () => Promise.resolve().then(() => model.prepare?.({ signal, timeoutMs: budget.remaining() }));
    let ready = prepare();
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
            if (satisfied(state)) {
                return verified(state);
            }
            const frame = await frameFor(state, computer);
            if (previous === frame.pngHash) {
                if (performance.now() >= waitUntil) {
                    throw new Error("No visible progress. Stopped without repeating input.");
                }
                await wake(200);
                continue;
            }
            previous = undefined;
            const turn: Turn = { captureMs: performance.now() - start };
            trace.push(turn);
            const view = await groundWindow(state, frame.bytes, plan, history, tracker);
            turn.groundingMs = performance.now() - start - turn.captureMs;
            prof.record("capture", turn.captureMs);
            prof.record("grounding", turn.groundingMs);
            await untilAborted(ready, signal);
            let command: string | undefined;
            let decision: ReturnType<typeof view.decode> | undefined = view.exact ?? view.tracked;
            if (decision) {
                turn.source = view.tracked ? "tracking" : "literal";
            } else {
                turn.source = "vision";
                budget.take("request");
                const cancel = new AbortController();
                const modelSignal = AbortSignal.any([signal, cancel.signal]);
                const modelStart = performance.now();
                let finished = false;
                const answer = untilAborted(
                    model.next({
                        frame,
                        prompt: view.prompt,
                        codes: view.codes,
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
                if (!started) {
                    await driver.startFrames();
                    started = true;
                }
                while (!finished && interruptions < 2) {
                    const watch = await call(["watch"]);
                    if (!watch.ok) {
                        throw new Error("Live vision observer failed");
                    }
                    if (watch.current === false) {
                        cancel.abort();
                        turn.stale = true;
                        turn.interrupted = !finished;
                        break;
                    }
                }
                if (turn.stale) {
                    interruptions++;
                    model.close();
                    ready = prepare();
                    void ready.catch(() => {});
                    continue;
                }
                const result = await answer;
                turn.inferenceMs = result.inferenceMs;
                command = result.command;
            }
            if (turn.source !== "literal") {
                const check = performance.now();
                const validation = await call(["current"]);
                turn.validationMs = performance.now() - check;
                prof.record("validation", turn.validationMs);
                if (!validation.ok || typeof validation.current !== "boolean") {
                    throw new Error(validation.error ?? "Could not validate the live observation");
                }
                if (!validation.current) {
                    turn.stale = true;
                    continue;
                }
            }
            decision ??= view.decode(command ?? "");
            turn.op = decision.op;
            if (decision.op === "stop") {
                throw new Error("The vision model abstained");
            }
            if (decision.op === "done" || decision.op === "answer") {
                if (plan.until || finish) {
                    throw new Error("The model reported completion without the required evidence");
                }
                return {
                    ok: true as const,
                    status: "reported" as const,
                    state,
                    ...metrics(),
                    ...(decision.op === "answer" ? { answer: decision.answer } : {}),
                };
            }
            const waiting = decision.op === "wait";
            if ("description" in decision) {
                const key = `${frame.pngHash}:${decision.description}`;
                if (sent.has(key)) {
                    throw new Error("Repeated action on a previously seen screen");
                }
                sent.add(key);
                budget.take("action");
                const before = performance.now();
                turn.effect = "unknown";
                const result = await dispatchVisual(decision, state, computer, budget);
                turn.actionMs = performance.now() - before;
                prof.record("dispatch", turn.actionMs);
                turn.elapsedMs = performance.now() - start;
                turn.effect = result.action.effect;
                if (!result.ok && turn.effect === "not_started" && result.action.frameInvalidated) {
                    turn.stale = true;
                    sent.delete(key);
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
                if ((finish || (plan.until && "target" in plan.until)) && satisfied(after)) {
                    return verified(after);
                }
            }
            // A wait spends no further model tokens on an unchanged screen.
            previous = frame.pngHash;
            waitUntil = waiting ? Number.POSITIVE_INFINITY : performance.now() + 1200;
            if (waiting) {
                // Check the retained frame without saving or decoding another
                // PNG on every timeout while the application is idle.
                for (;;) {
                    await wake(250);
                    const check = await call(["current"]);
                    if (!check.ok || typeof check.current !== "boolean") {
                        throw new Error(check.error ?? "Could not observe the waiting window");
                    }
                    if (!check.current) {
                        previous = undefined;
                        break;
                    }
                }
            }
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
