import type { Detector } from "./detector";
import { DETECTORS } from "./detectors";
import { PROPERTIES } from "./marks";
import { sayProved } from "./prove/proved";
import type { Ran, ReadingsFile } from "./run";
import { type ReadingRow, rowOf } from "./say";
import { SCIENCE_IDS, type ScienceCard, type ScienceId, sayEvidence, scienceOf, sourcesOf } from "./science";

/**
 * read: this movie has values. nothing: it was looked for and not found. missing: it could not be looked for.
 * reader: a person or a model marks it on the words. card: no part of this program reads it, and the card says why to care.
 */
export const CLUE_STATES = ["read", "nothing", "missing", "reader", "card"] as const;
export type ClueState = (typeof CLUE_STATES)[number];

/** A sign that somebody can look for, with what research says of it and what this movie shows of it. */
export interface Clue extends Pick<ScienceCard, "title" | "shows" | "showsNot" | "strength" | "belief"> {
    id: ScienceId;
    state: ClueState;
    /** Why there is no value; null when there is one. */
    because: string | null;
    /** The evidence in one line: how large the difference is, and in how many studies. */
    evidence: string;
    usualCauses: string[];
    needs: string[];
    /** How each detector of it decides, in the words of the rule that ran, and how often that was right. */
    rules: Array<{ detector: string; title: string; say: string; proof: string[] }>;
    rows: ReadingRow[];
    /** How many of the rows stand further off than chance explains. */
    standOut: number;
    sources: Array<{
        authors: string;
        year: number;
        title: string;
        url: string;
        read: "full" | "part" | "abstract";
        /** The sentences that the card rests on, with their place. */
        quotes: Array<{ where: string; quote: string }>;
    }>;
}

const MARKED = new Set<ScienceId>(Object.values(PROPERTIES).map(({ card }) => card));

const readersOf = (id: ScienceId): Detector[] => DETECTORS.filter(({ science }) => science === id);

function stateOf(id: ScienceId, own: readonly Detector[], file: ReadingsFile | null, rows: number) {
    if (own.length === 0) {
        return MARKED.has(id)
            ? { state: "reader" as const, because: "a person or a model marks it on the words" }
            : { state: "card" as const, because: "no part of this program reads it" };
    }

    if (rows > 0) {
        return { state: "read" as const, because: null };
    }

    const ran = file?.ran.filter(({ detector }) => own.some((entry) => entry.id === detector)) ?? [];
    return ran.some(({ answer }) => answer === "nothing")
        ? { state: "nothing" as const, because: "it was looked for and not found" }
        : { state: "missing" as const, because: whyMissing(ran, file) };
}

const whyMissing = (ran: readonly Ran[], file: ReadingsFile | null): string =>
    [...new Set(ran.flatMap(({ because }) => because ?? []))].join("; ") ||
    (file ? "the last run did not look for it" : "nothing was measured yet");

export function clueOf(id: ScienceId, file: ReadingsFile | null = null): Clue {
    const card = scienceOf(id);
    const { title, shows, showsNot, strength, belief, usualCauses, needs } = card;
    const own = readersOf(id);
    const rows = (file?.readings ?? [])
        .filter(({ detector }) => own.some((entry) => entry.id === detector.id))
        .map((reading) => rowOf(reading, file?.baselines ?? []));
    return {
        id,
        title,
        ...stateOf(id, own, file, rows.length),
        shows,
        showsNot,
        strength,
        evidence: sayEvidence(card),
        belief,
        usualCauses,
        needs,
        rules: own.map((detector) => ({
            detector: detector.id,
            title: detector.title,
            say: detector.rule.say,
            proof: sayProved(detector),
        })),
        rows,
        standOut: rows.filter((row) => row.standsOut).length,
        sources: sourcesOf(card),
    };
}

/** Every clue that this program knows: the ones with values first, and the ones that nobody reads last. */
export function cluesOf(file: ReadingsFile | null): Clue[] {
    const clues = SCIENCE_IDS.map((id) => clueOf(id, file));
    return CLUE_STATES.flatMap((state) =>
        clues.filter((clue) => clue.state === state).sort((a, b) => b.standOut - a.standOut)
    );
}
