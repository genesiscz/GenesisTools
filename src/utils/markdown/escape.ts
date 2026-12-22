/** Backslash-escapes every ASCII punctuation character, which CommonMark allows for each of them. */
export function escapeMarkdown(text: string): string {
    return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}
