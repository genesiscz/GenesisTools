import { withTimeout } from "@genesiscz/utils/async";

// Each wait ends on its event; the bound only has to outlast a loaded full-suite run, where 5 s was too short.
export const SOUND_STEP_MS = 15_000;

/**
 * Ends a fixture's recording whatever failed before: asks it to stop, signals it, then waits. A recording left
 * running stays in this process for every later test. Each step has a time limit; answers what failed.
 */
export async function endRecording(run: {
    running: Promise<unknown>;
    /** The SIGTERM listeners from before the recording started; its own one is the stop that needs no socket. */
    signalsBefore: NodeJS.SignalsListener[];
    stop?: () => Promise<unknown>;
}): Promise<unknown[]> {
    const failures: unknown[] = [];
    const step = async (name: string, work: () => unknown) => {
        try {
            await withTimeout(Promise.resolve(work()), 10_000, new Error(`${name} did not finish`));
        } catch (error) {
            failures.push(error);
        }
    };

    if (run.stop) {
        await step("the stop call", run.stop);
    }

    await step("the stop signal", () => {
        for (const listener of process.listeners("SIGTERM")) {
            if (!run.signalsBefore.includes(listener)) {
                listener("SIGTERM");
            }
        }
    });
    await step("the recording", () => run.running);
    return failures;
}
