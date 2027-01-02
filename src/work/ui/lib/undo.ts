/**
 * One undo stack for every write the web makes. A write that the store can take back pushes an entry with its
 * inverse; a note says what happened and offers Undo for a few seconds, and Cmd Z (Shift Cmd Z to redo) works anywhere
 * outside a text field. The stack lives in the tab: it does not survive a reload, because the store's change log
 * keeps only the new values of an edit.
 */
import { registerCommands } from "@app/work/ui/lib/commands";
import { typesText } from "@app/work/ui/lib/layers";
import { SafeJSON } from "@genesiscz/utils/json";
import { useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";

/**
 * What a run of an undo or redo left alone: the words of the fields that changed after the write ("the title of …"),
 * which keep their later value. Nothing when everything went back.
 */
export type UndoResult = undefined | { kept: string[] };

export interface UndoEntry {
    label: string;
    undo: () => Promise<UndoResult> | Promise<void>;
    redo?: () => Promise<UndoResult> | Promise<void>;
}

/** How the stack tells the person; the tests pass a recorder. */
export interface UndoNotifier {
    pushed(entry: UndoEntry, undo: () => void): void;
    undone(entry: UndoEntry, redo: (() => void) | undefined, kept?: string[]): void;
    redone(entry: UndoEntry, undo: () => void, kept?: string[]): void;
    failed(entry: UndoEntry, what: "undo" | "redo", error: unknown): void;
}

export interface UndoStack {
    push(entry: UndoEntry): void;
    /**
     * Takes the last write back, or `target` when a note offers the undo of one write and later ones came. Resolves the
     * entry, or undefined when there was none (or `target` is no longer on the stack) or one is running.
     */
    undo(target?: UndoEntry): Promise<UndoEntry | undefined>;
    redo(): Promise<UndoEntry | undefined>;
    peekUndo(): UndoEntry | undefined;
    peekRedo(): UndoEntry | undefined;
    subscribe(listener: () => void): () => void;
    /** Drops every entry, also one whose undo or redo is running: the writes of a person who left. */
    clear(): void;
    /** Changes whenever the stack does, for useSyncExternalStore. */
    version(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A list whose entries are told apart by an id (saved views, templates). */
function isIdList(value: unknown): value is { id: string }[] {
    return Array.isArray(value) && value.every((entry) => isRecord(entry) && typeof entry.id === "string");
}

/** One value as text, its keys in order, so two reads of the same document compare as equal. */
function canonical(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonical).join(",")}]`;
    }

    if (isRecord(value)) {
        const entries = Object.entries(value)
            .filter(([, entry]) => entry !== undefined)
            .sort(([left], [right]) => left.localeCompare(right));
        return `{${entries.map(([key, entry]) => `${SafeJSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
    }

    return SafeJSON.stringify(value) ?? "undefined";
}

export function sameValue(left: unknown, right: unknown): boolean {
    return canonical(left) === canonical(right);
}

interface PutBack {
    /** What the write left. */
    written: unknown;
    before: unknown;
    /** What the document holds now. */
    current: unknown;
}

/**
 * The rule of `heldFields` for a whole document with no revision of its own: key by key, and entry by entry of a list
 * with ids, a value goes back only while it is still what the write left. `kept` names the ones that changed since.
 */
export function putBack({ written, before, current }: PutBack): { value: unknown; kept: string[] } {
    const kept: string[] = [];
    const walk = ({ written, before, current }: PutBack, path: string[]): unknown => {
        const now = canonical(current);

        // A value the write did not change, or one already back.
        if (canonical(written) === canonical(before) || now === canonical(before)) {
            return current;
        }

        if (now === canonical(written)) {
            return before;
        }

        const all = [written, before, current];

        if (isRecord(current) && all.every((one) => one === undefined || isRecord(one))) {
            const of = (one: unknown, key: string) => (isRecord(one) ? one[key] : undefined);
            const keys = new Set(all.flatMap((one) => (isRecord(one) ? Object.keys(one) : [])));
            const merged = Object.fromEntries(
                [...keys].flatMap((key) => {
                    const value = walk(
                        { written: of(written, key), before: of(before, key), current: of(current, key) },
                        [...path, key]
                    );
                    return value === undefined ? [] : [[key, value]];
                })
            );

            return before === undefined && Object.keys(merged).length === 0 ? undefined : merged;
        }

        if (isIdList(written) && isIdList(before) && isIdList(current)) {
            const byId = (list: { id: string }[]) => new Map(list.map((entry) => [entry.id, entry]));
            const [wrote, old, held] = [byId(written), byId(before), byId(current)];
            const merged: unknown[] = current.flatMap((entry) => {
                const value = walk({ written: wrote.get(entry.id), before: old.get(entry.id), current: entry }, [
                    ...path,
                    entry.id,
                ]);
                return value === undefined ? [] : [value];
            });

            // What the write removed returns to its old place, unless somebody added it again.
            for (const [index, entry] of before.entries()) {
                if (!held.has(entry.id) && !wrote.has(entry.id)) {
                    merged.splice(Math.min(index, merged.length), 0, old.get(entry.id));
                }
            }

            return merged;
        }

        kept.push(path.join(" "));
        return current;
    };
    const value = walk({ written, before, current }, []);
    return { value, kept };
}

export const UNDO_LIMIT = 50;
export const UNDO_NOTE_MS = 6000;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function createUndoStack(notify: UndoNotifier, limit = UNDO_LIMIT): UndoStack {
    let done: UndoEntry[] = [];
    let undone: UndoEntry[] = [];
    let busy = false;
    let version = 0;
    /** Counts the new writes, so an undo or redo that was waiting knows whether one came meanwhile. */
    let pushes = 0;
    /** Counts the clears: an undo or redo begun before one puts nothing back. */
    let clears = 0;
    const listeners = new Set<() => void>();

    const changed = (): void => {
        version += 1;

        for (const listener of listeners) {
            listener();
        }
    };

    /** The done list with `entry` put back under the `newer` writes that came while it was away. */
    const below = (entry: UndoEntry, newer: number): UndoEntry[] => {
        const at = Math.max(0, done.length - newer);
        return [...done.slice(0, at), entry, ...done.slice(at)].slice(-limit);
    };

    const stack: UndoStack = {
        push(entry) {
            pushes += 1;
            done = [...done, entry].slice(-limit);
            undone = [];
            changed();
            notify.pushed(entry, () => void stack.undo(entry));
        },
        async undo(target) {
            const found = target === undefined ? done.length - 1 : done.indexOf(target);
            const entry = done[found];

            if (entry === undefined || busy) {
                return undefined;
            }

            /** The writes above the entry, which a failed undo puts it back under. */
            const above = done.length - 1 - found;
            busy = true;
            done = done.filter((_, index) => index !== found);
            changed();
            const at = pushes;
            const era = clears;
            let result: Awaited<ReturnType<UndoEntry["undo"]>>;

            try {
                result = await entry.undo();
            } catch (error) {
                if (era !== clears) {
                    return undefined;
                }

                done = below(entry, above + pushes - at);
                notify.failed(entry, "undo", error);
                return undefined;
            } finally {
                busy = false;
                changed();
            }

            if (era !== clears) {
                return entry;
            }

            // A write that came meanwhile ended the redo history, and its note is the one on screen.
            if (pushes !== at) {
                return entry;
            }

            if (entry.redo !== undefined) {
                undone = [...undone, entry];
                changed();
            }

            notify.undone(entry, entry.redo === undefined ? undefined : () => void stack.redo(), result?.kept);
            return entry;
        },
        async redo() {
            const entry = undone.at(-1);

            if (entry?.redo === undefined || busy) {
                return undefined;
            }

            busy = true;
            undone = undone.slice(0, -1);
            changed();
            const at = pushes;
            const era = clears;
            let result: Awaited<ReturnType<UndoEntry["undo"]>>;

            try {
                result = await entry.redo();
            } catch (error) {
                if (era !== clears) {
                    return undefined;
                }

                if (pushes === at) {
                    undone = [...undone, entry];
                }

                notify.failed(entry, "redo", error);
                return undefined;
            } finally {
                busy = false;
                changed();
            }

            if (era !== clears) {
                return entry;
            }

            done = below(entry, pushes - at);
            changed();

            if (pushes === at) {
                notify.redone(entry, () => void stack.undo(), result?.kept);
            }

            return entry;
        },
        peekUndo: () => done.at(-1),
        peekRedo: () => undone.at(-1),
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        clear() {
            clears += 1;
            done = [];
            undone = [];
            changed();
        },
        version: () => version,
    };

    return stack;
}

const NOTE_ID = "work-undo";

/** A note's words. "Undone" only when all of it went back: with a later change the run may have put back nothing. */
export function undoWords(what: "Undo" | "Redo", label: string, kept: readonly string[] | undefined): string {
    return kept === undefined || kept.length === 0
        ? `${what === "Undo" ? "Undone" : "Redone"}: ${label}`
        : `${what}: ${label}. This stays, it changed since: ${kept.join(", ")}`;
}

/**
 * A press closes its note, and the note that answers has the same id, so it would close with it. Kept open, the note
 * becomes the answer: what went back, and what stayed because it changed since.
 */
function keepsNote(run: () => void): (event: { preventDefault(): void }) => void {
    return (event) => {
        event.preventDefault();
        run();
    };
}

/**
 * The notes of the dashboard: one note at a time, replaced by the next write. Sonner merges a note into the one with
 * the same id, so each names both buttons: an older note's Undo (`madeNote`) must not stay under the new words.
 */
export const toastNotifier: UndoNotifier = {
    pushed(entry, undo) {
        toast(entry.label, {
            id: NOTE_ID,
            duration: UNDO_NOTE_MS,
            action: { label: "Undo", onClick: keepsNote(undo) },
            cancel: undefined,
        });
    },
    undone(entry, redo, kept) {
        toast(undoWords("Undo", entry.label, kept), {
            id: NOTE_ID,
            duration: UNDO_NOTE_MS,
            action: redo === undefined ? undefined : { label: "Redo", onClick: keepsNote(redo) },
            cancel: undefined,
        });
    },
    redone(entry, undo, kept) {
        toast(undoWords("Redo", entry.label, kept), {
            id: NOTE_ID,
            duration: UNDO_NOTE_MS,
            action: { label: "Undo", onClick: keepsNote(undo) },
            cancel: undefined,
        });
    },
    failed(entry, what, error) {
        toast.error(`Could not ${what} "${entry.label}": ${messageOf(error)}`, {
            id: NOTE_ID,
            duration: UNDO_NOTE_MS,
            action: undefined,
            cancel: undefined,
        });
    },
};

export const workUndo = createUndoStack(toastNotifier);

/** Records a write that can be taken back, and shows its note with Undo. */
export function pushUndo(entry: UndoEntry): void {
    workUndo.push(entry);
}

/** The labels of the next undo and redo, for a menu row ("Undo: move Fix login"). */
export function useUndoState(): { undo?: string; redo?: string } {
    useSyncExternalStore(workUndo.subscribe, workUndo.version, workUndo.version);
    return { undo: workUndo.peekUndo()?.label, redo: workUndo.peekRedo()?.label };
}

/** Cmd Z and Shift Cmd Z (Ctrl elsewhere) outside text fields, and the Undo and Redo rows of the command menu. */
export function useUndoKeys(): void {
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "z") {
                return;
            }

            // A text field keeps the browser's own undo of typing.
            if (typesText(event.target) || event.defaultPrevented) {
                return;
            }

            event.preventDefault();
            void (event.shiftKey ? workUndo.redo() : workUndo.undo());
        };

        window.addEventListener("keydown", onKeyDown);
        const unregister = registerCommands([
            {
                id: "undo",
                title: "Undo the last change",
                keys: ["mod+z"],
                group: "Edit",
                when: () => workUndo.peekUndo() !== undefined,
                run: () => void workUndo.undo(),
            },
            {
                id: "redo",
                title: "Redo",
                keys: ["shift+mod+z"],
                group: "Edit",
                when: () => workUndo.peekRedo() !== undefined,
                run: () => void workUndo.redo(),
            },
        ]);

        return () => {
            window.removeEventListener("keydown", onKeyDown);
            unregister();
        };
    }, []);
}
