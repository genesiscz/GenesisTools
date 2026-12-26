import { json2md } from "@genesiscz/utils/json2md";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { localTime, type Turn, transcriptBlocks } from "@genesiscz/utils/transcribe/render";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";

const UNCONFIRMED_MARK = "°";
export const UNCONFIRMED_LEGEND = `${UNCONFIRMED_MARK} after a name: no person confirmed it.`;

/**
 * One mark on the name of each line that only the source's own label or an agent stands behind. `unconfirmed` counts
 * those lines per name and is empty when there is none, so such a transcript renders as it did before.
 */
export function markUnconfirmed(entries: TranscriptEntry[]): {
    entries: TranscriptEntry[];
    unconfirmed: Array<{ name: string; lines: number }>;
} {
    const counts = new Map<string, number>();
    const marked = entries.map((entry) => {
        if (entry.authority !== "agent" && entry.authority !== "provider") {
            return entry;
        }

        counts.set(entry.speaker, (counts.get(entry.speaker) ?? 0) + 1);
        return { ...entry, speaker: `${entry.speaker}${UNCONFIRMED_MARK}` };
    });
    return { entries: marked, unconfirmed: [...counts].map(([name, lines]) => ({ name, lines })) };
}

export interface TranscriptDocumentInput {
    record: Pick<MeetingRecord, "id" | "title" | "start" | "project" | "sources">;
    turns: Turn[];
    /** The people after the corrections, with their line counts; an open speaker mark is not a speaker. */
    speakers: Array<{ name: string; lines: number }>;
    /** The people a guess mark (`[Name: 60 %]`) names while its question is open, with their line counts. */
    guesses: Array<{ name: string; lines: number }>;
    unattributed: Array<{ name: string; lines: number }>;
    /** The names `markUnconfirmed` marked in `turns`, with their line counts; the document explains the mark. */
    unconfirmed?: Array<{ name: string; lines: number }>;
    /** Sentences about the whole transcript, above its first turn. */
    notes?: readonly string[];
    frontmatter: boolean;
    timestamps: boolean;
    playLink?: (startSec: number) => string | null;
}

/** The `tools meetings transcript` Markdown file: front matter, the title and the turns. */
export function transcriptDocument(input: TranscriptDocumentInput): string {
    const { record, turns, speakers, guesses, unattributed, unconfirmed = [] } = input;
    const blocks = [
        ...(input.notes ?? []).map((note) => ({ p: `*${note}*` })),
        ...transcriptBlocks(turns, input.timestamps, { playLink: input.playLink }),
    ];

    return json2md(unconfirmed.length > 0 ? [{ p: `*${UNCONFIRMED_LEGEND}*` }, ...blocks] : blocks, {
        title: record.title || "Untitled meeting",
        ...(input.frontmatter
            ? {
                  frontmatter: {
                      title: record.title,
                      meeting: localTime(record.start),
                      ...(record.project ? { project: record.project } : {}),
                      meeting_id: record.id,
                      sources: Object.keys(record.sources),
                      speakers: Object.fromEntries(speakers.map((speaker) => [speaker.name, speaker.lines])),
                      ...(unconfirmed.length > 0
                          ? { unconfirmed: Object.fromEntries(unconfirmed.map((one) => [one.name, one.lines])) }
                          : {}),
                      // A guess is not a named person: files written before 2026-11-24 listed guesses under speakers.
                      ...(guesses.length > 0
                          ? { guesses: Object.fromEntries(guesses.map((guess) => [guess.name, guess.lines])) }
                          : {}),
                      ...(unattributed.length > 0
                          ? {
                                unattributed: Object.fromEntries(
                                    unattributed.map((speaker) => [speaker.name, speaker.lines])
                                ),
                            }
                          : {}),
                  },
              }
            : {}),
    });
}
