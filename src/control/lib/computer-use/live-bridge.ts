import { assertGenesisAppNotUpdating } from "@genesiscz/utils/macos/genesis-app";
import { JsonLineProcess, type JsonLineTransport } from "@genesiscz/utils/process/json-line-process";
import { z } from "zod";
import { observedWindowsSchema } from "../decision/observation";
import { axCommandLine, ensureBinaryAsync, withNativeBudget } from "../runner";
import type { NativeBridge } from "./session";

const reply = z.object({ ok: z.boolean(), error: z.string().optional() }).passthrough();

/** The native refusal of a read whose two tree walks differed. Nothing was sent, so it is safe to read again. */
export const UNSTABLE_OBSERVATION = "UI changed during observation";

/** Native refusals after which the session goes on: nothing was sent, or the user took over and may give it back. */
const RECOVERABLE = new Set([
    "no_window",
    "window_gone",
    "not_started",
    "invalid_arguments",
    "user_takeover",
    "user_stop",
    "tap_changed",
    "no_frames",
]);

/** The app has no window in the accessibility tree yet. */
export function windowMissing(details: unknown) {
    return z.object({ refusal: z.literal("no_window") }).safeParse(details).success;
}

/** The window closed while the session worked in it. The app may have others. */
export function windowGone(details: unknown) {
    const gone = z
        .object({ refusal: z.literal("window_gone"), windows: observedWindowsSchema.optional() })
        .safeParse(details);
    return gone.success ? (gone.data.windows ?? []) : undefined;
}

/**
 * Native processes that were closed and still end. macOS serves the captures of one process of ours at a time: a new
 * one that starts beside one that is still going away loses its first screenshots.
 */
const leaving = new Set<Promise<void>>();
const LEAVE_LIMIT_MS = 1500;

type StartLiveTransport = (signal?: AbortSignal) => Promise<JsonLineTransport>;

async function startLiveProcess(app: string, signal?: AbortSignal): Promise<JsonLineTransport> {
    // Asynchronous, so a missing or stale binary never blocks the calling server while it builds.
    const binary = await ensureBinaryAsync({ signal, trigger: "live-session" });
    await Promise.race([Promise.all(leaving), Bun.sleep(LEAVE_LIMIT_MS)]);
    return new JsonLineProcess({ command: axCommandLine(binary, ["live-session", "--app", app]) });
}

/** A single app, one outstanding operation, no reconnect after uncertain input. */
export class LiveBridge implements NativeBridge {
    private transport?: JsonLineTransport;
    private connecting?: Promise<JsonLineTransport>;
    private readonly start: StartLiveTransport;
    private closed = false;
    private readonly real: boolean;
    readonly timings: Array<{ command: string; ms: number; dispatchMs?: number }> = [];

    constructor(app: string, transport?: JsonLineTransport, start?: StartLiveTransport) {
        this.real = !transport && !start;
        this.transport = transport;
        this.start = start ?? ((signal) => startLiveProcess(app, signal));
    }

    private connect(signal?: AbortSignal) {
        this.connecting ??= this.start(signal).then((transport) => {
            if (this.closed) {
                transport.close();
                throw new Error("Live session ended. Open a new session and observe before acting.");
            }

            this.transport = transport;
            return transport;
        });
        return this.connecting;
    }

    async run({ args, timeoutMs = 10000, signal }: Parameters<NativeBridge["run"]>[0]) {
        if (this.closed) {
            throw new Error("Live session ended. Open a new session and observe before acting.");
        }
        const started = performance.now();
        let dispatchMs: number | undefined;
        try {
            if (this.real) {
                assertGenesisAppNotUpdating();
            }
            const transport = this.transport ?? (await this.connect(signal));
            const result = reply.parse(
                await transport.request({ input: { args: withNativeBudget(args, timeoutMs) }, timeoutMs, signal })
            );
            if (
                args[0] === "act" &&
                typeof result.dispatchMs === "number" &&
                Number.isFinite(result.dispatchMs) &&
                result.dispatchMs >= 0
            ) {
                dispatchMs = result.dispatchMs;
            }
            const repaint =
                args[0] === "act" && result.frameInvalidated === true && result.dispatchState === "not_started";
            const unstable = args[0] === "see" && result.error?.includes(UNSTABLE_OBSERVATION) === true;
            const recoverable = typeof result.refusal === "string" && RECOVERABLE.has(result.refusal);
            if (!result.ok && !repaint && !unstable && !recoverable) {
                this.close();
            }
            return result;
        } catch (error) {
            this.close();
            throw error;
        } finally {
            this.timings.push({
                command: args[0],
                ms: performance.now() - started,
                ...(dispatchMs === undefined ? {} : { dispatchMs }),
            });
            if (this.timings.length > 200) {
                this.timings.shift();
            }
        }
    }

    /** False after an uncertain input, a lost process or `close`: this session takes no more commands. */
    get open() {
        return !this.closed;
    }

    close() {
        if (!this.closed) {
            this.closed = true;
            this.transport?.close();
            const ended = this.transport?.ended;
            if (ended) {
                leaving.add(ended);
                void ended.then(() => leaving.delete(ended));
            }
        }
    }
}
