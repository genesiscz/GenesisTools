import type { UsageEvent } from "./types";

function count(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Every token a call used: `inputTokens` in the call log leaves cached ones out, so they are added from `meta`. */
export function tokensWithCache(event: UsageEvent): number {
    return (
        event.inputTokens +
        event.outputTokens +
        count(event.meta?.cacheReadTokens) +
        count(event.meta?.cacheWriteTokens)
    );
}
