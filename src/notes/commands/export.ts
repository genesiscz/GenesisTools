import { logger, out } from "@genesiscz/utils/logger";
import { NoteStore } from "../lib/note-store";
import { exportNote } from "../lib/read-note";
import { parseWindow, type WindowFlags } from "./options";

export interface ExportOptions extends WindowFlags {
    out?: string;
    json?: boolean;
}

export function exportCommand(ref: string, options: ExportOptions): void {
    const store = new NoteStore();

    try {
        const result = exportNote(store, { ref, outDir: options.out, window: parseWindow(options) });
        const { note, composed } = result;

        if (options.json) {
            out.result({
                id: note.id,
                title: note.title,
                folder: note.folder,
                modifiedAt: note.modifiedAt,
                outDir: result.outDir,
                totalImages: composed.totalItems,
                images: composed.items,
                renamed: result.renamed,
                text: composed.text,
            });
            return;
        }

        const missing = result.missing ? `, ${result.missing} missing on disk` : "";
        const renamed = result.renamed ? `, ${result.renamed} saved under a new name to keep existing files` : "";
        out.log.info(
            `"${note.title}": ${result.exported} of ${composed.totalItems} files exported to ${result.outDir}${missing}${renamed}`
        );
        out.print(`${composed.text}\n`);
    } catch (err) {
        logger.debug({ error: err, ref }, "notes export failed");
        out.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    } finally {
        store.close();
    }
}
