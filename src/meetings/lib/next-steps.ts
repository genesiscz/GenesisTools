/**
 * What somebody has to do after a recording, as the summary of the app that recorded it says it. It reads the record's
 * own copy, never the source app or a server, and no line of the transcript leaves this file.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore, SOURCE_COPY_FOLDER } from "@genesiscz/utils/meetings/record";
import { isAnonymousSpeaker } from "@genesiscz/utils/transcribe/apply";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { summaryPoints } from "@genesiscz/utils/transcribe/summary";
import { copiedEvidence, copiedMeeting, sourceRefOf } from "./sources";

/** A record and when its files last changed on this Mac. */
export interface RecordMark {
    changedMs: number;
    id: string;
}

export interface NextStep {
    text: string;
    /** null: the summary names nobody, or a voice with no name. account: the person whose account made the recording. */
    who: { name: string; account: boolean } | null;
}

export interface RecordedSummary {
    /** False when another person made the recording, or when the source does not say whose account it was. */
    accountKnown: boolean;
    /** null: the source has no summary (yet). */
    steps: NextStep[] | null;
}

export interface RecordedMeeting {
    /** "<source app>/<its id of the recording>". Several records of this Mac can hold one recording. */
    recording: string | null;
    /** The recordings that were joined into this one, in the same form. */
    parts: string[];
    project: string | null;
    title: string;
    start: string;
    /** Opens the summary, so a caller looks at the project first. null: the record keeps no copy of its source. */
    summary(): RecordedSummary | null;
}

export interface NextStepsReader {
    /** False on a Mac that never recorded or imported a meeting. */
    hasRecords: boolean;
    /** The records that changed after the mark, oldest change first. It asks the file times only. */
    changed(after: RecordMark | null, limit: number): { records: RecordMark[]; more: boolean };
    /** null: the record does not fit its schema. It throws for a file that does not parse; so can `summary`. */
    meeting(record: string): RecordedMeeting | null;
}

/**
 * The later change of the record, of its copied meeting and of its copied evidence: a summary can arrive after the
 * record was last written, and so can the name of the account that made the recording.
 */
function changedMs(store: MeetingStore, id: string): number {
    const copies = ["meeting.json", "evidence.json"].map((name) => join(store.folder(id), SOURCE_COPY_FOLDER, name));
    const files = [store.path(id), ...copies];
    // The ctime, which no tool can set back.
    return Math.max(...files.filter((path) => existsSync(path)).map((path) => statSync(path).ctimeMs));
}

export async function nextStepsReader(
    store = new MeetingStore(),
    config = new MeetingsConfigStore(store.storage)
): Promise<NextStepsReader> {
    const headings = (await config.read()).global.summary;
    return {
        hasRecords: existsSync(store.root),

        changed(after, limit) {
            const records = (existsSync(store.root) ? readdirSync(store.root) : [])
                .filter((id) => existsSync(store.path(id)))
                .map((id) => ({ changedMs: changedMs(store, id), id }))
                .filter(
                    (mark) =>
                        after === null ||
                        mark.changedMs > after.changedMs ||
                        (mark.changedMs === after.changedMs && mark.id > after.id)
                )
                .sort((a, b) => a.changedMs - b.changedMs || (a.id < b.id ? -1 : 1));
            return { records: records.slice(0, limit), more: records.length > limit };
        },

        meeting(id) {
            // Quiet: the name of a record holds its title, and nobody looked at its project yet.
            const record = store.read(id, { quiet: true });

            if (record === undefined) {
                return null;
            }

            const ref = sourceRefOf(record);
            return {
                recording: ref === undefined ? null : `${ref.sourceId}/${ref.sourceMeetingId}`,
                parts: (record.join?.parts ?? []).map((part) => `${part.sourceId}/${part.sourceMeetingId}`),
                project: record.project ?? null,
                title: record.title.trim() || "a meeting",
                start: record.start,
                summary() {
                    const copy = copiedMeeting(record, store);

                    if (copy === undefined) {
                        return null;
                    }

                    // In a recording that another person made, the account is that person and not the user of this Mac.
                    const account = record.recordedBy ? undefined : copiedEvidence(record, store)?.selfName;
                    const steps = copy.summary
                        ? summaryPoints(copy.summary, headings).filter(({ kind }) => kind === "action")
                        : null;
                    return {
                        accountKnown: account !== undefined,
                        steps:
                            steps?.map(({ text, person }) => ({
                                text,
                                who:
                                    person === undefined || isAnonymousSpeaker(person)
                                        ? null
                                        : { name: person, account: account !== undefined && sameName(person, account) },
                            })) ?? null,
                    };
                },
            };
        },
    };
}
