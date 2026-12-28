import {
    DEFAULT_APPLY_ABOVE,
    DEFAULT_FUSION_VOICE_MARGIN,
    DEFAULT_SPEAKER_FUSION,
} from "@genesiscz/utils/meetings/config";
import { agreeingKey, RangeStrength, rangeStrength } from "@genesiscz/utils/meetings/range-strength";
import { type MeetingItem, type MeetingRecord, VOICE_JOIN } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { activeSeatPeople } from "@genesiscz/utils/meetings/seats";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { NewItem } from "../../new-item";
import type { RangeItem } from "../../questions";
import { refusedNames, refusedOnLine } from "../../refused-names";
import { speakerLabelRule } from "../../speaker-labels";
import { ATTENDANCE_CONFIDENCE } from "../../speaker-labels/seat";
import type { LineLabel } from "../../speaker-labels/types";
import { anchorScores, type SamePerson, speakerScoresOf } from "../../speaker-scores";
import { voiceTurnAsks } from "../../voice-turn-retirement";
import { hearsEvery } from "../../voice-turns";
import { CHANNEL_CUT_RETIREMENT, CHANNEL_PLACEMENT, channelCutLine, retireStaleCuts } from "../identity/ChannelCuts";
import { SURE_CONFIDENCE } from "../identity/GroupNaming";
import { voiceFindingOf } from "../words/finding";
import { automated, rulesOfFinding } from "./automated";
import {
    confidentVoiceName,
    ownVoiceName,
    refusedOneComparison,
    statedNames,
    statedRanges,
    VOICE_RULES,
} from "./ProposalReconciler";
import { retireStaleDoubts, SOURCE_NAME_RETIREMENT, type SourceDoubt, sourceDoubtLine } from "./SourceNames";
import { type FusionSettings, type LegacyAgreement, ledRival } from "./SpeakerAgreement";

type Transcript = SourceMeeting["transcript"];

/** The people of a line's voice segments, each once, in the order they first speak. */
function turnVoices(segments: ReadonlyArray<{ person: string }>): string[] {
    return segments
        .map((segment) => segment.person)
        .filter((person, index, all) => all.findIndex((other) => sameName(other, person)) === index);
}

/**
 * What a labeler found for a line, as agreement another range can record (`evidence.agreeing`): the seat's reading of
 * the audio levels, and a voice match that led a rival. A label that waits for a person's review agrees with nothing.
 */
function labelFinding(label: LineLabel, voiceMargin: number): Record<string, number> | undefined {
    if (label.reviewOnly || !label.person) {
        return undefined;
    }

    if (label.reason === "seat-of-one") {
        return {
            [agreeingKey(["levels"])]: label.score ?? ATTENDANCE_CONFIDENCE,
            ...(ledRival(label.voiceSupport, voiceMargin)
                ? { [agreeingKey(["voice"])]: label.voiceSupport.score }
                : {}),
        };
    }

    return label.reason === "named" && ledRival(label, voiceMargin)
        ? { [agreeingKey(["voice"])]: label.score }
        : undefined;
}

/** The range of a line whose voice nobody could name. It offers the people other findings hold for the line. */
function unnamedVoice(
    label: LineLabel,
    entry: { speaker: string },
    at: number,
    endSec: number | undefined,
    found: readonly NewItem[],
    refused: (name: string) => boolean
): NewItem {
    const candidates = [
        ...new Set(found.flatMap((item) => (item.kind === "speaker-range" ? (item.candidates ?? []) : []))),
    ].filter((name) => !refused(name));
    return {
        kind: "speaker-range",
        status: "suggested",
        label: entry.speaker,
        fromSec: at,
        toSec: at,
        ...(candidates.length > 0 ? { candidates } : {}),
        rules: [speakerLabelRule(label.labeler)],
        evidence: {
            labeler: label.labeler,
            reason: label.reason,
            seat: label.seat,
            transcriptLine: label.index,
            endSec,
            band: label.band,
            voiceGroup: label.voiceGroup,
            ...(label.mainVoice === undefined ? {} : { mainVoice: label.mainVoice }),
            witnesses: label.witnesses,
            reviewOnly: true,
            listen: true,
        },
    };
}

/** When a stored item was suggested; a finding of this run has no time yet and sorts first. */
function madeAt(item: NewItem): string {
    const { statedAt } = item.evidence ?? {};

    if (typeof statedAt === "string") {
        return statedAt;
    }

    return "suggestedAt" in item && typeof item.suggestedAt === "string" ? item.suggestedAt : "";
}

/** `evidence.retired` of an agent's open guess about a line that a surer whole voice names otherwise. */
export const OUTHEARD_RETIREMENT = "a surer voice names somebody else";

/**
 * Whether the voice of a line is surer than an agent's open guess about it: sure by itself, or surer than the agent
 * was. Of 38 lines that people judged by ear, where such a voice and an agent named different people, the voice was
 * right on 35.
 */
function surerThanGuess(label: LineLabel, guess: RangeItem): boolean {
    return (
        label.witnesses !== undefined &&
        label.person !== undefined &&
        label.score !== undefined &&
        rangeStrength(guess) === RangeStrength.Stated &&
        !guess.decision &&
        (label.score >= SURE_CONFIDENCE || label.score > (guess.confidence ?? 1))
    );
}

/** `evidence.note` of a name that only an agent had confirmed, open again because the voice names somebody else. */
export const OVERHEARD_NOTE = "an agent confirmed this name, and a sure voice names somebody else";

/**
 * Opens the names again that only an agent confirmed, on lines where the whole voice is sure of somebody else. Such a
 * confirm is a guess (ADR 0118): nobody heard the line. A confirm that is newer than the name of the voice stands.
 */
function reopenOverheard(input: {
    items: readonly MeetingItem[];
    labels: readonly LineLabel[];
    transcript: Transcript;
    refusedAt: (index: number, name: string) => boolean;
    same: SamePerson;
}): void {
    const { items, labels, transcript, refusedAt, same } = input;
    const confirmed = new Map<string, RangeItem[]>();
    const known = new Map<string, RangeItem[]>();

    for (const item of items) {
        if (item.kind !== "speaker-range" || !item.speaker || item.fromSec !== item.toSec) {
            continue;
        }

        const onLine = `${item.label}|${item.fromSec}`;

        if (
            item.status === "confirmed" &&
            item.decision?.actor?.kind === "agent" &&
            !item.rules.includes(MeetingRule.User)
        ) {
            confirmed.set(onLine, [...(confirmed.get(onLine) ?? []), item]);
        } else if (item.evidence?.witnesses !== undefined) {
            known.set(onLine, [...(known.get(onLine) ?? []), item]);
        }
    }

    for (const label of labels) {
        const { person, score } = label;
        const entry = transcript[label.index];

        if (!entry || !person || label.witnesses === undefined || label.turns || (score ?? 0) < SURE_CONFIDENCE) {
            continue;
        }

        if (refusedAt(label.index, person)) {
            continue;
        }

        const onLine = `${entry.speaker}|${entry.startSec}`;

        for (const item of confirmed.get(onLine) ?? []) {
            const line = item.evidence?.transcriptLine;
            const other = !same(item.speaker!, person) && (typeof line !== "number" || line === label.index);
            // Two lines can start in one second under one label: a finding about the other one said nothing of this one.
            const knew = known.get(onLine)?.some((one) => {
                const at = one.evidence?.transcriptLine;
                return (
                    (typeof at !== "number" || at === label.index) &&
                    same(one.speaker!, person) &&
                    one.suggestedAt < (item.decidedAt ?? "")
                );
            });

            if (!other || knew) {
                continue;
            }

            const made = rulesOfFinding(item.rules);
            item.status = "suggested";
            item.rules = made.length > 0 ? made : item.rules;
            item.evidence = { ...item.evidence, reviewOnly: true, note: OVERHEARD_NOTE };
            delete item.decision;
            delete item.decidedAt;
        }
    }
}

/** An agent's guess about one line that an earlier run set aside takes part again, so this run judges it anew. */
function restoreOutheard(items: readonly MeetingItem[]): void {
    for (const item of items) {
        if (
            item.kind === "speaker-range" &&
            item.status === "rejected" &&
            item.fromSec === item.toSec &&
            item.evidence?.retired === OUTHEARD_RETIREMENT &&
            !item.decision &&
            !item.decidedAt
        ) {
            const { retired: _retired, ...evidence } = item.evidence;
            item.status = "suggested";
            item.evidence = evidence;
        }
    }
}

/**
 * The label with its people in the one spelling that `nameOf` gives, each voice of a joined name for itself. The sound
 * brings a person's saved name and the call an account's, and a line's choices hold one of them.
 */
export function inOneSpelling(label: LineLabel, nameOf: (name: string) => string): LineLabel {
    const spell = (person: string) => person.split(VOICE_JOIN).map(nameOf).join(VOICE_JOIN);
    const { person, next, turns } = label;
    return {
        ...label,
        ...(person === undefined ? {} : { person: spell(person) }),
        ...(next ? { next: { ...next, person: spell(next.person) } } : {}),
        ...(turns
            ? { turns: { ...turns, segments: turns.segments.map((part) => ({ ...part, person: spell(part.person) })) } }
            : {}),
    };
}

/**
 * A guess that a whole voice gave its line in an earlier run, and that nobody decided. This run names the voice again, so
 * the old guess is no second finding: it speaks neither for nor against the new name, nor against the source's own.
 */
function earlierVoiceGuess(item: NewItem | MeetingItem): boolean {
    return (
        item.kind === "speaker-range" &&
        item.fromSec === item.toSec &&
        item.status !== "confirmed" &&
        "id" in item &&
        automated(item) &&
        !item.decidedAt &&
        voiceFindingOf(item.evidence) !== undefined
    );
}

/** Takes from such a guess the rules that agreed with it: this run hears them again, and they may name another person. */
function forgetAgreement(items: readonly MeetingItem[]): void {
    for (const item of items) {
        const own = item.rules.filter((rule) => VOICE_RULES.has(rule));
        if (own.length > 0 && own.length < item.rules.length && earlierVoiceGuess(item)) {
            item.rules = own;
        }
    }
}

/** Reconcile line proposals here, where the old rules already meet; labelers never create or save items. */
export function labeledItems(options: {
    agreement: LegacyAgreement;
    labels: LineLabel[];
    found: NewItem[];
    record: MeetingRecord;
    meeting: SourceMeeting;
    applyAbove?: number;
    fusion?: Partial<FusionSettings>;
    /** The lines whose source name is only a guess (`sourceDoubts`). Without it a source name always stands. */
    sourceDoubts?: ReadonlyMap<number, SourceDoubt>;
    /** The people directory: two names that it gives one person are no contradiction. */
    samePerson?: SamePerson;
    /** A person's name as the meeting shows it, as the labels carry it (`inOneSpelling`). */
    nameOf?: (name: string) => string;
    /** Whether this run lost the sound of a line. Such a line keeps what an earlier run heard of its voice. */
    lostSound?: (index: number) => boolean;
}): NewItem[] {
    const fuses = (options.fusion?.mode ?? DEFAULT_SPEAKER_FUSION) === "independent";
    const voiceMargin = options.fusion?.voiceMargin ?? DEFAULT_FUSION_VOICE_MARGIN;
    const { record, meeting, samePerson } = options;
    const same: SamePerson = samePerson ? (a, b) => sameName(a, b) || samePerson(a, b) : sameName;
    // Whom a person took off a line or off its voice, nobody gives that line to, on whatever it rests.
    const refusedOn = new Map(
        options.labels.flatMap(({ index, refused }) => (refused ? [[index, refused] as const] : []))
    );
    const refusedLines = refusedNames(record, options.nameOf);
    const refusedAt = (index: number, name: string) => {
        const line = meeting.transcript[index];
        return (
            !!refusedOn.get(index)?.some((one) => same(one, name)) ||
            (line?.startSec !== undefined &&
                refusedOnLine(refusedLines, { label: line.speaker, atSec: line.startSec, index }, name, same))
        );
    };

    restoreOutheard(record.items);
    reopenOverheard({ items: record.items, labels: options.labels, transcript: meeting.transcript, refusedAt, same });
    retireStaleCuts(record.items, options.labels);
    const doubts = options.sourceDoubts;
    // Only a run that names whole voices makes their guesses again.
    const heardVoices = new Set(options.labels.flatMap(({ index, witnesses }) => (witnesses ? [index] : [])));
    const voicesNamed = heardVoices.size > 0;
    if (voicesNamed) {
        forgetAgreement(record.items);
    }

    if (doubts) {
        retireStaleDoubts(record.items, doubts);
    }

    const spans = new TranscriptLines(meeting.transcript);
    const proposed = new Map<number, NewItem>();
    const strangers = new Map<number, { owner: string; stretch: number }>();
    // A point range that names its transcript line covers that line only, not a sibling row in the same second.
    const addresses = (item: NewItem, index: number) =>
        item.kind !== "speaker-range" ||
        item.fromSec !== item.toSec ||
        typeof item.evidence?.transcriptLine !== "number" ||
        item.evidence.transcriptLine === index;
    const covers = (item: NewItem, label: string, at: number, index: number) =>
        item.kind === "speaker-range" &&
        item.label === label &&
        item.fromSec <= at &&
        item.toSec >= at &&
        addresses(item, index);
    // Indexed once by transcript label, so each proposed line reads only the ranges of its own label.
    const byLabel = <T extends { label: string }>(items: readonly T[]) => Map.groupBy(items, (item) => item.label);
    const ranges = (items: readonly NewItem[]) => byLabel(items.filter((item) => item.kind === "speaker-range"));
    const confirmed = ranges(record.items.filter((item) => item.status === "confirmed"));
    const statedAt = statedNames(record.items);
    const guessesAt = statedRanges(record.items);
    const outheard = new Set<NewItem>();
    const askedAt = voiceTurnAsks(record);
    const assignments = byLabel(record.speakers.assignments ?? []);
    // A confirmed range or an assignment already names the line: it takes no proposal and no piece of a split range.
    const settled = (speaker: string, at: number, index: number) =>
        !!confirmed.get(speaker)?.some((item) => covers(item, speaker, at, index)) ||
        !!assignments.get(speaker)?.some((item) => item.fromSec <= at && item.toSec >= at);
    const foundByLabel = ranges(options.found);
    const storedByLabel = ranges(record.items.filter((one) => one.status === "suggested" || one.status === "rejected"));
    /** An agent that named the line after it could read this name of the whole voice had a reason to disagree. */
    const knew = (guess: NewItem, label: LineLabel, speaker: string, at: number) =>
        (storedByLabel.get(speaker) ?? []).some(
            (one) =>
                covers(one, speaker, at, label.index) &&
                one.kind === "speaker-range" &&
                one.evidence?.witnesses !== undefined &&
                !!one.speaker &&
                same(one.speaker, label.person!) &&
                madeAt(one) < madeAt(guess)
        );
    /** Whether the reconciler keeps this name off the line, because somebody refused the same finding there. */
    const refusedBefore = (speaker: string, at: number, index: number, name: string) =>
        (storedByLabel.get(speaker) ?? []).some(
            (one) =>
                one.kind === "speaker-range" &&
                one.status === "rejected" &&
                !!one.decision &&
                one.fromSec === one.toSec &&
                covers(one, speaker, at, index) &&
                !!one.speaker &&
                same(one.speaker, name) &&
                !refusedOneComparison(one)
        );
    // The lines a range covers: a binary search over the lines by start, then its own label.
    const coveredLines = (item: Extract<NewItem, { kind: "speaker-range" }>) =>
        spans
            .startingBetween(item.fromSec, item.toSec)
            .filter(({ entry, index }) => entry.speaker === item.label && addresses(item, index));
    const people = [...record.participants, ...meeting.participants].map((person) => person.name);
    // A source label that names a participant, with no other range or label item over its line, is the line's name.
    const open = [...options.found, ...record.items].filter(
        (item): item is Extract<NewItem, { kind: "speaker-range" | "label" }> =>
            (item.kind === "speaker-range" || item.kind === "label") &&
            item.status !== "rejected" &&
            sourceDoubtLine(item) === undefined &&
            !(voicesNamed && earlierVoiceGuess(item))
    );
    const sourceNames = (speaker: string, at: number) =>
        people.some((name) => same(name, speaker)) &&
        !open.some((item) => item.label === speaker && item.fromSec <= at && item.toSec >= at);

    for (const label of [...options.labels].sort((a, b) => a.index - b.index)) {
        const refused = (name: string) => refusedAt(label.index, name);
        const entry = meeting.transcript[label.index];
        const at = entry?.startSec;

        if (!entry || at === undefined) {
            continue;
        }

        if (settled(entry.speaker, at, label.index)) {
            continue;
        }

        // A range a person or an agent stated names this line: the pass may agree with it, never give the line to
        // anyone else, whatever the stated range's age or confidence. Only a whole voice that is surer than an agent's
        // open guess takes the line (ADR 0132). A line cut at its voice turns stands only where an
        // open question asks about every stated name of the line and the cut hears each of their voices (ADR 0078). A
        // cut between the channels needs no question: the recorder's words and the sound prove it (ADR 0093).
        const voices = label.turns && turnVoices(label.turns.segments);
        const proven = label.turns?.placement === CHANNEL_PLACEMENT;
        if (voices) {
            const names = (proven ? statedAt : askedAt)(entry.speaker, at, label.index);
            if ((!proven && !names.length) || !names.every((name) => hearsEvery(voices, name))) {
                continue;
            }
        } else {
            const guesses = guessesAt(entry.speaker, at, label.index);
            const others = guesses.filter(({ speaker }) => !label.person || !same(speaker!, label.person));

            if (others.some((one) => !surerThanGuess(label, one) || knew(one, label, entry.speaker, at))) {
                continue;
            }

            // A name that somebody refused on this line does not come back, so the line keeps what the agent said.
            if (guesses.length > 0 && label.person && refusedBefore(entry.speaker, at, label.index, label.person)) {
                continue;
            }

            for (const one of others) {
                outheard.add(one);
            }
        }

        const matched = foundByLabel
            .get(entry.speaker)
            ?.find(
                (one) =>
                    covers(one, entry.speaker, at, label.index) &&
                    one.kind === "speaker-range" &&
                    one.speaker &&
                    !refused(one.speaker) &&
                    (one.rules.includes(MeetingRule.Voice) || one.evidence?.decisionGate === "cosine and margin")
            );
        if (matched?.kind === "speaker-range" && (label.reason !== "named" || !label.person)) {
            proposed.set(label.index, {
                ...matched,
                fromSec: at,
                toSec: at,
                evidence: { ...matched.evidence, transcriptLine: label.index, endSec: spans.end(label.index) },
            });
            continue;
        }

        if (label.reason === "not-the-seat-person") {
            const active = record.seats && activeSeatPeople({ seats: record.seats, atSec: at });
            const owner =
                label.next?.person ??
                (label.seat === "mic"
                    ? (active?.room[0] ?? record.participants.find((person) => person.self)?.name)
                    : active?.remote[0]?.name);
            if (!owner) {
                continue;
            }
            const previous = strangers.get(label.index - 1);
            const stretch = previous?.owner === owner ? previous.stretch : label.index;
            strangers.set(label.index, { owner, stretch });
            proposed.set(label.index, {
                kind: "speaker-range",
                status: "suggested",
                label: entry.speaker,
                fromSec: at,
                toSec: at,
                confidence: label.score === undefined ? undefined : Math.max(0, label.score),
                rules: [MeetingRule.VoiceEmbedding],
                evidence: {
                    reason: label.reason,
                    seat: label.seat,
                    score: label.score,
                    seatPerson: owner,
                    strangerStretch: stretch,
                    transcriptLine: label.index,
                    endSec: spans.end(label.index),
                    listen: true,
                },
            });
            continue;
        }

        // Nobody names the voice: its lines show a number, so the reader can follow who speaks. Any other finding for
        // the line, and a source label that names somebody, says more.
        if (label.witnesses?.shownAs !== undefined && !label.person) {
            const found = (foundByLabel.get(entry.speaker) ?? []).filter((one) =>
                covers(one, entry.speaker, at, label.index)
            );
            const open = refused(entry.speaker) || !sourceNames(entry.speaker, at);
            if (open && !found.some((one) => one.kind === "speaker-range" && one.speaker && !refused(one.speaker))) {
                proposed.set(label.index, unnamedVoice(label, entry, at, spans.end(label.index), found, refused));
            }

            continue;
        }

        if (!label.person || refused(label.person)) {
            continue;
        }

        // A voice group's guess fills a line nothing names. A name of the source gives way only to the voice of
        // somebody else. A cut between the channels that hears the source's person says where that person stops.
        const says = proven && voices && hearsEvery(voices, entry.speaker);
        const doubt = doubts?.get(label.index);
        const named = (label.voiceGroup !== undefined || label.turns) && sourceNames(entry.speaker, at);
        if (named && !says && !label.contested && doubt?.reason !== "other-voice") {
            continue;
        }

        if (label.turns && voices) {
            proposed.set(label.index, {
                kind: "speaker-range",
                status: "suggested",
                label: entry.speaker,
                fromSec: at,
                toSec: at,
                speaker: label.person,
                voices,
                segments: label.turns.segments.map((segment) => ({
                    fromWord: segment.fromWord,
                    speaker: segment.person,
                })),
                confidence: label.score ?? 0,
                rules: [speakerLabelRule(label.labeler)],
                evidence: {
                    labeler: label.labeler,
                    reason: label.reason,
                    seat: label.seat,
                    transcriptLine: label.index,
                    endSec: spans.end(label.index),
                    ...(label.score === undefined ? {} : { score: label.score }),
                    ...(label.band ? { band: label.band } : {}),
                    reviewOnly: true,
                    voiceTurns: {
                        placement: label.turns.placement,
                        scores: label.turns.segments.map((segment) => segment.score),
                    },
                },
            });
            continue;
        }

        // The voice agrees with a calibrated seat name from other evidence than the audio levels, when it had a rival to
        // compare: the seat keeps its own confidence, and the transcript counts the two together (`fusedConfidence`).
        const seatAgreement =
            fuses &&
            label.reason === "seat-of-one" &&
            label.score !== undefined &&
            ledRival(label.voiceSupport, voiceMargin)
                ? { [agreeingKey(["voice"])]: label.voiceSupport.score }
                : undefined;
        const previous = proposed.get(label.index - 1);
        const continuesExclusion =
            previous?.kind === "speaker-range" &&
            previous.label === entry.speaker &&
            previous.evidence?.exclusionPerson === label.person &&
            previous.evidence?.seat === label.seat &&
            previous.evidence?.endSec === at &&
            typeof previous.evidence?.exclusionStretch === "number";
        let item: NewItem = {
            kind: "speaker-range",
            status: "suggested",
            label: entry.speaker,
            fromSec: at,
            toSec: at,
            speaker: label.person,
            confidence: label.score ?? ATTENDANCE_CONFIDENCE,
            rules: [speakerLabelRule(label.labeler)],
            evidence: {
                labeler: label.labeler,
                reason: label.reason,
                seat: label.seat,
                transcriptLine: label.index,
                endSec: spans.end(label.index),
                ...(label.score === undefined ? {} : { score: label.score }),
                ...(label.next ? { next: label.next } : {}),
                ...(label.band ? { band: label.band } : {}),
                ...(label.voiceGroup === undefined ? {} : { voiceGroup: label.voiceGroup }),
                ...(label.mainVoice === undefined ? {} : { mainVoice: label.mainVoice }),
                ...(label.ownSound === undefined ? {} : { ownSound: label.ownSound }),
                ...(label.voiceConfidence === undefined ? {} : { voiceConfidence: label.voiceConfidence }),
                ...(label.channel ? { chosenBy: label.channel } : {}),
                ...(label.groupBasis ? { groupBasis: label.groupBasis } : {}),
                ...(label.witnesses ? { witnesses: label.witnesses } : {}),
                ...(label.voiceSupport ? { voiceSupport: label.voiceSupport } : {}),
                ...(label.learning && label.labeler === "voice" ? { learning: label.learning } : {}),
                ...(seatAgreement ? { agreeing: seatAgreement } : {}),
                ...(label.reviewOnly && !label.voiceSupport ? { reviewOnly: true, listen: true } : {}),
                ...(named && doubt ? { sourceDoubt: doubt.reason } : {}),
                ...(label.reason === "exclusion"
                    ? {
                          reviewOnly: true,
                          margin: label.margin,
                          listen: true,
                          exclusionPerson: label.person,
                          exclusionStretch: continuesExclusion ? previous.evidence?.exclusionStretch : label.index,
                      }
                    : {}),
            },
        };
        const stored = (storedByLabel.get(entry.speaker) ?? []).filter(
            (one) =>
                covers(one, entry.speaker, at, label.index) &&
                (one.status === "suggested" ||
                    (one.status === "rejected" &&
                        one.evidence?.retired === "calibrated-seat" &&
                        !one.decision &&
                        !one.decidedAt &&
                        label.reason === "seat-of-one" &&
                        one.evidence.transcriptLine === label.index &&
                        one.kind === "speaker-range" &&
                        one.speaker &&
                        same(one.speaker, label.person!)))
        );
        const older = [
            ...(foundByLabel.get(entry.speaker) ?? []).filter((one) => covers(one, entry.speaker, at, label.index)),
            // The name a whole voice gave the line in an earlier run is this finding, not a second one.
            ...stored.filter((one) => label.witnesses === undefined || !ownVoiceName(one)),
        ];

        // A rerun keeps this line's item ID. Its confidence and voice support follow the current seat proposal.
        if (label.reason === "seat-of-one") {
            for (const old of stored) {
                if (
                    old.kind === "speaker-range" &&
                    old.evidence?.labeler === "seat" &&
                    old.evidence.transcriptLine === label.index &&
                    old.speaker &&
                    same(old.speaker, label.person)
                ) {
                    const {
                        voiceSupport: _previous,
                        score: _score,
                        retired: _retired,
                        agreeing: _agreeing,
                        ...rest
                    } = old.evidence;
                    old.status = "suggested";
                    const confidence = label.score ?? ATTENDANCE_CONFIDENCE;
                    const scores =
                        old.confidence !== confidence && old.evidence.candidateScores
                            ? anchorScores(speakerScoresOf(old), old.speaker, confidence)
                            : undefined;
                    old.confidence = confidence;
                    old.evidence = {
                        ...rest,
                        ...(scores ? { candidateScores: scores } : {}),
                        ...(label.score !== undefined ? { score: label.score } : {}),
                        ...(label.voiceSupport ? { voiceSupport: label.voiceSupport } : {}),
                        ...(seatAgreement ? { agreeing: seatAgreement } : {}),
                    };
                }
            }
        }

        // An agent's one-line range for the same person keeps its own confidence, and this line's finding is recorded
        // beside it, so the transcript counts both. Not when a rule's range already named the person on the line
        // before the agent stated it: the agent could have read that range, so the two are one finding.
        const finding = fuses ? labelFinding(label, voiceMargin) : undefined;
        for (const old of stored) {
            if (
                old.kind !== "speaker-range" ||
                old.status !== "suggested" ||
                old.fromSec !== old.toSec ||
                !old.speaker ||
                !same(old.speaker, label.person) ||
                rangeStrength(old) !== RangeStrength.Stated ||
                (typeof old.evidence?.transcriptLine === "number" && old.evidence.transcriptLine !== label.index)
            ) {
                continue;
            }

            const statedAt = madeAt(old);
            const readable = (storedByLabel.get(entry.speaker) ?? []).some(
                (one) =>
                    one !== old &&
                    one.kind === "speaker-range" &&
                    covers(one, entry.speaker, at, label.index) &&
                    !!one.speaker &&
                    same(one.speaker, label.person!) &&
                    rangeStrength(one) === RangeStrength.Automatic &&
                    madeAt(one) <= statedAt
            );
            const { agreeing: stale, ...rest } = old.evidence ?? {};
            if (finding && !readable) {
                old.evidence = { ...rest, agreeing: finding };
            } else if (stale !== undefined) {
                old.evidence = rest;
            }
        }
        const rivals: string[] = [];
        // A confident voice name replaces the voice pass's own earlier name on this line (in place, keeping its id):
        // an "A or B" question adds nothing when only the voice ever said A. It stays a question when the new name
        // is below the apply threshold, or when a seat, the attendance or another rule backs the other name.
        const person = label.person;
        const renames =
            confidentVoiceName(item, options.applyAbove ?? DEFAULT_APPLY_ABOVE) &&
            older.every(
                (old) =>
                    old.kind !== "speaker-range" ||
                    !old.speaker ||
                    same(old.speaker, person) ||
                    (stored.includes(old) && ownVoiceName(old))
            );

        for (const old of older) {
            if (old.kind !== "speaker-range") {
                continue;
            }

            if (old.speaker && !same(old.speaker, label.person)) {
                if (
                    !renames &&
                    !refused(old.speaker) &&
                    (label.reason !== "named" ||
                        old.rules.includes(MeetingRule.Voice) ||
                        old.evidence?.reason === "named")
                ) {
                    rivals.push(old.speaker);
                }
            } else if (old.speaker && label.reason !== "exclusion" && !label.contested) {
                item = options.agreement.combine(item, old, { ...options.fusion, applyAbove: options.applyAbove });
            }
        }

        // A seat, a stale prior or a conflicting label must never inherit an older voice receipt through agreement.
        if (item.evidence?.learning && (!label.learning || rivals.length || !ownVoiceName(item))) {
            const { learning: _stale, ...evidence } = item.evidence;
            item = { ...item, evidence };
        }
        if (rivals.length > 0 && item.kind === "speaker-range") {
            item = {
                ...item,
                speaker: undefined,
                candidates: [label.person, ...rivals].filter(
                    (person, index, names) => names.findIndex((other) => same(person, other)) === index
                ),
                rules: [...new Set([...item.rules, ...older.flatMap((old) => old.rules)])],
                evidence: { ...item.evidence, labelConflict: true, listen: true },
            };
        }

        proposed.set(label.index, { ...item, rules: rulesOfFinding(item.rules) });
    }

    for (const [index, { reason, person, confidence }] of doubts ?? []) {
        const entry = meeting.transcript[index];
        const at = entry?.startSec;
        if (
            reason === "other-voice" ||
            !entry ||
            at === undefined ||
            proposed.has(index) ||
            settled(entry.speaker, at, index) ||
            statedAt(entry.speaker, at, index).length > 0 ||
            !sourceNames(entry.speaker, at)
        ) {
            continue;
        }

        proposed.set(index, {
            kind: "speaker-range",
            status: "suggested",
            label: entry.speaker,
            fromSec: at,
            toSec: at,
            speaker: person,
            confidence,
            rules: [MeetingRule.LocalVoice],
            evidence: {
                transcriptLine: index,
                endSec: spans.end(index),
                reviewOnly: true,
                sourceDoubt: reason,
            },
        });
    }

    // What an earlier run said of a voice goes when the source's own name stands again on the line, and when the line has
    // the guess of this run already under the name it takes now.
    for (const item of voicesNamed ? record.items : []) {
        const line = item.evidence?.transcriptLine;
        const entry = typeof line === "number" ? meeting.transcript[line] : undefined;
        if (typeof line !== "number" || entry?.startSec === undefined || !earlierVoiceGuess(item)) {
            continue;
        }

        const now = proposed.get(line);
        const twin =
            item.kind === "speaker-range" &&
            item.speaker === undefined &&
            now?.kind === "speaker-range" &&
            now.speaker !== undefined &&
            (storedByLabel.get(entry.speaker) ?? []).some(
                (one) =>
                    one.kind === "speaker-range" &&
                    one.evidence?.transcriptLine === line &&
                    one.speaker === now.speaker &&
                    earlierVoiceGuess(one)
            );
        const unassessed = options.lostSound?.(line) === true && !heardVoices.has(line);
        const settledBySource =
            !unassessed && voiceFindingOf(now?.evidence) === undefined && sourceNames(entry.speaker, entry.startSec);
        if (item.status === "suggested" && (twin || settledBySource)) {
            item.status = "rejected";
            item.evidence = { ...item.evidence, retired: SOURCE_NAME_RETIREMENT };
        }
    }

    const independent = [...proposed].filter(
        ([, item]) =>
            item.kind === "speaker-range" &&
            item.speaker &&
            (item.evidence?.reason === "named" ||
                item.rules.includes(MeetingRule.Voice) ||
                item.evidence?.decisionGate === "cosine and margin")
    );
    // An earlier guess of the voice itself is not here: this run gives it a new name, or a number, in place.
    const refusedLine = (item: NewItem) =>
        item.kind === "speaker-range" &&
        item.speaker !== undefined &&
        !earlierVoiceGuess(item) &&
        coveredLines(item).some(({ index }) => proposed.has(index) && refusedAt(index, item.speaker!));
    const replaced = record.items.filter(
        (item) =>
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            item.evidence?.reason !== "not-the-seat-person" &&
            !item.decision &&
            !item.rules.includes(MeetingRule.User) &&
            (outheard.has(item) || !item.rules.includes(MeetingRule.Agent)) &&
            (coveredLines(item).some(({ index }) => strangers.has(index)) ||
                refusedLine(item) ||
                independent.some(([index, winner]) => {
                    const entry = meeting.transcript[index]!;
                    return (
                        winner.kind === "speaker-range" &&
                        !!winner.speaker &&
                        !!item.speaker &&
                        // The joined name of a cut holds every word of the one name it takes the place of.
                        (channelCutLine(winner) === undefined
                            ? !same(winner.speaker, item.speaker)
                            : winner.speaker !== item.speaker) &&
                        entry.startSec !== undefined &&
                        covers(item, entry.speaker, entry.startSec, index)
                    );
                }))
    );
    // A piece of an agent's range is as old as the range.
    const previous = replaced.map((item) => ({
        ...item,
        evidence: { ...item.evidence, ...(outheard.has(item) ? { statedAt: madeAt(item) } : {}) },
    }));
    const cut = [...proposed].flatMap(([index, item]) => (channelCutLine(item) === undefined ? [] : [index]));
    for (const item of replaced) {
        const on = (index: number) => {
            const line = meeting.transcript[index]!;
            return line.startSec !== undefined && covers(item, line.speaker, line.startSec, index);
        };
        item.status = "rejected";
        item.evidence = {
            ...item.evidence,
            retired: outheard.has(item)
                ? OUTHEARD_RETIREMENT
                : [...strangers.keys()].some(on)
                  ? "not-the-seat-person"
                  : cut.some(on)
                    ? CHANNEL_CUT_RETIREMENT
                    : refusedLine(item)
                      ? "speaker-eligibility"
                      : "independent-voice",
        };
    }
    const retained = [...options.found, ...previous].flatMap((item): NewItem[] => {
        if (item.kind !== "speaker-range") {
            return [item];
        }

        const lines = coveredLines(item).map(({ entry, index }) => ({ index, at: entry.startSec! }));

        if (!lines.some((line) => proposed.has(line.index))) {
            return [item];
        }

        // Only the covered lines are replaced. The rest of a coarse old range keeps its rule and person, except on a
        // line that already has a name: a leftover there would ask about a line a person answered.
        return lines
            .filter((line) => !proposed.has(line.index) && !settled(item.label, line.at, line.index))
            .map((line) => ({
                ...item,
                fromSec: line.at,
                toSec: line.at,
                evidence: { ...item.evidence, transcriptLine: line.index },
            }));
    });
    return [...retained, ...proposed.values()];
}
