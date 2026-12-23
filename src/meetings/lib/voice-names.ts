import { IntervalIndex } from "@genesiscz/utils/array";
import { logger } from "@genesiscz/utils/logger";
import { DEFAULT_APPLY_ABOVE, type MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { printOffsetMs, toJoinedSec, VOICE_JOIN } from "@genesiscz/utils/meetings/record";
import type { ChannelEmbedding, LineEmbedding } from "@genesiscz/utils/meetings/voice";
import type { SampleSource } from "@genesiscz/utils/meetings/voice-library";
import type { VoicePrint, VoiceStore } from "@genesiscz/utils/meetings/voice-store";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { addVector, dot, unit } from "./engine/embedding/vectors";

export { addVector, dot, meanVoice, unit } from "./engine/embedding/vectors";

import { type AttributionMode, hasMeasuredLead } from "./engine/evidence/attribution";
import { type GroupAnchor, groupAnchors, nameGroupsByAnswers } from "./engine/identity/GroupAnchors";
import {
    type GroupCandidate,
    type GroupName,
    type GroupVoice,
    groupBand,
    groupNaming,
    nameGroupLines,
    nameGroups,
    poolVoice,
} from "./engine/identity/GroupNaming";
import { type LentVoice, type MainVoice, mainVoiceConfidence } from "./engine/identity/MainVoice";
import type { HeardTurn } from "./engine/input/RecordingObservations";
import { staysOnItsSide } from "./engine/learning/guess-sources";
import type { Seat, TrackKind } from "./sound";
import { LABEL_VOICE, type LabelContext, type LineLabel } from "./speaker-labels/types";
import { hearsEvery, marksSentences, segmentLine, type TurnName, type TurnRefusal } from "./voice-turns";

type VoiceSettings = MeetingsConfig["global"]["speakerLabels"]["voice"];
export type VoiceGate = VoiceSettings["gate"];
export type VoiceLine = LineEmbedding & {
    seat: Seat;
    track: TrackKind;
    fromSec?: number;
    toSec?: number;
    eligible?: string[];
    /** The voice group of the recording that speaks this line, when the recording was grouped. */
    group?: string;
    /** The voice group that speaks most of a line without `group`: it lends the line its name as a guess only. */
    mainVoice?: LentVoice & {
        /** Who may have spoken the line, where its own `eligible` is empty because its channel is not certain. */
        eligible?: string[];
    };
    /** How much `group` speaks in the line. It lowers the confidence of the line, never that of the group. */
    ownVoice?: MainVoice;
    /** The source's own speaker label of the line: the provider's grouping, which answers can confirm. */
    sourceLabel?: string;
};
type ReadyVoice = Extract<ChannelEmbedding, { quality: "ready" }>;

/** The voice groups of a grouped recording: each line heard as one voice, by its group, and each group's vector. */
export interface VoiceGroups {
    readonly voices: ReadonlyMap<string, GroupVoiceInput>;
    readonly lines: ReadonlyMap<number, string>;
    /** The grouping's turns of each line heard as several voices, by line index. */
    readonly turns?: ReadonlyMap<number, readonly HeardTurn[]>;
    /** The main voice of each line without a group of its own, by line index. */
    readonly mains?: ReadonlyMap<number, LentVoice>;
    /** How much the voice of `lines` speaks in each of its lines. */
    readonly own?: ReadonlyMap<number, MainVoice>;
}

/** A line the grouping heard as several voices: its turns, and the words a segment starts at. */
export interface TurnLine {
    index: number;
    seat: Seat;
    eligible?: string[];
    turns: readonly HeardTurn[];
    text: string;
    words?: TranscriptEntry["words"];
    /** The names an open question asks about on the line (`voiceTurnAsks`). A line without one is not cut. */
    asked?: readonly string[];
}

/** A voice group's own vector from the grouping (`global`), with the model it was encoded in. It names nobody. */
export interface GroupVoiceInput {
    readonly vector: readonly number[];
    readonly seconds: number;
    readonly seat: Seat;
    readonly track: TrackKind;
    readonly model?: string;
}
type Stay = LabelContext["attended"][number];

interface NamingInputs {
    attributionMode?: AttributionMode;
    /**
     * `group`: a line with a voice group takes the name of its whole group (`nameGroups`). A line without a group, and
     * every line under `line` (the default), is named alone.
     */
    naming?: "line" | "group";
    /** `group` naming: the grouping's own vector of each voice group, by `VoiceLine.group`. A group without one pools
     * the vectors of its lines. */
    groups?: ReadonlyMap<string, GroupVoiceInput>;
    /** `group` naming: the prints that may support a guess only (the second library tier), in place of `store`. */
    guess?: { readonly store: VoiceStore; readonly sources?: ReadonlyMap<VoicePrint, SampleSource> };
    lines: readonly VoiceLine[];
    store: VoiceStore;
    attended: readonly Stay[];
    gate: VoiceGate;
    minSeconds: number;
    /** Fewer prints than this on the line's seat and track keep a person out of a split between several people. */
    minSamples?: number;
    exclusion?: VoiceSettings["exclusion"];
    meeting?: string;
    /** The old ids of recordings a join absorbed into `meeting`, each with its offset: their samples are its own. */
    aliases?: ReadonlyMap<string, number>;
    lineKeys?: readonly string[];
    sources?: ReadonlyMap<VoicePrint, SampleSource>;
    certain?: LabelContext["certain"];
    /** The lines a person named in this meeting: they name their voice groups (`nameGroupsByAnswers`). */
    answered?: LabelContext["answered"];
    /** Lines that have a name already and may not teach, so they are not in `certain`. Exclusion leaves them out. */
    named?: ReadonlySet<number>;
    applyAbove?: number;
    /**
     * Remote people the call's speaking indicator never shows speaking in this meeting, while it shows another remote
     * person speaking (`speakerLabels.voice.skipUnsampledNeverSpeaking`). They are no possible speaker of a line.
     */
    neverShownSpeaking?: readonly string[];
    /** `group` naming: the lines heard as several voices, cut at their turns when every turn's group has a name. */
    turnLines?: readonly TurnLine[];
    /** Group naming: receives the sound's name of every voice group, before any line or label uses it. */
    onGroupNames?: OnGroupNames;
}

/**
 * The sound's name of every voice group with an open line. `withoutAnswers` holds the name of every group, also of one
 * whose lines are all decided, from the samples of other meetings alone: nothing a person decided in this meeting is
 * in it, so it can contradict an answer.
 */
export type OnGroupNames = (names: readonly GroupName[], withoutAnswers?: readonly GroupName[]) => void;

interface WindowPrint {
    lineKey?: string;
    fromSec: number;
    toSec: number;
    vector: number[];
    voice?: ReadyVoice;
}

interface VoiceVector {
    seat: Seat;
    track: TrackKind;
    model: string;
    vector: number[];
}
type Target = VoiceVector & WindowPrint & { voice: ReadyVoice };

interface Profile {
    sum: number[];
    count: number;
    windows: WindowPrint[];
    /** The same-meeting windows by their line time, and by their source audio and channel, for the overlap lookups. */
    byTime: IntervalIndex<WindowPrint>;
    byAudio: Map<string, IntervalIndex<WindowPrint>>;
    /** The windows by their transcript line, and the spans of every window and of the windows without a line key. */
    byLineKey: Map<string, WindowPrint[]>;
    spans: Set<string>;
    keylessSpans: Set<string>;
    external: number[][];
    /** The prints of `external` that a voice of another seat may not use (`staysOnItsSide`). */
    ownSeat: Set<number[]>;
}

function audioKey(voice: ReadyVoice): string {
    return `${voice.source.audioPath}\0${voice.channel}`;
}

function profileKey(person: string, sample: VoiceVector): string {
    return [person, sample.seat, sample.track, sample.model, sample.vector.length].join("\0");
}

/** A person's profiles in the vector space of `sample` (its model and length): its own seat and track, or every seat. */
function profilesOf(input: {
    profiles: ReadonlyMap<string, Profile>;
    person: string;
    sample: VoiceVector;
    anySeat: boolean;
}): Profile[] {
    const { profiles, person, sample } = input;
    if (!input.anySeat) {
        const own = profiles.get(profileKey(person, sample));
        return own ? [own] : [];
    }

    return [...profiles].flatMap(([key, profile]) => {
        const [owner, seat, , model, length] = key.split("\0");
        if (owner !== person || model !== sample.model || length !== String(sample.vector.length)) {
            return [];
        }

        const own = seat === sample.seat || profile.ownSeat.size === 0;
        return [own ? profile : { ...profile, external: profile.external.filter((row) => !profile.ownSeat.has(row)) }];
    });
}

/** Only this meeting's windows can overlap the target. The other prints contribute to a reusable sum. */
function voiceProfiles(options: NamingInputs, people: string[]) {
    const profiles = new Map<string, Profile>();
    const enrolled = new Set<string>();
    const canonical = new Map<string, string | undefined>();
    function add(name: string, sample: VoiceVector & { window?: WindowPrint; ownSeat?: boolean }) {
        if (!canonical.has(name)) {
            canonical.set(
                name,
                people.find((person) => sameName(name, person))
            );
        }
        const person = canonical.get(name);
        if (!person) {
            return;
        }
        enrolled.add(person);
        const { vector, window } = sample;
        const key = profileKey(person, sample);
        const profile: Profile = profiles.get(key) ?? {
            sum: Array<number>(vector.length).fill(0),
            count: 0,
            windows: [],
            byTime: new IntervalIndex(),
            byAudio: new Map(),
            byLineKey: new Map(),
            spans: new Set(),
            keylessSpans: new Set(),
            external: [],
            ownSeat: new Set(),
        };
        if (window) {
            const span = `${window.fromSec}:${window.toSec}`;
            // Two windows of one transcript line are the same window; without both line keys, the same span is.
            if (
                window.lineKey
                    ? profile.byLineKey.has(window.lineKey) || profile.keylessSpans.has(span)
                    : profile.spans.has(span)
            ) {
                return;
            }
            profile.spans.add(span);
            if (!window.lineKey) {
                profile.keylessSpans.add(span);
            }
            if (window.lineKey !== undefined) {
                profile.byLineKey.set(window.lineKey, [...(profile.byLineKey.get(window.lineKey) ?? []), window]);
            }
            profile.windows.push(window);
            profile.byTime.add(window.fromSec, window.toSec, window);
            if (window.voice) {
                const byAudio = profile.byAudio.get(audioKey(window.voice)) ?? new IntervalIndex();
                byAudio.add(window.voice.fromSec, window.voice.toSec, window);
                profile.byAudio.set(audioKey(window.voice), byAudio);
            }
        } else {
            profile.external.push(vector);
            if (sample.ownSeat) {
                profile.ownSeat.add(vector);
            }
        }
        addVector(profile.sum, vector, 1);
        profile.count++;
        profiles.set(key, profile);
    }

    for (const [name, person] of Object.entries(options.store.people)) {
        const seen = new Set<string>();
        for (const sample of person.samples) {
            const vector = unit(sample.embedding);
            const source = options.sources?.get(sample);
            const identity =
                source && [source.rootMeeting, source.lineKey, sample.track, sample.embedding.length].join("\0");
            if (!vector || (identity && seen.has(identity))) {
                continue;
            }
            if (identity) {
                seen.add(identity);
            }
            add(name, {
                seat: sample.seat,
                track: sample.track,
                model: options.store.model,
                vector,
                ownSeat: staysOnItsSide(source),
                window: ownWindow({
                    meeting: source?.rootMeeting ?? sample.meeting,
                    lineKey: source?.lineKey,
                    sample,
                    vector,
                    options,
                }),
            });
        }
    }
    for (const line of options.lines) {
        const person = options.certain?.get(line.index);
        const voice = line.channels.find((channel) => channel.quality === "ready");
        if (!person || !voice) {
            continue;
        }
        const fromSec = line.fromSec ?? voice.fromSec;
        const toSec = line.toSec ?? voice.toSec;
        const vector = unit(voice.embedding);
        if (
            vector &&
            toSec - fromSec >= options.minSeconds &&
            options.attended.some(
                (stay) =>
                    stay.seat === line.seat &&
                    sameName(stay.person, person) &&
                    stay.fromSec <= fromSec &&
                    stay.toSec >= toSec
            )
        ) {
            add(person, {
                seat: line.seat,
                track: line.track,
                model: voice.model,
                vector,
                window: { fromSec, toSec, vector, voice, lineKey: options.lineKeys?.[line.index] },
            });
        }
    }
    return { profiles, enrolled };
}

/**
 * The same-meeting windows that overlap the target: the same transcript line (`lineKey`), the line time, or the same
 * source audio and channel. Looked up in the profile's indexes, so a long meeting does not scan every training window
 * for every target line.
 */
function overlappingWindows(profile: Profile, { fromSec, toSec, voice, lineKey }: Target): Set<WindowPrint> {
    const found = new Set(profile.byTime.overlapping(fromSec, toSec));
    for (const window of profile.byAudio.get(audioKey(voice))?.overlapping(voice.fromSec, voice.toSec) ?? []) {
        found.add(window);
    }
    for (const window of lineKey === undefined ? [] : (profile.byLineKey.get(lineKey) ?? [])) {
        found.add(window);
    }
    return found;
}

function profileScore(profile: Profile, target: Target) {
    const overlaps = overlappingWindows(profile, target);
    if (overlaps.size === profile.count) {
        return undefined;
    }
    const sum = overlaps.size ? [...profile.sum] : profile.sum;
    for (const print of overlaps) {
        addVector(sum, print.vector, -1);
    }
    const length = Math.hypot(...sum);
    if (length <= Number.EPSILON * profile.count) {
        return undefined;
    }
    return Math.max(-1, Math.min(1, dot(target.vector, sum) / length));
}

/** Compare the individual prints too. A poor match to a person's mean can hide a close match to one of their lines. */
function closestPrint(profile: Profile, target: Target): number {
    let closest = -1;
    for (const print of profile.external) {
        closest = Math.max(closest, dot(target.vector, print));
    }
    const overlaps = overlappingWindows(profile, target);
    for (const print of profile.windows) {
        if (!overlaps.has(print)) {
            closest = Math.max(closest, dot(target.vector, print.vector));
        }
    }
    return Math.min(1, closest);
}

/**
 * The better of a group's names from the two passes: samples of its own seat and track first, then samples of any seat,
 * which never name for sure.
 */
function strongerPass(name: GroupName, wide: GroupName): GroupName {
    if (name.outcome === "named" || wide.outcome === "unknown" || !wide.person) {
        return name.outcome === "named" ? name : wide;
    }

    // Samples of the voice's own side say the same person: that match is the stronger one, and it may be sure.
    if (name.outcome === "guess" && name.person && !name.basis && sameName(name.person, wide.person)) {
        return name;
    }

    return { ...wide, outcome: "guess", basis: wide.basis ?? "any-seat" };
}

/** Names every voice group from the samples of other meetings alone. A name by elimination compares nothing. */
function namesWithoutAnswers(options: {
    groups: NamingInputs["groups"];
    model: string;
    stays: readonly Stay[];
    profiles: ReadonlyMap<string, Profile>;
}): GroupName[] {
    const { model, stays, profiles } = options;
    const channels = new Map<string, { sample: VoiceVector; voices: GroupVoice[] }>();
    for (const [group, given] of options.groups ?? []) {
        const vector = unit([...given.vector]);
        if (!vector || !model || given.model !== model) {
            continue;
        }

        const sample = { seat: given.seat, track: given.track, model, vector };
        const key = [sample.seat, sample.track, vector.length].join("\0");
        const channel = channels.get(key) ?? { sample, voices: [] };
        channel.voices.push({ group, vector, seconds: given.seconds });
        channels.set(key, channel);
    }

    return [...channels.values()].flatMap(({ sample, voices }) => {
        const people = new Set(stays.filter((stay) => stay.seat === sample.seat).map((stay) => stay.person));
        const pass = (anySeat: boolean) =>
            nameGroups({
                groups: voices,
                candidates: [...people].map((person) => ({
                    person,
                    prints: profilesOf({ profiles, person, sample, anySeat }).flatMap((profile) => profile.external),
                })),
                cohort: [],
            });
        const anySeat = pass(true);
        return pass(false)
            .map((name, i) => strongerPass(name, anySeat[i]!))
            .filter((name) => name.basis !== "elimination");
    });
}

/** Pure seat- and time-scoped proposals. Every excluded name needs a human answer. */
/**
 * Where a sample of this meeting sits, so it is never compared with its own line: a sample saved under the meeting's
 * id, or under the old id of a recording a join absorbed into it (its seconds moved onto the joined clock).
 */
function ownWindow(input: {
    meeting: string;
    lineKey: string | undefined;
    sample: { meeting: string; fromSec: number; toSec: number };
    vector: number[];
    options: Pick<NamingInputs, "meeting" | "aliases">;
}) {
    const offsetMs = printOffsetMs({ root: input.meeting, meeting: input.sample.meeting }, input.options);

    if (offsetMs === undefined) {
        return undefined;
    }

    return {
        lineKey: input.lineKey,
        fromSec: toJoinedSec(input.sample.fromSec, offsetMs),
        toSec: toJoinedSec(input.sample.toSec, offsetMs),
        vector: input.vector,
    };
}

/**
 * Names whole voice groups, then their lines. A group's voice is the grouping's own vector of it (`groups`), or else
 * the pooled speech of its lines; it is compared with the prints of the people at its seat and track. Both passes
 * (same-track prints, then prints of every seat) score on one scale, the fixed prior: the second pass decides every
 * group the first does not name. A line takes the name, the confidence and the band of its group; a line whose own
 * vector prefers another person keeps that person as `next`. The result holds only lines of a group with a voice.
 *
 * The lines a person named in this meeting (`answered`) get no label, and they name the groups first: a group takes
 * the person its answered lines name, or the answered person its voice is closest to (`nameGroupsByAnswers`). Such a
 * name is always a guess, and it wins over a name from prints that disagrees.
 *
 * A line with a `mainVoice` only takes the finished name of that group, with less confidence. It is no member of the
 * group: it gives the group no voice, no answer and no attendee. A group whose own lines are all answered lends such a
 * line the person of its answers.
 */
function nameByVoiceGroup(options: NamingInputs): { lines: Map<number, LineLabel>; groups: Map<string, TurnName> } {
    const prints = options.guess ? { ...options, store: options.guess.store, sources: options.guess.sources } : options;
    const people: string[] = [];
    const stays = options.attended.map((stay) => {
        const person = people.find((other) => sameName(other, stay.person));
        if (person) {
            return { ...stay, person };
        }
        people.push(stay.person);
        return stay;
    });
    const { profiles } = voiceProfiles(prints, people);
    interface Member {
        line: VoiceLine;
        vector?: number[];
        fromSec: number;
        toSec: number;
    }
    const channels = new Map<string, { sample: VoiceVector; groups: Map<string, Member[]>; anchors: GroupAnchor[] }>();
    const guests = new Map<string, VoiceLine[]>();
    for (const line of options.lines) {
        if (line.group === undefined) {
            if (line.mainVoice && !options.answered?.has(line.index) && !options.certain?.has(line.index)) {
                const waiting = guests.get(line.mainVoice.group) ?? [];
                waiting.push(line);
                guests.set(line.mainVoice.group, waiting);
            }

            continue;
        }
        const given = options.groups?.get(line.group);
        const voice = line.channels.find((channel) => channel.quality === "ready");
        const own =
            voice && (!prints.store.model || prints.store.model === voice.model) ? unit(voice.embedding) : undefined;
        const fromSec = line.fromSec ?? voice?.fromSec;
        const toSec = line.toSec ?? voice?.toSec;
        if (fromSec === undefined || toSec === undefined) {
            continue;
        }
        let sample: VoiceVector | undefined;
        const vector = given && unit([...given.vector]);
        if (given) {
            // The grouping's vector compares with a print only in the library's own model.
            sample =
                vector && given.seat === line.seat && given.model && given.model === prints.store.model
                    ? { seat: given.seat, track: given.track, model: given.model, vector }
                    : undefined;
        } else if (voice && own && toSec - fromSec >= options.minSeconds) {
            sample = { seat: line.seat, track: line.track, model: voice.model, vector: own };
        }
        if (!sample) {
            continue;
        }
        const key = [sample.seat, sample.track, sample.model, sample.vector.length].join("\0");
        const channel = channels.get(key) ?? { sample, groups: new Map<string, Member[]>(), anchors: [] };
        channels.set(key, channel);
        const answered = options.answered?.get(line.index);
        if (answered !== undefined) {
            const person = people.find((other) => sameName(other, answered)) ?? answered;
            // The line's own voice counts only where it is training material; the answer counts in its group anyway.
            const vector = options.certain?.has(line.index) ? own : undefined;
            channel.anchors.push({ group: line.group, person, vector });
            continue;
        }

        if (options.certain?.has(line.index)) {
            continue;
        }

        channel.groups.set(line.group, [
            ...(channel.groups.get(line.group) ?? []),
            { line, vector: own, fromSec, toSec },
        ]);
    }

    options.onGroupNames?.(
        [],
        namesWithoutAnswers({ groups: options.groups, model: prints.store.model, stays, profiles })
    );
    const labels = new Map<number, LineLabel>();
    const groupNames = new Map<string, TurnName>();
    for (const { sample, groups, anchors } of channels.values()) {
        const members = [...groups.values()].flat();
        const present = stays.filter(
            (stay) =>
                stay.seat === sample.seat &&
                members.some((member) => stay.fromSec < member.toSec && stay.toSec > member.fromSec)
        );
        // A print cut from a grouped line of this meeting would compare the group with itself.
        const candidatesOf = (anySeat: boolean) =>
            [...new Set(present.map((stay) => stay.person))].map(
                (person): GroupCandidate => ({
                    person,
                    prints: profilesOf({ profiles, person, sample, anySeat }).flatMap((profile) => [
                        ...profile.external,
                        ...profile.windows
                            .filter(
                                (window) =>
                                    !members.some(
                                        (member) => window.fromSec < member.toSec && window.toSec > member.fromSec
                                    )
                            )
                            .map((window) => window.vector),
                    ]),
                })
            );
        const candidates = candidatesOf(false);
        const voices = [...groups].flatMap(([group, own]) => {
            const given = options.groups?.get(group);
            const pooled = given
                ? { vector: unit([...given.vector]), seconds: given.seconds }
                : poolVoice(
                      own.flatMap((member) =>
                          member.vector ? [{ vector: member.vector, seconds: member.toSec - member.fromSec }] : []
                      )
                  );
            return pooled?.vector ? [{ group, vector: pooled.vector, seconds: pooled.seconds }] : [];
        });
        // One scale: no cohort in either pass, so both standardise against the fixed prior.
        const sameTrack = nameGroups({ groups: voices, candidates, cohort: [] });
        const anySeat = nameGroups({ groups: voices, candidates: candidatesOf(true), cohort: [] });
        const answers = nameGroupsByAnswers({
            groups: voices,
            anchors,
            seated: new Set(present.map((stay) => stay.person)).size,
        });
        const answeredGroups = new Map(answers.names.map((name) => [name.group, name]));
        // A voice whose own lines are all answered has no member left to name, only the lines it leads.
        const settled = [...new Set(anchors.map((anchor) => anchor.group))].flatMap((group): GroupVoice[] =>
            groups.has(group) || !guests.has(group)
                ? []
                : [{ group, vector: options.groups?.get(group)?.vector ?? [], seconds: 0 }]
        );
        const lent = settled.length
            ? nameGroupsByAnswers({
                  groups: [...voices, ...settled],
                  anchors,
                  seated: new Set(present.map((stay) => stay.person)).size,
              }).names.filter((name) => settled.some((voice) => voice.group === name.group))
            : [];
        const names = sameTrack.map((name, i): GroupName => {
            const answered = answeredGroups.get(name.group);
            // The answers win over a name from prints. Prints that name the same person add their confidence.
            if (answered?.person) {
                const agrees = name.outcome === "named" && name.person === answered.person;
                return agrees ? { ...answered, confidence: Math.max(answered.confidence, name.confidence) } : answered;
            }

            return strongerPass(name, anySeat[i]!);
        });
        options.onGroupNames?.([
            ...names.map((name) =>
                name.basis === "elimination" && !options.exclusion?.enabled
                    ? { ...name, outcome: "unknown" as const }
                    : name
            ),
            ...lent,
        ]);
        const byGroup = new Map([...names, ...lent].map((name) => [name.group, name]));
        for (const name of names) {
            // A name by elimination is a guess only where its exclusion setting allows one; a turn takes no such name.
            if (name.person && name.outcome !== "unknown" && name.basis !== "elimination") {
                groupNames.set(name.group, { person: name.person, confidence: name.confidence, band: groupBand(name) });
            }
        }
        const linesOf = (answered: boolean) =>
            [...groups].flatMap(([group, own]) =>
                (byGroup.get(group)?.basis === "answered") === answered
                    ? own.map((member) => ({ line: member.line.index, group, vector: member.vector }))
                    : []
            );
        const lines = [
            ...nameGroupLines({ names, candidates, lines: linesOf(false) }),
            // A line of an answered group dissents against the answered voices of this meeting, not against prints.
            ...nameGroupLines({
                names,
                candidates: answers.candidates,
                lines: linesOf(true),
                rule: { ...groupNaming, dissentLead: groupAnchors.dissentLead },
            }),
        ];
        const shared = [...names, ...lent].flatMap((name) =>
            (guests.get(name.group) ?? []).map((line) => ({
                line: line.index,
                group: name.group,
                person: name.person,
                outcome: name.outcome,
                confidence: mainVoiceConfidence(name.confidence, line.mainVoice!),
                dissent: undefined,
                share: line.mainVoice!.share,
            }))
        );
        const byIndex = new Map(
            [...members.map((member) => member.line), ...shared.flatMap((row) => guests.get(row.group)!)].map(
                (line) => [line.index, line]
            )
        );
        for (const named of [...lines.map((row) => ({ ...row, share: undefined })), ...shared]) {
            const line = byIndex.get(named.line)!;
            const person = named.person;
            // A line that only some people can have spoken keeps its own label when the group names somebody else.
            const eligible = named.share === undefined ? line.eligible : (line.mainVoice!.eligible ?? line.eligible);
            if (person && eligible && !eligible.some((name) => sameName(name, person))) {
                continue;
            }
            const group = byGroup.get(named.group)!;
            const score =
                named.share === undefined && line.ownVoice
                    ? mainVoiceConfidence(named.confidence, line.ownVoice)
                    : named.confidence;
            const base = {
                labeler: "voice" as const,
                index: line.index,
                seat: sample.seat,
                score,
                band:
                    group.basis === "answered" && named.dissent
                        ? ("check" as const)
                        : groupBand(named.share === undefined ? group : { ...group, confidence: named.confidence }),
                voiceGroup: named.group,
                ...(named.share === undefined ? {} : { mainVoice: named.share }),
                ...(named.share !== undefined && line.mainVoice!.channel ? { channel: line.mainVoice!.channel } : {}),
                ...(group.basis === "answered" ? { groupBasis: "answered" as const } : {}),
            };
            const next = named.dissent ? { next: { person: named.dissent.person, score: named.dissent.lead } } : {};
            // The only attendee without prints, for the only group nobody took: the exclusion of the per-line pass,
            // with its setting and its score under the apply threshold.
            const exclusion =
                group.basis === "elimination" && options.exclusion?.enabled ? options.exclusion : undefined;
            const applyAbove = options.applyAbove ?? DEFAULT_APPLY_ABOVE;
            labels.set(
                line.index,
                !person || named.outcome === "unknown" || (group.basis === "elimination" && !exclusion)
                    ? { ...base, reason: "below-gate" }
                    : exclusion
                      ? {
                            ...base,
                            person,
                            reason: "exclusion",
                            reviewOnly: true,
                            score: Math.min(score, exclusion.maxConfidence, Math.max(0, applyAbove - 0.01)),
                        }
                      : {
                            ...base,
                            ...next,
                            person,
                            reason: "named",
                            ...(named.outcome === "guess" ? { reviewOnly: true } : {}),
                        }
            );
        }
    }
    return { lines: labels, groups: groupNames };
}

/**
 * The lines heard as several voices whose every turn has a named group: one guess per line, cut where the voices
 * change (`segmentLine`). The label names the line's voices joined (`VOICE_JOIN`) and carries the segments; it is
 * review-only, so it shows with its percentage and is never applied. Only a line an open question asks about is cut,
 * and only when the cut hears every voice of each name asked: elsewhere the line keeps its whole-line guess.
 */
function nameVoiceTurns(
    lines: readonly TurnLine[],
    names: ReadonlyMap<string, TurnName>,
    meeting: string | undefined
): Map<number, LineLabel> {
    const labels = new Map<number, LineLabel>();
    const refused: Partial<Record<TurnRefusal | "not-asked" | "unheard", number[]>> = {};
    const refuse = (reason: keyof typeof refused, index: number) => {
        refused[reason] = [...(refused[reason] ?? []), index];
    };
    const punctuated = marksSentences(lines.map((line) => line.text));
    for (const line of lines) {
        if (!line.asked?.length) {
            refuse("not-asked", line.index);
            continue;
        }

        const segmented = segmentLine({
            turns: line.turns,
            names,
            text: line.text,
            words: line.words,
            eligible: line.eligible,
            punctuated,
        });
        if ("refused" in segmented) {
            refuse(segmented.refused, line.index);
            continue;
        }

        const voices = segmented.segments
            .map((segment) => segment.person)
            .filter((person, index, all) => all.findIndex((other) => sameName(other, person)) === index);
        if (!line.asked.every((name) => hearsEvery(voices, name))) {
            refuse("unheard", line.index);
            continue;
        }

        labels.set(line.index, {
            labeler: "voice",
            index: line.index,
            seat: line.seat,
            person: voices.join(VOICE_JOIN),
            score: segmented.score,
            band: segmented.band,
            reason: "named",
            reviewOnly: true,
            turns: { segments: segmented.segments, placement: segmented.placement },
        });
    }

    if (lines.length) {
        logger.debug(
            { meeting, lines: lines.length, punctuated, cut: [...labels.keys()], refused },
            "voice turns: lines cut at their turns"
        );
    }

    return labels;
}

/**
 * The third layer: the source's own speaker label as a voice group. The provider put the lines of one seat under a
 * label; the lines of that label a person named in this meeting say whose it is and how well the label holds
 * (`nameGroupsByAnswers`, by the answers alone). A line takes that person as a guess, never as an applied name.
 */
function nameBySourceLabel(options: NamingInputs): Map<number, LineLabel> {
    const labels = new Map<number, LineLabel>();
    if (!options.answered?.size) {
        return labels;
    }

    const spelled = (name: string) => options.attended.find((stay) => sameName(stay.person, name))?.person ?? name;
    const anchors: GroupAnchor[] = [];
    const members = new Map<string, VoiceLine[]>();
    for (const line of options.lines) {
        if (line.sourceLabel === undefined) {
            continue;
        }

        const group = `${line.seat}:${line.sourceLabel}`;
        const answered = options.answered.get(line.index);
        if (answered !== undefined) {
            anchors.push({ group, person: spelled(answered) });
        } else if (!options.certain?.has(line.index)) {
            const lines = members.get(group) ?? [];
            lines.push(line);
            members.set(group, lines);
        }
    }
    const { names } = nameGroupsByAnswers({
        groups: [...members.keys()].map((group) => ({ group, vector: [], seconds: 0 })),
        anchors,
    });
    for (const name of names) {
        const person = name.person;
        for (const line of members.get(name.group) ?? []) {
            if (!person || (line.eligible && !line.eligible.some((allowed) => sameName(allowed, person)))) {
                continue;
            }

            labels.set(line.index, {
                labeler: "voice",
                index: line.index,
                seat: line.seat,
                score: name.confidence,
                band: groupBand(name),
                voiceGroup: `${LABEL_VOICE}${name.group}`,
                groupBasis: "answered",
                person,
                reason: "named",
                reviewOnly: true,
            });
        }
    }
    return labels;
}

/**
 * One guess from the two groupings of a line: the recording's voice group and the source's label. Where both name the
 * same person, each adds to the confidence. Where they name two people, the more confident one is the guess, the other
 * is kept as `next`, and the line is unsure.
 */
function joinGuesses(heard: LineLabel | undefined, labelled: LineLabel | undefined): LineLabel | undefined {
    if (!heard?.person || !labelled?.person) {
        return heard?.person ? heard : labelled;
    }

    const scores = { heard: heard.score ?? 0, labelled: labelled.score ?? 0 };
    if (sameName(heard.person, labelled.person)) {
        const score = 1 - (1 - scores.heard) * (1 - scores.labelled);
        // A guess by elimination carries its own review fields: the answered label is the plainer base.
        const base = heard.reason === "named" ? heard : labelled;
        return {
            ...base,
            score,
            groupBasis: "answered",
            band: base.next ? "check" : groupBand({ confidence: score, basis: "answered" }),
        };
    }

    const [first, other] = scores.heard >= scores.labelled ? [heard, labelled] : [labelled, heard];
    return { ...first, band: "check", next: { person: other.person ?? "", score: other.score ?? 0 } };
}

/** A per-line label that shows a name by itself: a human sees it as a name, not as a guess. */
function namesByItself(label: LineLabel): boolean {
    return label.reason === "named" && label.person !== undefined && !label.reviewOnly;
}

export function nameByVoice(options: NamingInputs): LineLabel[] {
    const alone = nameLinesByVoice(options);
    if (options.naming !== "group") {
        return alone;
    }
    // The second and third layer: a group's name is a guess for each of its lines, from the recording's voice groups
    // and from the source's labels that answers confirm; a name the per-line pass gives stays.
    const grouped = nameByVoiceGroup(options);
    const labelled = nameBySourceLabel(options);
    // A line heard as several voices has no group of its own; its turns' groups name its pieces.
    const turned = nameVoiceTurns(options.turnLines ?? [], grouped.groups, options.meeting);
    const ownName: number[] = [];
    const named = alone.map((label) => {
        const group = joinGuesses(grouped.lines.get(label.index), labelled.get(label.index));
        const turns = turned.get(label.index);
        turned.delete(label.index);
        if (namesByItself(label)) {
            if (turns) {
                ownName.push(label.index);
            }

            return label;
        }

        if (turns) {
            return turns;
        }

        return group?.person ? { ...group, reviewOnly: true } : label;
    });
    if (ownName.length) {
        logger.debug(
            { meeting: options.meeting, lines: ownName },
            "voice turns: the line's own voice name wins over its cut"
        );
    }

    return [...named, ...turned.values()].sort((a, b) => a.index - b.index);
}

function nameLinesByVoice(options: NamingInputs): LineLabel[] {
    const { gate, exclusion, applyAbove = DEFAULT_APPLY_ABOVE, minSamples = 1 } = options;
    const guarded = options.attributionMode === "guarded";
    const neverShown = guarded ? undefined : options.neverShownSpeaking;
    const people: string[] = [];
    const stays = options.attended.map((stay) => {
        const person = people.find((other) => sameName(other, stay.person));
        if (person) {
            return { ...stay, person };
        }
        people.push(stay.person);
        return stay;
    });
    const { profiles, enrolled } = voiceProfiles(options, people);
    const groups = new Map<Stay, Array<{ label: LineLabel; vector: number[]; model: string }>>();
    const labels = options.lines.map((line): LineLabel => {
        const base = { labeler: "voice" as const, index: line.index, seat: line.seat };
        const voice = line.channels.find((channel) => channel.quality === "ready");
        const vector = voice && unit(voice.embedding);
        if (
            !voice ||
            !vector ||
            (options.store.model && options.store.model !== voice.model && !options.certain?.size)
        ) {
            return { ...base, reason: "no-voice" };
        }
        const fromSec = line.fromSec ?? voice.fromSec;
        const toSec = line.toSec ?? voice.toSec;
        if (toSec - fromSec < options.minSeconds) {
            return { ...base, reason: "no-voice" };
        }
        const target = {
            lineKey: options.lineKeys?.[line.index],
            seat: line.seat,
            track: line.track,
            model: voice.model,
            vector,
            fromSec,
            toSec,
            voice,
        };
        const touching = stays.filter(
            (stay) => stay.seat === line.seat && stay.fromSec < toSec && stay.toSec > fromSec
        );
        const present = new Map(
            touching.filter((stay) => stay.fromSec <= fromSec && stay.toSec >= toSec).map((stay) => [stay.person, stay])
        );
        const eligiblePeople = [...present.keys()].filter(
            (person) => !line.eligible || line.eligible.some((name) => sameName(name, person))
        );
        // Someone the indicator never shows speaking and who has no print is not one of the voices of this line.
        const splitPeople = eligiblePeople.filter(
            (person) => profiles.has(profileKey(person, target)) || !neverShown?.some((name) => sameName(name, person))
        );
        // In a split between three or more people, a person with fewer prints than `minSamples` (saved samples and
        // the lines confirmed here, the line itself not counted) takes no part: one print cannot tell their voice from
        // the others', and the best sampled voice won lines that may be theirs. They count as a person with no sample.
        const few = new Set<string>();
        const candidates = eligiblePeople
            .flatMap((person) => {
                const profile = profiles.get(profileKey(person, target));
                if (
                    profile &&
                    splitPeople.length > 2 &&
                    profile.count - overlappingWindows(profile, target).size < minSamples
                ) {
                    few.add(person);
                    return [];
                }

                const score = profile && profileScore(profile, target);
                return score === undefined ? [] : [{ person, score }];
            })
            .sort((a, b) => b.score - a.score);
        const [first, second] = candidates;
        // A person the indicator never shows speaking, while it shows others, said none of these lines: without a
        // usable sample they hold no line back, raise no gate and are never offered by exclusion.
        const missing = [...present.values()].filter(
            (stay) =>
                eligiblePeople.includes(stay.person) &&
                !candidates.some((sample) => sample.person === stay.person) &&
                !neverShown?.some((name) => sameName(name, stay.person))
        );
        const unknown = missing[0];
        const waiting = unknown && few.has(unknown.person) ? "few-samples" : "unsampled-present";
        if (!first) {
            return {
                ...base,
                reason: unknown ? waiting : "no-rival-sample",
                ...(unknown && (missing.length === 1 || few.has(unknown.person))
                    ? { next: { person: unknown.person, score: 0 } }
                    : {}),
            };
        }
        const scored = { ...base, score: first.score, ...(second ? { next: second } : {}) };
        if (present.size === 1 && first.score < gate.strangerScore) {
            return { ...scored, next: first, reason: "not-the-seat-person" };
        }
        let margin = gate.score - first.score;
        if (
            exclusion?.enabled &&
            unknown &&
            missing.length === 1 &&
            (!enrolled.has(unknown.person) || few.has(unknown.person)) &&
            !options.certain?.has(line.index) &&
            !options.named?.has(line.index) &&
            touching.every((stay) => present.has(stay.person)) &&
            (!line.eligible ||
                line.eligible.every((name) => eligiblePeople.some((person) => sameName(person, name)))) &&
            margin > 0 &&
            margin >= exclusion.margin
        ) {
            let closest = first;
            for (const candidate of candidates) {
                const profile = profiles.get(profileKey(candidate.person, target))!;
                const score = closestPrint(profile, target);
                if (score > closest.score) {
                    closest = { person: candidate.person, score };
                }
            }
            margin = gate.score - closest.score;
            if (margin > 0 && margin >= exclusion.margin) {
                const label: LineLabel = { ...base, next: closest, reason: "exclusion-too-few-lines", margin };
                const group = groups.get(unknown) ?? [];
                group.push({ label, vector, model: voice.model });
                groups.set(unknown, group);
                return label;
            }
        }
        if (unknown && first.score < gate.unsampledScore) {
            return {
                ...scored,
                ...(missing.length === 1 || few.has(unknown.person)
                    ? { next: { person: unknown.person, score: 0 } }
                    : {}),
                reason: waiting,
            };
        }
        // Somebody who came or left during the line may be its speaker too, and no score above compared them.
        const passing = touching.find(
            ({ person }) =>
                !present.has(person) &&
                (!line.eligible || line.eligible.some((name) => sameName(name, person))) &&
                (profiles.has(profileKey(person, target)) || !neverShown?.some((name) => sameName(name, person)))
        );
        if (passing && first.score < gate.unsampledScore) {
            return profiles.has(profileKey(passing.person, target))
                ? { ...scored, reason: "below-gate" }
                : { ...scored, next: { person: passing.person, score: 0 }, reason: "unsampled-present" };
        }
        if (!second && first.score < gate.loneScore) {
            return { ...scored, reason: "no-rival-sample" };
        }
        if (
            first.score < gate.score ||
            (second &&
                (first.score - second.score < gate.margin || (guarded && !hasMeasuredLead(first.score, second.score))))
        ) {
            return { ...scored, reason: "below-gate" };
        }
        return {
            ...scored,
            person: first.person,
            reason: "named",
            ...(guarded && !second ? { reviewOnly: true } : {}),
        };
    });

    if (exclusion) {
        for (const [stay, group] of groups) {
            if (group.length < exclusion.minLines) {
                continue;
            }
            // For unit vectors, mean cosine to their own unit centroid is the norm of their mean.
            const sum = Array<number>(group[0]!.vector.length).fill(0);
            const compatible = group.every(
                ({ vector, model }) => vector.length === sum.length && model === group[0]!.model
            );
            if (compatible) {
                for (const { vector } of group) {
                    addVector(sum, vector, 1);
                }
            }
            const coherence = Math.hypot(...sum) / group.length;
            for (const { label } of group) {
                if (!compatible || coherence === 0 || coherence < exclusion.coherence) {
                    label.reason = "exclusion-not-one-voice";
                } else {
                    label.reason = "exclusion";
                    label.person = stay.person;
                    label.score = Math.min(label.margin!, exclusion.maxConfidence, Math.max(0, applyAbove - 0.01));
                }
            }
        }
    }
    return labels;
}
