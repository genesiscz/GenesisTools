import { isDeepStrictEqual } from "node:util";
import { nameKey } from "@genesiscz/utils/meetings/people";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { type MeetingItem, type MeetingRecord, speakerVoices } from "@genesiscz/utils/meetings/record";
import type { JournalEntry } from "./decision-actions";

export type MeetingExport = NonNullable<MeetingRecord["exports"]>[number];

/** Keeps one entry per file: what was written there last. */
export function recordExport(record: MeetingRecord, entry: MeetingExport): void {
    record.exports = [...(record.exports ?? []).filter((known) => known.path !== entry.path), entry];
}

/** The commands that change shown names and write no journal entry. */
const UNJOURNALED = new Set(["voices correct"]);

/** What a speaker range shows: a rejected one shows nothing. */
function shownName(item: MeetingItem | undefined) {
    if (item?.kind !== "speaker-range" || item.status === "rejected") {
        return undefined;
    }

    const { status, label, fromSec, toSec, speaker, segments } = item;
    return { status, label, fromSec, toSec, speaker, segments };
}

function changesName(entry: JournalEntry): boolean {
    return (
        entry.labels.length > 0 ||
        (entry.assignments?.length ?? 0) > 0 ||
        entry.changes.some(({ before, after }) => !isDeepStrictEqual(shownName(before), shownName(after)))
    );
}

/** Every name the record gives a person, as `nameKey` compares them. */
function nameKeys(record: MeetingRecord): Set<string> {
    const names = [
        ...record.participants.flatMap((person) => [person.name, ...(person.aliases ?? [])]),
        ...Object.values(record.speakers.labels),
        ...(record.speakers.assignments ?? []).flatMap((assignment) => assignment.person ?? []),
        ...record.items.flatMap((item) => (item.kind === "speaker-range" && item.speaker ? [item.speaker] : [])),
    ];
    return new Set(names.flatMap(speakerVoices).map(nameKey));
}

/**
 * When a decision last changed the name of a speaker: an answer, a confirm, a rejection or an undo of a range, an
 * assignment, a rename, a correction of the voice library, or a people merge of somebody in the meeting. A run of the
 * engine that only adds guesses is no change: nobody decided anything.
 */
export function speakersChangedAt(input: {
    record: MeetingRecord;
    journal: readonly JournalEntry[];
    merges: readonly PeopleMerge[];
}): string | undefined {
    const { record, journal, merges } = input;
    const names = nameKeys(record);
    const times = [
        ...journal.filter(changesName).map((entry) => entry.at),
        // A record from before the journal keeps only the time of its last decision.
        ...record.items.flatMap((item) => (item.kind === "speaker-range" && item.decidedAt ? [item.decidedAt] : [])),
        ...(record.speakers.assignments ?? []).map((assignment) => assignment.at),
        ...record.history.filter((entry) => UNJOURNALED.has(entry.command)).map((entry) => entry.at),
        ...merges
            .filter((merge) =>
                merge.people.some((person) => names.has(nameKey(person.name)) || names.has(nameKey(person.email ?? "")))
            )
            .map((merge) => merge.at),
    ];
    return times.reduce<string | undefined>(
        (last, at) => (last === undefined || Date.parse(at) > Date.parse(last) ? at : last),
        undefined
    );
}

/** The exports written before `changedAt`: a name in them can be one that was corrected since. */
export function exportsBefore(record: MeetingRecord, changedAt: string | undefined): MeetingExport[] {
    return changedAt === undefined
        ? []
        : (record.exports ?? []).filter((entry) => Date.parse(entry.at) < Date.parse(changedAt));
}
