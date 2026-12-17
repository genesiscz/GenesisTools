export interface NoteSummary {
    id: number;
    identifier: string;
    title: string;
    folder: string | null;
    modifiedAt: Date | null;
    attachmentCount: number;
    locked: boolean;
    trashed: boolean;
}

/** One U+FFFC in the note text and the attachment the note body says sits there. */
export interface AttachmentRun {
    /** UTF-16 offset of the placeholder in the note text. */
    offset: number;
    identifier: string;
    typeUti: string | null;
}

export interface NoteBody {
    text: string;
    runs: AttachmentRun[];
}

export interface AttachmentRecord {
    identifier: string;
    typeUti: string | null;
    createdAt: Date | null;
    altText: string | null;
    mediaIdentifier: string | null;
    mediaFilename: string | null;
    mediaGeneration: string | null;
}

export interface ExportedItem {
    /** 1-based position among the file attachments of the whole note. */
    index: number;
    kind: "image" | "file";
    identifier: string;
    typeUti: string | null;
    createdAt: Date | null;
    sourcePath: string | null;
    exportPath: string | null;
}

export interface ComposedNote {
    text: string;
    /** Only the items inside the printed part. */
    items: ExportedItem[];
    totalItems: number;
}
