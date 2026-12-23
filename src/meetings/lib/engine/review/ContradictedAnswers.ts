import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { RangeStrength, rangeStrength, strongestRange } from "@genesiscz/utils/meetings/range-strength";
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { itemLines } from "../../listen-answers";
import { linesOf, type NewQuestion, type QuestionItem, type RangeItem } from "../../questions";
import { provesItsVoice } from "../identity/LineVoice";
import type { Hearing } from "../input/RecordingObservations";
import { samePerson, type Vote, voteOf } from "../learning/heard-voice";
import type { VoiceNames } from "../words/VoiceNames";
import { assignedLine, CONTRADICTED_ANSWER, type Contradiction, contradictionOf, decidedSince } from "./contradiction";

export interface ContradictionRule {
    /** The confidence that the voice's own name needs, without this meeting's answers. */
    readonly confidence: number;
    /** The clean speech of the voice alone that a line needs, in seconds. */
    readonly lineSeconds: number;
    /** The clean speech that all lines of one question need together, in seconds. */
    readonly pairSeconds: number;
    /** The separate answers that must give the voice to the other person, when only answers name it. */
    readonly acts: number;
    /** How many times more answers that person needs than the person of the contradicted answer. */
    readonly actLead: number;
}

/** Measured on seven meetings (ADR 0098): the pair total keeps single short lines from asking. */
export const contradictionRule: ContradictionRule = Object.freeze({
    confidence: 0.9,
    lineSeconds: 2,
    pairSeconds: 5,
    acts: 3,
    actLead: 3,
});

export interface ContradictionInput {
    readonly record: MeetingRecord;
    readonly transcript: readonly TranscriptEntry[];
    readonly hearings: readonly Hearing[];
    readonly voices?: VoiceNames;
    readonly merges: readonly PeopleMerge[];
}

interface ContradictedLine {
    readonly voice: string;
    readonly source: Contradiction["source"];
    readonly range: RangeItem;
    readonly line: Contradiction["lines"][number];
    readonly seconds: number;
}

/** The longest clip the question plays. */
const CLIP_SECONDS = 15;
const SAMPLE_RATE = 16_000;

/** The seconds of a line in which its main voice speaks alone and clearly. */
function cleanSeconds({ main, intervals, kind }: Hearing): number {
    if (!main) {
        return 0;
    }

    if (!intervals) {
        return kind === "single" ? main.seconds : 0;
    }

    const samples = intervals.reduce(
        (sum, piece) =>
            piece.reason === "clean" && piece.groups.length === 1 && piece.groups[0] === main.group
                ? sum + piece.toSample - piece.fromSample
                : sum,
        0
    );
    return samples / SAMPLE_RATE;
}

/** The act of a person or an agent that gave a range its name. An answer copied to a look-alike line is its own kind. */
function actOf(range: RangeItem): { id: string; copied: boolean } | undefined {
    if (!range.speaker || range.voices || range.segments?.length) {
        return undefined;
    }

    const copied = range.evidence?.propagatedFrom;
    if (range.status === "suggested") {
        return rangeStrength(range) === RangeStrength.UserDerived && typeof copied === "string"
            ? { id: copied, copied: true }
            : undefined;
    }

    return range.status === "confirmed"
        ? { id: range.decision?.token ?? range.decidedAt ?? range.id, copied: false }
        : undefined;
}

/** What gives a voice its person without the answer that the voice may contradict. */
function voiceOwners(
    input: ContradictionInput,
    naming: ReadonlyMap<number, RangeItem>,
    same: (a: string, b: string) => boolean,
    rule: ContradictionRule
) {
    const ear = new Map<string, string>();
    const votes = new Map<string, Vote[]>();
    for (const { index, main, earNamed } of input.hearings) {
        if (!main || !provesItsVoice(main)) {
            continue;
        }

        if (earNamed) {
            ear.set(main.group, earNamed);
        }

        const range = naming.get(index);
        const vote = range && voteOf(range);
        if (vote) {
            votes.set(main.group, [...(votes.get(main.group) ?? []), vote]);
        }
    }

    const actsFor = (group: string, person: string) =>
        new Set((votes.get(group) ?? []).filter((vote) => same(vote.person, person)).map((vote) => vote.act)).size;

    return (group: string, answer: string): { person: string; source: Contradiction["source"] } | undefined => {
        const alone = input.voices?.voices.get(group)?.withoutAnswers;
        // A sure name for the answered person supports the answer, whatever one line named by ear says.
        if (alone?.sure && alone.name.person !== undefined && same(alone.name.person, answer)) {
            return undefined;
        }

        const named = ear.get(group);
        if (named !== undefined) {
            return { person: named, source: "ear" };
        }

        if (alone?.name.person !== undefined) {
            // Any name for the answered person supports the answer, so the other answers are not counted against it.
            if (same(alone.name.person, answer)) {
                return undefined;
            }

            if (alone.sure && alone.name.confidence >= rule.confidence) {
                return { person: alone.name.person, source: "voice" };
            }
        }

        const other = [...new Set((votes.get(group) ?? []).map((vote) => vote.person))]
            .filter((person) => !same(person, answer))
            .sort((a, b) => actsFor(group, b) - actsFor(group, a))[0];
        const acts = other === undefined ? 0 : actsFor(group, other);
        return other !== undefined && acts >= rule.acts && acts >= rule.actLead * actsFor(group, answer)
            ? { person: other, source: "answers" }
            : undefined;
    };
}

function contradictedLines(
    items: readonly MeetingItem[],
    input: ContradictionInput,
    rule: ContradictionRule
): ContradictedLine[] {
    const { record } = input;
    const same = samePerson(input.merges);
    const transcript = linesOf(input.transcript);
    const covering = new Map<number, RangeItem[]>();
    const linesOfRange = new Map<string, number[]>();
    for (const item of items) {
        if (item.kind !== "speaker-range" || item.status === "rejected" || !item.speaker) {
            continue;
        }

        const address = item.fromSec === item.toSec ? item.evidence?.transcriptLine : undefined;
        const lines = itemLines(item, transcript)
            .map((line) => line.index)
            .filter((index) => typeof address !== "number" || address === index);
        linesOfRange.set(item.id, lines);
        for (const index of lines) {
            covering.set(index, [...(covering.get(index) ?? []), item]);
        }
    }

    const naming = new Map(
        [...covering].flatMap(([index, ranges]) => {
            const strongest = strongestRange(ranges);
            return strongest ? [[index, strongest] as const] : [];
        })
    );
    const linesOfAct = new Map<string, Set<number>>();
    for (const item of items) {
        const act = item.kind === "speaker-range" ? actOf(item) : undefined;
        if (act && !act.copied) {
            const known = linesOfAct.get(act.id) ?? new Set();
            for (const index of linesOfRange.get(item.id) ?? []) {
                known.add(index);
            }

            linesOfAct.set(act.id, known);
        }
    }

    const ownerOf = voiceOwners(input, naming, same, rule);
    const found = input.hearings.flatMap((hearing): ContradictedLine[] => {
        const { index, main, channel } = hearing;
        const range = naming.get(index);
        const act = range && actOf(range);
        const entry = input.transcript[index];
        const seconds = cleanSeconds(hearing);
        if (
            !range?.speaker ||
            !act ||
            !main ||
            entry?.startSec === undefined ||
            // The recorder and the sound disagree about the channel, so the voice may be the wrong side's.
            channel !== undefined ||
            !provesItsVoice(main) ||
            seconds < rule.lineSeconds ||
            // An answer about one line is a person's ear on that line: stronger than an answer about many.
            (!act.copied && (linesOfAct.get(act.id)?.size ?? 0) < 2) ||
            assignedLine(record, { label: entry.speaker, fromSec: entry.startSec })
        ) {
            return [];
        }

        const owner = ownerOf(main.group, range.speaker);
        if (!owner || same(owner.person, range.speaker)) {
            return [];
        }

        return [
            {
                voice: owner.person,
                source: owner.source,
                range,
                seconds,
                line: {
                    index,
                    item: range.id,
                    label: entry.speaker,
                    fromSec: entry.startSec,
                    endSec: transcript.end(index) ?? entry.startSec + seconds,
                    whole: false,
                },
            },
        ];
    });
    const contradicted = new Set(found.map(({ line }) => line.index));
    return found.map((one) => ({
        ...one,
        line: {
            ...one.line,
            whole: (linesOfRange.get(one.range.id) ?? []).every((index) => contradicted.has(index)),
        },
    }));
}

function textOf(lines: readonly ContradictedLine[], { voice, answer, source }: Omit<Contradiction, "lines">): string {
    const [spoken, them, are] =
        lines.length === 1 ? ["one line", "it", "is"] : [`${lines.length} lines`, "them", "are"];
    const byPerson = lines.every(
        ({ range }) => isPersonActor(range.decision?.actor?.kind) || range.rules.includes(MeetingRule.User)
    );
    // Nobody heard these lines: an answer about another line named them.
    const copied = lines.every(({ range }) => actOf(range)?.copied);
    const given = !byPerson
        ? `${spoken} ${are} confirmed as ${answer}`
        : `${copied ? "Your answer about another line" : "You"} gave ${spoken} to ${answer}`;
    const heard =
        source === "answers"
            ? `your other answers give the voice in ${them} to ${voice}`
            : `the voice in ${them} is ${voice}'s`;
    const text = `${given}, and ${heard}. Who speaks there?`;
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The question of one pair of people: the person whose voice is heard, and the person the earlier answer named. */
function questionOf(lines: readonly ContradictedLine[], input: ContradictionInput): NewQuestion {
    const [clearest] = [...lines].sort((a, b) => b.seconds - a.seconds || a.line.index - b.line.index);
    const { voice, source, range, line } = clearest!;
    const answer = range.speaker!;
    const seconds = secondsOf(lines);
    const same = samePerson(input.merges);
    const people = [
        voice,
        answer,
        ...(input.voices?.people ?? []),
        ...input.record.participants.map(({ name }) => name),
    ];
    const clip = { fromSec: line.fromSec, toSec: Math.min(line.endSec, line.fromSec + CLIP_SECONDS) };
    return {
        kind: "question",
        status: "suggested",
        about: "speaker",
        group: "rules",
        fromSec: Math.min(...lines.map((one) => one.line.fromSec)),
        toSec: Math.max(...lines.map((one) => one.line.endSec)),
        question: textOf(lines, { voice, answer, source }),
        choices: people.filter((name, at) => people.findIndex((other) => same(other, name)) === at),
        decides: [...new Set(lines.map((one) => one.range.id))],
        rules: [MeetingRule.VoiceEmbedding],
        priority: 3,
        clip,
        evidence: {
            reason: CONTRADICTED_ANSWER,
            contradiction: { voice, answer, source, lines: lines.map((one) => one.line) } satisfies Contradiction,
            reviewOnly: true,
            // The answer is about lines spread over the meeting, so its stretch is no sample of one voice.
            cleanWindow: false,
            review: { rank: 2 + seconds / (seconds + 60), consequential: false, representative: clip },
        },
    };
}

/** The contradicted lines of each pair of people. */
function pairsOf(lines: readonly ContradictedLine[], input: ContradictionInput): ContradictedLine[][] {
    const same = samePerson(input.merges);
    const pairs: ContradictedLine[][] = [];
    for (const line of lines) {
        const known = pairs.find(
            ([first]) => same(first!.voice, line.voice) && same(first!.range.speaker!, line.range.speaker!)
        );
        if (known) {
            known.push(line);
        } else {
            pairs.push([line]);
        }
    }

    return pairs;
}

function askedAbout(question: QuestionItem, pair: readonly ContradictedLine[], input: ContradictionInput): boolean {
    const asked = contradictionOf(question);
    const [first] = pair;
    const same = samePerson(input.merges);
    return !!asked && !!first && same(asked.voice, first.voice) && same(asked.answer, first.range.speaker!);
}

const secondsOf = (pair: readonly ContradictedLine[]) => pair.reduce((sum, one) => sum + one.seconds, 0);
const enough = (pair: readonly ContradictedLine[], rule: ContradictionRule) => secondsOf(pair) >= rule.pairSeconds;

/**
 * Brings each question that nobody answered to what this run heard. A question whose contradiction is gone closes,
 * and the same question opens again when the contradiction returns, so a pair never gets a second question. A line
 * that somebody decided after the question was asked is no longer part of it.
 */
export function refreshContradictions(
    items: readonly MeetingItem[],
    input: ContradictionInput,
    rule: ContradictionRule = contradictionRule
): void {
    const questions = items.filter(
        (item): item is QuestionItem =>
            item.kind === "question" &&
            contradictionOf(item) !== undefined &&
            !item.decision &&
            (item.status === "suggested" || item.evidence?.retired === CONTRADICTED_ANSWER)
    );
    if (questions.length === 0) {
        return;
    }

    const pairs = pairsOf(contradictedLines(items, input, rule), input);
    for (const question of questions) {
        const pair = pairs
            .find((one) => askedAbout(question, one, input))
            ?.filter(({ range }) => !decidedSince(range, question.suggestedAt));
        if (pair?.length && enough(pair, rule)) {
            Object.assign(question, questionOf(pair, input));
        } else {
            question.status = "rejected";
            question.evidence = { ...question.evidence, retired: CONTRADICTED_ANSWER };
        }
    }
}

/**
 * One question for each pair of people whose confirmed lines carry one name and another voice, the pair with the most
 * clean speech first. A pair that a question asked about, whatever became of it, asks nothing again.
 */
export function contradictedAnswers(
    items: readonly MeetingItem[],
    input: ContradictionInput,
    rule: ContradictionRule = contradictionRule
): NewQuestion[] {
    const asked = items.filter((item): item is QuestionItem => item.kind === "question");
    return pairsOf(contradictedLines(items, input, rule), input)
        .filter((pair) => enough(pair, rule) && !asked.some((question) => askedAbout(question, pair, input)))
        .sort((a, b) => secondsOf(b) - secondsOf(a))
        .map((pair) => questionOf(pair, input));
}
