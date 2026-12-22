import { existsSync } from "node:fs";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { DecisionJournal } from "./decision-journal";
import { exportsBefore, type MeetingExport, speakersChangedAt } from "./export-age";
import { screenPauses } from "./recording-pauses";
import { type LostSound, lostSound } from "./sound-loss";
import { voiceReadiness } from "./voice-readiness";

export interface OlderExport extends MeetingExport {
    /** The later moment at which a decision last changed the name of a speaker. */
    speakersChangedAt: string;
    /** The file is not at its path any more: it was moved or removed. */
    missing?: true;
}

/** The files that hold older names than the meeting does. Reads the journal only when the meeting has a file. */
function olderExports(record: MeetingRecord, store: MeetingStore): OlderExport[] {
    if (!record.exports?.length) {
        return [];
    }

    const changedAt = speakersChangedAt({
        record,
        journal: new DecisionJournal({ store }).read(record.id),
        merges: new PeopleBook({ storage: store.storage }).read().merges,
    });
    return changedAt === undefined
        ? []
        : exportsBefore(record, changedAt).map((entry) => ({
              ...entry,
              speakersChangedAt: changedAt,
              ...(existsSync(entry.path) ? {} : { missing: true }),
          }));
}

/** What `show` says about a meeting beside its record: read from the files around it, stored nowhere. */
export interface ShowFacts {
    /** Seconds of sound the recorder lost, per source that lost any. */
    lostSound?: LostSound;
    /** The exported files written before a speaker's name last changed: they can show a name that was corrected. */
    olderExports?: OlderExport[];
}

export function showFacts(record: MeetingRecord, store: MeetingStore): ShowFacts {
    const lost = lostSound(store.folder(record.id));
    const older = olderExports(record, store);
    return {
        ...(Object.keys(lost).length ? { lostSound: lost } : {}),
        ...(older.length ? { olderExports: older } : {}),
    };
}

/** `tools meetings show <meeting> --json`, and `meetings.show` in the REPL. */
export function showJson(record: MeetingRecord, store: MeetingStore) {
    const pauses = screenPauses(record.recording, Date.now());
    return {
        ...record,
        voice: voiceReadiness(record),
        ...(pauses.length ? { screenPauses: pauses } : {}),
        ...showFacts(record, store),
    };
}
