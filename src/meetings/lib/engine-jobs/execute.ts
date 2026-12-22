import { fileURLToPath } from "node:url";
import { env } from "@genesiscz/utils/env";
import { splitLines } from "@genesiscz/utils/fs/read-lines";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { GuessEvent, GuessResult } from "./guess";
import type { EngineJobTrigger } from "./job";
import { type VoicePlan, voicePlanSchema } from "./voice-round";

const { log } = logger.scoped("meetings-engine-jobs");

/**
 * A background run may yield for long while the Mac is busy; past this it is stuck. The words of our own recording can
 * take as long as the meeting did, and a run that ends here goes on from its saved clips when somebody starts it again.
 */
const RUN_DEADLINE_MS = 6 * 60 * 60_000;
/** To look for meetings that a changed voice reaches takes seconds. */
const PLAN_DEADLINE_MS = 10 * 60_000;
/** What a stopped run gets to stop its own workers before it is killed. */
const STOP_GRACE_MS = 5_000;

/** A library of the run may print to stdout too, so a line that is no JSON is no failure. */
function jsonOrText(line: string): unknown {
    try {
        return SafeJSON.parse(line, { strict: true });
    } catch {
        // lint-ok: the caller logs a line that is no event
        return line;
    }
}

export type ExecuteGuess = (options: {
    meeting: string;
    /** Who asked for the run, which decides what it may do (`runGuess`). */
    trigger: EngineJobTrigger;
    /** A Meetings window may show an open question of the meeting now. */
    windowOpen: boolean;
    signal: AbortSignal;
    tell: (event: GuessEvent) => void;
}) => Promise<GuessResult>;

export type ExecuteVoicePlan = (options: { signal: AbortSignal }) => Promise<VoicePlan>;

/** Looks for the meetings that the open round of changed voices reaches, in its own process like a run. */
export const executeVoicePlan: ExecuteVoicePlan = async ({ signal }) => {
    const worker = fileURLToPath(new URL("./voice-plan-worker.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, worker], {
        env: env.getProcessEnv(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: PLAN_DEADLINE_MS,
        killSignal: "SIGKILL",
        signal,
    });
    const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    signal.throwIfAborted();
    const plan = voicePlanSchema.safeParse(jsonOrText(stdout.trimEnd().split("\n").at(-1) ?? ""));

    if (code !== 0 || !plan.success) {
        log.warn({ code, stderr: stderr.slice(-1500) }, "the look for meetings of a changed voice gave no plan");
        throw new Error(`The look for other meetings ended without a plan (exit ${code ?? "by a signal"}).`);
    }

    return plan.data;
};

/**
 * Runs the engine in its own process: the planning is seconds of JavaScript that would stop the service from
 * answering, and a kill frees every buffer. `worker.ts` sets its own priority.
 * It answers after the process is gone, so nothing heavy runs on when a recording took its place.
 */
export const executeGuess: ExecuteGuess = async ({ meeting, trigger, windowOpen, signal, tell }) => {
    signal.throwIfAborted();
    const { guessEventSchema, WINDOW_OPEN } = await import("./guess");
    const worker = fileURLToPath(new URL("./worker.ts", import.meta.url));
    const args = [meeting, trigger, ...(windowOpen ? [WINDOW_OPEN] : [])];
    const child = Bun.spawn([process.execPath, worker, ...args], {
        env: env.getProcessEnv(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: RUN_DEADLINE_MS,
        killSignal: "SIGKILL",
    });
    log.info({ meeting, pid: child.pid }, "engine run started in its own process");
    let kill: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
        void child.stdin.end();
        kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
    };
    signal.addEventListener("abort", stop, { once: true });

    if (signal.aborted) {
        stop();
    }

    let result: GuessResult | undefined;
    let failure: string | undefined;
    const events = async () => {
        for await (const line of splitLines(child.stdout)) {
            const event = guessEventSchema.safeParse(jsonOrText(line));

            if (!event.success) {
                log.debug({ line: line.slice(0, 200) }, "engine run printed something that is no event");
            } else if (event.data.kind === "result") {
                result = event.data.result;
            } else if (event.data.kind === "error") {
                failure = event.data.text;
            } else {
                tell(event.data);
            }
        }
    };

    try {
        const [, stderr, code] = await Promise.all([events(), new Response(child.stderr).text(), child.exited]);
        signal.throwIfAborted();

        if (result) {
            return result;
        }

        log.warn({ meeting, code, stderr: stderr.slice(-1500), failure }, "engine run gave no result");
        throw new Error(failure ?? `The engine's process ended without a result (exit ${code ?? "by a signal"}).`);
    } finally {
        clearTimeout(kill);
        signal.removeEventListener("abort", stop);
        child.kill("SIGKILL");
    }
};
