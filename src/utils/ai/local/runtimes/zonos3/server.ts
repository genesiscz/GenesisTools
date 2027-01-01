import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { findFreePort } from "@genesiscz/utils/net/free-port";
import { mayStartChild, noteChild } from "@genesiscz/utils/process/child-scope";

/**
 * The voice program as a server of our own process: this Mac only, a free port, a random token, ended after two quiet
 * minutes and with the process. It is never a daemon.
 */

const IDLE_MS = 2 * 60_000;
const START_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 5 * 60_000;

/**
 * Runs the server and ends it when the pipe to this process closes, which also happens when this process is killed with
 * no chance to clean up. A shell that only waits costs nothing and polls nothing. Nothing is ever written to the pipe, so
 * the `read` ends only when it closes.
 */
const WATCHED = [
    '"$@" &',
    "child=$!",
    "exec 3<&0",
    '( read -r _ <&3; kill "$child" 2>/dev/null',
    '  for i in 1 2 3 4 5; do kill -0 "$child" 2>/dev/null || exit 0; sleep 1; done',
    '  kill -9 "$child" 2>/dev/null ) &',
    "watcher=$!",
    'wait "$child"',
    "code=$?",
    // A server that ended by itself needs no watcher, and its number may soon belong to another program.
    'kill "$watcher" 2>/dev/null',
    'exit "$code"',
].join("\n");

export interface Zonos3ServerOptions {
    /** The program, without its arguments. */
    command: string[];
    /** The backbone model. */
    model: string;
    /** The file that turns its codes into sound. Only this one is loaded, also when the other one lies beside it. */
    decoder: string;
    /** The file that follows the cues of a text. Null: it is not here, and the program takes no controls. */
    steer: string | null;
    cwd: string;
    log: string;
    idleMs?: number;
    startTimeoutMs?: number;
}

export interface Zonos3Server {
    /** A WAV file. */
    generate(body: Record<string, unknown>): Promise<Uint8Array>;
    /** Starts the program and loads the model, for a sentence that comes soon. */
    warm(): void;
    /** Null when nothing runs. */
    address(): { url: string; token: string; pid: number } | null;
    stop(): Promise<void>;
}

interface Running {
    url: string;
    token: string;
    proc: ReturnType<typeof spawnWatched>;
}

function spawnWatched({ command, cwd, log, token }: { command: string[]; cwd: string; log: number; token: string }) {
    return Bun.spawn(["/bin/sh", "-c", WATCHED, "sh", ...command], {
        cwd,
        stdin: "pipe",
        stdout: log,
        stderr: log,
        env: { ...env.getProcessEnv(), ZONOS3_ACCESS_TOKEN: token },
    });
}

export function createZonos3Server(options: Zonos3ServerOptions): Zonos3Server {
    const idleMs = options.idleMs ?? IDLE_MS;
    let starting: Promise<Running> | null = null;
    let running: Running | null = null;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let busy = 0;

    const logTail = (): string => {
        try {
            return readFileSync(options.log, "utf8").trim().slice(-400);
        } catch (error) {
            logger.debug({ error }, "[zonos3] the log of the server cannot be read");
            return "";
        }
    };

    const end = async (server: Running): Promise<void> => {
        server.proc.ref();
        server.proc.stdin.end();
        await server.proc.exited;
    };

    const stop = async (): Promise<void> => {
        clearTimeout(idle);
        const server = running ?? (await starting?.catch(() => null)) ?? null;
        running = null;
        starting = null;

        if (server) {
            await end(server);
        }
    };

    const start = async (): Promise<Running> => {
        mayStartChild();
        const port = await findFreePort();
        const token = randomBytes(32).toString("hex");
        const url = `http://127.0.0.1:${port}`;
        const log = openSync(options.log, "w", 0o600);
        // Without a folder of voices it looks for those of other people beside the folder where it runs.
        const place = ["--host", "127.0.0.1", "--port", String(port), "--tts-default-voices-dir", ""];
        const steer = options.steer ? ["--steer", options.steer] : [];
        const command = [...options.command, options.model, "--zac", options.decoder, ...steer, ...place];
        const proc = spawnWatched({ command, cwd: options.cwd, log, token });
        closeSync(log);
        noteChild(proc.pid);
        const server: Running = { url, token, proc };
        const limit = Date.now() + (options.startTimeoutMs ?? START_TIMEOUT_MS);

        while (true) {
            if (proc.exitCode !== null || proc.signalCode !== null) {
                await end(server);
                throw new Error(`The voice program ZONOS3 ended while it started: ${logTail()}`);
            }

            try {
                const health = await fetch(`${url}/v2/health`, {
                    headers: { Authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(2_000),
                });

                if (health.ok) {
                    break;
                }
            } catch (error) {
                logger.debug({ error }, "[zonos3] the server does not answer yet");
            }

            if (Date.now() > limit) {
                await end(server);
                throw new Error(`The voice program ZONOS3 did not answer in time: ${logTail()}`);
            }

            await Bun.sleep(100);
        }

        // So a command that has spoken its last sentence can end; the pipe then ends the server.
        proc.unref();
        void proc.exited.then(() => {
            if (running === server) {
                running = null;
                starting = null;
            }
        });
        running = server;
        return server;
    };

    const ready = (): Promise<Running> => {
        starting ??= start().catch((error) => {
            starting = null;
            throw error;
        });
        return starting;
    };

    /** While one of these runs the server stays, and after the last one it stays for the quiet time. */
    const using = async <T>(work: (server: Running) => Promise<T>): Promise<T> => {
        clearTimeout(idle);
        busy++;

        try {
            return await work(await ready());
        } finally {
            busy--;

            if (busy === 0) {
                idle = setTimeout(() => void stop(), idleMs);
                idle.unref();
            }
        }
    };

    return {
        address: () => (running ? { url: running.url, token: running.token, pid: running.proc.pid } : null),
        stop,
        // The sentence that comes next says why the program did not start. When none comes, only the log does.
        warm: () =>
            void using(async () => undefined).catch((error) =>
                logger.debug({ error }, "[zonos3] the program did not start ahead of its first sentence")
            ),
        generate: (body) =>
            using(async (server) => {
                const response = await fetch(`${server.url}/v2/generate`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
                    body: SafeJSON.stringify(body),
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                });

                if (!response.ok) {
                    const text = (await response.text()).slice(0, 300);
                    throw new Error(`The voice program ZONOS3 refused the sentence (${response.status}): ${text}`);
                }

                return new Uint8Array(await response.arrayBuffer());
            }),
    };
}
