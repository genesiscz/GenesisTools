import type { SourceConfig } from "@app/bazar/lib/config/types";
import type { BazarStepContext } from "@app/bazar/lib/pipeline/context";
import type { ReadDepth, StepContext } from "@app/bazar/lib/pipeline/define";
import type { PacingStore } from "@app/bazar/lib/pipeline/pacing";
import type { SourceRead } from "@app/bazar/lib/pipeline/read";
import type { RequestRecorder } from "@app/bazar/lib/pipeline/request-log";
import type { Classification, ClassifierInput, ProductProfile } from "@app/bazar/lib/profiles/types";
import type { Source } from "@app/bazar/lib/sources/types";
import type { DispatchReport } from "@genesiscz/utils/notifications";
import type { NotificationEvent } from "@genesiscz/utils/notifications/types";

export type AnyProfile = ProductProfile<string>;
export type Classifier = (profile: AnyProfile, input: ClassifierInput) => Classification<string>;

export interface RunReadInput {
    source: Source;
    query: unknown;
    options: unknown;
    route: string;
    depth: ReadDepth;
    /** Above this share of skipped rows the read becomes schema_changed (config global.run.maxSkipShare). */
    maxSkipShare?: number;
}

export type ReadRunner = (input: RunReadInput, ctx: StepContext) => Promise<SourceRead>;

export type Dispatch = (event: NotificationEvent) => Promise<DispatchReport>;

/**
 * Everything the engine calls outside the store. The CLI passes the real table (engine/deps.ts); tests pass fakes,
 * so no test imports a source module or touches the network.
 */
export interface EngineDeps {
    sources: Readonly<Record<string, Source>>;
    profiles: Readonly<Record<string, AnyProfile>>;
    runRead: ReadRunner;
    classify: Classifier;
    /** A StepContext for one source: its paced fetcher behind the persisted gap and cooldown. The engine closes it. */
    context(input: {
        source: Source;
        config: SourceConfig;
        pacing: PacingStore;
        signal: AbortSignal;
        /** Every fetch of the run, logged in full (file, index row, day-log line). */
        recorder: RequestRecorder;
        runId: number | null;
        timeoutMs: number;
    }): BazarStepContext;
    dispatch: Dispatch;
    toolVersion: string;
}

export type ReclassifyCause = "ladder_version" | "edited" | "detail_fetched" | "verdict";
