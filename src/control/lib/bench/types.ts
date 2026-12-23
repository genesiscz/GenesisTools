import type { Check } from "../computer-use/live-check";
import type { TrialReport } from "./run-format";

export const SUITES = ["dots", "tasks", "arena"] as const;
export type SuiteName = (typeof SUITES)[number];

/** What a task asks of its executor. An executor that lacks one answers `unsupported` and names it. */
export const ABILITIES = [
    "click",
    "type",
    "scroll",
    "keys",
    "menu",
    "drag",
    "hold",
    /** Show a place on the screen without a click. */
    "point",
    /** Answer a question about the screen in words. */
    "answer",
    "hearing",
    /** Take a new instruction while the first one runs. */
    "redirect",
    /** Give way while the user types or moves the mouse, then go on. */
    "takeover",
    /** Esc twice ends all input. */
    "stop",
] as const;
export type Ability = (typeof ABILITIES)[number];

/**
 * Something that happens while the executor works. The executor delivers it to its own session (a real key or
 * pointer event would reach the app the user works in) and reports the time as `ExecutorReport.eventAt`.
 */
export type BenchEvent =
    | { kind: "redirect"; afterMs: number; goal: string }
    | { kind: "esc_twice"; afterMs: number }
    | { kind: "user_input"; afterMs: number; forMs: number };

/** All an executor may know. The scene, the state check and the fixture's log stay with the runner. */
export interface BenchTask {
    suite: SuiteName;
    name: string;
    /** One request in a person's words. Text to type stands in double quotes. */
    goal: string;
    needs: Ability[];
    /** The task has no last step: the executor goes on until the signal aborts. */
    endless?: boolean;
    /** The visible text that ends an endless task, for an executor that takes a stop condition. */
    until?: { identifier: string; value: string };
    /** The caller's own proof of the end, asked outside the window, for an executor that takes one. */
    proof?: Check;
    event?: BenchEvent;
}

export interface BenchContext {
    /** The pid of the app to drive, as text. */
    app: string;
    signal: AbortSignal;
    timeoutMs: number;
}

export interface ExecutorReport extends TrialReport {
    /** Places shown without a click, in global top-left points, in order. */
    pointed?: { x: number; y: number }[];
    /** The control it stopped in front of, to ask the user for a yes. */
    needs?: string;
    /** When the task's event was delivered, epoch milliseconds. */
    eventAt?: number;
}

export interface BenchExecutor {
    readonly name: string;
    /**
     * What it can do. A task that needs more is `unsupported` and never starts. Left out, the executor answers
     * `unsupported` itself.
     */
    readonly able?: ReadonlySet<Ability>;
    /**
     * Rejects with the reason when it cannot work at all, such as a missing account. Asked once before a suite, and it
     * opens no window. A trial that finds this out later answers `skipped`.
     */
    ready?(signal: AbortSignal): Promise<void>;
    run(task: BenchTask, ctx: BenchContext): Promise<ExecutorReport>;
}
