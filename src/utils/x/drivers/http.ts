import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type XDriverContext, XRefusedError } from "./define";

const { log } = logger.scoped("x");
const REQUEST_TIMEOUT_MS = 20_000;

export interface JsonAnswer {
    status: number;
    /** undefined when the body is not JSON. */
    body: unknown;
}

/** When a refusal ends, from `retry-after` (seconds or a date) or X's own reset header (epoch seconds). */
export function retryTime(headers: Headers, now: number): number | null {
    const after = headers.get("retry-after");

    if (after) {
        const at = /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);

        if (Number.isFinite(at)) {
            return at;
        }
    }

    const reset = Number(headers.get("x-rate-limit-reset"));
    return Number.isFinite(reset) && reset * 1000 > now ? reset * 1000 : null;
}

/**
 * One request of a driver, counted against its budget. A 429, and a 403 that is a page and not JSON (a bot wall), is a
 * refusal; every other status goes back to the driver, which knows what it means there.
 */
export async function askJson(
    ctx: XDriverContext,
    url: string,
    init: { headers?: Record<string, string>; method?: "GET" | "POST" } = {}
): Promise<JsonAnswer> {
    ctx.spend();
    const response = await ctx.fetch(url, {
        ...init,
        headers: { accept: "application/json", ...init.headers },
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    const raw = await response.text();
    const host = new URL(url).host;
    let body: unknown;

    try {
        body = SafeJSON.parse(raw, { strict: true });
    } catch (error) {
        log.debug({ error, host, status: response.status, bytes: raw.length }, "the answer is not JSON");
    }

    if (response.status === 429 || (response.status === 403 && body === undefined)) {
        const until = retryTime(response.headers, ctx.now());
        log.warn({ host, status: response.status, until }, "an X source refused");
        throw new XRefusedError(`${host} refused with HTTP ${response.status}`, until);
    }

    return { status: response.status, body };
}
