import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { VoiceSample } from "@genesiscz/utils/meetings/voice-library";

/** The guesses that rest on a voice sample. A sample that supported no guess takes none away (ADR 0123). */

type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

/** Whether the engine that checks each sample made this guess (`GroupNaming`). An older guess took every saved sample. */
function comparedWithCheckedSamples(item: RangeItem): boolean {
    return item.evidence?.band !== undefined;
}

/** The open guesses of a record that one of these samples could have supported, as its speaker, rival or candidate. */
export function guessesOnSamples(
    record: MeetingRecord,
    options: {
        samples: readonly VoiceSample[];
        /** Whether a guess may count this sample at all. Asked only for a guess that depends on the answer. */
        usable: (sample: VoiceSample) => boolean;
        names: (name: string, sample: VoiceSample) => boolean;
    }
): RangeItem[] {
    const written = Date.parse(record.history.at(-1)?.at ?? record.createdAt);
    const samples = options.samples.filter(({ confirmedAt }) => Date.parse(confirmedAt) <= written);
    return record.items.filter((item): item is RangeItem => {
        if (
            samples.length === 0 ||
            item.kind !== "speaker-range" ||
            item.status !== "suggested" ||
            !item.rules.includes(MeetingRule.VoiceEmbedding)
        ) {
            return false;
        }

        const next = item.evidence?.next;
        const rival =
            next && typeof next === "object" && "person" in next && typeof next.person === "string"
                ? next.person
                : undefined;
        const names = [item.speaker, rival, ...(item.candidates ?? [])].filter((name) => name !== undefined);
        return samples.some(
            (sample) =>
                names.some((name) => options.names(name, sample)) &&
                (!comparedWithCheckedSamples(item) || (sample.meeting !== record.id && options.usable(sample)))
        );
    });
}
