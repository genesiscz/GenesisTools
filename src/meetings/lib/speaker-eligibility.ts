import { isRosterControl, nameKey, type RoomDevice, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import { mappedMicrophone, withoutEmptyRemoteSeats } from "@genesiscz/utils/meetings/room-people";
import { type MeetingSeats, microphoneSide, type SeatSpan, seatSpan } from "@genesiscz/utils/meetings/seats";
import type { ChannelWords } from "@genesiscz/utils/transcribe/channel-words";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";

export interface LineSpan {
    index: number;
    fromSec: number;
    toSec: number;
}

export interface ChannelReading {
    side: "mic" | "call" | "mixed" | "unknown";
    strong: boolean;
    source?: ChannelSource;
}

type Shares = Pick<LineEvidence, "micShare" | "energyMic" | "energyMicRaw">;
type ChannelSource = "segments" | "energy" | "both" | "none";
type ResolvedChannel = ChannelReading & { source: ChannelSource };

/**
 * Segment overlap and calibrated energy measure different things. Neither breaks a disagreement. A recording not yet
 * calibrated has only the raw energy, which the echo of the call can lift: it never decides a side, but a raw share on
 * the other side of 0.5 than the segments makes the line mixed, so a line the microphone barely heard excludes nobody.
 */
export function channelFor({ micShare, energyMic, energyMicRaw }: Shares): ResolvedChannel {
    const usable = (share: number | undefined): share is number => share !== undefined && share >= 0 && share <= 1;
    const segment = usable(micShare);
    const energy = usable(energyMic);
    const source = segment && energy ? "both" : segment ? "segments" : energy ? "energy" : "none";
    const shares = [micShare, energyMic].filter(usable);
    if (!shares.length) {
        return { side: "unknown", strong: false, source };
    }

    if (
        !energy &&
        usable(micShare) &&
        usable(energyMicRaw) &&
        ((micShare > 0.5 && energyMicRaw < 0.5) || (micShare < 0.5 && energyMicRaw > 0.5))
    ) {
        return { side: "mixed", strong: false, source: "both" };
    }

    if (shares.every((share) => share < 0.5)) {
        return { side: "call", strong: shares.every((share) => share <= 0.35), source };
    }
    if (shares.every((share) => share > 0.5)) {
        return { side: "mic", strong: shares.every((share) => share >= 0.65), source };
    }
    return { side: "mixed", strong: false, source };
}

/** From this share of the sound on one channel, the energy alone says where a line was spoken. */
const CLEAR_ENERGY_SHARE = 0.8;

/**
 * The channel to listen on for a line whose sources disagree (`channelFor` answers `mixed`), when its sound is clearly
 * on one of them. It serves a guess only: a sample, a certain name and the mute of an account ask `channelFor`.
 */
export function energySideFor(shares: Shares): "mic" | "call" | undefined {
    const energy = shares.energyMicRaw ?? shares.energyMic;
    if (energy === undefined || channelFor(shares).side !== "mixed") {
        return undefined;
    }

    return energy >= CLEAR_ENERGY_SHARE ? "mic" : 1 - energy >= CLEAR_ENERGY_SHARE ? "call" : undefined;
}

/** What chose the channel of a line that the recorder's times and the sound leave open. */
export type GuessChannel = "words" | "energy";

/** One channel holds the words of a line when its segments have this share of them and lead the other by `lead`. */
const CLEAR_WORDS = { share: 0.6, lead: 0.3 } as const;

/** Under this many words the same words stand in the other channel's segments too often to choose a channel alone. */
const WORDS_THAT_CHOOSE = 3;

/** The channel whose own segments hold the line's words. */
export function wordsSideFor(words: ChannelWords | undefined): "mic" | "call" | undefined {
    if (!words) {
        return undefined;
    }

    const side = words.mic >= words.call ? "mic" : "call";
    const held = Math.max(words.mic, words.call);
    return held >= CLEAR_WORDS.share && held - Math.min(words.mic, words.call) >= CLEAR_WORDS.lead ? side : undefined;
}

/**
 * The channel to listen on, for a guess only, of a line that `channelFor` calls `mixed`: where the recorder wrote the
 * line's words down, else where its sound clearly is (`energySideFor`). Two witnesses against each other choose
 * nothing, because a line heard on the wrong channel gets another person's name.
 */
export function guessSideFor(
    shares: Shares,
    words: ChannelWords | undefined
): { side: "mic" | "call"; channel: GuessChannel } | undefined {
    if (channelFor(shares).side !== "mixed") {
        return undefined;
    }

    const said = wordsSideFor(words);
    const heard = energySideFor(shares);
    if (said && heard && said !== heard) {
        return undefined;
    }

    if (said && words!.words >= WORDS_THAT_CHOOSE) {
        return { side: said, channel: "words" };
    }

    return heard && { side: heard, channel: "energy" };
}

export function isPredominantlyCall(channel: ChannelReading): boolean {
    return channel.side === "call";
}

export function isStrongCallForNaming(channel: ChannelReading): boolean {
    return isPredominantlyCall(channel) && channel.strong;
}

/** Only a predominantly call line can exclude a transmitting account from its full-span mute. */
export function mutedAccountsFor(channel: ChannelReading, muted: readonly string[] | undefined): readonly string[] {
    return isPredominantlyCall(channel) ? (muted ?? []) : [];
}

type SpeakingFacts = Pick<LineEvidence, "speaking" | "speakingUnknown"> & { ignoredIndicator?: boolean };
export type SpeakingState = { kind: "speaking"; names: string[] } | { kind: "empty" | "unknown" | "ignored" };

export function speakingStateFor(facts: SpeakingFacts): SpeakingState {
    if (facts.ignoredIndicator) {
        return { kind: "ignored" };
    }
    if (facts.speakingUnknown) {
        return { kind: "unknown" };
    }
    const names = Object.keys(facts.speaking).filter((name) => facts.speaking[name]! > 0);
    return names.length ? { kind: "speaking", names } : { kind: "empty" };
}

/**
 * The remote people among `people` whom the call's speaking indicator never shows speaking on any line. Nobody when
 * no line outside an ignored stretch shows a remote person speaking: then the indicator did not work in this meeting,
 * and its silence says nothing. Unlike `speakingStateFor`, a line whose reads are partly unknown still counts the
 * people its good reads show, and so does an ignored line: either is a sign that the person spoke.
 */
export function neverShownSpeaking(options: {
    lines: readonly SpeakingFacts[];
    people: readonly string[];
    remote: (name: string) => boolean;
}): string[] {
    const shown = (line: SpeakingFacts) => Object.keys(line.speaking).filter((name) => line.speaking[name]! > 0);
    if (!options.lines.some((line) => !line.ignoredIndicator && shown(line).some(options.remote))) {
        return [];
    }
    const keys = new Set(options.lines.flatMap(shown).map(nameKey));
    return [...new Set(options.people)].filter((person) => options.remote(person) && !keys.has(nameKey(person)));
}

type Stay = { fromSec: number; toSec?: number };
type Coverage = "full" | "partial" | "none";
export interface SpeakerFacts extends Shares, SpeakingFacts {
    /** Present only on this line. Never creates a confirmed microphone occupant. */
    localActivity?: string;
    seats?: MeetingSeats;
    selfName?: string;
    /** Meeting-local candidates, including guests with no people-book entry. */
    people?: readonly string[];
    /** Owner-confirmed roster accounts in the people book, including devices with no seat in this meeting. */
    devices?: readonly RoomDevice[];
    callStays?: ReadonlyArray<Stay & { name: string }>;
    /** Explicitly identified input for this line, by saved group id or device account. */
    endpoint?: string;
    /** C6's full-line mute coverage from lineEvidence, including resets and expiry. */
    muted?: readonly string[];
    /** The name that stands for a person the meeting holds under two names (`onePersonNames`). */
    personName?: (name: string) => string;
}

export interface Eligibility {
    channel: ChannelReading;
    choices: string[];
    excluded: Array<{ person: string; reason: string }>;
    reviewOnly: boolean;
    /** Everybody on the call was listed as muted while it sounded, so the list was not used. */
    staleMutes?: boolean;
    /** The one choice is somebody whom only a voice of the recording shows, so nobody is left by elimination. */
    onlyHeard?: boolean;
}

/** A known input with a full-span sole occupant needs calibrated energy before its seat can identify speech. */
export function seatSupportsName(eligibility: Eligibility, energyMic: number | undefined): boolean {
    return !eligibility.reviewOnly && energyMic !== undefined && energyMic >= 0 && energyMic <= 1;
}

/**
 * One candidate per person. `shown` is a person's name as the meeting shows it (`meetingNamer`): where it gives two
 * of `names` one name (the recording user's account beside the user's name, a guest account beside the person), one
 * of them stands for both, so their seats and stays count for one person. The shown name stands when the meeting
 * holds it; else the first spelling that is not an account (`absorbNames`). Undefined when no two names are one
 * person: a name with no second spelling in the meeting stays as the record holds it.
 */
export function onePersonNames(
    names: readonly string[],
    shown: (name: string) => string
): ((name: string) => string) | undefined {
    const stands = new Map<string, string>();
    for (const [key, group] of Map.groupBy([...new Set(names)], (name) => nameKey(shown(name)))) {
        if (new Set(group.map(nameKey)).size < 2) {
            continue;
        }

        const kept =
            group.find((name) => nameKey(name) === key) ?? group.find((name) => !name.includes("@")) ?? group[0]!;
        for (const name of group) {
            stands.set(nameKey(name), kept);
        }
    }

    return stands.size > 0 ? (name) => stands.get(nameKey(name)) ?? name : undefined;
}

/** Half-open intervals. Touching or overlapping rows cover a line only if there is no gap. */
function coverage(line: LineSpan, stays: readonly Stay[]): Coverage {
    const overlap = stays.filter(
        (stay) =>
            (stay.toSec ?? Infinity) > stay.fromSec &&
            stay.fromSec < line.toSec &&
            (stay.toSec ?? Infinity) > line.fromSec
    );
    if (!overlap.length) {
        return "none";
    }
    let end = line.fromSec;
    for (const stay of overlap.sort((a, b) => a.fromSec - b.fromSec)) {
        if (stay.fromSec > end) {
            break;
        }
        end = Math.max(end, stay.toSec ?? Infinity);
        if (end >= line.toSec) {
            return "full";
        }
    }
    return "partial";
}

function coverageByPerson(
    line: LineSpan,
    rows: ReadonlyArray<string | SeatSpan>,
    personKey: (name: string) => string
): Map<string, Coverage> {
    const byPerson = new Map<string, Stay[]>();
    for (const row of rows) {
        const { name, fromSec = 0, toSec } = seatSpan(row);
        const key = personKey(name);
        const stays = byPerson.get(key) ?? [];
        stays.push({ fromSec, toSec });
        byPerson.set(key, stays);
    }
    return new Map([...byPerson].map(([key, stays]) => [key, coverage(line, stays)]));
}

/** Physical occupancy and account attendance are independent clocks. A mapped call input transmits its
 * occupants through the device's account, even when an occupant's personal laptop is muted or offline. */
export function speakersFor(line: LineSpan, facts: SpeakerFacts): Eligibility {
    const { selfName, callStays = [] } = facts;
    const personName = facts.personName ?? ((name: string) => name);
    const personKey = (name: string) => nameKey(personName(name));
    const seats = withoutEmptyRemoteSeats(facts.seats);
    const channel = channelFor(facts);
    const speaking = speakingStateFor(facts);
    const shown = speaking.kind === "speaking" ? speaking.names : [];
    const mappings = new Map(facts.devices?.map((row) => [rosterAccountKey(row.account), row]));
    const human = (name: string) => !isRosterControl(name) && !mappings.has(rosterAccountKey(name));
    const roomSeats = (seats?.room ?? []).filter((row) => human(seatSpan(row).name));
    const room = coverageByPerson(line, roomSeats, personKey);
    const remote = coverageByPerson(
        line,
        (seats?.remote ?? []).filter((row) => human(row.name)),
        personKey
    );
    const call = coverageByPerson(
        line,
        callStays.filter((row) => human(row.name)),
        personKey
    );
    const mutedAccounts = mutedAccountsFor(channel, facts.muted);
    // A person can be in the call with two accounts: only a person whose every account here is muted is silent.
    const mutedKeys = new Set(mutedAccounts.map(nameKey));
    const heardAccounts = [
        ...callStays.filter((stay) => coverage(line, [stay]) !== "none").map((stay) => stay.name),
        ...shown,
    ].filter((name) => human(name) && !mutedKeys.has(nameKey(name)));
    const unmuted = new Set(heardAccounts.map(personKey));
    const muted = new Set(
        mutedAccounts
            .filter(human)
            .map(personKey)
            .filter((key) => !unmuted.has(key))
    );
    const people = new Set(facts.people?.map(personKey));
    const speakingKeys = new Set(shown.filter(human).map(personKey));
    const micId = channel.side === "mic" ? (facts.endpoint ?? "self") : "self";
    const micMapping = mappings.get(rosterAccountKey(micId));
    const mic = micMapping
        ? seats?.microphones?.find((row) => row.id === micMapping.group)
        : mappedMicrophone(seats, micId);
    const micMembers = mic && new Set(mic.people.map(personKey));
    const roomInput =
        seats && mic ? microphoneSide(seats, mic) === "room" : micMapping ? !micMapping.group : micId === "self";
    // A group id identifies a selected input. Only deviceId maps a roster account to that input.
    const deviceAccounts = new Map(
        (seats?.microphones ?? []).flatMap((group) =>
            group.deviceId ? [[rosterAccountKey(group.deviceId), group] as const] : []
        )
    );
    const indicated = facts.endpoint ?? (shown.length === 1 ? shown[0] : undefined);
    const localGroup =
        facts.endpoint !== undefined
            ? mappedMicrophone(seats, facts.endpoint)
            : indicated
              ? deviceAccounts.get(rosterAccountKey(indicated))
              : undefined;
    const groupMappings = facts.endpoint ? facts.devices?.filter((row) => row.group === facts.endpoint) : undefined;
    const mapping =
        (indicated ? mappings.get(rosterAccountKey(indicated)) : undefined) ??
        (localGroup?.deviceId ? mappings.get(rosterAccountKey(localGroup.deviceId)) : undefined) ??
        (groupMappings?.length === 1 ? groupMappings[0] : undefined);
    const group = mapping?.group ? seats?.microphones?.find((row) => row.id === mapping.group) : undefined;
    const device = mapping
        ? {
              deviceId: mapping.account,
              people: mapping.group
                  ? group && seats && microphoneSide(seats, group) === "room"
                      ? group.people
                      : []
                  : roomSeats.map((row) => seatSpan(row).name),
          }
        : localGroup;
    const account = device?.deviceId;
    const deviceMuted =
        account !== undefined && mutedAccounts.some((other) => rosterAccountKey(other) === rosterAccountKey(account));
    const deviceStays = account
        ? callStays.filter((row) => rosterAccountKey(row.name) === rosterAccountKey(account))
        : [];
    const accountStay = deviceStays.length ? coverage(line, deviceStays) : undefined;
    const deviceAway = accountStay !== undefined && accountStay !== "full";
    const deviceSide = mapping ? "room" : seats && localGroup ? microphoneSide(seats, localGroup) : undefined;
    const occupants = new Set(device?.people.map(personKey));
    const names = new Map<string, string>();
    const excluded: Eligibility["excluded"] = [];
    const listedDevices = new Set<string>();
    for (const name of [
        ...(facts.people ?? []),
        ...(seats?.room ?? []).map((row) => seatSpan(row).name),
        ...(seats?.remote ?? []).map((row) => row.name),
        ...callStays.map((stay) => stay.name),
        ...shown,
        ...(selfName ? [selfName] : []),
    ]) {
        const key = personKey(name);
        if (!human(name)) {
            const id = rosterAccountKey(name);
            if (!listedDevices.has(id)) {
                listedDevices.add(id);
                excluded.push({
                    person: name,
                    reason: isRosterControl(name)
                        ? "The platform reported a call control."
                        : "Mapped room device account.",
                });
            }
            continue;
        }
        if (key && !names.has(key)) {
            names.set(key, personName(name));
        }
    }

    const choices: string[] = [];
    let boundary = false;
    for (const [key, person] of names) {
        const roomCover = room.get(key);
        const remoteCover = remote.get(key);
        const callCover = call.get(key);
        const self = !!selfName && key === personKey(selfName);
        const observed = !seats && facts.localActivity && key === personKey(facts.localActivity);
        const atMic = roomCover === "full" || ((self || observed) && !room.size && !remoteCover);
        const micEligible = atMic && roomInput && (!micMembers || micMembers.has(key));
        const mappedAccount = deviceAccounts.get(rosterAccountKey(person));
        const onlyDevice = mappedAccount && !mappedAccount.people.some((member) => personKey(member) === key);
        let callReason: string | undefined;
        if (device) {
            if (!occupants.has(key)) {
                callReason = "Not an occupant of the indicated device.";
            } else if (deviceMuted) {
                callReason = "The transmitting device is muted.";
            } else if (deviceAway) {
                callReason = "The transmitting device is outside its call stay.";
            } else if ((deviceSide === "room" ? roomCover : remoteCover) !== "full") {
                callReason = "Device occupancy does not cover the line.";
            }
        } else if (onlyDevice) {
            callReason = "Mapped device account.";
        } else if (muted.has(key)) {
            callReason = "The personal call account is muted.";
        } else if (callCover !== undefined && callCover !== "full") {
            callReason = "Call attendance does not cover the line.";
        } else if (roomCover === "partial" || remoteCover === "partial") {
            callReason = "The line crosses a seat boundary.";
        } else if ((roomCover === "full" || (self && remoteCover !== "full")) && !speakingKeys.has(key)) {
            callReason = "At the room microphone without an indicated call input.";
        } else if (
            remoteCover !== "full" &&
            callCover !== "full" &&
            !speakingKeys.has(key) &&
            (roomCover !== undefined || remoteCover !== undefined || !people.has(key))
        ) {
            callReason = "No call seat or attendance covers the line.";
        }
        boundary ||=
            roomCover === "partial" || remoteCover === "partial" || (channel.side !== "mic" && callCover === "partial");
        if (!onlyDevice && ((channel.side !== "call" && micEligible) || (channel.side !== "mic" && !callReason))) {
            choices.push(person);
        } else {
            excluded.push({
                person,
                reason:
                    channel.side === "mic"
                        ? "Outside this microphone's occupancy."
                        : (callReason ?? "Mapped device account."),
            });
        }
    }

    // The call sounds here, so not everybody on it is muted: such a list is out of date. It is carried for minutes after
    // its reading, and a window that is not read again never corrects it. One muted person alone proves nothing: the
    // sound can be a notice of the call.
    if (choices.length === 0 && muted.size > 1 && !device && isPredominantlyCall(channel)) {
        return { ...speakersFor(line, { ...facts, muted: undefined }), reviewOnly: true, staleMutes: true };
    }

    // A sole survivor on an open roster is still only an elimination. A separate positive identity can be
    // assessed by the naming rule. Here only the confirmed occupancy of an input can stand on its own.
    const knownInput = channel.side === "mic" ? room.size > 0 : device !== undefined && facts.endpoint !== undefined;
    return {
        channel,
        choices,
        excluded,
        reviewOnly: !channel.strong || !knownInput || boundary || choices.length !== 1,
    };
}
