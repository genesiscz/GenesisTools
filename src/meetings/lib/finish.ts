import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { z } from "zod";
import type { TurnCheck } from "./compute/TurnCheck";
import type { RecordingEvidence } from "./engine/diarization/RecordingEvidence";
import { describeMode, type ResolvedMode, resolveMode } from "./engine/modes/resolve";
import { blindReviewPacketSchema, blindReviewSubmissionSchema } from "./engine/review/blind";

const { log } = logger.scoped("meetings-finish");

/**
 * The modes `finish` can run. `legacy` and `guarded` bind the `authored` publication, which only the manual polish
 * command writes (`AuthoredPublication`), so a meeting that saves one of them is refused with the command that changes
 * it (docs/adr/0073-meetings-mode-per-project.md).
 */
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
    // Without a mode, the saved one decides; `finishMeeting` refuses a review whose resolved mode is not three-pass.
    .refine((params) => !params.review || params.mode !== "automatic", "A review requires three-pass mode.");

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
    /** What `engine.afterFinish` did after this finish; absent when it is off or the mode is not automatic. */
    summary: z.strictObject({ state: z.enum(["made", "kept", "refused"]), text: z.string() }).optional(),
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
    /** The meetings config whose project modes apply (tests pass one); the config file by default. */
    config?: () => Promise<MeetingsConfig>;
    signal?: AbortSignal;
    /** Notify the local service once on a real record write, including a write followed by interrupted publication. */
    onCommit?: (meeting: string) => void;
}

/**
 * The mode a finish runs: `resolveMode` over the meeting the ref names; an unknown ref keeps finish's default. The CLI
 * calls it too, to say where the mode of a receipt came from.
 */
export async function finishMode(
    input: Pick<FinishParams, "ref" | "mode">,
    context: FinishContext
): Promise<ResolvedMode> {
    const record = context.store.resolve(input.ref);

    if (!record) {
        return resolveMode({ command: "finish", flag: input.mode, record: {}, config: { projects: {} } });
    }

    const config = await (context.config?.() ?? new MeetingsConfigStore().read());
    return resolveMode({ command: "finish", flag: input.mode, record, config });
}

/**
 * One intent per payload. Submitting a blind answer uses a new intent and the first call's packet binding. Without a
 * `mode` the meeting's saved mode decides, then its project's, then `automatic`. A saved mode finish cannot run is
 * refused with the command that changes it, never replaced by another mode in silence. A retry of an intent runs the
 * mode that its receipt was made with, whatever is saved now.
 */
export async function finishMeeting(params: FinishParams, context: FinishContext): Promise<FinishResult> {
    const input = finishParamsSchema.parse(params);
    const { hasReceipt, receiptMode, runFinishIntent } = await import("./finish-intent");
    const claimed = input.mode ?? receiptMode(input, context);
    const resolved = await finishMode({ ref: input.ref, mode: claimed }, context);
    const runnable = mode.safeParse(resolved.mode);

    if (!runnable.success) {
        throw new Error(
            `finish cannot run mode ${describeMode(resolved)}: ${resolved.mode} publishes only through the manual polish command. ` +
                `Save a mode finish runs (${mode.options.join(" or ")}): ${toolCommand("meetings mode", input.ref, "automatic")}` +
                (resolved.from === "project"
                    ? ` for this meeting, or ${toolCommand("meetings projects mode", resolved.project ?? "<project>", "automatic")} for the project`
                    : "") +
                `. Or pass --mode automatic for this call.`
        );
    }

    if (input.review && runnable.data !== "three-pass") {
        throw new Error(`A review requires three-pass mode; this finish runs ${describeMode(resolved)}.`);
    }

    const record = input.review ? undefined : context.store.resolve(input.ref);

    // A retry answers from its receipt, so it changes nothing: moved lines would no longer match it.
    if (record && !hasReceipt(input.intent, context)) {
        // Before the finish reads the record: names given to lines at a wrong time would be names of other lines.
        const { repairLinesBefore } = await import("./line-repair");
        await repairLinesBefore(context.store, record);
    }

    const result = await runFinishIntent({ ...input, mode: runnable.data }, context);

    // The finish is saved and published by now, so a failure here must not turn its result into an error.
    try {
        const { settleSharedVoices } = await import("./shared-voices/settle");
        await settleSharedVoices({
            store: context.store,
            config: await (context.config?.() ?? new MeetingsConfigStore().read()),
        });
    } catch (error) {
        log.warn(
            { error, ref: input.ref },
            "the finish is saved; its unknown voices were not compared with other meetings"
        );
    }

    return result;
}
