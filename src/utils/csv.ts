/**
 * Excel, Sheets and LibreOffice execute a cell whose text begins with `=`, `+`, `-` or `@` (also after a tab, a
 * line break or a space), so a title such as `=HYPERLINK("http://evil","click")` runs when the export is opened. A
 * leading apostrophe makes the cell plain text. Give it strings only: a number such as `-5` is not a formula.
 */
export function neutralizeCsvFormula(text: string): string {
    return /^[\t\r\n ]*[=+\-@]/.test(text) ? `'${text}` : text;
}
