import { logger } from "@genesiscz/utils/logger";
import { DEFAULT_SEAT_RETIRE, type SeatRetireMode } from "@genesiscz/utils/meetings/config";
import { median, silentCallSpans } from "@genesiscz/utils/meetings/energy";
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import { participantNamer } from "@genesiscz/utils/meetings/participant-names";
import { nameKey, type RoomDevice, roomDeviceAccountKeys, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { type MeetingItem, type MeetingRecord, speakerVoices } from "@genesiscz/utils/meetings/record";

import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { seatSpan, wholeMeetingRoomPeople } from "@genesiscz/utils/meetings/seats";
import type { MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { VoiceMatch } from "@genesiscz/utils/meetings/voice";
import { type LineEvidence, presentAt, SELF } from "@genesiscz/utils/transcribe/evidence";
import { type Presence, sameName } from "@genesiscz/utils/transcribe/speakers";
import { automated } from "./engine/evidence/automated";
import { PairedInputs } from "./engine/evidence/PairedInputs";
import {
    type MicrophoneLine,
    type SharedMicrophone,
    UNCLEAR_VOICE_MAX,
    voiceId,
} from "./engine/evidence/SharedMicrophone";
import type { Hearing } from "./engine/input/RecordingObservations";
import { namedPastSeats, type VoiceFinding } from "./engine/words/finding";
import type { NewItem } from "./new-item";
import {
    type Eligibility,
    isStrongCallForNaming,
    mutedAccountsFor,
    neverShownSpeaking,
    onePersonNames,
    type SpeakerFacts,
    speakersFor,
} from "./speaker-eligibility";
import { assessIndicator } from "./speaker-indicator";
import { ATTENDANCE_CONFIDENCE, ENERGY_CALL_LEANS, ENERGY_MIC_LEANS, seatConfidence } from "./speaker-labels/seat";
import {
    addPolish,
    anchorScores,
    lineTallies,
    type SamePerson,
    type SpeakerScore,
    scoreCandidates,
    speakerScoresOf,
} from "./speaker-scores";

const { log } = logger.scoped("meetings-suggest");

type SourceRange = { label: string; fromSec: number; toSec: number; evidence?: Record<string, unknown> };

/** The lines on which a voice names each person: of this pass, or of the guesses that the record holds. */
export type HeardPeople = ReadonlyMap<string, readonly number[]>;

export function heardPeople(rows: ReadonlyArray<{ person?: string; index?: unknown }>): HeardPeople {
    const heard = new Map<string, number[]>();
    for (const { person, index } of rows) {
        for (const name of typeof index === "number" && person ? speakerVoices(person) : []) {
            heard.set(name, [...(heard.get(name) ?? []), index as number]);
        }
    }

    return heard;
}

/** The lines of each voice that the record's guesses and the lines' own matches name. */
function heardInRecord(record: MeetingRecord, lines: readonly LineEvidence[]): HeardPeople {
    return heardPeople([
        ...record.items.flatMap((item) =>
            item.kind === "speaker-range" && item.status === "suggested" && item.evidence?.labeler === "voice"
                ? [{ person: item.speaker, index: item.evidence.transcriptLine }]
                : []
        ),
        ...lines.map((line) => ({ person: line.voice?.person, index: line.index })),
    ]);
}

/** How far from a line of the voice its person may still speak, and the longest pause inside one stretch. */
const HEARD_REACH = { aroundSec: 30, pauseSec: 300 };

/**
 * When somebody whom only a voice shows can have spoken: around the lines of that voice. With no line of the voice left
 * it is an empty stay, so an old guess offers them nowhere.
 */
function heardStays(name: string, lines: readonly LineEvidence[], heard: HeardPeople): Presence[] {
    const own = new Set([...heard].flatMap(([person, indices]) => (sameName(person, name) ? indices : [])));
    const stays: Presence[] = [];
    for (const line of lines.filter(({ index }) => own.has(index)).sort((a, b) => a.startSec - b.startSec)) {
        const fromSec = Math.max(0, line.startSec - HEARD_REACH.aroundSec);
        const toSec = line.endSec + HEARD_REACH.aroundSec;
        const last = stays.at(-1);
        if (last && fromSec - last.toSec <= HEARD_REACH.pauseSec) {
            last.toSec = Math.max(last.toSec, toSec);
        } else {
            stays.push({ name, fromSec, toSec });
        }
    }

    return stays.length > 0 ? stays : [{ name, fromSec: 0, toSec: 0 }];
}

/** One evaluation of the full source spans against one snapshot of presence. */
export class LineSpeakers {
    private readonly rows = new Map<number, LineEvidence>();
    private readonly byLabel = new Map<string, LineEvidence[]>();
    private readonly facts: Pick<
        SpeakerFacts,
        "seats" | "people" | "selfName" | "callStays" | "devices" | "personName"
    >;
    private readonly deviceAccounts: Set<string>;
    readonly eligibility = new Map<number, Eligibility>();
    readonly assessment: ReturnType<typeof assessIndicator>;
    readonly paired?: PairedInputs;
    /** Present only when several voices use a microphone that no seat describes. */
    readonly microphone?: SharedMicrophone;
    /** The people whom the voices name and the call does not know, by `nameKey` of the name they are shown with. */
    private readonly onlyHeard: ReadonlySet<string>;

    constructor(options: {
        microphone?: SharedMicrophone;
        hearings?: readonly Hearing[];
        devices?: readonly RoomDevice[];
        lines: LineEvidence[];
        record: MeetingRecord;
        meeting: SourceMeeting;
        presence?: Presence[];
        selfName?: string;
        /**
         * The people whom a voice of the recording names, with the lines of that voice; without it, those of the
         * record's guesses and of the lines' own matches. "unnamed": the caller names the voices after it reads the
         * candidates, so an older run limits nobody.
         */
        heard?: HeardPeople | "unnamed";
        /** The people book's merges: two names one merge joins are one candidate (`onePersonNames`). */
        merges?: readonly PeopleMerge[];
    }) {
        const { lines, record, meeting, presence, selfName } = options;
        this.microphone = options.microphone;
        this.deviceAccounts = roomDeviceAccountKeys(options.devices);
        this.assessment = assessIndicator({
            lines,
            selfName: selfName ?? "",
            roomPeople: wholeMeetingRoomPeople(record.seats),
        });
        if (options.hearings && !selfName && !this.deviceAccounts.size) {
            this.paired = new PairedInputs({
                record,
                lines,
                hearings: options.hearings,
                ignored: this.assessment.ignored,
            });
        }
        const selfStays = presence?.map((stay) => (stay.self && selfName ? { ...stay, name: selfName } : stay));
        const transcriptLabels = new Set(lines.map((line) => line.label));
        // One candidate per person: the roster account of the recording user and the name the source's own label gives
        // the user were offered as two readings of one line.
        const personName = participantNamer(record.participants, {
            selfLabel: meeting.speakers.find((p) => p.origin === "self")?.name,
            labels: meeting.speakers.map((p) => p.name),
        });
        const namesOf = (names: readonly string[]) => [
            // A range or a label several people speak names them joined (`VOICE_JOIN`): each voice is a
            // candidate, the joined value is not.
            ...new Set(names.flatMap(speakerVoices).map(personName)),
        ];
        const guesses = (guessed: boolean) =>
            record.items.flatMap((item) =>
                item.kind === "speaker-range" && guessed === (item.status !== "confirmed" && automated(item))
                    ? [...(item.candidates ?? []), ...(item.speaker ? [item.speaker] : [])]
                    : []
            );
        const heard: HeardPeople =
            options.heard === "unnamed" ? new Map() : (options.heard ?? heardInRecord(record, lines));
        const met = namesOf([
            ...record.participants.map((p) => p.name),
            ...meeting.participants.map((p) => p.name),
            // Attendance may list only the joiner. R20 also knows the platform labels actually used in the call.
            ...meeting.speakers
                .filter((p) => p.origin === "platform" && (!presence?.length || transcriptLabels.has(p.name)))
                .map((p) => p.name),
            ...Object.values(record.speakers.labels),
            ...guesses(false),
            ...lines.flatMap((line) => [
                ...(line.present ?? []),
                ...Object.keys(line.speaking),
                ...(line.muted ?? []),
                ...(line.liveName ? [line.liveName] : []),
            ]),
        ]);
        const voiced = namesOf([
            ...heard.keys(),
            ...guesses(true),
            ...lines.flatMap((line) => (line.voice?.person ? [line.voice.person] : [])),
        ]);
        const people = [...new Set([...met, ...voiced])];
        const shown = onePersonNames(
            [
                ...people,
                ...(record.seats?.room ?? []).map((row) => seatSpan(row).name),
                ...(record.seats?.remote ?? []).map((row) => row.name),
                ...(record.seats?.microphones ?? []).flatMap((group) => group.people),
                ...(selfStays ?? []).map((stay) => stay.name),
                ...(selfName ? [selfName] : []),
            ],
            meetingNamer(record, options.merges)
        );
        // The call says who was in it. Somebody else whom only a voice shows can be in a recording that was played, so
        // they are a candidate around the lines of that voice and nowhere else.
        const key = (name: string) => nameKey(shown?.(name) ?? name);
        const known = new Set(
            [
                ...met,
                ...(selfName ? [selfName] : []),
                ...(selfStays ?? []).map((stay) => stay.name),
                ...(record.seats?.room ?? []).map((row) => seatSpan(row).name),
                ...(record.seats?.remote ?? []).map((row) => row.name),
                ...(record.seats?.microphones ?? []).flatMap((group) => group.people),
            ].map(key)
        );
        const othersKnown = selfStays?.some((stay) => !selfName || !sameName(stay.name, selfName));
        const onlyHeard =
            othersKnown && options.heard !== "unnamed" ? voiced.filter((name) => !known.has(key(name))) : [];
        this.onlyHeard = new Set(onlyHeard.map(key));
        this.facts = {
            seats: record.seats,
            people,
            selfName,
            callStays: [...(selfStays ?? []), ...onlyHeard.flatMap((name) => heardStays(name, lines, heard))],
            devices: options.devices,
            ...(shown ? { personName: shown } : {}),
        };
        for (const line of lines) {
            this.rows.set(line.index, line);
            const group = this.byLabel.get(line.label) ?? [];
            group.push(line);
            this.byLabel.set(line.label, group);
            this.eligibility.set(line.index, this.resolve(line));
        }
    }

    private resolve(line: LineEvidence): Eligibility {
        const found = this.eligibleOn(line);
        const [only, ...others] = found.choices;
        const eligible =
            only !== undefined && others.length === 0 && this.onlyHeard.has(nameKey(only))
                ? { ...found, onlyHeard: true }
                : found;
        const { selfName } = this.facts;
        if (!selfName || eligible.channel.side === "call" || !this.microphone?.excludesOwner(line.index)) {
            return eligible;
        }

        // Without seats the microphone allows the owner alone, so a person's answer about the voice brings its own name.
        const named = this.microphone.at(line.index)?.named?.person;
        const choices = named ? [this.personName(named)] : eligible.choices.filter((name) => !this.isOwner(name));
        return !named && choices.length === eligible.choices.length
            ? eligible
            : {
                  ...eligible,
                  choices,
                  excluded: [...eligible.excluded, { person: selfName, reason: "Another voice at the microphone." }],
                  reviewOnly: true,
              };
    }

    /** What the voices say of a line that the microphone, and not the call, recorded. */
    microphoneLine(index: number): MicrophoneLine | undefined {
        return this.eligibility.get(index)?.channel.side === "call" ? undefined : this.microphone?.at(index);
    }

    /**
     * Whether the name of a whole voice may stand on a line that the channel, the seats or the attendance do not offer
     * it for. At a microphone without seats they offer the owner alone, and another voice there is never the owner. A
     * person who answered who the voice is knows more than each of the three.
     */
    takesVoiceName(index: number, name: string, finding: VoiceFinding | undefined): boolean {
        if (!finding) {
            return false;
        }

        const voice = this.microphoneLine(index)?.voice;
        return voice === "other"
            ? !this.isOwner(name)
            : voice === "unknown" || namedPastSeats(finding) || finding.sound?.basis === "answered";
    }

    /** The owner's highest confidence on the range, when no one clear voice speaks its first line. */
    ownerCeiling(range: SourceRange & { speaker?: string }): number | undefined {
        const { selfName } = this.facts;
        if (!this.microphone || !selfName || !range.speaker || !sameName(range.speaker, selfName)) {
            return undefined;
        }

        const [line] = this.linesFor(range);
        return line && this.microphoneLine(line.index)?.voice === "unclear" ? UNCLEAR_VOICE_MAX : undefined;
    }

    private eligibleOn(line: LineEvidence): Eligibility {
        return speakersFor(
            { index: line.index, fromSec: line.startSec, toSec: line.endSec },
            {
                ...line,
                ...this.facts,
                localActivity: this.paired?.localAt(line.index),
                ignoredIndicator: this.assessment.ignored.has(line.index),
            }
        );
    }

    observations() {
        return this.rows.values();
    }

    isOwner(name: string): boolean {
        const { selfName } = this.facts;
        return !!selfName && this.isPerson(name, selfName);
    }

    /** Whether two names stand for one person here. The choices of a line hold only the name `personName` gives. */
    isPerson(name: string, other: string): boolean {
        return sameName(this.personName(name), this.personName(other));
    }

    isRoomDevice(name: string): boolean {
        return this.deviceAccounts.has(rosterAccountKey(name));
    }

    /** The one name a person stands under among a line's candidates, for a name that reaches a labeler by another way. */
    personName(name: string): string {
        return this.facts.personName?.(name) ?? name;
    }

    /**
     * The remote people among `people` whom the call's speaking indicator never shows speaking in this meeting
     * (`neverShownSpeaking`). Remote means in the call only: not the user, not a room device account, and on no room
     * seat, because the indicator shows a room person's voice under the account that carries it.
     */
    neverShownSpeaking(people: readonly string[]): string[] {
        const { selfName } = this.facts;
        const room = (this.facts.seats?.room ?? []).map((row) => seatSpan(row).name);
        return neverShownSpeaking({
            lines: [...this.rows.values()].map((line) => ({
                ...line,
                ignoredIndicator: this.assessment.ignored.has(line.index),
            })),
            people,
            remote: (name) =>
                !this.isRoomDevice(name) &&
                !(selfName && sameName(name, selfName)) &&
                !room.some((person) => sameName(person, name)),
        });
    }

    allowsMatchedVoice(line: LineEvidence, person: string): boolean {
        if (this.isRoomDevice(person)) {
            return false;
        }
        const eligible = this.eligibility.get(line.index)!;
        // A positive embedding comes from an audio track. On a disagreement, check its calibrated side's
        // occupants, attendance and transmitting-account mute across the full span.
        const track =
            eligible.channel.side === "mixed" && line.energyMic !== undefined
                ? this.resolve({ ...line, micShare: undefined })
                : eligible;
        return track.channel.strong && track.choices.some((name) => this.isPerson(name, person));
    }

    linesFor(range: SourceRange): LineEvidence[] {
        const index = range.evidence?.transcriptLine;
        if (typeof index === "number") {
            const row = this.rows.get(index);
            return row ? [row] : [];
        }
        return (this.byLabel.get(range.label) ?? []).filter(
            (row) => row.startSec >= range.fromSec && row.startSec <= range.toSec
        );
    }

    key(index: number): string {
        const row = this.eligibility.get(index);
        const line = this.rows.get(index);
        const heard = this.microphoneLine(index);
        return row
            ? [
                  ...(heard ? [heard.voice, heard.group, heard.named?.person] : []),
                  row.channel.side,
                  row.channel.strong,
                  row.reviewOnly,
                  line?.speakingUnknown,
                  this.assessment.ignored.has(index),
                  ...row.choices,
              ].join("|")
            : "";
    }

    unknownCall(index: number): boolean {
        return (
            this.eligibility.get(index)?.channel.side === "call" &&
            (this.rows.get(index)?.speakingUnknown === true || this.assessment.ignored.has(index))
        );
    }

    /** Names a listener could choose if the channel itself was wrong. Keep the same
     * attendance, mute, endpoint and seat boundaries on each hypothetical input. */
    correctionChoices(index: number, eligible: string[]): string[] {
        const line = this.rows.get(index);
        if (!line) {
            return eligible;
        }
        const names = [...eligible];
        for (const share of [0, 1]) {
            const route = this.resolve({ ...line, micShare: share, energyMic: share, energyMicRaw: share });
            for (const name of route.choices) {
                if (!names.some((n) => sameName(n, name))) {
                    names.push(name);
                }
            }
        }
        return names;
    }

    choices(indices: readonly number[]): string[] | undefined {
        const [first, ...others] = indices.flatMap((i) => this.eligibility.get(i) ?? []);
        return first?.choices.filter((name) =>
            others.every((row) => row.choices.some((other) => sameName(name, other)))
        );
    }
}

/** A range's `evidence.candidateScores`, or nothing when no candidate has evidence. */
export function scoresEvidence(scores: SpeakerScore[]): { candidateScores?: SpeakerScore[] } {
    return scores.length > 0 ? { candidateScores: scores } : {};
}

function voiceAgreed(seat: MeetingItem & { kind: "speaker-range" }) {
    return seat.evidence?.agreeing !== undefined || seat.rules.includes(MeetingRule.VoiceEmbedding);
}

/**
 * An outstanding automatic seat answer can predate calibration. Leave decisions and unrelated ranges alone. With
 * `mode` `contradicted`, an answer the calibrated share no longer supports stays unless another range on the line or
 * the speaking indicator names someone else.
 */
export function retireContradictedSeats(options: {
    record: MeetingRecord;
    lines: LineEvidence[];
    applyAbove?: number;
    mode?: SeatRetireMode;
}) {
    const byIndex = new Map(options.lines.map((line) => [line.index, line]));
    const onlyContradicted = (options.mode ?? DEFAULT_SEAT_RETIRE) === "contradicted";
    // Contradictions are judged against the items as the pass found them: a range retired below still counts.
    const rejectedBefore = new Set(options.record.items.filter((one) => one.status === "rejected"));
    const namesSomeoneElse = (seat: MeetingItem & { kind: "speaker-range" }, line: LineEvidence) =>
        Object.keys(line.speaking).some((name) => !seat.speaker || !sameName(name, seat.speaker)) ||
        options.record.items.some(
            (other) =>
                other !== seat &&
                other.kind === "speaker-range" &&
                !rejectedBefore.has(other) &&
                other.label === line.label &&
                other.fromSec <= line.startSec &&
                other.toSec >= line.startSec &&
                (other.fromSec !== other.toSec ||
                    typeof other.evidence?.transcriptLine !== "number" ||
                    other.evidence.transcriptLine === line.index) &&
                !!other.speaker &&
                (!seat.speaker || !sameName(other.speaker, seat.speaker))
        );
    for (const item of options.record.items) {
        const evidence = item.evidence;
        if (
            item.kind !== "speaker-range" ||
            item.status !== "suggested" ||
            evidence?.labeler !== "seat" ||
            evidence.reason !== "seat-of-one" ||
            (evidence.seat !== "mic" && evidence.seat !== "call") ||
            typeof evidence.transcriptLine !== "number"
        ) {
            continue;
        }
        const line = byIndex.get(evidence.transcriptLine);
        if (!line || line.label !== item.label || line.startSec !== item.fromSec) {
            continue;
        }
        const measured = seatConfidence({
            seat: evidence.seat,
            energyMic: line.energyMic ?? line.energyMicRaw,
            applyAbove: options.applyAbove,
        });

        if (measured === undefined) {
            if (!onlyContradicted || namesSomeoneElse(item, line)) {
                item.status = "rejected";
                item.evidence = { ...evidence, retired: "calibrated-seat" };
            }

            continue;
        }

        // The seat rule stays silent on a line that several people may have spoken, so nothing else lowers its older
        // answer there. A voice that agreed with the seat gave its own share of the confidence, which stays.
        if (item.speaker && !voiceAgreed(item) && (item.confidence ?? 1) > measured) {
            item.confidence = measured;
            item.evidence = {
                ...evidence,
                score: measured,
                candidateScores: anchorScores(speakerScoresOf(item), item.speaker, measured),
            };
        }
    }
}

/** A line counts as one channel when that channel holds at least this share of it (rule E1). */
const CHANNEL_SHARE = 0.9;
/** Lines of one label closer than this, with the same finding, form one item. */
const EVIDENCE_GAP_SEC = 120;

export interface EvidenceFinding {
    activity?: "current" | "paired" | "recurring" | "declared-input" | "possible-input" | "stale" | "disputed";
    speaker?: string;
    candidates?: string[];
    rules: string[];
    confidence: number;
    /** Both channels are in the line: a person should listen before confirming. */
    listen?: boolean;
    /** The microphone heard the call's own words (rule R2.1 echo). */
    echo?: boolean;
    /** The tagged channel and the calibrated energy disagree: no other rule may name a winner over it. */
    conflict?: boolean;
    elimination?: boolean;
    /** Several voices use the microphone, and this line is not the owner's or nobody knows whose it is. */
    microphoneVoice?: MicrophoneLine;
}

/** A line of a voice at the microphone that nobody named yet: it says who does not speak, never who does. */
const STRANGER_CONFIDENCE = 0.4;

/** The microphone alone never proves the user spoke (Martin, 2026-11-02): loud speakers can reach it. */
const MIC_ALONE_MAX = 0.95;
const MIC_WITH_ENERGY_MAX = 0.98;
const ECHO_SIMILARITY = 0.6;
const ECHO_PENALTY = 0.3;
/** The call's share of the energy at or above this while the microphone won: someone on the call was loud too. */
const CALL_LOUD_SHARE = 0.4;
const CALL_LOUD_PENALTY = 0.15;
const ENERGY_AGREES_SHARE = 0.75;
const ENERGY_AGREES_BONUS = 0.05;
/**
 * R4.3: the live segments are coarse (a short reply into the microphone inside a long call segment counts as the
 * call's), so an energy share this sure of one channel beats them. It exists only with a calibrated layout.
 */
export const ENERGY_MIC_SURE = 0.9;
const ENERGY_CALL_SURE = 0.1;
const ENERGY_SURE_CONFIDENCE = 0.85;
/** The energy says the microphone while the segments said the call: both voices may be in the line. */
const ENERGY_OVER_SEGMENTS_CONFIDENCE = 0.75;
/**
 * Where the segments are mixed (neither channel holds `CHANNEL_SHARE`), the energy's majority decides: this much on
 * the microphone is the user, unsure enough to ask; under `ENERGY_CALL_LEANS` it is not the user.
 */
const ENERGY_LEANS_CONFIDENCE = 0.55;
/** A mixed line under a platform label whose person E3 alone shows speaking stays the label's below this energy. */
const ENERGY_LABEL_HOLDS = 0.8;
/** R17: a platform-named label with a line this close to another label's line is talking in the same dialogue. */
const OWN_LABEL_SEC = 10;
const OWN_LABEL_CONFIDENCE = 0.65;

/**
 * How sure a microphone-won line is the user: the microphone's share, at most 0.95; less when the microphone heard
 * the call's own words (echo) or the call was loud at the same time; a little more when the energy agrees.
 */
function micConfidence(line: LineEvidence): {
    confidence: number;
    echo: boolean;
    callLoud: boolean;
    energyChecked: boolean;
} {
    const echo = (line.echo ?? 0) >= ECHO_SIMILARITY;
    const callLoud = line.energyMic !== undefined && 1 - line.energyMic >= CALL_LOUD_SHARE;
    const agrees = line.energyMic !== undefined && line.energyMic >= ENERGY_AGREES_SHARE;
    let confidence = Math.min(MIC_ALONE_MAX, line.micShare ?? 0);

    confidence -= echo ? ECHO_PENALTY : 0;
    confidence -= callLoud ? CALL_LOUD_PENALTY : 0;
    confidence += agrees ? ENERGY_AGREES_BONUS : 0;

    return {
        confidence: Math.max(0, Math.min(MIC_WITH_ENERGY_MAX, confidence)),
        echo,
        callLoud,
        energyChecked: line.energyMic !== undefined,
    };
}

/** The names the platform showed speaking during a line, most often first. */
function speakingNames(line: LineEvidence): string[] {
    if (line.speakingUnknown) {
        return [];
    }
    return Object.entries(line.speaking)
        .sort((a, b) => b[1] - a[1])
        .map(([name]) => name);
}

/** The people in the call with those the speaking indicator shows first; only those shown when nobody is known present. */
function shownFirst(present: string[] | undefined, shown: string[]): string[] {
    if (!present) {
        return shown;
    }

    const first = present.filter((name) => shown.some((other) => sameName(other, name)));
    return [...first, ...present.filter((name) => !first.includes(name))];
}

/**
 * Rule E1 with E3 and E4: what the audio channel says about one line.
 * - The user's microphone under another label: the line is the user.
 * - The call's sound under the user's label: someone else; the platform's speaking indicator (E3) and live name (E4)
 *   name them when they agree, else the people in the call are the candidates.
 * - The call's sound under another label whose live name and speaking indicator agree on a different person.
 */
function findingFor(options: {
    line: LineEvidence;
    selfName: string;
    isSelfLabel: boolean;
    eligible: Eligibility;
    /** The platform-named labels other than this line's that have a line within `OWN_LABEL_SEC` of it (R17). */
    ownLabelNearby: string[];
    /** The platform named the line's label after a person. */
    platformLabel: boolean;
    /** The name among the choices that stands for a person (`LineSpeakers.personName`). */
    personName: (name: string) => string;
}): EvidenceFinding | undefined {
    const { line, selfName, isSelfLabel, ownLabelNearby } = options;
    // The voice library can know a person under a name that the people book merged into another one.
    const matched = line.voice?.quality === "matched" ? line.voice.person : undefined;
    const voicePerson = matched && options.personName(matched);
    if (voicePerson && options.eligible.choices.some((name) => sameName(name, voicePerson))) {
        return {
            speaker: voicePerson,
            confidence: 0.9,
            rules: [MeetingRule.Voice],
            echo: (line.echoOfCall ?? 0) >= 0.65,
        };
    }

    // No live segment covers the line, or two tie: only a sure energy share names its channel.
    if (line.micShare === undefined || !line.winner) {
        const micSure = line.energyMic !== undefined && line.energyMic >= ENERGY_MIC_SURE;

        return micSure && !isSelfLabel
            ? { speaker: selfName, rules: [MeetingRule.Energy], confidence: ENERGY_OVER_SEGMENTS_CONFIDENCE }
            : undefined;
    }

    // RM: a person muted through the whole line did not speak it. The line's eligibility says whether it is a call line.
    const callMuted = mutedAccountsFor(options.eligible.channel, line.muted);
    const muted = (name: string) =>
        callMuted.some((person) => sameName(person, name)) &&
        !options.eligible.choices.some((person) => sameName(person, name));
    const selfMuted = muted(selfName);

    // R4.3: a sure energy share is the user's line whatever the segments, E3 or E4 say, and never the user's below.
    // Where the segments are mixed, the energy's majority decides the same way.
    const energy = line.energyMic;
    const mixed = line.micShare > 1 - CHANNEL_SHARE && line.micShare < CHANNEL_SHARE;
    const micSure = energy !== undefined && energy >= ENERGY_MIC_SURE;
    const micLeans = mixed && energy !== undefined && energy >= ENERGY_MIC_LEANS;
    const callMajority = energy !== undefined && energy < ENERGY_CALL_LEANS;

    // The platform's label and its speaking indicator agree on the label's person: a microphone lean does not win.
    const shown = speakingNames(line).filter((name) => !sameName(name, selfName) && !muted(name));
    const labelShownAlone =
        options.platformLabel && !isSelfLabel && shown.length === 1 && sameName(shown[0]!, line.label);

    if (labelShownAlone && mixed && energy !== undefined && energy < ENERGY_LABEL_HOLDS) {
        return undefined;
    }

    if ((micSure || micLeans) && line.winner !== SELF) {
        return isSelfLabel
            ? undefined
            : {
                  speaker: selfName,
                  rules: [MeetingRule.Energy],
                  confidence: micSure ? ENERGY_OVER_SEGMENTS_CONFIDENCE : ENERGY_LEANS_CONFIDENCE,
                  ...(mixed ? { listen: true } : {}),
              };
    }

    // Wispr records the microphone itself, so a user muted in the call can still be heard on it: RM never overrules a
    // line the microphone won, only one the call's sound won.
    if (line.winner === SELF && !callMajority) {
        if (isSelfLabel) {
            return undefined;
        }

        const mic = micConfidence(line);
        return {
            speaker: selfName,
            rules: mic.energyChecked ? [MeetingRule.Channel, MeetingRule.Energy] : [MeetingRule.Channel],
            confidence: micSure ? Math.max(ENERGY_SURE_CONFIDENCE, mic.confidence) : mic.confidence,
            ...(mic.echo ? { echo: true } : {}),
            ...(line.micShare < CHANNEL_SHARE || mic.echo || mic.callLoud ? { listen: true } : {}),
        };
    }

    // The call's sound won the line, or the energy says it did. Some microphone in it means two voices: listen.
    const channel = line.winner === SELF ? MeetingRule.Energy : MeetingRule.Channel;
    const listen = line.micShare > 1 - CHANNEL_SHARE ? { listen: true } : {};
    const present = line.present?.filter((name) => !sameName(name, selfName) && !muted(name));
    const live =
        line.liveName && !muted(line.liveName) && (!present || present.some((name) => sameName(name, line.liveName!)))
            ? line.liveName
            : undefined;
    const agreed = live && shown[0] && sameName(shown[0], live) ? live : undefined;
    const labelMuted = !isSelfLabel && muted(line.label);
    // RM with E3: once the muted are out, the one person the indicator shows among those present said it.
    const onlyShown = present && shown.length > 0 ? shown.filter((name) => present.some((p) => sameName(p, name))) : [];
    const rmShown = (isSelfLabel ? selfMuted : labelMuted) && onlyShown.length === 1 ? onlyShown[0] : undefined;

    if (rmShown && !sameName(rmShown, line.label)) {
        return {
            speaker: rmShown,
            rules: [channel, MeetingRule.Muted, MeetingRule.SpeakingIndicator],
            confidence: 0.9,
            ...listen,
        };
    }

    // R17: of the people E3 shows, one who talks under their own label right now is the other side of the dialogue.
    const elsewhere = shown.filter((name) => ownLabelNearby.some((label) => sameName(label, name)));
    const others = shown.filter((name) => !elsewhere.includes(name));
    const other = others.length === 1 && elsewhere.length > 0 ? others[0] : undefined;

    if (other && (!present || present.some((name) => sameName(name, other)))) {
        return sameName(other, line.label)
            ? undefined
            : {
                  speaker: other,
                  rules: [channel, MeetingRule.SpeakingIndicator, MeetingRule.OwnLabel],
                  confidence: OWN_LABEL_CONFIDENCE,
                  ...listen,
              };
    }

    if (isSelfLabel) {
        const rm = selfMuted ? [MeetingRule.Muted] : [];
        return agreed
            ? {
                  speaker: agreed,
                  rules: [channel, ...rm, MeetingRule.SpeakingIndicator, MeetingRule.LiveName],
                  confidence: selfMuted ? 0.85 : 0.8,
                  ...listen,
              }
            : { candidates: shownFirst(present, shown), rules: [channel, ...rm], confidence: 0.6, ...listen };
    }

    if (labelMuted && !agreed) {
        const candidates = (present ?? shown).filter((name) => !sameName(name, line.label));
        return { candidates, rules: [channel, MeetingRule.Muted], confidence: 0.5, ...listen };
    }

    // A label the platform named after a person is its own voice id: E3 and E4 agreeing on another never move it.
    if (agreed && !sameName(agreed, line.label) && !options.platformLabel) {
        return {
            speaker: agreed,
            rules: [channel, MeetingRule.SpeakingIndicator, MeetingRule.LiveName],
            confidence: 0.7,
            ...listen,
        };
    }

    // RA: the label's own person was not in the call, so the platform's live name is the best guess left.
    const labelAbsent = present !== undefined && !present.some((name) => sameName(name, line.label));

    // E4 is the weakest: when the speaking indicator shows people and not the live name, E4 loses.
    const indicatorAgrees = shown.length === 0 || shown.some((name) => sameName(name, live ?? ""));

    if (labelAbsent && live && indicatorAgrees) {
        return {
            speaker: live,
            rules: [channel, MeetingRule.LiveName, MeetingRule.Attendance],
            confidence: 0.6,
            ...listen,
        };
    }

    // The live name belongs to someone who had left: a live voice id keeps its last name after the person goes.
    // The speaking indicator among the people still in the call is the guess, sampled only every few seconds.
    const stillHere = shown.filter((name) => present?.some((person) => sameName(person, name)));

    if (labelAbsent && line.liveName && stillHere[0]) {
        return {
            speaker: stillHere[0],
            rules: [channel, MeetingRule.SpeakingIndicator, MeetingRule.Attendance],
            confidence: 0.45,
            listen: true,
        };
    }

    if (labelAbsent && present) {
        return { candidates: present, rules: [channel, MeetingRule.Attendance], confidence: 0.4, listen: true };
    }
    return undefined;
}

/** A silent call stretch counts when two labels each hold this share of its lines, or E3 shows others this often. */
const SILENT_CALL_LABEL_SHARE = 0.15;
const SILENT_CALL_SHOWN_SHARE = 0.2;
/** A platform-named label with this share of the microphone's sure lines (and some call lines) is another person. */
const LOCAL_VOICE_SHARE = 0.25;
const LOCAL_VOICE_MIN_LINES = 30;
const LOCAL_VOICE_CALL_SHARE = 0.1;
const LOCAL_VOICE_CONFIDENCE = 0.4;
/** With a second voice on the microphone, its larger voice is the user's, but not sure enough to skip a listen. */
const OWNER_WITH_LOCAL_VOICE_MAX = 0.7;
/** The label with the most microphone lines leads the next one by this factor before it may stand for the user. */
const LABEL_VOICE_MARGIN = 1.25;
const LABEL_VOICE_CONFIDENCE = 0.5;
/** A source that separates the room's voices names a shared-microphone line: a guess to check, never applied. */
const ROOM_LABEL_CONFIDENCE = 0.6;
interface Span {
    fromSec: number;
    toSec: number;
}

/** R20: windows, the medians that read normal or swapped, and how much of a stretch must read swapped. */
const SWAP_WINDOW_SEC = 300;
const SWAP_LOW = 0.3;
const SWAP_HIGH = 0.7;
const SWAP_WINDOW_LINES = 3;
const SWAP_MIN_WINDOWS = 2;
const SWAP_MIN_LINES = 10;
/** The stretch itself, from its first swapped line's start to its last one's end: two windows can hold a few seconds. */
const SWAP_MIN_SEC = 600;
/**
 * The swap starts and ends somewhere between two lines, and the last line of a call has only an estimated end (5 s),
 * so the measured stretch may fall this short of 10 min (a swap from 10:00 to the end of a 20 min call measures 595 s).
 */
const SWAP_EDGE_SEC = 30;
const SWAP_MAX_CONFIDENCE = 0.9;

/** A stretch where the recorder put the user's voice under another label and that person's under the user's (R20). */
export interface SwapStretch extends Span {
    selfLabel: string;
    otherLabel: string;
    selfMedian: number;
    otherMedian: number;
    selfLines: number;
    otherLines: number;
    skipped?: number[];
}

type SwapWindowState = "normal" | "swapped" | "unclear";

interface SwapWindow {
    state: SwapWindowState;
    self: LineEvidence[];
    other: LineEvidence[];
}

/** One window of R20: the medians of the user's label and the other label, when both talk enough to have one. */
function swapWindowState(self: LineEvidence[], other: LineEvidence[]): SwapWindowState {
    if (self.length < SWAP_WINDOW_LINES || other.length < SWAP_WINDOW_LINES) {
        return "unclear";
    }

    const selfMedian = median(self.map((line) => line.energyMic!))!;
    const otherMedian = median(other.map((line) => line.energyMic!))!;

    if (selfMedian >= SWAP_HIGH && otherMedian <= SWAP_LOW) {
        return "normal";
    }

    return selfMedian <= SWAP_LOW && otherMedian >= SWAP_HIGH ? "swapped" : "unclear";
}

/**
 * R20 over the calibrated energy: the stretches where the user's label and one platform-named label read the other
 * way round than elsewhere in the call. A run of swapped windows may hold one unclear window; a stretch starts and
 * ends at the first and last line that already reads swapped.
 */
function swappedStretches(lines: LineEvidence[], selfName: string, platformLabels: Set<string>): SwapStretch[] {
    const measured = lines.filter((line) => line.energyMic !== undefined);
    const selfLabel = measured.find((line) => sameName(line.label, selfName))?.label;

    if (!selfLabel || measured.length === 0) {
        return [];
    }

    const byWindow = new Map<number, Map<string, LineEvidence[]>>();
    const labels = new Set<string>();
    let lastWindow = 0;
    for (const line of measured) {
        const window = Math.floor(line.startSec / SWAP_WINDOW_SEC);
        const bucket = byWindow.get(window) ?? new Map<string, LineEvidence[]>();
        const group = bucket.get(line.label) ?? [];
        group.push(line);
        bucket.set(line.label, group);
        byWindow.set(window, bucket);
        labels.add(line.label);
        lastWindow = Math.max(lastWindow, window);
    }
    const others = [...labels].filter((label) => label !== selfLabel && platformLabels.has(label));
    const stretches: SwapStretch[] = [];

    for (const otherLabel of others) {
        const windows: SwapWindow[] = [];

        for (let index = 0; index <= lastWindow; index++) {
            const bucket = byWindow.get(index);
            const self = bucket?.get(selfLabel) ?? [];
            const other = bucket?.get(otherLabel) ?? [];
            windows.push({ state: swapWindowState(self, other), self, other });
        }

        if (!windows.some((window) => window.state === "normal")) {
            continue;
        }

        let start = 0;

        while (start < windows.length) {
            if (windows[start]!.state !== "swapped") {
                start += 1;
                continue;
            }

            let last = start;
            let swapped = 1;

            while (last + 1 < windows.length) {
                if (windows[last + 1]!.state === "swapped") {
                    last += 1;
                    swapped += 1;
                } else if (windows[last + 1]!.state === "unclear" && windows[last + 2]?.state === "swapped") {
                    last += 2;
                    swapped += 1;
                } else {
                    break;
                }
            }

            const run = windows.slice(start, last + 1);
            const self = run.flatMap((window) => window.self);
            const other = run.flatMap((window) => window.other);
            start = last + 1;

            if (swapped < SWAP_MIN_WINDOWS || self.length < SWAP_MIN_LINES || other.length < SWAP_MIN_LINES) {
                continue;
            }

            const reads = [
                ...self.filter((line) => line.energyMic! <= SWAP_LOW),
                ...other.filter((line) => line.energyMic! >= SWAP_HIGH),
            ];
            const fromSec = Math.min(...reads.map((line) => line.startSec));
            const lastEndSec = Math.max(...reads.map((line) => line.endSec));

            // Lines bunched at a window seam fill two windows in seconds: the measured stretch must last 10 min.
            if (lastEndSec - fromSec < SWAP_MIN_SEC - SWAP_EDGE_SEC) {
                continue;
            }

            stretches.push({
                fromSec,
                toSec: Math.max(...reads.map((line) => line.startSec)),
                selfLabel,
                otherLabel,
                selfMedian: median(self.map((line) => line.energyMic!))!,
                otherMedian: median(other.map((line) => line.energyMic!))!,
                selfLines: self.length,
                otherLines: other.length,
            });
        }
    }

    return stretches;
}

/** The other label's lines are the user's, and the user's label's are the other's. */
function swapItems(
    swap: SwapStretch,
    selfName: string,
    lines: LineEvidence[]
): Array<{
    line: LineEvidence;
    item: Extract<NewItem, { kind: "speaker-range" }>;
}> {
    const confidence =
        Math.round(Math.min(SWAP_MAX_CONFIDENCE, 0.5 + (swap.otherMedian - swap.selfMedian) / 2) * 100) / 100;
    const inside = lines.filter(
        (line) =>
            (line.label === swap.selfLabel || line.label === swap.otherLabel) &&
            line.startSec >= swap.fromSec &&
            line.startSec <= swap.toSec
    );
    const agrees = (line: LineEvidence) => {
        const shares = [line.micShare, line.energyMic].filter((share) => share !== undefined);
        return shares.length > 0 && shares.every((mic) => (line.label === swap.otherLabel ? mic >= 0.75 : mic <= 0.25));
    };
    swap.skipped = inside.filter((line) => !agrees(line)).map((line) => line.startSec);
    return inside.filter(agrees).map((line) => ({
        line,
        item: {
            kind: "speaker-range",
            status: "suggested",
            label: line.label,
            fromSec: line.startSec,
            toSec: line.startSec,
            speaker: line.label === swap.otherLabel ? selfName : swap.otherLabel,
            confidence,
            rules: [MeetingRule.LabelSwap, MeetingRule.Energy],
            evidence: {
                channel: line.label === swap.otherLabel ? "mic" : "system",
                lines: 1,
                endSec: line.endSec,
                transcriptLine: line.index,
                swap: { fromSec: swap.fromSec, toSec: swap.toSec, skipped: swap.skipped },
                note: "label swap agrees with this line's own channel",
            },
        },
    }));
}

interface MicrophoneVoices {
    owner?: string;
    ownerLeads: boolean;
    others: Set<string>;
}

export function micSure(line: LineEvidence): boolean {
    return line.energyMic !== undefined
        ? line.energyMic >= ENERGY_MIC_SURE
        : line.winner === SELF && (line.micShare ?? 0) >= CHANNEL_SHARE;
}

function callSure(line: LineEvidence): boolean {
    return line.energyMic !== undefined
        ? line.energyMic <= ENERGY_CALL_SURE
        : line.winner !== undefined && line.winner !== SELF && (line.micShare ?? 1) <= 1 - CHANNEL_SHARE;
}

function within(spans: Span[], sec: number): boolean {
    return spans.some((span) => sec >= span.fromSec && sec < span.toSec);
}

/**
 * The stretches where E1 says nothing: the call's channel stayed silent for 5 min or more while two labels talked,
 * or while E3 showed other people speaking. The microphone then carried the call's voices as well (the call played
 * through the room's speakers), so a microphone line there may be anyone.
 */
function unusableChannelSpans(
    lines: LineEvidence[],
    share: ((fromSec: number, toSec: number) => number | undefined) | undefined,
    selfName: string
): Span[] {
    if (!share || lines.length === 0) {
        return [];
    }

    const end = Math.max(...lines.map((line) => line.endSec));

    return silentCallSpans(share, 0, end).filter((span) => {
        const inside = lines.filter((line) => within([span], line.startSec));
        const perLabel = new Map<string, number>();

        for (const line of inside) {
            perLabel.set(line.label, (perLabel.get(line.label) ?? 0) + 1);
        }

        const talking = [...perLabel.values()].filter((count) => count >= SILENT_CALL_LABEL_SHARE * inside.length);
        const shownOthers = inside.filter((line) =>
            Object.keys(line.speaking).some((name) => !sameName(name, selfName))
        ).length;

        return inside.length > 0 && (talking.length >= 2 || shownOthers >= SILENT_CALL_SHOWN_SHARE * inside.length);
    });
}

/**
 * Who the microphone's labels are where the channels work. `owner`: the label with the most sure microphone lines
 * (the user's voice), and whether it leads clearly enough to stand for the user where the channels fail. `others`:
 * the platform-named labels that also hold a large share of the sure microphone lines next to call lines of their
 * own, so a second person in the room talks into the microphone under them (R18).
 */
function microphoneVoices(lines: LineEvidence[], selfName: string, platformLabels: Set<string>): MicrophoneVoices {
    const mic = new Map<string, number>();
    const call = new Map<string, number>();
    const all = new Map<string, number>();

    for (const line of lines) {
        all.set(line.label, (all.get(line.label) ?? 0) + 1);
        mic.set(line.label, (mic.get(line.label) ?? 0) + (micSure(line) ? 1 : 0));
        call.set(line.label, (call.get(line.label) ?? 0) + (callSure(line) ? 1 : 0));
    }

    const ranked = [...mic.entries()].filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((sum, [, count]) => sum + count, 0);
    const top = ranked[0];
    const ownerLeads = top !== undefined && (ranked[1]?.[1] ?? 0) * LABEL_VOICE_MARGIN <= top[1];
    const others = new Set(
        ranked
            .filter(
                ([label, count]) =>
                    label !== top?.[0] &&
                    !sameName(label, selfName) &&
                    platformLabels.has(label) &&
                    count >= Math.max(LOCAL_VOICE_MIN_LINES, LOCAL_VOICE_SHARE * total) &&
                    (call.get(label) ?? 0) >= LOCAL_VOICE_CALL_SHARE * (all.get(label) ?? 1)
            )
            .map(([label]) => label)
    );

    log.debug({ sureMicLines: Object.fromEntries(ranked), ownerLeads, others: [...others] }, "microphone voices");
    return { ...(top ? { owner: top[0] } : {}), ownerLeads, others };
}

/** The segments give the line to one channel and the calibrated energy gives it to the other. */
function channelsDisagree(line: LineEvidence, { channel }: Eligibility): boolean {
    return (
        channel.side === "mixed" &&
        line.micShare !== undefined &&
        line.energyMic !== undefined &&
        (line.micShare - 0.5) * (line.energyMic - 0.5) < 0
    );
}

/**
 * Whether such a line must be listened to. Without a seat or another platform identity to reconcile, a coarse segment
 * adds no speaker evidence against R4.3's calibrated reply. Full-line eligibility still filters the result.
 */
function channelsConflict(options: {
    line: LineEvidence;
    eligible: Eligibility;
    hasSeats: boolean;
    platformLabel: boolean;
    isSelfLabel: boolean;
}): boolean {
    return (
        channelsDisagree(options.line, options.eligible) &&
        (options.hasSeats || (options.platformLabel && !options.isSelfLabel))
    );
}

/**
 * R18 and R19 over the finding of one line. Where the channels fail, only the microphone's own label stands for the
 * user (0.5, to listen). A second person's sure microphone line is not the user's: the people in the call are the
 * candidates (0.4). With such a person in the room, the user's sure microphone lines are capped at 0.7 and asked,
 * and a line the microphone does not clearly hold stays its label's.
 */
function localVoiceFinding(options: {
    line: LineEvidence;
    selfName: string;
    isSelfLabel: boolean;
    voices: MicrophoneVoices;
    unusable: boolean;
    found: EvidenceFinding | undefined;
    platformLabel: boolean;
    indicatorIgnored: boolean;
    eligible: Eligibility;
    mappedCall: boolean;
    hasSeats: boolean;
    /** The person of the room this line's source label names, when the source separates the room's voices. */
    roomLabel?: string;
    observedCallPeople: () => string[];
}): EvidenceFinding | undefined {
    const { line, selfName, voices, found } = options;

    const choices = options.eligible.choices;
    if (
        found?.speaker &&
        found.rules.includes(MeetingRule.SpeakingIndicator) &&
        choices.some((person) => sameName(person, found.speaker!)) &&
        options.eligible.channel.side === "call"
    ) {
        return found;
    }

    if (channelsDisagree(line, options.eligible)) {
        if (!channelsConflict(options)) {
            return found;
        }

        return {
            candidates: options.eligible.choices,
            rules: [MeetingRule.Channel, MeetingRule.Energy],
            confidence: 0.4,
            listen: true,
            conflict: true,
        };
    }

    if (
        options.platformLabel &&
        !options.isSelfLabel &&
        (line.acoustic?.rawMicShare ?? 0) >= 0.35 &&
        (line.acoustic?.cleanMicShare ?? 1) < 0.65
    ) {
        return {
            candidates: choices,
            rules: [MeetingRule.Channel, MeetingRule.LocalVoice],
            confidence: 0.4,
            listen: true,
            echo: true,
        };
    }
    if ((options.eligible.channel.side === "mic" || options.mappedCall) && choices.length > 1) {
        const named = options.roomLabel && choices.find((name) => sameName(name, options.roomLabel!));
        return {
            ...(named ? { speaker: named } : {}),
            candidates: choices,
            rules: [MeetingRule.Channel, MeetingRule.LocalVoice],
            confidence: named ? ROOM_LABEL_CONFIDENCE : 0.4,
            listen: true,
            echo: (line.echo ?? 0) >= ECHO_SIMILARITY,
        };
    }
    if (
        choices.length === 1 &&
        !options.eligible.onlyHeard &&
        mutedAccountsFor(options.eligible.channel, line.muted).some(
            (name) => !choices.some((other) => sameName(name, other))
        ) &&
        options.eligible.channel.side === "call"
    ) {
        return {
            ...(isStrongCallForNaming(options.eligible.channel) ? { speaker: choices[0] } : { candidates: choices }),
            rules: [MeetingRule.Channel, MeetingRule.Attendance, MeetingRule.Muted],
            confidence: ATTENDANCE_CONFIDENCE,
            elimination: true,
            listen: true,
        };
    }
    if (
        isStrongCallForNaming(options.eligible.channel) &&
        (options.indicatorIgnored || (line.speakingUnknown && Object.keys(line.speaking).length === 0))
    ) {
        // A platform label can be eligible for review without proving that several people shared the call.
        const observed = options.observedCallPeople();
        const remote = choices.filter((name) => observed.some((person) => sameName(name, person)));
        if (options.indicatorIgnored || remote.length >= 2) {
            return {
                candidates: options.indicatorIgnored ? choices : remote,
                rules: [MeetingRule.Channel],
                confidence: 0.4,
                listen: true,
            };
        }
    }

    if (options.unusable) {
        return !options.isSelfLabel && voices.ownerLeads && line.label === voices.owner
            ? { speaker: selfName, rules: [MeetingRule.LabelVoice], confidence: LABEL_VOICE_CONFIDENCE, listen: true }
            : undefined;
    }

    const mic = line.energyMic ?? line.micShare;
    if (
        options.platformLabel &&
        !options.isSelfLabel &&
        mic !== undefined &&
        mic >= 0.65 &&
        (line.echo ?? 0) < ECHO_SIMILARITY
    ) {
        return {
            speaker: selfName,
            candidates: [selfName],
            rules: [MeetingRule.Channel, MeetingRule.LocalVoice],
            confidence: Math.min(0.7, found?.confidence ?? 0.55),
            listen: true,
        };
    }
    if (voices.others.has(line.label) && micSure(line)) {
        return {
            candidates: [selfName],
            rules: [MeetingRule.Channel, MeetingRule.LocalVoice],
            confidence: LOCAL_VOICE_CONFIDENCE,
            listen: true,
        };
    }

    if (voices.others.size > 0 && found?.speaker === selfName) {
        // Two people in the room: a line the microphone does not clearly hold is either of them, or the call.
        if (!micSure(line)) {
            return undefined;
        }

        return {
            ...found,
            rules: [...found.rules, MeetingRule.LocalVoice],
            confidence: Math.min(OWNER_WITH_LOCAL_VOICE_MAX, found.confidence),
            listen: true,
        };
    }

    return found;
}

/** A line of `label` at `sec` inside a swapped stretch under one of its two labels: R20 already said who it is. */
export function inSwap(swaps: SwapStretch[], label: string, sec: number): boolean {
    return swaps.some(
        (swap) =>
            (label === swap.selfLabel || label === swap.otherLabel) &&
            sec >= swap.fromSec &&
            sec <= swap.toSec &&
            !swap.skipped?.includes(sec)
    );
}

/** Inputs shared by the pre-departure voice seeds and the final suggestion pass. */
export interface EvidenceInput {
    activity?: import("./engine/evidence/CallActivity").CallActivity;
    meeting: SourceMeeting;
    evidence: MeetingEvidence;
    lines: LineEvidence[];
    presence?: Presence[];
    energyMicShare?: (fromSec: number, toSec: number) => number | undefined;
    voiceMatches?: Readonly<Record<string, VoiceMatch>>;
    speakers?: LineSpeakers;
    /** The record's items: an agent's speaker ranges over the same lines score their speaker (the polish). */
    items?: readonly MeetingItem[];
    samePerson?: SamePerson;
    record: MeetingRecord;
    /** Lines that share their label and second with another line, as `tiedSpeakerRows` finds them. */
    ties?: ReadonlySet<number>;
}

/** One outcome per measured line, in the order used to build ranges for its label. */
export type LineOutcome =
    | { kind: "finding"; line: LineEvidence; finding: EvidenceFinding; nearby: string[]; indicatorReason?: string }
    | { kind: "direct"; line: LineEvidence; item: NewItem }
    | { kind: "none"; line: LineEvidence; reason: "swap-skipped" | "in-swap" | "no-finding" | "ineligible-speaker" };

export interface SpeakerEvidence {
    swapItems: NewItem[];
    labels: Array<{ label: string; outcomes: LineOutcome[] }>;
    swaps: SwapStretch[];
}

/** Grouped scores use the same eligibility and existing ranges that the line rules saw. */
interface EvaluatedEvidence extends SpeakerEvidence {
    rangeContext?: { selfName: string; speakers: LineSpeakers; items: readonly MeetingItem[]; samePerson?: SamePerson };
}

export function speakerEvidence(options: EvidenceInput): EvaluatedEvidence {
    const selfName = options.evidence.selfName ?? options.record.participants.find((person) => person.self)?.name;

    if (
        !selfName ||
        (options.evidence.segments.length === 0 &&
            !options.voiceMatches &&
            !options.lines.some((line) => line.voice?.quality === "matched" || line.energyMic !== undefined))
    ) {
        log.debug({ selfName, segments: options.evidence.segments.length }, "no channel evidence");
        return { swapItems: [], labels: [], swaps: [] };
    }

    // Teams attendance names the user by email; here the user is always `selfName`.
    const renameSelf = options.presence?.some((stay) => stay.self && stay.name !== selfName);
    const presence = renameSelf
        ? options.presence?.map((stay) => (stay.self ? { ...stay, name: selfName } : stay))
        : options.presence;
    const measured =
        renameSelf && presence
            ? options.lines.map((line) => ({ ...line, present: presentAt(presence, line.startSec) }))
            : options.lines;
    const speakers = options.speakers ?? new LineSpeakers({ ...options, presence, selfName, lines: measured });
    const seats = options.record.seats;
    const hasSeats = !!(seats?.room.length || seats?.remote.length || seats?.microphones?.length);
    const unusable = unusableChannelSpans(measured, options.energyMicShare, selfName);
    const assessment = speakers.assessment;
    const stuck = assessment.ignored;
    const lines = measured.map((line) => {
        const shown = stuck.has(line.index) ? { ...line, speaking: {}, liveName: undefined } : line;

        return within(unusable, line.startSec)
            ? {
                  ...shown,
                  micShare: undefined,
                  winner: undefined,
                  winnerShare: undefined,
                  energyMic: undefined,
                  echo: undefined,
              }
            : shown;
    });
    const swapRanges: NewItem[] = [];
    // A label the platform named, or one that is a roster participant's own name or account: a source that gives
    // its speakers no origin still labels lines with roster names, and such a label can be swapped with the user's.
    const rosterName = participantNamer(options.record.participants, {
        labels: options.meeting.speakers.map((speaker) => speaker.name),
    });
    const rosterPeople = new Set(options.record.participants.map((person) => rosterName(person.name)));
    const platformLabels = new Set([
        ...options.meeting.speakers.filter((speaker) => speaker.origin === "platform").map((speaker) => speaker.name),
        ...lines.map((line) => line.label).filter((label) => rosterPeople.has(rosterName(label))),
    ]);
    const swapLines = lines.map((line) =>
        line.energyMicRaw === undefined ? line : { ...line, energyMic: line.energyMicRaw }
    );
    const swaps = swappedStretches(swapLines, selfName, platformLabels);
    const swapped = (line: LineEvidence) => inSwap(swaps, line.label, line.startSec);

    for (const swap of swaps) {
        for (const { line, item } of swapItems(swap, selfName, swapLines)) {
            // A matched voice gets the line below, without a competing assignment from the swap.
            if (line.voice?.quality === "matched") {
                continue;
            }
            const choices = speakers.eligibility.get(line.index)?.choices ?? [];
            if (item.speaker === selfName && choices.length > 1) {
                delete item.speaker;
                item.candidates = choices;
                item.confidence = 0.4;
            } else if (!item.speaker || !choices.some((name) => sameName(name, item.speaker!))) {
                continue;
            }

            const candidates = item.candidates;
            const scores = scoreCandidates({
                tallies: lineTallies({
                    lines: [line],
                    eligibility: speakers.eligibility,
                    selfName,
                    nearby: [],
                    micHolds: micSure,
                    samePerson: options.samePerson,
                }).tallies,
                lines: 1,
                label: item.label,
                speaker: item.speaker,
                confidence: item.confidence ?? 0,
                rules: item.rules,
                samePerson: options.samePerson,
            }).filter((score) => !candidates || candidates.some((name) => sameName(name, score.speaker)));
            item.evidence = { ...item.evidence, ...scoresEvidence(scores) };
            swapRanges.push(item);
        }
    }

    const voices = microphoneVoices(
        lines.filter((line) => !within(unusable, line.startSec) && !swapped(line)),
        selfName,
        platformLabels
    );
    log.debug({ unusable, stuckLines: stuck.size, ...voices, others: [...voices.others] }, "microphone voices");
    const byLabel = new Map<string, LineEvidence[]>();

    for (const line of lines) {
        const group = byLabel.get(line.label);
        if (group) {
            group.push(line);
        } else {
            byLabel.set(line.label, [line]);
        }
    }

    // With nobody remote there is no call platform that labels a line by its account. A source whose labels then name
    // two people of the room separates the room's voices itself, so its label is a guess of who speaks a
    // shared-microphone line, where the room alone gives only candidates.
    const roomLabels = new Map<string, string>();
    for (const label of byLabel.keys()) {
        const person = (seats?.room ?? [])
            .map((row) => seatSpan(row).name)
            .find((name) => sameName(name, label) || !!options.samePerson?.(name, label));
        if (person) {
            roomLabels.set(label, person);
        }
    }

    const separatesRoom = !seats?.remote.length && new Set(roomLabels.values()).size > 1;
    const platformLines = lines
        .filter((line) => platformLabels.has(line.label))
        .sort((a, b) => a.startSec - b.startSec);
    const nearbyLabels = (line: LineEvidence): string[] => {
        let low = 0;
        let high = platformLines.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (platformLines[mid].startSec < line.startSec - OWN_LABEL_SEC) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        const labels = new Set<string>();
        for (let index = low; index < platformLines.length; index += 1) {
            const near = platformLines[index];
            if (near.startSec > line.startSec + OWN_LABEL_SEC) {
                break;
            }
            if (near.label !== line.label) {
                labels.add(near.label);
            }
        }
        return [...labels];
    };

    const confirmedByLabel = new Map<string, Array<Extract<MeetingItem, { kind: "speaker-range" }>>>();
    for (const item of options.items ?? []) {
        if (item.kind === "speaker-range" && item.status === "confirmed") {
            const group = confirmedByLabel.get(item.label) ?? [];
            group.push(item);
            confirmedByLabel.set(item.label, group);
        }
    }

    const labels: SpeakerEvidence["labels"] = [];
    for (const [label, labelLines] of byLabel) {
        const outcomes: LineOutcome[] = [];
        labels.push({ label, outcomes });
        const isSelfLabel = sameName(label, selfName);

        for (const line of labelLines) {
            const heard = speakers.microphoneLine(line.index);
            if (heard?.voice === "other" || heard?.voice === "unknown") {
                const eligible = speakers.eligibility.get(line.index)!;
                const { choices } = eligible;
                const platformLabel = platformLabels.has(label);
                const finding: EvidenceFinding = {
                    microphoneVoice: heard,
                    ...(heard.named
                        ? { speaker: speakers.personName(heard.named.person), confidence: heard.named.confidence }
                        : { ...(choices.length ? { candidates: choices } : {}), confidence: STRANGER_CONFIDENCE }),
                    rules: [MeetingRule.Channel, MeetingRule.LocalVoice],
                    // The voice names the line, and still nothing says which channel the line is from.
                    ...(channelsConflict({ line, eligible, hasSeats, platformLabel, isSelfLabel })
                        ? { listen: true, conflict: true }
                        : {}),
                };
                outcomes.push({ kind: "finding", line, finding, nearby: [] });
                continue;
            }

            const skippedSwap = swaps.some(
                (swap) =>
                    (line.label === swap.selfLabel || line.label === swap.otherLabel) &&
                    swap.skipped?.includes(line.startSec)
            );
            if (skippedSwap && line.voice?.quality !== "matched") {
                outcomes.push({ kind: "none", line, reason: "swap-skipped" });
                continue;
            }
            const voice = options.voiceMatches?.[String(line.index)];
            const eligible = speakers.eligibility.get(line.index)!;
            if (
                voice?.quality === "matched" &&
                voice.person &&
                speakers.allowsMatchedVoice(line, voice.person) &&
                !confirmedByLabel
                    .get(label)
                    ?.some((item) => line.startSec >= item.fromSec && line.startSec <= item.toSec)
            ) {
                const cosine = voice.candidates.find((candidate) => sameName(candidate.person, voice.person!))?.score;
                const item: NewItem = {
                    kind: "speaker-range",
                    status: "suggested",
                    label,
                    fromSec: line.startSec,
                    toSec: line.startSec,
                    speaker: speakers.personName(voice.person),
                    confidence: 0.8,
                    rules: [MeetingRule.VoiceEmbedding],
                    evidence: {
                        endSec: line.endSec,
                        voice,
                        // The voice score a row shows; the confidence above is the rule's gate.
                        ...(cosine === undefined ? {} : { score: cosine }),
                        decisionGate: "cosine and margin",
                        confidenceMeaning: "rule gate passed; cosine is not probability",
                    },
                };
                outcomes.push({ kind: "direct", line, item });
                continue;
            }
            // R20 handled this line, even if timed eligibility prevented it from naming a speaker.
            if (swapped(line) && line.voice?.quality !== "matched") {
                outcomes.push({ kind: "none", line, reason: "in-swap" });
                continue;
            }

            const nearby = nearbyLabels(line);
            const found = findingFor({
                line,
                selfName,
                isSelfLabel,
                platformLabel: platformLabels.has(label),
                ownLabelNearby: nearby,
                eligible,
                personName: (name) => speakers.personName(name),
            });
            // A confirmed voice match (its presence and mute checks passed in findingFor) names the person outright: the
            // channel and label fallbacks of R18 and R19 never replace it.

            const named = found?.rules.includes(MeetingRule.Voice)
                ? found
                : localVoiceFinding({
                      line,
                      selfName,
                      isSelfLabel,
                      voices,
                      eligible,
                      hasSeats,
                      roomLabel: separatesRoom ? roomLabels.get(label) : undefined,
                      platformLabel: platformLabels.has(label),
                      mappedCall:
                          eligible.channel.side === "call" &&
                          speakingNames(line).length === 1 &&
                          (speakers.isRoomDevice(speakingNames(line)[0]!) ||
                              !!options.record.seats?.microphones?.some(
                                  (group) => group.deviceId && sameName(group.deviceId, speakingNames(line)[0]!)
                              )),
                      indicatorIgnored: stuck.has(line.index),
                      observedCallPeople: () => [
                          ...(line.present ??
                              assessment.candidates.filter((p) => p.fromSec <= line.startSec).map((p) => p.name)),
                          ...(options.record.seats?.remote.map((seat) => seat.name) ?? []),
                      ],
                      unusable: within(unusable, line.startSec),
                      found,
                  });
            // The recorder's own label names the owner without a finding. A line without a clear voice needs one, or it
            // shows the owner as certain. A voice that may be the owner's is asked about, so its lines carry it.
            const owner: EvidenceFinding | undefined =
                !named && isSelfLabel
                    ? { speaker: selfName, rules: [MeetingRule.Channel], confidence: UNCLEAR_VOICE_MAX }
                    : heard?.group && (!named?.speaker || sameName(named.speaker, selfName))
                      ? named
                      : undefined;
            const finding = heard?.voice === "unclear" && owner ? { ...owner, microphoneVoice: heard } : named;

            if (!finding) {
                outcomes.push({ kind: "none", line, reason: "no-finding" });
                continue;
            }

            if (
                finding.speaker &&
                (speakers.isRoomDevice(finding.speaker) ||
                    !eligible.choices.some((name) => speakers.isPerson(name, finding.speaker!)))
            ) {
                outcomes.push({ kind: "none", line, reason: "ineligible-speaker" });
                continue;
            }
            if (finding.candidates) {
                finding.candidates = finding.candidates.filter(
                    (name) => !speakers.isRoomDevice(name) && eligible.choices.some((other) => sameName(name, other))
                );
            }

            outcomes.push({
                kind: "finding",
                line,
                finding,
                nearby,
                ...(stuck.has(line.index) ? { indicatorReason: assessment.reasons.get(line.index) } : {}),
            });
        }
    }

    return {
        swapItems: swapRanges,
        labels,
        swaps,
        rangeContext: { selfName, speakers, items: options.items ?? [], samePerson: options.samePerson },
    };
}

/** The independent speaking-indicator lines sure enough to seed the voice pass. */
export function independentIndicatorLines(evidence: SpeakerEvidence, applyAbove: number): Map<number, string> {
    const indicators = new Map<number, string>();
    for (const { outcomes } of evidence.labels) {
        for (const outcome of outcomes) {
            if (outcome.kind !== "finding") {
                continue;
            }

            const { finding, line } = outcome;
            if (
                finding.speaker &&
                finding.rules.includes(MeetingRule.SpeakingIndicator) &&
                !finding.listen &&
                !finding.echo &&
                !finding.conflict &&
                finding.confidence >= applyAbove
            ) {
                indicators.set(line.index, finding.speaker);
            }
        }
    }
    return indicators;
}

/** Group consecutive findings, preserving swap items first and the first-seen label order. */
function rangesOf(evidence: EvaluatedEvidence, ties?: ReadonlySet<number>): { items: NewItem[]; swaps: SwapStretch[] } {
    const { swaps, rangeContext } = evidence;
    const items = [...evidence.swapItems];
    if (!rangeContext) {
        return { items, swaps };
    }

    const { selfName, speakers, samePerson } = rangeContext;
    let open:
        | {
              item: Extract<NewItem, { kind: "speaker-range" }>;
              key: string;
              shares: number[];
              echoLines: number;
              endSec: number;
              /** The range's lines and, per line, the platform labels talking within 10 s (R17). */
              lines: LineEvidence[];
              nearby: string[][];
          }
        | undefined;
    const close = () => {
        if (open) {
            const mean = open.shares.reduce((sum, share) => sum + share, 0) / open.shares.length;
            const confidence = Math.round(mean * 100) / 100;
            open.item.confidence = confidence;
            const tallies = lineTallies({
                lines: open.lines,
                selfName,
                nearby: open.nearby,
                eligibility: speakers.eligibility,
                micHolds: micSure,
                samePerson,
            });
            addPolish(tallies, {
                items: rangeContext.items,
                label: open.item.label,
                fromSec: open.item.fromSec,
                toSec: open.endSec,
            });
            const eligible = speakers.eligibility.get(open.lines[0]!.index)!;
            const candidateScores = scoreCandidates({
                tallies: tallies.tallies.filter((tally) => eligible.choices.some((name) => sameName(name, tally.name))),
                lines: open.lines.length,
                label: open.item.label,
                speaker: open.item.speaker,
                confidence,
                rules: open.item.rules,
                samePerson,
            });
            // An address names one line. On a range of several lines it would hide the later ones from the guard.
            if (open.lines.length > 1) {
                delete open.item.evidence?.transcriptLine;
            }
            open.item.evidence = {
                ...open.item.evidence,
                lines: open.shares.length,
                endSec: open.endSec,
                ...(open.echoLines > 0 ? { echoLines: open.echoLines } : {}),
                ...(open.item.rules.includes(MeetingRule.Voice)
                    ? {
                          voiceEvidence: open.lines.map((line) => ({
                              index: line.index,
                              fromSec: line.startSec,
                              toSec: line.endSec,
                              ...line.voice,
                          })),
                      }
                    : {}),
                ...(candidateScores.length > 0
                    ? {
                          candidateScores:
                              open.item.rules.includes(MeetingRule.LocalVoice) && open.item.candidates
                                  ? candidateScores.filter((score) =>
                                        open!.item.candidates!.some((name) => sameName(name, score.speaker))
                                    )
                                  : candidateScores,
                      }
                    : {}),
            };
            items.push(open.item);
            open = undefined;
        }
    };

    for (const { label, outcomes } of evidence.labels) {
        for (const outcome of outcomes) {
            // A range holds only consecutive lines with its finding: a line without one stays its label's.
            if (outcome.kind !== "finding") {
                close();
                if (outcome.kind === "direct") {
                    items.push(outcome.item);
                }
                continue;
            }

            const { line, finding, nearby, indicatorReason } = outcome;
            const indicatorIgnored = "indicatorReason" in outcome;
            const eligible = speakers.eligibility.get(line.index)!;
            // A voice finding and a channel finding stay apart, so a range's rules and voice evidence fit every line.
            const key = `${speakers.key(line.index)}|${finding.activity ?? ""}|${finding.elimination ?? false}|${finding.speaker ?? ""}|${(finding.candidates ?? []).join(",")}|${finding.listen ? "listen" : ""}|${finding.rules.includes(MeetingRule.Voice) ? "voice" : ""}|${finding.conflict ? "conflict" : ""}`;

            // Two rows of one label in one second have one address: each keeps its own range and judgment.
            const tied = ties?.has(line.index) === true;
            if (
                open &&
                open.key === key &&
                !tied &&
                !ties?.has(open.lines.at(-1)!.index) &&
                line.startSec - open.item.toSec < EVIDENCE_GAP_SEC
            ) {
                open.item.toSec = line.startSec;
                open.endSec = Math.max(open.endSec, line.endSec);
                open.shares.push(finding.confidence);
                open.echoLines += finding.echo ? 1 : 0;
                open.lines.push(line);
                open.nearby.push(nearby);
                continue;
            }

            close();
            const micFinding =
                eligible.channel.side === "mic" ||
                (eligible.channel.side === "mixed" &&
                    !finding.conflict &&
                    finding.rules.includes(MeetingRule.Energy) &&
                    (line.energyMic ?? 0) > ENERGY_CALL_LEANS);
            open = {
                key,
                shares: [finding.confidence],
                echoLines: finding.echo ? 1 : 0,
                endSec: line.endSec,
                lines: [line],
                nearby: [nearby],
                item: {
                    kind: "speaker-range",
                    status: "suggested",
                    label,
                    fromSec: line.startSec,
                    toSec: line.startSec,
                    ...(finding.speaker ? { speaker: finding.speaker } : {}),
                    ...(finding.candidates ? { candidates: finding.candidates } : {}),
                    confidence: finding.confidence,
                    rules: finding.rules,
                    evidence: {
                        channel: micFinding ? "mic" : "system",
                        ...(tied ? { transcriptLine: line.index } : {}),
                        ...(finding.activity
                            ? {
                                  callActivity: finding.activity,
                                  transcriptLine: line.index,
                                  ...(finding.activity === "stale" ||
                                  finding.activity === "disputed" ||
                                  finding.activity === "possible-input"
                                      ? { reviewOnly: true }
                                      : {}),
                              }
                            : {}),
                        ...(finding.elimination ? { reviewOnly: true, reason: "mute-elimination" } : {}),
                        ...(finding.microphoneVoice
                            ? {
                                  microphoneVoice: {
                                      voice: finding.microphoneVoice.voice,
                                      ...(finding.microphoneVoice.group
                                          ? { group: voiceId(finding.microphoneVoice.group) }
                                          : {}),
                                  },
                              }
                            : {}),
                        ...(eligible.channel.side === "call" &&
                        !finding.speaker &&
                        (line.speakingUnknown || indicatorIgnored)
                            ? { sharedCallUnknown: true }
                            : {}),
                        ...(finding.conflict ? { channelConflict: true } : {}),
                        ...(indicatorIgnored ? { indicatorIgnored: indicatorReason, indicatorReason } : {}),
                        ...(finding.listen
                            ? { listen: true, note: "both channels in these lines: confirm by listening" }
                            : {}),
                    },
                },
            };
        }

        close();
    }

    const lineCount = evidence.labels.reduce((sum, group) => sum + group.outcomes.length, 0);
    log.debug({ lines: lineCount, items: items.length, swaps }, "evidence items");
    return { items, swaps };
}

/** The channel and energy items, and the swapped stretches (R20) that the arrival rule must leave alone too. */
export function evidenceItems(input: EvidenceInput): {
    items: NewItem[];
    swaps: SwapStretch[];
    findings: Map<number, { confidence: number; echo?: boolean }>;
} {
    const evaluated = speakerEvidence(input);
    const { activity, speakers } = input;
    if (activity && speakers) {
        // The channel heuristics need a known recorder. Activity on a verified remote input does not.
        if (!evaluated.rangeContext) {
            evaluated.labels = [...Map.groupBy(input.lines, (line) => line.label)].map(([label, rows]) => ({
                label,
                outcomes: rows.map((line) => ({ kind: "none", line, reason: "no-finding" }) as const),
            }));
            evaluated.rangeContext = { speakers, selfName: "", items: input.items ?? [], samePerson: input.samePerson };
        }
        for (const label of evaluated.labels) {
            label.outcomes = label.outcomes.map((outcome) => {
                if (
                    outcome.kind === "direct" ||
                    (outcome.kind === "none" && outcome.reason !== "no-finding") ||
                    (outcome.kind === "finding" && outcome.finding.microphoneVoice)
                ) {
                    return outcome;
                }
                const prior = outcome.kind === "finding" ? outcome.finding : undefined;
                const finding = activity.evaluate(outcome.line, prior);
                return finding && finding !== prior
                    ? { kind: "finding", finding, line: outcome.line, nearby: [] }
                    : outcome;
            });
        }
    }
    const findings = new Map<number, { confidence: number; echo?: boolean }>();
    for (const { outcomes } of evaluated.labels) {
        for (const outcome of outcomes) {
            if (outcome.kind === "finding") {
                findings.set(outcome.line.index, {
                    confidence: outcome.finding.confidence,
                    echo: outcome.finding.echo,
                });
            }
        }
    }
    return { ...rangesOf(evaluated, input.ties), findings };
}
