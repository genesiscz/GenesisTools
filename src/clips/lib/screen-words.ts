/** Letters and digits only, lower case and without accents: how the text reader of macOS writes a word varies in all the rest. */
export function foldText(text: string): string {
    return text
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** How many letters have to change to make one text the other. */
function lettersApart(a: string, b: string): number {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);

    for (let i = 1; i <= a.length; i++) {
        let diagonal = row[0];
        row[0] = i;

        for (let j = 1; j <= b.length; j++) {
            const changed = diagonal + (a[i - 1] === b[j - 1] ? 0 : 1);
            diagonal = row[j];
            row[j] = Math.min(changed, row[j] + 1, row[j - 1] + 1);
        }
    }

    return row[b.length];
}

/** Letters that the reader of macOS takes for each other. */
const LOOK_ALIKE = ["o0dqcge", "il1tj", "s58bz3", "mnhw", "uvy", "a4", "kx", "pr"];
const isLookAlike = (a: string, b: string) =>
    a === b || LOOK_ALIKE.some((group) => group.includes(a) && group.includes(b));

/**
 * Whether a line is what a game writes. A single word needs its own letters or their doubles: the slot machine "WANTED"
 * is no misread "WASTED", and "SAILED" no "FAILED". A longer text has enough other letters to be known by.
 */
export function isWritten(line: string, text: string): boolean {
    if (/\s/.test(text.trim())) {
        return readsAs(line, text);
    }

    const [read, wanted] = [foldText(line), foldText(text)];
    const wrong = [...wanted].filter((letter, i) => letter !== read[i]).length;
    return (
        read.length === wanted.length &&
        wrong * 5 <= wanted.length &&
        [...wanted].every((letter, i) => isLookAlike(letter, read[i]))
    );
}

/** Whether a line that was read off the screen is this text, when a fifth of its letters may be wrong ("WASTEO"). */
export function readsAs(line: string, text: string): boolean {
    const [read, wanted] = [foldText(line), foldText(text)];
    return wanted.length >= 4 && lettersApart(read, wanted) * 5 <= Math.max(read.length, wanted.length);
}
