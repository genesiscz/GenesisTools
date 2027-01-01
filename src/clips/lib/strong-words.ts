import { readFileSync } from "node:fs";
import { foldChat } from "./words";

/** The words of a chat, or of one who speaks, by their peaks: the places where many write the same word together. */

export interface Said {
    atSec: number;
    text: string;
    /** Tells two people apart. Absent: one person speaks, and each time that he says the word is a peak. */
    who?: string;
}

export interface WordPeaks {
    word: string;
    /** The second in which each peak begins. */
    peaks: number[];
}

const WINDOW_SEC = 10;
/** So many people write the word within the window, and it stands in so much of what is written there. */
const LEAST_PEOPLE = 3;
const LEAST_SHARE = 0.2;
/**
 * A word that a chat reacts with is written alone; one of a sentence is not. In a real chat of 14477 messages the words
 * fell into two groups with nothing between them: 0.55 and more of their messages, or 0.26 and less.
 */
const LEAST_ALONE = 0.4;
const WORD = /^\p{L}[\p{L}\p{M}\d_]*$|^\d{1,4}$/u;

/** "WW", "WWWW" and "ww" are one word, and so are "xd" and "XDDD". */
const keyOf = (word: string) => foldChat(word).replace(/(\p{L})\1+/gu, "$1");

const wordsOf = (text: string) =>
    text
        .split(/\s+/u)
        .filter((part) => !/^[@!]|:\/\//u.test(part))
        .map((part) => part.replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, ""))
        .filter((part) => WORD.test(part));

interface Row {
    at: number[];
    /** In so many of them the word is at least half of what is written. */
    alone: number;
    spelled: Map<string, number>;
}

/** Every page counts with this one, so two pages say the same number for the same word. */
export class WordBook {
    private readonly lines: readonly Said[];
    /** For each word: the lines with it, and how it is spelled. */
    private readonly index = new Map<string, Row>();

    constructor(lines: readonly Said[]) {
        this.lines = [...lines].sort((a, b) => a.atSec - b.atSec);

        for (const [at, { text }] of this.lines.entries()) {
            const words = wordsOf(text).map((word) => [keyOf(word), word] as const);

            for (const [key, word] of new Map(words)) {
                const row: Row = this.index.get(key) ?? { at: [], alone: 0, spelled: new Map() };
                row.at.push(at);
                row.alone += Number(words.filter(([other]) => other === key).length * 2 >= words.length);
                row.spelled.set(word, (row.spelled.get(word) ?? 0) + 1);
                this.index.set(key, row);
            }
        }
    }

    /** The peaks of a word, or of a few words that stand together. */
    peaksOf(word: string): number[] {
        const [only, ...more] = wordsOf(word);
        const folded = foldChat(word.trim());
        return this.peaksIn(
            more.length > 0
                ? this.lines.flatMap(({ text }, at) => (foldChat(text).includes(folded) ? [at] : []))
                : (this.index.get(keyOf(only ?? ""))?.at ?? [])
        );
    }

    /** The words that people react with, the ones with the most peaks first. `isName`: a viewer is never a word of a page. */
    strongest(most: number, isName: (word: string) => boolean = () => false): WordPeaks[] {
        return [...this.index.values()]
            .filter(({ at, alone }) => at.length >= LEAST_PEOPLE && alone / at.length >= LEAST_ALONE)
            .map(({ at, spelled }) => ({
                word: [...spelled].sort((a, b) => b[1] - a[1])[0][0],
                peaks: this.peaksIn(at),
                messages: at.length,
            }))
            .filter(({ word, peaks }) => peaks.length > 0 && !isName(word))
            .sort((a, b) => b.peaks.length - a.peaks.length || b.messages - a.messages)
            .slice(0, most)
            .map(({ word, peaks }) => ({ word, peaks }));
    }

    /** How many people wrote in each step of a recording. */
    people(durationSec: number, steps: number): number[] {
        const seen = Array.from({ length: steps }, () => new Set<string>());

        for (const { atSec, who = "" } of this.lines) {
            seen[Math.min(steps - 1, Math.floor((atSec / durationSec) * steps))]?.add(who);
        }

        return seen.map(({ size }) => size);
    }

    /** What most people wrote in one part, when it is a word that a chat reacts with. */
    loudestIn(
        fromSec: number,
        toSec: number,
        isName: (word: string) => boolean = () => false
    ): { word: string; count: number } | null {
        const counts = new Map<string, number>();

        for (const { text } of this.lines.filter(({ atSec }) => atSec >= fromSec && atSec < toSec)) {
            for (const key of new Set(wordsOf(text).map(keyOf))) {
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
        }

        for (const [key, count] of [...counts].sort((a, b) => b[1] - a[1])) {
            const row = this.index.get(key);
            const word = row && [...row.spelled].sort((a, b) => b[1] - a[1])[0][0];

            if (row && word && count >= LEAST_PEOPLE && row.alone / row.at.length >= LEAST_ALONE && !isName(word)) {
                return { word, count };
            }
        }

        return null;
    }

    private peaksIn(at: readonly number[]): number[] {
        const peaks: number[] = [];
        let last = Number.NEGATIVE_INFINITY;

        for (const [index, line] of at.entries()) {
            const { atSec, who } = this.lines[line];

            if (atSec - last < WINDOW_SEC) {
                // The same peak goes on.
                last = atSec;
                continue;
            }

            if (who !== undefined && !this.isTogether(at, index)) {
                continue;
            }

            peaks.push(atSec);
            last = atSec;
        }

        return peaks;
    }

    /** From this line on, enough people write the word in one window. */
    private isTogether(at: readonly number[], index: number): boolean {
        const first = at[index];
        const until = this.lines[first].atSec + WINDOW_SEC;
        const people = new Set<string>();
        let written = 0;
        let next = index;

        while (next < at.length && this.lines[at[next]].atSec <= until) {
            people.add(this.lines[at[next]].who ?? "");
            next += 1;
            written += 1;
        }

        let all = 0;

        for (let line = first; line < this.lines.length && this.lines[line].atSec <= until; line += 1) {
            all += 1;
        }

        return people.size >= LEAST_PEOPLE && written / all >= LEAST_SHARE;
    }
}

/** Peaks as one count for each step. */
export function countIn(peaks: readonly number[], stepSec: number, steps: number): number[] {
    const counts = new Array<number>(steps).fill(0);

    for (const atSec of peaks) {
        counts[Math.min(steps - 1, Math.floor(atSec / stepSec))] += 1;
    }

    return counts;
}

/** Who writes in a saved chat, folded, and the number of each emote at its site. Read as text, because the file is large. */
export function chatNames(path: string): { names: ReadonlySet<string>; emotes: ReadonlyMap<string, string> } {
    const text = readFileSync(path, "utf8");
    return {
        names: new Set([...text.matchAll(/"user":\{[^}]*?"name":"([^"]+)"/gu)].map(([, name]) => foldChat(name))),
        emotes: new Map(
            [...text.matchAll(/"emotes":\[([^\]]+)\]/gu)].flatMap(([, list]) =>
                [...list.matchAll(/"id":"([^"]+)","name":"([^"]+)"/gu)].map(([, id, name]) => [name, id] as const)
            )
        ),
    };
}
