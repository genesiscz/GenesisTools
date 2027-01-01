/** What stands above or below the line, so that it keeps its meaning without markup: 10⁹ is never 109, and CO₂ is not CO2 metres. */

const RAISED: Record<string, string> = {
    ...{ 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹" },
    ...{ "+": "⁺", "-": "⁻", "−": "⁻", "–": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ" },
};
const LOWERED: Record<string, string> = {
    ...{ 0: "₀", 1: "₁", 2: "₂", 3: "₃", 4: "₄", 5: "₅", 6: "₆", 7: "₇", 8: "₈", 9: "₉" },
    ...{ "+": "₊", "-": "₋", "−": "₋", "–": "₋", "=": "₌", "(": "₍", ")": "₎" },
};
/** "19th", "Mlle", "Brand™": the letters only stand higher there. */
const ONLY_HIGHER = /^(st|nd|rd|th|e|er|re|ère|ème|lle|me|o|tm|sm|®|™|©)$/i;
const NOTE_MARK = /^(?:\[.*\]|\(\d{1,3}\)|[*†‡§¶]+)$/;
const NOTE_NUMBER = /^(?:\d{1,3}(?:[,\s–-]+\d{1,3})*|[a-z])$/;
/** A small number behind one of these words belongs to it: "metres²". Behind another long word it is a note. */
const MEASURED = /^(met(re|er)s?|metr\p{L}*|feet|foot|miles?|inch(es)?|yards?|seconds?|sekund\p{L}*)$/iu;
const MOST_RAISED = 12;

/** The number of a footnote is no part of the sentence, and it must not look like a power. */
function isNote(before: string, text: string): boolean {
    if (NOTE_MARK.test(text)) {
        return true;
    }

    const word = /\p{L}+$/u.exec(before)?.[0] ?? "";
    return NOTE_NUMBER.test(text) && (/[.,;:!?"”’]$/.test(before) || (word.length >= 4 && !MEASURED.test(word)));
}

export function shifted({
    before,
    text: inner,
    is,
    note = false,
}: {
    /** What the page says up to here. */
    before: string;
    text: string;
    is: "raised" | "lowered";
    /** The markup calls it a note, or it is a link to one. */
    note?: boolean;
}): string {
    const text = inner.trim();
    const isRaised = is === "raised";

    if (text === "" || (isRaised && (note || isNote(before, text)))) {
        return "";
    }

    if (text.length > MOST_RAISED || (isRaised && ONLY_HIGHER.test(text))) {
        return text;
    }

    const signs = isRaised ? RAISED : LOWERED;

    if ([...text].every((sign) => Object.hasOwn(signs, sign))) {
        return [...text].map((sign) => signs[sign]).join("");
    }

    const mark = isRaised ? "^" : "_";
    return text.length === 1 ? mark + text : `${mark}(${text})`;
}
