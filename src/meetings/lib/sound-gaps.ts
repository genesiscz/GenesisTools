import { join } from "node:path";
import { ENERGY_BLOCKS_PER_SEC, readCachedChannelEnergy } from "@genesiscz/utils/meetings/energy";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { EvidenceSpan, MeetingEvidence, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { spokenWords } from "@genesiscz/utils/transcribe/channel-words";
import type { LineShift } from "@genesiscz/utils/transcribe/line-places";
import type { Seat } from "./sound";
import { recordSourceAudio } from "./source-audio";

/** A side that is quiet for less is a pause of the file, not a part that is gone. */
const MIN_GAP_SEC = 60;
/** A block under this has no sound at all: a silent room is louder. */
const NO_SOUND = 1;
/**
 * So many words a minute of a side, in a stretch without its sound, prove that sound is missing. In a recording with a
 * muted microphone the recognizer wrote up to 10 a minute there, most of them echo of the call; lost speech had 40.
 */
const MIN_WORDS_PER_MIN = 20;

const SEATS = { mic: "mic", call: "system" } as const;

/** The stretches of at least `MIN_GAP_SEC` in which a channel is filled with zeros. */
function zeroSpans(channel: Float32Array): EvidenceSpan[] {
    const spans: EvidenceSpan[] = [];

    for (let from = 0; from < channel.length; ) {
        let to = from;

        while (to < channel.length && channel[to]! < NO_SOUND) {
            to++;
        }

        if (to - from >= MIN_GAP_SEC * ENERGY_BLOCKS_PER_SEC) {
            spans.push({ fromSec: from / ENERGY_BLOCKS_PER_SEC, toSec: to / ENERGY_BLOCKS_PER_SEC });
        }

        from = to + 1;
    }

    return spans;
}

/**
 * Where a source's own sound file lacks one side, although it is as long as the meeting: the side is filled with zeros
 * while its words go on, or the lines prove that sound was lost. A side that is silent because nobody spoke there is
 * whole. Reads the saved loudness only.
 */
export function soundGaps(options: {
    store: MeetingStore;
    record: MeetingRecord;
    source: Pick<TranscriptSource, "sourceLayout">;
    evidence: MeetingEvidence | null;
    shifts: readonly LineShift[];
    lengthSec: number;
}): Record<Seat, EvidenceSpan[]> {
    const { store, record, source, evidence, shifts, lengthSec } = options;
    const audio = recordSourceAudio(record);
    const path = evidence?.audioPath;
    const energy = path
        ? readCachedChannelEnergy(join(store.folder(record.id), "evidence", "energy.bin"), path)
        : undefined;
    const calibrated = record.evidence?.channels?.layout;
    const layout = calibrated && calibrated !== "unknown" ? calibrated : source.sourceLayout;
    const micLeft = layout === "left-mic";
    const gapsOf = (seat: Seat): EvidenceSpan[] => {
        const channel = SEATS[seat];
        const segments = evidence?.segments.filter((one) => one.channel === channel) ?? [];
        const silent = energy && layout ? zeroSpans((seat === "mic") === micLeft ? energy.left : energy.right) : [];
        const spoken = silent.filter(({ fromSec, toSec }) => {
            const said = segments.filter((one) => one.startSec >= fromSec && one.endSec <= toSec);
            const words = said.reduce((sum, { text }) => sum + spokenWords(text ?? "").length, 0);
            return words / ((toSec - fromSec) / 60) >= MIN_WORDS_PER_MIN;
        });
        const lost = (audio?.placed?.shifts ?? shifts).filter((one) => one.channel === channel);

        if (audio?.placed) {
            return [
                ...spoken,
                ...lost.map(({ fromSec, shiftSec }, index) => ({
                    fromSec: fromSec + (lost[index - 1]?.shiftSec ?? 0),
                    toSec: fromSec + shiftSec,
                })),
            ];
        }

        // The file as the source wrote it is short by the last shift, and has nothing at its end.
        const missing = path ? Math.max(0, ...lost.map(({ shiftSec }) => shiftSec)) : 0;
        return missing > 0 ? [...spoken, { fromSec: lengthSec - missing, toSec: lengthSec }] : spoken;
    };
    return { mic: gapsOf("mic"), call: gapsOf("call") };
}
