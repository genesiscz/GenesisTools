/** Text with the words of a search marked (M2-20): the search page and the grid titles draw matches the same way. */
import { highlightParts, type TextPart } from "@app/work/ui/features/views/search-model";

export function Marked({ parts }: { parts: TextPart[] }) {
    return (
        <>
            {parts.map((part, at) =>
                part.hit ? (
                    <mark
                        key={at}
                        className="rounded-sm bg-[color-mix(in_oklch,var(--primary)_28%,transparent)] px-0.5 text-inherit"
                    >
                        {part.text}
                    </mark>
                ) : (
                    <span key={at}>{part.text}</span>
                )
            )}
        </>
    );
}

/** The text as it is when no word is given, so a row without a search renders no extra spans. */
export function MarkedText({ text, words }: { text: string; words: readonly string[] }) {
    return words.length === 0 ? text : <Marked parts={highlightParts(text, words)} />;
}
