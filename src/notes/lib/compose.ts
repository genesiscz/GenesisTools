import { extname } from "node:path";
import { formatLocal } from "./dates";
import type { AttachmentRecord, ComposedNote, ExportedItem, NoteBody } from "./types";

const OBJECT_REPLACEMENT = "\uFFFC";
const IMAGE_UTIS = new Set([
    "public.png",
    "public.jpeg",
    "public.heic",
    "public.heif",
    "public.tiff",
    "public.webp",
    "public.image",
    "com.compuserve.gif",
]);

export interface NoteWindow {
    /**
     * Start after the last older attachment that precedes the first newer one, and list only the attachments created
     * on or after this time. An older one inside the printed part keeps its number and is not listed.
     */
    since?: Date;
    /** 1-based line of the full note text where the printed part starts. */
    fromLine?: number;
}

export interface ComposeInput {
    body: NoteBody;
    attachments: Map<string, AttachmentRecord>;
    /** Called only for the attachments that are listed, never for the rest of the note. */
    resolveSource: (attachment: AttachmentRecord) => string | null;
    /**
     * Copies a listed original under this file name and returns the path of the copy, which the marker then names.
     * Without it a marker names the original file.
     */
    placeCopy?: (sourcePath: string, fileName: string) => string;
    window?: NoteWindow;
}

/** A file attachment of the note before any disk access: its place, its note-wide number and its record. */
interface FileRun {
    offset: number;
    index: number;
    kind: ExportedItem["kind"];
    typeUti: string | null;
    attachment: AttachmentRecord;
}

export function isImageUti(uti: string | null): boolean {
    return uti !== null && (IMAGE_UTIS.has(uti) || uti.endsWith(".image"));
}

function lineStartOffset(text: string, line: number): number {
    let offset = 0;

    for (let current = 1; current < line; current++) {
        const next = text.indexOf("\n", offset);

        if (next === -1) {
            return text.length;
        }

        offset = next + 1;
    }

    return offset;
}

function pad(index: number, total: number): string {
    return String(index).padStart(Math.max(2, String(total).length), "0");
}

function isOlder(run: FileRun, since: Date): boolean {
    const createdAt = run.attachment.createdAt;
    return !(createdAt && createdAt.getTime() >= since.getTime());
}

function collectFileRuns(input: ComposeInput): Map<number, FileRun> {
    const byOffset = new Map<number, FileRun>();
    let index = 0;

    for (const run of input.body.runs) {
        const attachment = input.attachments.get(run.identifier);

        if (!attachment?.mediaIdentifier) {
            continue;
        }

        index++;
        const typeUti = attachment.typeUti ?? run.typeUti;
        byOffset.set(run.offset, {
            offset: run.offset,
            index,
            kind: isImageUti(typeUti) ? "image" : "file",
            typeUti,
            attachment,
        });
    }

    return byOffset;
}

function windowStart(input: ComposeInput, runs: Map<number, FileRun>): number {
    const { text } = input.body;
    const window = input.window ?? {};
    let start = 0;

    if (window.fromLine !== undefined) {
        start = lineStartOffset(text, window.fromLine);
    }

    if (window.since) {
        const since = window.since;
        const ordered = [...runs.values()].sort((a, b) => a.offset - b.offset);
        const firstNew = ordered.find((run) => !isOlder(run, since));

        if (!firstNew) {
            return text.length;
        }

        const olderBefore = ordered.filter((run) => run.offset < firstNew.offset && isOlder(run, since));
        const last = olderBefore[olderBefore.length - 1];

        if (last) {
            start = Math.max(start, last.offset + 1);
        }
    }

    return start;
}

function listItem(input: ComposeInput, run: FileRun, total: number): ExportedItem {
    const sourcePath = input.resolveSource(run.attachment);
    const extension = extname(run.attachment.mediaFilename ?? sourcePath ?? "").toLowerCase();

    return {
        index: run.index,
        kind: run.kind,
        identifier: run.attachment.identifier,
        typeUti: run.typeUti,
        createdAt: run.attachment.createdAt,
        sourcePath,
        exportPath:
            sourcePath && input.placeCopy
                ? input.placeCopy(sourcePath, `${run.kind}-${pad(run.index, total)}${extension}`)
                : null,
    };
}

function markerFor(item: ExportedItem): string {
    const path = item.exportPath ?? item.sourcePath;

    if (!path) {
        return `[${item.kind} ${item.index}: file missing on disk]`;
    }

    return `[${item.kind} ${item.index}: ${path}]`;
}

function placeholderFor(input: ComposeInput, offset: number): string {
    const run = input.body.runs.find((candidate) => candidate.offset === offset);

    if (!run) {
        return "[unknown attachment]";
    }

    const attachment = input.attachments.get(run.identifier);

    if (attachment?.altText) {
        return attachment.altText;
    }

    return `[attachment: ${attachment?.typeUti ?? run.typeUti ?? "unknown"}]`;
}

/**
 * Replaces each U+FFFC in the chosen part of the note with a marker or the attachment's own text. It reads the disk
 * only through resolveSource, and only for the attachments it lists.
 */
export function composeNote(input: ComposeInput): ComposedNote {
    const runs = collectFileRuns(input);
    const { text } = input.body;
    const since = input.window?.since;
    const start = windowStart(input, runs);
    const parts: string[] = [];
    const used: ExportedItem[] = [];
    let cursor = start;

    for (
        let offset = text.indexOf(OBJECT_REPLACEMENT, start);
        offset !== -1;
        offset = text.indexOf(OBJECT_REPLACEMENT, offset + 1)
    ) {
        parts.push(text.slice(cursor, offset));
        const run = runs.get(offset);

        if (!run) {
            parts.push(placeholderFor(input, offset));
        } else if (since && isOlder(run, since)) {
            parts.push(`[${run.kind} ${run.index}: created before ${formatLocal(since)}]`);
        } else {
            const item = listItem(input, run, runs.size);
            parts.push(markerFor(item));
            used.push(item);
        }

        cursor = offset + 1;
    }

    parts.push(text.slice(cursor));
    return { text: parts.join("").replace(/^\n/, ""), items: used, totalItems: runs.size };
}
