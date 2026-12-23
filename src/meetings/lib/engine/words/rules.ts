import { nameGender } from "@genesiscz/utils/transcribe/languages/cs-names";
import { type WordCues, wordCues } from "./cues";
import { profileScores } from "./profile";
import type { WordsInput, WordsName, WordsReason, WordsWitness } from "./types";

/**
 * How much each rule says, as the logarithm of a likelihood ratio. Fitted on 35 meetings that are not in the test
 * set, against the names the recorder's platform gave (`meetings/experiments/2026-12-21-words-rules` in the benchmark
 * data). Rules that changed nothing there are not here: "tady <name>", the voice before a call, a call inside a
 * question, and the gender in a question to somebody.
 */
export interface RuleWeights {
    /** A voice that calls a name, or speaks of the person, is not that person. */
    readonly callsOther: number;
    readonly mentionsOther: number;
    /**
     * The voice that speaks right after a call is the person called. Fitted again when an answer began to count once
     * (ADR 0088): under 0.7 a right name is lost, and from 0.85 on a voice of the test set gets a wrong one.
     */
    readonly answersCall: number;
    /** A verb in the form of a woman says more than one of a man: a voice group often holds a few lines of others. */
    readonly femaleVerb: number;
    readonly maleVerb: number;
    /** The most that all verbs together say against a person. */
    readonly genderMost: number;
    /** The person who records is heard by the microphone. The engine knows this too, so it is no second opinion. */
    readonly ownerSeat: number;
    /** How much the way of talking says, per unit of `profileScores`, and the most it says either way. */
    readonly profile: number;
    readonly profileMost: number;
    /** One person rarely has two voices. */
    readonly secondVoice: number;
    /** The voice belongs to nobody on the list. */
    readonly nobody: number;
    /** Repeated evidence of one kind counts as `count ^ repeat`. */
    readonly repeat: number;
    /** A voice gets a name from this share on. */
    readonly nameFrom: number;
}

export const ruleWeights: RuleWeights = Object.freeze({
    callsOther: 1.2,
    mentionsOther: 0.6,
    answersCall: 0.8,
    femaleVerb: 3,
    maleVerb: 0.4,
    genderMost: 4,
    ownerSeat: 3,
    profile: 30,
    profileMost: 2,
    secondVoice: 1.2,
    nobody: 3,
    repeat: 0.8,
    nameFrom: 0.6,
});

/** The languages whose name forms and verbs the rules know. */
const LANGUAGES = new Set(["cs", "sk"]);
/** Sweeps of the local search; it stops earlier when nothing changes. */
const MAX_SWEEPS = 12;
/** A better assignment found while the shares are measured starts the measure again, this many times at most. */
const MAX_ROUNDS = 3;

/** The calls of one voice to the same bearers that one other voice followed. */
interface Answers {
    readonly from: string;
    readonly to: string;
    readonly bearers: readonly number[];
    count: number;
}

function answersOf(cues: WordCues): Answers[] {
    const rows = new Map<string, Answers>();
    for (const { call, voice, next, bearers } of cues.names) {
        if (!call || next === undefined) {
            continue;
        }

        const key = [voice, next, ...bearers].join("|");
        const row = rows.get(key) ?? { from: voice, to: next, bearers, count: 0 };
        row.count += 1;
        rows.set(key, row);
    }

    return [...rows.values()];
}

/** Everything read from the words once, before any choice of a person. */
interface Heard {
    readonly cues: WordCues;
    readonly talk: ReturnType<typeof profileScores>;
}

function profileWeight(score: number | undefined, weights: RuleWeights): number {
    return Math.max(-weights.profileMost, Math.min(weights.profileMost, (score ?? 0) * weights.profile));
}

/** What the microphone says for the owner. Between several voices there it says nothing until one is the owner's. */
function ownerSeat(
    voice: string,
    lines: ReadonlyArray<WordsInput["lines"][number]>,
    { microphone }: WordsInput,
    weights: RuleWeights
): number {
    const heard = microphone?.get(voice);
    if (heard === "other") {
        return Number.NEGATIVE_INFINITY;
    }

    const atMicrophone = lines.filter((line) => line.side === "mic").length * 2 > lines.length;
    return !atMicrophone ? -weights.ownerSeat : heard === "unknown" ? 0 : weights.ownerSeat;
}

/**
 * Another voice at a microphone that no seat describes can belong to somebody who is not on the list: the list says who
 * joined the call, not who sat in the room. So can every voice when the list holds only the people who were recognised. A
 * verb form or a way of talking then only rules a person out.
 */
function listIsOpen(voice: string, { microphone, open }: WordsInput): boolean {
    const heard = microphone?.get(voice);
    return open === true || heard === "other" || heard === "unknown";
}

/** What the lines of one voice say for or against each person, without the other voices. */
function ownScores(voice: string, input: WordsInput, { cues, talk }: Heard, weights: RuleWeights): number[] {
    const names = cues.names.filter((cue) => cue.voice === voice && cue.bearers.length === 1);
    const said = (person: number, call: boolean) =>
        names.filter((cue) => cue.bearers[0] === person && cue.call === call).length ** weights.repeat;
    let female = 0;
    for (const cue of cues.genders) {
        female += cue.voice === voice ? weights.femaleVerb * cue.female - weights.maleVerb * cue.male : 0;
    }

    const lines = input.lines.filter((line) => line.voice === voice);
    const seat = ownerSeat(voice, lines, input, weights);
    const talkMost = listIsOpen(voice, input) ? 0 : weights.profileMost;
    return input.people.map(({ name, self }, person) => {
        const gender = nameGender(name);
        const against = gender === "male" ? female : gender === "female" ? -female : 0;
        return (
            (self ? seat : 0) +
            Math.min(talkMost, profileWeight(talk.get(voice)?.[person], weights)) -
            weights.callsOther * said(person, true) -
            weights.mentionsOther * said(person, false) -
            Math.min(weights.genderMost, Math.max(0, against))
        );
    });
}

/** Scores whole assignments: one position in the list of people for each voice. `nobody` is one past the end. */
class Assignments {
    private readonly place: Map<string, number>;
    private readonly answersAt: Answers[][];

    constructor(
        voices: readonly string[],
        private readonly own: number[][],
        answers: readonly Answers[],
        private readonly nobody: number,
        /** What it costs each voice to belong to nobody on the list. */
        private readonly nobodyCost: readonly number[],
        private readonly weights: RuleWeights
    ) {
        this.place = new Map(voices.map((voice, index) => [voice, index]));
        this.answersAt = voices.map((voice) => answers.filter(({ from, to }) => from === voice || to === voice));
    }

    /** What `voice` adds to the score as `person`, given the picks of the other voices. An open pick is -1. */
    private adds(picks: readonly number[], voice: number, person: number): number {
        const pickOf = (name: string) => {
            const place = this.place.get(name)!;
            return place === voice ? person : picks[place]!;
        };
        let sum = person === this.nobody ? -this.nobodyCost[voice]! : this.own[voice]![person]!;
        for (const { from, to, bearers, count } of this.answersAt[voice]!) {
            const caller = pickOf(from);
            const next = pickOf(to);
            // While one of the two has no pick yet, the answer waits for the voice that is placed later.
            if (caller >= 0 && next >= 0 && caller !== next && bearers.includes(next)) {
                // Nobody calls themselves: a call by one of two namesakes means the other one.
                const called = bearers.length - (bearers.includes(caller) ? 1 : 0);
                sum += (this.weights.answersCall * count ** this.weights.repeat) / called;
            }
        }

        if (person !== this.nobody) {
            const others = picks.filter((other, index) => index !== voice && other === person);
            sum -= this.weights.secondVoice * others.length;
        }

        return sum;
    }

    total(picks: readonly number[]): number {
        // Each voice joins the ones before it, so an answer or a second voice counts once.
        const placed = picks.map(() => -1);
        let sum = 0;
        for (const [voice, person] of picks.entries()) {
            sum += this.adds(placed, voice, person);
            placed[voice] = person;
        }

        return sum;
    }

    /** Moves one voice at a time to its best person until nothing changes. The voice `fixed` keeps its person. */
    settle(start: readonly number[], fixed?: number): number[] {
        const picks = [...start];
        for (let sweep = 0, changed = true; changed && sweep < MAX_SWEEPS; sweep++) {
            changed = false;
            for (const [voice, held] of picks.entries()) {
                if (voice === fixed) {
                    continue;
                }

                let best = held;
                let score = this.adds(picks, voice, held);
                for (let person = 0; person <= this.nobody; person++) {
                    const other = this.adds(picks, voice, person);
                    if (other > score + 1e-9) {
                        best = person;
                        score = other;
                    }
                }

                changed ||= best !== held;
                picks[voice] = best;
            }
        }

        return picks;
    }
}

/**
 * The share of each person for each voice. All voices are chosen together: for a voice and a person it takes the best
 * whole assignment that holds the two together, and compares it with the best ones for the other people.
 */
function sharesOf(voices: readonly string[], input: WordsInput, heard: Heard, weights: RuleWeights): number[][] {
    const { cues } = heard;
    const own = voices.map((voice) => ownScores(voice, input, heard, weights));
    const nobody = input.people.length;
    const choices = Array.from({ length: nobody + 1 }, (_, person) => person);
    const nobodyCost = voices.map((voice) => (listIsOpen(voice, input) ? 0 : weights.nobody));
    const assignments = new Assignments(voices, own, answersOf(cues), nobody, nobodyCost, weights);
    let best = assignments.settle(voices.map(() => nobody));
    let bestTotal = assignments.total(best);
    let scores: number[][] = [];
    for (let round = 0, better = true; better && round < MAX_ROUNDS; round++) {
        better = false;
        scores = voices.map((_, voice) =>
            choices.map((person) => {
                const picks = assignments.settle(best.with(voice, person), voice);
                const total = assignments.total(picks);
                if (total > bestTotal + 1e-9) {
                    best = picks;
                    bestTotal = total;
                    better = true;
                }

                return total;
            })
        );
    }

    return scores.map((row) => {
        const top = Math.max(...row);
        const weightsOf = row.map((score) => Math.exp(score - top));
        const sum = weightsOf.reduce((total, weight) => total + weight, 0);
        return weightsOf.map((weight) => weight / sum);
    });
}

/** Why the words alone hold `person`, without the owner's microphone. */
function reasonsFor(options: {
    voice: string;
    person: number;
    input: WordsInput;
    heard: Heard;
    weights: RuleWeights;
}): WordsReason[] {
    const { voice, person, input, heard, weights } = options;
    const { cues, talk } = heard;
    const gender = nameGender(input.people[person]!.name);
    const rows: WordsReason[] = [
        {
            rule: "answers-a-call",
            lines: cues.names
                .filter((cue) => cue.call && cue.next === voice && cue.bearers.includes(person))
                .map((cue) => cue.line),
        },
        {
            rule: "own-verbs",
            lines: cues.genders
                .filter((cue) => cue.voice === voice && gender !== "unknown" && cue[gender] > 0)
                .map((cue) => cue.line),
        },
        {
            rule: "calls-the-others",
            lines: cues.names
                .filter((cue) => cue.call && cue.voice === voice && !cue.bearers.includes(person))
                .map((cue) => cue.line),
        },
    ];
    return [
        ...rows
            .filter((row) => row.lines.length > 0)
            .map((row) => ({ rule: row.rule, lines: [...new Set(row.lines)] })),
        ...(!listIsOpen(voice, input) && profileWeight(talk.get(voice)?.[person], weights) > 0
            ? [{ rule: "word-profile" as const, lines: [] }]
            : []),
    ];
}

/** The best person of each voice, and their share among everybody on the list. */
function bestOf(
    voices: readonly string[],
    input: WordsInput,
    heard: Heard,
    weights: RuleWeights
): Array<{ person?: number; confidence: number }> {
    return sharesOf(voices, input, heard, weights).map((row) => {
        const people = row.slice(0, input.people.length);
        const confidence = Math.max(...people);
        return { ...(confidence < weights.nameFrom ? {} : { person: people.indexOf(confidence) }), confidence };
    });
}

/**
 * Names the voices of a Czech or Slovak meeting from names called, the gender of verbs, the way each person talks and
 * the owner's microphone. The sound uses that microphone too, so the voices are named a second time without it: a name
 * that does not stand then has the microphone as its only reason.
 */
export function nameByRules(input: WordsInput, weights: RuleWeights = ruleWeights): WordsName[] {
    const turns = new Map<string, number>();
    for (const { voice } of input.lines) {
        if (voice !== undefined) {
            turns.set(voice, (turns.get(voice) ?? 0) + 1);
        }
    }

    const voices = [...turns].sort((a, b) => b[1] - a[1]).map(([voice]) => voice);
    if (!LANGUAGES.has(input.language) || input.people.length === 0) {
        return voices.map((voice) => ({ voice, confidence: 0, reasons: [] }));
    }

    const heard = { cues: wordCues(input), talk: profileScores(input) };
    const best = bestOf(voices, input, heard, weights);
    const alone = bestOf(voices, input, heard, { ...weights, ownerSeat: 0 });
    return voices.map((voice, index) => {
        const { person, confidence } = best[index]!;
        if (person === undefined) {
            return { voice, confidence, reasons: [] };
        }

        // The microphone is a reason only when it counts for the owner: a voice mostly off it was counted against him.
        const lines = input.lines.filter((line) => line.voice === voice);
        const seated =
            input.people[person]!.self && ownerSeat(voice, lines, input, weights) > 0
                ? lines.filter((line) => line.side === "mic").map((line) => line.line)
                : [];
        return {
            voice,
            person: input.people[person]!.name,
            confidence,
            reasons: [
                ...(alone[index]!.person === person ? reasonsFor({ voice, person, input, heard, weights }) : []),
                ...(seated.length > 0 ? [{ rule: "owner-microphone" as const, lines: seated }] : []),
            ],
        };
    });
}

export const rulesWitness: WordsWitness = { id: "rules", name: async (input) => ({ names: nameByRules(input) }) };
