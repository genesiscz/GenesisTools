import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MacDatabase } from "@genesiscz/utils/macos/MacDatabase";
import type { AttachmentRecord, NoteSummary } from "./types";

const APPLE_EPOCH_OFFSET = 978307200;
const TRASH_FOLDER_TYPE = 1;
const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

export const NOTES_CONTAINER = join(homedir(), "Library", "Group Containers", "group.com.apple.notes");

interface NoteRow {
    id: number;
    identifier: string;
    title: string | null;
    folder: string | null;
    folderType: number | null;
    modified: number | null;
    locked: number | null;
    attachments: number | null;
}

interface AttachmentRow {
    identifier: string;
    typeUti: string | null;
    created: number | null;
    altText: string | null;
    mediaIdentifier: string | null;
    mediaFilename: string | null;
    mediaGeneration: string | null;
}

function toDate(coreDataSeconds: number | null): Date | null {
    return coreDataSeconds === null ? null : new Date((coreDataSeconds + APPLE_EPOCH_OFFSET) * 1000);
}

function toSummary(row: NoteRow): NoteSummary {
    return {
        id: row.id,
        identifier: row.identifier,
        title: row.title ?? "",
        folder: row.folder,
        modifiedAt: toDate(row.modified),
        attachmentCount: row.attachments ?? 0,
        locked: row.locked === 1,
        trashed: row.folderType === TRASH_FOLDER_TYPE,
    };
}

function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Picks the notes first (the filter and the limit run inside), then joins the folder and counts the attachments of
 * those notes only. The filter names columns of ZICCLOUDSYNCINGOBJECT without an alias.
 */
function noteQuery(filter: string, limit = ""): string {
    return `
    SELECT n.Z_PK AS id, n.ZIDENTIFIER AS identifier, n.ZTITLE1 AS title, f.ZTITLE2 AS folder,
           f.ZFOLDERTYPE AS folderType, n.ZMODIFICATIONDATE1 AS modified, n.ZISPASSWORDPROTECTED AS locked,
           (SELECT count(*) FROM ZICCLOUDSYNCINGOBJECT a WHERE a.ZNOTE = n.Z_PK AND a.ZMEDIA IS NOT NULL) AS attachments
    FROM (
        SELECT Z_PK, ZIDENTIFIER, ZTITLE1, ZFOLDER, ZMODIFICATIONDATE1, ZISPASSWORDPROTECTED
        FROM ZICCLOUDSYNCINGOBJECT
        WHERE ZNOTEDATA IS NOT NULL AND coalesce(ZMARKEDFORDELETION, 0) = 0${filter}
        ORDER BY ZMODIFICATIONDATE1 DESC${limit}
    ) n
    LEFT JOIN ZICCLOUDSYNCINGOBJECT f ON f.Z_PK = n.ZFOLDER
    ORDER BY n.ZMODIFICATIONDATE1 DESC`;
}

/** Read-only view of NoteStore.sqlite. Nothing here writes to the database or to Notes. */
export class NoteStore extends MacDatabase {
    protected readonly dbPath: string;
    protected readonly dbLabel = "Apple Notes database";
    protected readonly fullDiskAccess = { reason: "read your Apple Notes", feature: "notes" } as const;
    protected readonly notFoundMessage = "Make sure Notes.app has been used on this Mac.";
    readonly container: string;
    private accountMediaRoots: string[] | null = null;

    constructor(container: string = NOTES_CONTAINER) {
        super();
        this.container = container;
        this.dbPath = join(container, "NoteStore.sqlite");
    }

    /** Where original files live: the container's Media folder first, then Accounts/<account>/Media of each account. */
    mediaRoots(): string[] {
        if (this.accountMediaRoots === null) {
            const accounts = join(this.container, "Accounts");
            this.accountMediaRoots = existsSync(accounts)
                ? readdirSync(accounts)
                      .sort()
                      .map((account) => join(accounts, account, "Media"))
                      .filter((folder) => existsSync(folder))
                : [];
        }

        return [join(this.container, "Media"), ...this.accountMediaRoots];
    }

    listNotes(options: { query?: string; limit?: number } = {}): NoteSummary[] {
        const db = this.getDb();
        const params: (string | number)[] = [];
        let filter = "";

        if (options.query) {
            const pattern = `%${escapeLike(options.query)}%`;
            filter = " AND (ZTITLE1 LIKE ? ESCAPE '\\' OR ZSNIPPET LIKE ? ESCAPE '\\')";
            params.push(pattern, pattern);
        }

        params.push(options.limit ?? 50);
        return db
            .query<NoteRow, (string | number)[]>(noteQuery(filter, " LIMIT ?"))
            .all(...params)
            .map(toSummary);
    }

    /** A Z_PK number, a note UUID, or a title (case-insensitive, exact). Several matches are all returned. */
    findNotes(ref: string): NoteSummary[] {
        const db = this.getDb();

        if (/^\d+$/.test(ref)) {
            return db.query<NoteRow, [number]>(noteQuery(" AND Z_PK = ?")).all(Number(ref)).map(toSummary);
        }

        if (UUID.test(ref)) {
            return db.query<NoteRow, [string]>(noteQuery(" AND ZIDENTIFIER = ?")).all(ref.toUpperCase()).map(toSummary);
        }

        return db.query<NoteRow, [string]>(noteQuery(" AND lower(ZTITLE1) = lower(?)")).all(ref).map(toSummary);
    }

    readBody(noteId: number): Uint8Array | null {
        const row = this.getDb()
            .query<{ data: Uint8Array | null }, [number]>("SELECT ZDATA AS data FROM ZICNOTEDATA WHERE ZNOTE = ?")
            .get(noteId);
        return row?.data ?? null;
    }

    readAttachments(identifiers: string[]): Map<string, AttachmentRecord> {
        const found = new Map<string, AttachmentRecord>();

        if (identifiers.length === 0) {
            return found;
        }

        const marks = identifiers.map(() => "?").join(",");
        const rows = this.getDb()
            .query<AttachmentRow, string[]>(
                `SELECT a.ZIDENTIFIER AS identifier, a.ZTYPEUTI AS typeUti, a.ZCREATIONDATE AS created,
                        a.ZALTTEXT AS altText, m.ZIDENTIFIER AS mediaIdentifier, m.ZFILENAME AS mediaFilename,
                        m.ZGENERATION1 AS mediaGeneration
                 FROM ZICCLOUDSYNCINGOBJECT a
                 LEFT JOIN ZICCLOUDSYNCINGOBJECT m ON m.Z_PK = a.ZMEDIA
                 WHERE a.ZIDENTIFIER IN (${marks})`
            )
            .all(...identifiers);

        for (const row of rows) {
            found.set(row.identifier, {
                identifier: row.identifier,
                typeUti: row.typeUti,
                createdAt: toDate(row.created),
                altText: row.altText,
                mediaIdentifier: row.mediaIdentifier,
                mediaFilename: row.mediaFilename,
                mediaGeneration: row.mediaGeneration,
            });
        }

        return found;
    }
}
