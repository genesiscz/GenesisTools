import type { Span } from "@genesiscz/utils/video/measure/channel";
import { speakerOf } from "@genesiscz/utils/video/measure/evidence";
import { type Exchange, exchangesOf } from "@genesiscz/utils/video/measure/exchange";
import {
    type Check,
    FAIRNESS,
    fairnessOf,
    fairOf,
    type ReaderFairnessId,
    type Verdict,
} from "@genesiscz/utils/video/measure/fairness";
import {
    type Mark,
    type MarkDraft,
    marksFrom,
    type PropertyId,
    type Writer,
} from "@genesiscz/utils/video/measure/marks";
import { readoutCommand } from "./name";
import { evidenceOf, type Pass, type RunOptions, sense, senseSaved } from "./run";
import { type Analysis, type FairAnswer, loadNotes, saveNotes } from "./store";

const noWordsOf = (passes: readonly Pass[]): Pick<Pass, "because" | "command"> =>
    passes.find((pass) => pass.sensor === "words") ?? { because: "there is no transcript" };

function talkFrom(analysis: Analysis, { passes, sensed }: Awaited<ReturnType<typeof sense>>) {
    const { words, turns, evidence } = evidenceOf(analysis, sensed);

    return {
        words,
        turns,
        evidence,
        exchanges: words && turns ? exchangesOf(words, turns) : [],
        /** Why there are no words, with what a person can run. */
        noWords: words ? null : noWordsOf(passes),
    };
}

export type Talk = ReturnType<typeof talkFrom>;

/** The words of a movie with their speakers, from a saved pass or a new one. No voice and no face is in its evidence. */
export const talkOf = async (analysis: Analysis, options: RunOptions = {}): Promise<Talk> =>
    talkFrom(analysis, await sense(analysis, ["words", "turns"], options));

/** The talk with all that was measured of the voice, the sounds and the faces. It starts no pass. */
export const measuredTalk = (analysis: Analysis, options: Pick<RunOptions, "sensors"> = {}): Talk =>
    talkFrom(analysis, senseSaved(analysis, options));

export function wordsOrWhy(talk: Talk) {
    if (talk.words) {
        return talk.words;
    }

    const { because, command } = talk.noWords ?? {};
    throw new Error([because, command && `run: ${command}`].filter(Boolean).join(", "));
}

export const spanOfExchange = ({ question, answer }: Exchange): Span => ({
    fromSec: question.fromSec,
    toSec: answer.toSec,
});

/** A mark lies in an exchange when its first passage does. */
export function marksOfExchange(exchange: Exchange, marks: readonly Mark[]): Mark[] {
    const { fromSec, toSec } = spanOfExchange(exchange);
    return marks.filter(({ passages }) => passages[0].fromSec >= fromSec && passages[0].toSec <= toSec);
}

/** A new mark of one writer replaces his earlier one on the same words. */
export function withMarks(marks: readonly Mark[], added: readonly Mark[]): Mark[] {
    const isReplaced = (mark: Mark) => added.some((entry) => entry.id === mark.id && entry.by.kind === mark.by.kind);
    return [...marks.filter((mark) => !isReplaced(mark)), ...added];
}

export interface MarkAsk {
    property?: PropertyId;
    quote?: string;
    quote2?: string;
    exchange?: string;
    exchange2?: string;
    source?: string;
    /** The id of a saved mark, to agree with it or not. */
    id?: string;
    agreed?: boolean;
    model?: string;
}

export async function addMark(analysis: Analysis, ask: MarkAsk, options: RunOptions = {}): Promise<Mark[]> {
    const notes = loadNotes(analysis.id);
    const by: Writer = ask.model ? { kind: "model", model: ask.model } : { kind: "person" };

    if (ask.id !== undefined) {
        const named = notes.marks.filter((mark) => mark.id === ask.id);

        if (named.length === 0 || ask.agreed === undefined || by.kind !== "person") {
            throw new Error(
                named.length === 0 ? `There is no mark ${ask.id}` : "Only a person agrees or not: give --agreed"
            );
        }

        const agreed = named.map((mark) => ({ ...mark, agreed: ask.agreed ?? null }));
        saveNotes(analysis.id, { ...notes, marks: withMarks(notes.marks, agreed) });
        return agreed;
    }

    if (!ask.property || !ask.quote) {
        throw new Error("Give --property and --quote, or --id and --agreed");
    }

    const talk = await talkOf(analysis, options);
    const words = wordsOrWhy(talk);
    const within = (id: string | undefined): Span | undefined => {
        if (id === undefined) {
            return undefined;
        }

        const exchange = talk.exchanges.find((entry) => entry.id === id);

        if (!exchange) {
            throw new Error(`There is no exchange ${id} (${readoutCommand("exchanges")} ${analysis.id})`);
        }

        return spanOfExchange(exchange);
    };
    const draft: MarkDraft = {
        property: ask.property,
        quotes: [
            { quote: ask.quote, within: within(ask.exchange) },
            ...(ask.quote2 ? [{ quote: ask.quote2, within: within(ask.exchange2) }] : []),
        ],
        source: ask.source,
        agreed: ask.agreed,
    };
    const { marks, dropped } = marksFrom([draft], words, by);

    if (dropped.length > 0) {
        throw new Error(dropped[0].because);
    }

    saveNotes(analysis.id, { ...notes, marks: withMarks(notes.marks, marks) });
    return marks;
}

export interface SpeakerFairness {
    of: string;
    fair: Verdict;
    checks: Array<Check & { writer: Writer | null }>;
}

/** The questions of a fair comparison for each speaker, with the saved answers of readers. */
export function fairnessTable(
    analysis: Analysis,
    talk: Pick<Talk, "turns" | "evidence">,
    only?: string
): SpeakerFairness[] {
    const saved = loadNotes(analysis.id).fairness;
    const speakers = [...new Set((talk.turns ?? []).map(({ speaker }) => speaker))];

    return speakers
        .filter((speaker) => only === undefined || speaker === only)
        .map((speaker) => {
            const of = `speaker:${speaker}` as const;
            const answers: Partial<Record<string, FairAnswer>> = saved[of] ?? {};
            // The check names who can answer it ("by"); who did answer is kept beside it.
            const verdicts = Object.fromEntries(
                Object.entries(answers).map(([id, entry]) => [
                    id,
                    entry && { answer: entry.answer, because: entry.because },
                ])
            );
            const checks = fairnessOf(talk.evidence, of, { answers: verdicts });
            return {
                of: speakerOf(of) ?? speaker,
                fair: fairOf(checks),
                checks: checks.map((check) => ({ ...check, writer: answers[check.id]?.by ?? null })),
            };
        });
}

/** A person agrees with every answer of a model about these speakers. */
export function agreeFair(analysis: Analysis, only?: string): void {
    const notes = loadNotes(analysis.id);
    const agreed = Object.entries(notes.fairness).map(([of, answers]) => [
        of,
        only === undefined || of === `speaker:${only}`
            ? Object.fromEntries(Object.entries(answers).map(([id, entry]) => [id, { ...entry, agreed: true }]))
            : answers,
    ]);
    saveNotes(analysis.id, { ...notes, fairness: Object.fromEntries(agreed) });
}

export interface FairAsk {
    speaker: string;
    question: ReaderFairnessId;
    answer: Verdict["answer"];
    /** A person needs no reason; a model does. */
    because?: string;
    model?: string;
}

export function answerFair(analysis: Analysis, { speaker, question, answer, because, model }: FairAsk): void {
    const notes = loadNotes(analysis.id);
    const of = `speaker:${speaker}`;
    const by: Writer = model ? { kind: "model", model } : { kind: "person" };

    if (model && notes.fairness[of]?.[question]?.by.kind === "person") {
        throw new Error(`A person answered ${question} of speaker ${speaker} already`);
    }

    const why = because ?? (answer === "no" ? FAIRNESS[question].no : "a person answered so");
    const entry: FairAnswer = { answer, because: why, by, at: new Date().toISOString(), agreed: false };
    saveNotes(analysis.id, {
        ...notes,
        fairness: { ...notes.fairness, [of]: { ...notes.fairness[of], [question]: entry } },
    });
}
