/**
 * A refusal in a person's words (V-11): the item by its title, never by its ref alone. The store names an item by its
 * id ("w_1a2b3c4d is open; …"); a line that shows on the board or the calendar names it as the person sees it.
 */

/** The longest title a refusal quotes whole; a longer one ends in an ellipsis. */
const TITLE_CHARS = 60;

/** The title as a refusal quotes it: '"Payment step"'. */
export function quotedTitle(title: string): string {
    const words = title.trim();
    return `"${words.length > TITLE_CHARS ? `${words.slice(0, TITLE_CHARS - 1).trimEnd()}…` : words}"`;
}

/** A line of the store with the item's ref put as its title: "w_1a2b3c4d is open; …" reads '"Payment step" is open; …'. */
export function namedByTitle(line: string, ref: string, title: string): string {
    return ref === "" || title.trim() === "" ? line : line.split(ref).join(quotedTitle(title));
}
