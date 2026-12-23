import { spawn } from "node:child_process";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { untilAborted } from "../until-aborted";
import { killProcessGroup } from "./killWithEscalation";

export interface JsonLineRequest {
    input: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
    /**
     * Sent when `signal` aborts, in place of ending the child. Only for work without side effects: the child must still
     * answer the abandoned request with exactly one line, and that line is dropped.
     */
    cancelInput?: Record<string, unknown>;
}

export interface JsonLineTransport {
    request(options: JsonLineRequest): Promise<unknown>;
    close(): void;
    /** Resolves when the child process is gone, which is some time after `close`. */
    readonly ended?: Promise<void>;
}

export interface JsonLineOptions {
    command: string[];
    /** Characters. A longer answer ends the child, so that one that never stops cannot fill the memory. */
    maxAnswer?: number;
}

/** One outstanding request; cancellation terminates the owned process group rather than replaying input. */
export class JsonLineProcess implements JsonLineTransport {
    private readonly child;
    private readonly maxAnswer: number;
    readonly ended: Promise<void>;
    private pending?: { resolve(value: unknown): void; reject(error: Error): void };
    private abandoned?: Promise<void>;
    private closed = false;
    constructor(options: JsonLineOptions) {
        if (!options.command.length) {
            throw new Error("A child command is required.");
        }
        this.maxAnswer = options.maxAnswer ?? 1_000_000;
        this.child = spawn(options.command[0], options.command.slice(1), {
            stdio: "pipe",
            detached: true,
            env: env.getProcessEnv(),
        });
        this.ended = new Promise((resolve) => {
            this.child.once("exit", () => resolve());
            this.child.once("error", () => resolve());
        });
        this.child.on("error", (error) => this.stop(error));
        this.child.stdin.on("error", (error) => this.stop(error));
        this.child.stderr.on("data", (chunk) =>
            logger.debug({ stderr: String(chunk).slice(0, 2000) }, "JSON-line child stderr")
        );
        void this.read();
    }
    private stop(error: Error) {
        this.pending?.reject(error);
        this.pending = undefined;
        if (!this.closed) {
            killProcessGroup(this.child, "SIGTERM", "JSON-line child");
        }
        this.closed = true;
    }
    private async read() {
        const decoder = new TextDecoder();
        let buffer = "";
        try {
            for await (const chunk of this.child.stdout) {
                buffer += decoder.decode(chunk, { stream: true });
                let newline = buffer.indexOf("\n");
                while (newline >= 0) {
                    const line = buffer.slice(0, newline);
                    buffer = buffer.slice(newline + 1);
                    // A whole line can arrive in one chunk, so the check on the rest alone would let it through.
                    if (line.length > this.maxAnswer) {
                        throw new Error(`The child sent an answer of more than ${this.maxAnswer} characters.`);
                    }
                    if (line.trim()) {
                        const value: unknown = SafeJSON.parse(line, { strict: true });
                        this.pending?.resolve(value);
                        this.pending = undefined;
                    }
                    newline = buffer.indexOf("\n");
                }
                if (buffer.length > this.maxAnswer) {
                    throw new Error(`The child sent an answer of more than ${this.maxAnswer} characters.`);
                }
            }
            this.stop(new Error("Child ended; any in-flight action has unknown outcome. No retry."));
        } catch (error) {
            this.stop(error instanceof Error ? error : new Error("JSON-line stream failed."));
        }
    }
    get pid() {
        return this.child.pid;
    }

    /** The caller gave up on a request the child is still working on. Its late answer must not reach the next request. */
    private abandon(input: Record<string, unknown>, reason: Error, timeoutMs: number) {
        const pending = this.pending;
        if (!pending) {
            return;
        }

        this.abandoned = new Promise((resolve) => {
            // Its own deadline: with no next request nothing else would end a child that never answers.
            const late = setTimeout(
                () => this.stop(new Error("Child did not give up a cancelled request in time.")),
                timeoutMs
            );
            const drop = () => {
                clearTimeout(late);
                resolve();
            };
            this.pending = { resolve: drop, reject: drop };
        });
        this.child.stdin.write(`${SafeJSON.stringify(input)}\n`);
        pending.reject(reason);
    }

    async request(options: JsonLineRequest) {
        options.signal?.throwIfAborted();
        const started = performance.now();
        let timeoutMs = options.timeoutMs ?? 30000;
        if (this.abandoned) {
            const drained = this.abandoned;
            const late = setTimeout(
                () => this.stop(new Error("Child did not give up a cancelled request in time.")),
                timeoutMs
            );
            try {
                await untilAborted(drained, options.signal);
            } finally {
                clearTimeout(late);
            }
            // Only an answered drain is forgotten: after an abort the late answer is still to come.
            this.abandoned = undefined;
            options.signal?.throwIfAborted();
            timeoutMs = Math.max(1, Math.floor(timeoutMs - (performance.now() - started)));
        }

        if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 || this.closed || this.pending) {
            throw new Error("Invalid deadline, closed transport or concurrent request.");
        }
        const payload = `${SafeJSON.stringify(options.input)}\n`;
        if (Buffer.byteLength(payload) > 65536) {
            throw new Error("JSON-line request exceeds 64 KB.");
        }
        const cancel = () => {
            if (options.cancelInput) {
                this.abandon(options.cancelInput, new Error("Request cancelled."), timeoutMs);
                return;
            }

            this.stop(new Error("Child cancelled; any in-flight action has unknown outcome. No retry."));
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const response = new Promise<unknown>((resolve, reject) => {
                this.pending = { resolve, reject };
                timer = setTimeout(
                    () => this.stop(new Error("Child deadline reached; action outcome unknown. No retry.")),
                    timeoutMs
                );
                this.child.stdin.write(payload, (error) => {
                    if (error) {
                        this.stop(error);
                    }
                });
            });
            options.signal?.addEventListener("abort", cancel, { once: true });
            return await response;
        } finally {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", cancel);
        }
    }
    close() {
        if (this.pending) {
            this.stop(new Error("Session closed; action outcome unknown. No retry."));
            return;
        }
        this.child.stdin.end();
        const timer = setTimeout(() => this.stop(new Error("Child did not exit after EOF.")), 1000);
        timer.unref();
        this.child.once("exit", () => clearTimeout(timer));
    }
}
