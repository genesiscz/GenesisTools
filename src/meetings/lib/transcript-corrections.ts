import { SafeJSON } from "@genesiscz/utils/json";
import { languageSettings, type MeetingsConfig, resolveDictionary } from "@genesiscz/utils/meetings/config";
import type { Correction } from "@genesiscz/utils/meetings/corrections";
import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import { aliasRenames } from "@genesiscz/utils/meetings/participant-names";
import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import {
    fusedConfidence,
    namedByVoice,
    namesAtAnyConfidence,
    showsAsGuess,
    strongestFirst,
    strongestRange,
    voiceScoreOf,
    weakestFirst,
} from "@genesiscz/utils/meetings/range-strength";
import {
    type DecisionActor,
    isPersonActor,
    type MeetingItem,
    type MeetingRecord,
    SEVERAL_VOICES,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import {
    applyCorrections,
    type CorrectionOutcome,
    type CorrectionsApplied,
    guessMarker,
    heardLineAt,
    isAnonymousSpeaker,
    isUnclearMarker,
    joinLine,
    type TranscriptCorrections,
    type UnclearPassage,
} from "@genesiscz/utils/transcribe/apply";
import { LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock, type TranscriptFormat } from "@genesiscz/utils/transcribe/render";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { foldWord, termFixPattern } from "@genesiscz/utils/transcribe/terms";
import type { NameAuthority, TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { guardedSpeakerReview } from "./engine/evidence/attribution";
import { microphoneVoiceOf } from "./engine/evidence/SharedMicrophone";
import { sourceDoubtLine } from "./engine/evidence/SourceNames";
import { contradictionOf } from "./engine/review/contradiction";
import { relatedReadings } from "./engine/review/RecurringReview";
import { repeatedLabelScores } from "./engine/review/RepeatedLabelReview";
import { voiceFindingOf } from "./engine/words/finding";
import { openQuestions } from "./questions";
import { refusedNames, refusedOnLine } from "./refused-names";
import { standingAssignment } from "./speaker-assign";
import { needsSpeakerReview } from "./speaker-scores";
import { diagnoseTermAddress } from "./term-address";

/**
 * The open questions whose lines the transcript shows as open. A question about a contradicted answer is none of them:
 * its lines have a name, and nothing changes before somebody answers it.
 */
function doubtingQuestions(record: MeetingRecord) {
    return openQuestions(record).filter((question) => !contradictionOf(question));
}

/**
 * The open questions as passages a transcript marks: a speaker question marks the label of the ranges it decides, a
 * question with `heard` marks those words. With `applied`, an item it applies is never marked, and a speaker range
 * under `below` that no question asks is marked with its own guess.
 */
function unclearPassages(
    record: MeetingRecord,
    opts: {
        below: number;
        termBelow?: number;
        applied?: (item: MeetingItem) => boolean;
        guesses?: boolean;
        /** Count the findings that agree with a speaker range (`speakerLabels.fusion.mode`). */
        fused?: boolean;
        unclearLabel: string;
        /** A name as its person's name in this meeting (`participantNamer`): two names of one person are one reading. */
        name: (name: string) => string;
    }
): UnclearPassage[] {
    const applied = opts.applied ?? (() => false);
    const people = (names: readonly string[]) => [...new Set(names.map(opts.name))];
    const open = doubtingQuestions(record);
    const asked = new Set(open.flatMap((question) => question.decides));
    const confidenceOf = (item: MeetingItem) =>
        opts.fused && item.kind === "speaker-range" ? fusedConfidence(item) : item.confidence;
    const unaskedLow = (item: MeetingItem) =>
        item.status === "suggested" &&
        !applied(item) &&
        !asked.has(item.id) &&
        (needsSpeakerReview(item) ||
            (confidenceOf(item) ?? 1) < (item.kind === "term" ? (opts.termBelow ?? opts.below) : opts.below));
    // A low term the rules have a guess for is marked wherever it was heard, even unasked. An unknown word with no
    // guess is often plain spoken Czech no dictionary has ("byznysák"): it stays text unless it is asked.
    const unaskedTerms = record.items.flatMap((item): UnclearPassage[] =>
        item.kind === "term" &&
        item.proposed !== undefined &&
        !item.rules.includes(MeetingRule.UnknownWord) &&
        // Another accent or another case is the same word to a reader, so the word keeps its line readable.
        foldWord(item.heard) !== foldWord(item.proposed) &&
        unaskedLow(item)
            ? [
                  {
                      fromSec: item.scope === "line" && item.atSec !== undefined ? item.atSec : 0,
                      toSec: item.scope === "line" && item.atSec !== undefined ? item.atSec : Number.POSITIVE_INFINITY,
                      heard: item.heard,
                      readings: isUnclearMarker(item.proposed, opts.unclearLabel)
                          ? [item.proposed]
                          : withConfidence([item.proposed], item.confidence),
                  },
              ]
            : []
    );
    // A range with candidates and no speaker says only that the label is wrong; it is marked at any confidence, and
    // its confidence is that the label is wrong, so no candidate carries it. A line marks once, so a range that names
    // someone goes first, the strongest of them first (a stated guess before a rule's).
    const ranges = record.items.filter(
        (item): item is Extract<MeetingItem, { kind: "speaker-range" }> => item.kind === "speaker-range"
    );
    // A held name still doubts the source when review deliberately chose a different question.
    // Leave independent provider names alone for ordinary low scores.
    const related = opts.guesses && opts.applied ? relatedReadings(record) : undefined;
    const readings = new Map<string, UnclearPassage[]>();
    for (const [line, { name, target, fromSec }] of related ?? []) {
        const label = opts.name(name);
        const entries = readings.get(target) ?? [];
        entries.push({ line, fromSec, toSec: fromSec, guess: { name: label }, readings: [label], doubtsLabel: true });
        readings.set(target, entries);
    }
    const unaskedRanges = [
        ...strongestFirst(ranges.filter((item) => item.speaker)),
        ...ranges.filter((item) => !item.speaker),
    ].flatMap((item): UnclearPassage[] => {
        if (item.status !== "suggested" || asked.has(item.id)) {
            return [];
        }
        // A guess about a source name doubts that name, also when the two are the same.
        const held = guardedSpeakerReview(item) || sourceDoubtLine(item) !== undefined;
        if (!held && (!opts.applied || (item.speaker && !unaskedLow(item)))) {
            return [];
        }
        const shownAs = item.speaker ? undefined : voiceFindingOf(item.evidence)?.shownAs;
        const guess: UnclearPassage["guess"] =
            opts.guesses && item.speaker
                ? {
                      name: opts.name(item.speaker),
                      confidence: item.confidence,
                  }
                : opts.guesses && shownAs
                  ? { name: shownAs }
                  : undefined;
        return [
            ...(readings.get(item.id) ?? []).map((passage) => ({ ...passage, speaker: item.label })),
            {
                fromSec: item.fromSec,
                toSec: item.toSec,
                speaker: item.label,
                ...rangeAddress(item),
                ...(held ? { doubtsLabel: true } : {}),
                ...(guess ? { guess } : {}),
                readings: !opts.guesses
                    ? []
                    : item.speaker
                      ? withConfidence([opts.name(item.speaker)], guess?.confidence)
                      : people(item.candidates ?? []),
            },
        ];
    });

    // Questions first: a word is marked once, and a question's choices say more than a low term's own guess.
    return [
        ...open.flatMap((question): UnclearPassage[] => {
            // A repeated word is often right as heard: a mark on each of them made the transcript unreadable (R2-MC1).
            if (question.group === "words") {
                return [];
            }

            const decided = record.items.filter((item) => question.decides.includes(item.id));

            // A speaker question's heard words only place its playback: what it doubts is the speaker, not the words.
            if (question.heard && question.about !== "speaker") {
                if (decided.some(applied)) {
                    return [];
                }

                const { fromSec, toSec, heard, choices } = question;
                return [{ fromSec, toSec, heard, readings: withConfidence(choices, question.confidence) }];
            }

            if (question.about !== "speaker") {
                return [];
            }

            return decided.flatMap((item) =>
                item.kind === "speaker-range" && item.status === "suggested" && !applied(item)
                    ? [
                          {
                              fromSec: item.fromSec,
                              toSec: item.toSec,
                              speaker: item.label,
                              ...rangeAddress(item),
                              readings: people(question.choices),
                              asked: true,
                              ...(opts.guesses && !item.speaker && voiceFindingOf(item.evidence)?.shownAs
                                  ? { guess: { name: voiceFindingOf(item.evidence)!.shownAs! } }
                                  : {}),
                              ...(opts.guesses && item.speaker
                                  ? {
                                        guess: {
                                            name: opts.name(item.speaker),
                                            confidence:
                                                item.confidence !== undefined &&
                                                (item.confidence < opts.below || guardedSpeakerReview(item))
                                                    ? item.confidence
                                                    : undefined,
                                        },
                                    }
                                  : {}),
                          },
                      ]
                    : []
            );
        }),
        ...unaskedTerms,
        ...unaskedRanges,
    ];
}

/** The first reading is the rules' guess: it carries their confidence. The others have none of their own. */
function withConfidence(readings: string[], confidence: number | undefined): string[] {
    return readings.map((reading, index) =>
        index === 0 && confidence !== undefined ? `${reading} ${Math.round(confidence * 100)} %` : reading
    );
}

/** The items an open speaker question decides: their lines wait for the answer, whatever their confidence. */
export function questionOwnedItems(record: MeetingRecord): Set<string> {
    return new Set(
        doubtingQuestions(record)
            .filter((question) => question.about === "speaker")
            .flatMap((question) => question.decides)
    );
}

/** The line address an item carries: its index in the source transcript, stored by suggest and `items add`. */
export function lineOf(item: MeetingItem): number | undefined {
    const line = item.evidence?.transcriptLine;
    return typeof line === "number" && Number.isInteger(line) && line >= 0 ? line : undefined;
}

/** The one line a speaker range names, as `look` reads it: only a range inside one second carries its line's index. */
function rangeAddress(item: MeetingItem): { line?: number } {
    const line = item.kind === "speaker-range" && item.fromSec === item.toSec ? lineOf(item) : undefined;
    return line === undefined ? {} : { line };
}

/**
 * A warning per speaker range whose `line` narrows nothing: on a range wider than one second the line stays its first
 * line's address (suggest stores a stretch that way), and the range gives a voice to every line of its label in it.
 */
export function rangeLineWarnings(items: readonly MeetingItem[]): string[] {
    return items.flatMap((item) => {
        const line = item.kind === "speaker-range" && item.fromSec !== item.toSec ? lineOf(item) : undefined;
        if (item.kind !== "speaker-range" || line === undefined) {
            return [];
        }

        return [
            `${item.id}: "line": ${line} names one line only when "from" and "to" are the same second; this range applies to every "${item.label}" line from ${formatClock(item.fromSec)} to ${formatClock(item.toSec)}. To name one line, give "from" and "to" its second`,
        ];
    });
}

function severalMark(unclearLabel: string): string {
    return `[${unclearLabel}: ${SEVERAL_VOICES}]`;
}

/**
 * What a transcript applies: renames, then the confirmed items, then the dictionary. With `withSuggested` a suggested
 * item is applied too when its confidence reaches `global.suggest.applyAbove` (one with no confidence, a person's
 * own, always); a lower one is marked unclear, as an open question is. A speaker range built on the user's answer or
 * stated by an agent takes part at any confidence, so the order of ranges (`compareRanges`) decides its line; when an
 * agent's range under the threshold wins, the line shows it as a guess (`[Name: 60 %]`, `showsAsGuess`). With
 * `speakerLabels.fusion.mode` `independent`, a range's confidence counts the findings a pass recorded as agreeing with
 * it from different evidence (`fusedConfidence`), so a name two independent findings give is shown plainly.
 */
export function correctionsOf(
    record: MeetingRecord,
    config: MeetingsConfig,
    opts: {
        withSuggested?: boolean;
        dictionary?: boolean;
        format: TranscriptFormat;
        include?: string[];
        applyAbove?: number;
        /** The people book's merges (`people merge`): a merged-away name reads as the merge's name. */
        merges?: readonly PeopleMerge[];
    }
): TranscriptCorrections {
    const applyAbove = opts.applyAbove ?? config.global.suggest.applyAbove;
    if (!Number.isFinite(applyAbove) || applyAbove < 0 || applyAbove > 1) {
        throw new RangeError("applyAbove must be between 0 and 1");
    }
    const termApplyAbove = opts.applyAbove ?? config.global.suggest.terms.applyAbove;
    const fused = config.global.speakerLabels.fusion.mode === "independent";
    const confidenceOf = (item: MeetingItem) =>
        fused && item.kind === "speaker-range" ? fusedConfidence(item) : item.confidence;
    const questionOwned = questionOwnedItems(record);
    const unclearLabel = languageSettings(config).render.unclearLabel;
    // One name per person: a range, a choice or a label that names a participant's alias (the roster account beside
    // the name the source's own label gives) reads as the participant.
    // A name a people-book merge joins reads as the merge's name too (`meetingNamer`).
    const name = meetingNamer(record, opts.merges);
    const applies = (item: MeetingItem) =>
        item.status === "confirmed" ||
        (opts.include?.includes(item.id) === true && item.status !== "rejected" && !needsSpeakerReview(item)) ||
        (opts.withSuggested === true &&
            item.status === "suggested" &&
            !needsSpeakerReview(item) &&
            !(item.kind === "term" && item.evidence?.reviewOnly === true) &&
            !(item.kind === "speaker-range" && questionOwned.has(item.id)) &&
            (item.confidence === undefined ||
                (confidenceOf(item) ?? 1) >= (item.kind === "term" ? termApplyAbove : applyAbove) ||
                (item.kind === "speaker-range" && namesAtAnyConfidence(item))));
    const used = record.items
        .filter(applies)
        .sort((a, b) => Number(a.status === "confirmed") - Number(b.status === "confirmed"));
    // A label that tracks no one person marks its lines unclear, last: a question or a range's own guess says more.
    const unlabeled = used.flatMap((item): UnclearPassage[] =>
        item.kind === "label" ? [{ fromSec: item.fromSec, toSec: item.toSec, speaker: item.label, readings: [] }] : []
    );
    const passages = [
        ...(opts.withSuggested
            ? unclearPassages(record, {
                  below: applyAbove,
                  termBelow: termApplyAbove,
                  applied: applies,
                  guesses: true,
                  fused,
                  unclearLabel,
                  name,
              })
            : unclearPassages(record, { below: config.global.suggest.listenBelow, unclearLabel, name })),
        ...unlabeled,
        // The mark quotes the label as the transcript shows the person; `speaker` stays the source's own, to find the lines.
    ].map((passage) =>
        passage.speaker !== undefined && name(passage.speaker) !== passage.speaker
            ? { ...passage, shownSpeaker: name(passage.speaker) }
            : passage
    );

    const address = (item: MeetingItem) => {
        const line = lineOf(item);
        return line === undefined ? {} : { line };
    };
    // A person's own assignments (`assign`) come after the items' ranges, so they win over a rule's or an answer's;
    // among them the latest act wins (`at`), since a stretch given again keeps its place and id in the list. The items'
    // ranges go weakest first (`compareRanges`): a confirmed range wins over one built on the user's answer, that over
    // an agent's, and that over a rule's, whatever their age; within one kind the higher confidence wins, the latest on
    // a tie.
    const assignments = [...(record.speakers.assignments ?? [])].sort((a, b) => a.at.localeCompare(b.at));
    // A range listed by `include` is applied as asked, so only a suggestion the threshold would hold back is a guess.
    const guessOf = (item: MeetingItem) =>
        item.status === "suggested" &&
        item.confidence !== undefined &&
        opts.include?.includes(item.id) !== true &&
        showsAsGuess(item, applyAbove, { fused })
            ? { guess: item.confidence }
            : {};
    const itemRanges = weakestFirst(used).flatMap((item) =>
        item.kind === "speaker-range" && item.speaker
            ? [
                  {
                      label: item.label,
                      fromSec: item.fromSec,
                      toSec: item.toSec,
                      speaker: name(item.speaker),
                      item: item.id,
                      ...rangeAddress(item),
                      ...guessOf(item),
                      ...(item.status === "suggested" ? { refusable: true } : {}),
                  },
              ]
            : []
    );
    const refused = refusedNames(record, name);
    const assignmentRanges = assignments.map((assignment) => ({
        label: assignment.label,
        fromSec: assignment.fromSec - LINE_AT_TOLERANCE_SEC,
        toSec: assignment.toSec + LINE_AT_TOLERANCE_SEC,
        speaker: assignment.person ? name(assignment.person) : severalMark(unclearLabel),
        overrideJoin: true,
        ...(assignment.transcriptLine === undefined ? {} : { line: assignment.transcriptLine }),
    }));
    const ranges = [...itemRanges, ...assignmentRanges];
    // A joined word makes the two lines one voice: the line before the cut takes the voice a range gives the line
    // after it, because joins apply before ranges and that range would no longer reach it. An assignment's bounds
    // already carry the line tolerance, so only an item's range is widened, once, here.
    const voiceRanges = [
        ...itemRanges.map((range) => ({
            ...range,
            fromSec: range.fromSec - LINE_AT_TOLERANCE_SEC,
            toSec: range.toSec + LINE_AT_TOLERANCE_SEC,
        })),
        ...assignmentRanges,
    ];
    const voiceAt = (label: string, atSec: number, line: number | undefined) => {
        const rangeLine = (range: (typeof voiceRanges)[number]) => ("line" in range ? range.line : undefined);
        const covering = voiceRanges.filter(
            (range) =>
                range.label === label &&
                range.fromSec <= atSec &&
                atSec <= range.toSec &&
                (rangeLine(range) === undefined || line === undefined || rangeLine(range) === line) &&
                !("refusable" in range && refusedOnLine(refused, { label, atSec, index: line }, range.speaker))
        );

        // The strongest range answers, and a name that is only its guess stays one, as on the range's own line: another
        // range that names the same person plainly makes it plain.
        const backed = (range: (typeof covering)[number] | undefined) => {
            const guess = range && "guess" in range ? range.guess : undefined;
            const plain = covering.some((one) => one.speaker === range?.speaker && !("guess" in one));
            return range && { speaker: range.speaker, ...(guess === undefined || plain ? {} : { guess }) };
        };

        // With no line of its own, a correction takes an addressed range only when the addressed ranges at that second
        // agree (an older record's join has no address); when two lines there belong to different people, only an
        // unaddressed range answers, else the label stays.
        if (line === undefined) {
            const addressed = new Set(covering.filter((range) => rangeLine(range) !== undefined).map((r) => r.speaker));

            if (addressed.size > 1) {
                return backed(covering.findLast((range) => rangeLine(range) === undefined));
            }
        }

        return backed(covering.at(-1));
    };

    return {
        labels: {
            ...aliasRenames(record.participants),
            ...Object.fromEntries(
                Object.entries(record.speakers.labels).map(([label, person]): [string, string] => [label, name(person)])
            ),
        },
        // The removal's own line address, so two identical lines at one second are told apart, never both refused.
        ...(refused.length > 0 ? { refused } : {}),
        removals: used.flatMap((item) =>
            item.kind === "removal"
                ? [{ item: item.id, fromSec: item.fromSec, toSec: item.toSec, heard: item.heard, ...address(item) }]
                : []
        ),
        ranges,
        joins: used.flatMap((item) =>
            item.kind === "join"
                ? [
                      {
                          atSec: item.atSec,
                          ...address(item),
                          item: item.id,
                          ...(item.speaker
                              ? (voiceAt(item.speaker, item.atSec, lineOf(item)) ?? { speaker: item.speaker })
                              : {}),
                          ...(item.joined ? { joined: item.joined } : {}),
                      },
                  ]
                : []
        ),
        terms: used.flatMap((item) =>
            item.kind === "term" && item.proposed && !item.meaning && !item.quote
                ? [
                      {
                          heard: item.heard,
                          replacement: item.proposed,
                          heardStem: item.heardStem,
                          proposedStem: item.proposedStem,
                          item: item.id,
                          ...(item.reach?.lines
                              ? { lines: item.reach.lines }
                              : item.scope === "line" && item.atSec !== undefined
                                ? { atSec: item.atSec, ...address(item) }
                                : {}),
                      },
                  ]
                : []
        ),
        marks: used.flatMap((item) =>
            item.kind === "term" && item.atSec !== undefined && (item.meaning || item.quote)
                ? [
                      {
                          atSec: item.atSec,
                          ...address(item),
                          heard: item.heard,
                          item: item.id,
                          ...(item.meaning ? { meaning: item.meaning } : {}),
                          ...(item.quote ? { quote: item.quote } : {}),
                      },
                  ]
                : []
        ),
        ...(opts.dictionary === false
            ? {}
            : { dictionary: resolveDictionary(config, { project: record.project, meeting: record.dictionary }) }),
        notes: opts.format === "md" ? "sup" : "inline",
        ...(passages.length > 0 || refused.length > 0
            ? { unclear: { label: languageSettings(config).render.unclearLabel, passages } }
            : {}),
    };
}

type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

/** What the transcript of a meeting is after its corrections, and what became of each item it applied. */
export interface CorrectedTranscript extends Omit<CorrectionsApplied, "named" | "guessed" | "sources"> {
    /** The people the lines are attributed to after the corrections, with their line counts, most lines first. */
    speakers: Array<{ name: string; lines: number }>;
    /**
     * The people an open speaker question's range guesses (`[Name: 60 %]` with `withSuggested`), with the count of
     * lines shown as that guess. A guess is not a named person: a person can be in both lists.
     */
    guesses: Array<{ name: string; lines: number }>;
    /**
     * Source labels no correction named a person for (`Speaker 5`), with the count of lines that keep them. A name can
     * be in both lists: a correction named some lines of its label, and the source labelled the rest.
     */
    unattributed: Array<{ name: string; lines: number }>;
}

type ActorKind = DecisionActor["kind"];

/** Who made each line assignment and each label rename, as the decision journal says (`DecisionJournal.nameDeciders`). */
export interface NameDeciders {
    /** By the assignment's `at`: the assignments of one instant are one act. */
    assignments: ReadonlyMap<string, ActorKind>;
    /** By `renameKey`. */
    renames: ReadonlyMap<string, ActorKind>;
}

export function renameKey(label: string, name: string): string {
    return SafeJSON.stringify([label, name], { strict: true });
}

function authorityOf(actor: ActorKind | undefined): NameAuthority {
    if (actor === "agent") {
        return "agent";
    }

    if (actor === "rule") {
        return "automatic";
    }

    return isPersonActor(actor) ? "direct" : "derived";
}

/**
 * The corrections pipeline: the record's decided items (with `withSuggested`, the suggested ones at or above
 * `global.suggest.applyAbove`; with `include`, these items whatever their confidence), the dictionary, and the open
 * questions, applied to the source transcript in their fixed order. Returns the corrected lines and one outcome per
 * item: applied to its lines, not found, ambiguous (two lines in one second), or shadowed by another item.
 */
export function correctTranscript(options: {
    /** Preserve source addresses for citations even if a recording has no voice library. */
    sourceAddresses?: boolean;
    record: MeetingRecord;
    transcript: TranscriptEntry[];
    config: MeetingsConfig;
    format: TranscriptFormat;
    withSuggested?: boolean;
    applyAbove?: number;
    dictionary?: boolean;
    include?: string[];
    /** The people book's merges: every name a line shows goes through them (`meetingNamer`). */
    merges?: readonly PeopleMerge[];
    /** Without it an assigned or renamed line reads as `derived`: nobody is known to have said it. */
    deciders?: NameDeciders;
}): CorrectedTranscript {
    const { record, transcript, config } = options;
    const nameOf = meetingNamer(record, options.merges);
    const corrections = correctionsOf(record, config, options);
    const { named, guessed, sources, ...corrected } = applyCorrections(transcript, corrections);
    // A record written before the CLI composed its arguments keeps decomposed names from the window's answers: one
    // person under two keys (src/meetings/index.ts). Every speaker is counted and rendered composed.
    // The speaker ranges are built once: rescanning the items for every entry made each corrected read quadratic in its
    // lines. A range inside one second names only the line at its address, as `look` reads it (`lineSpeakerFacts`).
    const speakerRanges = record.items.flatMap((item) =>
        item.kind === "speaker-range" ? [{ ...item, ...rangeAddress(item) }] : []
    );
    // A line is read by its own source index (`applyCorrections` keeps it), never by its second: two lines that start
    // in one second each keep their own label and their own range.
    const covers = (
        item: { fromSec: number; toSec: number; label: string; line?: number },
        { atSec, sourceIndex }: { atSec: number | undefined; sourceIndex: number | undefined }
    ) =>
        atSec !== undefined &&
        sourceIndex !== undefined &&
        atSec >= item.fromSec &&
        atSec <= item.toSec &&
        transcript[sourceIndex].speaker === item.label &&
        (item.line === undefined || item.line === sourceIndex);
    // Only a question still open about a voice leaves a line's speaker uncertain; an answered one or a term question
    // does not.
    const rangesById = new Map(speakerRanges.map((range) => [range.id, range]));
    const speakerQuestions = doubtingQuestions(record)
        .filter((question) => question.about === "speaker")
        .map((question) => ({
            question,
            targets: question.decides.flatMap((id) => rangesById.get(id) ?? []),
        }));
    const unclearLabel = languageSettings(config).render.unclearLabel;
    // The corrected lines whose speaker a correction or an answer gave, whatever the name.
    const attributed = new Set<TranscriptEntry>();
    // The corrected lines shown as a guess, with the person guessed.
    const guessedAs = new Map<TranscriptEntry, string>();
    // Who stands behind the name of each line a decision or a rename gave; the others show the source's own label.
    const namedBy = new Map<TranscriptEntry, NameAuthority>();
    const isGuess = (item: MeetingItem) =>
        showsAsGuess(item, options.applyAbove ?? config.global.suggest.applyAbove, {
            fused: config.global.speakerLabels.fusion.mode === "independent",
        });
    /**
     * The range behind a name that shows plainly. Where the strongest range is itself only a guess, another finding for
     * the same person made the name plain, so its number and its source are the ones to show. The source's own label has
     * no range.
     */
    const plainRange = (proposal: RangeItem | undefined, others: readonly RangeItem[]) =>
        proposal?.speaker && isGuess(proposal)
            ? strongestRange(
                  others.filter(
                      (one) =>
                          one.speaker &&
                          sameName(nameOf(one.speaker), nameOf(proposal.speaker!)) &&
                          !needsSpeakerReview(one) &&
                          !isGuess(one)
                  )
              )
            : proposal;
    // The name that a line has from its source label alone, after the renames.
    const labelNames = (label: string, person: string) =>
        sameName(nameOf(corrections.labels?.[label] ?? label), nameOf(person));
    const refused = refusedNames(record, nameOf);
    const repeated = options.withSuggested ? repeatedLabelScores(record, transcript) : undefined;
    const applied = {
        ...corrected,
        entries: corrected.entries.flatMap((rawEntry): TranscriptEntry[] => {
            const sourceIndex = sources.get(rawEntry);
            const entry =
                sourceIndex !== undefined &&
                (options.sourceAddresses || record.evidence?.voice?.lines[String(sourceIndex)])
                    ? { ...rawEntry, sourceIndex }
                    : rawEntry;
            const atSec = entry.startSec;
            // The words that a split counts are those of the source line, before a fix or a removal changed them.
            const sourceText = sourceIndex === undefined ? entry.text : transcript[sourceIndex].text;
            const questioned =
                atSec !== undefined &&
                speakerQuestions.some(({ question, targets }) =>
                    targets.length
                        ? targets.some((target) => covers(target, { atSec, sourceIndex }))
                        : atSec >= question.fromSec &&
                          atSec <= question.toSec &&
                          (lineOf(question) === undefined || lineOf(question) === sourceIndex)
                );
            const assignment =
                atSec === undefined || sourceIndex === undefined
                    ? undefined
                    : standingAssignment(record.speakers.assignments, {
                          label: transcript[sourceIndex].speaker,
                          atSec,
                          index: sourceIndex,
                      });
            if (assignment?.several) {
                // Whatever an earlier answer, a confirm or a guess names here is one person, so none of it is shown.
                const { unclear: _open, guess: _guess, ...said } = entry;
                return [
                    {
                        ...said,
                        speaker: severalMark(unclearLabel),
                        band: "open",
                        guess: false,
                        several: true,
                        ...(questioned ? { questioned: true } : {}),
                    },
                ];
            }
            const finding = speakerRanges.findLast(
                (item) => item.status === "confirmed" && item.voices && covers(item, { atSec, sourceIndex })
            );
            if (finding?.voices) {
                // The segments count the words of the one line the answer split, the line the range starts on.
                const cuts =
                    atSec === finding.fromSec && finding.segments
                        ? movedCuts(sourceText, entry.text, finding.segments)
                        : undefined;
                if (cuts?.length) {
                    const pieces = splitEntry(
                        entry,
                        cuts.map((segment) => ({ ...segment, speaker: nameOf(segment.speaker) }))
                    );
                    for (const piece of pieces) {
                        attributed.add(piece);
                        namedBy.set(piece, authorityOf(finding.decision?.actor?.kind));
                    }

                    return pieces;
                }

                const voices = [...new Set(finding.voices.map(nameOf))];
                const speaker = `[${unclearLabel}: ${voices.join(" + ")}]`;
                const { unclear: _open, ...decided } = entry;
                return [{ ...decided, speaker, band: "open", guess: false, voices }];
            }
            const proposals = speakerRanges.filter(
                (item) =>
                    item.status !== "rejected" &&
                    covers(item, { atSec, sourceIndex }) &&
                    !(
                        item.status === "suggested" &&
                        item.speaker &&
                        atSec !== undefined &&
                        refusedOnLine(refused, { label: item.label, atSec, index: sourceIndex }, nameOf(item.speaker))
                    )
            );
            const proposal = strongestRange(proposals);
            const assigned = assignment !== undefined;
            // A reviewed point may overlap an earlier, higher-scoring automatic range.
            // Keep the hold on the exact address even when that other range wins the normal ranking.
            const dispute = proposals.find(
                (item) =>
                    item.status === "suggested" &&
                    (item.evidence?.independentReview === "multiple" || item.evidence?.independentReview === "disputed")
            );
            if (dispute && !assigned && proposal?.status !== "confirmed") {
                const why =
                    dispute.evidence?.independentReview === "multiple"
                        ? "possible multiple voices"
                        : "speaker disputed";
                return [
                    {
                        ...entry,
                        speaker: `[${unclearLabel}: ${why}]`,
                        band: "open",
                        guess: false,
                        questioned: true,
                        unclear: { label: dispute.label, readings: [] },
                    },
                ];
            }
            const stranger = options.withSuggested && proposal && microphoneVoiceOf(proposal);
            if (
                stranger &&
                stranger.voice !== "unclear" &&
                !assigned &&
                !proposal.speaker &&
                proposal.status === "suggested"
            ) {
                const why =
                    stranger.voice === "other"
                        ? "another person at the microphone"
                        : "one of several at the microphone";
                return [
                    {
                        ...entry,
                        speaker: `[${unclearLabel}: ${why}]`,
                        band: "open",
                        guess: false,
                        questioned: true,
                        unclear: { label: proposal.label, readings: [] },
                    },
                ];
            }
            let band: TranscriptEntry["band"];

            if (isUnclearMarker(entry.speaker, unclearLabel)) {
                band = "open";
            } else if (assigned) {
                // A person gave the line away (`assign`): the range under it no longer names it. The line carries no
                // suggestion, so a reader that draws the suggested name (the window's chip) draws the assigned person,
                // as every transcript format does.
                band = "confirmed";
            } else if (entry.guess) {
                // Also where a join gave the line a guessed voice and the range on the line names somebody else.
                band = "guess";
            } else if (proposal?.status === "confirmed") {
                band = "confirmed";
            } else if (proposal) {
                // A coincident provider name can stay visible below threshold. Only a
                // range that actually supplied the name counts as automatic support.
                if (
                    named.has(rawEntry) &&
                    // Another correction (a join, an assignment) can name the line while this range stays unused.
                    (!proposal.speaker ||
                        entry.speaker.startsWith("[") ||
                        sameName(nameOf(entry.speaker), nameOf(proposal.speaker)))
                ) {
                    band = "applied";
                }
            }

            const naming = band === "applied" ? plainRange(proposal, proposals) : proposal;
            const confidence = naming?.confidence;
            // A linked reading can show a different name from the undecided range.
            // Never give it that range's confidence or promote it through a display threshold.
            const guess = guessed.get(rawEntry)?.normalize("NFC");
            const suggested = proposal?.speaker && nameOf(proposal.speaker).normalize("NFC");
            const linkedGuess = guess !== undefined && guess !== suggested;
            // The voice is the source of a name only where its range supplied it. A plain name that the line's own label
            // already gives came from the label, and the voice only agrees with it.
            const voiceName =
                (band === "guess" || band === "applied") &&
                (options.withSuggested || options.include?.includes(naming?.id ?? "")) &&
                !assigned &&
                naming?.status === "suggested" &&
                !needsSpeakerReview(naming) &&
                naming.speaker &&
                namedByVoice(naming) &&
                !(band === "applied" && labelNames(naming.label, naming.speaker));
            const nameScore = voiceName ? voiceScoreOf(naming) : undefined;
            const line: TranscriptEntry = {
                ...entry,
                // A mark (`[unclear: …]`, `[Name: 60 %]`) was built from names already resolved; a plain name is
                // resolved here, so a source label that is a merged person's old name shows the merged name.
                speaker: entry.speaker.startsWith("[")
                    ? entry.speaker.normalize("NFC")
                    : nameOf(entry.speaker.normalize("NFC")),
                ...(questioned ? { questioned: true } : {}),
                ...(proposal && !assigned
                    ? {
                          ...(confidence === undefined || linkedGuess ? {} : { confidence }),
                          ...(suggested && guess === undefined ? { suggestedSpeaker: suggested } : {}),
                          ...(band === "guess" && (linkedGuess || needsSpeakerReview(proposal))
                              ? { speakerReviewOnly: true }
                              : {}),
                          ...(proposal.status === "suggested" && !linkedGuess && voiceFindingOf(proposal.evidence)
                              ? { voiceGroup: String(proposal.evidence?.voiceGroup) }
                              : {}),
                          ...(voiceName && !linkedGuess
                              ? {
                                    nameSource: "voice" as const,
                                    ...(nameScore === undefined ? {} : { nameScore }),
                                }
                              : {}),
                      }
                    : {}),
                ...(guess === undefined || assigned ? {} : { suggestedSpeaker: guess }),
                ...(band ? { band, guess: band === "guess" } : proposal ? { guess: false } : {}),
            };
            // A line cut at its voice turns shows each piece as a guess of its own voice, with that voice's percentage.
            // Where a fix covers the cut itself, the line stays whole: one guess that names every voice.
            const turns =
                band === "guess" &&
                !assigned &&
                proposal?.status === "suggested" &&
                proposal.evidence?.voiceTurns !== undefined &&
                atSec === proposal.fromSec
                    ? proposal
                    : undefined;
            const scores = turnScores(turns?.evidence?.voiceTurns);
            const cuts = movedCuts(
                sourceText,
                line.text,
                (turns?.segments ?? []).map((segment, index) => ({ ...segment, score: scores[index] ?? confidence }))
            );
            if (cuts?.length) {
                const shown = new Map<string, { name: string; score: number | undefined }>();
                const pieces = splitEntry(
                    line,
                    cuts.map((segment) => {
                        const { score } = segment;
                        const name = nameOf(segment.speaker);
                        const speaker = guessMarker(name, score);
                        shown.set(speaker, { name, score });
                        return { fromWord: segment.fromWord, speaker };
                    })
                );
                return pieces.map((piece): TranscriptEntry => {
                    const { name, score } = shown.get(piece.speaker)!;
                    const guessed: TranscriptEntry = {
                        ...piece,
                        suggestedSpeaker: name,
                        ...(score === undefined ? {} : { confidence: score }),
                        band: "guess",
                        guess: true,
                        speakerReviewOnly: true,
                    };
                    guessedAs.set(guessed, name);
                    return guessed;
                });
            }

            const hint = sourceIndex === undefined ? undefined : repeated?.get(sourceIndex);
            if (
                hint &&
                band === "open" &&
                entry.unclear &&
                !assigned &&
                !line.questioned &&
                proposals.length === 1 &&
                proposal?.id === hint.id &&
                !named.has(rawEntry) &&
                !guess
            ) {
                const name = nameOf(proposal.label);
                const { unclear: _unclear, ...rest } = line;
                const optional: TranscriptEntry = {
                    ...rest,
                    speaker: guessMarker(name, hint.confidence),
                    suggestedSpeaker: name,
                    band: "guess",
                    guess: true,
                    confidence: hint.confidence,
                    speakerReviewOnly: true,
                };
                guessedAs.set(optional, name);
                return [optional];
            }
            if (named.has(rawEntry)) {
                attributed.add(line);
            }

            const sourceLabel = sourceIndex === undefined ? undefined : transcript[sourceIndex].speaker;
            const renamed =
                sourceLabel !== undefined && Object.hasOwn(record.speakers.labels, sourceLabel)
                    ? record.speakers.labels[sourceLabel]
                    : undefined;
            if (assignment) {
                namedBy.set(line, authorityOf(options.deciders?.assignments.get(assignment.at)));
            } else if (band === "confirmed") {
                namedBy.set(line, authorityOf(proposal?.decision?.actor?.kind));
            } else if (band === "applied") {
                namedBy.set(line, "automatic");
            } else if (sourceLabel !== undefined && renamed && nameOf(renamed) === line.speaker) {
                namedBy.set(line, authorityOf(options.deciders?.renames.get(renameKey(sourceLabel, renamed))));
            }

            if (guess !== undefined) {
                guessedAs.set(line, guess);
            }

            return [line];
        }),
    };
    const outcomes = [...applied.outcomes, ...labelOutcomes(record, transcript, applied.outcomes, corrections)];
    for (const outcome of outcomes) {
        const item = record.items.find((item) => item.id === outcome.item);
        if (outcome.status !== "not-found" || item?.kind !== "term") {
            continue;
        }
        const diagnostic = diagnoseTermAddress({ item, transcript });
        if (diagnostic?.message) {
            outcome.reason = diagnostic.message;
        }
    }
    const unclear = `[${unclearLabel}:`;
    const sourceLabels = new Set(transcript.map((entry) => entry.speaker.normalize("NFC")));
    const people = new Set(
        [
            ...record.participants.map((person) => person.name),
            ...(record.attendance?.people.map((person) => person.name) ?? []),
            ...Object.values(record.speakers.labels),
        ].map((name) => name.normalize("NFC"))
    );
    const counts = {
        speakers: new Map<string, number>(),
        guesses: new Map<string, number>(),
        unattributed: new Map<string, number>(),
    };

    // Each line is judged on its own: a name a correction gave counts for that person even when a source label reads
    // the same, and a line that keeps a label no rename, participant or attendance names counts as the source's. A
    // guess mark (`[Name: 60 %]`) counts for the person guessed, apart from the people.
    for (const entry of applied.entries) {
        if (entry.speaker.startsWith(unclear)) {
            continue;
        }

        const guess = guessedAs.get(entry);
        if (guess !== undefined) {
            counts.guesses.set(guess, (counts.guesses.get(guess) ?? 0) + 1);
            continue;
        }

        if (!entry.speaker.startsWith("[") && !isAnonymousSpeaker(entry.speaker)) {
            entry.authority = namedBy.get(entry) ?? "provider";
        }

        const isPerson = attributed.has(entry) || !sourceLabels.has(entry.speaker) || people.has(entry.speaker);
        const tally = isPerson ? counts.speakers : counts.unattributed;
        tally.set(entry.speaker, (tally.get(entry.speaker) ?? 0) + 1);
    }

    const ranked = (tally: Map<string, number>) =>
        [...tally.entries()]
            .map(([name, lines]) => ({ name, lines }))
            .sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name));

    return {
        ...applied,
        outcomes,
        speakers: ranked(counts.speakers),
        guesses: ranked(counts.guesses),
        unattributed: ranked(counts.unattributed),
    };
}

/** The percentage of each piece of a line cut at its voice turns (`evidence.voiceTurns.scores`), in order. */
function turnScores(value: unknown): number[] {
    if (typeof value !== "object" || value === null || !("scores" in value) || !Array.isArray(value.scores)) {
        return [];
    }

    return value.scores.filter((score): score is number => typeof score === "number");
}

/**
 * The segments of a split line at the words of its corrected text: a term fix or a removal changes how many words come
 * before a cut. A voice whose words are all gone has no segment. Undefined when a change covers the words on both sides
 * of a cut, because then no word of the corrected text says where the next voice starts.
 */
function movedCuts<T extends { fromWord: number }>(
    source: string,
    text: string,
    segments: readonly T[]
): T[] | undefined {
    if (source === text || segments.length === 0) {
        return [...segments];
    }

    const wordsOf = (line: string) => line.match(/\S+/g) ?? [];
    const [before, after] = [wordsOf(source), wordsOf(text)];
    // The longest common run of words from each pair of positions on: what the two texts still share, in order.
    const shared = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
    for (let i = before.length - 1; i >= 0; i--) {
        for (let j = after.length - 1; j >= 0; j--) {
            shared[i]![j] =
                before[i] === after[j] ? shared[i + 1]![j + 1]! + 1 : Math.max(shared[i + 1]![j]!, shared[i]![j + 1]!);
        }
    }

    /** Where each source word is in the corrected text. A word inside a change has no place, only the first one has. */
    const places: Array<number | undefined> = [];
    let [i, j] = [0, 0];
    while (i < before.length) {
        const [from, to] = [i, j];
        while (i < before.length && (j >= after.length || before[i] !== after[j])) {
            if (j < after.length && shared[i]![j + 1]! >= shared[i + 1]![j]!) {
                j++;
            } else {
                i++;
            }
        }

        // As many words as before: each one was replaced in its place. No word left: what follows starts here.
        const sameCount = i - from === j - to;
        for (let word = from; word < i; word++) {
            places[word] = sameCount ? to + word - from : word === from || j === to ? to : undefined;
        }

        if (i < before.length) {
            places[i++] = j++;
        }
    }

    const moved: T[] = [];
    for (const segment of segments) {
        const fromWord = segment.fromWord === 0 ? 0 : places[segment.fromWord];
        if (fromWord === undefined) {
            return undefined;
        }

        if (moved.at(-1)?.fromWord === fromWord) {
            moved.pop();
        }

        if (fromWord < after.length) {
            moved.push({ ...segment, fromWord });
        }
    }

    return moved;
}

/**
 * One line a confirmed answer split between voices, cut at each segment's first word. Each piece keeps only its own
 * words and their timings (rebased on its text), starts at its first timed word, and the pieces after the first get
 * their own id, so no two rows share one identity.
 */
function splitEntry(entry: TranscriptEntry, segments: Array<{ fromWord: number; speaker: string }>): TranscriptEntry[] {
    const spans = [...entry.text.matchAll(/\S+/g)].map((match) => ({
        from: match.index,
        to: match.index + match[0].length,
    }));

    return segments.flatMap((segment, index): TranscriptEntry[] => {
        const first = spans[segment.fromWord];
        const last = spans[(segments[index + 1]?.fromWord ?? spans.length) - 1];

        if (!first || !last || last.to <= first.from) {
            return [];
        }

        const words = entry.words
            ?.filter((word) => word.range.location >= first.from && word.range.location + word.range.length <= last.to)
            .map((word) => ({ ...word, range: { ...word.range, location: word.range.location - first.from } }));
        const startSec = index === 0 ? entry.startSec : (words?.[0]?.startSec ?? entry.startSec);

        return [
            {
                ...entry,
                ...(entry.id && index > 0 ? { id: `${entry.id}#${index}` } : {}),
                ...(startSec === undefined ? {} : { startSec }),
                ...(words ? { words } : {}),
                speaker: segment.speaker,
                text: entry.text.slice(first.from, last.to),
            },
        ];
    });
}

/**
 * What became of each label item the corrections used: applied to its lines that no range or join gave a voice, shadowed
 * when those gave every one of them a voice, not found when the label has no line in the stretch.
 */
function labelOutcomes(
    record: MeetingRecord,
    transcript: TranscriptEntry[],
    outcomes: CorrectionOutcome[],
    corrections: TranscriptCorrections
): CorrectionOutcome[] {
    const lines = new TranscriptLines(transcript);
    const voiced = new Map<number, string>();

    const voiceItems = new Set(
        record.items
            .filter((item) => (item.kind === "speaker-range" || item.kind === "join") && item.speaker)
            .map((item) => item.id)
    );

    for (const outcome of outcomes) {
        if (outcome.status === "applied" && voiceItems.has(outcome.item)) {
            for (const line of outcome.lines) {
                voiced.set(line.index, outcome.item);
            }
        }
    }

    const passages = corrections.unclear?.passages ?? [];

    return record.items.flatMap((item): CorrectionOutcome[] => {
        const used =
            item.kind === "label" &&
            passages.some(
                (passage) =>
                    passage.speaker === item.label &&
                    passage.readings.length === 0 &&
                    passage.fromSec === item.fromSec &&
                    passage.toSec === item.toSec
            );

        if (item.kind !== "label" || !used) {
            return [];
        }

        const inside = transcript.flatMap((entry, index) =>
            entry.speaker === item.label &&
            entry.startSec !== undefined &&
            entry.startSec >= item.fromSec &&
            entry.startSec <= item.toSec
                ? [index]
                : []
        );

        if (inside.length === 0) {
            return [
                {
                    item: item.id,
                    status: "not-found",
                    reason: `no line of "${item.label}" from ${formatClock(item.fromSec)} to ${formatClock(item.toSec)}`,
                },
            ];
        }

        const open = inside.filter((index) => !voiced.has(index));

        if (open.length === 0) {
            const by = voiced.get(inside[0]!)!;
            return [{ item: item.id, status: "shadowed", by, reason: `${by} and other items gave every line a voice` }];
        }

        return [{ item: item.id, status: "applied", lines: open.flatMap((index) => lines.address(index) ?? []) }];
    });
}

/** `i42 did not apply: no "X" at 37:43`. Undefined for an item that applied. */
export function outcomeText(outcome: CorrectionOutcome): string | undefined {
    if (outcome.status === "applied") {
        return undefined;
    }

    const shown = outcome.status === "ambiguous" ? `${outcome.reason}; anchor it to one of them` : outcome.reason;
    return `${outcome.item} did not apply: ${shown}`;
}

/**
 * The ledger lines one decision writes for an item, from its entry before the decision (`prior`) and after it
 * (`next`): a retraction of the earlier confirmation when the decision changes it (a reject, another spelling or
 * speaker), then the new confirmation. The ledger is append-only, so without the retraction a rejected or respelled
 * confirmation kept counting as dictionary evidence.
 */
export function decisionLedger(prior: Correction | undefined, next: Correction | undefined): Correction[] {
    const same = (a: Correction, b: Correction) =>
        SafeJSON.stringify({ ...a, at: "" }) === SafeJSON.stringify({ ...b, at: "" });
    const lines: Correction[] = [];

    if (prior && !(next && same(prior, next))) {
        lines.push({ ...prior, retracted: true });
    }

    if (next) {
        lines.push(next);
    }

    return lines;
}

/**
 * The corrections-ledger entry a confirmed item writes: a term's spelling (`heard` → `fixed`) or a join's glued
 * word. Every path that confirms an item (`items confirm`, an answered question) writes it through here.
 */
export function ledgerEntryFor(record: MeetingRecord, item: MeetingItem, now: string): Correction | undefined {
    if (item.status !== "confirmed") {
        return undefined;
    }

    const base = { at: now, meeting: record.id, project: record.project, item: item.id };

    if (item.kind === "term" && item.proposed) {
        return {
            ...base,
            kind: "term",
            scope: item.reach?.lines ? "line" : (item.scope ?? "everywhere"),
            heard: item.heard,
            fixed: item.proposed,
            ...(item.reach?.dictionary !== undefined ? { learn: item.reach.dictionary } : {}),
        };
    }

    if (item.kind === "join" && item.joined) {
        const evidence = item.evidence ?? {};
        const heard = [evidence.left, evidence.right].filter((part) => typeof part === "string").join(" ");
        return { ...base, kind: "join", heard, fixed: item.joined };
    }

    return undefined;
}

/**
 * Checks where an item is anchored: a join, or a term bound to one line, needs exactly one line at its time. Returns
 * a warning per item that names no line or two lines in one second, and the address of each item anchored to one.
 */
export function checkAnchors(
    items: MeetingItem[],
    transcript: TranscriptEntry[]
): { warnings: string[]; addresses: Map<string, number> } {
    const lines = new TranscriptLines(transcript);
    const warnings: string[] = [];
    const addresses = new Map<string, number>();

    for (const item of items) {
        const bound =
            item.kind === "join" || (item.kind === "term" && item.atSec !== undefined && item.scope === "line");
        const marked = item.kind === "term" && item.atSec !== undefined && (item.meaning || item.quote);

        if ((!bound && !marked) || (item.kind !== "join" && item.kind !== "term") || item.atSec === undefined) {
            continue;
        }

        const atSec = item.atSec;
        const heard = item.kind === "term" ? item.heard : undefined;
        const anchor = { atSec, line: lineOf(item) };
        // A mark applies on the literal heard word (`marks` in correctionsOf), so only a term that is replaced
        // anchors on its stem.
        const found =
            item.kind === "join"
                ? joinLine(lines, { ...anchor, ...(item.joined ? { joined: item.joined } : {}) })
                : heardLineAt(
                      lines,
                      anchor,
                      item.heardStem && item.proposedStem && !marked
                          ? termFixPattern({
                                heard: item.heard,
                                replacement: item.proposedStem,
                                heardStem: item.heardStem,
                                proposedStem: item.proposedStem,
                            })
                          : item.heard
                  );
        const at = formatClock(atSec);

        if (found.kind === "found") {
            if (anchor.line !== undefined && anchor.line !== found.index) {
                warnings.push(
                    `${item.id}: line ${anchor.line} does not start at ${at}; anchored to line ${found.index}`
                );
            }

            addresses.set(item.id, found.index);
            continue;
        }

        if (found.kind === "none") {
            warnings.push(`${item.id}: no line ${heard ? `with "${heard}" ` : ""}starts at ${at}`);
            continue;
        }

        const which = found.indexes
            .map((index) => `line ${index} "${(transcript[index]?.text ?? "").slice(0, 40)}"`)
            .join(", ");
        warnings.push(
            `${item.id}: ${found.indexes.length} lines start at ${at} (${which}); it will not apply until its finding names one with "line": <n>`
        );
    }

    return { warnings, addresses };
}
