import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { DEFAULT_CONTROL_STATUS, loadJevSettings } from "@genesiscz/utils/ai/evaluation/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { ensureBinaryAsync } from "../runner";
import type { DriveProgress } from "./live-contract";

const log = logger.child({ component: "control:status" });

export const STOPPED_ON_SCREEN = "You stopped this run.";

/** A shorter run is over before a person can read about it. */
const QUIET_MS = 700;
const DONE_MS = 1500;
const FAILED_MS = 4000;

export interface StatusLine {
    title: string;
    detail: string;
    mark: "busy" | "wait" | "ok" | "failed";
    /** On the last line: how long it stays. */
    lingerMs?: number;
}

/** The window. It ends by itself after its last line, so nobody waits for it. */
export interface StatusScreen {
    write(line: StatusLine): void;
    close(): void;
}

export interface RunStatus {
    /** Aborts when the user presses Stop. */
    stopped: AbortSignal;
    progress(progress: DriveProgress): void;
    end(result: { ok: boolean; text?: string }): void;
}

export interface StatusAdapter {
    /** `cleared`: nothing shows for a plan that may still be dropped. */
    begin(goal: string, cleared?: Promise<unknown>): RunStatus;
}

const waits: Record<Extract<DriveProgress, { kind: "wait" }>["for"], Pick<StatusLine, "title" | "mark">> = {
    model: { title: "Thinking", mark: "busy" },
    yes: { title: "Waiting for your answer", mark: "wait" },
    user: { title: "Paused while you work in this window", mark: "wait" },
};

/** Opens the window, or gives nothing when the user turned it off. */
export type OpenStatus = (stop: () => void) => Promise<StatusScreen | undefined>;

export function createStatus(open: OpenStatus, quietMs = QUIET_MS): StatusAdapter {
    return {
        begin(goal, cleared) {
            const stop = new AbortController();
            let screen: StatusScreen | undefined;
            let over = false;
            let line: StatusLine = { title: "Thinking", detail: goal, mark: "busy" };
            let timer: NodeJS.Timeout | undefined;

            function show(next: StatusLine) {
                line = next;
                screen?.write(line);
            }

            async function appear() {
                const opened = await open(() => stop.abort(new Error(STOPPED_ON_SCREEN)));
                if (over) {
                    opened?.close();
                    return;
                }
                screen = opened;
                screen?.write(line);
            }

            void Promise.resolve(cleared).then(
                () => {
                    if (!over) {
                        timer = setTimeout(() => {
                            appear().catch((error: unknown) => log.debug({ error }, "the status window did not open"));
                        }, quietMs);
                        timer.unref();
                    }
                },
                () => {}
            );
            return {
                stopped: stop.signal,
                progress(progress) {
                    if (progress.kind === "step") {
                        show({ title: progress.step, detail: goal, mark: "busy" });
                    } else if (progress.kind === "queue") {
                        const [next] = progress.steps;
                        show({ ...line, detail: next ? `Next: ${next}` : goal });
                    } else {
                        show({ detail: goal, ...waits[progress.for] });
                    }
                },
                end({ ok, text }) {
                    over = true;
                    clearTimeout(timer);
                    show(
                        ok
                            ? { title: text || "Done", detail: goal, mark: "ok", lingerMs: DONE_MS }
                            : { title: text || "Not done", detail: goal, mark: "failed", lingerMs: FAILED_MS }
                    );
                    screen?.close();
                },
            };
        },
    };
}

export function statusScreen(child: ChildProcessWithoutNullStreams, stop: () => void): StatusScreen {
    const gone = (error: Error) => log.debug({ error }, "the status window is gone");
    child.on("error", gone);
    child.stdin.on("error", gone);
    child.stderr.on("data", (chunk) => log.debug({ stderr: String(chunk).slice(0, 2000) }, "status window"));
    child.stdout.on("data", (chunk) => {
        if (String(chunk).includes('"stop"')) {
            stop();
        }
    });
    return {
        write(line) {
            if (child.stdin.writable) {
                child.stdin.write(`${SafeJSON.stringify(line, { strict: true })}\n`);
            }
        },
        close() {
            child.stdin.end();
            child.stdout.destroy();
            child.stderr.destroy();
            // The last line stays on the screen for a moment, and the caller may end before that.
            child.unref();
        },
    };
}

/** The window of `ax-tool live-status`, where the setting `control.status` puts it. */
export const nativeStatus: StatusAdapter = createStatus(async (stop) => {
    const place = (await loadJevSettings()).control?.status ?? DEFAULT_CONTROL_STATUS;
    if (place === "off") {
        return undefined;
    }
    const binary = await ensureBinaryAsync({ trigger: "live-status" });
    return statusScreen(spawn(binary, ["live-status", "--place", place], { stdio: "pipe", detached: true }), stop);
});
