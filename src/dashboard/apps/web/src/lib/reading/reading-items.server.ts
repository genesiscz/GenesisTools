/**
 * Reading-item row mapping and the owner-scoped update.
 *
 * Server-only on purpose: these plain functions use the database, so they must not be exported from a
 * *.functions.ts file, which client code imports.
 */

import { and, eq } from "drizzle-orm";
import { db, type ReadingItem, readingItems } from "@/drizzle";
import type { ReadingItemRow } from "./reading.functions";

export function toReadingItemRow(item: ReadingItem): ReadingItemRow {
    return {
        ...item,
        tags: item.tags ?? [],
    };
}

const READING_ITEM_PATCH_FIELDS = [
    "title",
    "author",
    "type",
    "url",
    "coverUrl",
    "status",
    "currentPage",
    "totalPages",
    "rating",
    "tags",
] as const satisfies ReadonlyArray<keyof ReadingItem>;

export type ReadingItemPatch = Partial<Pick<ReadingItem, (typeof READING_ITEM_PATCH_FIELDS)[number]>>;

function copyPatchField<K extends keyof ReadingItemPatch>(
    target: ReadingItemPatch,
    source: ReadingItemPatch,
    field: K
): void {
    target[field] = source[field];
}

/** The client sends an untyped object; only editable fields may reach `.set()`, never `userId` or `id`. */
function pickReadingItemPatch(patch: ReadingItemPatch): ReadingItemPatch {
    const picked: ReadingItemPatch = {};
    for (const field of READING_ITEM_PATCH_FIELDS) {
        if (Object.hasOwn(patch, field)) {
            copyPatchField(picked, patch, field);
        }
    }

    return picked;
}

interface UpdateReadingItemForUserOptions {
    userId: string;
    data: { id: string; patch: ReadingItemPatch };
    onUpdated: (userId: string) => void;
}

export function updateReadingItemForUser({ userId, data, onUpdated }: UpdateReadingItemForUserOptions): ReadingItemRow {
    const updated = db
        .update(readingItems)
        .set({ ...pickReadingItemPatch(data.patch), updatedAt: new Date().toISOString() })
        .where(and(eq(readingItems.id, data.id), eq(readingItems.userId, userId)))
        .returning()
        .get();

    if (!updated) {
        throw new Error(`[reading] updateReadingItem: item ${data.id} not found after update`);
    }

    onUpdated(userId);

    return toReadingItemRow(updated);
}
