import type { Span } from "./channel";
import type { SaidWord } from "./detector";
import { placeOf } from "./exchange";
import type { ScienceId } from "./science";

/** What a reader can say about words. A mark is no reading: it has no value and no error. */
export const PROPERTIES = {
    replies: { asks: "Does the answer reply to the question?", card: "question-answered" },
    "replies-partly": { asks: "Does the answer reply to a part of the question only?", card: "evasion" },
    "no-reply": { asks: "Does the answer leave the question without a reply?", card: "evasion" },
    "can-be-checked": {
        asks: "Does it name a person, a place, a time or a record that somebody could check?",
        card: "verifiable-details",
    },
    "does-not-fit": { asks: "Do these two passages not fit together?", card: "contradiction" },
    "differs-from-record": { asks: "Does it differ from a record that you can link to?", card: "outside-evidence" },
} as const satisfies Record<string, { asks: string; card: ScienceId }>;

export type PropertyId = keyof typeof PROPERTIES;
export const PROPERTY_IDS = Object.keys(PROPERTIES) as [PropertyId, ...PropertyId[]];

export type Writer = { kind: "person" } | { kind: "model"; model: string };

export interface Passage extends Span {
    quote: string;
    speaker: string | null;
}

export interface Mark {
    id: string;
    property: PropertyId;
    passages: Passage[];
    by: Writer;
    /** Whether a person agreed with it; null: nobody said. */
    agreed: boolean | null;
    /** The record that it differs from. */
    source?: string;
}

export interface MarkDraft {
    property: PropertyId;
    quotes: ReadonlyArray<{ quote: string; within?: Span }>;
    source?: string;
    agreed?: boolean;
}

export interface Dropped {
    draft: MarkDraft;
    because: string;
}

const passagesOf = (property: PropertyId) => (property === "does-not-fit" ? 2 : 1);

function refusal({ property, quotes, source }: MarkDraft, by: Writer): string | null {
    if (quotes.length !== passagesOf(property)) {
        return `"${property}" needs ${passagesOf(property)} ${passagesOf(property) === 1 ? "quote" : "quotes"}`;
    }

    if (property !== "differs-from-record") {
        return null;
    }

    if (by.kind !== "person") {
        return "only a person can say that words differ from a record";
    }

    return source && /^https?:\/\/\S+$/u.test(source) ? null : "it needs the link of the record";
}

/** Marks whose every quote somebody really said; the others are dropped with the reason. */
export function marksFrom(
    drafts: readonly MarkDraft[],
    words: readonly SaidWord[],
    by: Writer
): { marks: Mark[]; dropped: Dropped[] } {
    const marks: Mark[] = [];
    const dropped: Dropped[] = [];

    for (const draft of drafts) {
        let because = refusal(draft, by);
        const passages: Passage[] = [];

        for (const { quote, within } of because ? [] : draft.quotes) {
            const place = placeOf(quote, words, within);

            if (!place) {
                because = `nobody said "${quote}"${within ? " there" : ""}`;
                break;
            }

            passages.push({ quote, ...place });
        }

        if (because) {
            dropped.push({ draft, because });
            continue;
        }

        marks.push({
            id: `${draft.property}/${passages[0].fromSec.toFixed(2)}`,
            property: draft.property,
            passages,
            by,
            agreed: draft.agreed ?? null,
            ...(draft.source ? { source: draft.source } : {}),
        });
    }

    return { marks, dropped };
}
