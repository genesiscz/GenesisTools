import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

/** The decisions of the smoke and planner scripts. They live apart, so that a test can reach them without a window. */

/** The state of the `phrases` scene of the fixture. */
export const phraseState = z.object({
    events: z.array(z.string()),
    /** When the last input arrived, in milliseconds since 1970. */
    at: z.number(),
    texts: z.array(z.string()),
    x: z.number(),
    y: z.number(),
});
export type PhraseState = z.infer<typeof phraseState>;

export type PhraseProof = { key: string } | { event: string } | { text: string } | { x: number } | { y: number };

/** True when the window got what the phrase asks for, and no other input. */
export function phraseArrived(proof: PhraseProof, before: PhraseState, now: PhraseState): boolean {
    const quiet = now.events.length === before.events.length;
    const moved = { x: Math.sign(now.x - before.x), y: Math.sign(now.y - before.y) };
    const still = !moved.x && !moved.y;
    const sameTexts = isDeepStrictEqual(now.texts, before.texts);

    if ("x" in proof) {
        return quiet && sameTexts && moved.x === proof.x && !moved.y;
    }

    if ("y" in proof) {
        return quiet && sameTexts && moved.y === proof.y && !moved.x;
    }

    if ("text" in proof) {
        const changed = now.texts.filter((text, i) => text !== before.texts[i]).length;
        return quiet && still && changed <= 1 && now.texts.includes(proof.text);
    }

    const wanted = "key" in proof ? `key ${proof.key}` : proof.event;
    const one = now.events.length === before.events.length + 1 && now.events.at(-1) === wanted;
    return one && still && sameTexts;
}

const sceneRow = z.object({ state: z.record(z.string(), z.unknown()) });

/** Each named field of the fixture's state is exactly as wanted: a list with one entry more does not pass. */
export function expectState(row: unknown, wanted: Record<string, unknown>): void {
    const { state } = sceneRow.parse(row);

    for (const [key, value] of Object.entries(wanted)) {
        assert.deepStrictEqual(state[key], value, `${key}: ${String(state[key])}`);
    }
}

/**
 * One target: exactly one press on it when it is in the window, and none when it is not. A press that changes nothing
 * still counts. `presses` is undefined when the run has no record of its inputs.
 */
export function targetPassed({
    target,
    there,
    got,
    presses,
}: {
    target: string;
    there: boolean;
    /** What the fixture says changed. */
    got: string[];
    presses: number | undefined;
}): boolean {
    return presses === (there ? 1 : 0) && isDeepStrictEqual(got, there ? [target] : []);
}

/** The first state that the fixture writes. It follows `ready` a moment later. */
export async function firstState<T>(read: () => T | undefined, timeoutMs: number): Promise<T> {
    const deadline = performance.now() + timeoutMs;

    for (;;) {
        const state = read();

        if (state !== undefined) {
            return state;
        }

        if (performance.now() >= deadline) {
            throw new Error(`The fixture wrote no state within ${timeoutMs} ms.`);
        }

        await Bun.sleep(30);
    }
}

/** A count from a flag. Text that is no number would run nothing and report success. */
export function positiveCount(text: string, flag: string): number {
    const count = Number(text);

    if (!Number.isInteger(count) || count < 1) {
        throw new Error(`${flag} needs a whole number of 1 or more, not "${text}".`);
    }

    return count;
}

export const PLANNER_ARMS = ["chat", "chat-lean", "session"] as const;
export type PlannerArm = (typeof PLANNER_ARMS)[number];

/** What one benchmark run asks, checked before a planner opens. */
export function plannerSelection(
    { rounds, tasks, arms }: { rounds: string; tasks: string; arms: string },
    taskCount: number
): { rounds: number; tasks: number[]; arms: PlannerArm[] } {
    const chosenTasks = tasks.split(",").map((text) => {
        const task = positiveCount(text, "--tasks");

        if (task > taskCount) {
            throw new Error(`--tasks has ${task}, and there are ${taskCount} tasks.`);
        }

        return task;
    });
    const chosenArms = arms.split(",").map((name) => {
        const arm = PLANNER_ARMS.find((known) => known === name);

        if (!arm) {
            throw new Error(`Unknown arm "${name}" in --arms. Known: ${PLANNER_ARMS.join(", ")}.`);
        }

        return arm;
    });

    return { rounds: positiveCount(rounds, "--rounds"), tasks: chosenTasks, arms: chosenArms };
}

/** Runs a request under a deadline. A reply that the deadline cut short is an error, not a short reply. */
export async function withDeadline<T>(
    { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number },
    run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const result = await run(AbortSignal.any([signal, deadline]));

    if (deadline.aborted) {
        throw new Error(`The request did not end within ${timeoutMs} ms.`);
    }

    return result;
}
