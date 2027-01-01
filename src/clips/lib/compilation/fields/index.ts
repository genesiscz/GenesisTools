import type { Clip } from "../../clip";
import { ROWS } from "./index.generated";
import type { FieldFacts, NoteField } from "./types";

/** Every field that a line of a note can name, one file per field. */
export const NOTE_FIELDS: readonly NoteField[] = ROWS;

const NAMED = /\{([a-z][a-z0-9-]*)\}/gu;
/** What separates two fields stays at the edge of a line when one of them says nothing. */
const LOOSE_EDGES = /^[\s·•|,:;/–—-]+|[\s·•|,:;/–—-]+$/gu;

const namesIn = (line: string): string[] => [...line.matchAll(NAMED)].map(([, name]) => name ?? "");

/** Refuses a line that names a field nobody has, before it stands in a plan. */
export function checkLines(lines: readonly string[]): void {
    const known = new Set(NOTE_FIELDS.map((field) => field.id));
    const wrong = lines.flatMap(namesIn).find((name) => !known.has(name));

    if (wrong !== undefined) {
        throw new Error(`No field {${wrong}}. The fields are ${[...known].map((name) => `{${name}}`).join(", ")}.`);
    }
}

/** A note is read in passing. So many letters fit into one line in every shape, and one glance takes them in. */
const MOST_LETTERS = 42;
const YIELDING: ReadonlySet<string> = new Set(NOTE_FIELDS.filter((field) => field.yields).map(({ id }) => id));

/** The lines as they stand in the picture. A line that names only fields that say nothing is left out. */
export function fillLines(lines: readonly string[], read: (field: NoteField) => string | null): string[] {
    const values = new Map<string, string | null>();
    const wordFor = (name: string): string | null => {
        if (!values.has(name)) {
            const field = NOTE_FIELDS.find((item) => item.id === name);
            values.set(name, field ? read(field) : null);
        }

        return values.get(name) ?? null;
    };

    const filled = (line: string, isShort: boolean): string => {
        const word = (name: string) => (isShort && YIELDING.has(name) ? null : wordFor(name));
        const names = namesIn(line);
        // A line without its long title still says the rest: "Chess · {title}" is "Chess" then.
        const isEmpty = names.length > 0 && names.every((name) => wordFor(name) === null);
        const text = line.replace(NAMED, (_, name: string) => word(name) ?? "").replace(/\s+/gu, " ");
        const hasHole = names.some((name) => word(name) === null);
        return isEmpty ? "" : (hasHole ? text.replace(LOOSE_EDGES, "") : text).trim();
    };

    return lines.flatMap((line) => {
        const whole = filled(line, false);
        const said = whole.length > MOST_LETTERS ? filled(line, true) : whole;
        return said === "" ? [] : [said];
    });
}

export const filledLines = (lines: readonly string[], clip: Clip, about: FieldFacts): string[] =>
    fillLines(lines, (field) => field.read(clip, about));

export type { FieldFacts, NoteField } from "./types";
