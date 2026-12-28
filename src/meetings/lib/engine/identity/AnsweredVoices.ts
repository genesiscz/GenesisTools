import { isPersonActor, type MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { NONE_OF_THESE } from "../../questions";
import type { LineLabel } from "../../speaker-labels/types";
import type { VoiceGroups } from "../../voice-names";
import type { Hearing } from "../input/RecordingObservations";
import { majority, type samePerson, type Vote, voteOf } from "../learning/heard-voice";
import { voiceFindingOf } from "../words/finding";
import { peopleOfFacts } from "../words/why";
import { answeredShare } from "./GroupAnchors";
import { type GroupName, SURE_CONFIDENCE } from "./GroupNaming";
import { provesItsVoice } from "./LineVoice";
import { farLine } from "./MainVoice";

type QuestionItem = Extract<MeetingItem, { kind: "question" }>;
type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

/** What a person said of one voice of the recording. */
export interface AnsweredVoice {
    readonly person?: string;
    /** How sure so many answers make the name on the lines that nobody heard. */
    readonly confidence: number;
    /** The answer was about the voice, not about one line of it. It then counts more than every saved sample. */
    readonly whole: boolean;
    /** How many answers were about the voice itself. */
    readonly answers: number;
    /** Whom the voice is not: the names that its question proposed, or offered to somebody who took none of them. */
    readonly refused: readonly string[];
    /**
     * The question was answered, and the line that it played does not sound like the voice, or the voice is sure of
     * somebody else (`doubtedAnswers`). So the answer says nothing of the other lines, and the names it refused are in
     * doubt until another clip is heard.
     */
    readonly unproven?: { readonly answers: number };
}

/** A contested name of a voice is worth this at most, like the name of a line that does not sound like its voice. */
export const CONTESTED_MOST = farLine.most;

/** Whether a stored range is about a transcript line: by its address, or by its label and time. */
export function rangeHolds(
    range: Pick<RangeItem, "label" | "fromSec" | "toSec" | "evidence">,
    line: Pick<LineEvidence, "index" | "label" | "startSec">
): boolean {
    const address = range.evidence?.transcriptLine;
    return (
        range.label === line.label &&
        range.fromSec <= line.startSec &&
        range.toSec >= line.startSec &&
        (range.fromSec !== range.toSec || typeof address !== "number" || address === line.index)
    );
}

/** The voice that a question asks about as a whole, under the id that the item keeps (the microphone's is short). */
function askedVoice({ evidence }: QuestionItem): string | undefined {
    if (voiceFindingOf(evidence) && typeof evidence?.voiceGroup === "string") {
        return evidence.voiceGroup;
    }

    const heard = evidence?.microphoneVoice;
    return heard && typeof heard === "object" && "group" in heard && typeof heard.group === "string"
        ? heard.group
        : undefined;
}

/** The names that a question proposed for its voice, without the people it only offered. */
function proposedNames(question: QuestionItem): string[] {
    const finding = voiceFindingOf(question.evidence);
    return finding
        ? [finding.sound?.person, finding.words?.person, ...peopleOfFacts(finding)].filter((name) => name !== undefined)
        : [];
}

interface VoiceAnswer {
    readonly person?: string;
    readonly refused: readonly string[];
    /** The line that was played sounds like the voice, or nothing measured it. */
    readonly proven: boolean;
    readonly at: string;
}

/** The voice that a line speaks for: the one that leads it, when the line sounds like it. */
function provenVoice({ main, movedFrom, group }: Hearing): string | undefined {
    if (movedFrom !== undefined) {
        return undefined;
    }

    return main ? (provesItsVoice(main) ? main.group : undefined) : group;
}

/**
 * What a person said of each voice of a recording: the answers to the questions about whole voices, and the lines that
 * somebody named. A line speaks for its voice only when it sounds like it, because one line of another person once gave
 * its name to 52 minutes of somebody else (ADR 0129).
 */
export function answeredVoices(input: {
    items: readonly MeetingItem[];
    hearings: readonly Hearing[];
    transcript: readonly Pick<LineEvidence, "index" | "label" | "startSec">[];
    groups: Iterable<string>;
    same: ReturnType<typeof samePerson>;
}): ReadonlyMap<string, AnsweredVoice> {
    const { items, same } = input;
    const groups = [...input.groups];
    const lines = new Map(input.transcript.map((line) => [line.index, line]));
    const ranges = new Map(items.flatMap((item) => (item.kind === "speaker-range" ? [[item.id, item] as const] : [])));
    const heardOn = (range: RangeItem) =>
        input.hearings.filter(({ index }) => {
            const line = lines.get(index);
            return line !== undefined && rangeHolds(range, line);
        });
    const about = new Map<string, VoiceAnswer[]>();
    for (const item of items) {
        if (item.kind !== "question" || item.about !== "speaker" || item.status !== "confirmed" || !item.answer) {
            continue;
        }

        const id = askedVoice(item);
        const asked = id === undefined ? undefined : groups.find((group) => group.startsWith(id));
        const byPerson = isPersonActor(item.decision?.actor?.kind) || item.rules.includes(MeetingRule.User);
        const played = item.decides.flatMap((decided) => ranges.get(decided) ?? []);
        if (id === undefined || !byPerson || played.some((range) => range.voices)) {
            continue;
        }

        const none = item.answer.toLowerCase() === NONE_OF_THESE;
        const person = none ? undefined : item.answer;
        const refused = [...proposedNames(item), ...(none ? item.choices : [])].filter(
            (name, at, all) =>
                (person === undefined || !same(name, person)) && all.findIndex((other) => same(other, name)) === at
        );
        const heard = played.flatMap(heardOn);
        const proof = heard.flatMap((hearing) => provenVoice(hearing) ?? [])[0];
        // A later run can hear other voices: the answer is about the one that speaks the played line now.
        const voice = proof ?? asked;
        if (voice !== undefined) {
            const answer = {
                person,
                refused,
                proven: proof !== undefined || heard.length === 0,
                at: item.decidedAt ?? "",
            };
            about.set(voice, [...(about.get(voice) ?? []), answer]);
        }
    }

    const votes = new Map<string, Vote[]>();
    const byEar = new Map<string, string>();
    const decided = [...ranges.values()].flatMap((range) => {
        const vote = voteOf(range);
        return vote ? [{ range, vote }] : [];
    });
    for (const hearing of input.hearings) {
        const line = lines.get(hearing.index);
        const group = provenVoice(hearing);
        if (!line || group === undefined) {
            continue;
        }

        if (hearing.earNamed) {
            byEar.set(group, hearing.earNamed);
        }

        const own = decided.flatMap(({ range, vote }) => (rangeHolds(range, line) ? [vote] : []));
        if (own.length > 0) {
            votes.set(group, [...(votes.get(group) ?? []), ...own]);
        }
    }

    return new Map(
        [...new Set([...about.keys(), ...votes.keys(), ...byEar.keys()])].flatMap((group) => {
            const answers = (about.get(group) ?? []).sort((a, b) => a.at.localeCompare(b.at));
            const last = answers.findLast(({ proven }) => proven);
            const own = votes.get(group) ?? [];
            const refused = last?.refused ?? [];
            const open = (name: string | undefined) =>
                name !== undefined && !refused.some((other) => same(other, name)) ? name : undefined;
            const person = last?.person ?? open(byEar.get(group)) ?? open(majority(own, same));
            const doubted = last ? undefined : answers.at(-1);
            if (person === undefined && refused.length === 0 && !doubted) {
                return [];
            }

            // One act on twenty lines is one answer, as `majority` counts it.
            const acts = [...new Map(own.map((vote) => [`${vote.act}\n${vote.person}`, vote.person])).values()];
            const count = Math.max(1, acts.filter((name) => person !== undefined && same(name, person)).length);
            return [
                [
                    group,
                    {
                        ...(person === undefined ? {} : { person }),
                        confidence: answeredShare(count, Math.max(count, acts.length)),
                        whole: last?.person !== undefined,
                        answers: answers.length,
                        refused: doubted?.refused ?? refused,
                        ...(doubted ? { unproven: { answers: answers.length } } : {}),
                    } satisfies AnsweredVoice,
                ] as const,
            ];
        })
    );
}

/**
 * One answer against a name of which the voice is sure without any answer of this meeting. The clip was one line, and it
 * can be a line of somebody else in this voice: both such answers of the judged meetings put a wrong name on a right line
 * elsewhere. So the answer names its line, and another clip is asked before it names the voice (`secondClipQuestions`).
 */
export function doubtedAnswers(
    answered: ReadonlyMap<string, AnsweredVoice> | undefined,
    alone: readonly GroupName[],
    same: (a: string, b: string) => boolean
): { voices: ReadonlyMap<string, AnsweredVoice> | undefined; doubted: readonly GroupName[] } {
    const doubted = alone.filter(({ group, person, confidence }) => {
        const said = answered?.get(group);
        return (
            person !== undefined &&
            confidence >= SURE_CONFIDENCE &&
            said?.whole === true &&
            said.answers === 1 &&
            said.person !== undefined &&
            !same(said.person, person)
        );
    });
    const voices = new Map(answered);
    for (const { group, person } of doubted) {
        const { person: _person, ...said } = voices.get(group)!;
        voices.set(group, { ...said, whole: false, refused: [person!], unproven: { answers: said.answers } });
    }

    return { voices: answered && voices, doubted };
}

/** Whether a person took this name off the voice. A name that is only in doubt stays, as a guess. */
export function refusedFor(
    answered: ReadonlyMap<string, AnsweredVoice> | undefined,
    same: (a: string, b: string) => boolean
): (voice: string | undefined, person: string | undefined) => boolean {
    return (voice, person) => {
        const said = voice === undefined ? undefined : answered?.get(voice);
        return (
            person !== undefined && !!said && !said.unproven && said.refused.some((refused) => same(refused, person))
        );
    };
}

/**
 * The labels without a name that a person took off their voice. The words witness names every line of a voice again
 * (`voiceLabels`); without it the labels of the saved samples stand, and they still hold that name.
 */
export function withoutRefusedNames(
    labels: readonly LineLabel[],
    answered: ReadonlyMap<string, AnsweredVoice> | undefined,
    options: { groups: VoiceGroups; same: (a: string, b: string) => boolean }
): LineLabel[] {
    const refused = refusedFor(answered, options.same);
    const { lines, mains } = options.groups;
    return labels.map((label) => {
        const voice = label.voiceGroup ?? lines.get(label.index) ?? mains?.get(label.index)?.group;
        if (label.turns || !refused(voice, label.person)) {
            return label;
        }

        const { person: _person, score: _score, voiceConfidence: _confidence, ...rest } = label;
        return { ...rest, band: "check", refused: answered!.get(voice!)!.refused, reason: "below-gate" };
    });
}

/**
 * The sound's names with what a person said of the voices. An answer about the voice stands before every other name; a
 * line that somebody named, only where nothing else in the meeting's own answers names the voice. A name that the
 * answer shares keeps its own confidence when that is higher: agreement never makes a voice less certain.
 */
export function withAnsweredVoices(
    sound: readonly GroupName[],
    answered: ReadonlyMap<string, AnsweredVoice> | undefined,
    options: { same: (a: string, b: string) => boolean; ownRule?: (voice: string) => boolean }
): GroupName[] {
    const { same } = options;
    const refused = refusedFor(answered, same);
    const names = new Map(
        sound.map((name) => {
            const { person: _person, basis: _basis, witnessed: _witnessed, ...rest } = name;
            return [
                name.group,
                refused(name.group, name.person) ? { ...rest, confidence: 0, outcome: "unknown" as const } : name,
            ] as const;
        })
    );
    for (const [group, { person, confidence, whole }] of answered ?? []) {
        const old = names.get(group);
        if (person === undefined || (!whole && (old?.basis === "answered" || options.ownRule?.(group)))) {
            continue;
        }

        const agrees = old?.person !== undefined && old.outcome !== "unknown" && same(old.person, person);
        names.set(group, {
            group,
            person,
            cosine: agrees ? old.cosine : 0,
            normalised: agrees ? old.normalised : 0,
            lead: agrees ? old.lead : 0,
            confidence: agrees ? Math.max(old.confidence, confidence) : confidence,
            outcome: "guess",
            basis: "answered",
        });
    }

    return [...names.values()];
}
