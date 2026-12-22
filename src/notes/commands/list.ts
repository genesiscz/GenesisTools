import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger, out } from "@genesiscz/utils/logger";
import { formatTable } from "@genesiscz/utils/table";
import { formatLocal } from "../lib/dates";
import { NoteStore } from "../lib/note-store";

export interface ListOptions {
    query?: string;
    limit: number;
    json?: boolean;
}

export function listCommand(options: ListOptions): void {
    const store = new NoteStore();

    try {
        const notes = store.listNotes({ query: options.query, limit: options.limit });

        if (options.json) {
            out.result(notes);
            return;
        }

        if (notes.length === 0) {
            out.log.warn(
                `No notes matched. An empty result can also mean a missing privacy grant: run ${toolCommand("macos permissions")}.`
            );
            return;
        }

        const rows = notes.map((note) => [
            String(note.id),
            note.title || "(untitled)",
            note.folder ?? "-",
            formatLocal(note.modifiedAt),
            String(note.attachmentCount),
        ]);
        out.println(formatTable(rows, ["ID", "TITLE", "FOLDER", "MODIFIED", "ATTACHMENTS"], { alignRight: [4] }));
    } catch (err) {
        logger.debug({ error: err }, "notes list failed");
        out.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    } finally {
        store.close();
    }
}
