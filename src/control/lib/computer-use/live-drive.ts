import { createHash } from "node:crypto";
import { untilAborted } from "@genesiscz/utils/async";
import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import type { LiveBridge } from "./live-bridge";
import type { Drive } from "./live-contract";
import { dispatchVisual, groundWindow } from "./live-grounding";
import type { Tracking } from "./live-tracking";
import type { VisionAdapter, VisionFrame } from "./live-vision";
import type { ComputerState, ComputerUse } from "./session";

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
    const metrics = () => ({ completed: history.length, trace, metrics: budget.snapshot() });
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
            const state = await driver.read();
            if (driver.satisfied(state)) {
                return { ok: true as const, status: "verified" as const, state, ...metrics() };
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
                if (!validation.ok || typeof validation.current !== "boolean") {
                    throw new Error("Could not validate the live observation");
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
                if (plan.until) {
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
                if (plan.until && "target" in plan.until && driver.satisfied(after)) {
                    return { ok: true as const, status: "verified" as const, state: after, ...metrics() };
                }
            }
            // A wait spends no further model tokens on an unchanged screen.
            previous = frame.pngHash;
            waitUntil = waiting ? Number.POSITIVE_INFINITY : performance.now() + 1200;
            if (waiting) {
                await wake(200);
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
