import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import { isRosterControl, roomDeviceAccountKeys, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { LocalSpeech } from "../../local-speech";
import type { OpenedMeeting } from "../../opened-meeting";
import type { VoiceGroups } from "../../voice-names";
import type { GroupName } from "../identity/GroupNaming";
import { modelWitness } from "./model";
import { wordProfiles } from "./ProfileCache";
import { possiblePeople, speechOutputNames } from "./people";
import { type NameVoicesInput, nameVoices } from "./VoiceNames";

/** Names the voices of one meeting: who may be in it, how those people talk, then both witnesses. */
export async function nameMeetingVoices(options: {
    witness: NameVoicesInput["witness"];
    opened: OpenedMeeting;
    meeting: SourceMeeting;
    config: MeetingsConfig;
    groups: VoiceGroups;
    sound: readonly GroupName[];
    /** What this Mac spoke itself during the meeting. */
    calls: readonly LocalSpeech[];
    selfName?: string;
    signal?: AbortSignal;
}) {
    const { opened, meeting, config } = options;
    const { record, store } = opened;
    const devices = roomDeviceAccountKeys(opened.roomDevices);
    const spokenHere = speechOutputNames({ record, meeting, calls: options.calls });
    const project = record.project ? config.projects[record.project] : undefined;
    const people = possiblePeople({
        record,
        participants: meeting.participants,
        selfName: options.selfName,
        project: project?.match?.people ?? [],
        excluded: (name) => isRosterControl(name) || devices.has(rosterAccountKey(name)) || spokenHere(name),
        personName: meetingNamer(record, opened.peopleMerges),
    });
    const profileOf = wordProfiles({ store, record });
    return nameVoices({
        witness: options.witness,
        language: config.global.language,
        people,
        profiled: people.people.map((person) => {
            const profile = profileOf(person.name);
            return profile ? { ...person, profile } : person;
        }),
        transcript: meeting.transcript,
        groups: options.groups,
        sound: options.sound,
        scope: {
            meeting: record.id,
            ...(record.project ? { project: record.project } : {}),
            signal: options.signal ?? new AbortController().signal,
        },
        model: modelWitness,
    });
}
