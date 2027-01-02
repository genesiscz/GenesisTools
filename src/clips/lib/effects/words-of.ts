import type { FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { layoutAt, onCanvas } from "../layout";
import type { ClipContext } from "../proposals";
import { foldChat } from "../words";

export type WordFact = FactOf<"word">;

export const wordsOf = (facts: FactsFile): WordFact[] =>
    factsOf(facts, "word")
        .filter((word) => word.text.trim() !== "")
        .sort((a, b) => a.fromSec - b.fromSec);

/** A word as it is counted and compared: no case, no accent, no punctuation around it. */
export const plainWord = (text: string) => foldChat(text).replace(/[^\p{L}\p{N}]+/gu, "");

/** The short words that an effect writes into the picture, in the language of the clip. */
const LABELS = {
    cs: {
        writtenBefore: "napsáno o {n} s dřív",
        hours: "za {n} h streamu",
        recordings: "v {n} z {m} záznamů",
        inner: "vnitřní hlas",
        before: "PŘED",
        after: "PO",
        earlier: "o {n} dřív",
        true: "FAKT",
        false: "NENÍ PRAVDA",
        source: "zdroj",
        next: "2. DÍL",
        episode: "DÍL",
    },
    sk: {
        writtenBefore: "napísané o {n} s skôr",
        hours: "za {n} h streamu",
        recordings: "v {n} z {m} záznamov",
        inner: "vnútorný hlas",
        before: "PRED",
        after: "PO",
        earlier: "o {n} skôr",
        true: "FAKT",
        false: "NIE JE PRAVDA",
        source: "zdroj",
        next: "2. DIEL",
        episode: "DIEL",
    },
    en: {
        writtenBefore: "written {n} s before",
        hours: "in {n} h of stream",
        recordings: "in {n} of {m} recordings",
        inner: "inner voice",
        before: "BEFORE",
        after: "AFTER",
        earlier: "{n} earlier",
        true: "TRUE",
        false: "NOT TRUE",
        source: "source",
        next: "PART 2",
        episode: "EPISODE",
    },
} as const;

export type Label = keyof (typeof LABELS)["en"];

export function label(language: string | null, key: Label, values: Record<string, string | number> = {}): string {
    const table: Record<Label, string> = language === "cs" || language === "sk" ? LABELS[language] : LABELS.en;
    return Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), table[key]);
}

/** A number as the language writes it: 2,3 in Czech and Slovak. */
export const decimal = (value: number, language: string | null) =>
    value.toLocaleString(language === "cs" || language === "sk" ? "cs-CZ" : "en-US", { maximumFractionDigits: 1 });

/** Where the person's head is in the finished picture at a moment, or null when no head was seen around then. */
export function headOnCanvas(facts: FactsFile, context: ClipContext, atSec: number) {
    const head = factsOf(facts, "head")
        .filter((fact) => Math.abs(fact.atSec - atSec) <= 0.6)
        .sort((a, b) => Math.abs(a.atSec - atSec) - Math.abs(b.atSec - atSec))[0];

    if (!head) {
        return null;
    }

    const span = layoutAt(context.layout, head.atSec);
    return onCanvas({ box: head.box, span, source: context.source, canvas: context.canvas });
}
