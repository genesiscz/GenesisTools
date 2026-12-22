import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import type { EvidenceSpan } from "@genesiscz/utils/meetings/sources";
import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";

export const CALL_READINGS_FILE = "call-readings.jsonl";

/**
 * The saved readings of the call's window on the transcript clock; undefined when the recording kept none.
 * Stub: the recorder reads no call window yet, so no recording has any.
 */
export function readOwnReadings(
    _folder: string,
    _timelineZeroMs: number
):
    | { speaking: SpeakingObservation[]; coverage: EvidenceSpan[]; platform?: MeetingPlatformId; people: string[] }
    | undefined {
    return undefined;
}
