import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { VoiceSample } from "@genesiscz/utils/meetings/voice-library";

/**
 * The guesses that rest on a voice sample that its person lost (ADR 0123). Such a guess stays on its line, open and
 * marked, until a run compares the voice of that line again: a meeting whose voices are not saved gets no run by itself,
 * and a deleted guess would never come back there.
 */

type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

/** `evidence.note` of a guess that a run has to make again. */
export const GUESS_LOST_NOTE = "a voice sample behind this guess was corrected or taken back after it was made";
/** `evidence.retired` of such a guess that a run did not make again. */
export const LOST_GUESS_RETIREMENT = "the voice samples that are left do not give this name";

/** Whether the engine that checks each sample made this guess (`GroupNaming`). An older guess took every saved sample. */
function comparedWithCheckedSamples(item: RangeItem): boolean {
    return item.evidence?.band !== undefined;
}

/** The open guesses of a record that one of these samples could have supported, as its speaker, rival or candidate. */
export function guessesOnSamples(
    record: MeetingRecord,
    options: {
        samples: readonly VoiceSample[];
        /** Whether a guess of this record may count this sample at all. Asked only for a guess that depends on it. */
        usable: (sample: VoiceSample, record: MeetingRecord) => boolean;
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
                (!comparedWithCheckedSamples(item) || (sample.meeting !== record.id && options.usable(sample, record)))
        );
    });
}

/** The guess as an open one that shows with its percentage, whatever that is. */
export function openGuess(item: RangeItem): void {
    item.evidence = { ...item.evidence, reviewOnly: true, note: GUESS_LOST_NOTE };
}

/**
 * Takes away the marked guesses that this run did not make again, on the lines whose voice it compared. A guess that it
 * made again has new evidence, without the mark.
 */
export function retireLostGuesses(items: readonly MeetingItem[], compared: (line: number) => boolean): void {
    for (const item of items) {
        const line = item.evidence?.transcriptLine;
        if (
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            item.evidence?.note === GUESS_LOST_NOTE &&
            typeof line === "number" &&
            compared(line)
        ) {
            item.status = "rejected";
            item.evidence = { ...item.evidence, retired: LOST_GUESS_RETIREMENT };
        }
    }
}
