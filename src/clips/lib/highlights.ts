import type { Why } from "./reasons";

/**
 * What a highlight is, named by what was heard or written. Where a sensor cannot tell two things apart, the name says
 * the wider one: a rage and a scream of joy are both a loud cry.
 */
export const HIGHLIGHTS = [
    { id: "failure", name: "a failure in the game" },
    { id: "line", name: "a funny line" },
    { id: "laugh", name: "a laugh" },
    { id: "surprise", name: "a surprise" },
    { id: "cry", name: "a loud cry" },
    { id: "gasp", name: "a gasp" },
    { id: "cheer", name: "a cheer" },
    { id: "loud", name: "a loud moment" },
] as const;
export type Highlight = (typeof HIGHLIGHTS)[number]["id"];

export const FUNNY_LINE_SIGNAL = "funny-line";

/** What a game says when something went wrong for him: a death, a lost round, a failed mission. */
const FAILURE = /\b(?:he died|he lost|mission failed|game is over|somebody is out|crash\w*)\b/iu;

const IS: Record<Highlight, (part: Why) => boolean> = {
    failure: ({ reason, say }) => reason === "game" && FAILURE.test(say),
    line: ({ signal }) => signal === FUNNY_LINE_SIGNAL,
    laugh: ({ reason, signal }) => reason === "laugh" || signal === "chat-laugh",
    surprise: ({ signal }) => signal === "chat-shock",
    cry: ({ signal }) => signal === "shout" || signal === "scream" || signal === "words-scream",
    gasp: ({ signal }) => signal === "gasp",
    cheer: ({ signal }) => signal === "chat-hype" || signal === "cheer",
    loud: ({ signal }) => signal === "loudness" || signal === "loud" || signal === "words-loud",
};

export const isFailureSay = (say: string): boolean => FAILURE.test(say);

/** The strongest part of each kind, from 0 to 1. A part that the taste switched off has no weight and counts still. */
export function strengthOf(why: readonly Why[], highlight: Highlight): number {
    return Math.max(0, ...why.filter(IS[highlight]).map(({ score }) => score));
}

export function highlightsOf(why: readonly Why[]): Highlight[] {
    const found = HIGHLIGHTS.map(({ id }) => id).filter((id) => why.some(IS[id]));
    // A loud second is the same sound as the cry or the laugh beside it.
    return found.length > 1 ? found.filter((id) => id !== "loud") : found;
}

export const highlightName = (id: Highlight): string => HIGHLIGHTS.find((row) => row.id === id)?.name ?? id;
