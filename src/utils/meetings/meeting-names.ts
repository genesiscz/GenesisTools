import { participantNamer } from "./participant-names";
import type { PeopleMerge } from "./people-book";
import type { MeetingRecord } from "./record";

const keyOf = (name: string) => name.normalize("NFC").trim().toLowerCase();
/** Several people in one value: the stored join of a line's voices (`VOICE_JOIN`), or an asker's ordered proposal. */
const SEVERAL = /( \+ |, then )/u;

/**
 * The name a meeting shows for a person, the same in the transcript, the rows and the listen choices: a participant's
 * alias reads as the participant (`participantNamer`), and a name or an address that a people-book merge joins reads
 * as the merge's name (`people merge A B --name B`). The record is not changed, so `people unmerge` shows the old
 * names again. A source label is not a person: a label rename is applied where a line's label is read, never here,
 * because "the lines of label X are Y's" does not say that a person named X is Y. A value that names several people
 * ("A + B", "A, then B") reads each of them this way and keeps its order.
 */
export function meetingNamer(
    record: Pick<MeetingRecord, "participants">,
    merges: readonly PeopleMerge[] = []
): (name: string) => string {
    const participant = participantNamer(record.participants);
    const merged = new Map<string, string>();

    for (const merge of merges) {
        for (const person of merge.people) {
            merged.set(keyOf(person.name), merge.name);

            if (person.email) {
                merged.set(keyOf(person.email), merge.name);
            }
        }
    }

    const once = (name: string) => {
        const known = participant(name);
        return merged.get(keyOf(known)) ?? known;
    };

    const person = (name: string) => {
        const seen = new Set<string>();
        let current = name;

        // A merge of a merged person (A into B, then B into C) ends at one name, however long the chain.
        while (!seen.has(keyOf(current))) {
            seen.add(keyOf(current));
            const next = once(current);

            if (keyOf(next) === keyOf(current)) {
                return next;
            }

            current = next;
        }

        // The names merge into each other in a ring: every one of them reads as the ring's smallest name.
        const ring = [current];

        for (let next = once(current); keyOf(next) !== keyOf(current); next = once(next)) {
            ring.push(next);
        }

        return ring.reduce((least, one) => (keyOf(one) < keyOf(least) ? one : least));
    };

    return (name) =>
        SEVERAL.test(name)
            ? name
                  .split(SEVERAL)
                  .map((part, index) => (index % 2 === 1 ? part : person(part)))
                  .join("")
            : person(name);
}

/** The names with one entry per person as `name` reads them, the first of each kept in its place. */
export function onePerPerson<T>(values: readonly T[], nameOf: (value: T) => string): T[] {
    const seen = new Set<string>();
    return values.filter((value) => {
        const key = keyOf(nameOf(value));

        if (seen.has(key)) {
            return false;
        }

        seen.add(key);
        return true;
    });
}
