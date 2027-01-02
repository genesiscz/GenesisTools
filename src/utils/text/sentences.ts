/** A sentence that is longer than the limit is cut at spaces, and a word that is longer at the limit. */
function cutLong(sentence: string, maxChars: number): string[] {
    const parts: string[] = [];
    let rest = sentence;

    while (rest.length > maxChars) {
        const space = rest.lastIndexOf(" ", maxChars);
        const at = space > 0 ? space : maxChars;
        parts.push(rest.slice(0, at).trim());
        rest = rest.slice(at).trim();
    }

    return rest ? [...parts, rest] : parts;
}

/** A text in parts of at most `maxChars` characters, cut between sentences where it can be. */
export function splitAtSentences(text: string, maxChars: number): string[] {
    if (text.length <= maxChars) {
        return [text];
    }

    const sentences = Array.from(new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text), (part) =>
        part.segment.trim()
    ).filter(Boolean);
    const parts: string[] = [];

    for (const piece of sentences.flatMap((sentence) => cutLong(sentence, maxChars))) {
        const last = parts.at(-1);

        if (last !== undefined && last.length + 1 + piece.length <= maxChars) {
            parts[parts.length - 1] = `${last} ${piece}`;
        } else {
            parts.push(piece);
        }
    }

    return parts;
}
