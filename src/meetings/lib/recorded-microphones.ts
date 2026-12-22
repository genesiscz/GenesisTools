import type { RecordingBlock } from "@genesiscz/utils/meetings/record";
import { microphoneReasonText } from "@genesiscz/utils/screen-recorder/microphone";

/** More changes than this are counted, not listed: a loose plug can make dozens. */
const LISTED = 6;

/**
 * The microphones a recording used and where it heard the person very quietly, one sentence each. `clock` writes a wall
 * time the way the reader's other times are written.
 */
export function microphoneSentences(
    recording: Pick<RecordingBlock, "microphones" | "quietSpans"> | undefined,
    clock: (iso: string) => string
): string[] {
    const rows = recording?.microphones ?? [];
    const used = rows
        .slice(0, LISTED)
        .map(({ at, name, reason }, index) =>
            index === 0
                ? `Recorded with ${name} (${microphoneReasonText(reason)}).`
                : `From ${clock(at)} with ${name} (${microphoneReasonText(reason)}).`
        );
    const more = rows.length - used.length;
    return [
        ...used,
        ...(more > 0 ? [`It changed ${more} more ${more === 1 ? "time" : "times"}.`] : []),
        ...(recording?.quietSpans ?? []).map(
            ({ from, to, dropDb }) =>
                `From ${clock(from)} to ${clock(to)} the microphone heard the voice very quietly, ${dropDb} dB under its usual level.`
        ),
    ];
}
