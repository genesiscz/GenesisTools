import { sha256Json } from "@genesiscz/utils/hash";
import { DEFAULT_APPLY_ABOVE, type SeatRetireMode, type WordsWitnessName } from "@genesiscz/utils/meetings/config";
import type { RoomDevice } from "@genesiscz/utils/meetings/people";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import {
    type MeetingItem,
    type MeetingRecord,
    meetingItemSchema,
    microphoneOwner,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { roomSeatNames, wholeMeetingRoomPeople } from "@genesiscz/utils/meetings/seats";
import type { DictionaryCandidate, MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { LineVoice } from "@genesiscz/utils/meetings/voice-features";
import { profiler } from "@genesiscz/utils/profile";
import type { ResolvedDictionary } from "@genesiscz/utils/transcribe/dictionary";
import { type LineEvidence, lineEvidence, presentAt, withSpokenParts } from "@genesiscz/utils/transcribe/evidence";
import type { WordCheck } from "@genesiscz/utils/transcribe/languages/word-check";
import {
    PRESENCE_TOLERANCE_SEC,
    type Presence,
    type SpeakerHint,
    sameName,
    speakerStats,
} from "@genesiscz/utils/transcribe/speakers";
import type { SummaryPoint } from "@genesiscz/utils/transcribe/summary";
import { arrivalItems } from "./arrival";

import { identifiedDepartures, matchedCallVoices } from "./departure";
import type { TaughtSpelling } from "./dictionary-suggest";
import { type TermSelection, termSelectors } from "./engine/context/TermSelection";
import { type AttributionPolicy, tiedSpeakerRows } from "./engine/evidence/AttributionPolicy";
import type { AttributionMode } from "./engine/evidence/attribution";
import { releaseAgreedFindings } from "./engine/evidence/automated";
import { inOneSpelling, labeledItems } from "./engine/evidence/label-proposals";
import { OccupancyDraft } from "./engine/evidence/OccupancyDraft";
import { ProposalReconciler, retireGoneVoices } from "./engine/evidence/ProposalReconciler";
import { supportForRecord } from "./engine/evidence/RecordingSupport";
import { assignments } from "./engine/evidence/registry";
import { type MicrophoneGroup, microphoneVoiceOf, SharedMicrophone } from "./engine/evidence/SharedMicrophone";
import { sourceDoubts } from "./engine/evidence/SourceNames";
import type { FusionSettings } from "./engine/evidence/SpeakerAgreement";
import type { UnheardSound } from "./engine/input/RecordingInputs";
import type { Hearing } from "./engine/input/RecordingObservations";
import { actionMentions } from "./engine/review/ActionMentions";
import { contradictedAnswers, refreshContradictions } from "./engine/review/ContradictedAnswers";
import type { ReviewReport } from "./engine/review/ReviewPolicy";
import { reviewPolicies } from "./engine/review/registry";
import { explainSecondClips, secondClipQuestions } from "./engine/review/SecondClip";
import { retireGoneLines, setAsideLineQuestions } from "./engine/review/StaleQuestions";
import {
    aboutVoice,
    ownedByVoice,
    refreshVoiceQuestions,
    settleLineQuestions,
    wholeVoiceQuestions,
} from "./engine/review/WholeVoiceQuestions";
import type { VoiceSearch } from "./engine/words/MeetingVoices";
import type { VoiceNames } from "./engine/words/VoiceNames";
import { indicatorLabels } from "./indicator-facts";
import { addQualityQuestions, longStretches, qualityLines, uncertainSharedCallRanges } from "./listen-quality";
import { type LocalSpeech, localSpeechLines } from "./local-speech";
import { retireLostGuesses } from "./lost-guesses";
import type { NewItem } from "./new-item";
import { leaveHolds, personStays, rosterPresence } from "./person-stays";
import {
    confirmedNames,
    DEFAULT_LISTEN_BELOW,
    DEFAULT_WORD_MIN_OCCURRENCES,
    doubtsNamedPerson,
    groupSpeakerQuestions,
    microphoneVoiceQuestion,
    type NewQuestion,
    openQuestions,
    questionFor,
    refreshSpeakerQuestions,
    wordQuestions,
} from "./questions";
import { linesOfSeveral } from "./speaker-assign";
import {
    evidenceItems,
    heardPeople,
    inSwap,
    LineSpeakers,
    micSure,
    retireContradictedSeats,
    scoresEvidence,
} from "./speaker-evidence";
import { assessIndicator } from "./speaker-indicator";
import { ATTENDANCE_CONFIDENCE } from "./speaker-labels/seat";
import type { LineLabel } from "./speaker-labels/types";
import { type CandidateTallies, lineTallies, rosterTallies, type SamePerson, scoreCandidates } from "./speaker-scores";
import {
    knownWord,
    refreshTermItems,
    restoreThresholdRetirements,
    settledTermItems,
    type TermThresholds,
} from "./suggest-terms";
import { unlabeledStretches, unlabeledView } from "./unlabeled";
import { retireByVoiceTurns } from "./voice-turn-retirement";

const prof = profiler.scope("meetings-suggest");

export const SUGGEST_RULES = ["speakers", "evidence", "terms"] as const;
export type SuggestRule = (typeof SUGGEST_RULES)[number];

export function isSuggestRule(value: string): value is SuggestRule {
    return (SUGGEST_RULES as readonly string[]).includes(value);
}

/** Confidence per rule, 0 to 1. RA is attendance (evidence); a goodbye nobody answered is only an intention. */
const CONFIDENCE = {
    attendance: ATTENDANCE_CONFIDENCE,
    join: 0.9,
    answeredLeave: 0.75,
    unansweredLeave: 0.4,
    llmBonus: 0.1,
} as const;

/** Turns the speaker hints into items. A hint without a time range (several people) gives none. */
function speakerItems(options: {
    hints: SpeakerHint[];
    selfName: string | undefined;
    selfAttendee: string | undefined;
    lastSecOf: Map<string, number>;
    /** Who named each label: a platform names the person, so attendance can tell whether they are still there. */
    originOf: Map<string, string | undefined>;
    presence: Presence[] | undefined;
    samePerson?: SamePerson;
}): NewItem[] {
    const { hints, selfName, lastSecOf } = options;
    const items: NewItem[] = [];
    // The platform may name the recording user by email; the record knows their name.
    const speakerName = (attendee: string) => (attendee === options.selfAttendee && selfName ? selfName : attendee);
    const stays = options.presence?.map((stay) => (stay.self && selfName ? { ...stay, name: selfName } : stay));
    const samePerson = options.samePerson;
    const scored = (range: {
        label: string;
        speaker?: string;
        confidence: number;
        rules: string[];
        tallies: CandidateTallies;
    }) => scoresEvidence(scoreCandidates({ ...range, tallies: range.tallies.tallies, samePerson }));

    for (const hint of hints) {
        if (hint.kind === "absent-speaker") {
            for (const range of hint.ranges) {
                const present = range.present?.map(speakerName);
                items.push({
                    kind: "speaker-range",
                    status: "suggested",
                    label: hint.label,
                    fromSec: range.fromSec,
                    toSec: range.toSec,
                    // One person in the call: the voice is that person (the same item as a sole-attendee hint).
                    ...(range.present?.length === 1
                        ? { speaker: speakerName(range.present[0]!) }
                        : range.present
                          ? { candidates: range.present }
                          : {}),
                    confidence: CONFIDENCE.attendance,
                    rules: [MeetingRule.Attendance],
                    evidence: {
                        lines: range.lines,
                        reason: `${hint.label} was not in the call`,
                        ...(present?.length === 1 ? { reviewOnly: true, listen: true } : {}),
                        ...scored({
                            label: hint.label,
                            ...(present?.length === 1 ? { speaker: present[0] } : {}),
                            confidence: CONFIDENCE.attendance,
                            rules: [MeetingRule.Attendance],
                            tallies: rosterTallies({
                                fromSec: range.fromSec,
                                toSec: range.toSec,
                                present,
                                selfName,
                                samePerson,
                            }),
                        }),
                    },
                });
            }
        } else if (hint.kind === "sole-attendee") {
            const speaker = speakerName(hint.person);

            for (const range of hint.ranges) {
                items.push({
                    kind: "speaker-range",
                    status: "suggested",
                    label: hint.label,
                    fromSec: range.fromSec,
                    toSec: range.toSec,
                    speaker,
                    confidence: CONFIDENCE.attendance,
                    rules: [MeetingRule.Attendance],
                    evidence: {
                        lines: range.lines,
                        reason: `only ${hint.person} was in the call`,
                        reviewOnly: true,
                        listen: true,
                        ...scored({
                            label: hint.label,
                            speaker,
                            confidence: CONFIDENCE.attendance,
                            rules: [MeetingRule.Attendance],
                            tallies: rosterTallies({
                                fromSec: range.fromSec,
                                toSec: range.toSec,
                                present: [speaker],
                                selfName,
                                samePerson,
                            }),
                        }),
                    },
                });
            }
        } else if (hint.kind === "leave-then-continues") {
            if (selfName && sameName(hint.label, selfName)) {
                continue;
            }
            hint.leaves.forEach((leave, index) => {
                const until = hint.leaves[index + 1]?.atSec ?? lastSecOf.get(hint.label) ?? leave.continuesAtSec;
                const answered = Boolean(leave.confirmedBy || leave.echoOf);
                const base = answered ? CONFIDENCE.answeredLeave : CONFIDENCE.unansweredLeave;
                // A platform names the label after the person: while attendance shows them in the call through
                // the range, their goodbye was only an intention and the lines after it are still theirs.
                const stillThere =
                    options.originOf.get(hint.label) === "platform" &&
                    options.presence?.some(
                        (stay) =>
                            sameName(stay.name, hint.label) &&
                            stay.fromSec <= leave.continuesAtSec &&
                            stay.toSec >= until - PRESENCE_TOLERANCE_SEC
                    );

                if (stillThere) {
                    return;
                }

                const confidence = Math.min(1, base + (hint.strength === "strong" ? CONFIDENCE.llmBonus : 0));
                const rules = [
                    MeetingRule.LeavePhrase,
                    MeetingRule.ContinuesAfterLeave,
                    ...(leave.confirmedBy ? [MeetingRule.FarewellAnswered] : []),
                    ...(leave.echoOf ? [MeetingRule.EchoedFarewell] : []),
                ];
                items.push({
                    kind: "speaker-range",
                    status: "suggested",
                    label: hint.label,
                    fromSec: leave.continuesAtSec,
                    toSec: until,
                    confidence,
                    rules,
                    evidence: {
                        leaveAt: leave.atSec,
                        said: leave.text,
                        // Nobody answered the goodbye: maybe only an intention, so it is kept but never asked by ear.
                        ...(answered ? {} : { intention: true }),
                        ...(leave.confirmedBy ? { answeredBy: leave.confirmedBy } : {}),
                        ...(leave.echoOf ? { notThisPerson: leave.echoOf.label } : {}),
                        ...scored({
                            label: hint.label,
                            confidence,
                            rules,
                            tallies: rosterTallies({
                                fromSec: leave.continuesAtSec,
                                toSec: until,
                                presence: stays,
                                selfName,
                                samePerson,
                            }),
                        }),
                    },
                });
            });
        } else if (hint.kind === "split-voice" && hint.join) {
            items.push({
                kind: "join",
                status: "suggested",
                atSec: hint.join.atSec,
                speaker: hint.neighbour,
                joined: hint.join.joined,
                confidence: CONFIDENCE.join,
                rules: ["split-word", "lone-label"],
                evidence: {
                    label: hint.label,
                    left: hint.join.left,
                    right: hint.join.right,
                    ...(hint.join.line !== undefined ? { transcriptLine: hint.join.line } : {}),
                },
            });
        }
    }

    return items;
}

export { itemKey } from "./engine/evidence/ProposalReconciler";

/**
 * A speaker range a rule made without typed candidate scores (an arrival, a shared microphone or call, a cluster),
 * scored from its own lines as every other speaker range is. A range with scores, or with no line, stays as it is.
 */
function lineScored(
    item: NewItem,
    options: { lines: LineEvidence[]; speakers: LineSpeakers; selfName: string | undefined; samePerson?: SamePerson }
): NewItem {
    if (item.kind !== "speaker-range" || item.evidence?.candidateScores !== undefined) {
        return item;
    }

    const own = options.lines.filter(
        (line) => line.label === item.label && line.startSec >= item.fromSec && line.startSec <= item.toSec
    );

    if (own.length === 0) {
        return item;
    }

    const selfName = options.selfName;
    const candidates = item.candidates;
    const scores = scoreCandidates({
        tallies: lineTallies({
            lines: own,
            eligibility: options.speakers.eligibility,
            selfName: selfName ?? "",
            nearby: [],
            micHolds: (line) => selfName !== undefined && micSure(line),
            samePerson: options.samePerson,
        }).tallies.filter((tally) => tally.name !== ""),
        lines: own.length,
        label: item.label,
        speaker: item.speaker,
        confidence: item.confidence ?? 0,
        rules: item.rules,
        samePerson: options.samePerson,
    }).filter((score) => !candidates || candidates.some((name) => sameName(name, score.speaker)));
    return scores.length > 0 ? { ...item, evidence: { ...item.evidence, candidateScores: scores } } : item;
}

/**
 * New suggestions for a meeting from its source transcript. An item the record already holds (in any status) is not
 * suggested again, so a rejected one stays rejected.
 */
export interface SuggestInputs {
    reviewPolicy?: (typeof reviewPolicies.ids)[number];
    attributionMode?: AttributionMode;
    devices?: readonly RoomDevice[];
    localSpeech?: LocalSpeech[];
    record: MeetingRecord;
    meeting: SourceMeeting;
    rules: SuggestRule[];
    dictionary: ResolvedDictionary;
    sourceWords: DictionaryCandidate[];
    /** The fixes the project's ledger teaches that this transcript says (`taughtSpellings`). */
    taught?: TaughtSpelling[];
    presence?: Presence[];
    evidence?: MeetingEvidence | null;
    /** Measurements shared with the sampled questions of the same run, on the source labels. */
    measuredLines?: LineEvidence[];
    hearings?: readonly Hearing[];
    /** Lines whose channel only the sound chose. A guess may read them, and nothing else. */
    energyHearings?: readonly Hearing[];
    /** The voices of the microphone against the owner's samples. Without them a microphone line is the owner's. */
    microphoneGroups?: readonly MicrophoneGroup[];
    /** Optional candidates only. Never feed an alternate channel to a learning or occupancy rule. */
    channelAlternatives?: ReadonlyMap<number, Hearing>;
    /** Each voice of the recording named by its sound and by the words. One question decides a whole voice. */
    voiceNames?: VoiceNames;
    /** What the naming of `voiceNames` compared and found. */
    voiceSearch?: VoiceSearch;
    /** The witness that read the words for `voiceNames`, and the logged model calls it made. */
    wordsWitness?: { witness: WordsWitnessName; calls: readonly string[] };
    /** The sound of the recording that this run could not hear. */
    unheard?: readonly UnheardSound[];
    /** The microphone channel's share of the audio energy over a time range (R2.1), when the audio is at hand. */
    energyMicShare?: (fromSec: number, toSec: number) => number | undefined;
    voice?: LineVoice[];
    labels?: LineLabel[];
    applyAbove?: number;
    /** How findings that agree on a line's speaker combine (`speakerLabels.fusion`). */
    fusion?: Partial<FusionSettings>;
    /** When a seat name the calibrated audio no longer supports is set aside (`speakerLabels.seat.retire`). */
    seatRetire?: SeatRetireMode;
    /** In a stored suggestion run, update roster stays with the voice evidence from this same pass. */
    leaveSilenceMinutes?: number;
    /** Items under this confidence become questions to answer by ear, when they matter (default 0.6). */
    listenBelow?: number;
    /** The summary's action items and decisions: a range that cites one matters more. */
    points?: SummaryPoint[];
    /**
     * At most this many questions, speakers and terms together (`global.suggest.questionCap`). A question about a whole
     * voice counts only the open ones of its own kind, so a meeting can hold more than this (ADR 0131).
     */
    questionBudget?: number;
    /** A word form heard this often is a question of the group `words`, outside the budget (`global.suggest.words`). */
    wordQuestions?: { minOccurrences: number };
    /** No question under this priority (`playback.listen.minPriority`). */
    minPriority?: number;
    termThresholds?: TermThresholds;
    /** Tells ordinary words from unknown ones for the term rules; without it they skip every Czech word. */
    wordCheck?: WordCheck;
    /** How a quote names its source (`languages.<global.language>.render`). */
    sourceLabels?: { readAloudLabel: string; lineLabel: string };
    /** `global.suggest.restatedIdentifiers` (default `skip`). */
    restatedIdentifiers?: "skip" | "mark";
    /** What the documents propose, already read (`TermSources.documentTerms`). */
    documentTerms?: readonly NewItem[];
    /** One person under two names (the people directory): a speaker range scores them as one candidate. */
    samePerson?: SamePerson;
    /** The people book's merges: two names one merge joins are one candidate of a line (`onePersonNames`). */
    peopleMerges?: readonly PeopleMerge[];
    now: string;
    quality?: { longStretchWords: number; features?: LineVoice[] };
    retireTerms?: boolean;
}

function buildSuggestions(
    options: SuggestInputs,
    assignment: AttributionPolicy,
    reserved: MeetingItem[],
    terms: TermSelection
): SuggestChanges["review"] {
    const { record } = options;
    // A label item says the label tracks no one person in its stretch: the speaker rules see those lines unlabeled.
    const indicated: NewItem[] = options.rules.some((rule) => rule === "speakers" || rule === "evidence")
        ? indicatorLabels({
              meeting: options.meeting,
              evidence: options.evidence ?? null,
              presence: options.presence,
          }).flatMap((label): NewItem[] =>
              label.fromSec === undefined || label.toSec === undefined
                  ? []
                  : [
                        {
                            kind: "label",
                            label: label.label,
                            fromSec: label.fromSec,
                            toSec: label.toSec,
                            meaningless: true,
                            status: "suggested",
                            confidence: 0.8,
                            rules: [MeetingRule.PlatformPrehistory],
                            evidence: {
                                reason: "platform label speaks before its first own indicator or join",
                                ...label,
                            },
                        },
                    ]
          )
        : [];
    // A stretch a person rejected (or any decision already made on it) is never manufactured again for this run.
    const ties = assignment.addressParts ? tiedSpeakerRows(options.meeting.transcript) : undefined;
    releaseAgreedFindings(record.items);
    const proposals = new ProposalReconciler({ existing: record.items, now: options.now, ties, reserved });
    const prehistory = indicated.filter((item) => !proposals.has(item));
    const unlabeled = unlabeledView(
        options.meeting,
        unlabeledStretches([
            ...record.items,
            ...prehistory.map((item, index) =>
                meetingItemSchema.parse({
                    ...item,
                    id: `i${record.items.length + index + 1000000}`,
                    suggestedAt: options.now,
                })
            ),
        ])
    );
    const meeting = unlabeled.meeting;
    const found: NewItem[] = [...prehistory];

    if (options.localSpeech?.length) {
        using _local = prof.section("evidence.local-speech");
        found.push(
            ...localSpeechLines({
                transcript: meeting.transcript,
                start: meeting.start,
                calls: options.localSpeech,
            }).map(
                (line): NewItem => ({
                    kind: "removal",
                    fromSec: line.fromSec,
                    toSec: line.fromSec,
                    heard: line.text,
                    status: "suggested",
                    confidence: 0.9,
                    rules: [MeetingRule.LocalSpeech],
                    evidence: { reason: "local speech output", transcriptLine: line.index },
                })
            )
        );
    }

    const selfNameForDeparture = record.participants.find((person) => person.self)?.name ?? options.evidence?.selfName;
    const evidence = options.evidence;
    const sourceLines =
        options.measuredLines ??
        prof.measure("rules.line-evidence", () =>
            lineEvidence(
                options.meeting.transcript,
                evidence ?? { segments: [], speaking: [] },
                options.presence,
                options.energyMicShare
            )
        );

    const departureLines =
        meeting === options.meeting
            ? sourceLines
            : sourceLines.map((line) => ({
                  ...line,
                  label: meeting.transcript[line.index]!.speaker,
              }));
    const needsSpeakers = options.rules.includes("speakers");
    const originalPresence = options.presence;
    const initialStats =
        needsSpeakers || (selfNameForDeparture && departureLines.length)
            ? prof.measure("rules.speaker-stats", () =>
                  speakerStats(meeting.transcript, {
                      participants: meeting.speakers,
                      presence: options.presence,
                  })
              )
            : undefined;
    const durationSec = departureLines.reduce((end, line) => Math.max(end, line.endSec), 0);
    const deriveStays = options.leaveSilenceMinutes !== undefined && selfNameForDeparture && durationSec > 0;
    const roster = deriveStays ? rosterPresence(record, durationSec, { rederiveLeaves: true }) : [];
    const matchedVoices = matchedCallVoices(record, departureLines, options.labels);
    const sureVoices = matchedCallVoices(record, departureLines, options.labels, { sure: true });
    const departures =
        selfNameForDeparture && initialStats && departureLines.length
            ? identifiedDepartures({
                  hearings: assignment.activity && deriveStays ? options.hearings : undefined,
                  devices: options.devices,
                  record,
                  hints: initialStats.hints,
                  lines: departureLines.map((line) => (line.speakingUnknown ? { ...line, speaking: {} } : line)),
                  selfName: selfNameForDeparture,
                  presence: roster.length ? roster : options.presence,
                  speaking: evidence?.speaking,
                  matchedVoices,
                  roomPeople: wholeMeetingRoomPeople(record.seats),
                  ignoredIndicator: assessIndicator({
                      lines: departureLines,
                      selfName: selfNameForDeparture,
                      roomPeople: wholeMeetingRoomPeople(record.seats),
                  }).ignored,
              }).filter((event) =>
                  leaveHolds(event, {
                      record,
                      lines: departureLines,
                      speaking: evidence?.speaking,
                      matchedVoices,
                      sureVoices,
                  })
              )
            : [];
    if (deriveStays) {
        const derived = personStays({
            record,
            durationSec,
            lines: departureLines,
            departures,
            speaking: evidence?.speaking,
            matchedVoices,
            sureVoices,
            silenceMinutes: options.leaveSilenceMinutes,
            callSilent: record.evidence?.channels?.callSilent,
        });
        for (const [index, person] of record.participants.entries()) {
            const stays = derived[index]?.stays;
            if (stays?.length) {
                person.stays = stays;
            }
        }
    }
    if (options.rules.includes("speakers") || options.rules.includes("evidence")) {
        for (const departure of departures) {
            if (departure.reason === "recorded-farewell" || departure.reason === "label-ended") {
                continue;
            }
            const line = departureLines.find((line) =>
                departure.lineIndex === undefined
                    ? line.startSec === departure.atSec
                    : line.index === departure.lineIndex
            );
            if (line) {
                found.push({
                    kind: "speaker-range",
                    status: "suggested",
                    label: line.label,
                    fromSec: line.startSec,
                    toSec: line.startSec,
                    speaker: departure.name,
                    confidence: departure.confidence ?? 0.75,
                    rules: [MeetingRule.LeavePhrase],
                    evidence: {
                        departure,
                        reason: `${departure.name} says goodbye here; identity from ${departure.reason}`,
                        ...(departure.reason === "sole-remote" ? { reviewOnly: true, listen: true } : {}),
                    },
                });
            }
        }
    }
    const departurePresence = options.presence ?? roster;
    if (departurePresence.length && departures.length > 0) {
        options = {
            ...options,
            presence: departurePresence.map((stay) => {
                const departure = departures.find(
                    (event) =>
                        sameName(event.name, stay.name) && event.atSec >= stay.fromSec && event.atSec < stay.toSec
                );
                // The sign-off itself supplies the boundary. Include that utterance in the scoring snapshot.
                const farewell =
                    departure &&
                    departureLines.find(
                        (row) =>
                            row.startSec === departure.atSec &&
                            (departure.lineIndex === undefined || row.index === departure.lineIndex)
                    );
                return departure ? { ...stay, toSec: Math.min(stay.toSec, farewell?.endSec ?? departure.atSec) } : stay;
            }),
        };
    }
    const speakers = new LineSpeakers({
        microphone:
            options.hearings && options.microphoneGroups && selfNameForDeparture
                ? SharedMicrophone.of({
                      record,
                      hearings: options.hearings,
                      energyHearings: options.energyHearings,
                      groups: options.microphoneGroups,
                      transcript: sourceLines,
                      selfName: selfNameForDeparture,
                      merges: options.peopleMerges,
                  })
                : undefined,
        hearings: assignment.activity ? options.hearings : undefined,
        devices: options.devices,
        merges: options.peopleMerges,
        lines: sourceLines,
        record,
        meeting: options.meeting,
        selfName: selfNameForDeparture,
        presence: options.presence,
        heard: heardPeople(options.labels ?? []),
    });
    // A voice can bring a name in another spelling than the line's choices hold.
    const labels = options.labels?.map((label) => inOneSpelling(label, (name) => speakers.personName(name)));
    const activity =
        assignment.activity && options.hearings
            ? new assignment.activity({
                  record,
                  speakers,
                  hearings: options.hearings,
                  alternatives: options.channelAlternatives,
              })
            : undefined;
    if (needsSpeakers && initialStats) {
        using _speakers = prof.section("rule.speakers");
        const stats =
            options.presence === originalPresence
                ? initialStats
                : speakerStats(meeting.transcript, {
                      participants: meeting.speakers,
                      presence: options.presence,
                  });
        const lastSecOf = new Map(stats.speakers.map((stat) => [stat.label, stat.lastSec ?? 0]));
        const selfName = record.participants.find((person) => person.self)?.name;
        const safeHints = stats.hints.flatMap((hint): SpeakerHint[] => {
            if (hint.kind !== "leave-then-continues") {
                return [hint];
            }
            const leaves = hint.leaves.filter((leave) =>
                departures.some((departure) => departure.atSec === leave.atSec && departure.label === hint.label)
            );
            return leaves.length > 0 ? [{ ...hint, leaves }] : [];
        });
        const selfAttendee = options.presence?.find((stay) => stay.self)?.name;
        found.push(
            ...speakerItems({
                hints: safeHints,
                selfName,
                selfAttendee,
                lastSecOf,
                originOf: new Map(stats.speakers.map((stat) => [stat.label, stat.origin])),
                presence: options.presence,
                samePerson: options.samePerson,
            })
        );
    }

    let lineFindings: ReturnType<typeof evidenceItems>["findings"] | undefined;

    if (options.rules.includes("evidence") && options.evidence) {
        using _evidence = prof.section("rule.evidence");
        // Departures can shorten attendance. Only the present names depend on that change.
        const presence = options.presence;
        const lines =
            presence && presence !== originalPresence
                ? departureLines.map((line) => ({ ...line, present: presentAt(presence, line.startSec) }))
                : departureLines;
        const channel = evidenceItems({
            meeting,
            evidence: options.evidence,
            lines,
            presence: options.presence,
            energyMicShare: options.energyMicShare,
            items: record.items,
            record,
            voiceMatches: record.evidence?.voice?.lines,
            activity,
            speakers,
            samePerson: options.samePerson,
            ties,
        });
        lineFindings = channel.findings;

        // A shared device's range may name the room person whose anchored voice cluster holds every line of it: the
        // one exception to candidate-only shared-device ranges. It stays a proposal at 0.7 with its candidates, to
        // listen, since a cluster's confidence measures separation, not identity. Never over conflicting channels.
        const clusterOf = new Map<number, NonNullable<LineVoice["cluster"]>>();

        for (const value of options.voice ?? []) {
            if (value.cluster && !clusterOf.has(value.index)) {
                clusterOf.set(value.index, value.cluster);
            }
        }

        if (clusterOf.size > 0) {
            const linesOf = new Map<string, Array<{ index: number; startSec: number }>>();
            meeting.transcript.forEach((entry, index) => {
                if (entry.startSec !== undefined) {
                    const group = linesOf.get(entry.speaker) ?? [];
                    group.push({ index, startSec: entry.startSec });
                    linesOf.set(entry.speaker, group);
                }
            });

            for (const item of channel.items) {
                if (
                    item.kind !== "speaker-range" ||
                    !item.candidates?.length ||
                    item.evidence?.channelConflict === true ||
                    (typeof item.evidence?.echoLines === "number" && item.evidence.echoLines > 0)
                ) {
                    continue;
                }
                const labelLines = [...linesOf].flatMap(([label, group]) => (sameName(label, item.label) ? group : []));
                const indices = labelLines.flatMap((entry) =>
                    entry.startSec >= item.fromSec && entry.startSec <= item.toSec ? [entry.index] : []
                );
                const clusters = indices.map((index) => clusterOf.get(index));
                const first = clusters[0];
                const cluster =
                    first?.speaker &&
                    clusters.every(
                        (value) => value !== undefined && value.speaker === first.speaker && value.confidence >= 0.8
                    )
                        ? first
                        : undefined;
                if (
                    cluster?.speaker &&
                    cluster.confidence >= 0.8 &&
                    item.candidates.some((name) => sameName(name, cluster.speaker!))
                ) {
                    item.speaker = cluster.speaker;
                    item.confidence = 0.7;
                    item.evidence = {
                        ...item.evidence,
                        listen: true,
                        note: "anchored voice feature cluster; confidence is a separation heuristic",
                    };
                }
            }
        }
        const arrivals = arrivalItems({
            entries: meeting.transcript,
            lines,
            presence: options.presence,
            speakingReadings: options.evidence.speaking,
        });
        // A greeting inside a swapped stretch is under a swapped label: R20 already names its speaker.
        const ruled = [
            ...channel.items,
            ...arrivals.filter((item) => !inSwap(channel.swaps, item.label, item.fromSec)),
            ...uncertainSharedCallRanges({
                record,
                lines,
                speakers,
            }),
        ];
        found.push(
            ...ruled.map((item) =>
                lineScored(item, {
                    lines: departureLines,
                    speakers,
                    selfName: selfNameForDeparture,
                    samePerson: options.samePerson,
                })
            )
        );
    }

    found.splice(0, found.length, ...found.map(unlabeled.restore));

    if (labels && (options.rules.includes("speakers") || options.rules.includes("evidence"))) {
        retireContradictedSeats({
            record,
            lines: sourceLines,
            applyAbove: options.applyAbove,
            mode: options.seatRetire,
        });
    }

    if (labels?.length && (options.rules.includes("speakers") || options.rules.includes("evidence"))) {
        const eligible = labels.filter((label) => {
            const choices = speakers.eligibility.get(label.index)?.choices;
            return (
                !choices ||
                !label.person ||
                choices.some((name) => sameName(name, label.person!)) ||
                speakers.takesVoiceName(label.index, label.person, label.witnesses)
            );
        });
        const lost = options.unheard ?? [];
        const lostSound = (index: number) => {
            const side = speakers.eligibility.get(index)?.channel.side;
            const entry = options.meeting.transcript[index];
            const endSec = entry?.endSec ?? entry?.startSec ?? 0;
            return lost.some(
                (one) =>
                    (!one.side || !side || one.side === side) && (one.fromSec === undefined || endSec > one.fromSec)
            );
        };
        found.splice(
            0,
            found.length,
            ...labeledItems({
                lostSound,
                agreement: assignment.agreement,
                labels: eligible,
                found,
                record,
                meeting: options.meeting,
                applyAbove: options.applyAbove,
                fusion: options.fusion,
                samePerson: options.samePerson,
                nameOf: (name) => speakers.personName(name),
                sourceDoubts:
                    options.voiceNames &&
                    sourceDoubts({
                        record,
                        lines: sourceLines,
                        people: [...record.participants, ...options.meeting.participants].map((person) => person.name),
                        labels: eligible,
                        same: (name, other) => speakers.isPerson(name, other),
                        voices: options.voiceNames,
                        microphone: options.microphoneGroups ?? [],
                        sideOf: (index) => speakers.eligibility.get(index)?.channel.side,
                        applyAbove: options.applyAbove ?? DEFAULT_APPLY_ABOVE,
                    }),
            })
        );
    }

    if (options.rules.includes("terms")) {
        using _terms = prof.section("rule.terms");
        const proposed = terms.propose(options);

        // Without a word check a run makes fewer items, so it says nothing about the older ones.
        if (options.retireTerms && options.wordCheck) {
            refreshTermItems({
                items: record.items,
                proposed,
                sourceWords: options.sourceWords.length > 0,
                now: options.now,
            });
        }

        found.push(...proposed);
    }

    // Recheck, combine and address proposals before the review policy chooses its targets.
    const attribution = {
        activity,
        ties,
        speakers,
        findings: lineFindings,
        heard: options.hearings && new Map(options.hearings.map((row) => [row.index, row])),
        support: options.hearings && supportForRecord({ record, lines: sourceLines, heard: options.hearings }),
        labels: labels && new Map(labels.map((label) => [label.index, label])),
    };
    const applyAbove = options.applyAbove ?? DEFAULT_APPLY_ABOVE;
    proposals.reconcile(found, assignment, attribution, {
        recheck: options.rules.some((rule) => rule !== "terms"),
        applyAbove,
        fusion: options.fusion,
    });
    const { taken } = proposals;
    // The sides that this run heard, or every line when an older labeler compared the lines by themselves.
    const byLine = !options.hearings?.length && labels?.some((label) => label.labeler === "voice");
    retireLostGuesses(taken, (line) => byLine || attribution.heard?.has(line) === true);
    if (options.voiceNames?.voices.size) {
        // A side with an unheard recording was heard only in part, and a voice of it can be in the rest.
        const lost = options.unheard ?? [];
        const sides = new Set(
            lost.some(({ side }) => !side)
                ? []
                : options.hearings?.map(({ side }) => side).filter((side) => !lost.some((one) => one.side === side))
        );
        retireGoneVoices(taken, { voices: options.voiceNames.voices, sides });
    }

    // Only the unsure items that matter become questions for `tools meetings listen`, clustered and ranked.
    const policy = reviewPolicies.create(options.reviewPolicy ?? "ordinary");
    const longWords = policy.material && options.rules.includes("evidence") && options.quality?.longStretchWords;
    const stretchTargets = longWords
        ? new Set(
              longStretches(
                  qualityLines({ ...record, items: taken }, options.meeting.transcript),
                  Math.max(0.7, applyAbove),
                  longWords
              ).flatMap((part) => part.flatMap((line) => line.item ?? []))
          )
        : undefined;
    // A clip of a line plays its words, not the pause until the next line.
    const spokenTranscript = withSpokenParts(
        options.meeting.transcript,
        options.evidence?.segments ?? [],
        options.evidence?.coverage?.channels
    );
    const context = {
        stretchTargets,
        materialReview: policy.material,
        actionMentions: policy.material ? actionMentions(options.meeting.transcript, options.points ?? []) : undefined,
        voiceNames: options.voiceNames,
        ...(policy.material && attribution.heard?.size ? { recording: { record, heard: attribution.heard } } : {}),
        listenBelow: options.listenBelow ?? DEFAULT_LISTEN_BELOW,
        speakers,
        presence: options.presence,
        owner: microphoneOwner(record),
        transcript: spokenTranscript,
        candidates: [
            ...options.meeting.participants.map((person) => person.name),
            ...(options.evidence?.selfName ? [options.evidence.selfName] : []),
            ...record.participants.map((person) => person.name),
            ...roomSeatNames(record.seats),
            ...(record.seats?.remote.map((seat) => seat.name) ?? []),
            ...(options.evidence?.speaking.flatMap((reading) => [...reading.speaking, ...(reading.muted ?? [])]) ?? []),
            ...(record.attendance?.people.map((person) => person.name) ?? []),
            ...Object.values(record.speakers.labels),
        ].filter((name) => !speakers.isRoomDevice(name)),
        points: options.points ?? [],
        severalLines: linesOfSeveral(record.speakers.assignments, options.meeting.transcript),
    };
    if (options.rules.some((rule) => rule !== "terms")) {
        retireGoneLines(taken, spokenTranscript);

        if (policy.material) {
            setAsideLineQuestions(record);
        }

        refreshSpeakerQuestions(record.items, context);
        refreshVoiceQuestions(taken, context);
        explainSecondClips(taken, context);
        settleLineQuestions(record.items, context, taken);
    }
    // Without the recording's voices nothing can contradict an answer, and nothing closes a question about one.
    const contradictions =
        options.hearings?.length && options.rules.some((rule) => rule !== "terms")
            ? {
                  record,
                  transcript: options.meeting.transcript,
                  hearings: options.hearings,
                  voices: options.voiceNames,
                  merges: options.peopleMerges ?? [],
              }
            : undefined;
    if (contradictions) {
        refreshContradictions(taken, contradictions);
    }

    // A previous presentation hint must not survive a run that does not compute it again.
    for (const item of taken) {
        if (
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            !item.decision &&
            item.evidence?.repeatedLabel
        ) {
            delete item.evidence.repeatedLabel;
        }
    }
    const askedItems = policy.asked({ previous: record.items, taken, context, record });
    // A line with a confirmed name is asked again only when the voice says that this person is not the speaker.
    const nameOf = confirmedNames(record.items);
    const unnamed = taken.filter(
        (item) =>
            !microphoneVoiceOf(item) &&
            (item.kind !== "speaker-range" || doubtsNamedPerson(item) || nameOf(item) === undefined)
    );
    const voiceQuestions = groupSpeakerQuestions(unnamed, askedItems, context);
    const candidates = unnamed
        .filter(
            (item) =>
                !askedItems.has(item.id) &&
                !ownedByVoice(item, context) &&
                item.evidence?.reviewOnly !== true &&
                item.evidence?.strangerStretch === undefined &&
                item.evidence?.exclusionStretch === undefined
        )
        .flatMap((item) => {
            // A disagreement about identity needs an answer even on a short line or against the attendance list.
            const conflict = item.evidence?.labelConflict === true;
            const question = questionFor(
                item,
                conflict ? { ...context, transcript: [], presence: undefined } : context
            );
            return question
                ? [{ ...question, evidence: { ...question.evidence, ...(conflict ? { labelConflict: true } : {}) } }]
                : [];
        });

    // Keep the same evidence identity on unasked ranges, so a later answer can improve the whole compatible group.
    for (const item of taken) {
        if (
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            item.evidence?.signature &&
            speakers.linesFor(item).some((line) => speakers.unknownCall(line.index))
        ) {
            delete item.evidence.signature;
        }
    }
    const signatureQuestions = taken
        .filter(
            (item) =>
                !microphoneVoiceOf(item) &&
                item.evidence?.reviewOnly !== true &&
                item.evidence?.strangerStretch === undefined &&
                item.evidence?.exclusionStretch === undefined
        )
        .flatMap((item) => questionFor(item, { ...context, listenBelow: Math.max(0.7, context.listenBelow) }) ?? []);
    for (const question of signatureQuestions) {
        if (question.about !== "speaker" || !question.signature) {
            continue;
        }
        for (const target of taken) {
            if (target.kind === "speaker-range" && question.decides.includes(target.id)) {
                target.evidence = { ...target.evidence, signature: question.signature, choices: question.choices };
            }
        }
    }

    // One budget for speakers and terms together, for the meeting and not per run: a question still open counts, so a
    // second suggest asks nothing new until some are answered (MC4: a second run added 11, 23 open of a cap of 12).
    const cap = options.questionBudget ?? Number.POSITIVE_INFINITY;
    const open = openQuestions(record).filter((question) => (question.group ?? "rules") === "rules");
    // `ask` adds the question at once, so the places are checked before it. A question without a place comes in a
    // later run, when some of the open ones are answered.
    const askWithin = (places: number, questions: readonly NewQuestion[]) => {
        let asked = 0;

        for (const question of questions) {
            if (asked < places && proposals.ask(question)) {
                asked++;
            }
        }

        return asked;
    };
    // A question about a whole voice decides the most lines. Only questions of its own kind take its place: a meeting
    // with a dozen open questions about single lines and words never asked about a voice of an hour.
    const askedVoices = askWithin(cap - open.filter(aboutVoice).length, [
        ...wholeVoiceQuestions(taken, context),
        ...secondClipQuestions(taken, context),
    ]);
    let budget = Math.max(0, cap - open.length - askedVoices);
    if (contradictions) {
        budget -= askWithin(budget, contradictedAnswers(taken, contradictions));
    }

    const review = policy.schedule({
        voiceQuestions,
        candidates,
        context,
        taken,
        budget,
        minPriority: options.minPriority,
        words: () =>
            options.rules.includes("terms")
                ? wordQuestions(taken, context, options.wordQuestions?.minOccurrences ?? DEFAULT_WORD_MIN_OCCURRENCES)
                : [],
        ask: (question, focus) => proposals.ask(question, focus),
    });
    const atMicrophone = microphoneVoiceQuestion(taken, context);
    if (atMicrophone) {
        proposals.ask(atMicrophone);
    }
    proposals.finish();
    if (!policy.material && options.quality && options.rules.includes("evidence")) {
        addQualityQuestions({
            record,
            entries: options.meeting.transcript,
            speakers,
            below: Math.max(0.7, options.applyAbove ?? DEFAULT_APPLY_ABOVE),
            channel: record.evidence?.channels?.layout === "right-mic" ? 0 : 1,
            now: options.now,
            ...options.quality,
        });
    }
    return review;
}

type StayEdit = {
    name: string;
    before: MeetingRecord["participants"][number]["stays"];
    after: MeetingRecord["participants"][number]["stays"];
};

/** What a plan rests on of a record, without its guesses. A plan is written only while the record still has this key. */
export function suggestionInputKey(record: MeetingRecord): string {
    // Attendance lookup also records diagnostic history. It does not change the evidence in this plan.
    const { history: _history, ...inputs } = record;
    return sha256Json(inputs);
}

export interface SuggestChanges {
    review?: ReviewReport;
    meeting: string;
    expected: string;
    fresh: MeetingItem[];
    updated: Array<{ id: string; before: MeetingItem; after: MeetingItem }>;
    stays: StayEdit[];
}

export function planSuggestions(
    inputs: SuggestInputs,
    assignment = assignments.create(inputs.attributionMode ?? "legacy"),
    terms = termSelectors.create("legacy")
): SuggestChanges {
    const source = inputs.record;
    // Only these two collections have writers in the rules. Large saved evidence stays shared and read-only.
    const draft = {
        ...source,
        items: structuredClone(source.items),
        participants: structuredClone(source.participants),
    };
    if (inputs.retireTerms && inputs.rules.includes("terms") && inputs.termThresholds) {
        const reasons = settledTermItems({
            record: draft,
            dictionary: inputs.dictionary,
            known: knownWord(inputs.wordCheck),
            minOccurrences: inputs.wordQuestions?.minOccurrences ?? DEFAULT_WORD_MIN_OCCURRENCES,
            unknownCandidate: inputs.termThresholds.unknownCandidate,
        });
        for (const item of draft.items) {
            const reason = reasons.get(item.id);
            if (reason) {
                item.status = "rejected";
                item.decidedAt = inputs.now;
                item.evidence = { ...item.evidence, retired: reason };
            }
        }

        restoreThresholdRetirements({
            record: draft,
            dictionary: inputs.dictionary,
            unknownCandidate: inputs.termThresholds.unknownCandidate,
        });
    }
    const occupancy =
        assignment.addressParts && inputs.rules.includes("speakers") && inputs.rules.includes("evidence")
            ? new OccupancyDraft(draft)
            : undefined;
    const review = buildSuggestions({ ...inputs, record: draft }, assignment, source.items, terms);
    occupancy?.finish();
    retireByVoiceTurns(draft, { now: inputs.now, transcript: inputs.meeting.transcript });
    return {
        ...(review ? { review } : {}),
        meeting: source.id,
        expected: suggestionInputKey(source),
        ...suggestionItemChanges(source, draft),
        stays: source.participants.flatMap((person, i) => {
            const after = draft.participants[i]!.stays;
            return Bun.deepEquals(person.stays, after)
                ? []
                : [{ name: person.name, before: structuredClone(person.stays), after }];
        }),
    };
}

/** Freeze the item part of an append-only draft, including holds applied after blind review. */
export function suggestionItemChanges(source: MeetingRecord, draft: MeetingRecord) {
    return {
        fresh: draft.items.slice(source.items.length),
        updated: source.items.flatMap((before, i) => {
            const after = draft.items[i]!;
            return Bun.deepEquals(before, after) ? [] : [{ id: before.id, before: structuredClone(before), after }];
        }),
    };
}

/**
 * The record changed between the snapshot a plan read and the write under the record's lock: an answer, an Undo or
 * another pass landed meanwhile. Nothing was written; plan again from the record as it is now.
 */
export class StaleSuggestionError extends Error {
    constructor(readonly meeting: string) {
        super("Meeting changed since suggestion planning. Run suggest again.");
        this.name = "StaleSuggestionError";
    }
}

/** A plan that changes nothing: no new item, no changed item and no changed stay. */
export function suggestionChangesEmpty(changes: SuggestChanges): boolean {
    return changes.fresh.length === 0 && changes.updated.length === 0 && changes.stays.length === 0;
}

/**
 * Check every precondition before the first write, including IDs allocated for question targets. The record must be
 * the one the plan read (its hash without the history), or this throws `StaleSuggestionError` and changes nothing.
 */
export function applySuggestionChanges(current: MeetingRecord, changes: SuggestChanges): void {
    const indices = new Map(current.items.map((item, index) => [item.id, index]));
    const people = new Map(current.participants.map((person) => [person.name, person]));
    if (
        current.id !== changes.meeting ||
        suggestionInputKey(current) !== changes.expected ||
        changes.fresh.some((item) => indices.has(item.id)) ||
        changes.updated.some(({ id, before }) => !Bun.deepEquals(current.items[indices.get(id) ?? -1], before)) ||
        changes.stays.some(({ name, before }) => !people.has(name) || !Bun.deepEquals(people.get(name)?.stays, before))
    ) {
        throw new StaleSuggestionError(changes.meeting);
    }
    for (const { id, after } of changes.updated) {
        current.items[indices.get(id)!] = structuredClone(after);
    }
    for (const { name, after } of changes.stays) {
        people.get(name)!.stays = structuredClone(after);
    }
    current.items.push(...structuredClone(changes.fresh));
}

export function suggestItems(options: SuggestInputs): MeetingItem[] {
    const changes = planSuggestions(options);
    // Legacy callers append the returned items themselves and save the edited ranges and stays in the same update.
    if (changes.updated.length || changes.stays.length) {
        applySuggestionChanges(options.record, { ...changes, fresh: [] });
    }
    return changes.fresh;
}
