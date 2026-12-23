/** The truth of a meeting for the speaker benchmarks: the lines a person decided, from the record alone. */
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { LINE_AT_TOLERANCE_SEC, type TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { itemLines } from "../../../src/meetings/lib/listen-answers";

export type Range = Extract<MeetingItem, { kind: "speaker-range" }>;

export interface TruthLine {
    index: number;
    speaker: string;
    via: string;
    item?: string;
    rank: number;
    at: string;
    /** One act of a person: the decision's token, else the time of the decision. One answer can name many lines. */
    answer: string;
    /** How many lines that act named, also the lines another decision named again later. */
    answerLines: number;
}

export function isRange(item: MeetingItem): item is Range {
    return item.kind === "speaker-range";
}

/** The truth of a meeting: per source line the person a person decided, and the people a person ruled out. */
export function collectTruth(options: {
    record: Pick<MeetingRecord, "items" | "speakers">;
    lines: TranscriptLines;
    relayed: ReadonlySet<string>;
}): {
    truth: Map<number, TruthLine>;
    not: Map<number, string[]>;
    items: Set<string>;
    conflicts: number;
} {
    const { record, lines, relayed } = options;
    /** `speaker: null`: a person withdrew the single name of the line. */
    const found: Array<Omit<TruthLine, "answerLines" | "speaker"> & { speaker: string | null }> = [];
    const not = new Map<number, string[]>();
    const items = new Set<string>();

    for (const item of record.items) {
        if (!isRange(item) || !item.speaker || item.voices) {
            continue;
        }

        const actor = item.decision?.actor?.kind;
        const person = isPersonActor(actor) || relayed.has(item.id);
        const answered = item.rules.includes(MeetingRule.User);

        if (item.status === "rejected") {
            if (person) {
                items.add(item.id);
                for (const line of itemLines(item, lines)) {
                    not.set(line.index, [...(not.get(line.index) ?? []), item.speaker]);
                }
            }
            continue;
        }

        // An answer that was copied to a look-alike line: nobody decided that line.
        const copied = item.status === "suggested" && item.evidence?.propagatedFrom !== undefined;
        if (!(item.status === "confirmed" && person) && (!answered || copied)) {
            continue;
        }

        items.add(item.id);
        const via =
            item.status === "confirmed" && person
                ? `confirmed:${relayed.has(item.id) ? "relayed" : actor}`
                : "user-answer";
        for (const line of itemLines(item, lines)) {
            found.push({
                index: line.index,
                speaker: item.speaker,
                via,
                item: item.id,
                rank: item.status === "confirmed" && person ? 2 : 1,
                at: item.decidedAt ?? item.suggestedAt ?? "",
                answer: item.decision?.token ?? item.decidedAt ?? item.suggestedAt ?? item.id,
            });
        }
    }

    for (const assignment of record.speakers.assignments ?? []) {
        const matched = lines
            .startingBetween(assignment.fromSec - LINE_AT_TOLERANCE_SEC, assignment.toSec + LINE_AT_TOLERANCE_SEC)
            .filter(
                ({ entry, index }) =>
                    entry.speaker === assignment.label &&
                    (assignment.transcriptLine === undefined || assignment.transcriptLine === index)
            );
        for (const { index } of matched) {
            found.push({
                index,
                speaker: assignment.person ?? null,
                via: "assignment",
                rank: 3,
                at: assignment.at,
                answer: assignment.at,
            });
        }
    }

    const named = new Map<string, Set<number>>();
    for (const line of found) {
        const own = named.get(line.answer) ?? new Set<number>();
        own.add(line.index);
        named.set(line.answer, own);
    }

    const truth = new Map<number, TruthLine>();
    let conflicts = 0;
    for (const line of found.sort((a, b) => a.rank - b.rank || a.at.localeCompare(b.at))) {
        if (line.speaker === null) {
            truth.delete(line.index);
            continue;
        }

        const earlier = truth.get(line.index);
        if (earlier && !sameName(earlier.speaker, line.speaker)) {
            conflicts += 1;
        }
        truth.set(line.index, { ...line, speaker: line.speaker, answerLines: named.get(line.answer)!.size });
    }

    for (const [index, names] of not) {
        const decided = truth.get(index);
        const left = names.filter((name) => !decided || !sameName(name, decided.speaker));
        if (left.length) {
            not.set(index, left);
        } else {
            not.delete(index);
        }
    }

    return { truth, not, items, conflicts };
}
