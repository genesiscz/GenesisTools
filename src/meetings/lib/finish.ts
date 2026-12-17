import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { z } from "zod";
import type { TurnCheck } from "./compute/TurnCheck";
import type { RecordingEvidence } from "./engine/diarization/RecordingEvidence";
import { blindReviewPacketSchema, blindReviewSubmissionSchema } from "./engine/review/blind";

export const FINISH_MODES = ["automatic", "three-pass"] as const;
const mode = z.enum(FINISH_MODES);
const ref = z.string().trim().min(1);
const intent = z.string().min(1).max(256).regex(/^\S+$/);

export const finishParamsSchema = z
    .strictObject({
        ref,
        intent,
        mode: mode.optional(),
        review: blindReviewSubmissionSchema.optional(),
    })
    .refine((params) => !params.review || params.mode === "three-pass", "A review requires three-pass mode.");

export const finishResultSchema = z.strictObject({
    ref,
    intent,
    mode,
    status: z.enum(["complete", "partial", "conflict", "cancelled", "review"]),
    reasons: z.array(z.string()),
    committed: z.boolean(),
    document: z
        .strictObject({ path: z.string().min(1), digest: z.string().regex(/^[a-f0-9]{64}$/), version: z.literal(1) })
        .optional(),
    packet: blindReviewPacketSchema.optional(),
});

export type FinishParams = z.infer<typeof finishParamsSchema>;
export type FinishResult = z.infer<typeof finishResultSchema>;
export interface FinishContext {
    /** Local comparison capability. Never accepted in the RPC payload. */
    speakerEvidence?: RecordingEvidence | TurnCheck;
    /** Side comparison after a new publication. Neither the request nor a retry can start one. */
    excerptTrial?: import("./engine/authoring/ExcerptRanker").ExcerptTrial;
    onSelection?: (report: import("./engine/authoring/ExcerptRanker").SelectionReport) => void;
    capture?: import("./engine/diarization/RecordingCapture").RecordingCapture;
    /** Local observation hook. The blind packet never carries a model observation. */
    onRecording?: (report: import("./engine/input/RecordingInputs").RecordingReport) => void;
    store: MeetingStore;
    signal?: AbortSignal;
    /** Notify the local service once on a real record write, including a write followed by interrupted publication. */
    onCommit?: (meeting: string) => void;
}

/** One intent per payload. Submitting a blind answer uses a new intent and the first call's packet binding. */
export async function finishMeeting(params: FinishParams, context: FinishContext): Promise<FinishResult> {
    const input = finishParamsSchema.parse(params);
    const { runFinishIntent } = await import("./finish-intent");
    return runFinishIntent({ ...input, mode: input.mode ?? "automatic" }, context);
}
