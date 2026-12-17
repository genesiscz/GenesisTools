import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeNote, type NoteWindow } from "./compose";
import { resolveMediaFile } from "./media";
import { parseNoteBody } from "./note-body";
import type { NoteStore } from "./note-store";
import type { ComposedNote, NoteSummary } from "./types";

export interface ReadNoteOptions {
    ref: string;
    outDir?: string;
    window?: NoteWindow;
}

export interface ReadNoteResult {
    note: NoteSummary;
    outDir: string;
    composed: ComposedNote;
    exported: number;
    missing: number;
}

function formatCandidates(candidates: NoteSummary[]): string {
    return candidates
        .map((note) => `  ${note.id}  ${note.folder ?? "-"}  ${note.modifiedAt?.toISOString() ?? "-"}`)
        .join("\n");
}

export function pickNote(store: NoteStore, ref: string): NoteSummary {
    const candidates = store.findNotes(ref);

    if (candidates.length === 0) {
        throw new Error(`No note matches "${ref}". Try: tools notes list --query "${ref}"`);
    }

    if (candidates.length > 1) {
        throw new Error(
            `${candidates.length} notes are called "${ref}". Pass one id:\n${formatCandidates(candidates)}`
        );
    }

    return candidates[0];
}

/** Reads one note, writes the images of the printed part into the output folder, returns the text with markers. */
export function readNote(store: NoteStore, options: ReadNoteOptions): ReadNoteResult {
    const note = pickNote(store, options.ref);

    if (note.locked) {
        throw new Error(`The note "${note.title}" is password protected. Notes cannot be read without its password.`);
    }

    const data = store.readBody(note.id);

    if (!data) {
        throw new Error(`The note "${note.title}" has no body data.`);
    }

    const body = parseNoteBody(data);
    const attachments = store.readAttachments(body.runs.map((run) => run.identifier));
    const outDir = options.outDir ?? mkdtempSync(join(tmpdir(), "notes-"));
    mkdirSync(outDir, { recursive: true });

    const composed = composeNote({
        body,
        attachments,
        outDir,
        window: options.window,
        resolveSource: (attachment) => resolveMediaFile(store.mediaRoot, attachment),
    });
    let exported = 0;
    let missing = 0;

    for (const item of composed.items) {
        if (item.sourcePath && item.exportPath) {
            copyFileSync(item.sourcePath, item.exportPath);
            exported++;
        } else {
            missing++;
        }
    }

    return { note, outDir, composed, exported, missing };
}
