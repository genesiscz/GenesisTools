import { logger } from "@genesiscz/utils/logger";
import { JsonLineProcess, type JsonLineTransport } from "@genesiscz/utils/process/json-line-process";
import { Stopwatch } from "@genesiscz/utils/Stopwatch";
import { z } from "zod";
import { axCommandLine, ensureBinaryAsync, RealMachineInTestError } from "../runner";

export interface ConfirmStep {
    label: string;
    /** Global points, origin at the top left of the main display. A step without bounds has no ring. */
    bounds?: { x: number; y: number; width: number; height: number };
}

export interface ConfirmRequest {
    question: string;
    app: string;
    steps: ConfirmStep[];
    /** Counted from the moment the card is up. Longer than `CONFIRM_MAX_MS` is cut to it: silence is a no anyway. */
    timeoutMs: number;
    signal?: AbortSignal;
    /** The card's language, `cs` or `en`; without it the system's first language decides. */
    language?: string;
}

/** An attempt of a program to answer in place of the person. */
export interface ConfirmRefusal {
    input: "click" | "key" | "ax_press";
    control: string;
    /** 0 when macOS does not name the program, as for an accessibility press. */
    pid: number;
}

export interface ConfirmAnswer {
    answer: "yes" | "no";
    reason: "user" | "timeout" | "no_screen" | "cancelled";
    /** Zero-based positions in `steps` that the person took out. */
    dropped: number[];
    /** Absent when no program tried. */
    refused?: ConfirmRefusal[];
    /** Why the question could not be asked or answered. Absent when the card did its work. */
    error?: string;
}

export interface ConfirmAdapter {
    ask(request: ConfirmRequest): Promise<ConfirmAnswer>;
}

/** The JSON-line transport takes at most 120 s per request, and the card needs the rest to start on a busy Mac. */
export const CONFIRM_MAX_MS = 95_000;
const START_ALLOWANCE_MS = 25_000;

const reply = z.object({
    answer: z.enum(["yes", "no"]),
    reason: z.enum(["user", "timeout", "no_screen", "cancelled"]),
    dropped: z.array(z.number().int().nonnegative()),
    refused: z
        .array(z.object({ input: z.enum(["click", "key", "ax_press"]), control: z.string(), pid: z.number() }))
        .default([]),
    error: z.string().optional(),
});

function no(reason: ConfirmAnswer["reason"], error?: string): ConfirmAnswer {
    return { answer: "no", reason, dropped: [], ...(error ? { error } : {}) };
}

/** The card's own words, checked: a yes counts only from the user and with a step left to do. */
function readReply(value: unknown, steps: number): ConfirmAnswer {
    const { refused, error, ...answer } = reply.parse(value);
    const dropped = [...new Set(answer.dropped)].filter((index) => index < steps);
    const extra = { ...(refused.length ? { refused } : {}), ...(error ? { error } : {}) };
    if (answer.answer === "yes" && (answer.reason !== "user" || (steps > 0 && dropped.length === steps))) {
        return { ...no("cancelled", "The card's answer contradicts itself."), ...extra };
    }

    return { ...answer, dropped, ...extra };
}

/** Asks through one child per question. Every failure is a no: nothing that went wrong may read as consent. */
export function createConfirm(start: (signal?: AbortSignal) => Promise<JsonLineTransport>): ConfirmAdapter {
    return {
        async ask({ signal, timeoutMs, steps, ...rest }) {
            if (signal?.aborted) {
                return no("cancelled");
            }

            let transport: JsonLineTransport;
            try {
                transport = await start(signal);
            } catch (error) {
                if (error instanceof RealMachineInTestError) {
                    throw error;
                }

                logger.warn({ error }, "The confirm card could not start; the answer is no");
                return signal?.aborted ? no("cancelled") : no("no_screen", `The card could not start: ${error}`);
            }

            const cardMs = Math.min(timeoutMs, CONFIRM_MAX_MS);
            const deadlineMs = cardMs + START_ALLOWANCE_MS;
            const clock = new Stopwatch();
            try {
                const value = await transport.request({
                    input: { ...rest, steps, timeoutMs: cardMs },
                    timeoutMs: deadlineMs,
                    signal,
                });
                const answer = readReply(value, steps.length);
                logger.info({ app: rest.app, ...answer }, "Confirm card answered");
                return answer;
            } catch (error) {
                if (signal?.aborted) {
                    return no("cancelled");
                }

                logger.warn({ error, app: rest.app }, "The confirm card gave no answer; the answer is no");
                return no(clock.elapsedMs >= deadlineMs ? "timeout" : "cancelled", `The card gave no answer: ${error}`);
            } finally {
                transport.close();
            }
        },
    };
}

/** The card of `ax-tool confirm`. Only a click or a key from a real device can answer it with yes. */
export const nativeConfirm: ConfirmAdapter = createConfirm(async (signal) => {
    const binary = await ensureBinaryAsync({ signal, trigger: "confirm" });
    return new JsonLineProcess({ command: axCommandLine(binary, ["confirm"]) });
});
