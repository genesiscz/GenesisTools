import { sha256Json } from "@genesiscz/utils/hash";
import { type RoomDevice, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { LineEvidence, SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import {
    ARRIVAL_PHRASES,
    FAREWELL_REPLY,
    FAREWELL_REPLY_WITHIN_SEC,
    isLeavePhrase,
    isShortFarewell,
    type Presence,
    type SpeakerHint,
    sameName,
} from "@genesiscz/utils/transcribe/speakers";
import { ARRIVAL_WINDOW_SEC, FROM_START_SEC } from "./arrival";
import { persistent } from "./engine/evidence/RecordingSupport";
import type { Hearing } from "./engine/input/RecordingObservations";
import { channelFor, isStrongCallForNaming, speakersFor } from "./speaker-eligibility";
import type { LineLabel } from "./speaker-labels/types";

export interface IdentifiedDeparture {
    name: string;
    atSec: number;
    lineIndex?: number;
    label?: string;
    confidence?: number;
    recordingProof?: string;
    reason:
        | "indicator"
        | "attendance"
        | "sole-remote"
        | "voice"
        | "farewell-exchange"
        | "recorded-farewell"
        | "label-ended";
}

/** A voice match from this score on is sure enough to say by itself that somebody is still there. */
const SURE_VOICE = 0.8;

/**
 * Named call-channel matches from this pass, or saved proposals that still address the same source line. With `sure`
 * only those of `SURE_VOICE` or more.
 */
export function matchedCallVoices(
    record: MeetingRecord,
    lines: readonly LineEvidence[],
    labels?: readonly LineLabel[],
    { sure = false }: { sure?: boolean } = {}
): Map<number, string> {
    const counts = (score: unknown) => !sure || (typeof score === "number" && score >= SURE_VOICE);
    if (labels) {
        return new Map(
            labels.flatMap((label) =>
                label.seat === "call" &&
                label.labeler === "voice" &&
                label.reason === "named" &&
                label.person &&
                counts(label.score)
                    ? [[label.index, label.person] as const]
                    : []
            )
        );
    }
    const byIndex = new Map(lines.map((line) => [line.index, line]));
    const names = new Map<number, string>();
    for (const item of record.items) {
        if (
            item.kind !== "speaker-range" ||
            item.status === "rejected" ||
            !item.speaker ||
            item.evidence?.labeler !== "voice" ||
            item.evidence.reason !== "named" ||
            item.evidence.seat !== "call" ||
            !counts(item.evidence.score ?? item.confidence)
        ) {
            continue;
        }
        const index = item.evidence.transcriptLine;
        const line = typeof index === "number" ? byIndex.get(index) : undefined;
        if (line && line.startSec === item.fromSec && line.label === item.label) {
            names.set(line.index, item.speaker);
        }
    }
    return names;
}

interface DepartureEvidence {
    hearings?: readonly Hearing[];
    devices?: readonly RoomDevice[];
    record?: MeetingRecord;
    hints: SpeakerHint[];
    lines: LineEvidence[];
    selfName: string;
    presence?: Presence[];
    ignoredIndicator?: Set<number>;
    labels?: readonly LineLabel[];
    matchedVoices?: ReadonlyMap<number, string>;
    roomPeople?: readonly string[];
    speaking?: readonly SpeakingObservation[];
}

const onCall = (line: LineEvidence) => isStrongCallForNaming(channelFor(line));

/** The lines of one departure pass, searchable by time, and the indicator reads it may trust, computed once. */
class DeparturePass {
    private readonly byStart: LineEvidence[];
    private usable?: SpeakingObservation[];

    constructor(private readonly options: DepartureEvidence) {
        this.byStart = [...options.lines].sort((a, b) => a.startSec - b.startSec || a.index - b.index);
    }

    /** Lines after `intent` in transcript order that start within `withinSec` of it, found without a full scan. */
    after(intent: LineEvidence, withinSec: number): LineEvidence[] {
        let low = 0;
        let high = this.byStart.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (this.byStart[mid].startSec < intent.startSec) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }

        const found: LineEvidence[] = [];
        for (let i = low; i < this.byStart.length && this.byStart[i].startSec <= intent.startSec + withinSec; i++) {
            if (this.byStart[i].index > intent.index) {
                found.push(this.byStart[i]);
            }
        }

        return found.sort((a, b) => a.index - b.index);
    }

    /**
     * Part of a line may be unreadable while an individual read at the join is good. Keep that read,
     * but never use an indicator assessed as stuck to identify either the joiner or a continuing speaker.
     */
    reads(): SpeakingObservation[] {
        if (!this.usable) {
            const ignored = this.options.lines.filter((other) => this.options.ignoredIndicator?.has(other.index));
            this.usable = (this.options.speaking ?? []).filter(
                (read) =>
                    !read.speakingUnknown &&
                    !ignored.some((other) => read.tSec >= other.startSec && read.tSec < other.endSec)
            );
        }

        return this.usable;
    }
}

/** The first return to the caller's label must be a short sign-off; the other side must answer the exchange. */
function closingOf({ pass, intent }: { pass: DeparturePass; intent: LineEvidence }): LineEvidence | undefined {
    const exchange = pass.after(intent, FAREWELL_REPLY_WITHIN_SEC);
    const closing = exchange.find((other) => other.label === intent.label);
    if (
        closing &&
        onCall(closing) &&
        isShortFarewell(closing.text) &&
        exchange.some((other) => other.label !== intent.label && FAREWELL_REPLY.test(other.text))
    ) {
        return closing;
    }
}

/** In an indicator gap, use a witnessed arrival and an answered sign-off, with another remote still speaking later. */
function exchangeDeparture({
    options,
    pass,
    line,
    present,
}: {
    options: DepartureEvidence;
    pass: DeparturePass;
    line: LineEvidence;
    present: Presence[];
}): IdentifiedDeparture | undefined {
    const closing = closingOf({ pass, intent: line });
    if (!closing || !options.speaking?.length) {
        return;
    }

    const reads = pass.reads();
    const history = present.map((stay) => {
        const inStay = reads.filter((read) => read.tSec >= stay.fromSec && read.tSec < stay.toSec);
        const heard = inStay.filter((read) => read.speaking.some((name) => sameName(name, stay.name)));
        return {
            stay,
            joinedSpeaking:
                stay.fromSec > FROM_START_SEC &&
                heard.some((read) => read.tSec <= Math.min(stay.fromSec + ARRIVAL_WINDOW_SEC, line.startSec)),
            continued: heard.some((read) => read.tSec > closing.startSec + 5),
            onlyMuted: !heard.length && inStay.some((read) => read.muted?.some((name) => sameName(name, stay.name))),
        };
    });
    if (!history.some((person) => person.continued)) {
        return;
    }
    const possible = history.filter((person) => !person.continued && !person.onlyMuted);
    // A matching label alone cannot name a leaver. In a multi-speaker gap require that a good earlier
    // call-channel read independently connected that label to its named person during this stay.
    const supported = possible.filter(({ stay, joinedSpeaking }) => {
        if (!joinedSpeaking || stay.leftAtExact !== false || closing.startSec > stay.toSec) {
            return false;
        }
        return options.lines.some((earlier) => {
            if (earlier.startSec < stay.fromSec || earlier.startSec >= line.startSec || !onCall(earlier)) {
                return false;
            }
            if (
                possible.length === 1 &&
                earlier.startSec <= stay.fromSec + ARRIVAL_WINDOW_SEC &&
                ARRIVAL_PHRASES.some((phrase) => phrase.test(earlier.text))
            ) {
                return true;
            }
            const shown = Object.keys(earlier.speaking);
            return (
                sameName(stay.name, line.label) &&
                earlier.label === line.label &&
                !earlier.speakingUnknown &&
                !options.ignoredIndicator?.has(earlier.index) &&
                shown.length === 1 &&
                sameName(shown[0], stay.name)
            );
        });
    });
    const name = supported.length === 1 ? supported[0].stay.name : undefined;
    const closingVoice =
        options.matchedVoices?.get(closing.index) ??
        (closing.voice?.quality === "matched" ? closing.voice.person : undefined);
    if (
        !name ||
        (closingVoice && !sameName(name, closingVoice)) ||
        [...(line.muted ?? []), ...(closing.muted ?? [])].some((other) => sameName(name, other)) ||
        (!closing.speakingUnknown &&
            !options.ignoredIndicator?.has(closing.index) &&
            Object.keys(closing.speaking).some((other) => !sameName(name, other)))
    ) {
        return;
    }
    return { name, atSec: closing.startSec, lineIndex: closing.index, reason: "farewell-exchange", confidence: 0.65 };
}

/** A final short sign-off can fall between indicator samples. Check the original
 * reads and the recurring call voice. This only bounds a stay. It never names the words. */
function recordedFarewell(
    options: DepartureEvidence,
    pass: DeparturePass,
    line: LineEvidence,
    remote: (name: string) => boolean
): IdentifiedDeparture | undefined {
    const { hearings, ignoredIndicator, record } = options;
    const phrases = line.text
        .split(/[,!.]+/u)
        .map((part) => part.trim())
        .filter(Boolean);
    if (
        (!hearings &&
            !record?.participants.some((p) => p.stays?.some((s) => s.recordingProof && s.toSec === line.endSec))) ||
        record?.join ||
        record?.recordedBy ||
        ignoredIndicator?.has(line.index) ||
        line.endSec <= line.startSec ||
        line.endSec - line.startSec > 5 ||
        line.energyMicRaw === undefined ||
        line.energyMicRaw > 0.35 ||
        channelFor(line).side !== "call" ||
        !phrases.length ||
        !phrases.every(isShortFarewell)
    ) {
        return;
    }
    const before = options.lines.find((row) => row.index === line.index - 1);
    if (
        !before ||
        before.endSec > line.startSec ||
        line.startSec - before.endSec > 1 ||
        before.startSec < line.startSec - 10 ||
        ignoredIndicator?.has(before.index) ||
        channelFor(before).side !== "call" ||
        before.label !== line.label
    ) {
        return;
    }
    const witnessed = pass
        .reads()
        .filter((r) => r.tSec >= before.startSec && r.tSec < line.endSec && r.speaking.length);
    const name = witnessed[0]?.speaking[0];
    if (
        !name ||
        !remote(name) ||
        !sameName(line.label, name) ||
        !witnessed.every((r) => r.speaking.length === 1 && sameName(r.speaking[0]!, name)) ||
        pass.reads().some((r) => r.tSec >= line.endSec && r.speaking.some((p) => sameName(p, name))) ||
        !pass.reads().some((r) => r.tSec >= line.endSec + 5 && r.speaking.some((p) => remote(p) && !sameName(p, name)))
    ) {
        return;
    }
    const stays = options.presence?.filter((s) => sameName(s.name, name) && s.toSec >= before.startSec);
    if (
        stays?.length !== 1 ||
        stays[0]!.self ||
        stays[0]!.leftAtExact !== false ||
        stays[0]!.fromSec > before.startSec ||
        stays[0]!.toSec <= line.endSec ||
        record?.participants.some((p) => sameName(p.name, name) && p.stays?.some((s) => s.source === "hand"))
    ) {
        return;
    }
    const stay = stays[0]!;
    for (const row of [before, line]) {
        const match = options.matchedVoices?.get(row.index) ?? row.voice?.person;
        if ((match && !sameName(match, name)) || row.muted?.some((p) => sameName(p, name))) {
            return;
        }
    }
    const proof = sha256Json([
        "farewell-v1",
        stay.name,
        stay.fromSec,
        line.index,
        record?.sources,
        record?.audio,
        record?.seats,
        options.devices ?? [],
        options.speaking?.map((r) => [r.tSec, r.speaking, r.muted, r.speakingUnknown]),
        options.lines.map((row) => [row.index, row.startSec, row.endSec, row.text]),
    ]);
    const result: IdentifiedDeparture = {
        name: stay.name,
        atSec: line.endSec,
        lineIndex: line.index,
        reason: "recorded-farewell",
        confidence: 0.65,
        recordingProof: proof,
    };
    // An ordinary read has no detector. Restore only this exact, previously measured
    // boundary. A fresh measurement (including an empty one) always supersedes it.
    if (!hearings) {
        const previous = record?.participants.find((person) => sameName(person.name, name));
        return previous?.stays?.some(
            (s) => s.leaveSource === "goodbye" && s.toSec === line.endSec && s.recordingProof === proof
        )
            ? result
            : undefined;
    }
    return voiceEndsHere(options, hearings, before, line, stay) ? result : undefined;
}

function voiceEndsHere(
    options: DepartureEvidence,
    hearings: readonly Hearing[],
    before: LineEvidence,
    line: LineEvidence,
    stay: Presence
) {
    const { ignoredIndicator } = options;
    const { name } = stay;
    const group = hearings.find((h) => h.index === line.index)?.group;
    if (!group || hearings.some((h) => h.group === group && (h.fromSec >= line.endSec || h.toSec > line.endSec))) {
        return;
    }
    const measured = new Map(
        hearings
            .filter((h) => h.group === group && h.kind === "single" && h.verified && h.side === "call" && h.samples > 0)
            .map((h) => [h.index, h])
    );
    const matches = (row: LineEvidence) => {
        const h = measured.get(row.index);
        return h && h.fromSec === row.startSec && h.toSec === row.endSec;
    };
    for (const row of [before, line]) {
        if (!matches(row)) {
            return;
        }
    }
    const anchors: Hearing[] = [];
    for (const prior of options.lines) {
        if (
            prior.endSec > before.startSec ||
            prior.startSec < stay.fromSec ||
            !matches(prior) ||
            !onCall(prior) ||
            ignoredIndicator?.has(prior.index) ||
            prior.speakingUnknown
        ) {
            continue;
        }
        const shown = Object.keys(prior.speaking);
        if (shown.length === 1) {
            if (!sameName(shown[0]!, name)) {
                return;
            }
            anchors.push(measured.get(prior.index)!);
        }
    }
    return persistent(anchors);
}

/** A label that ends with a goodbye ends its person's stay when the meeting goes on this long without either. */
const LABEL_ENDED = { silentSec: 600, ownLines: 20, shownLines: 3, laterLines: 20, reachSec: 15, confidence: 0.65 };

/**
 * People whose own label of the platform stops at a goodbye, while the call goes on without them. The call window
 * connected the label with the person before, and shows them neither speaking nor muted later. Like
 * `recordedFarewell` it only ends a stay, it names no words.
 */
function endedLabels(
    options: DepartureEvidence,
    pass: DeparturePass,
    remote: (name: string) => boolean
): IdentifiedDeparture[] {
    const { lines, presence } = options;
    const lastSec = Math.max(0, ...lines.map((line) => line.endSec));
    const byLabel = Map.groupBy(lines, (line) => line.label);
    return (presence ?? []).flatMap((stay): IdentifiedDeparture[] => {
        const own = (byLabel.get(stay.name) ?? []).filter(
            (line) => line.startSec >= stay.fromSec && line.startSec < stay.toSec
        );
        const last = own.at(-1);
        if (
            !last ||
            stay.self ||
            stay.leftAtExact !== false ||
            !remote(stay.name) ||
            own.length < LABEL_ENDED.ownLines ||
            byLabel.get(stay.name)!.at(-1) !== last ||
            lastSec < last.endSec + LABEL_ENDED.silentSec ||
            channelFor(last).side === "mic"
        ) {
            return [];
        }

        const goodbye = own.findLast((line) => isLeavePhrase(line.text) || isShortFarewell(line.text));
        const later = lines.filter((line) => line.startSec >= last.endSec);
        const here = (name: string) => sameName(name, stay.name);
        const shownAlone = own.filter(({ index, speaking }) => {
            const shown = Object.keys(speaking);
            return shown.length === 1 && here(shown[0]!) && !options.ignoredIndicator?.has(index);
        });
        const seenLater = (options.speaking ?? []).some(
            (read) =>
                read.tSec > last.endSec + 5 &&
                (read.muted?.some(here) || (!read.speakingUnknown && read.speaking.some(here)))
        );
        const others = later.filter((line) => remote(line.label) && !here(line.label));
        if (
            !goodbye ||
            last.startSec - goodbye.endSec > LABEL_ENDED.reachSec ||
            shownAlone.length < LABEL_ENDED.shownLines ||
            others.length < LABEL_ENDED.laterLines ||
            seenLater ||
            !pass.reads().some((read) => read.tSec > last.endSec + 5 && read.speaking.some((name) => !here(name)))
        ) {
            return [];
        }

        return [
            {
                name: stay.name,
                atSec: last.endSec,
                lineIndex: last.index,
                reason: "label-ended",
                confidence: LABEL_ENDED.confidence,
            },
        ];
    });
}

/** Resolve a goodbye independently of the diarizer label. Ambiguous identity remains unresolved. */
export function identifiedDepartures(options: DepartureEvidence): IdentifiedDeparture[] {
    const departures: IdentifiedDeparture[] = [];
    const pass = new DeparturePass(options);
    // A farewell hint names its line by time and diarizer label: another label's line at the same second keeps the
    // phrase check, so its own evidence cannot turn it into a departure.
    const hinted = new Set(
        options.hints.flatMap((hint) =>
            hint.kind === "leave-then-continues" ? hint.leaves.map((leave) => `${leave.atSec}|${hint.label}`) : []
        )
    );
    const remote = (name: string) =>
        !sameName(name, options.selfName) &&
        !options.roomPeople?.some((person) => sameName(name, person)) &&
        !options.devices?.some(({ account }) => rosterAccountKey(account) === rosterAccountKey(name));
    for (const line of options.lines) {
        const atSec = line.startSec;
        const hintedLeave = hinted.has(`${atSec}|${line.label}`);
        if (!hintedLeave && !isLeavePhrase(line.text)) {
            continue;
        }
        if (!onCall(line)) {
            const recorded = recordedFarewell(options, pass, line, remote);
            if (recorded) {
                departures.push(recorded);
            }
            continue;
        }
        const present = options.presence?.filter(
            (stay) => !stay.self && remote(stay.name) && stay.fromSec <= atSec && stay.toSec >= atSec - 5
        );
        // An indicator assessed as stuck names nobody: not as the one shown speaking, and without attendance not as
        // the only candidate either, since then the candidates would come from that same indicator.
        const ignored = options.ignoredIndicator?.has(line.index) ?? false;
        const eligibility =
            options.record &&
            speakersFor(
                { index: line.index, fromSec: atSec, toSec: line.endSec },
                {
                    ...line,
                    devices: options.devices,
                    selfName: options.selfName,
                    seats: options.record.seats,
                    people: options.record.participants.map((p) => p.name),
                    callStays: options.presence,
                    ignoredIndicator: ignored,
                }
            );
        const allowed = (name: string) =>
            eligibility
                ? eligibility.choices.some((other) => sameName(other, name))
                : !line.muted?.some((other) => sameName(other, name));
        const candidates = [
            ...new Set(present?.map((stay) => stay.name) ?? (ignored ? [] : Object.keys(line.speaking).filter(remote))),
        ];
        const shown = ignored
            ? []
            : candidates.filter((name) => Object.keys(line.speaking).some((other) => sameName(name, other)));
        const leaving =
            present
                ?.filter((stay) => stay.leftAtExact !== false && Math.abs(stay.toSec - atSec) <= 15)
                .map((stay) => stay.name) ?? [];
        // Only the call seat can name a remote leaver, as in matchedCallVoices: a mic-seat match is someone in the room.
        const voice = options.labels?.find(
            (label) =>
                label.seat === "call" &&
                label.labeler === "voice" &&
                label.index === line.index &&
                label.reason === "named"
        );
        const matched =
            voice?.person ??
            options.matchedVoices?.get(line.index) ??
            (line.voice?.quality === "matched" ? line.voice.person : undefined);
        const voiceName =
            matched && remote(matched) && (!options.presence || candidates.some((name) => sameName(name, matched)))
                ? matched
                : undefined;
        const name =
            leaving.length === 1
                ? leaving[0]
                : shown.length === 1
                  ? shown[0]
                  : candidates.length === 1
                    ? candidates[0]
                    : voiceName;
        if (!name) {
            const exchange =
                present &&
                !shown.length &&
                !leaving.length &&
                !matched &&
                isLeavePhrase(line.text) &&
                exchangeDeparture({ options, pass, line, present });
            if (exchange && allowed(exchange.name)) {
                departures.push(exchange);
            }
            continue;
        }
        if (sameName(name, options.selfName) || !allowed(name)) {
            continue;
        }
        departures.push({
            name,
            atSec,
            ...(sameName(name, line.label) ? { label: line.label } : {}),
            reason:
                leaving.length === 1
                    ? "attendance"
                    : shown.length === 1
                      ? "indicator"
                      : candidates.length === 1
                        ? "sole-remote"
                        : "voice",
        });
    }

    return [...departures, ...endedLabels(options, pass, remote)];
}
