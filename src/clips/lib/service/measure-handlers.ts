import { RpcError } from "@genesiscz/utils/rpc/errors";
import { z } from "zod";
import { buildActivity } from "../activity";
import { readCandidates } from "../candidates";
import { findCandidates } from "../find";
import { type MeasureInput, measureRecording, planMeasure } from "../measure/measure";
import { ASK_FROM_SEC, MEASURE_GROUPS, type MeasureGroup, type MeasurePlan, planSentence } from "../measure/plan";
import { readSignals } from "../measure/results";
import { loadSettings } from "../prepare/settings";
import type { HandlerContext } from "./handlers";
import { streamName } from "./job-names";
import type { JobQueue } from "./jobs";
import { type Changed, CLIPS_ERRORS, type Job } from "./protocol";

/** What reaches the network and the app; a test passes a fake. */
export interface MeasuringDeps {
    plan(input: MeasureInput): Promise<MeasurePlan>;
    run(input: MeasureInput & { onProgress(fraction: number): void }): Promise<void>;
    /** Puts the new signals into the timeline and the candidates of the recording. */
    refresh(url: string, signal: AbortSignal): Promise<void>;
}

/** As many as the timeline numbers. */
const CANDIDATES = 30;

export const LIVE_MEASURING: MeasuringDeps = {
    plan: (input) => planMeasure(input),
    run: async ({ onProgress, ...input }) => {
        await measureRecording({ ...input, onProgress: ({ fraction }) => onProgress(fraction) });
    },
    refresh: async (url, signal) => {
        await findCandidates({ url, limit: CANDIDATES, sound: true, signal });
        await buildActivity({ url, signal });
    },
};

const measureParams = z.object({
    ...{ vodId: z.string(), url: z.string(), maxLoad: z.number(), say: z.string() },
    groups: z.array(z.enum(MEASURE_GROUPS)),
});

interface MeasureRequest {
    vodId: string;
    groups: MeasureGroup[];
    planOnly?: true;
    confirmed?: true;
}

export interface MeasureAnswer {
    plan: MeasurePlan & { say: string };
    /** Null while the plan waits for a yes. */
    job: Job | null;
}

const notFound = (message: string) => new RpcError(CLIPS_ERRORS.notFound, message);

/** The two methods of the window's "Measure" button. */
export function measureHandlers({
    jobs,
    changed,
    measuring,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    measuring: MeasuringDeps;
}) {
    const urlOf = (vodId: string) => {
        const file = readCandidates(vodId);

        if (!file) {
            throw notFound(`No recording ${vodId}: open it first`);
        }

        return file.vod.url;
    };
    jobs.handle("recording.measure", measureParams, async ({ vodId, say, ...input }, { signal, progress }) => {
        progress(0, say);
        await measuring.run({ ...input, signal, onProgress: (done) => progress(done) });
        await measuring.refresh(input.url, signal);
        changed({ what: "recording", id: vodId });
        return { vodId };
    });
    return {
        "recording.measure": async (
            { vodId, groups, planOnly, confirmed }: MeasureRequest,
            { by }: HandlerContext
        ): Promise<MeasureAnswer> => {
            const url = urlOf(vodId);
            const { maxLoad } = await loadSettings();
            const plan = await measuring.plan({ url, groups, maxLoad });
            const told = { ...plan, say: planSentence(plan) };

            if (planOnly || (plan.seconds >= ASK_FROM_SEC && !confirmed)) {
                return { plan: told, job: null };
            }

            const job = jobs.add({
                kind: "recording.measure",
                label: `Looking through ${streamName(vodId)}`,
                target: { vodId },
                params: { vodId, url, groups, maxLoad, say: planSentence(plan) },
                by: by(),
            });
            return { plan: told, job };
        },
        "recording.signals": ({ vodId }: { vodId: string }) => {
            const file = readSignals(vodId);

            if (!file) {
                throw notFound(`Nobody measured ${vodId} yet: run recording.measure`);
            }

            return file;
        },
    };
}
