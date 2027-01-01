/**
 * What a run of a tool's work will cost in tokens, before it runs: the tool's own count, else the median of the last
 * runs of the same work in the call log, else nobody knows.
 */
import { queryUsage } from "@genesiscz/utils/ai/usage/query";
import { tokensWithCache } from "@genesiscz/utils/ai/usage/tokens";
import type { TokenGuess } from "./types";

const RUNS = 5;
const LOOK_BACK_MS = 30 * 24 * 3_600_000;

export function guessTokens(input: {
    counted: number | null;
    tool: string;
    use: string;
    now: Date;
}): TokenGuess | null {
    if (input.counted !== null) {
        return { tokens: input.counted, from: "counted" };
    }

    const { events } = queryUsage({
        from: new Date(input.now.getTime() - LOOK_BACK_MS).toISOString(),
        to: new Date(input.now.getTime() + 60_000).toISOString(),
        app: input.tool,
    });
    // The query answers oldest first, so a run's place in the map follows its latest call.
    const runs = new Map<string, number>();
    for (const event of events) {
        const run = event.meta?.run;
        if (event.meta?.use !== input.use || typeof run !== "string") {
            continue;
        }

        const tokens = (runs.get(run) ?? 0) + tokensWithCache(event);
        runs.delete(run);
        runs.set(run, tokens);
    }

    const last = [...runs.values()].slice(-RUNS).sort((a, b) => a - b);
    if (last.length === 0) {
        return null;
    }

    const middle = Math.floor(last.length / 2);
    const median = last.length % 2 ? last[middle] : Math.round((last[middle - 1] + last[middle]) / 2);
    return { tokens: median, from: "earlier-runs", runs: last.length };
}
