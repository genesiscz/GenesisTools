import type { Logger, StepContext } from "@app/bazar/lib/pipeline/define";
import { createPacedHttp, type PacingStore } from "@app/bazar/lib/pipeline/pacing";
import type { RequestRecorder } from "@app/bazar/lib/pipeline/request-log";
import type { PacingConfig } from "@app/bazar/lib/sources/types";
import { logger } from "@genesiscz/utils/logger";

/** A StepContext that owns its paced fetcher: close() releases it once the run is done with the source. */
export interface BazarStepContext extends StepContext {
    close(): Promise<void>;
}

function stepLogger(source: string): Logger {
    const log = logger.child({ component: `bazar:${source}` });
    return {
        debug: (message, data) => log.debug(data ?? {}, message),
        info: (message, data) => log.info(data ?? {}, message),
        warn: (message, data) => log.warn(data ?? {}, message),
    };
}

/**
 * The one way to build a StepContext outside tests: the source's paced fetcher behind the persisted gap and
 * cooldown (the store), the run deadline as the signal, and a logger tagged with the source.
 */
export function createStepContext(input: {
    source: string;
    pacing: PacingConfig;
    store: PacingStore;
    signal: AbortSignal;
    now?: () => Date;
    recorder?: RequestRecorder;
    runId?: number | null;
    timeoutMs?: number;
}): BazarStepContext {
    const now = input.now ?? (() => new Date());
    const http = createPacedHttp({
        source: input.source,
        pacing: input.pacing,
        store: input.store,
        signal: input.signal,
        now,
        recorder: input.recorder,
        runId: input.runId,
        timeoutMs: input.timeoutMs,
    });
    return {
        source: input.source,
        http,
        now,
        signal: input.signal,
        log: stepLogger(input.source),
        close: () => http.close(),
    };
}
