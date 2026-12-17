import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeNote, type NoteWindow } from "./compose";
import { resolveMediaFile } from "./media";
import { parseNoteBody } from "./note-body";
import type { NoteStore } from "./note-store";
import type { AttachmentRecord, ComposedNote, NoteBody, NoteSummary } from "./types";

export interface ReadNoteOptions {
    ref: string;
    window?: NoteWindow;
}

export interface ReadNoteResult {
    note: NoteSummary;
    composed: ComposedNote;
    /** Listed attachments whose original file is not on disk. */
    missing: number;
}

export interface ExportNoteOptions extends ReadNoteOptions {
    /** Default: a new temp folder. */
    outDir?: string;
}

export interface ExportNoteResult extends ReadNoteResult {
    outDir: string;
    exported: number;
}

interface LoadedNote {
    note: NoteSummary;
    body: NoteBody;
    attachments: Map<string, AttachmentRecord>;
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

function loadNote(store: NoteStore, ref: string): LoadedNote {
    const note = pickNote(store, ref);

    if (note.locked) {
        throw new Error(`The note "${note.title}" is password protected. Notes cannot be read without its password.`);
    }

    const data = store.readBody(note.id);

    if (!data) {
        throw new Error(`The note "${note.title}" has no body data.`);
    }

    const body = parseNoteBody(data);
    const attachments = store.readAttachments(body.runs.map((run) => run.identifier));
    return { note, body, attachments };
}

function compose(
    store: NoteStore,
    loaded: LoadedNote,
    options: { window?: NoteWindow; outDir?: string }
): ComposedNote {
    const mediaRoots = store.mediaRoots();
    return composeNote({
        body: loaded.body,
        attachments: loaded.attachments,
        outDir: options.outDir,
        window: options.window,
        resolveSource: (attachment) => resolveMediaFile(mediaRoots, attachment),
    });
}

/** Reads one note and returns its text with a marker that names each original file. It writes nothing. */
export function readNote(store: NoteStore, options: ReadNoteOptions): ReadNoteResult {
    const loaded = loadNote(store, options.ref);
    const composed = compose(store, loaded, { window: options.window });
    const missing = composed.items.filter((item) => !item.sourcePath).length;
    return { note: loaded.note, composed, missing };
}

/** Reads one note like readNote, then copies the files of the printed part into the output folder. */
export function exportNote(store: NoteStore, options: ExportNoteOptions): ExportNoteResult {
    const loaded = loadNote(store, options.ref);
    const outDir = options.outDir ?? mkdtempSync(join(tmpdir(), "notes-"));
    mkdirSync(outDir, { recursive: true });

    const composed = compose(store, loaded, { window: options.window, outDir });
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

    return { note: loaded.note, outDir, composed, exported, missing };
}
