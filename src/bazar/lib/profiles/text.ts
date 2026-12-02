import type { FoldRule } from "@app/bazar/lib/profiles/types";
import { removeDiacritics } from "@genesiscz/utils/string";

/**
 * Folded text that remembers where each character came from, so a match on the folded form can be quoted
 * as the listing wrote it. starts[i] and ends[i] are the range of the original text behind text[i].
 */
export interface FoldedText {
    readonly original: string;
    readonly text: string;
    readonly starts: readonly number[];
    readonly ends: readonly number[];
}

/**
 * Czech and Slovak spellings folded to one Czech form. They run on lower-case text without diacritics,
 * so "Predám", "predam" and "prodám" all become "prodam".
 */
export const CZECH_SLOVAK_FOLD: readonly FoldRule[] = [
    { pattern: /\s+/g, replace: " " },
    { pattern: /\bpredam\b/g, replace: "prodam" },
    { pattern: /\bpredavam\b/g, replace: "prodavam" },
    { pattern: /\bkupim\b/g, replace: "koupim" },
    { pattern: /\bhladam\b/g, replace: "hledam" },
    { pattern: /\bkonzola\b/g, replace: "konzole" },
    { pattern: /\bkonzolu\b/g, replace: "konzoli" },
    { pattern: /\bnefunkcn[aey]\b/g, replace: "nefunkcni" },
    { pattern: /\bna diely\b/g, replace: "na dily" },
    { pattern: /\bprenajom\b/g, replace: "pronajem" },
    { pattern: /\bpozicovna\b/g, replace: "pujcovna" },
    { pattern: /\bpozicam\b/g, replace: "zapujcim" },
    { pattern: /\bpredan[eya]\b/g, replace: "prodano" },
    { pattern: /\brezervovan[ea]\b/g, replace: "rezervovano" },
    { pattern: /\bzdielanie\b/g, replace: "sdileni" },
    { pattern: /\bsluchadla\b/g, replace: "sluchatka" },
    { pattern: /\biba vymena\b/g, replace: "pouze vymena" },
    { pattern: /\bnie ?je\b/g, replace: "neni" },
];

function expandReplacement(replace: string, match: RegExpExecArray): string {
    return replace.replace(/\$(\d|&)/g, (_token, group: string) => {
        if (group === "&") {
            return match[0];
        }

        return match[Number(group)] ?? "";
    });
}

function globalCopy(pattern: RegExp): RegExp {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    return new RegExp(pattern.source, flags);
}

function applyRule(folded: FoldedText, rule: FoldRule): FoldedText {
    const regex = globalCopy(rule.pattern);
    if (!regex.test(folded.text)) {
        return folded;
    }

    regex.lastIndex = 0;
    let text = "";
    const starts: number[] = [];
    const ends: number[] = [];
    let cursor = 0;

    for (let match = regex.exec(folded.text); match !== null; match = regex.exec(folded.text)) {
        if (match[0].length === 0) {
            regex.lastIndex++;
            continue;
        }

        const from = match.index;
        const to = from + match[0].length;

        for (let i = cursor; i < from; i++) {
            text += folded.text[i];
            starts.push(folded.starts[i]);
            ends.push(folded.ends[i]);
        }

        const replacement = expandReplacement(rule.replace, match);
        const spanStart = folded.starts[from];
        const spanEnd = folded.ends[to - 1];

        // One map entry per UTF-16 code unit: regex indices count code units, so an emoji takes two entries.
        for (let i = 0; i < replacement.length; i++) {
            text += replacement[i];
            starts.push(spanStart);
            ends.push(spanEnd);
        }

        cursor = to;
    }

    for (let i = cursor; i < folded.text.length; i++) {
        text += folded.text[i];
        starts.push(folded.starts[i]);
        ends.push(folded.ends[i]);
    }

    return { original: folded.original, text, starts, ends };
}

/**
 * Lower case and no diacritics, one original code point at a time, so every folded character keeps its source. The
 * maps hold one entry per UTF-16 code unit of the folded text, the unit regex indices count in.
 */
function baseFold(original: string): FoldedText {
    let text = "";
    const starts: number[] = [];
    const ends: number[] = [];
    let offset = 0;

    for (const char of original) {
        const folded = removeDiacritics(char.toLowerCase());

        for (let i = 0; i < folded.length; i++) {
            text += folded[i];
            starts.push(offset);
            ends.push(offset + char.length);
        }

        offset += char.length;
    }

    return { original, text, starts, ends };
}

/** Folds text and keeps the map back to the original characters. */
export function foldWithMap(original: string, rules: readonly FoldRule[]): FoldedText {
    let folded = baseFold(original);

    for (const rule of rules) {
        folded = applyRule(folded, rule);
    }

    return folded;
}

/** Lower case, removeDiacritics, then each fold rule in order. */
export function fold(text: string, rules: readonly FoldRule[]): string {
    return foldWithMap(text, rules).text;
}

/** The original text behind the folded range [start, end), as the listing wrote it. */
export function quoteSpan(folded: FoldedText, span: { start: number; end: number }): string {
    if (span.end <= span.start || span.start >= folded.text.length) {
        return "";
    }

    const from = folded.starts[span.start];
    const to = folded.ends[Math.min(span.end, folded.text.length) - 1];
    return folded.original.slice(from, to).trim();
}
