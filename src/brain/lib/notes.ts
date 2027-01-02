/**
 * The owner's own notes: what he works for, what is his, who the people are and how he writes. Plain markdown in one
 * folder of his vault, so he edits them where he edits everything else.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const FILES_AT_MOST = 30;
const CHARS_AT_MOST = 40_000;
/** A character takes four bytes at most, so a larger file cannot fit. */
const BYTES_PER_CHAR = 4;
/** What one read of the folder loads at most, the notes that turn out not to fit included. */
const READ_BYTES_AT_MOST = 2 * BYTES_PER_CHAR * CHARS_AT_MOST;

export const STYLE_NOTE = "Writing style";

/** The first text of each note. A note that still reads so says nothing, and nobody gets to see it. */
export const STARTERS: Readonly<Record<string, string>> = {
    "Goals.md": `# Goals

What you work for this quarter, the most important first. One heading for each goal, and one line that says how you know
that it is reached.
`,
    "Responsibilities.md": `# Responsibilities

What is yours, project by project, and what is not yours although people ask you for it.
`,
    "People.md": `# People

One heading for each person: who it is, what you do together, how the person likes to be written to.
`,
    [`${STYLE_NOTE}.md`]: `# Writing style

How you write: the language for whom, how long, what you never write. Two or three real messages of yours say more than rules.
`,
};

export interface BrainNote {
    name: string;
    path: string;
    text: string;
}

export interface BrainNotes {
    folder: string;
    notes: BrainNote[];
    /** Notes that still hold their first text, or none. */
    empty: string[];
    /** Notes that did not fit. */
    left: string[];
}

export function readNotes(folder: string): BrainNotes | null {
    if (!existsSync(folder)) {
        return null;
    }

    const names = readdirSync(folder)
        .filter((name) => name.endsWith(".md") && !name.startsWith(".") && statSync(join(folder, name)).isFile())
        .sort((a, b) => order(a) - order(b) || a.localeCompare(b));
    const result: BrainNotes = { folder, notes: [], empty: [], left: [] };
    let room = CHARS_AT_MOST;
    let bytes = READ_BYTES_AT_MOST;

    for (const file of names) {
        const name = basename(file, ".md");
        const path = join(folder, file);
        const { size } = statSync(path);

        if (result.notes.length >= FILES_AT_MOST || size > Math.min(room * BYTES_PER_CHAR, bytes)) {
            result.left.push(name);
            continue;
        }

        bytes -= size;
        // The text stays as the file has it, so the line of a heading is the line of the file.
        const text = readFileSync(path, "utf8");
        const said = text.trim();

        if (said === "" || said === STARTERS[file]?.trim()) {
            result.empty.push(name);
        } else if (said.length > room) {
            result.left.push(name);
        } else {
            room -= said.length;
            result.notes.push({ name, path, text });
        }
    }

    return result;
}

const STARTER_ORDER = Object.keys(STARTERS);
const order = (file: string) => (STARTER_ORDER.includes(file) ? STARTER_ORDER.indexOf(file) : STARTER_ORDER.length);

/** Makes the folder and the notes that are not there. A file that exists is never touched. */
export function startNotes(folder: string): string[] {
    mkdirSync(folder, { recursive: true });
    const made = STARTER_ORDER.filter((file) => !existsSync(join(folder, file)));

    for (const file of made) {
        writeFileSync(join(folder, file), STARTERS[file], { flag: "wx" });
    }

    return made;
}

/** The parts of a note under its headings. */
export function partsOf({ name, text }: BrainNote): { title: string; text: string; line: number }[] {
    const parts: { title: string; lines: string[]; line: number }[] = [{ title: name, lines: [], line: 1 }];

    for (const [index, line] of text.split("\n").entries()) {
        const heading = /^#{2,4}\s+(.+?)\s*#*$/.exec(line)?.[1];

        if (heading === undefined) {
            parts.at(-1)?.lines.push(line);
        } else {
            parts.push({ title: `${name}: ${heading}`, lines: [heading], line: index + 1 });
        }
    }

    return parts
        .map(({ title, lines, line }) => ({ title, text: lines.join("\n").trim(), line }))
        .filter((part) => part.text !== "");
}
