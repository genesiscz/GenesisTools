import { logger } from "@genesiscz/utils/logger";
import { findProcesses } from "@genesiscz/utils/process/processes";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { RPC_ERRORS } from "@genesiscz/utils/screen-recorder/control";
import { HeadlessHost, type HostCallContext, hostAnswer, type RecorderHost } from "./host";
import type { EditorPlace, ExportAnswer, SheetAnswer, SheetRequest, StillAnswer, StillRequest } from "./library";
import { launchRecorderService, type ServiceLaunch } from "./service-launch";
import {
    HOST_TIMEOUT_MS,
    type HostMethod,
    type HostParams,
    type HostResult,
    hostMethod,
    readLiveService,
    SERVICE_PROTOCOL,
    type ServiceEntry,
} from "./service-protocol";

const { log } = logger.scoped("recorder-service-client");

/**
 * The connection to the recorder service ended without an answer: `sent` false when the call never left (the socket
 * did not take the connection, or it closed during `hello`), true when it closed while the call ran, so the call may
 * or may not have taken effect. An error the service answered is an RpcError, never this.
 */
export class ServiceConnectionLost extends Error {
    constructor(
        readonly sent: boolean,
        readonly reason: string
    ) {
        super(`the connection to the recorder service closed${sent ? " while the call ran" : ""}: ${reason}`);
        this.name = "ServiceConnectionLost";
    }
}

/** Connects to the service as a client (`hello`), runs `work`, and closes. */
export async function withServiceClient<T>(
    entry: ServiceEntry,
    work: (client: RpcSocketClient) => Promise<T>
): Promise<T> {
    let client: RpcSocketClient;

    try {
        client = await RpcSocketClient.connect({
            socket: entry.socket,
            logScope: "recorder-service-client",
            label: "recorder service",
        });
    } catch (error) {
        log.debug({ error, socket: entry.socket }, "the recorder service did not take the connection");
        throw new ServiceConnectionLost(false, message(error));
    }

    let sent = false;

    try {
        await client.call("hello", { role: "client", protocol: SERVICE_PROTOCOL, pid: process.pid });
        sent = true;
        return await work(client);
    } catch (error) {
        // An answer of the service is an RpcError; a call the closed connection rejected is not.
        if (!(error instanceof RpcError) && client.closed) {
            log.warn({ error, socket: entry.socket, sent }, "the recorder service connection closed under a call");
            throw new ServiceConnectionLost(sent, message(error));
        }

        throw error;
    } finally {
        client.close();
    }
}

/** The host methods through the running service: it forwards them to the connected app, or runs the headless face. */
export class ServiceHost implements RecorderHost {
    readonly kind = "service";

    constructor(private readonly entry: ServiceEntry) {}

    answers(): boolean {
        return true;
    }

    /**
     * One call; when the connection closes under it, once more on a fresh connection (a restarted service, or the
     * headless face when none runs) if a second call cannot do it twice: a call that never left, or a read
     * (`render.still`, `render.sheet`, `window.list`). An export or a window that may have started is not sent again.
     */
    async call<M extends HostMethod>(
        method: M,
        params: HostParams<M>,
        context: HostCallContext = {}
    ): Promise<HostResult<M>> {
        try {
            return await this.send(method, params, context);
        } catch (error) {
            if (!(error instanceof ServiceConnectionLost) || (error.sent && hostMethod(method).effect !== "read")) {
                throw error;
            }

            const entry = readLiveService();
            log.warn({ method, sent: error.sent, again: entry ? "service" : "headless" }, "host call sent once more");
            return entry
                ? new ServiceHost(entry).send(method, params, context)
                : new HeadlessHost().call(method, params, context);
        }
    }

    private send<M extends HostMethod>(
        method: M,
        params: HostParams<M>,
        context: HostCallContext
    ): Promise<HostResult<M>> {
        return withServiceClient(this.entry, async (client) =>
            hostAnswer(
                method,
                await client.call(method, params, {
                    timeoutMs: HOST_TIMEOUT_MS[method],
                    ...(context.signal ? { signal: context.signal } : {}),
                    ...(context.onProgress ? { onProgress: context.onProgress } : {}),
                })
            )
        );
    }
}

let resolver: (() => RecorderHost) | undefined;

/** The recorder service answers its own process's host calls in process; it sets this while it runs. */
export function setRecorderHostResolver(next: (() => RecorderHost) | undefined): void {
    resolver = next;
}

/**
 * With no service running: the headless face for what it answers, and for a method only GenesisTools.app answers
 * (the camera) a started service, which launches the recorder face and waits for its hello. The headless face never
 * answers the camera, so a recording that asked for it failed at once whenever no service ran (2026-11-09 12:50).
 */
export class NoServiceHost implements RecorderHost {
    readonly kind = "headless";
    private readonly headless = new HeadlessHost();

    constructor(private readonly launch: () => Promise<ServiceLaunch> = launchRecorderService) {}

    answers(): boolean {
        return true;
    }

    async call<M extends HostMethod>(
        method: M,
        params: HostParams<M>,
        context: HostCallContext = {}
    ): Promise<HostResult<M>> {
        if (this.headless.answers(method)) {
            return this.headless.call(method, params, context);
        }

        log.info({ method }, "no recorder service runs; starting one for a call only the app answers");
        const launch = await this.launch();

        if (launch.status === "failed") {
            throw new RpcError(
                RPC_ERRORS.hostUnavailable,
                `${method} needs GenesisTools.app's recorder face, reached through the recorder service, and ${launch.reason}`
            );
        }

        return new ServiceHost(launch.entry).call(method, params, context);
    }
}

/** Where this process's host calls go: the service it runs, the service another process runs, or none yet. */
export function recorderHost(options: { dir?: string; launch?: () => Promise<ServiceLaunch> } = {}): RecorderHost {
    if (resolver) {
        return resolver();
    }

    const entry = readLiveService(options.dir);
    return entry ? new ServiceHost(entry) : new NoServiceHost(options.launch);
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The editor window on an edit, through the host. */
export async function hostOpenEditor(path: string, place: EditorPlace = {}): Promise<HostResult<"window.open">> {
    const answer = await recorderHost().call("window.open", {
        path,
        ...(place.focus !== undefined ? { focus: place.focus } : {}),
        ...(place.atSeconds !== undefined ? { atSeconds: place.atSeconds } : {}),
        ...(place.tab ? { tab: place.tab } : {}),
    });

    // A service from before `pid` was in the answer drops it; the recorder face is single-instance, so find it.
    const pid = answer.pid ?? findProcesses({ command: RECORDER_FACE })[0]?.pid;

    if (place.focus !== false && pid) {
        await bringFaceToFront(pid);
    }

    return answer;
}

/**
 * Makes the recorder face the front app. The face gets the open request from the recorder service while a terminal is
 * active, and since macOS 14 an app comes forward only when the active app yields to it, so its own activation is
 * refused and the window opened behind the terminal. This process runs under the active terminal, so its request to
 * System Events is honoured (measured 2026-12-15: the face's own request through System Events was refused, the same
 * call from the terminal brought it forward). A failure only leaves the window where it was.
 */
const RECORDER_FACE = /MacOS\/GenesisTools --recorder(\s|$)/;

/** How long the request to come to the front may take; past it the request is killed and the window stays where it opened. */
export const editorFocus = { deadlineMs: 5_000 };

async function bringFaceToFront(pid: number): Promise<void> {
    const script = `tell application id "com.apple.systemevents" to set frontmost of (first process whose unix id is ${pid}) to true`;
    const child = Bun.spawn(["osascript", "-e", script], {
        stdout: "ignore",
        stderr: "pipe",
        timeout: editorFocus.deadlineMs,
        killSignal: "SIGKILL",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

    if (code !== 0) {
        log.debug(
            { pid, code, signal: child.signalCode, deadlineMs: editorFocus.deadlineMs, stderr: stderr.trim() },
            "the editor did not come to the front"
        );
    }
}

/**
 * Closes the editor window of an edit (`path`) or of a window number, through the host. A window with a drag not saved
 * yet or an export running refuses (`RPC_ERRORS.windowBusy`); `closed: false` when no window shows it.
 */
export async function hostCloseEditor(target: { path?: string; window?: number }): Promise<HostResult<"window.close">> {
    return recorderHost().call("window.close", {
        ...(target.path !== undefined ? { path: target.path } : {}),
        ...(target.window !== undefined ? { window: target.window } : {}),
    });
}

/** One frame of the edit, through the host; the answer has the headless face's shape (`ok`, or `error`). */
export async function hostStill(request: StillRequest): Promise<StillAnswer> {
    try {
        return await recorderHost().call("render.still", request);
    } catch (error) {
        log.debug({ error, request }, "the still was refused");
        return { ok: false, error: message(error) };
    }
}

export async function hostSheet(request: SheetRequest): Promise<SheetAnswer> {
    try {
        return await recorderHost().call("render.sheet", request);
    } catch (error) {
        log.debug({ error, request }, "the sheet was refused");
        return { ok: false, error: message(error) };
    }
}

/**
 * Renders an edit into `out` (absent: a free name beside the movie). R5 3: `size` fixes the picture's pixels (one
 * side, or both in the movie's shape), and `onProgress` gets the share done as the host reports it.
 */
export async function hostExport({
    path,
    out,
    size,
    fps,
    onProgress,
}: {
    path: string;
    out?: string;
    size?: { width?: number; height?: number };
    fps?: number;
    onProgress?: (fraction: number) => void;
}): Promise<ExportAnswer> {
    try {
        return await recorderHost().call(
            "render.export",
            { path, ...(out ? { out } : {}), ...(size ? { size } : {}), ...(fps ? { fps } : {}) },
            onProgress ? { onProgress: (update) => onProgress(update.fraction ?? 0) } : {}
        );
    } catch (error) {
        log.debug({ error, path, out, size }, "the export was refused");
        return { ok: false, error: message(error) };
    }
}
