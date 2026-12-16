import { proxyAccountRefOf } from "@app/ai-proxy/lib/account-refs";
import { providerDefinition } from "@app/ai-proxy/lib/providers/registry";
import type { EffortSource, ResolvedRoute } from "@app/ai-proxy/lib/types";
import type { CallTimeline } from "@app/ai-proxy/lib/usage/call-timeline";
import { recordClientUsage } from "@app/ai-proxy/lib/usage/client-ledger";
import {
    bodyWantsStream,
    estimateUsageFromExchange,
    extractLatestUsageFromSse,
    extractUsageFromJsonBody,
} from "@app/ai-proxy/lib/usage/extract";
import { recordProxyUsageEvent } from "@app/ai-proxy/lib/usage/limit-events";
import type { PrefixDiff } from "@app/ai-proxy/lib/usage/prefix-diff";
import { recordUsageRequest } from "@app/ai-proxy/lib/usage/store";
import { writeTranscript } from "@app/ai-proxy/lib/usage/transcripts";
import type { RequestTags } from "@app/ai-proxy/lib/usage/types";
import { refToId } from "@genesiscz/utils/ai/config/refs";
import { logger } from "@genesiscz/utils/logger";

export function trackCompletedRequest(input: {
    route: ResolvedRoute;
    client: string;
    proxyModel: string;
    path: string;
    status: number;
    elapsedMs: number;
    bodyText: string;
    responseBody: string;
    /** Client-facing bytes when the route translates shapes; see TranscriptInput. */
    clientRequestBody?: string;
    clientResponseBody?: string;
    stream?: boolean;
    translate?: string;
    thinking?: string;
    tags?: RequestTags;
    timeline?: CallTimeline;
    /** Set when the exchange never completed — the row is recorded anyway. */
    failure?: string;
    cacheKey?: string;
    compaction?: boolean;
    effort?: string;
    effortSource?: EffortSource;
    prefix?: PrefixDiff;
}): void {
    const stream = input.stream ?? bodyWantsStream(input.bodyText);
    let usage = stream ? extractLatestUsageFromSse(input.responseBody) : extractUsageFromJsonBody(input.responseBody);

    // Upstream sent no usage on a successful exchange — record a local estimate,
    // explicitly tagged so it is never mistaken for upstream-reported numbers.
    if (!usage && input.status < 400 && input.responseBody.length > 0) {
        usage = estimateUsageFromExchange({
            bodyText: input.bodyText,
            responseBody: input.responseBody,
            stream,
        });
        logger.debug(
            { model: input.proxyModel, usage },
            "ai-proxy usage: upstream omitted usage — recorded local estimate"
        );
    }

    // For a streamed reply the caller's elapsedMs stops at response headers, which
    // is ~0.4s regardless of how long generation actually took. The timeline knows
    // when the last byte landed — prefer it so usage rows reflect real duration.
    const elapsedMs = Math.max(input.elapsedMs, input.timeline?.completedMs ?? 0);
    const ts = new Date().toISOString();

    // Resolved once here, so the transcript, the usage row and the invoice all carry the concrete id an alias names
    // (the provider's `bookedId`). Unknown ids pass through unchanged.
    const upstreamModel =
        providerDefinition(input.route.account.provider)?.models.bookedId(
            input.route.upstreamId,
            input.route.account
        ) ?? input.route.upstreamId;

    const transcript = writeTranscript({
        ts,
        account: input.route.accountName,
        provider: input.route.account.provider,
        proxyModel: input.proxyModel,
        upstreamModel,
        path: input.path,
        status: input.status,
        elapsedMs,
        stream,
        requestBody: input.bodyText,
        responseBody: input.responseBody,
        clientRequestBody: input.clientRequestBody,
        clientResponseBody: input.clientResponseBody,
        tags: input.tags,
        timeline: input.timeline,
    });

    const record = {
        ts,
        account: input.route.accountName,
        client: input.client,
        provider: input.route.account.provider,
        proxyModel: input.proxyModel,
        upstreamModel,
        path: input.path,
        status: input.status,
        elapsedMs,
        stream,
        translate: input.translate,
        thinking: input.thinking,
        usage,
        rateLimited: input.status === 429,
        error: input.status >= 400 || Boolean(input.failure),
        failure: input.failure,
        tags: input.tags,
        transcript,
        timeline: input.timeline,
        ...(input.cacheKey ? { cacheKey: input.cacheKey } : {}),
        ...(input.compaction ? { compaction: true } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.effortSource ? { effortSource: input.effortSource } : {}),
        ...(input.prefix ? { prefix: input.prefix } : {}),
    };

    recordUsageRequest(record);

    const ref = proxyAccountRefOf(input.route.account);

    // A failover provider recorded each login's upstream 429 itself (`ProviderFailover`).
    if (record.rateLimited && !providerDefinition(input.route.account.provider)?.failover) {
        recordProxyUsageEvent({
            provider: input.route.account.provider,
            accountName: input.route.accountName,
            ...(ref ? { accountId: refToId(ref) } : {}),
            kind: "rate-limited",
            model: upstreamModel,
        });
    }

    recordClientUsage({
        client: input.client,
        ts: record.ts,
        upstreamModel: record.upstreamModel,
        usage: record.usage,
        // The AI-config account id when this entry is linked, so proxy rows join
        // with every other surface's usage; the proxy-side name until then.
        accountId: ref ? refToId(ref) : input.route.accountName,
        provider: input.route.account.provider,
    });

    logger.debug(
        {
            account: record.account,
            model: record.proxyModel,
            status: record.status,
            usage: record.usage,
        },
        "ai-proxy usage: tracked completed request"
    );
}

export function scheduleUsageTracking(input: {
    route: ResolvedRoute;
    client: string;
    proxyModel: string;
    path: string;
    status: number;
    elapsedMs: number;
    bodyText: string;
    responseBody: Promise<string>;
    /** Client-facing bytes when the route translates shapes; see TranscriptInput. */
    clientRequestBody?: string;
    clientResponseBody?: Promise<string>;
    timeline?: Promise<CallTimeline>;
    captureFailure?: Promise<string | undefined>;
    translate?: string;
    thinking?: string;
    tags?: RequestTags;
    cacheKey?: string;
    compaction?: boolean;
    effort?: string;
    effortSource?: EffortSource;
    prefix?: PrefixDiff;
}): void {
    void input.responseBody
        .then(async (responseBody) => {
            try {
                trackCompletedRequest({
                    ...input,
                    responseBody,
                    clientResponseBody: await input.clientResponseBody,
                    timeline: await input.timeline,
                    // a stream that never ended still gets a row, with the reason
                    failure: await input.captureFailure,
                });
            } catch (err) {
                logger.warn(
                    { err, path: input.path, model: input.proxyModel },
                    "ai-proxy usage: failed to track request"
                );
            }
        })
        .catch(async (err) => {
            logger.warn(
                { err, path: input.path, model: input.proxyModel },
                "ai-proxy usage: failed to capture response body"
            );

            // Record the row anyway. Dropping it meant an aborted or reset call left
            // NO trace in the usage index, so `tools ai-proxy calls` was blind to
            // exactly the failures worth investigating — 17 stalled filter calls were
            // invisible there while the client-side log had every one of them.
            try {
                trackCompletedRequest({
                    ...input,
                    responseBody: "",
                    clientResponseBody: undefined,
                    timeline: await input.timeline,
                    failure: err instanceof Error ? err.message : String(err),
                });
            } catch (trackErr) {
                logger.warn(
                    { err: trackErr, path: input.path, model: input.proxyModel },
                    "ai-proxy usage: failed to record the incomplete request"
                );
            }
        });
}
