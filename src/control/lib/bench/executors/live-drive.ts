import { logger } from "@genesiscz/utils/logger";
import type { DriveModel, driveSchema } from "../../computer-use/live-contract";
import type { ComputerUse } from "../../computer-use/session";
import type { Ability, BenchContext, BenchExecutor, BenchTask, ExecutorReport } from "../types";

const { log } = logger.scoped("control-bench");

type LiveSession = ReturnType<ComputerUse["live"]>;
type DriveInput = Parameters<LiveSession["drive"]>[0];
export type DriveResult = Awaited<ReturnType<LiveSession["drive"]>>;

/** What one bench trial needs of `computer.live(...)`. */
export interface DriveSession {
    drive(input: DriveInput, signal: AbortSignal): Promise<DriveResult>;
    /** New words for the drive that runs now. */
    steer?(words: string): void;
    close(): void;
}

/** One way to call `drive`. */
export interface DriveMode {
    name: string;
    able: ReadonlySet<Ability>;
    model: DriveModel;
    /** What this way adds to the goal, the model and the stop condition. */
    options(task: BenchTask, schema: typeof driveSchema): Partial<DriveInput>;
    /** Rejects with the reason when the model cannot be asked. */
    ready(signal: AbortSignal): Promise<void>;
}

/** Failed drives in a row that heard no model: the session cannot start or the provider refuses, so stop asking. */
const DEAD_STARTS = 3;

function ending({ until, proof }: BenchTask, schema: typeof driveSchema): Partial<DriveInput> {
    if (until) {
        return { until: { target: { identifier: until.identifier }, value: until.value } };
    }

    // A commit from before the checks refuses them, so it gets the goal alone.
    return proof && "allow_command" in schema.shape ? { until: proof, allow_command: proof.kind === "command" } : {};
}

function whole(values: (number | undefined)[]): number[] {
    return values.flatMap((ms) => (ms === undefined ? [] : [Math.round(ms)]));
}

/** What the trial counts in one drive. A result without `pace` is from a commit before the queue. */
export function measure(result: DriveResult) {
    if (result.pace === "queue") {
        const { steps, rounds } = result;
        return {
            /** The model wrote something. */
            heard: rounds.some((r) => r.firstLineMs !== undefined),
            actions: steps.filter((s) => s.effect === "dispatched").length,
            requests: rounds.reduce((sum, round) => sum + (round.secondRequest ? 2 : 1), 0),
            timings: {
                firstLine: whole(rounds.map((r) => r.firstLineMs)),
                model: whole(rounds.map((r) => (r.endMs === undefined ? undefined : r.endMs - r.startMs))),
                find: whole(steps.map((s) => s.findMs)),
                dispatch: whole(steps.map((s) => s.sendMs)),
                step: whole(steps.map((s) => s.endMs - s.startMs)),
            },
        };
    }

    if (result.pace === "instant") {
        const [step] = result.steps;
        return {
            heard: true,
            actions: result.completed,
            requests: 0,
            timings: {
                firstLine: [],
                model: [],
                find: whole([step.findMs]),
                dispatch: whole([step.sendMs]),
                step: whole([step.endMs]),
            },
        };
    }

    const { trace } = result;
    const answered = trace.filter((t) => t.modelMs !== undefined);
    return {
        heard: answered.length > 0,
        actions: trace.filter((t) => t.effect === "dispatched").length,
        requests: answered.length,
        timings: {
            capture: whole(trace.map((t) => t.captureMs)),
            model: whole(answered.map((t) => t.modelMs)),
            dispatch: whole(trace.map((t) => t.actionMs)),
            captureToClick: whole(trace.map((t) => (t.effect === "dispatched" ? t.elapsedMs : undefined))),
        },
    };
}

function gather(results: DriveResult[]): Pick<ExecutorReport, "actions" | "requests" | "timings"> {
    const parts = results.map(measure);
    const timings: Record<string, number[]> = {};
    for (const [phase, values] of parts.flatMap((part) => Object.entries(part.timings))) {
        timings[phase] = [...(timings[phase] ?? []), ...values];
    }

    return {
        actions: parts.reduce((sum, part) => sum + part.actions, 0),
        requests: parts.reduce((sum, part) => sum + part.requests, 0),
        timings,
    };
}

/** The queue asked once, got not one line, and had time left: the provider refused, so the hands were never tested. */
function refusedByProvider(result: DriveResult): string | undefined {
    if (result.pace !== "queue" || result.ok || result.rounds.length !== 1 || measure(result).heard) {
        return undefined;
    }

    const { elapsedMs, limits } = result.metrics;
    return elapsedMs < limits.timeoutMs ? result.error : undefined;
}

async function openLive(app: string, timeoutMs: number): Promise<{ open(): DriveSession; close(): void }> {
    const [{ ComputerUse }, { setCursorFeedbackEnabled }] = await Promise.all([
        import("../../computer-use/session"),
        import("../../runner"),
    ]);
    setCursorFeedbackEnabled(false);
    const computer = new ComputerUse();
    return {
        open: () => computer.live({ app, timeout_ms: Math.min(timeoutMs, 120_000) }),
        close: () => computer.close_session(),
    };
}

/** `computer.live(...).drive(...)` as an agent calls it: the goal and nothing about the window. */
export class LiveDriveExecutor implements BenchExecutor {
    readonly name: string;
    readonly able: ReadonlySet<Ability>;

    constructor(
        private readonly mode: DriveMode,
        private readonly connect: typeof openLive = openLive
    ) {
        this.name = mode.name;
        this.able = mode.able;
    }

    ready(signal: AbortSignal): Promise<void> {
        return this.mode.ready(signal);
    }

    async run(task: BenchTask, { app, signal, timeoutMs }: BenchContext): Promise<ExecutorReport> {
        const { driveSchema } = await import("../../computer-use/live-contract");
        const plan: DriveInput = {
            goal: task.goal,
            model: this.mode.model,
            ...ending(task, driveSchema),
            ...this.mode.options(task, driveSchema),
        };
        const results: DriveResult[] = [];
        const sessions = await this.connect(app, timeoutMs);
        let live = sessions.open();
        let deadStarts = 0;
        const { event } = task;
        let eventAt: number | undefined;
        const redirect =
            event?.kind === "redirect"
                ? setTimeout(() => {
                      // Without `eventAt` the words count as not delivered.
                      if (!live.steer) {
                          log.warn({ task: task.name }, "this drive takes no new words");
                          return;
                      }

                      try {
                          live.steer(event.goal);
                          eventAt = Date.now();
                      } catch (error) {
                          log.warn({ error, task: task.name }, "the new words did not reach the drive");
                      }
                  }, event.afterMs)
                : undefined;
        try {
            for (;;) {
                const result = await live.drive(plan, signal);
                results.push(result);
                deadStarts = result.ok || measure(result).heard ? 0 : deadStarts + 1;
                const verified = result.ok && result.status === "verified";
                if (!task.endless || verified || signal.aborted || deadStarts >= DEAD_STARTS) {
                    return { ...(await this.report(result, results, signal)), ...(eventAt ? { eventAt } : {}) };
                }

                // One drive ends after its last allowed action or at its first doubt. A person would ask again.
                if (!result.ok) {
                    live.close();
                    live = sessions.open();
                }
            }
        } finally {
            clearTimeout(redirect);
            sessions.close();
        }
    }

    private async report(last: DriveResult, results: DriveResult[], signal: AbortSignal): Promise<ExecutorReport> {
        const counted = gather(results);
        const skipped = await this.unasked(results, signal);
        if (skipped !== undefined) {
            return { status: "skipped", reason: skipped, ...counted };
        }

        if (!last.ok) {
            // The control that the drive would not press without a yes, when that is why it stopped.
            const needs = "needs" in last ? last.needs : undefined;
            return { status: "stopped", reason: last.error, ...(needs ? { needs } : {}), ...counted };
        }

        const answer = "answer" in last ? last.answer : undefined;
        const pointed = ("shown" in last ? (last.shown ?? []) : []).flatMap(({ bounds: b }) =>
            b ? [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }] : []
        );
        return {
            status: "done",
            ...(typeof answer === "string" ? { answer } : {}),
            ...(pointed.length ? { pointed } : {}),
            ...counted,
        };
    }

    /** Why no model ever answered in this trial, when the reason is the account and not the window. */
    private async unasked(results: DriveResult[], signal: AbortSignal): Promise<string | undefined> {
        if (signal.aborted || results.some((result) => result.ok || measure(result).heard)) {
            return undefined;
        }

        const refused = results.map(refusedByProvider).find((reason) => reason !== undefined);
        if (refused !== undefined) {
            return refused;
        }

        // It worked before the suite. Ask again: a sign-in can end in the middle of a series.
        return this.ready(signal).then(
            () => undefined,
            (error: unknown) => (signal.aborted ? undefined : error instanceof Error ? error.message : String(error))
        );
    }
}
