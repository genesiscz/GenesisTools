import { logger, out } from "@genesiscz/utils/logger";
import { parseDateOption } from "../lib/dates";
import { NoteStore } from "../lib/note-store";
import { readNote } from "../lib/read-note";

export interface ShowOptions {
    out?: string;
    since?: string;
    fromLine?: string;
    json?: boolean;
}

function parseLine(value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const line = Number(value);

    if (!Number.isInteger(line) || line < 1) {
        throw new Error(`--from-line must be a whole number of 1 or more, got "${value}".`);
    }

    return line;
}

export function showCommand(ref: string, options: ShowOptions): void {
    const store = new NoteStore();

    try {
        const result = readNote(store, {
            ref,
            outDir: options.out,
            window: {
                since: options.since ? parseDateOption(options.since) : undefined,
                fromLine: parseLine(options.fromLine),
            },
        });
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
                text: composed.text,
            });
            return;
        }

        out.log.info(
            `"${note.title}": ${composed.items.length} of ${composed.totalItems} files exported to ${result.outDir}${result.missing ? `, ${result.missing} missing on disk` : ""}`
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
