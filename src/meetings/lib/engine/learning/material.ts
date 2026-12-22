import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import {
    sourceClockMs,
    type VoicePrint,
    type VoiceSample,
    voicePrintSchema,
} from "@genesiscz/utils/meetings/voice-library";
import { isObject } from "@genesiscz/utils/object";

type Cut = Pick<VoicePrint, "sourceSha" | "track" | "seat" | "fromSec" | "toSec">;

/** The part of a line that the sampler offers as its voice sample, when that is not the whole line. */
export interface VoiceStretch {
    /** The window key of the stretch. It is never equal to a key of a whole line. */
    readonly key: string;
    readonly fromSec: number;
    readonly toSec: number;
    /** The voice group that speaks the stretch, as a range names it (`HeardVoice.group`). */
    readonly group: string;
}

/**
 * What an item keeps about the voice sample of its line (`evidence.cleanWindow`): the key of a clean whole line, or the
 * stretch of a line that is not clean from end to end. `false` says that the line gives no sample. A build from before
 * the stretches compares the value with a key, so it refuses a stretch.
 */
export type CleanWindow = string | VoiceStretch;

/** Bind a measured interval to its physical side and source line. No name or vector is part of the key. */
export function windowKey(cut: Cut, lineKey: string, channel: 0 | 1, speech: "whole-line" | "stretch" = "whole-line") {
    return sha256Json([
        speech === "stretch" ? "stretch-speech/1" : "complete-speech/1",
        cut.sourceSha,
        channel,
        cut.track,
        cut.seat,
        cut.fromSec,
        cut.toSec,
        lineKey,
    ]);
}

/** The stretch that an item keeps as its line's sample. Undefined for a whole line, no sample, and an older item. */
export function stretchOf(item: Pick<MeetingItem, "evidence"> | undefined): VoiceStretch | undefined {
    const kept = item?.evidence?.cleanWindow;
    if (
        !isObject(kept) ||
        typeof kept.key !== "string" ||
        typeof kept.fromSec !== "number" ||
        typeof kept.toSec !== "number" ||
        typeof kept.group !== "string"
    ) {
        return undefined;
    }

    return { key: kept.key, fromSec: kept.fromSec, toSec: kept.toSec, group: kept.group };
}

/** Whether an item's clean window is the very interval that a print was cut from. */
export function provesCut(
    item: Pick<MeetingItem, "evidence">,
    { cut, lineKey, channel }: { cut: Cut; lineKey: string; channel: 0 | 1 }
): boolean {
    const stretch = stretchOf(item);
    return stretch
        ? stretch.key === windowKey(cut, lineKey, channel, "stretch")
        : item.evidence?.cleanWindow === windowKey(cut, lineKey, channel);
}

export function learningMaterialDigest(sample: VoiceSample, model: string) {
    return sha256Json([
        model,
        sample.id,
        sample.owner,
        sample.project,
        voicePrintSchema.parse(sample),
        sample.source,
        sourceClockMs(sample.source),
    ]);
}
