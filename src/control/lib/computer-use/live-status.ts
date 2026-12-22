import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import {
    type ControlStatusStay,
    DEFAULT_CONTROL_STATUS,
    DEFAULT_CONTROL_STATUS_STAY,
    loadJevSettings,
} from "@genesiscz/utils/ai/evaluation/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { ensureBinaryAsync } from "../runner";
import type { DriveProgress } from "./live-contract";

const log = logger.child({ component: "control:status" });

export const STOPPED_ON_SCREEN = "You stopped this run.";

/** A shorter run is over before a person can read about it. */
const QUIET_MS = 700;
const STAY_MS: Record<ControlStatusStay, { ok: number; failed: number }> = {
    short: { ok: 1500, failed: 4000 },
    long: { ok: 5000, failed: 15_000 },
};

export interface StatusLine {
    title: string;
    detail: string;
    mark: "busy" | "wait" | "ok" | "failed";
    /** On the last line: how long it stays. */
    lingerMs?: number;
}

/** The window. It ends by itself after its last line, so nobody waits for it. */
export interface StatusScreen {
    /** After the last line. */
    stay: ControlStatusStay;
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
                    const stay = STAY_MS[screen?.stay ?? DEFAULT_CONTROL_STATUS_STAY];
                    show(
                        ok
                            ? { title: text || "Done", detail: goal, mark: "ok", lingerMs: stay.ok }
                            : { title: text || "Not done", detail: goal, mark: "failed", lingerMs: stay.failed }
                    );
                    screen?.close();
                },
            };
        },
    };
}

export function statusScreen(
    child: ChildProcessWithoutNullStreams,
    stop: () => void,
    stay = DEFAULT_CONTROL_STATUS_STAY
): StatusScreen {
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
        stay,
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
    const { status: place = DEFAULT_CONTROL_STATUS, statusStay } = (await loadJevSettings()).control ?? {};
    if (place === "off") {
        return undefined;
    }
    const binary = await ensureBinaryAsync({ trigger: "live-status" });
    return statusScreen(
        spawn(binary, ["live-status", "--place", place], { stdio: "pipe", detached: true }),
        stop,
        statusStay
    );
});
