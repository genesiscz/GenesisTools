import { AsyncQueue } from "@genesiscz/utils/agent-harness/async-queue";
import { abortableSleep, untilAborted } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import { profiler } from "@genesiscz/utils/profile";
import { type CheckResult, runCheck } from "./live-check";
import type { DriveHooks, QueuePlan } from "./live-contract";
import { frameFor } from "./live-drive";
import { finishText, statusText } from "./live-grounding";
import { Guide } from "./live-guide";
import { Halt, Hands, type HandsDriver, type StepReceipt, tellStep } from "./live-hands";
import { pagePrompt } from "./live-page";
import type { LivePlanner, PlanReceipt } from "./live-planner";
import { hidePicture } from "./live-privacy";
import { isQuestion, isStop } from "./live-risk";
import { type ScriptLine, ScriptReader, type ScriptStep } from "./live-script";
import type { VisionFrame } from "./live-vision";

const prof = profiler.scope("control-live");
/** Replies in a row that moved nothing. */
const STALL_LIMIT = 3;
/** Time for the model to end a reply after its last line. */
const LAST_WORDS_MS = 300;
/** A question changes nothing. */
const answering: ReadonlySet<ScriptStep["op"]> = new Set(["answer", "show", "look", "stop"]);

export interface QueueDriver extends HandsDriver, DriveHooks {
    planner: LivePlanner;
    /** New words of the user while the run goes on. */
    steering?: AsyncQueue<string>;
}
export interface StepTrace extends StepReceipt {
    line: string;
    round: number;
    /** Milliseconds since the start of the run. */
    startMs: number;
    endMs: number;
    /** Why this step did not count as done. */
    held?: string;
}
export interface RoundTrace {
    startMs: number;
    /** When the model had written its last line, or when it was stopped. */
    endMs?: number;
    firstLineMs?: number;
    picture: boolean;
    /** Places blacked out in the picture: password fields, tokens, card numbers. */
    hidden?: number;
    promptChars: number;
    sentBytes?: number;
    /** Lines the model wrote after the step that failed. None of them ran. */
    dropped: number;
    held?: string;
}
type Ending =
    | { status: "verified" | "reported"; answer?: string }
    | { status: "stopped"; error: string; needs?: string };

function reason(error: unknown) {
    return error instanceof Error ? error.message : "The run failed";
}

/**
 * Two clocks. The planner reads the window once and writes a list of named steps. The hands run each step as soon as
 * its line is complete, while the model still writes. A step that does not fit the window stops the list, and the
 * planner gets the reason and the new window.
 */
export async function runQueue(plan: QueuePlan, driver: QueueDriver) {
    const { planner, budget, steering } = driver;
    /** The goal grows when the user steers. The hands read it too: they type only text of the goal. */
    const brief = { ...plan };
    const start = performance.now();
    const clock = () => performance.now() - start;
    const finish = finishText(plan);
    const question = plan.max_actions === 0 || isQuestion(plan.goal);
    const provable = Boolean(plan.until || plan.check || finish);
    let check: CheckResult | undefined;
    const steps: StepTrace[] = [];
    const rounds: RoundTrace[] = [];
    const failed = new Set<string>();
    const guide = plan.guide === undefined ? undefined : await Guide.in(plan.guide);
    const hands = new Hands(brief, {
        ...driver,
        satisfied: (state) => (finish ? statusText(state).includes(finish) : driver.satisfied(state)),
        attend: obey,
        ...(guide
            ? {
                  onTarget: (control, { state }) =>
                      guide.mark(control, state, () => frameFor(state, driver.place().computer)),
              }
            : {}),
    });
    const done = () => steps.filter((step) => step.held === undefined).map((step) => step.line);
    const life = new AbortController();
    const signal = AbortSignal.any([budget.signal, life.signal]);
    const ready = Promise.resolve().then(() => planner.prepare?.({ signal, timeoutMs: budget.remaining() }));
    void ready.catch(() => {});

    /** Asks the check of the caller, which is outside the window. */
    async function prove() {
        if (!plan.check) {
            return;
        }
        check = await runCheck(plan.check, { signal, timeoutMs: budget.remaining() });
        if (check.passed) {
            throw new Halt("reached", check.summary);
        }
    }

    /** The plan may be ready before the caller is sure of the goal. The clock stands still until then. */
    async function untilCleared() {
        if (!driver.cleared) {
            return;
        }
        const wait = budget.hold();
        try {
            await untilAborted(driver.cleared, signal);
        } finally {
            wait.release();
        }
    }

    /** Runs one line. Returns how the run ends, or nothing when the list goes on. */
    async function perform({ line, step }: ScriptLine, round: number): Promise<Ending | undefined> {
        await untilCleared();
        if (!step) {
            throw new Halt("hold", `This is not a step: ${line.slice(0, 200)}`);
        }
        if (question && !answering.has(step.op)) {
            throw new Halt("hold", "This is a question. Only an answer is allowed, and show.");
        }
        switch (step.op) {
            case "stop":
                return { status: "stopped", error: step.reason };
            case "answer":
                await hands.settle();
                return { status: "reported", answer: step.answer };
            case "done":
                if (provable) {
                    await hands.untilSatisfied(prove);
                    throw new Halt(
                        "hold",
                        finish
                            ? `You wrote done, but ${SafeJSON.stringify(finish)} is not visible.`
                            : `You wrote done, but ${check?.summary ?? "the result is not there yet"}.`
                    );
                }
                await hands.settle();
                return { status: "reported" };
            case "look":
                return undefined;
            default: {
                const trace: StepTrace = { line, round, startMs: clock(), endMs: 0, effect: "none" };
                steps.push(trace);
                driver.onProgress?.({ kind: "step", step: line });
                guide?.begin(tellStep(step));
                try {
                    await hands.run(step, trace);
                } catch (error) {
                    if (!(error instanceof Halt && error.kind === "reached")) {
                        trace.held = reason(error);
                    }
                    throw error;
                } finally {
                    trace.endMs = clock();
                    prof.record("step", trace.endMs - trace.startMs);
                    if (trace.held === undefined) {
                        await guide?.keep();
                    }
                }

                return undefined;
            }
        }
    }

    /** The user spoke. The step under way ends, and no step of the old list starts after it. */
    function obey() {
        const words = steering?.tryTake()?.trim();
        if (!words) {
            return;
        }
        if (isStop(words)) {
            throw new Halt("stop", `The user said: ${words}`);
        }
        brief.goal = `${brief.goal}\nThe user added while you worked: ${words}`;
        failed.clear();
        throw new Halt("hold", `The user said: ${SafeJSON.stringify(words)}. Plan the rest again.`);
    }

    async function nextLine(lines: AsyncQueue<ScriptLine>) {
        const woken = new AbortController();
        const wait = AbortSignal.any([signal, woken.signal]);
        await Promise.race([lines.available(wait), ...(steering ? [steering.available(wait)] : [])]);
        woken.abort();
        signal.throwIfAborted();
        obey();
        return lines.tryTake();
    }

    interface RoundEnd {
        ending?: Ending;
        /** The model asked for the picture. */
        look?: boolean;
        problem?: string;
        steered?: boolean;
    }

    async function round(problem: string | undefined, wanted: boolean): Promise<RoundEnd> {
        const before = brief.goal;
        await ready;
        const page = await hands.observe(wanted);
        const picture = wanted && page.state.screenshot !== null;
        const whole = picture ? await frameFor(page.state, driver.place().computer) : undefined;
        const open: { frame?: VisionFrame; hidden?: number } = whole ? await hidePicture(whole, page.state) : {};
        const { kept } = hands;
        const prompt = pagePrompt({
            goal: brief.goal,
            earlier: plan.earlier,
            page,
            done: done(),
            problem:
                wanted && !picture
                    ? [problem, "This window changes all the time, so there is no picture. Use the names."]
                          .filter(Boolean)
                          .join(" ")
                    : problem,
            question,
            picture,
            apps: plan.apps,
            kept,
        });
        budget.take("request");
        driver.onProgress?.({ kind: "wait", for: "model" });
        hands.show(whole);
        const index = rounds.length;
        const ran = steps.length;
        const trace: RoundTrace = {
            startMs: clock(),
            picture,
            hidden: open.hidden,
            promptChars: prompt.length,
            dropped: 0,
        };
        rounds.push(trace);
        const lines = new AsyncQueue<ScriptLine>();
        const waiting: string[] = [];
        const queued = () => driver.onProgress?.({ kind: "queue", steps: [...waiting] });
        const reader = new ScriptReader();
        const write = (written: ScriptLine[]) => {
            for (const line of written) {
                trace.firstLineMs ??= clock() - trace.startMs;
                lines.push(line);
                waiting.push(line.line);
            }
            if (written.length) {
                queued();
            }
        };
        const turn = new AbortController();
        let failure: unknown;
        const planning = planner
            .plan({
                prompt,
                frame: open.frame,
                signal: AbortSignal.any([signal, turn.signal]),
                timeoutMs: budget.remaining(),
                onText(chunk) {
                    write(reader.push(chunk));
                },
            })
            .then(
                (receipt: PlanReceipt) => {
                    trace.sentBytes = receipt.sentBytes;
                    write(reader.end());
                },
                (error: unknown) => {
                    failure = error;
                }
            )
            .finally(() => {
                trace.endMs = clock();
                prof.record("plan", trace.endMs - trace.startMs);
                lines.close();
            });
        try {
            for (;;) {
                const line = await nextLine(lines);
                if (!line) {
                    if (failure) {
                        throw failure;
                    }

                    return {};
                }
                waiting.shift();
                if (line.step?.op === "look" && picture && steps.length === ran) {
                    // The model has the picture of this window already, and nothing moved since.
                    continue;
                }
                const ending = await perform(line, index);
                queued();
                if (ending) {
                    return { ending };
                }
                if (line.step?.op === "look") {
                    // The list ends here by itself. A stopped turn makes a warm conversation start again.
                    await Promise.race([planning, abortableSleep(LAST_WORDS_MS, signal)]);
                    return { look: true };
                }
            }
        } catch (error) {
            if (error instanceof Halt && error.kind === "hold") {
                trace.held = error.message;
                return { problem: error.message, steered: brief.goal !== before };
            }
            throw error;
        } finally {
            turn.abort();
            await planning;
            trace.dropped = lines.length;
        }
    }

    async function run(): Promise<Ending> {
        let problem: string | undefined;
        let look = false;
        let stalled = 0;
        await hands.observe();
        for (;;) {
            await prove();
            const blind = !hands.page.controls.some((control) => control.pressable || control.editable);
            const picture = plan.picture === "always" || (plan.picture === "auto" && (look || blind || stalled > 1));
            const before = done().length;
            const end = await round(problem, picture);
            if (end.ending) {
                return end.ending;
            }
            const moved = done().length > before;
            stalled = moved || end.steered ? 0 : stalled + 1;
            problem = end.problem;
            look = end.look === true;
            if (look && plan.picture === "never") {
                problem = "No picture is allowed in this run. Use the names.";
            }
            const last = steps.at(-1);
            if (end.problem && last?.held) {
                if (failed.has(last.line) && !moved) {
                    return { status: "stopped", error: `The same step failed twice: ${last.line}. ${end.problem}` };
                }
                failed.add(last.line);
            }
            if (stalled >= STALL_LIMIT) {
                return { status: "stopped", error: problem ?? "The planner wrote no step that runs." };
            }
        }
    }

    let ending: Ending;
    try {
        ending = await run();
    } catch (error) {
        if (error instanceof Halt && error.kind === "reached") {
            ending = { status: "verified" };
        } else {
            ending = {
                status: "stopped",
                error: reason(error),
                ...(error instanceof Halt && error.needs ? { needs: error.needs } : {}),
            };
        }
    } finally {
        life.abort();
        planner.close();
    }

    const report = {
        pace: plan.pace,
        completed: done().length,
        changes: hands.changes,
        ...(hands.shown.length ? { shown: hands.shown } : {}),
        ...(guide && ending.status !== "stopped"
            ? {
                  guide: await guide.save({
                      title: plan.goal,
                      app: hands.page.state.appName ?? hands.page.state.app,
                      answer: ending.answer,
                  }),
              }
            : {}),
        check,
        steps,
        rounds,
        metrics: budget.snapshot(),
    };
    if (ending.status === "stopped") {
        return { ok: false as const, ...ending, ...report };
    }

    return {
        ok: true as const,
        ...ending,
        ...(ending.status === "verified"
            ? {
                  verifiedBy: finish
                      ? ("goal_text" as const)
                      : check?.passed
                        ? ("check" as const)
                        : ("condition" as const),
              }
            : {}),
        state: hands.page.state,
        ...report,
    };
}
