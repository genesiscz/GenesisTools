import { logger, out } from "@genesiscz/utils/logger";
import { NoteStore } from "../lib/note-store";
import { readNote } from "../lib/read-note";
import { parseWindow, type WindowFlags } from "./options";

export interface ShowOptions extends WindowFlags {
    json?: boolean;
}

/** Read-only: prints the note with markers that name the original files. "export" copies them. */
export function showCommand(ref: string, options: ShowOptions): void {
    const store = new NoteStore();

    try {
        const { note, composed, missing } = readNote(store, { ref, window: parseWindow(options) });

        if (options.json) {
            out.result({
                id: note.id,
                title: note.title,
                folder: note.folder,
                modifiedAt: note.modifiedAt,
                totalImages: composed.totalItems,
                images: composed.items,
                text: composed.text,
            });
            return;
        }

        out.log.info(
            `"${note.title}": ${composed.items.length} of ${composed.totalItems} files listed${missing ? `, ${missing} missing on disk` : ""}`
        );
        out.print(`${composed.text}\n`);
    } catch (err) {
        logger.debug({ error: err, ref }, "notes show failed");
        out.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    } finally {
        store.close();
    }
}
