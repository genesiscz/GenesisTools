import type { Plan } from "./types";

/** An entry as a person or an agent names it: by its place from 1, or by its id. */
export function entryNamed({ entries }: Pick<Plan, "entries">, name: string | number): string {
    const entry = entries.find(({ id }) => id === name) ?? entries[Number(name) - 1];

    if (!entry) {
        throw new Error(`No entry ${name}. This video has ${entries.length}, counted from 1`);
    }

    return entry.id;
}
