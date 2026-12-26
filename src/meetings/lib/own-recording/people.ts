import { isRosterControl } from "@genesiscz/utils/meetings/people";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import type { MeetingParticipant, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { mergeMatcher, type SamePerson } from "../speaker-scores";
import { readOwnReadings } from "./readings";

/** The names the call apps give the owner's own tile. */
export const SELF_TILE = /^(?:you|vy|já)$|\((?:you|vy|já)\)$/iu;

/** Two spellings of one person, by the words of the name or by a merge that a person made. */
function samePersonIn(store: MeetingStore): SamePerson {
    const merged = mergeMatcher(new PeopleBook({ storage: store.storage }).read().merges);
    return (a, b) => sameName(a, b) || merged(a, b);
}

/**
 * Whose Mac this is: the name that most of its meetings give the person at the microphone. A meeting that somebody else
 * recorded does not count. Undefined while no name has more than half of the meetings that say it.
 */
export function ownerOfRecordings(store: MeetingStore): string | undefined {
    const same = samePersonIn(store);
    const groups: Array<Map<string, number>> = [];
    let said = 0;

    for (const { participants, recordedBy } of store.list()) {
        const self = participants.find((person) => person.self)?.name;

        if (!self || recordedBy || isRosterControl(self)) {
            continue;
        }

        said += 1;
        const known = groups.find((names) => [...names.keys()].some((name) => same(name, self)));
        const names = known ?? new Map<string, number>();
        names.set(self, (names.get(self) ?? 0) + 1);

        if (!known) {
            groups.push(names);
        }
    }

    const count = (names: ReadonlyMap<string, number>) => [...names.values()].reduce((sum, times) => sum + times, 0);
    const owner = groups.find((names) => count(names) * 2 > said);
    return owner && [...owner].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * Who was in a meeting that only our recorder knows: the owner, who is at the microphone of this Mac, and everybody whom
 * the call's window showed. Another source gives both with its lines (`applySource`).
 */
export function peopleOfOwnRecording(options: {
    store: MeetingStore;
    record: Pick<MeetingRecord, "id" | "participants">;
    timelineZeroMs: number;
}): MeetingParticipant[] {
    const { store, record, timelineZeroMs } = options;
    const shown = readOwnReadings(store.folder(record.id), timelineZeroMs)?.people ?? [];
    const owner = record.participants.find((person) => person.self)?.name ?? ownerOfRecordings(store);
    const same = samePersonIn(store);
    return [
        ...(owner ? [{ name: owner, self: true, from: ["recorder"] }] : []),
        ...shown
            // The owner's own tile, by its mark or by the name of the account. The owner is on the list already.
            .filter((name) => !SELF_TILE.test(name) && !(owner && same(name, owner)))
            .map((name) => ({ name, from: ["platform-roster"] })),
    ];
}
