/**
 * Unsent and unsaved text, kept per item (or per page, for words about several items) and field in the tab's session
 * storage, so a draft survives Escape, a click outside, a close, opening another item, a reload and a refused save. It
 * goes away when it is sent or saved, or thrown away by the person, and it exists only while the words differ from
 * where the field started (V-13). The item detail, the comment box, the verb dialogs, the grid's state menu and quick
 * add row, the bulk bar, the Workers page, triage and the power dialogs all keep their words here. The shape carries `v` so a later shape can read this one.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import { useState, useSyncExternalStore } from "react";
import { z } from "zod/mini";

/**
 * The fields that keep a draft: the text, the acceptance and the title; the comment box (W-01), an edit of one comment
 * (`comment:<id>`) and of the proof; the small forms of the detail (a new child's title, a blocker, an attachment); the
 * words of a state move (`verb:finish`, `verb:drop`, `verb:reopen`, `verb:confirm`, `verb:finish-commits`), the same
 * draft in the dialog, the grid's state menu, the keys' state list, the bulk bar and triage; the note of a claim
 * reopened on the Workers page; the title triage's Accept gives one item; the title of the grid's quick add row
 * (`new-title`, kept per page as `add:<project>`); and each field of a power dialog (`form:<name>`, see `useKeptFields`).
 */
export type DraftField =
    | "body"
    | "acceptance"
    | "title"
    | "comment"
    | `comment:${string}`
    | "proof"
    | "child-title"
    | "blocker"
    | "blocker-note"
    | "origin-reply"
    | "agent-note"
    | "attach"
    | "attach-note"
    | `verb:${string}`
    | "reopen-note"
    | "accept-title"
    | "new-title"
    | `form:${string}`;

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

/**
 * The parts of this tab that show whether a draft waits ("Unsent comment"). Session storage tells no other part of the
 * same tab, so every write here tells them; nothing is registered on the window.
 */
const watchers = new Set<() => void>();

function tell(): void {
    for (const watcher of watchers) {
        watcher();
    }
}

function watchDrafts(watcher: () => void): () => void {
    watchers.add(watcher);
    return () => {
        watchers.delete(watcher);
    };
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

    tell();
}

export function clearDraft(ref: string, field: DraftField, store = sessionStore()): void {
    const had = store?.getItem(draftKey(ref, field));
    store?.removeItem(draftKey(ref, field));

    if (had !== null && had !== undefined) {
        tell();
    }
}

/** True when a write of `sent` may drop the draft: nothing newer was typed while it was on its way. */
export function stillSent(ref: string, field: DraftField, sent: string, store = sessionStore()): boolean {
    const kept = readDraft(ref, field, store);
    return kept === undefined || kept.text.trim() === sent.trim();
}

/** True when typed words differ from where the field started; only then are they a draft (V-13). */
export function differs(text: string, start: string): boolean {
    return text.trim() !== start.trim();
}

/**
 * Keeps typed words as the draft of a field, or drops the draft when the words are back where the field started: empty,
 * or the saved text an edit opened with. An editor left open with no change leaves no "Unsaved draft" behind (V-13).
 */
export function keepDraft(
    ref: string,
    field: DraftField,
    text: string,
    start = "",
    rev = 0,
    store = sessionStore()
): void {
    if (differs(text, start)) {
        writeDraft(ref, field, { text, rev }, store);
    } else {
        clearDraft(ref, field, store);
    }
}

/** The words of a state move on one item (`verb:finish`): the same draft wherever that verb asks for them. */
export function verbField(verb: string): DraftField {
    return `verb:${verb}`;
}

/** The commit ids a finish names, kept beside its proof. */
export const FINISH_COMMITS_FIELD: DraftField = "verb:finish-commits";

/**
 * Where the words about some items wait: the item's own draft when there is one item, so a reason typed for it in the
 * bulk bar or triage is the same draft as in its dialog; otherwise the page's (`bulk:atlas-web`).
 */
export function draftScope(refs: readonly string[], page: string): string {
    return refs.length === 1 ? refs[0] : page;
}

/** The draft that waits for this field, as it changes in this tab; it draws again only when one comes or goes. */
export function useDraft(ref: string, field: DraftField): Draft | undefined {
    const raw = useSyncExternalStore(
        watchDrafts,
        () => (readDraft(ref, field) === undefined ? "" : draftKey(ref, field)),
        () => ""
    );
    return raw === "" ? undefined : readDraft(ref, field);
}

/** A text field whose words are kept as a draft while they are typed. */
export interface KeptField {
    /** The words in the field now. */
    text: string;
    /** Takes the typed words: kept as the draft, or the draft dropped once they are back where the field started. */
    set: (next: string) => void;
    /** Throws the words away: after a send, or on the person's Cancel or Discard. */
    clear: () => void;
    /** The draft that waited when the field was shown; its line says "Not sent yet: your … from <time>" while the words differ. */
    kept: Draft | undefined;
}

interface Held {
    key: string;
    text: string;
    kept: Draft | undefined;
}

function heldFor(ref: string, field: DraftField, start: string): Held {
    const draft = readDraft(ref, field);
    // A draft equal to the start is no draft: one written before V-13 is left unshown.
    const waits = draft !== undefined && differs(draft.text, start) ? draft : undefined;
    return { key: draftKey(ref, field), text: waits?.text ?? start, kept: waits };
}

/**
 * A text field's value that is kept as a draft while it is typed: Escape, a click outside, a close, another item and a
 * reload bring it back, with the draft it came from in `kept`. `start` is where the field begins (empty, or the saved
 * text an edit opens with); the same words there leave no draft.
 */
export function useKeptField(ref: string, field: DraftField, start = ""): KeptField {
    const key = draftKey(ref, field);
    const [held, setHeld] = useState(() => heldFor(ref, field, start));
    let now = held;

    // Another item or verb in the same place reads its own draft (the state of a render, set while it renders).
    if (held.key !== key) {
        now = heldFor(ref, field, start);
        setHeld(now);
    }

    return {
        text: now.text,
        kept: differs(now.text, start) ? now.kept : undefined,
        set: (next) => {
            setHeld({ ...now, text: next });
            keepDraft(ref, field, next, start);
        },
        clear: () => {
            setHeld({ key, text: start, kept: undefined });
            clearDraft(ref, field);
        },
    };
}

/** The pair form of `useKeptField` for an empty start: `[text, set, clear]`. */
export function useKeptText(ref: string, field: DraftField): [string, (next: string) => void, () => void] {
    const kept = useKeptField(ref, field);
    return [kept.text, kept.set, kept.clear];
}

/** The power dialogs' old store (before 2026-12-15): one record of every field per dialog and target. */
const OLD_FORM_PREFIX = "gt-work-power-draft:v1";

/** The field of one input of a form that is kept as a whole (a power dialog): `form:title`. */
export function formField(name: string): DraftField {
    return `form:${name}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Moves a draft of the power dialogs' old store (`gt-work-power-draft:v1:<scope>`, one record of all the fields) into
 * this store once, one draft per field, and deletes the old key, so words typed before the move come back one time.
 * A field that already has a draft here keeps it.
 */
export function adoptOldFormDraft(
    scope: string,
    starts: Readonly<Record<string, string>>,
    store = sessionStore()
): void {
    const key = `${OLD_FORM_PREFIX}:${scope}`;
    const raw = store?.getItem(key);

    if (raw === null || raw === undefined) {
        return;
    }

    store?.removeItem(key);
    let parsed: unknown;

    try {
        parsed = SafeJSON.parse(raw);
    } catch (error) {
        console.debug("[work drafts] an old dialog draft is unreadable", error);
        return;
    }

    if (!isRecord(parsed)) {
        return;
    }

    for (const name in starts) {
        const text = parsed[name];

        if (typeof text === "string" && readDraft(scope, formField(name), store) === undefined) {
            keepDraft(scope, formField(name), text, starts[name], 0, store);
        }
    }
}

/** The fields of a form as they wait: the kept words of each, and the newest draft among them for the kept line. */
export interface HeldForm<K extends string> {
    scope: string;
    values: Record<K, string>;
    kept: Draft | undefined;
}

/**
 * Reads a form's drafts (after moving an old one in). `fresh` starts every field from `starts` and shows no draft: a
 * dialog opened with words of its own (a paste, a selection); its first change writes over the waiting drafts.
 */
export function readKeptForm<K extends string>(
    scope: string,
    starts: Record<K, string>,
    fresh = false,
    store = sessionStore()
): HeldForm<K> {
    adoptOldFormDraft(scope, starts, store);
    const values = { ...starts };
    let kept: Draft | undefined;

    for (const name in starts) {
        const draft = fresh ? undefined : readDraft(scope, formField(name), store);

        if (draft !== undefined && differs(draft.text, starts[name])) {
            values[name] = draft.text;
            kept = kept === undefined || draft.ts > kept.ts ? draft : kept;
        }
    }

    return { scope, values, kept };
}

/** Keeps every field of a form: a field back where it started drops its draft (V-13). */
export function keepForm<K extends string>(
    scope: string,
    values: Record<K, string>,
    starts: Record<K, string>,
    store = sessionStore()
): void {
    for (const name in starts) {
        keepDraft(scope, formField(name), values[name], starts[name], 0, store);
    }
}

function formDiffers<K extends string>(values: Record<K, string>, starts: Record<K, string>): boolean {
    for (const name in starts) {
        if (differs(values[name], starts[name])) {
            return true;
        }
    }

    return false;
}

/** Several text fields of one form, kept together: one draft per field in this store, one kept line for all of them. */
export interface KeptFields<K extends string> {
    values: Record<K, string>;
    set: (patch: Partial<Record<K, string>>) => void;
    /** Throws every field's words away: after the action, or on the person's Discard. */
    clear: () => void;
    /** The newest draft that waited when the form was shown, while a field still differs from where it started. */
    kept: Draft | undefined;
}

/**
 * The fields of a form (a power dialog: spot, paste, split, duplicate, handoff, snooze) kept as drafts while they are
 * typed, under `scope` (the dialog and its target, `split:w_atlas01`). Escape, a click outside, Cancel and a reload bring
 * them back, with the kept line's time and Discard.
 */
export function useKeptFields<K extends string>(
    scope: string,
    starts: Record<K, string>,
    fresh = false
): KeptFields<K> {
    const [held, setHeld] = useState(() => readKeptForm(scope, starts, fresh));
    let now = held;

    // The same dialog opened for another target reads that target's drafts.
    if (held.scope !== scope) {
        now = readKeptForm(scope, starts, fresh);
        setHeld(now);
    }

    return {
        values: now.values,
        kept: formDiffers(now.values, starts) ? now.kept : undefined,
        set: (patch) => {
            const values = { ...now.values, ...patch };
            setHeld({ ...now, values });
            keepForm(scope, values, starts);
        },
        clear: () => {
            setHeld({ scope, values: { ...starts }, kept: undefined });
            keepForm(scope, starts, starts);
        },
    };
}
