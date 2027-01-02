import type { UsageEvent } from "./types";

function count(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export interface TokenSplit {
    /** Without the cached ones. */
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

/** The tokens of a call by kind: the cached ones stand in `meta`. */
export function tokenSplitOf(event: UsageEvent): TokenSplit {
    return {
        input: event.inputTokens,
        output: event.outputTokens,
        cacheRead: count(event.meta?.cacheReadTokens),
        cacheWrite: count(event.meta?.cacheWriteTokens),
    };
}

/** Why the request brought nothing (`UsageCallFacts.failed`); null for a call that answered. */
export function failureOf(event: UsageEvent): string | null {
    const reason = event.meta?.failed;
    return typeof reason === "string" && reason !== "" ? reason : null;
}

/** A call with a price that nobody knows. One that failed before a token was spent has no price to know. */
export function isUnpriced(event: UsageEvent): boolean {
    return event.costUsd === undefined && !(failureOf(event) !== null && tokensWithCache(event) === 0);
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
