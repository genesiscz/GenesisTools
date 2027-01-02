/**
 * Files the owner attaches to an item (a pasted screenshot, a dropped log). Each one is copied into the work store's
 * folder, `attachments/<item id>/<hash>-<name>`, and the item gets a pointer of kind "file" whose target is that
 * absolute path, so an agent opens it with any file tool. The web door is the only writer of the folder; a link or a
 * typed path is a plain pointer with no copy (ADR 0059).
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { COMMENT_CURRENT_SQL } from "./store/view";

const log = logger.child({ component: "work:attachments" });

/** About 20 MB: a screenshot or a log, not a video. */
export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

const ITEM_ID = /^[wh]_[a-z0-9]+$/;
const STORED_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

/** `~/.genesis-tools/work/attachments`, beside work.db. */
export function attachmentsDir(): string {
    return genesisToolsDir("work", "attachments");
}

/** A file name the folder can hold: letters, digits, dots, dashes and underscores; any other run becomes one dash. */
export function safeFileName(name: string): string {
    const base = basename(name.replaceAll("\\", "/"))
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        // A stored name with ".." is refused by every reader, so none is written.
        .replace(/\.{2,}/g, ".")
        .replace(/^[-.]+/, "")
        .slice(-120);
    return base.length > 0 ? base : "attachment";
}

export interface StoredAttachment {
    /** The absolute path, the target of the item's pointer. */
    path: string;
    /** The name inside the item's folder. */
    file: string;
    bytes: number;
    /** False when the same bytes under the same name were already there. */
    created: boolean;
}

/** Copies the bytes into the item's folder; the same bytes under the same name land on the same file. */
export function storeAttachment(input: { item: string; name: string; bytes: Uint8Array }): StoredAttachment {
    if (!ITEM_ID.test(input.item)) {
        throw new Error(`An attachment belongs to an item id (w_…), not "${input.item}".`);
    }

    const hash = createHash("sha256").update(input.bytes).digest("hex").slice(0, 12);
    const file = `${hash}-${safeFileName(input.name)}`;
    const dir = join(attachmentsDir(), input.item);
    const path = join(dir, file);
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    const there = lstatSync(path, { throwIfNoEntry: false });

    // A link in the store's folder would carry the write outside it.
    if ((folder && !folder.isDirectory()) || (there && !there.isFile())) {
        throw new Error(`${path} is not a file of the attachment store; remove the link there.`);
    }

    const created = !there;

    if (created) {
        mkdirSync(dir, { recursive: true });
        // "wx" fails on anything that appeared since, a link included.
        writeFileSync(path, input.bytes, { flag: "wx" });
    }

    return { path, file, bytes: input.bytes.byteLength, created };
}

/** Takes back a copy whose pointer the store refused, so no file stays that no item points at. */
export function forgetAttachment(stored: StoredAttachment): void {
    if (stored.created && isOwnFile(stored.path)) {
        unlinkSync(stored.path);
    }
}

/** True when the item's folder is a real folder and the file a real file: a link leads outside the store. */
function isOwnFile(path: string): boolean {
    return (
        lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() === true &&
        lstatSync(path, { throwIfNoEntry: false })?.isFile() === true
    );
}

/** True for a copy in the store's folder (`attachments/<item id>/<file>`); a typed path elsewhere is never one. */
export function isStoredAttachment(path: string): boolean {
    const inside = relative(attachmentsDir(), path);
    const [item, file, ...rest] = inside.split(sep);
    return (
        rest.length === 0 &&
        item !== undefined &&
        file !== undefined &&
        ITEM_ID.test(item) &&
        STORED_FILE.test(file) &&
        !file.includes("..")
    );
}

/**
 * Removes a stored copy, and the item's folder when it is left empty. A path outside the store's folder is never
 * touched. True when a file went.
 */
export function dropAttachment(path: string): boolean {
    if (!isStoredAttachment(path) || !isOwnFile(path)) {
        return false;
    }

    unlinkSync(path);
    const dir = dirname(path);

    if (readdirSync(dir).length === 0) {
        rmdirSync(dir);
    }

    return true;
}

/** How long a stored copy stays after its last pointer was removed. */
export const REMOVED_ATTACHMENT_DAYS = 30;

/**
 * Removes the stored copies whose pointer the journal says was removed over 30 days ago (w_tgovp3em), and that no
 * pointer, item text or comment names now. Returns how many files went.
 */
export function sweepRemovedAttachments(db: Database, now: Date): number {
    const before = new Date(now.getTime() - REMOVED_ATTACHMENT_DAYS * 86_400_000).toISOString();
    const removed = db
        .query<{ target: string }, [string]>(
            `SELECT json_extract(payload, '$.pointer.target') AS target FROM changes
             WHERE kind = 'unpointed' GROUP BY target HAVING MAX(ts) < ?`
        )
        .all(before);
    let gone = 0;

    for (const { target } of removed) {
        if (!isStoredAttachment(target) || !isOwnFile(target)) {
            continue;
        }

        // A pointer or a text names a copy by its path or its address. Both hold the file name, which starts with its
        // own hash, and the address encodes none of its characters. A comment counts by the words it has now.
        const named = db
            .query(
                `SELECT 1 FROM pointers WHERE instr(target, ?1) > 0
                 UNION ALL SELECT 1 FROM items
                     WHERE instr(coalesce(body, '') || coalesce(acceptance, '') || fields, ?1) > 0
                 UNION ALL SELECT 1 FROM changes c
                     WHERE c.kind IN ('commented', 'comment-edited')
                       AND instr(json_extract(c.payload, '$.text'), ?1) > 0 AND ${COMMENT_CURRENT_SQL}
                 LIMIT 1`
            )
            .get(basename(target));

        if (named === null && dropAttachment(target)) {
            log.info({ path: target }, "removed a stored attachment that nothing names");
            gone++;
        }
    }

    return gone;
}

/** The stored file of an item, or null for a name the folder cannot hold (a path, "..") or a file that is not there. */
export function attachmentPath(item: string, file: string): string | null {
    if (!ITEM_ID.test(item) || !STORED_FILE.test(file) || file.includes("..")) {
        return null;
    }

    const path = join(attachmentsDir(), item, file);
    return isOwnFile(path) ? path : null;
}
