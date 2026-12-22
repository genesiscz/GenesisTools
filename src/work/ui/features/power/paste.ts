/**
 * "Add many items" (M1-14) and "Import" (M3-29): a pasted list, a markdown checklist or a CSV becomes a tree of rows.
 * Indentation (two spaces, four spaces or a tab) or a heading level makes the hierarchy; bullets and check boxes are
 * stripped; the quick-add tokens of the create dialog work on every line (#tag !high ^fri @person ~3h /bug), and
 * "@due:2026-12-20" or "due:fri" is a due day. One batch writes the whole tree: a child names its parent as "$<n>",
 * the item the n-th call made.
 */
import { parseQuickAdd } from "@app/work/ui/features/create/quick-add";
import type { ItemType, Severity } from "@genesiscz/utils/work/model/vocab";
import { type BatchCall, defined } from "./replies";

export interface PastedRow {
    /** The 1-based line of the pasted text, for a note about it. */
    line: number;
    depth: number;
    title: string;
    type?: ItemType;
    tags: string[];
    severity?: Severity;
    due?: string;
    start?: string;
    estimate?: number;
    for?: string;
    body?: string;
    acceptance?: string;
    /** A checked box ("- [x]"): already done where it was written. */
    checked: boolean;
}

export interface PasteResult {
    format: "list" | "csv";
    rows: PastedRow[];
    problems: { line: number; message: string }[];
}

const BULLET = /^(?:[-*+•]\s+|\d+[.)]\s+)?(?:\[([ xX])\]\s+)?/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const TAB_WIDTH = 4;

function indentOf(line: string): number {
    let width = 0;

    for (const char of line) {
        if (char === " ") {
            width += 1;
        } else if (char === "\t") {
            width += TAB_WIDTH;
        } else {
            break;
        }
    }

    return width;
}

/** "@due:fri" and "due:fri" read as the due token "^fri"; the rest of the line goes to the quick-add parser. */
function withDueTokens(text: string): string {
    return text.replace(/(^|\s)@?due:(\S+)/gi, "$1^$2");
}

function rowFrom(text: string, line: number, depth: number, checked: boolean, today: Date): PastedRow {
    const quick = parseQuickAdd(withDueTokens(text), today);
    return {
        line,
        depth,
        title: quick.title,
        type: quick.type,
        tags: quick.tags,
        severity: quick.severity,
        due: quick.due,
        estimate: quick.estimate,
        for: quick.for,
        checked,
    };
}

function parseList(lines: readonly string[], today: Date): PasteResult {
    const rows: PastedRow[] = [];
    const problems: PasteResult["problems"] = [];
    // The indent widths of the open ancestors, and the depth a heading set for the lines under it.
    const widths: number[] = [];
    const headings = lines.map((line) => HEADING.exec(line.trim())?.[1].length).filter((n) => n !== undefined);
    const topHeading = headings.length > 0 ? Math.min(...headings) : 0;
    let base = 0;

    for (const [index, raw] of lines.entries()) {
        if (raw.trim() === "") {
            continue;
        }

        const heading = HEADING.exec(raw.trim());

        if (heading !== null) {
            const depth = heading[1].length - topHeading;
            widths.length = 0;
            base = depth + 1;
            const row = rowFrom(heading[2], index + 1, depth, false, today);

            if (row.title === "") {
                problems.push({ line: index + 1, message: "A heading without words is left out." });
                continue;
            }

            rows.push(row);
            continue;
        }

        const width = indentOf(raw);

        while (widths.length > 0 && widths[widths.length - 1] >= width) {
            widths.pop();
        }

        const depth = base + widths.length;
        widths.push(width);
        const trimmed = raw.trim();
        const bullet = BULLET.exec(trimmed);
        const checked = bullet?.[1] !== undefined && bullet[1].toLowerCase() === "x";
        const text = trimmed.slice(bullet?.[0].length ?? 0);
        const row = rowFrom(text, index + 1, depth, checked, today);

        if (row.title === "") {
            problems.push({ line: index + 1, message: "A line without a title is left out." });
            widths.pop();
            continue;
        }

        rows.push(row);
    }

    return { format: "list", rows: settleDepths(rows), problems };
}

/** A row can be at most one level below the row before it: a jump of two levels hangs it one level down. */
function settleDepths(rows: PastedRow[]): PastedRow[] {
    let previous = -1;

    return rows.map((row) => {
        const depth = Math.min(row.depth, previous + 1);
        previous = depth;
        return depth === row.depth ? row : { ...row, depth };
    });
}

/** One CSV line into its cells: commas (or the separator), double quotes around a cell, "" inside one. */
export function csvCells(line: string, separator: string): string[] {
    return scanCsv(line, separator).cells;
}

/** The records of a CSV: a quoted cell can hold line breaks, so a record goes on until its quotes close. */
function csvRecords(lines: readonly string[], separator: string): { text: string; line: number; open: boolean }[] {
    const records: { text: string; line: number; open: boolean }[] = [];

    for (const [index, line] of lines.entries()) {
        const last = records.at(-1);

        if (last?.open) {
            last.text = `${last.text}\n${line}`;
            // Only the new line is read, inside the open quote: an unclosed one would else read the whole paste per line.
            last.open = scanCsv(line, separator, true).open;
            continue;
        }

        records.push({ text: line, line: index + 1, open: scanCsv(line, separator).open });
    }

    return records;
}

/** `inQuote` starts inside a quoted cell, for a line that goes on with one; `open` says that the text ends in one. */
function scanCsv(line: string, separator: string, inQuote = false): { cells: string[]; open: boolean } {
    const cells: string[] = [];
    let cell = "";
    let quoted = inQuote;

    for (let at = 0; at < line.length; at++) {
        const char = line[at];

        if (quoted) {
            if (char === '"' && line[at + 1] === '"') {
                cell += '"';
                at++;
            } else if (char === '"') {
                quoted = false;
            } else {
                cell += char;
            }
        } else if (char === '"' && cell.trim() === "") {
            quoted = true;
            cell = "";
        } else if (char === separator) {
            cells.push(cell.trim());
            cell = "";
        } else {
            cell += char;
        }
    }

    cells.push(cell.trim());
    return { cells, open: quoted };
}

const SEPARATORS = [",", "\t", ";"] as const;

/** The separator of a CSV whose first line names a "title" column; undefined for a plain list. */
function csvSeparator(header: string): string | undefined {
    return SEPARATORS.find((separator) => csvCells(header, separator).some((cell) => cell.toLowerCase() === "title"));
}

const CSV_COLUMNS = [
    "title",
    "type",
    "tags",
    "severity",
    "due",
    "start",
    "estimate",
    "for",
    "body",
    "acceptance",
    "level",
    "depth",
] as const;

function parseCsv(lines: readonly string[], separator: string, today: Date): PasteResult {
    const header = csvCells(lines[0], separator).map((cell) => cell.toLowerCase());
    const column = (name: (typeof CSV_COLUMNS)[number]) => header.indexOf(name);
    const problems: PasteResult["problems"] = [];
    const unknown = header.filter((name) => name !== "" && !(CSV_COLUMNS as readonly string[]).includes(name));

    if (unknown.length > 0) {
        problems.push({ line: 1, message: `Columns left out: ${unknown.join(", ")}.` });
    }

    const rows: PastedRow[] = [];

    for (const record of csvRecords(lines.slice(1), separator)) {
        const line = record.text;
        const index = record.line - 1;

        if (line.trim() === "") {
            continue;
        }

        if (record.open) {
            problems.push({ line: index + 2, message: "A quote is not closed, so the lines after it are one cell." });
        }

        const cells = csvCells(line, separator);
        const cell = (name: (typeof CSV_COLUMNS)[number]): string => cells[column(name)] ?? "";
        const titleCell = cell("title");
        const level = Number.parseInt(cell("level"), 10);
        const depthCell = Number.parseInt(cell("depth"), 10);
        // Leading spaces or ">" marks in the title cell are a depth too, for a sheet that indents its titles.
        const marks = /^(>+)\s*/.exec(titleCell)?.[1].length ?? 0;
        const depth = Number.isFinite(depthCell) ? depthCell : Number.isFinite(level) ? level - 1 : marks;
        const tokens = [
            titleCell.replace(/^>+\s*/, ""),
            ...cell("tags")
                .split(/[\s|;,]+/)
                .filter((tag) => tag !== "")
                .map((tag) => (tag.startsWith("#") ? tag : `#${tag}`)),
            cell("severity") === "" ? "" : `!${cell("severity")}`,
            cell("type") === "" ? "" : `/${cell("type")}`,
            cell("due") === "" ? "" : `^${cell("due")}`,
            cell("estimate") === "" ? "" : `~${cell("estimate")}`,
            cell("for") === "" ? "" : `@${cell("for")}`,
        ];
        const row = rowFrom(tokens.join(" "), index + 2, Math.max(0, depth), false, today);
        const start = cell("start");

        if (row.title === "") {
            problems.push({ line: index + 2, message: "A row without a title is left out." });
            continue;
        }

        rows.push({
            ...row,
            ...(start !== "" ? { start } : {}),
            ...(cell("body") !== "" ? { body: cell("body") } : {}),
            ...(cell("acceptance") !== "" ? { acceptance: cell("acceptance") } : {}),
        });
    }

    return { format: "csv", rows: settleDepths(rows), problems };
}

/** The rows a pasted text makes, in order, each with its depth. */
export function parsePaste(text: string, today: Date = new Date()): PasteResult {
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    const first = lines.find((line) => line.trim() !== "");

    if (first === undefined) {
        return { format: "list", rows: [], problems: [] };
    }

    const separator = csvSeparator(first);
    const from = lines.indexOf(first);
    return separator === undefined ? parseList(lines, today) : parseCsv(lines.slice(from), separator, today);
}

/** True when a pasted text holds more than one item, so a paste into a one-line field should open "Add many". */
export function isManyLines(text: string): boolean {
    return text.split(/\r?\n/).filter((line) => line.trim() !== "").length > 1;
}

export interface PastePlace {
    /** The item the top rows go under; none: the top level of the project. */
    parent?: string;
    /** The type of a row that names none. */
    type: ItemType;
    /** Checked rows are made too; by default they are left out. */
    withChecked?: boolean;
}

/** The rows that will be made: checked rows only when asked, and never a row whose parent is left out. */
export function rowsToMake(rows: readonly PastedRow[], withChecked: boolean): PastedRow[] {
    const kept: PastedRow[] = [];
    let skipBelow: number | undefined;

    for (const row of rows) {
        if (skipBelow !== undefined && row.depth > skipBelow) {
            continue;
        }

        skipBelow = undefined;

        if (row.checked && !withChecked) {
            skipBelow = row.depth;
            continue;
        }

        kept.push(row);
    }

    return kept;
}

/** One `add` per row; a child's parent is "$<n>", the call that made its parent row. */
export function pasteCalls(rows: readonly PastedRow[], place: PastePlace): BatchCall[] {
    const made = rowsToMake(rows, place.withChecked === true);
    // The call number (1-based) of the newest row at each depth.
    const callAt: number[] = [];

    return made.map((row, index) => {
        callAt[row.depth] = index + 1;
        callAt.length = row.depth + 1;
        const parent = row.depth === 0 ? place.parent : `$${callAt[row.depth - 1]}`;
        const params: Record<string, unknown> = {
            title: row.title,
            type: row.type ?? place.type,
            parent,
            tags: row.tags.length > 0 ? row.tags : undefined,
            severity: row.severity,
            due: row.due,
            start: row.start,
            estimate: row.estimate,
            for: row.for,
            body: row.body,
            acceptance: row.acceptance,
        };

        return { method: "add", params: defined(params) };
    });
}
