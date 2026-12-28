import type { MeetingsConfig, VoiceWitnessUse } from "@genesiscz/utils/meetings/config";
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import { isRosterControl, roomDeviceAccountKeys, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import { roomSeatNames } from "@genesiscz/utils/meetings/seats";
import type { MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { VoiceLibrarySnapshot } from "@genesiscz/utils/meetings/voice-library";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { type Presence, sameName } from "@genesiscz/utils/transcribe/speakers";
import type { LocalSpeech } from "../../local-speech";
import type { OpenedMeeting } from "../../opened-meeting";
import type { VoiceGroups } from "../../voice-names";
import { type AnsweredVoice, doubtedAnswers, refusedFor, withAnsweredVoices } from "../identity/AnsweredVoices";
import { nameGroupsByCall, withCallNames } from "../identity/CallGroupNames";
import type { GroupName } from "../identity/GroupNaming";
import { nameGroupsByLibrary } from "../identity/LibraryNames";
import { factVoices } from "../identity/witnesses/facts";
import type { WitnessId } from "../identity/witnesses/registry";
import { nameGroupsByTranscript, ownerLabelOf, transcriptPerson } from "../identity/witnesses/transcript";
import { nameByFacts, type Said } from "../identity/witnesses/verdict";
import type { Hearing } from "../input/RecordingObservations";
import { modelWitness } from "./model";
import { wordProfiles } from "./ProfileCache";
import { LISTED, type PossiblePeople, possiblePeople, speechOutputNames } from "./people";
import { type NameVoicesInput, nameVoices } from "./VoiceNames";

/** The voices that neither the sound nor the microphone rule names. A name that a person took off names nothing. */
function openVoices({
    groups,
    sound,
    microphone,
    refused,
}: {
    groups: VoiceGroups;
    sound: readonly GroupName[];
    microphone: NameVoicesInput["microphone"];
    refused: (voice: string, person: string | undefined) => boolean;
}) {
    const named = new Set(
        sound.flatMap((name) => (name.outcome === "unknown" || refused(name.group, name.person) ? [] : [name.group]))
    );
    return [...groups.voices].flatMap(([group, voice]) => {
        const own = microphone?.get(group)?.name;
        return named.has(group) || (own && !refused(group, own.person)) ? [] : [{ ...voice, group }];
    });
}

/** One name for each voice, a later one instead of an open earlier one. */
function joinSound(first: readonly GroupName[], later: readonly GroupName[]): GroupName[] {
    const taken = new Set(later.map((name) => name.group));
    return [...first.filter((name) => !taken.has(name.group)), ...later];
}

/**
 * The names all saved voices give the voices that nobody named yet. In a project with a list of its people the voice
 * pass compared them already, so there is nothing left to do.
 */
function namesByLibrary(options: {
    project: string | undefined;
    people: PossiblePeople;
    groups: VoiceGroups;
    sound: readonly GroupName[];
    microphone: NameVoicesInput["microphone"];
    library: VoiceLibrarySnapshot | undefined;
    excluded: (name: string) => boolean;
    refused: (voice: string, person: string | undefined) => boolean;
    personName: (name: string) => string;
}): { compared?: VoiceSearch["saved"]; names: GroupName[] } {
    const { people, library, microphone } = options;
    const listed = LISTED.has(people.from);
    if (!library || (options.project && listed)) {
        return { names: [] };
    }

    const names = nameGroupsByLibrary({
        groups: openVoices({ ...options, microphone }),
        view: library,
        ...(listed ? { listed: people.people.map((person) => person.name) } : {}),
        personName: options.personName,
    }).filter(
        ({ group, person }) =>
            person !== undefined &&
            !options.excluded(person) &&
            // The microphone rule compared the owner's own voice there already, and this one is not it.
            !(
                microphone?.get(group)?.voice === "other" &&
                people.people.some((one) => one.self && sameName(one.name, person))
            )
    );
    return { compared: listed ? "listed" : "everybody", names };
}

/** What the naming of whole voices did, for the note of a run. */
export interface VoiceSearch {
    /** The saved voices a run compared because no project and list said whose voices to compare: all, or the listed. */
    readonly saved?: "everybody" | "listed";
    /** How many people the voices show, and how many voices show a number instead. */
    readonly people: number;
    readonly numbers: number;
}

/** A voice whose person the facts of the meeting settle, so it can teach other meetings. */
export interface WitnessedVoice {
    readonly voice: string;
    readonly person: string;
    readonly witnesses: readonly WitnessId[];
}

/** Names the voices of one meeting: who may be in it, how those people talk, then both witnesses. */
export async function nameMeetingVoices(options: {
    witness: NameVoicesInput["witness"];
    opened: OpenedMeeting;
    meeting: SourceMeeting;
    config: MeetingsConfig;
    groups: VoiceGroups;
    sound: readonly GroupName[];
    /** What a person said of the voices, and whether two names are one person. */
    answered?: {
        readonly voices: ReadonlyMap<string, AnsweredVoice>;
        readonly same: (a: string, b: string) => boolean;
    };
    /** The sound's names from the samples of other meetings alone (`nameByVoice`). */
    withoutAnswers?: readonly GroupName[];
    microphone?: NameVoicesInput["microphone"];
    /** Who the call showed speaking on each line. */
    measured: readonly LineEvidence[];
    /** What this Mac spoke itself during the meeting. */
    calls: readonly LocalSpeech[];
    selfName?: string;
    /** Every saved voice that may support a guess. Absent when the comparison of voices is off. */
    library?: () => VoiceLibrarySnapshot | undefined;
    /** How each person talks in the other meetings, from a caller that names the voices more than once. */
    profiles?: () => ReturnType<typeof wordProfiles>;
    /** What the facts of the meeting may do (`meetings.voices.witnesses`), and the facts themselves. */
    witnesses?: {
        readonly use: VoiceWitnessUse;
        readonly hearings: readonly Hearing[];
        readonly marks: MeetingEvidence["speaking"];
        readonly mutedCarrySec?: number;
        readonly stays?: readonly Presence[];
        readonly sampled?: (person: string) => boolean;
    };
    signal?: AbortSignal;
}) {
    const { opened, meeting, config, witnesses } = options;
    const { record, store } = opened;
    const personName = meetingNamer(record, opened.peopleMerges);
    const devices = roomDeviceAccountKeys(opened.roomDevices);
    const spokenHere = speechOutputNames({ record, meeting, calls: options.calls });
    const project = record.project ? config.projects[record.project] : undefined;
    const excluded = (name: string) => isRosterControl(name) || devices.has(rosterAccountKey(name)) || spokenHere(name);
    const peopleWith = (voices?: readonly string[]) =>
        possiblePeople({
            record,
            participants: meeting.participants,
            selfName: options.selfName,
            project: project?.match?.people ?? [],
            voices,
            excluded,
            personName,
        });
    const written = peopleWith();
    const { voices: said, same = sameName } = options.answered ?? {};
    const calledBy = nameGroupsByCall({
        groups: options.groups,
        lines: options.measured,
        selfName: options.selfName,
        personName,
    }).filter(({ person }) => person !== undefined && !excluded(person));
    const alone = withCallNames(options.withoutAnswers ?? [], calledBy);
    const { voices: answered, doubted } = doubtedAnswers(said, alone, same);
    const refused = refusedFor(answered, same);
    const call = calledBy.filter(({ group, person }) => !refused(group, person));
    const heard = withCallNames(options.sound, call);
    const library = namesByLibrary({
        project: record.project,
        people: written,
        groups: options.groups,
        sound: heard,
        microphone: options.microphone,
        library: options.library?.(),
        excluded,
        refused,
        personName,
    });
    const saved = library.names.filter(({ group, person }) => !refused(group, person));
    // The answers come after every comparison: an answered voice is compared too, so an answer that agrees with a saved
    // voice keeps the higher of the two percentages.
    const inDoubt = new Map(doubted.map((name) => [name.group, name]));
    const joined = joinSound(heard, saved).map((name) => inDoubt.get(name.group) ?? name);
    const matched = withAnsweredVoices(joined, answered, {
        same,
        ownRule: (voice) => options.microphone?.has(voice) ?? false,
    });
    const labelPerson = transcriptPerson({
        labels: record.speakers.labels,
        selfName: options.selfName,
        excluded,
        personName,
    });
    let heardSaid: Said[] = [];
    let sound: GroupName[];
    if (witnesses && witnesses.use !== "off") {
        const room = roomSeatNames(record.seats);
        const isOwner = (name: string) => written.people.some((one) => one.self && sameName(one.name, name));
        const heardFacts = nameByFacts({
            facts: {
                groups: options.groups,
                voices: factVoices(options.groups, witnesses.hearings),
                transcript: meeting.transcript,
                marks: witnesses.marks,
                mutedCarrySec: witnesses.mutedCarrySec,
                stays: witnesses.stays,
                ...(room.length > 0
                    ? { room: room.map((name) => (excluded(name) ? undefined : personName(name))) }
                    : {}),
                people: written,
                personOf: (name) => (excluded(name) ? undefined : personName(name)),
                labelPerson,
                labels: record.speakers.labels,
                isOwnerLabel: ownerLabelOf({
                    labels: record.speakers.labels,
                    selfName: options.selfName,
                    personName,
                }),
            },
            sound: matched,
            // The microphone rule compared the owner's own voice there, and this one is not it.
            usable: ({ voice, person }) =>
                (options.microphone?.get(voice)?.voice !== "other" || !isOwner(person)) && !refused(voice, person),
        });
        heardSaid = heardFacts.said;
        sound = heardFacts.names;
    } else {
        const called = nameGroupsByTranscript({
            groups: options.groups,
            transcript: meeting.transcript,
            open: new Set(
                openVoices({ groups: options.groups, sound: matched, microphone: options.microphone, refused }).map(
                    ({ group }) => group
                )
            ),
            personOf: labelPerson,
            labels: record.speakers.labels,
        }).filter(({ group, person }) => !refused(group, person));
        sound = joinSound(matched, called);
    }

    const called = sound.filter((name) => name.basis === "transcript");
    const people = peopleWith([...saved, ...called].flatMap((name) => name.person ?? []));
    const profileOf = options.profiles?.() ?? wordProfiles({ store, record, personName });
    const result = await nameVoices({
        witness: options.witness,
        language: config.global.language,
        people,
        profiled: people.people.map((person) => {
            const profile = profileOf(person.name);
            return profile ? { ...person, profile } : person;
        }),
        transcript: meeting.transcript,
        groups: options.groups,
        sound,
        withoutAnswers: withCallNames(options.withoutAnswers ?? [], call),
        microphone: options.microphone,
        ...(answered ? { answered, same } : {}),
        said: heardSaid,
        sampled: witnesses?.sampled,
        scope: {
            meeting: record.id,
            ...(record.project ? { project: record.project } : {}),
            signal: options.signal ?? new AbortController().signal,
        },
        model: modelWitness,
    });
    const shown = [...result.names.voices.values()].map(({ name }) => name.person);
    const taught = [...result.names.voices.values()].flatMap(({ voice, name, finding }): WitnessedVoice[] =>
        finding.sound?.witnessed && name.person !== undefined && name.agreement !== "conflict"
            ? [
                  {
                      voice,
                      person: name.person,
                      witnesses: (finding.facts ?? []).flatMap((fact) => (fact.says === "is" ? [fact.witness] : [])),
                  },
              ]
            : []
    );
    const search: VoiceSearch = {
        ...(library.compared ? { saved: library.compared } : {}),
        people: new Set(shown.filter((person) => person !== undefined)).size,
        numbers: shown.filter((person) => person === undefined).length,
    };
    return { ...result, search, taught };
}
