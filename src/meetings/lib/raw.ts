import type { EchoMetric } from "@genesiscz/utils/meetings/echo";
/**
 * The facts of a meeting for an agent to reason over (the polishing session's three-pass mode, decision 33 a): who
 * was in the call, and per line what was said, under which label, on which channel, and what the platform showed.
 * No rule, no weight, no confidence: the agent decides, and writes items with its own reasons.
 */
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import { participantNamer } from "@genesiscz/utils/meetings/participant-names";
import type { PairedPerson } from "@genesiscz/utils/meetings/people";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import {
    type MeetingSeats,
    personForAlias,
    roomSeatNames,
    wholeMeetingRoomPeople,
} from "@genesiscz/utils/meetings/seats";
import type { MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { lineEvidence, presentAt } from "@genesiscz/utils/transcribe/evidence";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { type Presence, sameName } from "@genesiscz/utils/transcribe/speakers";
import type { SummaryPoint } from "@genesiscz/utils/transcribe/summary";
import { type IndicatorGap, indicatorFacts, type LabelPrehistory } from "./indicator-facts";
import { type LocalSpeech, localSpeechLines } from "./local-speech";
import { rosterPresence, stayLeaveSource } from "./person-stays";
import { type RawTerms, type ScreenRecordFacts, screenRecordLine } from "./screen-leads";
import { assessIndicator } from "./speaker-indicator";

export interface RawMeeting {
    indicator?: { knownLines: number; unknownLines: number };
    meeting: {
        id: string;
        seats?: MeetingSeats;
        indicator?: { signal: "no-signal"; dominant: { name: string; share: number } };
        title: string;
        start: string;
        end?: string;
        platform?: string;
        channelLayout?: string;
        /**
         * The stretches where the call's channel stayed silent while the microphone heard speech: the call played
         * through the room, so the channel cannot tell the user from the others there.
         */
        callSilent?: Array<{ fromSec: number; toSec: number }>;
        indicatorGaps?: IndicatorGap[];
        labels?: LabelPrehistory[];
    };
    people: Array<{
        name: string;
        origin?: string;
        role?: string;
        aliases?: string[];
        self?: boolean;
        firstSeenSec?: number;
        stays: Array<{ fromSec: number; toSec: number; source?: string; leaveSource?: string; confidence?: number }>;
    }>;
    lines: Array<{
        index: number;
        fromSec: number;
        toSec: number;
        label: string;
        labelOrigin?: string;
        text: string;
        /** Physical energy on the calibrated microphone. Capture tags describe intervals, never measured volume. */
        channel: { micShare: number | null; segmentMicShare?: number };
        energyMicShare?: number;
        rawEnergyMicShare?: number;
        acoustic?: EchoMetric;
        acousticQuality?: EchoMetric["quality"] | "unknown";
        liveName?: string;
        /** Everyone the platform showed speaking during the line, most often first. Empty when a part was not read. */
        speaking: string[];
        /** Who the last good reads near the line showed when a part of it was not read: a hint, never a proof. */
        lastKnownSpeaking?: string[];
        speakingUnknown?: boolean;
        indicatorIgnored?: "meeting-dominance" | "stretch-stuck";
        indicatorReason?: "meeting-dominance" | "stretch-stuck";
        speakingSignal?: "no-signal";
        speakingSignalReason?: "meeting-dominance" | "stretch-stuck";
        muted: string[];
        localSpeechOutput?: true;
        present: string[];
    }>;
    /**
     * The term part: the word check, the vocabulary, every run heard near a term, and the words no layer knows; each
     * lead with the screen lines near it when the meeting kept a screen record.
     */
    terms?: RawTerms;
    /** The screen record the term leads were checked against, or that the meeting kept none. */
    screen?: ScreenRecordFacts;
    context: Array<{ kind: string; ref: string }>;
    summary?: { text: string; points: SummaryPoint[] };
}

/** Who is present at a second: the record's sections when it has them, else the attendance stays. */
function presentInRecordAt(record: MeetingRecord, presence: Presence[] | undefined, sec: number): string[] {
    const section =
        presence === undefined ? record.sections?.find((part) => sec >= part.fromSec && sec <= part.toSec) : undefined;

    if (section) {
        return section.present;
    }

    return presentAt(presence ?? [], sec);
}

export function rawMeeting(options: {
    localSpeech?: LocalSpeech[];
    record: MeetingRecord;
    meeting: SourceMeeting;
    evidence: MeetingEvidence | null;
    presence?: Presence[];
    channelLayout?: string;
    energyMicShare?: (fromSec: number, toSec: number) => number | undefined;
    callSilent?: Array<{ fromSec: number; toSec: number }>;
    points: SummaryPoint[];
    people?: PairedPerson[];
    /** The people book's merges: a merged person is one entry under the merge's name, with the old names as aliases. */
    merges?: readonly PeopleMerge[];
    terms?: RawTerms;
    screen?: ScreenRecordFacts;
    /** Only the lines that start in this window, measured and listed (`evidence --table --from/--to`). */
    window?: { fromSec: number; toSec: number };
}): RawMeeting {
    const { record, meeting, evidence } = options;
    const roster = rosterPresence(record, Math.max(...meeting.transcript.map((entry) => (entry.startSec ?? 0) + 5), 0));
    const presence = options.presence ?? (roster.length ? roster : record.attendance?.people);
    const originOf = (label: string) =>
        meeting.speakers.find((speaker) => sameName(speaker.name, label))?.origin ?? undefined;
    const lines = lineEvidence(
        meeting.transcript,
        evidence ?? { segments: [], speaking: [] },
        presence,
        options.energyMicShare,
        options.window ? { window: options.window } : {}
    );
    // One person per human: the roster account of the recording user and the name the source's own label gives the
    // user are one entry, under the name.
    const participantName = participantNamer(record.participants, {
        selfLabel: meeting.speakers.find((speaker) => speaker.origin === "self")?.name,
        labels: meeting.speakers.map((speaker) => speaker.name),
    });
    const mergedName = options.merges?.length ? meetingNamer(record, options.merges) : undefined;
    const personName = (name: string) => mergedName?.(participantName(name)) ?? participantName(name);
    const participantOf = (name: string) =>
        record.participants.find((one) => personName(one.name) === name || sameName(one.name, name));
    const rosterSelf = record.participants.find((person) => person.self)?.name;
    const selfName = rosterSelf === undefined ? undefined : personName(rosterSelf);
    const facts = indicatorFacts(options);
    const assessment = assessIndicator({
        lines,
        selfName: selfName ?? evidence?.selfName ?? "",
        roomPeople: wholeMeetingRoomPeople(record.seats),
    });
    const local = new Set(
        localSpeechLines({
            transcript: meeting.transcript,
            start: meeting.start,
            calls: options.localSpeech ?? [],
        }).map((line) => line.index)
    );
    // Every name the meeting carries for somebody, as it was written; a merge or the roster joins several into one.
    const written = [
        ...(presence?.map((person) => person.name) ?? []),
        ...record.participants.map((person) => person.name),
        ...roomSeatNames(record.seats),
        ...(record.seats?.remote.map((person) => person.name) ?? []),
        ...meeting.speakers.map((speaker) => speaker.name),
    ];
    const names = [
        ...new Set(
            [
                ...written,
                ...facts.people.filter(
                    (name) =>
                        !record.participants.some((person) => sameName(person.name, name)) &&
                        !meeting.speakers.some((speaker) => sameName(speaker.name, name))
                ),
            ].map(personName)
        ),
    ];
    const writtenNames = [...new Set([...written, ...facts.people])];

    return {
        meeting: {
            id: record.id,
            ...(record.seats ? { seats: record.seats } : {}),
            ...(assessment.dominant
                ? { indicator: { signal: "no-signal" as const, dominant: assessment.dominant } }
                : {}),
            title: record.title,
            start: meeting.start,
            ...(meeting.end ? { end: meeting.end } : {}),
            ...(record.platform ? { platform: record.platform } : {}),
            channelLayout: options.channelLayout ?? record.evidence?.channels?.layout,
            ...(options.callSilent ? { callSilent: options.callSilent } : {}),
            indicatorGaps: facts.gaps,
            labels: facts.labels,
        },
        indicator: {
            knownLines: lines.filter((line) => !line.speakingUnknown).length,
            unknownLines: lines.filter((line) => line.speakingUnknown).length,
        },
        people: names.map((name) => {
            const origin = participantOf(name)?.from.includes("platform-roster")
                ? "platform-roster"
                : (originOf(name) ?? (facts.people.some((person) => sameName(person, name)) ? "indicator" : undefined));
            const person = participantOf(name);
            const details = personForAlias(options.people ?? [], name);
            const aliases = [
                ...new Set([
                    ...(details?.aliases ?? []),
                    ...record.participants
                        .filter((one) => one === person || personName(one.name) === name)
                        .flatMap((one) => [...(one.aliases ?? []), ...(one.name === name ? [] : [one.name])]),
                    // A name that only a source wrote is this person too, or the line table gives them a second code.
                    ...writtenNames.filter((one) => one !== name && personName(one) === name),
                ]),
            ];
            return {
                name,
                ...(person?.firstSeenSec === undefined ? {} : { firstSeenSec: person.firstSeenSec }),
                ...(details?.role ? { role: details.role } : {}),
                ...(aliases.length > 0 ? { aliases } : {}),
                ...(origin ? { origin } : {}),
                ...(selfName && sameName(name, selfName) ? { self: true } : {}),
                stays: (presence ?? [])
                    .filter((stay) => personName(stay.name) === name || sameName(stay.name, name))
                    .map((stay) => {
                        // Each stay is read from the participant it was written for: a merge puts two of them into
                        // one person, and each keeps its own saved source and leave.
                        const owner = record.participants.find((one) => sameName(one.name, stay.name)) ?? person;
                        const stored = owner?.stays?.find((one) => one.fromSec === stay.fromSec);
                        const leaveSource =
                            stored?.toSec === stay.toSec && stored ? stayLeaveSource(stored) : undefined;
                        return {
                            fromSec: stay.fromSec,
                            toSec: stay.toSec,
                            ...(stored
                                ? {
                                      source: stored.source,
                                      ...(leaveSource ? { leaveSource } : {}),
                                      ...(stored.confidence === undefined ? {} : { confidence: stored.confidence }),
                                  }
                                : {}),
                        };
                    }),
            };
        }),
        lines: lines.map((line) => {
            const origin = originOf(line.label);
            const micShare = line.energyMicRaw ?? line.energyMic;
            const shown = Object.entries(line.speaking)
                .sort((a, b) => b[1] - a[1])
                .map(([name]) => name);
            return {
                index: line.index,
                ...(local.has(line.index) ? { localSpeechOutput: true as const } : {}),
                ...(assessment.ignored.has(line.index)
                    ? { speakingSignal: "no-signal" as const, speakingSignalReason: assessment.reasons.get(line.index) }
                    : {}),
                fromSec: line.startSec,
                toSec: line.endSec,
                label: line.label,
                ...(origin ? { labelOrigin: origin } : {}),
                text: line.text,
                channel: {
                    micShare: micShare === undefined ? null : Math.round(micShare * 1000) / 1000,
                    ...(line.micShare !== undefined ? { segmentMicShare: line.micShare } : {}),
                },
                ...(line.energyMic !== undefined ? { energyMicShare: Math.round(line.energyMic * 1000) / 1000 } : {}),
                ...(line.energyMicRaw !== undefined ? { rawEnergyMicShare: line.energyMicRaw } : {}),
                ...(line.acoustic ? { acoustic: line.acoustic } : {}),
                acousticQuality: line.acousticQuality ?? "unknown",
                ...(line.liveName ? { liveName: line.liveName } : {}),
                speaking: line.speakingUnknown ? [] : shown,
                ...(line.speakingUnknown && shown.length ? { lastKnownSpeaking: shown } : {}),
                speakingUnknown: line.speakingUnknown,
                muted: line.muted ?? [],
                ...(assessment.reasons.has(line.index) ? { indicatorIgnored: assessment.reasons.get(line.index) } : {}),
                ...(assessment.reasons.has(line.index) ? { indicatorReason: assessment.reasons.get(line.index) } : {}),
                present: presentInRecordAt(record, presence, line.startSec),
            };
        }),
        ...(options.terms === undefined ? {} : { terms: options.terms }),
        ...(options.screen === undefined ? {} : { screen: options.screen }),
        context: record.context.map((entry) => ({ kind: entry.kind, ref: entry.ref })),
        ...(meeting.summary ? { summary: { text: meeting.summary, points: options.points } } : {}),
    };
}

const shownIn = (line: RawMeeting["lines"][number]) => line.lastKnownSpeaking ?? line.speaking;

/** Stable short identifiers avoid ambiguous initials and delimiter-bearing person names. */
export function compactEvidence(raw: RawMeeting): string {
    const names = [...new Set(raw.lines.flatMap((line) => [line.label, ...shownIn(line), ...line.muted]))];
    const short = new Map(names.map((name, index) => [name, `p${index + 1}`]));
    const legend = names.map((name) => `${short.get(name)}=${name}`).join("; ");
    const rows = raw.lines.map(
        (line) =>
            `${line.index}|${formatClock(line.fromSec)}|${short.get(line.label)}|mic${line.channel.micShare === null ? "?" : `${Math.round(line.channel.micShare * 100)}%`}|e${line.energyMicShare ?? "?"}|s[${line.lastKnownSpeaking ? "?" : ""}${shownIn(
                line
            )
                .map((name) => short.get(name))
                .join(
                    ","
                )}]|m[${line.muted.map((name) => short.get(name)).join(",")}]|${[...line.text.replace(/\r?\n/g, " ")].slice(0, 48).join("")}`
    );
    return [`Legend: ${legend}`, ...(raw.screen ? [screenRecordLine(raw.screen)] : []), ...rows].join("\n");
}
