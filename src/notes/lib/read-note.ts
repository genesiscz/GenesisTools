import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { copyToFreeName } from "@genesiscz/utils/fs/copy-free-name";
import { type ComposeInput, composeNote, type NoteWindow } from "./compose";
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
    /** Copies saved under a new name because the output folder already held a file with theirs. */
    renamed: number;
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
        throw new Error(`No note matches "${ref}". Try: ${toolCommand("notes list", "--query", ref)}`);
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
    options: { window?: NoteWindow; placeCopy?: ComposeInput["placeCopy"] }
): ComposedNote {
    const mediaRoots = store.mediaRoots();
    return composeNote({
        body: loaded.body,
        attachments: loaded.attachments,
        placeCopy: options.placeCopy,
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

/**
 * Reads one note like readNote, and copies the files of the printed part into the output folder. It never replaces a
 * file there: a taken name gets a number, and the marker names the path that was written.
 */
export function exportNote(store: NoteStore, options: ExportNoteOptions): ExportNoteResult {
    const loaded = loadNote(store, options.ref);
    const outDir = options.outDir ?? mkdtempSync(join(tmpdir(), "notes-"));
    mkdirSync(outDir, { recursive: true });

    let renamed = 0;
    const composed = compose(store, loaded, {
        window: options.window,
        placeCopy: (sourcePath, fileName) => {
            const written = copyToFreeName(sourcePath, join(outDir, fileName));

            if (basename(written) !== fileName) {
                renamed++;
            }

            return written;
        },
    });
    const exported = composed.items.filter((item) => item.exportPath).length;
    const missing = composed.items.length - exported;

    return { note: loaded.note, outDir, composed, exported, missing, renamed };
}
