import { nameGender } from "@genesiscz/utils/transcribe/languages/cs-names";
import { type WordCues, wordCues } from "./cues";
import type { WordsInput, WordsName, WordsWitness } from "./types";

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
    /** The voice that speaks right after a call is the person called. */
    readonly answersCall: number;
    /** A verb in the form of a woman says more than one of a man: a voice group often holds a few lines of others. */
    readonly femaleVerb: number;
    readonly maleVerb: number;
    /** The most that all verbs together say against a person. */
    readonly genderMost: number;
    /** The person who records is heard by the microphone. The engine knows this too, so it is no second opinion. */
    readonly ownerSeat: number;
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
    answersCall: 0.6,
    femaleVerb: 3,
    maleVerb: 0.4,
    genderMost: 4,
    ownerSeat: 3,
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

/** What the lines of one voice say for or against each person, without the other voices. */
function ownScores(voice: string, input: WordsInput, cues: WordCues, weights: RuleWeights): number[] {
    const names = cues.names.filter((cue) => cue.voice === voice && cue.bearers.length === 1);
    const said = (person: number, call: boolean) =>
        names.filter((cue) => cue.bearers[0] === person && cue.call === call).length ** weights.repeat;
    let female = 0;
    for (const cue of cues.genders) {
        female += cue.voice === voice ? weights.femaleVerb * cue.female - weights.maleVerb * cue.male : 0;
    }

    const lines = input.lines.filter((line) => line.voice === voice);
    const atMicrophone = lines.filter((line) => line.side === "mic").length * 2 > lines.length;
    return input.people.map(({ name, self }, person) => {
        const gender = nameGender(name);
        const against = gender === "male" ? female : gender === "female" ? -female : 0;
        const seat = atMicrophone ? weights.ownerSeat : -weights.ownerSeat;
        return (
            (self ? seat : 0) -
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
        let sum = person === this.nobody ? -this.weights.nobody : this.own[voice]![person]!;
        for (const { from, to, bearers, count } of this.answersAt[voice]!) {
            const caller = pickOf(from);
            const next = pickOf(to);
            if (caller !== next && bearers.includes(next)) {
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
function sharesOf(voices: readonly string[], input: WordsInput, cues: WordCues, weights: RuleWeights): number[][] {
    const own = voices.map((voice) => ownScores(voice, input, cues, weights));
    const nobody = input.people.length;
    const choices = Array.from({ length: nobody + 1 }, (_, person) => person);
    const assignments = new Assignments(voices, own, answersOf(cues), nobody, weights);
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

function reasonsFor(voice: string, person: number, input: WordsInput, cues: WordCues): WordsName["reasons"] {
    const gender = nameGender(input.people[person]!.name);
    const rows = [
        {
            rule: "answers-a-call",
            lines: cues.names.filter((cue) => cue.call && cue.next === voice && cue.bearers.includes(person)),
        },
        {
            rule: "own-verbs",
            lines: cues.genders.filter((cue) => cue.voice === voice && gender !== "unknown" && cue[gender] > 0),
        },
        {
            rule: "owner-microphone",
            lines: input.people[person]!.self
                ? input.lines.filter((line) => line.voice === voice && line.side === "mic")
                : [],
        },
    ];
    return rows
        .filter((row) => row.lines.length > 0)
        .map((row) => ({ rule: row.rule, lines: [...new Set(row.lines.map((one) => one.line))] }));
}

/** Names the voices of a Czech or Slovak meeting from names called, the gender of verbs and the owner's microphone. */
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

    const cues = wordCues(input);
    const shares = sharesOf(voices, input, cues, weights);
    return voices.map((voice, index) => {
        const people = shares[index]!.slice(0, input.people.length);
        const confidence = Math.max(...people);
        const person = people.indexOf(confidence);
        return confidence < weights.nameFrom
            ? { voice, confidence, reasons: [] }
            : {
                  voice,
                  person: input.people[person]!.name,
                  confidence,
                  reasons: reasonsFor(voice, person, input, cues),
              };
    });
}

export const rulesWitness: WordsWitness = { id: "rules", name: async (input) => nameByRules(input) };
