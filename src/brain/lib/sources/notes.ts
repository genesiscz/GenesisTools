import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { partsOf, readNotes } from "../notes";
import type { BrainSource } from "../types";
import { noteLink } from "./links";

/** The owner's own notes. The folder comes with the question's settings, so a test names its own. */
export function notesSource(folder: string | undefined): BrainSource {
    return {
        label: "Your notes",
        reads: "the notes of your brain folder: goals, responsibilities, people, writing style",
        models: true,
        days: null,
        async find() {
            const read = folder === undefined ? null : readNotes(folder);

            if (read === null) {
                return {
                    blocked: "There is no folder with your notes yet.",
                    fix: `Make it: ${toolCommand("brain", "start")}`,
                };
            }

            return {
                passages: read.notes.flatMap((note) =>
                    partsOf(note).map(({ title, text, line }) => ({
                        title,
                        text,
                        by: null,
                        at: null,
                        project: null,
                        url: noteLink(note.path, line),
                        command: null,
                    }))
                ),
                scope: `${read.notes.length} ${read.notes.length === 1 ? "note" : "notes"}`,
            };
        },
    };
}
