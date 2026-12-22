import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import {
    groupedOwners,
    ownerKey,
    type VoiceLibrarySnapshot,
    type VoiceOwner,
} from "@genesiscz/utils/meetings/voice-library";
import { samePerson } from "./heard-voice";

type Directory = Pick<VoiceLibrarySnapshot, "merges" | "library" | "knownOwners">;

/** Whether two voice owners are one person: one library owner, or two spellings the people rules take for one name. */
export function samePersonOwner(view: VoiceLibrarySnapshot): (a: VoiceOwner, b: VoiceOwner) => boolean {
    const directory = groupedOwners(view);
    const same = samePerson(view.merges);
    return (a, b) => directory.binding(a) === directory.binding(b) || (!(a.email && b.email) && same(a.name, b.name));
}

function everyOwner({ library, knownOwners, merges }: Directory): VoiceOwner[] {
    return [...library.samples.map((sample) => sample.owner), ...knownOwners, ...merges.flatMap((row) => row.people)];
}

/**
 * The library owners that are another spelling of exactly one person of the meeting (a login beside the full name), as
 * people merges for one read. Nothing is saved: the guess tier alone reads them, and the strict tier keeps to the
 * merges a person made. A spelling that fits two people of the meeting joins nobody, and neither does a person whose
 * spellings lead to two addresses.
 */
export function seatSpellings(view: VoiceLibrarySnapshot, seated: readonly VoiceOwner[]): PeopleMerge[] {
    const same = samePersonOwner(view);
    const directory = groupedOwners(view);
    const people: VoiceOwner[][] = [];
    for (const owner of seated) {
        const known = people.find((names) => names.some((name) => same(name, owner)));
        if (known) {
            known.push(owner);
        } else {
            people.push([owner]);
        }
    }

    const spellings = new Map<VoiceOwner[], VoiceOwner[]>();
    for (const owner of new Map(view.library.samples.map(({ owner }) => [ownerKey(owner), owner])).values()) {
        const fits = people.filter((names) => names.some((name) => same(name, owner)));
        if (fits.length === 1) {
            spellings.set(fits[0]!, [...(spellings.get(fits[0]!) ?? []), owner]);
        }
    }

    const addressed = new Set(everyOwner(view).flatMap((owner) => (owner.email ? [directory.binding(owner)] : [])));
    return [...spellings].flatMap(([names, owners]): PeopleMerge[] => {
        const bindings = new Set([...names, ...owners].map(directory.binding));
        const [seat] = names;
        if (!seat || bindings.size < 2 || [...bindings].filter((one) => addressed.has(one)).length > 1) {
            return [];
        }

        return [...names, ...owners]
            .filter((owner) => directory.binding(owner) !== directory.binding(seat))
            .map((owner) => ({
                token: `spelling:${ownerKey(owner)}`,
                people: [seat, owner],
                name: seat.name,
                at: new Date(0).toISOString(),
            }));
    });
}
