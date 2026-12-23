import type { VoiceLibrarySnapshot, VoiceSample } from "@genesiscz/utils/meetings/voice-library";
import { groupedOwners } from "@genesiscz/utils/meetings/voice-library";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { Seat } from "../../sound";
import { staysOnItsSide } from "../learning/guess-sources";
import { samePersonOwner } from "../learning/voice-owners";
import { type GroupCandidate, type GroupName, type GroupVoice, nameGroups } from "./GroupNaming";

/** A voice of the grouping, as `RecordingInputs.voiceGroups()` gives it. */
interface HeardVoice extends GroupVoice {
    /** The encoder of the vector. Only samples of the same encoder compare. */
    readonly model?: string;
    /** The side the voice was heard on. A whole voice that only facts name compares with this side alone. */
    readonly seat: Seat | undefined;
}

/**
 * The limits of a name that no list of people supports. Chosen on saved voices of seven meetings, each person taken out
 * of the library in turn (ADR 0096): from 65 % on, 2 of 982 tries gave a stranger somebody else's name, and 16 of 18
 * whole voices of known people kept their own. Under 30 seconds nothing was measured.
 */
export const openList = Object.freeze({ nameFrom: 0.65, minSeconds: 30 });

/** Every saved person under one name, with the samples of all their owners. */
export function peopleOf(
    view: VoiceLibrarySnapshot,
    personName: (name: string) => string
): Array<GroupCandidate & { readonly samples: readonly VoiceSample[] }> {
    const same = samePersonOwner(view);
    const directory = groupedOwners(view);
    const people: VoiceSample[][] = [];
    for (const sample of view.library.samples) {
        // Somebody saved without an address fits two namesakes whose addresses differ, and must not join those two.
        const known = people.find((samples) => samples.every((one) => same(one.owner, sample.owner)));
        if (known) {
            known.push(sample);
        } else {
            people.push([sample]);
        }
    }

    return people.map((samples) => {
        const { owner } = samples[0]!;
        return {
            person: personName(directory.shown(directory.binding(owner)) ?? owner.name),
            prints: samples.map((sample) => sample.embedding),
            samples,
        };
    });
}

interface LibraryNamesInput {
    groups: readonly HeardVoice[];
    view: VoiceLibrarySnapshot;
    listed?: readonly string[];
    /** The one name a person stands under in this meeting. */
    personName: (name: string) => string;
}

/**
 * Names voices with every saved voice that may support a guess, for a recording whose people the seats and the project
 * do not say. Every name is a guess to check.
 *
 * With `listed` (somebody was seen in the meeting) only those people compete, under the limits of a closed list.
 * Without it everybody in the library does, each voice alone, and a voice under the limits of `openList` stays unnamed.
 */
export function nameGroupsByLibrary(input: LibraryNamesInput): GroupName[] {
    const { view, groups } = input;
    const { samples } = view.library;
    if (!samples.some(({ source }) => staysOnItsSide(source))) {
        return namesOfOneView(input);
    }

    return [...Map.groupBy(groups, ({ seat }) => seat)].flatMap(([seat, own]) =>
        namesOfOneView({
            ...input,
            groups: own,
            view: {
                ...view,
                library: {
                    ...view.library,
                    samples: samples.filter((sample) => !staysOnItsSide(sample.source) || sample.seat === seat),
                },
            },
        })
    );
}

function namesOfOneView(input: LibraryNamesInput): GroupName[] {
    const { view, listed } = input;
    const groups = input.groups.filter((group) => group.model !== undefined && group.model === view.library.model);
    const known = peopleOf(view, input.personName);
    if (listed) {
        // Each saved namesake competes alone: a print pooled from two people is near neither voice.
        const candidates = listed.flatMap((person): GroupCandidate[] => {
            const saved = known.filter((one) => sameName(one.person, person));
            return saved.length > 0 ? saved.map(({ prints }) => ({ person, prints })) : [{ person, prints: [] }];
        });
        // Who is left over is no match of a voice, and the list of a recording without seats may miss somebody.
        return nameGroups({ groups, candidates, cohort: [] }).flatMap((name): GroupName[] =>
            name.person === undefined || name.outcome === "unknown" || name.basis === "elimination"
                ? []
                : [{ ...name, outcome: "guess", basis: "any-seat" }]
        );
    }

    return groups.flatMap((group): GroupName[] => {
        const [name] = nameGroups({ groups: [group], candidates: known, cohort: [] });
        return name?.person !== undefined &&
            name.confidence >= openList.nameFrom &&
            group.seconds >= openList.minSeconds
            ? [{ ...name, outcome: "guess", basis: "everybody" }]
            : [];
    });
}
