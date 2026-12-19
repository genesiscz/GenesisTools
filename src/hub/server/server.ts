import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { newestLoadedModuleMtime } from "@genesiscz/utils/bun/loaded-modules";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { physFootprintBytes } from "@genesiscz/utils/process/footprint";
import { releaseMemory } from "@genesiscz/utils/process/release-memory";
import { profiler } from "@genesiscz/utils/profile";
import { nativeRootsKey } from "@genesiscz/utils/providers/session-paths";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { withTraceId } from "@genesiscz/utils/trace";
import { type Door, DoorUnsupported, doorlessPrefix } from "./doors/types";
import { type CallResult, type EndReason, type HubServerHealth, LineBuffer, parseRequest } from "./protocol";

const log = logger.child({ component: "hub-server" });
const prof = profiler.scope("hub-server");
/** Unsent bytes one connection may queue before it is closed as too slow. */
const MAX_PENDING_WRITE_BYTES = 16 * 1024 * 1024;
/** How long a start waits for another start to finish binding the socket. */
const START_LOCK_MS = 10_000;

export interface HubServerOptions {
    socketPath: string;
    doors: readonly Door[];
    /** Drain and exit above this physical footprint (RSS where the platform has none; see utils/process/footprint). */
    maxFootprintBytes: number;
    /** Exit after this long with no connection. 0 = never. */
    idleMs: number;
    /** How often to check memory and the code stamp. */
    checkEveryMs: number;
    /** The default call deadline when a request names none. */
    callTimeoutMs: number;
    /** Repo source root: a loaded module under it that changed after start means "restart". */
    sourceRoot?: string;
    /** Called once, after the drain, with the reason. The CLI exits the process here. */
    onStopped?: (reason: string) => void;
    /** This server's provider roots (`nativeRootsKey()` at start by default); a call naming other roots is refused. */
    rootsKey?: string;
}

export interface HubServerHandle {
    health(): HubServerHealth;
    /** Stop accepting, end subscriptions with `reason`, wait for calls (10 s at most), close. */
    drain(reason: string): Promise<void>;
}

interface Connection {
    socket: Socket;
    subscriptions: Map<number, AbortController>;
    /** In-flight calls, so a client's cancel stops the door's work too. */
    calls: Map<number, AbortController>;
}

const DRAIN_DEADLINE_MS = 10_000;

/** What macOS charges this process; RSS overstates a bun process by the pages it already gave back. */
function footprintBytes(): number {
    return physFootprintBytes() ?? process.memoryUsage.rss();
}

/**
 * How often the memory check also logs the process's memory, so a growth curve exists for a later look. The
 * `[profile:cli] hub serve` exit line carries only the PEAK RSS (`maxRSS`), which counts pages the allocator already
 * gave back and every shared library page: 1.3 to 1.7 GB there on 2026-11-02 was a 550 to 650 MB footprint.
 */
const MEMORY_LOG_EVERY_MS = 10 * 60_000;

/** RSS now and at its peak, and the JS heap, for the memory log lines (bytes). */
function memoryFields(): { rss: number; peakRss: number; heapUsed: number; external: number } {
    const usage = process.memoryUsage();
    return {
        rss: usage.rss,
        // `maxRSS` is in KB.
        peakRss: process.resourceUsage().maxRSS * 1024,
        heapUsed: usage.heapUsed,
        external: usage.external,
    };
}
const CRASH_LIMIT = 5;
const CRASH_WINDOW_MS = 10 * 60_000;

/** True when another server answers on the socket within a second. */
export async function socketAnswers(socketPath: string, deadlineMs = 1000): Promise<boolean> {
    if (!existsSync(socketPath)) {
        return false;
    }

    return new Promise((resolve) => {
        const socket = createConnection(socketPath);
        const timer = setTimeout(() => {
            socket.destroy();
            resolve(false);
        }, deadlineMs);
        socket.once("connect", () => {
            clearTimeout(timer);
            socket.end();
            resolve(true);
        });
        socket.once("error", () => {
            clearTimeout(timer);
            resolve(false);
        });
    });
}

export { newestLoadedModuleMtime };

/**
 * The resident hub server: line-delimited JSON over a unix socket (src/hub/server/protocol.ts).
 * Returns null when another server already answers on the socket.
 *
 * Probe, stale-socket removal and listen run under one lock file beside the socket: two starts at
 * once would otherwise both see no server, and the second would unlink the first one's live socket.
 */
export async function startHubServer(options: HubServerOptions): Promise<HubServerHandle | null> {
    const dir = dirname(options.socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return withFileLock(`${options.socketPath}.lock`, () => startHubServerOwned(options), START_LOCK_MS);
}

async function startHubServerOwned(options: HubServerOptions): Promise<HubServerHandle | null> {
    if (await socketAnswers(options.socketPath)) {
        log.info({ socket: options.socketPath }, "hub server already running; not starting a second one");
        return null;
    }

    if (existsSync(options.socketPath)) {
        // Nothing answered: a socket file left by a server that died.
        unlinkSync(options.socketPath);
    }

    const startedAt = Date.now();
    const connections = new Set<Connection>();
    const inFlight = new Set<Promise<unknown>>();
    const crashes: number[] = [];
    let calls = 0;
    let errors = 0;
    let draining: Promise<void> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const rootsKey = options.rootsKey ?? nativeRootsKey();
    const callDoors = options.doors.filter((door) => door.kind === "call");
    const streamDoors = options.doors.filter((door) => door.kind === "stream");
    // `noDoor`: the prefix under which nothing has a door, so the client skips the server for it from now on and a
    // door-less call never waits behind a busy door for this answer (src/macos/GenesisKit ToolsServerClient).
    const unsupported = (id: number, argv: readonly string[]): Record<string, unknown> => {
        const prefix = doorlessPrefix(argv, options.doors);
        return { id, ok: false, code: "unsupported", ...(prefix ? { noDoor: prefix } : {}) };
    };

    const send = (connection: Connection, message: Record<string, unknown>): void => {
        if (connection.socket.destroyed || !connection.socket.writable) {
            return;
        }

        connection.socket.write(`${SafeJSON.stringify(message, { strict: true })}\n`);

        // A client that stopped reading must not grow this process: past the bound only its connection ends.
        if (connection.socket.writableLength > MAX_PENDING_WRITE_BYTES) {
            log.warn(
                { pending: connection.socket.writableLength, subscriptions: connection.subscriptions.size },
                "hub server: a slow client fell too far behind; closing its connection"
            );
            connection.socket.destroy();
        }
    };

    const health = (): HubServerHealth => ({
        pid: process.pid,
        startedAt: new Date(startedAt).toISOString(),
        codeStamp: startedAt,
        rssBytes: process.memoryUsage.rss(),
        footprintBytes: footprintBytes(),
        connections: connections.size,
        subscriptions: [...connections].reduce((sum, connection) => sum + connection.subscriptions.size, 0),
        calls,
        errors,
        doors: options.doors.map((door) => door.name),
    });

    const armIdle = (): void => {
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
        }

        if (options.idleMs > 0 && connections.size === 0 && !draining) {
            idleTimer = setTimeout(() => {
                void drain("idle");
            }, options.idleMs);
        }
    };

    // A server going away answers every pending call "draining" now and stops its door, so the client runs its own
    // process at once instead of waiting up to DRAIN_DEADLINE_MS for an answer that never comes: when an install
    // ended the server, the hub's first calls waited 0.9 to 6.9 s before their processes (2026-10-27 03:46).
    const answerInFlight = (connection: Connection): void => {
        for (const [id, controller] of connection.calls) {
            connection.calls.delete(id);
            send(connection, { id, ok: false, code: "draining" });
            controller.abort();
        }
    };

    const track = <T>(promise: Promise<T>): Promise<T> => {
        inFlight.add(promise);
        promise.finally(() => inFlight.delete(promise)).catch(() => undefined);
        return promise;
    };

    const runCall = async (connection: Connection, id: number, argv: string[], timeoutMs?: number): Promise<void> => {
        for (const door of callDoors) {
            const parsed = door.match(argv);
            if (parsed === null) {
                continue;
            }

            calls++;
            const started = performance.now();
            const cpu = process.cpuUsage();
            const deadline = timeoutMs ?? options.callTimeoutMs;
            const controller = new AbortController();
            connection.calls.set(id, controller);
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timeout = new Promise<CallResult>((resolve) => {
                timer = setTimeout(() => {
                    // Resolved before the abort, so the race reports the deadline (124), never a client cancel.
                    resolve({ stdout: "", stderr: `hub server: ${door.name} exceeded ${deadline} ms\n`, exit: 124 });
                    controller.abort();
                }, deadline);
            });
            // A client cancel answers at once: the door stops at its next stage check, and nobody waits for it.
            const cancelled = new Promise<CallResult>((resolve) => {
                controller.signal.addEventListener(
                    "abort",
                    () => resolve({ stdout: "", stderr: `hub server: ${door.name} cancelled\n`, exit: 130 }),
                    { once: true }
                );
            });
            let result: CallResult;
            let fallback = false;
            try {
                result = await Promise.race([door.run(parsed, { signal: controller.signal }), timeout, cancelled]);
            } catch (error) {
                if (error instanceof DoorUnsupported) {
                    fallback = true;
                    result = { stdout: "", stderr: "", exit: 0 };
                } else {
                    errors++;
                    log.warn({ error, door: door.name }, "hub server door threw");
                    result = {
                        stdout: "",
                        stderr: `${error instanceof Error ? error.message : String(error)}\n`,
                        exit: 1,
                    };
                }
            } finally {
                clearTimeout(timer);
            }

            // A drain answers the call at once and takes it out (`answerInFlight`): its result has no reader then.
            const owed = connection.calls.get(id) === controller;
            if (owed) {
                connection.calls.delete(id);
            }

            const used = process.cpuUsage(cpu);
            const ms = Math.round(performance.now() - started);
            // The whole process's CPU over the call: calls that overlap count each other's work too.
            const cpuMs = Math.round((used.user + used.system) / 1000);
            prof.record(door.name, performance.now() - started, `exit=${result.exit} cpu=${cpuMs}ms`);
            log.debug(
                {
                    door: door.name,
                    ms,
                    cpuMs,
                    exit: result.exit,
                    bytes: result.stdout.length,
                    ...(result.exit !== 0 && { stderr: result.stderr.slice(-300) }),
                },
                "hub server call"
            );
            if (!owed) {
                return;
            }
            if (fallback) {
                send(connection, unsupported(id, argv));
                return;
            }

            send(connection, {
                id,
                ok: true,
                ...result,
                ms,
                cpuMs,
            });
            return;
        }

        send(connection, unsupported(id, argv));
    };

    const runStream = async (connection: Connection, id: number, argv: string[]): Promise<void> => {
        for (const door of streamDoors) {
            const parsed = door.match(argv);
            if (parsed === null) {
                continue;
            }

            if (connection.subscriptions.has(id)) {
                send(connection, { id, ok: false, code: "bad-request" });
                return;
            }

            const controller = new AbortController();
            connection.subscriptions.set(id, controller);
            // The client waits for this, not for a first line: a door may stay quiet for a while.
            send(connection, { id, accepted: true });
            let batch: string[] = [];
            const write = (line: string): void => {
                if (controller.signal.aborted) {
                    return;
                }

                batch.push(line);
                if (batch.length === 1) {
                    // Lines written in one synchronous burst (one envelope) leave as one message.
                    queueMicrotask(() => {
                        const lines = batch;
                        batch = [];
                        send(connection, { id, lines });
                    });
                }
            };
            log.debug({ door: door.name, id }, "hub server subscription started");
            let result: CallResult;
            try {
                result = await door.stream(parsed, { signal: controller.signal, write });
            } catch (error) {
                errors++;
                log.warn({ error, door: door.name }, "hub server stream door threw");
                result = { stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n`, exit: 1 };
            }

            connection.subscriptions.delete(id);
            const reason: EndReason = draining
                ? "restart"
                : controller.signal.aborted
                  ? "cancelled"
                  : result.exit === 0
                    ? "done"
                    : "error";
            send(connection, { id, end: true, exit: result.exit, stderr: result.stderr, reason });
            log.debug({ door: door.name, id, reason }, "hub server subscription ended");
            return;
        }

        send(connection, unsupported(id, argv));
    };

    const handleLine = (connection: Connection, line: string): void => {
        const request = parseRequest(line);
        if (!request) {
            send(connection, { id: null, ok: false, code: "bad-request" });
            return;
        }

        if (request.op === "health") {
            send(connection, { id: request.id, ok: true, health: health() });
            return;
        }

        if (request.op === "drain") {
            send(connection, { id: request.id, ok: true });
            void drain("asked");
            return;
        }

        if (request.op === "cancel") {
            connection.subscriptions.get(request.id)?.abort();
            connection.calls.get(request.id)?.abort();
            return;
        }

        if (draining) {
            send(connection, { id: request.id, ok: false, code: "draining" });
            return;
        }

        // The doors read transcripts under this process's roots; a caller with another CODEX_HOME (or Claude or
        // Grok home) would get another home's answer, so it does the work itself.
        if (
            (request.op === "call" || request.op === "subscribe") &&
            request.rootsKey !== undefined &&
            request.rootsKey !== rootsKey
        ) {
            send(connection, { id: request.id, ok: false, code: "other-roots" });
            return;
        }

        // The app's trace id scopes everything the door logs or profiles (utils/trace.ts).
        const work = withTraceId(request.traceId, () =>
            request.op === "call"
                ? runCall(connection, request.id, request.argv, request.timeoutMs)
                : runStream(connection, request.id, request.argv)
        );
        track(work).catch((error: unknown) => {
            errors++;
            log.warn({ error }, "hub server request failed outside its door");
        });
    };

    const server: Server = createServer((socket) => {
        const connection: Connection = { socket, subscriptions: new Map(), calls: new Map() };
        connections.add(connection);
        armIdle();
        const lines = new LineBuffer();
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
            const complete = lines.push(chunk);
            if (complete === null) {
                log.warn("hub server: request line over the limit; closing that connection");
                socket.destroy();
                return;
            }

            for (const line of complete) {
                handleLine(connection, line);
            }
        });
        const close = (): void => {
            for (const controller of connection.subscriptions.values()) {
                controller.abort();
            }

            connection.subscriptions.clear();
            connections.delete(connection);
            armIdle();
        };
        socket.on("close", close);
        socket.on("error", (error) => {
            log.debug({ error }, "hub server connection error");
        });
    });

    const previousUmask = process.umask(0o077);
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(options.socketPath, () => {
                server.off("error", reject);
                resolve();
            });
        });
    } finally {
        process.umask(previousUmask);
    }

    chmodSync(options.socketPath, 0o600);
    log.info({ socket: options.socketPath, pid: process.pid, doors: options.doors.length }, "hub server listening");

    let memoryLoggedAt = startedAt;
    /** The footprint that made the last check drop the caches; null while the server is under its cap. */
    let releasedAbove: number | null = null;
    const check = setInterval(() => {
        const footprint = footprintBytes();
        if (footprint <= options.maxFootprintBytes) {
            releasedAbove = null;
        } else if (releasedAbove === null) {
            // A restart drops the caches and the process; dropping only the caches keeps the server when they were
            // what crossed the cap (a Changes-pane ask of a big session), and the next ask rebuilds them either way.
            // The allocator hands the pages back over seconds (measured: 276 MB, 223 MB 1 s after, 176 MB 15 s
            // after), so the verdict waits for the next check.
            releasedAbove = footprint;
            const released = releaseMemory();
            Bun.gc(true);
            log.info(
                { footprint, released, max: options.maxFootprintBytes, ...memoryFields() },
                "hub server over its memory cap; dropped its caches, restarts if still over at the next check"
            );
        } else {
            log.warn(
                { footprint, releasedAbove, max: options.maxFootprintBytes, ...memoryFields() },
                "hub server over its memory cap; restarting"
            );
            void drain("memory");
            return;
        }

        if (Date.now() - memoryLoggedAt >= MEMORY_LOG_EVERY_MS) {
            memoryLoggedAt = Date.now();
            log.info({ footprint, calls, ...memoryFields() }, "hub server memory");
        }

        if (options.sourceRoot && newestLoadedModuleMtime(options.sourceRoot) > startedAt) {
            log.info("hub server code changed since start; restarting");
            void drain("code-changed");
        }
    }, options.checkEveryMs);

    const onCrash = (error: unknown): void => {
        errors++;
        const now = Date.now();
        crashes.push(now);
        while (crashes.length > 0 && crashes[0] < now - CRASH_WINDOW_MS) {
            crashes.shift();
        }

        log.error({ error, recent: crashes.length }, "hub server: uncaught error (the server keeps running)");
        if (crashes.length >= CRASH_LIMIT) {
            void drain("crashes");
        }
    };
    process.on("uncaughtException", onCrash);
    process.on("unhandledRejection", onCrash);

    const drain = (reason: string): Promise<void> => {
        if (draining) {
            return draining;
        }

        draining = (async () => {
            log.info({ reason, calls, errors }, "hub server draining");
            clearInterval(check);
            if (idleTimer) {
                clearTimeout(idleTimer);
            }

            const closed = new Promise<void>((resolve) => server.close(() => resolve()));
            for (const connection of connections) {
                for (const controller of connection.subscriptions.values()) {
                    controller.abort();
                }

                answerInFlight(connection);
            }

            let deadline: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
                Promise.allSettled([...inFlight]),
                new Promise<void>((resolve) => {
                    deadline = setTimeout(resolve, DRAIN_DEADLINE_MS);
                }),
            ]);
            clearTimeout(deadline);
            for (const connection of connections) {
                connection.socket.end();
            }

            await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 1000))]);
            process.off("uncaughtException", onCrash);
            process.off("unhandledRejection", onCrash);
            log.info({ reason }, "hub server stopped");
            options.onStopped?.(reason);
        })();
        return draining;
    };

    armIdle();
    return { health, drain };
}
