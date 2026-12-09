/**
 * Unsaved text of the item detail, kept per item and field in the tab's session storage, so a draft survives opening
 * another item, a reload and a refused save. It goes away when it is saved or thrown away. The shape carries `v` so a
 * later shape can read this one.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod/mini";

export type DraftField = "body" | "acceptance" | "title";

export interface Draft {
    v: 1;
    text: string;
    /** The revision of the item when the edit started; the save sends it, so a change made since is caught. */
    rev: number;
    ts: string;
}

const draftSchema = z.object({
    v: z.literal(1),
    text: z.string(),
    rev: z.int().check(z.nonnegative()),
    ts: z.string(),
});

const PREFIX = "gt-work-draft:v1";

/** The storage the drafts use: the tab's session storage, or none on the server and in a locked-down browser. */
export interface DraftStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

function sessionStore(): DraftStorage | undefined {
    try {
        return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
    } catch (error) {
        console.debug("[work detail] the session storage cannot be read, drafts stay in memory", error);
        return undefined;
    }
}

export function draftKey(ref: string, field: DraftField): string {
    return `${PREFIX}:${ref}:${field}`;
}

export function readDraft(ref: string, field: DraftField, store = sessionStore()): Draft | undefined {
    const raw = store?.getItem(draftKey(ref, field));

    if (raw === null || raw === undefined) {
        return undefined;
    }

    const parsed = draftSchema.safeParse(SafeJSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
}

export function writeDraft(
    ref: string,
    field: DraftField,
    draft: Omit<Draft, "v" | "ts">,
    store = sessionStore()
): void {
    try {
        store?.setItem(
            draftKey(ref, field),
            SafeJSON.stringify({ v: 1, text: draft.text, rev: draft.rev, ts: new Date().toISOString() })
        );
    } catch (error) {
        console.debug("[work detail] the draft could not be kept", error);
    }
}

export function clearDraft(ref: string, field: DraftField, store = sessionStore()): void {
    store?.removeItem(draftKey(ref, field));
}
