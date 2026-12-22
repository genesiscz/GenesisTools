import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { roomSeatNames } from "@genesiscz/utils/meetings/seats";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { type LocalSpeech, localSpeechLines } from "../../local-speech";
import type { PeopleSource } from "./finding";

/** The lists of somebody who saw the meeting. Every other list only says who may come. */
export const LISTED: ReadonlySet<PeopleSource> = new Set(["seats", "attendance"]);

export interface PossiblePeople {
    readonly from: PeopleSource;
    readonly people: ReadonlyArray<{ readonly name: string; readonly self: boolean }>;
}

/**
 * Names that stand only on lines this Mac spoke itself (`tools say`): somebody gave its voice a name, and that name is
 * no person. One line of real speech keeps a name in.
 */
export function speechOutputNames(options: {
    record: MeetingRecord;
    meeting: Pick<SourceMeeting, "transcript" | "start">;
    calls: readonly LocalSpeech[];
}): (name: string) => boolean {
    const { record, meeting } = options;
    const spoken = new Set(
        localSpeechLines({ transcript: meeting.transcript, start: meeting.start, calls: [...options.calls] }).map(
            (line) => line.index
        )
    );
    for (const item of record.items) {
        const line = item.evidence?.transcriptLine;
        if (item.kind === "removal" && item.status !== "rejected" && typeof line === "number") {
            spoken.add(line);
        }
    }

    if (spoken.size === 0) {
        return () => false;
    }

    const lines = new TranscriptLines(meeting.transcript);
    const covered = [
        ...(record.speakers.assignments ?? []).flatMap((row) => (row.person ? [{ ...row, name: row.person }] : [])),
        ...record.items.flatMap((item) =>
            item.kind === "speaker-range" && item.status === "confirmed" && item.speaker
                ? [{ label: item.label, fromSec: item.fromSec, toSec: item.toSec, name: item.speaker }]
                : []
        ),
    ].map((row) => ({
        name: row.name,
        lines: lines.startingBetween(row.fromSec, row.toSec).filter(({ entry }) => entry.speaker === row.label),
    }));
    return (name) => {
        const own = covered.filter((row) => sameName(row.name, name)).flatMap((row) => row.lines);
        return own.length > 0 && own.every(({ index }) => spoken.has(index));
    };
}

/**
 * Everybody who may speak in a meeting: its seats, else who attended or was named in it, else the people of its
 * project, else its calendar entry, else the people whose saved voice the recording holds. The first source that names
 * somebody besides the owner gives the list, so a long list of a project never competes with the people who were there.
 * The owner is always on it.
 */
export function possiblePeople(options: {
    record: MeetingRecord;
    participants: ReadonlyArray<{ readonly name: string }>;
    selfName?: string;
    /** The people paired with the meeting's project. */
    project: ReadonlyArray<{ readonly name: string }>;
    /** The people the sound found among all saved voices. The list then says who was heard, not who else was there. */
    voices?: readonly string[];
    /** Not a person: a room device, a control of the call, this Mac's own voice. */
    excluded: (name: string) => boolean;
    /** The one name a person stands under in this meeting. */
    personName: (name: string) => string;
}): PossiblePeople {
    const { record, personName } = options;
    const selfName = record.participants.find((person) => person.self)?.name ?? options.selfName;
    const self = selfName === undefined ? undefined : personName(selfName);
    const isSelf = (name: string) => self !== undefined && sameName(self, name);
    const { calendar } = record;
    const { labels } = record.speakers;
    // A source without a roster lists the names on its lines. A label that the record renamed is the person of the rename.
    const written = (name: string) => (Object.hasOwn(labels, name) ? labels[name]! : name);
    const sources: Array<[Exclude<PeopleSource, "nobody">, readonly string[]]> = [
        ["seats", [...roomSeatNames(record.seats), ...(record.seats?.remote ?? []).map((seat) => seat.name)]],
        [
            "attendance",
            [
                ...record.participants.map((person) => person.name),
                ...(record.attendance?.people ?? []).map((person) => person.name),
                ...options.participants.map((person) => written(person.name)),
                ...(record.speakers.assignments ?? []).flatMap((row) => row.person ?? []),
            ],
        ],
        ["project", options.project.map((person) => person.name)],
        ["calendar", [...(calendar?.people ?? []).map((person) => person.name), ...(calendar?.attendees ?? [])]],
        ["voices", options.voices ?? []],
    ];
    for (const [from, names] of sources) {
        const list: string[] = [];
        for (const raw of [...names, ...(self === undefined ? [] : [self])]) {
            const name = personName(raw.trim());
            if (name && !options.excluded(raw) && !list.some((other) => sameName(other, name))) {
                list.push(name);
            }
        }

        if (list.some((name) => !isSelf(name))) {
            return { from, people: list.map((name) => ({ name, self: isSelf(name) })) };
        }
    }

    return { from: "nobody", people: self === undefined ? [] : [{ name: self, self: true }] };
}
