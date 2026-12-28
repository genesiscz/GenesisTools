/** "vs. the fox" goes on after its dot, also when a name follows. */
const SHORT_WORD = /(?:^|\s)(?:vs|dr|mr|mrs|ms|st|sv|č|ep|no|např|tzv)\.\s*$/iu;
/** A cry before the sentence says nothing alone. */
const LEAST_LETTERS = 8;

/** What a title says first. Many of them are two sentences, and the second one is cut where a line ends. */
export function firstSentence(text: string, language = "en"): string {
    let said = "";

    for (const { segment } of new Intl.Segmenter(language, { granularity: "sentence" }).segment(text.trim())) {
        said += segment;

        if (said.trim().length >= LEAST_LETTERS && !SHORT_WORD.test(said)) {
            break;
        }
    }

    // "What?", "No!" and three dots stay as they are.
    return said.trim().replace(/(?<![.])[.,;:]$/u, "");
}
