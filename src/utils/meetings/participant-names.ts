import { onlyNames, sameName } from "../transcribe/speakers";
import { isRosterControl } from "./people";
import type { MeetingParticipant } from "./record";

/**
 * One person per human in a meeting's participants. A platform roster names the recording user by the account
 * (an email), and the source's own label names the same user by the display name; a calendar can list a person by
 * the email beside the roster's name. Without one person for both, seats, voices, questions and line counts split
 * them. The person keeps the real name, and every other name is an alias that resolves to it.
 */
type Named = Pick<MeetingParticipant, "name" | "aliases" | "self">;

const keyOf = (name: string) => name.normalize("NFC").trim().toLowerCase();

/** Several people in one value: the stored join of a line's voices (`VOICE_JOIN`), or an asker's ordered proposal. */
export const SEVERAL = /( \+ |, then )/u;

/** A roster account names a person only until a source or a person gives the real name. */
const isAccount = (name: string) => name.includes("@");

function namesOf(person: Named): string[] {
    return [person.name, ...(person.aliases ?? [])];
}

type Stays = NonNullable<MeetingParticipant["stays"]>;

/** The presence intervals of two entries of one person: each interval once, in time order. */
function mergedStays(first: Stays | undefined, second: Stays): Stays {
    const seen = new Set<string>();

    return [...(first ?? []), ...second]
        .filter((stay) => {
            const key = `${stay.fromSec}|${stay.toSec ?? ""}|${stay.source}`;

            if (seen.has(key)) {
                return false;
            }

            seen.add(key);
            return true;
        })
        .sort((a, b) => a.fromSec - b.fromSec);
}

/**
 * The same person: a shared name or alias, or an account beside a name of the same words ("ann.lee@example.com" and
 * "Lee Ann"), or the recording user's account beside the user's name. Two real names are two people, also when both
 * carry `self`: a relink to an export someone else recorded names another person at the microphone.
 */
export function sameParticipant(a: Named, b: Named): boolean {
    const known = new Set(namesOf(a).map(keyOf));

    if (namesOf(b).some((name) => known.has(keyOf(name)))) {
        return true;
    }

    if (isAccount(a.name) === isAccount(b.name)) {
        return false;
    }

    return (a.self === true && b.self === true) || sameName(a.name, b.name);
}

/** `known` takes the names of `person`: the real name wins over an account, and every other name is an alias. */
export function absorbNames(known: Named, person: Named): void {
    const name = isAccount(known.name) && !isAccount(person.name) ? person.name : known.name;
    const aliases = new Map<string, string>();

    for (const other of [...namesOf(known), ...namesOf(person)]) {
        if (keyOf(other) !== keyOf(name) && !aliases.has(keyOf(other))) {
            aliases.set(keyOf(other), other);
        }
    }

    known.name = name;

    if (aliases.size > 0) {
        known.aliases = [...aliases.values()];
    }
}

/**
 * People from the source join the record's list; a person already there gains the source in `from`, and a name the
 * source gives a person the record knew only by an account becomes the person's name (`sameParticipant`).
 */
export function mergeParticipants(
    current: readonly MeetingParticipant[],
    incoming: readonly MeetingParticipant[]
): MeetingParticipant[] {
    const merged = current.map((person) => ({ ...person, from: [...person.from] }));

    for (const person of incoming) {
        const known = merged.find((existing) => sameParticipant(existing, person));

        if (!known) {
            merged.push(person);
            continue;
        }

        absorbNames(known, person);
        known.from = [...new Set([...known.from, ...person.from])];
        known.self ||= person.self;
        known.firstSeenSec = person.firstSeenSec ?? known.firstSeenSec;
        known.stays ??= person.stays;
    }

    return merged;
}

/**
 * The participants with one entry per person, or undefined when they already are. `selfLabel` is the name the
 * source's own label gives the recording user: the participant marked `self` takes it when the roster knew only the
 * account. `labels` are the source's speaker labels: one that is a participant's account, or the name of a participant
 * the roster knew only by the account, becomes that participant's other name. A label never adds a participant.
 */
export function unifyParticipants(
    participants: readonly MeetingParticipant[],
    selfLabel?: string,
    labels: readonly string[] = []
): MeetingParticipant[] | undefined {
    const unified: MeetingParticipant[] = [];
    let changed = false;

    for (const person of participants) {
        const known = unified.find((existing) => sameParticipant(existing, person));

        if (!known) {
            unified.push({ ...person, from: [...person.from] });
            continue;
        }

        changed = true;
        absorbNames(known, person);
        known.from = [...new Set([...known.from, ...person.from])];
        known.self ||= person.self;
        known.firstSeenSec =
            known.firstSeenSec === undefined || person.firstSeenSec === undefined
                ? (known.firstSeenSec ?? person.firstSeenSec)
                : Math.min(known.firstSeenSec, person.firstSeenSec);
        if (person.stays) {
            known.stays = mergedStays(known.stays, person.stays);
        }
    }

    const self = unified.find((person) => person.self);
    const label = selfLabel?.trim();

    if (self && label && !namesOf(self).some((name) => keyOf(name) === keyOf(label))) {
        if (sameParticipant(self, { name: label, self: true })) {
            absorbNames(self, { name: label });
            changed = true;
        }
    }

    for (const raw of labels) {
        const other = raw.trim();

        if (!other || unified.some((person) => namesOf(person).some((name) => keyOf(name) === keyOf(other)))) {
            continue;
        }

        const matches = unified.filter(
            (person) => isAccount(person.name) !== isAccount(other) && sameName(person.name, other)
        );

        // Two participants the label could be: nothing says which, so it stays a label.
        if (matches.length === 1) {
            absorbNames(matches[0]!, { name: other });
            changed = true;
        }
    }

    return changed ? unified : undefined;
}

/**
 * The participants with no control of the call window among them, or undefined when none is one. A record made before
 * such a text was refused can hold it as the recording user. That entry is the owner's: it takes the name `owner`, or
 * it goes into the owner's own entry. While nobody knows the owner it stays, or the microphone would have nobody.
 */
export function withoutRosterControls(
    participants: readonly MeetingParticipant[],
    owner?: string
): MeetingParticipant[] | undefined {
    const controls = participants.filter((person) => isRosterControl(person.name));

    if (controls.length === 0 || (!owner && controls.some((person) => person.self))) {
        return undefined;
    }

    const people = participants.flatMap((person): MeetingParticipant[] => {
        if (!isRosterControl(person.name)) {
            return [person];
        }

        return person.self && owner ? [{ ...person, name: owner }] : [];
    });
    return unifyParticipants(people) ?? people;
}
interface ParticipantNames {
    /** The person who holds this very name: their own, an alias, or the account of a participant listed twice. */
    exact(name: string): string | undefined;
    /** For a name nobody holds: the one participant whose name holds all its words (`onlyNames`). */
    alike(name: string): string | undefined;
}

/** How the names of one meeting read as its participants. `alike` never guesses between two, and never gives an account. */
export function participantNames(
    participants: readonly MeetingParticipant[],
    options: { selfLabel?: string; labels?: readonly string[] } = {}
): ParticipantNames {
    const people = unifyParticipants(participants, options.selfLabel, options.labels) ?? participants;
    const names = new Map<string, string>();

    for (const person of people) {
        for (const name of namesOf(person)) {
            if (!names.has(keyOf(name))) {
                names.set(keyOf(name), person.name);
            }
        }
    }

    const real = people.filter((person) => !isAccount(person.name));
    const exact = (name: string) => names.get(keyOf(name));
    return {
        exact,
        alike(name) {
            if (exact(name) !== undefined || isAccount(name) || SEVERAL.test(name)) {
                return undefined;
            }

            const [match, ...others] = real.filter((person) =>
                namesOf(person).some((held) => !isAccount(held) && onlyNames(name, held))
            );
            return others.length === 0 ? match?.name : undefined;
        },
    };
}

/**
 * Resolves a name to its person's name in this meeting: an alias, the account of a participant listed twice, and
 * (with `selfLabel`) the recording user's account all give the one name. A name from elsewhere (the voice library
 * writes "Example Bob (QT)") reads as the one participant with the same words. Any other name stays as it is.
 */
export function participantNamer(
    participants: readonly MeetingParticipant[],
    options: { selfLabel?: string; labels?: readonly string[] } = {}
): (name: string) => string {
    const { exact, alike } = participantNames(participants, options);
    return (name) => exact(name) ?? alike(name) ?? name;
}

/** The label renames the aliases imply: a source label that is a person's alias reads as the person. */
export function aliasRenames(participants: readonly MeetingParticipant[]): Record<string, string> {
    const people = unifyParticipants(participants) ?? participants;

    return Object.fromEntries(
        people.flatMap((person) => (person.aliases ?? []).map((alias): [string, string] => [alias, person.name]))
    );
}
