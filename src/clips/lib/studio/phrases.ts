import type { SpokenWord } from "@genesiscz/utils/ai/types";

/** The lines of a written sentence for the captions: a line ends where a thought does, and no word stands alone. */

/** Letters of a line that a person reads at a glance, and the most that one may have. */
const GOOD = 20;
const MOST = 30;
const LEAST = 7;

/** Words that belong to the one after them. A line never ends with them. */
const LEANS_ON_NEXT: ReadonlySet<string> = new Set(
    (
        "a an the of in to for from at by with on into over and or but so than as is are was it its it's isn't doesn't can could would will do does not no you your this that that's these how many much more most very just only each every " +
        "i o u v ve k ke s se z ze na do od po za pro pod nad před při přes bez mezi že ale aby když jak kolik tak ten ta to ty tenhle tahle toto si ti by je jsou jen až než víc každý každá každé v každém není nebo proč proto ani už co či či kteří který která které sa sú len ako prečo koľko ktoré ktorý"
    ).split(" ")
);
/** Words that belong to the one before them: "500 tonnes | of water". */
const LEANS_BACK: ReadonlySet<string> = new Set(["of", "se", "si", "sa", "ago", "up", "down", "back"]);

const plain = (word: string) => word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
const lastOf = (word: string) => plain(word.split(" ").at(-1) ?? "");
const firstOf = (word: string) => plain(word.split(" ")[0] ?? "");
const endsSentence = (word: string) => /[.!?…]["“”'»)]*$/u.test(word);
const endsPart = (word: string) => /[,;:]["“”'»)]*$/u.test(word);

/** How bad it is to end a line between two words. */
function tear(before: SpokenWord, after: SpokenWord): number {
    const leans = LEANS_ON_NEXT.has(lastOf(before.word)) || /\d$/.test(lastOf(before.word));
    return (endsPart(before.word) ? -0.7 : 0) + (leans ? 1 : 0) + (LEANS_BACK.has(firstOf(after.word)) ? 0.8 : 0);
}

const textOf = (words: readonly SpokenWord[]) => words.map(({ word }) => word).join(" ");

function shape(line: readonly SpokenWord[]): number {
    const letters = textOf(line).length;

    if (letters > MOST && line.length > 1) {
        return Number.POSITIVE_INFINITY;
    }

    return ((letters - GOOD) / GOOD) ** 2 + (letters < LEAST ? 0.6 : 0);
}

/** The best way to lay one sentence out in lines, over all ways there are. */
function bestLines(words: readonly SpokenWord[]): SpokenWord[][] {
    const best: Array<{ cost: number; from: number }> = [{ cost: 0, from: 0 }];

    for (let to = 1; to <= words.length; to++) {
        let choice = { cost: Number.POSITIVE_INFINITY, from: to - 1 };

        for (let from = 0; from < to; from++) {
            const [before, after] = [words[from - 1], words[from]];
            const cost =
                (best[from]?.cost ?? 0) +
                shape(words.slice(from, to)) +
                (before && after ? tear(before, after) + 0.12 : 0);

            if (cost < choice.cost) {
                choice = { cost, from };
            }
        }

        best.push(choice);
    }

    const lines: SpokenWord[][] = [];

    for (let to = words.length; to > 0; to = best[to]?.from ?? 0) {
        lines.unshift(words.slice(best[to]?.from ?? 0, to));
    }

    return lines;
}

export interface PhraseLine {
    text: string;
    start: number;
    end: number;
}

/** The lines of everything that is said in a scene. A line stands until the next one comes. */
export function phraseLines(words: readonly SpokenWord[], seconds: number): PhraseLine[] {
    const sentences: SpokenWord[][] = [];

    for (const word of words) {
        const open = sentences.at(-1);

        if (open && !endsSentence(open.at(-1)?.word ?? "")) {
            open.push(word);
        } else {
            sentences.push([word]);
        }
    }

    const lines = sentences.flatMap(bestLines);
    return lines.map((line, index) => ({
        text: textOf(line),
        start: line[0]?.start ?? 0,
        end: lines[index + 1]?.[0]?.start ?? seconds,
    }));
}
