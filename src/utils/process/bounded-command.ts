import { spawn } from "node:child_process";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { argvWithChildDeadline } from "./child-deadline";
import { loadSignal, mayStartChild, noteChild } from "./child-scope";
import { killProcessGroup } from "./killWithEscalation";

/** Our deadline plus the TERM to KILL escalation, with room for a busy event loop. */
const WATCHDOG_MARGIN_MS = 1000;

export interface BoundedCommandResult {
    status: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    error?: Error & { code?: string };
}

interface GenericSpawnOptions {
    stdio: ["ignore", "pipe", "pipe"];
    detached: true;
    cwd?: string;
    env?: Record<string, string | undefined>;
}

/** Expo narrows global ProcessEnv, while Node spawn accepts this generic runtime environment map. */
function spawnWithEnvironment(input: {
    command: string;
    args: string[];
    options: GenericSpawnOptions;
}): ReturnType<typeof spawn> {
    return Reflect.apply(spawn, undefined, [input.command, input.args, input.options]);
}

export async function boundedCommand(options: {
    command: string[];
    timeoutMs: number;
    signal?: AbortSignal;
    maxBufferBytes?: number;
    /** Stream all output to callbacks while retaining only a small diagnostic tail. */
    streamOnly?: boolean;
    cwd?: string;
    environment?: Record<string, string | undefined>;
    onStdout?: (chunk: Uint8Array) => unknown;
    onStderr?: (chunk: Uint8Array) => unknown;
}): Promise<BoundedCommandResult> {
    mayStartChild();
    const signal = loadSignal(options.signal);
    signal?.throwIfAborted();
    const timeoutMs = Math.floor(options.timeoutMs);
    const maxBufferBytes = options.maxBufferBytes ?? 4 * 1024 * 1024;
    if (
        !options.command.length ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 2147483647 ||
        !Number.isSafeInteger(maxBufferBytes) ||
        maxBufferBytes < 1 ||
        maxBufferBytes > 64 * 1024 * 1024
    ) {
        throw new Error("Invalid bounded command, deadline or output budget.");
    }
    return new Promise((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
            // The watchdog is the backstop for a parent that died. Firing with our own deadline, it won
            // whenever this event loop ran late: it SIGKILLs only its direct child and exits 124, so the
            // caller saw a plain exit instead of ETIMEDOUT and the rest of the group was never signalled.
            const command = argvWithChildDeadline(options.command, timeoutMs + WATCHDOG_MARGIN_MS);
            child = spawnWithEnvironment({
                command: command[0],
                args: command.slice(1),
                options: {
                    stdio: ["ignore", "pipe", "pipe"],
                    detached: true,
                    cwd: options.cwd,
                    env: options.environment ?? env.getProcessEnv(),
                },
            });
        } catch (error) {
            resolve({
                status: null,
                signal: null,
                stdout: "",
                stderr: "",
                error: error instanceof Error ? error : new Error("Spawn failed."),
            });
            return;
        }
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let failure: BoundedCommandResult["error"];
        let settled = false;
        let pendingConsumers = 0;
        let closing = false;
        let stdoutConsumer = Promise.resolve();
        let stderrConsumer = Promise.resolve();
        let stdoutPending = 0;
        let stderrPending = 0;
        let escalation: ReturnType<typeof setTimeout> | undefined;
        let reap: ReturnType<typeof setTimeout> | undefined;
        const kill = (signal: NodeJS.Signals) => {
            if (killProcessGroup(child, signal, "Owned command") || settled || !child.pid) {
                return;
            }

            // The leader (the deadline watchdog) can die on SIGTERM while a descendant that ignores
            // it keeps our pipes open. Until "close" fires a group member still holds them, so the
            // group id cannot have been handed to anyone else: keep escalating to the group.
            try {
                // pid-verified: our detached group, alive because its members still hold our open pipes.
                process.kill(-child.pid, signal);
            } catch (error) {
                logger.debug({ error, pid: child.pid, signal }, "Owned command group already ended");
            }
        };
        const finish = () => {
            closing = true;

            if (pendingConsumers > 0 && !failure) {
                return;
            }
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(deadline);
            clearTimeout(escalation);
            clearTimeout(reap);
            signal?.removeEventListener("abort", cancel);
            resolve({
                status: child.exitCode,
                signal: child.signalCode,
                stdout: Buffer.concat(stdout).toString("utf8"),
                stderr: Buffer.concat(stderr).toString("utf8"),
                error: failure,
            });
        };
        const stop = (error: Error & { code?: string }) => {
            if (failure || settled) {
                return;
            }
            failure = error;
            kill("SIGTERM");
            escalation = setTimeout(() => {
                kill("SIGKILL");
                reap = setTimeout(() => {
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                    finish();
                }, 500);
            }, 100);
        };
        const cancel = () =>
            stop(
                Object.assign(new Error("Command cancelled; any in-flight mutation has unknown outcome."), {
                    code: "ABORT_ERR",
                })
            );
        const deadline = setTimeout(
            () => stop(Object.assign(new Error("Command deadline reached."), { code: "ETIMEDOUT" })),
            timeoutMs
        );
        child.stdout?.on("data", (value: Buffer) => {
            if (failure || settled) {
                return;
            }
            if (options.streamOnly) {
                stdout.splice(0, stdout.length, Buffer.from(Buffer.concat([...stdout, value]).subarray(-16_384)));
                child.stdout?.pause();
                pendingConsumers++;
                stdoutPending++;
                stdoutConsumer = stdoutConsumer
                    .then(() => (!failure && !settled ? options.onStdout?.(value) : undefined))
                    .then(
                        () => {
                            pendingConsumers--;
                            stdoutPending--;
                            if (!failure && !settled && stdoutPending === 0) {
                                child.stdout?.resume();
                            }
                            if (closing) {
                                finish();
                            }
                        },
                        (error: unknown) => {
                            pendingConsumers--;
                            stop(error instanceof Error ? error : new Error("Command output callback failed."));
                            if (closing) {
                                finish();
                            }
                        }
                    );
                return;
            }

            stdoutBytes += value.byteLength;
            if (stdoutBytes > maxBufferBytes) {
                stop(Object.assign(new Error("Command stdout exceeded its byte budget."), { code: "ENOBUFS" }));
                return;
            }
            stdout.push(value);
            try {
                options.onStdout?.(value);
            } catch (error) {
                stop(error instanceof Error ? error : new Error("Command stdout callback failed."));
            }
        });
        child.stderr?.on("data", (value: Buffer) => {
            if (failure || settled) {
                return;
            }
            if (options.streamOnly) {
                stderr.splice(0, stderr.length, Buffer.from(Buffer.concat([...stderr, value]).subarray(-16_384)));
                child.stderr?.pause();
                pendingConsumers++;
                stderrPending++;
                stderrConsumer = stderrConsumer
                    .then(() => (!failure && !settled ? options.onStderr?.(value) : undefined))
                    .then(
                        () => {
                            pendingConsumers--;
                            stderrPending--;
                            if (!failure && !settled && stderrPending === 0) {
                                child.stderr?.resume();
                            }
                            if (closing) {
                                finish();
                            }
                        },
                        (error: unknown) => {
                            pendingConsumers--;
                            stop(error instanceof Error ? error : new Error("Command output callback failed."));
                            if (closing) {
                                finish();
                            }
                        }
                    );
                return;
            }

            stderrBytes += value.byteLength;
            if (stderrBytes > maxBufferBytes) {
                stop(Object.assign(new Error("Command stderr exceeded its byte budget."), { code: "ENOBUFS" }));
                return;
            }
            stderr.push(value);
            try {
                options.onStderr?.(value);
            } catch (error) {
                stop(error instanceof Error ? error : new Error("Command stderr callback failed."));
            }
        });
        child.stdout?.once("error", stop);
        child.stderr?.once("error", stop);
        child.once("error", stop);
        child.once("close", () => {
            if (failure && !settled && child.pid) {
                // A member that ignored SIGTERM and let go of our pipes is still running: "close" only
                // says the pipe holders are gone, and it cleared the escalation that would have killed it.
                // A group id is not reused while any member, a zombie included, still exists.
                try {
                    // pid-verified: our detached group, signalled in the same tick its last pipe closed.
                    process.kill(-child.pid, "SIGKILL");
                } catch (error) {
                    logger.debug({ error, pid: child.pid }, "Owned command group already ended");
                }
            }

            finish();
        });
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) {
            cancel();
        }

        // Last, so that the child has its deadline and its listeners when the scope's listener throws. It is ended
        // and reaped before the caller hears of it: an answer "not started" for a running child gets it started twice.
        try {
            noteChild(child.pid);
        } catch (error) {
            stop(error instanceof Error ? error : new Error("Command start callback failed."));
        }
    });
}
