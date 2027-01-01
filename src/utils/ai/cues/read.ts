import {
    type CueId,
    HELD_CUES,
    HELD_IDS,
    type HeldCue,
    isHeldCue,
    MANNERS,
    type MannerKind,
    PAUSE_SEC,
    SOUND_CUES,
    SOUND_IDS,
    type SoundCue,
    type Strength,
    TIGHT_SEC,
} from "./catalog";

/** How a stretch is spoken. What is not named is as the voice speaks by itself. */
export type Manner = Partial<Record<MannerKind, { cue: HeldCue; strength: Strength }>>;

export interface SpokenPiece {
    is: "speech";
    text: string;
    manner: Manner;
    /** The longest silence in it, in seconds. Null: as the voice makes it. */
    tight: number | null;
    /** The words that count, as places in `text`. */
    stressed: ReadonlyArray<{ from: number; to: number }>;
}

export type CuePiece = SpokenPiece | { is: "pause"; seconds: number } | { is: "sound"; cue: SoundCue };

export interface CuedText {
    /** Nothing in it is a cue, so the text goes to a voice as it was written. */
    isPlain: boolean;
    pieces: CuePiece[];
    /** Each cue that stands in it, once. */
    cues: CueId[];
    /** What stands in brackets like a cue and is none, so the voice reads it aloud. */
    strange: string[];
}

type Order =
    | { is: "piece"; piece: Exclude<CuePiece, SpokenPiece> }
    | { is: "hold"; cue: HeldCue; strength: Strength }
    | { is: "tight"; seconds: number }
    /** Null: everything that holds. */
    | { is: "end"; kind: MannerKind | "tight" | null };

const BRACKETS = /\[([^[\]\n]{1,60})\]/g;
/** Not "**bold**", not "2 * 3" and not "*.ts". */
const STARS = /(?<![\p{L}\p{N}*])\*(?=[\p{L}\p{N}"„“])([^*\n]{0,120}[^\s*])\*(?![\p{L}\p{N}*])/gu;
const SECONDS = String.raw`(\d+(?:[.,]\d+)?)\s*(ms|s|sec|secs|second|seconds)?`;
const PAUSE = new RegExp(`^(?:(short|long) )?(?:pause|break)(?: ${SECONDS})?$`);
const TIGHT = new RegExp(`^tight(?: ${SECONDS})?$`);
/** "[INFO]", "[1]" and "[x]" are text that somebody wrote for another reason. */
const LOOKS_LIKE_A_CUE = /^\/?[a-z][a-z'-]+(?:,? [a-z0-9.,'-]+){0,3}$/;

const NAMES: ReadonlyMap<string, HeldCue | SoundCue> = new Map([
    ...HELD_IDS.flatMap((id) => [id, ...HELD_CUES[id].also].map((name) => [name, id] as const)),
    ...SOUND_IDS.flatMap((id) => [id, ...SOUND_CUES[id].also].map((name) => [name, id] as const)),
]);
const STRENGTH_WORDS: ReadonlyMap<string, Strength> = new Map([
    ["slightly", "slightly"],
    ["a little", "slightly"],
    ["a bit", "slightly"],
    ["very", "very"],
    ["really", "very"],
    ["extremely", "very"],
]);

function secondsOf(amount: string, unit: string | undefined): number {
    const value = Number(amount.replace(",", "."));
    return unit === "ms" ? value / 1000 : value;
}

function orderOf(words: string): Order | null {
    const pause = PAUSE.exec(words);

    if (pause) {
        const [, size, amount, unit] = pause;
        const asked = amount
            ? secondsOf(amount, unit)
            : PAUSE_SEC[size === "short" || size === "long" ? size : "plain"];
        return { is: "piece", piece: { is: "pause", seconds: Math.min(PAUSE_SEC.most, asked) } };
    }

    const tight = TIGHT.exec(words);

    if (tight) {
        return { is: "tight", seconds: tight[1] ? secondsOf(tight[1], tight[2]) : TIGHT_SEC };
    }

    if (words === "normal" || words === "/") {
        return { is: "end", kind: null };
    }

    if (words === "/tight") {
        return { is: "end", kind: "tight" };
    }

    const [, by, name] = /^(?:(slightly|a little|a bit|very|really|extremely) )?(.+)$/.exec(words) ?? [];
    const cue = NAMES.get((name ?? "").replace(/^\//, ""));

    if (!cue) {
        return null;
    }

    if (!isHeldCue(cue)) {
        return { is: "piece", piece: { is: "sound", cue } };
    }

    return words.startsWith("/")
        ? { is: "end", kind: HELD_CUES[cue].kind }
        : { is: "hold", cue, strength: STRENGTH_WORDS.get(by ?? "") ?? "plain" };
}

/** Everything between two brackets, or null when one word of it is no cue: then the whole of it is text. */
function ordersOf(inside: string): Order[] | null {
    const parts = inside
        .toLowerCase()
        // A comma before a digit is a decimal one: "[pause 0,5s]".
        .split(/,\s*(?=[a-z/])/)
        .map((part) => part.trim().replace(/\s+/g, " "));
    const orders = parts.map(orderOf);
    return orders.every((order) => order !== null) ? orders : null;
}

/** Takes the stars off and keeps the places of what stood between them. */
function withoutStars(text: string): Pick<SpokenPiece, "text" | "stressed"> {
    const stressed: Array<{ from: number; to: number }> = [];
    let plain = "";
    let at = 0;

    for (const match of text.matchAll(STARS)) {
        plain += text.slice(at, match.index);
        const words = match[1] ?? "";
        stressed.push({ from: plain.length, to: plain.length + words.length });
        plain += words;
        at = match.index + match[0].length;
    }

    return { text: plain + text.slice(at), stressed };
}

/** The spaces around a cue go with it, so "one [pause], two" is "one" and ", two" and never "one ". */
function tidied({ text, stressed }: Pick<SpokenPiece, "text" | "stressed">): Pick<SpokenPiece, "text" | "stressed"> {
    const lead = text.length - text.trimStart().length;
    return { text: text.trim(), stressed: stressed.map(({ from, to }) => ({ from: from - lead, to: to - lead })) };
}

const isSpoken = (text: string) => /[\p{L}\p{N}]/u.test(text);
/** It stands at the word before it, with no space. */
const CLOSES = /^[,.!?…;:)"“”»]/;

export function readCues(text: string): CuedText {
    const pieces: CuePiece[] = [];
    const cues = new Set<CueId>();
    const strange: string[] = [];
    let manner: Manner = {};
    let tight: number | null = null;
    let open = "";
    let hasBrackets = false;

    const close = () => {
        const words = tidied(withoutStars(open));

        if (!isSpoken(words.text)) {
            const last = pieces.findLast((piece): piece is SpokenPiece => piece.is === "speech");

            // A sign is no take of its own: "Really[pause]?" asks with the word before it. The first ones wait for a word.
            if (last && words.text) {
                last.text += CLOSES.test(words.text) ? words.text : ` ${words.text}`;
            }

            open = last ? "" : open.trim();
            return;
        }

        open = "";

        if (words.stressed.length > 0) {
            cues.add("emphasis");
        }

        pieces.push({ is: "speech", ...words, manner, tight });
    };

    let at = 0;

    for (const match of text.matchAll(BRACKETS)) {
        const inside = match[1] ?? "";
        const orders = ordersOf(inside);

        if (!orders) {
            if (LOOKS_LIKE_A_CUE.test(inside)) {
                strange.push(match[0]);
            }

            continue;
        }

        hasBrackets = true;
        open += text.slice(at, match.index);
        at = match.index + match[0].length;
        close();

        for (const order of orders) {
            if (order.is === "piece") {
                cues.add(order.piece.is === "pause" ? "pause" : order.piece.cue);
                pieces.push(order.piece);
            } else if (order.is === "tight") {
                cues.add("tight");
                tight = order.seconds;
            } else if (order.is === "hold") {
                cues.add(order.cue);
                manner = { ...manner, [HELD_CUES[order.cue].kind]: { cue: order.cue, strength: order.strength } };
            } else {
                const { kind } = order;
                tight = kind === null || kind === "tight" ? null : tight;
                manner = Object.fromEntries(
                    MANNERS.flatMap((held) =>
                        kind === null || held === kind || !manner[held] ? [] : [[held, manner[held]]]
                    )
                );
            }
        }
    }

    open += text.slice(at);
    close();
    return { isPlain: !hasBrackets && cues.size === 0, pieces, cues: [...cues], strange };
}

/** The cues that a text begins with, as they are written. */
export function openingCues(text: string): string {
    let end = 0;

    for (const match of text.matchAll(BRACKETS)) {
        if (text.slice(end, match.index).trim() || !ordersOf(match[1] ?? "")) {
            break;
        }

        end = match.index + match[0].length;
    }

    return text.slice(0, end);
}

/** What is spoken, without its cues: for captions, for a search and for a guess of the length. */
export function plainWords(text: string): string {
    const { isPlain, pieces } = readCues(text);

    if (isPlain) {
        return text;
    }

    return pieces
        .flatMap((piece) => (piece.is === "speech" ? [piece.text] : []))
        .join(" ")
        .replace(/ +(?=[,.!?…;:])/g, "");
}
