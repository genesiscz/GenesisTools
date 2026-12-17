import { extname, join } from "node:path";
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
    /** Keep the part of the note after the last older attachment that precedes the first newer one. */
    since?: Date;
    /** 1-based line of the full note text where the printed part starts. */
    fromLine?: number;
}

export interface ComposeInput {
    body: NoteBody;
    attachments: Map<string, AttachmentRecord>;
    resolveSource: (attachment: AttachmentRecord) => string | null;
    outDir: string;
    window?: NoteWindow;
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

function buildItems(input: ComposeInput): Map<number, ExportedItem> {
    const byOffset = new Map<number, ExportedItem>();
    const fileRuns = input.body.runs.filter((run) => input.attachments.get(run.identifier)?.mediaIdentifier);
    let index = 0;

    for (const run of fileRuns) {
        const attachment = input.attachments.get(run.identifier);

        if (!attachment) {
            continue;
        }

        index++;
        const kind = isImageUti(attachment.typeUti ?? run.typeUti) ? "image" : "file";
        const sourcePath = input.resolveSource(attachment);
        const extension = extname(attachment.mediaFilename ?? sourcePath ?? "").toLowerCase();
        byOffset.set(run.offset, {
            index,
            kind,
            identifier: attachment.identifier,
            typeUti: attachment.typeUti ?? run.typeUti,
            createdAt: attachment.createdAt,
            sourcePath,
            exportPath: sourcePath ? join(input.outDir, `${kind}-${pad(index, fileRuns.length)}${extension}`) : null,
        });
    }

    return byOffset;
}

function windowStart(input: ComposeInput, items: Map<number, ExportedItem>): number {
    const { text } = input.body;
    const window = input.window ?? {};
    let start = 0;

    if (window.fromLine !== undefined) {
        start = lineStartOffset(text, window.fromLine);
    }

    if (window.since) {
        const sinceMs = window.since.getTime();
        const ordered = [...items.entries()].sort((a, b) => a[0] - b[0]);
        const firstNew = ordered.find(([, item]) => item.createdAt && item.createdAt.getTime() >= sinceMs);

        if (!firstNew) {
            return text.length;
        }

        const olderBefore = ordered.filter(
            ([offset, item]) => offset < firstNew[0] && !(item.createdAt && item.createdAt.getTime() >= sinceMs)
        );
        const last = olderBefore[olderBefore.length - 1];

        if (last) {
            start = Math.max(start, last[0] + 1);
        }
    }

    return start;
}

function markerFor(item: ExportedItem): string {
    if (!item.exportPath) {
        return `[${item.kind} ${item.index}: file missing on disk]`;
    }

    return `[${item.kind} ${item.index}: ${item.exportPath}]`;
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

/** Replaces each U+FFFC in the chosen part of the note with a marker or the attachment's own text. */
export function composeNote(input: ComposeInput): ComposedNote {
    const items = buildItems(input);
    const { text } = input.body;
    const start = windowStart(input, items);
    const parts: string[] = [];
    const used: ExportedItem[] = [];
    let cursor = start;

    for (
        let offset = text.indexOf(OBJECT_REPLACEMENT, start);
        offset !== -1;
        offset = text.indexOf(OBJECT_REPLACEMENT, offset + 1)
    ) {
        parts.push(text.slice(cursor, offset));
        const item = items.get(offset);

        if (item) {
            parts.push(markerFor(item));
            used.push(item);
        } else {
            parts.push(placeholderFor(input, offset));
        }

        cursor = offset + 1;
    }

    parts.push(text.slice(cursor));
    return { text: parts.join("").replace(/^\n/, ""), items: used, totalItems: items.size };
}
