import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { installedGenesisAppLauncher } from "@genesiscz/utils/macos/genesis-app";
import { hostEffectRefusal } from "@genesiscz/utils/test-process";
import type { FileSink, Subprocess } from "bun";

/**
 * Ask GenesisTools.app to do something as its own bundle identity.
 *
 * Some macOS APIs answer to the BUNDLE a process lives in rather than to the TCC responsible
 * process, so a `bun` child of the launcher cannot reach them however it is spawned. Notifications
 * are the first case: they carry the posting bundle's icon and identity, which is why one sent
 * through DarwinKit shows a grey placeholder. This runs the request inside the bundle instead.
 *
 * One process per request, no daemon. That is deliberate. macOS relaunches the bundle on its own
 * when a notification is clicked, so nothing here has to stay resident, and the grants the app
 * holds are only live for the milliseconds a request takes.
 *
 * The envelope is the one a unix socket would carry, so moving this onto a socket later is a
 * transport swap rather than a protocol change. Until a verb genuinely needs a listener — an
 * EventKit change observer is the first real candidate — a child process is the cheaper shape.
 */

export interface GenesisAppRpcFailure {
    /**
     * `unavailable` (no bundle, or routing switched off), `timeout`, `handshake` (the reply was not
     * one JSON line, so something other than the app answered), or whatever the app itself returned:
     * `denied`, `method_unknown`, `params_invalid`, `bad_request`, `internal`.
     */
    code: string;
    message: string;
}

export type GenesisAppRpcOutcome<T> = { ok: true; result: T } | { ok: false; error: GenesisAppRpcFailure };

/**
 * The codes that mean "nobody in the app could answer": no bundle (or routing off), a build without the method, or
 * something other than the app replied. A caller falls back on these only. A deny, a timeout and every other code the
 * app returned are answers.
 */
export const APP_CANNOT_ANSWER_CODES: ReadonlySet<string> = new Set(["unavailable", "method_unknown", "handshake"]);

export function appCannotAnswer(failure: GenesisAppRpcFailure): boolean {
    return APP_CANNOT_ANSWER_CODES.has(failure.code);
}

export interface GenesisAppHello {
    protocol: number;
    bundleId: string;
    version: string;
    /** `CFBundleVersion`, the build epoch. The only reliable way to tell two builds apart. */
    build: string;
    methods: string[];
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * The longest request that goes on the app's command line. macOS starts no process whose arguments and environment
 * pass 1 MiB (`E2BIG`): one window for 8,178 delete rows was a request of 3.4 MB (2027-01-02). A longer one goes to
 * the app's stdin (`--rpc -`), which every build reads to its end before it does anything.
 */
const MAX_ARGV_REQUEST_BYTES = 128 * 1024;

function requestText(method: string, params?: Record<string, unknown>): string {
    return SafeJSON.stringify(params ? { method, params: stripUndefined(params) } : { method });
}

function takesStdin(request: string): boolean {
    return Buffer.byteLength(request) > MAX_ARGV_REQUEST_BYTES;
}

/** True when this request fills the app's stdin, so `input` has no way in: put what it would say into the params. */
export function requestTakesStdin(method: string, params?: Record<string, unknown>): boolean {
    return takesStdin(requestText(method, params));
}

/** How long a process that closed its output may take to exit before it counts as a window that stays. */
const LINGER_EXIT_GRACE_MS = 250;

/**
 * The exit code once the reply streams ended. A window that stays a moment after its answer (the rm window's
 * "Approved" state) closes its output with the reply, so the caller acts on it now; that process is left to exit by
 * itself and no longer holds this one open.
 */
export async function exitedOrLingering(proc: Subprocess): Promise<number> {
    const lingering = await Promise.race([proc.exited, Bun.sleep(LINGER_EXIT_GRACE_MS).then(() => null)]);

    if (lingering === null) {
        proc.unref();
        return 0;
    }

    return lingering;
}

/** False when there is no bundle to talk to, or the user switched routing off. */
export function isGenesisAppRpcAvailable(): boolean {
    return installedGenesisAppLauncher() !== null;
}

export interface GenesisAppRpcOptions<T = unknown> {
    timeoutMs?: number;
    isResult?: (value: unknown) => value is T;
    /**
     * Messages for a method that keeps listening after its request (the rm window's `rm.item` row updates): each goes
     * to the app's stdin as one JSON line, and stdin closes when the input ends or the reply came. A request that
     * takes stdin itself (`requestTakesStdin`) drops them.
     */
    input?: AsyncIterable<Record<string, unknown>>;
}

/** The process of one request, and where its reply stands. Exported for tests: `genesisAppRpc` starts no app there. */
export function spawnRequest(launcher: string, request: string, opts: GenesisAppRpcOptions) {
    const onStdin = takesStdin(request);
    const proc = Bun.spawn([launcher, "--rpc", onStdin ? "-" : request], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: onStdin ? new Blob([request]) : opts.input ? "pipe" : "ignore",
    });
    return {
        proc,
        reply: () => Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
    };
}

/** Writes each message as a JSON line until the input ends or `stopped()` says the reply came, then closes stdin. */
async function pumpInput(
    sink: FileSink,
    input: AsyncIterable<Record<string, unknown>>,
    stopped: () => boolean,
    method: string
): Promise<void> {
    try {
        for await (const message of input) {
            if (stopped()) {
                break;
            }

            sink.write(`${SafeJSON.stringify(message)}\n`);
            await sink.flush();
        }
    } catch (error) {
        logger.debug({ method, error }, "GenesisTools.app RPC input stopped");
    }

    try {
        await sink.end();
    } catch (error) {
        logger.debug({ method, error }, "GenesisTools.app RPC stdin already closed");
    }
}

export async function genesisAppRpc<T>(
    method: string,
    params?: Record<string, unknown>,
    opts: GenesisAppRpcOptions<T> = {}
): Promise<GenesisAppRpcOutcome<T>> {
    const refused = refusedInTest(method);

    if (refused) {
        return refused;
    }

    const launcher = installedGenesisAppLauncher();

    if (!launcher) {
        return {
            ok: false,
            error: { code: "unavailable", message: "GenesisTools.app is not installed, or routing is switched off" },
        };
    }

    // Undefined params would serialize as missing keys anyway, but dropping them keeps the request
    // readable in the day log and in `--rpc` by hand.
    const request = requestText(method, params);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const { proc, reply } = spawnRequest(launcher, request, opts);
    let replied = false;

    if (opts.input && takesStdin(request)) {
        logger.warn({ method }, "GenesisTools.app RPC: the request fills stdin, so the later messages are not sent");
    } else if (opts.input && proc.stdin && typeof proc.stdin !== "number") {
        void pumpInput(proc.stdin, opts.input, () => replied, method);
    }

    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        proc.kill();
    }, timeoutMs);

    try {
        const [stdout, stderr] = await reply();
        replied = true;
        const exitCode = await exitedOrLingering(proc);

        if (timedOut) {
            logger.debug({ method, timeoutMs }, "GenesisTools.app RPC timed out");
            return { ok: false, error: { code: "timeout", message: `${method} timed out after ${timeoutMs}ms` } };
        }

        const line = stdout.trim().split("\n").filter(Boolean).at(-1);

        if (!line) {
            logger.debug({ method, exitCode, stderr }, "GenesisTools.app RPC returned no reply line");
            return {
                ok: false,
                error: {
                    code: "handshake",
                    message: `${method} produced no reply (exit ${exitCode})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
                },
            };
        }

        return parseReply<T>(method, line, exitCode, stderr, opts.isResult);
    } finally {
        clearTimeout(timer);
    }
}

/** Exported for tests: this is where a reply from something other than the app has to be caught. */
/**
 * `genesisAppRpc` for a caller that cannot await: the synchronous vault-key read behind `resolveSecretSync`. It blocks
 * the event loop until the app answers, which for an approval window is up to `timeoutMs`; use it only where a sync
 * signature leaves no choice.
 */
export function genesisAppRpcSync<T>(
    method: string,
    params?: Record<string, unknown>,
    opts: GenesisAppRpcOptions<T> = {}
): GenesisAppRpcOutcome<T> {
    const refused = refusedInTest(method);

    if (refused) {
        return refused;
    }

    const launcher = installedGenesisAppLauncher();

    if (!launcher) {
        return {
            ok: false,
            error: { code: "unavailable", message: "GenesisTools.app is not installed, or routing is switched off" },
        };
    }

    const request = requestText(method, params);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const onStdin = takesStdin(request);
    const proc = Bun.spawnSync([launcher, "--rpc", onStdin ? "-" : request], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: onStdin ? Buffer.from(request) : "ignore",
        timeout: timeoutMs,
    });
    const stderr = proc.stderr.toString();

    if (proc.exitedDueToTimeout) {
        logger.debug({ method, timeoutMs }, "GenesisTools.app RPC timed out");
        return { ok: false, error: { code: "timeout", message: `${method} timed out after ${timeoutMs}ms` } };
    }

    const line = proc.stdout.toString().trim().split("\n").filter(Boolean).at(-1);

    if (!line) {
        logger.debug({ method, exitCode: proc.exitCode, stderr }, "GenesisTools.app RPC returned no reply line");
        return {
            ok: false,
            error: {
                code: "handshake",
                message: `${method} produced no reply (exit ${proc.exitCode})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
            },
        };
    }

    return parseReply<T>(method, line, proc.exitCode ?? -1, stderr, opts.isResult);
}

/**
 * The spawned app acts as the user's TCC identity and can post banners, clear Notification Center or raise grant
 * prompts, so a test process (and a child it spawns) gets a failure outcome that names the remedy, not a spawn.
 */
function refusedInTest(method: string): { ok: false; error: GenesisAppRpcFailure } | null {
    const message = hostEffectRefusal(
        `The GenesisTools.app RPC ${method}`,
        "Assert the request instead of running it in the app."
    );

    return message ? { ok: false, error: { code: "refused_in_test", message } } : null;
}

export function parseReply<T>(
    method: string,
    line: string,
    exitCode: number,
    stderr: string,
    isResult?: (value: unknown) => value is T
): GenesisAppRpcOutcome<T> {
    let reply: unknown;

    try {
        reply = SafeJSON.parse(line, { strict: true });
    } catch (err) {
        logger.debug({ method, line, exitCode, stderr, err }, "GenesisTools.app RPC reply was not JSON");
        return { ok: false, error: { code: "handshake", message: `${method} replied with non-JSON: ${line}` } };
    }

    if (!isReplyShape(reply)) {
        return { ok: false, error: { code: "handshake", message: `${method} replied in an unknown shape: ${line}` } };
    }

    if (!reply.ok) {
        logger.debug({ method, error: reply.error }, "GenesisTools.app RPC failed");
        return { ok: false, error: reply.error };
    }

    if (isResult) {
        if (!isResult(reply.result)) {
            logger.debug({ method, line }, "GenesisTools.app RPC result did not match the contract");
            return {
                ok: false,
                error: { code: "handshake", message: `${method} replied with a result that did not match: ${line}` },
            };
        }

        logger.debug({ method }, "GenesisTools.app RPC ok");
        return { ok: true, result: reply.result };
    }

    logger.debug({ method }, "GenesisTools.app RPC ok");
    return { ok: true, result: reply.result as T };
}

export function isNotifyPostResult(value: unknown): value is { id: string } {
    return isObject(value) && typeof value.id === "string" && value.id.length > 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ReplyShape = { ok: true; result: unknown } | { ok: false; error: GenesisAppRpcFailure };

function isRpcError(value: unknown): value is GenesisAppRpcFailure {
    return isObject(value) && typeof value.code === "string" && typeof value.message === "string";
}

function isReplyShape(value: unknown): value is ReplyShape {
    if (!isObject(value) || typeof value.ok !== "boolean") {
        return false;
    }

    if (value.ok) {
        return "result" in value;
    }

    return isRpcError(value.error);
}

function stripUndefined(params: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

/**
 * What the installed build can do. A client that needs a method the installed app does not list is
 * talking to a stale bundle and should say so rather than sending a request that cannot work.
 */
export async function genesisAppHello(): Promise<GenesisAppHello | null> {
    const outcome = await genesisAppRpc<GenesisAppHello>("rpc.hello", undefined, { timeoutMs: 5_000 });
    return outcome.ok ? outcome.result : null;
}
