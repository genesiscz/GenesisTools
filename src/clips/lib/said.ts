import { dirname, join } from "node:path";
import { lineFixOf, projectPathFor, transcriptFixKey } from "@genesiscz/utils/recording-editor/project";
import { foldWord, transcriptFileSchema, wordSpans } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { z } from "zod";
import type { Fact, FactsFile } from "./facts";
import { heardListFor, listedForm } from "./heard-list";
import { readJsonFile } from "./json-file";
import { transcriptPathFor } from "./paths";
import { changedPairs, vanished } from "./said-pairs";
import { personOf } from "./same-person";

/**
 * The words of a clip as they are right now: its transcript, the corrections that the edit holds, and the words that a
 * person corrected for this streamer before. Every effect, check, title and window reads them from here. The saved
 * transcript and facts stay as they were heard.
 */

export const FROM_LIST = "from his list";

export interface SaidWord {
    fromSec: number;
    toSec: number;
    text: string;
    estimated: boolean;
}

export interface SaidLine {
    fromSec: number;
    toSec: number;
    text: string;
    words: SaidWord[];
    /** True: a person or an agent corrected it. */
    fixed: boolean | typeof FROM_LIST;
}

export type Fixes = Readonly<Record<string, string>>;

const fixesSchema = z.object({
    transcript: z.object({ fixes: z.record(z.string(), z.string()).default({}) }).optional(),
});

/** The corrections that the edit beside the movie holds. */
export function fixesOf(movie: string): Fixes {
    return readJsonFile(projectPathFor(movie), fixesSchema)?.transcript?.fixes ?? {};
}

const clipSchema = z.object({ streamer: z.string().nullable().optional() });

/** Whose clip a movie is, read from the clip.json beside it. */
export const streamerOfMovie = (movie: string): string | null =>
    personOf(readJsonFile(join(dirname(movie), "clip.json"), clipSchema)?.streamer ?? null);

const tokensOf = (text: string) => text.split(/\s+/u).filter(Boolean);
const round = (sec: number) => Math.round(sec * 1000) / 1000;

/** Pairs of positions that hold the same word, the longest such run (letters and accents count, case does not). */
function sameWords(before: readonly string[], after: readonly string[]): Array<[number, number]> {
    const at = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));

    for (let i = before.length - 1; i >= 0; i--) {
        for (let j = after.length - 1; j >= 0; j--) {
            at[i][j] = before[i] === after[j] ? at[i + 1][j + 1] + 1 : Math.max(at[i + 1][j], at[i][j + 1]);
        }
    }

    const pairs: Array<[number, number]> = [];

    for (let i = 0, j = 0; i < before.length && j < after.length; ) {
        if (before[i] === after[j]) {
            pairs.push([i++, j++]);
        } else if (at[i + 1][j] >= at[i][j + 1]) {
            i++;
        } else {
            j++;
        }
    }

    return pairs;
}

/** Words that share a stretch, each by its letters. */
function spread(tokens: readonly string[], from: number, to: number): SaidWord[] {
    const total = tokens.reduce((sum, token) => sum + token.length + 1, 0);
    let at = from;
    return tokens.map((text) => {
        const next = at + ((to - from) * (text.length + 1)) / total;
        const word = { fromSec: round(at), toSec: round(next), text, estimated: true };
        at = next;
        return word;
    });
}

/** A new word between two that leave it no time takes this much of the one before. */
const LEAST_WORD_SEC = 0.05;

/**
 * The words of a corrected line. A word that did not change keeps its own second, and a changed one takes the second of
 * the word that it replaces. Only when the number of words differs are the new ones spread over the time of the old.
 */
export function alignWords(
    old: readonly SaidWord[],
    text: string,
    line: { fromSec: number; toSec: number }
): SaidWord[] {
    const tokens = tokensOf(text);
    const pairs = sameWords(
        old.map((word) => foldWord(word.text)),
        tokens.map(foldWord)
    );
    const out: SaidWord[] = [];
    let [i, j] = [0, 0];

    for (const [oldAt, newAt] of [...pairs, [old.length, tokens.length] as [number, number]]) {
        const gone = old.slice(i, oldAt);
        const came = tokens.slice(j, newAt);

        if (came.length === gone.length) {
            out.push(...gone.map((word, index) => ({ ...word, text: came[index] })));
        } else if (came.length > 0) {
            let from = gone[0]?.fromSec ?? out.at(-1)?.toSec ?? line.fromSec;
            const to = gone.at(-1)?.toSec ?? old[oldAt]?.fromSec ?? line.toSec;
            const before = out.at(-1);
            const needs = came.length * LEAST_WORD_SEC;

            if (to - from < needs && before) {
                from = Math.max(before.fromSec + LEAST_WORD_SEC, to - needs);
                before.toSec = round(from);
            }

            out.push(...spread(came, from, Math.max(to, from + LEAST_WORD_SEC)));
        }

        if (oldAt < old.length) {
            // The same word, written as the correction writes it: its capital or its full stop can be new.
            out.push({ ...old[oldAt], text: tokens[newAt] });
        }

        [i, j] = [oldAt + 1, newAt + 1];
    }

    return out;
}

/**
 * The lines of the clip, or null when nobody wrote its words down. `facts` are the saved ones: their word times were
 * corrected by the sound, so they win over the times of the transcript.
 */
export function saidLines(
    movie: string,
    { fixes = fixesOf(movie), facts }: { fixes?: Fixes; facts?: FactsFile | null } = {}
): SaidLine[] | null {
    const transcript = readJsonFile(transcriptPathFor(movie), transcriptFileSchema);

    if (!transcript) {
        return null;
    }

    const segments = [...transcript.segments].sort((a, b) => a.start - b.start);
    const durationSec = facts?.durationSec ?? Number.POSITIVE_INFINITY;
    const own = segments.map((segment) =>
        wordSpans(segment).flatMap((word): SaidWord[] =>
            word.word.trim() && word.start < durationSec
                ? [{ fromSec: word.start, toSec: word.end, text: word.word.trim(), estimated: word.estimated }]
                : []
        )
    );
    const timed = (facts?.facts ?? [])
        .flatMap((fact) => (fact.kind === "word" ? [fact] : []))
        .sort((a, b) => a.fromSec - b.fromSec);
    const isSameList = timed.length === own.reduce((sum, words) => sum + words.length, 0);
    const listed = heardListFor(streamerOfMovie(movie), transcriptPathFor(movie));
    const owned = new Set(segments.map((segment) => transcriptFixKey(segment.start)));
    let at = 0;

    return segments.flatMap((segment, index): SaidLine[] => {
        const base = isSameList
            ? own[index].map(({ text }) => {
                  const { fromSec, toSec, estimated } = timed[at++];
                  return { fromSec, toSec, text, estimated };
              })
            : own[index];
        const fix = lineFixOf(fixes, segment.start, owned);
        const said = (fix ?? segment.text).replace(/\s+/gu, " ").trim();
        const line = { fromSec: segment.start, toSec: segment.end };

        if (!said) {
            return [];
        }

        if (fix !== undefined) {
            return [{ ...line, text: said, words: alignWords(base, fix, line), fixed: true }];
        }

        const words = base.map((word) => ({ ...word, text: listedForm(listed, word.text) }));
        const changed = words.some((word, i) => word.text !== base[i].text);
        const text = changed
            ? tokensOf(said)
                  .map((token) => listedForm(listed, token))
                  .join(" ")
            : said;
        return [{ ...line, text, words, fixed: changed ? FROM_LIST : false }];
    });
}

/**
 * The saved facts with the words as they are now. The transcript can have changed since the scan, so the words are
 * always made from it; without a transcript the scanned ones stand.
 */
export function currentFacts(facts: FactsFile, movie: string, fixes: Fixes = fixesOf(movie)): FactsFile {
    if (!facts.facts.some((fact) => fact.kind === "word")) {
        return facts;
    }

    const lines = saidLines(movie, { fixes, facts });

    if (!lines) {
        return facts;
    }

    const words = lines
        .flatMap((line) => line.words)
        .filter((word) => word.fromSec < facts.durationSec)
        .map(
            ({ fromSec, toSec, text, estimated }): Fact => ({
                kind: "word",
                fromSec: round(Math.max(0, fromSec)),
                toSec: round(Math.min(facts.durationSec, Math.max(fromSec, toSec))),
                text,
                estimated,
            })
        );
    return { ...facts, facts: [...facts.facts.filter((fact) => fact.kind !== "word"), ...words] };
}

/** The wrong words that the corrections of the edit took out of the clip, each with the word that stands there now. */
export function correctedWords(movie: string): Map<string, string> {
    const fixes = fixesOf(movie);

    if (Object.keys(fixes).length === 0) {
        return new Map();
    }

    const before = saidLines(movie, { fixes: {} })?.flatMap((line) => line.words) ?? [];
    const after = saidLines(movie, { fixes })?.flatMap((line) => line.words) ?? [];
    return vanished(changedPairs(before, after), after);
}
