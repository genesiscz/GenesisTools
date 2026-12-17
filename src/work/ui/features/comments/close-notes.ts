/**
 * The note of a close: the proof of a finish, the reason of a drop or a reopen, or what the owner checked at a confirm.
 * The store keeps it on the move that
 * closed the item, never as a second copy; the activity draws it as a note, under the Comments filter too (a setting),
 * marked as the note of that close.
 */
import type { Change } from "@genesiscz/utils/work/model/change";

export interface CloseNote {
    /** The line id of the close (the seq of its move). */
    id: string;
    /** The markdown text of the note. */
    text: string;
    /** What the note is, in words. */
    label: string;
    /** When its text was edited last (proof-edit). */
    edited?: string;
}

function record(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

function said(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** What a move's note is: the proof of a finish, the reason of a move, or the note of a confirm. */
type NoteKind = "proof" | "why" | "note";

/** The words for the note of a move, by what it is and the state it moved to. */
function labelOf(to: unknown, kind: NoteKind): string {
    if (kind === "proof") {
        return to === "fixed" ? "Proof of the fix, waiting for your confirm" : "Proof of the finish";
    }

    if (kind === "note") {
        return "What was checked at the confirm";
    }

    return to === "dropped" ? "Why it was dropped" : to === "reopened" ? "Why it was reopened" : "Why it moved";
}

/** The note a change carries when it is a close with a proof or a reason; null for every other change. */
export function closeNoteOf(change: Change): CloseNote | null {
    if (change.kind !== "moved") {
        return null;
    }

    const payload = record(change.payload);
    const proof = record(payload.proof);
    const kind: NoteKind | undefined =
        said(proof.text) !== undefined
            ? "proof"
            : said(payload.why) !== undefined
              ? "why"
              : said(payload.note) !== undefined
                ? "note"
                : undefined;
    const text = said(proof.text) ?? said(payload.why) ?? said(payload.note);

    if (kind === undefined || text === undefined) {
        return null;
    }

    const edited = kind === "proof" && typeof proof.edited === "string" ? proof.edited : undefined;
    return {
        id: String(change.seq),
        text,
        label: labelOf(payload.to, kind),
        ...(edited !== undefined ? { edited } : {}),
    };
}

/** The notes of a log's closes by line id. */
export function closeNotesOf(log: readonly Change[]): Map<string, CloseNote> {
    const notes = new Map<string, CloseNote>();

    for (const change of log) {
        const note = closeNoteOf(change);

        if (note !== null) {
            notes.set(note.id, note);
        }
    }

    return notes;
}

/**
 * The meta line of a close without the text of its note, which the row draws as its body instead: what is left is the
 * origin ("from the old store"), or nothing.
 */
export function metaWithoutNote(meta: string | undefined, note: CloseNote): string | undefined {
    if (meta === undefined || meta === note.text) {
        return undefined;
    }

    const tail = ` · ${note.text}`;
    return meta.endsWith(tail) ? meta.slice(0, meta.length - tail.length) : meta;
}
