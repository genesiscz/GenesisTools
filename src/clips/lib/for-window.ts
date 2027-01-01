const COMMAND = /\btools (?:clips|recorder|video|transcribe)\b/;
/** Where the part of a sentence begins that only explains the command. */
const ASIDE = /;|\(|, or /g;

function withoutCommand(sentence: string): string {
    const command = sentence.search(COMMAND);

    if (command < 0) {
        return sentence;
    }

    const before = sentence.slice(0, command);
    const aside = [...before.matchAll(ASIDE)].at(-1)?.index;
    return aside === undefined ? "" : `${before.slice(0, aside).trimEnd()}.`;
}

/**
 * The words of a refusal for a person in a window, who has no terminal: the sentence that names a command goes, and what
 * happened stays. The errors of the library are written for both, so this is the one place that knows the difference.
 */
export function wordsForWindow(message: string): string {
    if (!COMMAND.test(message)) {
        return message;
    }

    const kept = message
        .split(/(?<=[.!?])\s+/)
        .map(withoutCommand)
        .filter(Boolean)
        .join(" ");
    return kept || `${message.split(/[:;(`]/)[0].trim()}.`;
}
