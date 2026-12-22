import { neutralizeCsvFormula } from "@genesiscz/utils/csv";

/**
 * CSV serialisation for the export paths (`top --csv`, `export --out`).
 *
 * Quoting follows RFC 4180: a field is quoted only when it holds a comma, a quote or a line
 * break, and an embedded quote is doubled. Track and artist names contain all of those —
 * including a bare `\r`, which a parser that accepts CR as a record terminator would
 * otherwise read as the end of the row.
 */

/** Only STRINGS are neutralised: every name in this data is untrusted text, a number is never a formula. */
export function csvCell(value: string | number | boolean | null | undefined): string {
    if (value === null || value === undefined) {
        return "";
    }

    const s =
        typeof value === "boolean"
            ? value
                ? "yes"
                : "no"
            : typeof value === "string"
              ? neutralizeCsvFormula(value)
              : String(value);

    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers: string[], rows: (string | number | boolean | null | undefined)[][]): string {
    return `${[headers.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n")}\n`;
}
