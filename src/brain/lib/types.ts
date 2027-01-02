import type { QuestionTerm } from "@genesiscz/utils/text/question-terms";

export { SOURCE_IDS, type SourceId } from "@genesiscz/utils/brain/api";

/** Who reads the answer. An agent is a model: what it reads goes to the provider of that model. */
export type Reader = "owner" | "model";

/** One place that says something about the question. */
export interface Passage {
    title: string;
    text: string;
    /** Who said or wrote it; null when the source does not say. */
    by: string | null;
    /** ISO time; null when it has none. */
    at: string | null;
    project: string | null;
    /** Opens the place on this Mac; null when nothing can open it. */
    url: string | null;
    /** Shows the place in a terminal. */
    command: string | null;
}

export interface SourceAsk {
    terms: readonly QuestionTerm[];
    since: Date | null;
    until: Date | null;
    signal: AbortSignal;
}

export type Found =
    | {
          passages: Passage[];
          /** What was looked at, in words: "76 meetings". */
          scope: string;
      }
    | { blocked: string; fix: string | null };

/** One place that `ask` reads. A new one is a file in `sources/` and a row in its table. */
export interface BrainSource {
    label: string;
    /** What it reads and what it leaves out, in words. */
    reads: string;
    /** Whether a model may read it before the owner says anything. False for the words of other people. */
    models: boolean;
    /** How far back it reads when the question names no day; null: everything. */
    days: number | null;
    /** The same words can stand under several titles, so only the best of them is shown. */
    repeats?: true;
    find(ask: SourceAsk): Promise<Found>;
}

/** A call that did nothing, with the reason and what helps. */
export class BrainRefusal extends Error {
    constructor(
        message: string,
        readonly fix: string | null = null
    ) {
        super(message);
        this.name = "BrainRefusal";
    }
}
