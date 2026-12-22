import type { ReadDepth, StepContext } from "@app/bazar/lib/pipeline/define";
import { emptyCoverage, mergeCoverage, SourceBlockedError, SourceSchemaError } from "@app/bazar/lib/pipeline/define";
import { SourceCooldownError } from "@app/bazar/lib/pipeline/pacing";
import type { FailedRead, SourceRead } from "@app/bazar/lib/pipeline/read";
import type { Source } from "@app/bazar/lib/sources/types";
import { FetchBlockedError } from "@app/fetch/lib/fetcher";

/** Above this share of refused rows the read is schema_changed: the source changed shape, not its stock. */
export const DEFAULT_MAX_SKIP_SHARE = 0.2;

export interface RunReadInput {
    source: Source;
    query: unknown;
    options: unknown;
    route: string;
    depth: ReadDepth;
    maxSkipShare?: number;
}

function failureStatus(error: unknown): FailedRead["status"] {
    if (error instanceof SourceCooldownError) {
        return "skipped_cooldown";
    }

    if (error instanceof SourceBlockedError || error instanceof FetchBlockedError) {
        return "blocked";
    }

    if (error instanceof SourceSchemaError) {
        return "schema_changed";
    }

    return "failed";
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function queryKeyOf(source: Source, query: unknown, ctx: StepContext): string {
    try {
        return source.queryKey(query);
    } catch (error) {
        ctx.log.warn("bazar: query does not parse, the read gets no query key", {
            source: source.id,
            error: errorText(error),
        });
        return "invalid-query";
    }
}

/**
 * Runs one route of one source and says what the read proves. Only a read with status ok, depth full, a chain that
 * reported complete === true and a refused-row share at or below maxSkipShare comes back as a CompleteRead, which is
 * the only type that may mark a listing missing. Errors never escape: each becomes a FailedRead with its status.
 */
export async function runRead(input: RunReadInput, ctx: StepContext): Promise<SourceRead> {
    const { source, route, depth } = input;
    const maxSkipShare = input.maxSkipShare ?? DEFAULT_MAX_SKIP_SHARE;
    const startedAt = ctx.now().toISOString();
    const queryKey = queryKeyOf(source, input.query, ctx);
    const base = { source: source.id, queryKey, route, depth, startedAt };

    try {
        const output = await source.read({ query: input.query, options: input.options, route, depth }, ctx);
        const coverage = mergeCoverage(emptyCoverage(), output.coverage, output.data.length);
        const finishedAt = ctx.now().toISOString();
        const skipped = Object.values(coverage.skipped).reduce((sum, count) => sum + count, 0);
        // A step that dedupes (the same product on many tiles) counts its rows before the dedupe in coverage.examined.
        const seen = Math.max(coverage.examined ?? 0, skipped + output.data.length);
        const skipShare = seen === 0 ? 0 : skipped / seen;

        if (skipShare > maxSkipShare) {
            const reasons = Object.entries(coverage.skipped)
                .map(([reason, count]) => `${reason} ${count}`)
                .join(", ");
            return {
                ...base,
                finishedAt,
                coverage,
                status: "schema_changed",
                complete: false,
                listings: [],
                error: `refused ${skipped} of ${seen} rows (${reasons}), above the limit of ${Math.round(maxSkipShare * 100)}%`,
            };
        }

        if (depth === "full" && coverage.complete === true) {
            return {
                ...base,
                finishedAt,
                coverage,
                status: "ok",
                complete: true,
                listings: output.data,
                refusedIds: output.refusedIds,
            };
        }

        return {
            ...base,
            finishedAt,
            coverage,
            status: depth === "head" ? "ok" : "partial",
            complete: false,
            listings: output.data,
        };
    } catch (error) {
        const status = failureStatus(error);
        ctx.log.warn("bazar: read failed", { source: source.id, route, status, error: errorText(error) });
        return {
            ...base,
            finishedAt: ctx.now().toISOString(),
            coverage: emptyCoverage(),
            status,
            complete: false,
            listings: [],
            error: errorText(error),
        };
    }
}
