import { assertGenesisAppNotUpdating } from "@genesiscz/utils/macos/genesis-app";
import { JsonLineProcess, type JsonLineTransport } from "@genesiscz/utils/process/json-line-process";
import { z } from "zod";
import { axCommandLine, ensureBinary, withNativeBudget } from "../runner";
import type { NativeBridge } from "./session";

const reply = z.object({ ok: z.boolean(), error: z.string().optional() }).passthrough();

/** A single app, one outstanding operation, no reconnect after uncertain input. */
export class LiveBridge implements NativeBridge {
    private readonly transport: JsonLineTransport;
    private closed = false;
    private readonly real: boolean;
    readonly timings: Array<{ command: string; ms: number; dispatchMs?: number }> = [];

    constructor(app: string, transport?: JsonLineTransport) {
        this.real = !transport;
        this.transport =
            transport ??
            new JsonLineProcess({ command: axCommandLine(ensureBinary(), ["live-session", "--app", app]) });
    }

    async run({ args, timeoutMs = 10000, signal }: Parameters<NativeBridge["run"]>[0]) {
        if (this.closed) {
            throw new Error("Live session ended. Open a new session and observe before acting.");
        }
        const start = performance.now();
        let dispatchMs: number | undefined;
        try {
            if (this.real) {
                assertGenesisAppNotUpdating();
            }
            const result = reply.parse(
                await this.transport.request({ input: { args: withNativeBudget(args, timeoutMs) }, timeoutMs, signal })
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
            if (!result.ok && !repaint) {
                this.close();
            }
            return result;
        } catch (error) {
            this.close();
            throw error;
        } finally {
            this.timings.push({
                command: args[0],
                ms: performance.now() - start,
                ...(dispatchMs === undefined ? {} : { dispatchMs }),
            });
            if (this.timings.length > 200) {
                this.timings.shift();
            }
        }
    }

    close() {
        if (!this.closed) {
            this.closed = true;
            this.transport.close();
        }
    }
}
