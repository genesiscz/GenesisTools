/**
 * One undo stack for every write the web makes. A write that the store can take back pushes an entry with its
 * inverse; a note says what happened and offers Undo for a few seconds, and Cmd Z (Shift Cmd Z to redo) works anywhere
 * outside a text field. The stack lives in the tab: it does not survive a reload, because the store's change log
 * keeps only the new values of an edit.
 */
import { registerCommands } from "@app/work/ui/lib/commands";
import { typesText } from "@app/work/ui/lib/layers";
import { useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";

export interface UndoEntry {
    label: string;
    undo: () => Promise<void>;
    redo?: () => Promise<void>;
}

/** How the stack tells the person; the tests pass a recorder. */
export interface UndoNotifier {
    pushed(entry: UndoEntry, undo: () => void): void;
    undone(entry: UndoEntry, redo: (() => void) | undefined): void;
    redone(entry: UndoEntry, undo: () => void): void;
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

            try {
                await entry.undo();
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

            notify.undone(entry, entry.redo === undefined ? undefined : () => void stack.redo());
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

            try {
                await entry.redo();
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
                notify.redone(entry, () => void stack.undo());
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

/** The notes of the dashboard: one note at a time, replaced by the next write. */
export const toastNotifier: UndoNotifier = {
    pushed(entry, undo) {
        toast(entry.label, { id: NOTE_ID, duration: UNDO_NOTE_MS, action: { label: "Undo", onClick: undo } });
    },
    undone(entry, redo) {
        toast(`Undone: ${entry.label}`, {
            id: NOTE_ID,
            duration: UNDO_NOTE_MS,
            ...(redo === undefined ? {} : { action: { label: "Redo", onClick: redo } }),
        });
    },
    redone(entry, undo) {
        toast(`Redone: ${entry.label}`, {
            id: NOTE_ID,
            duration: UNDO_NOTE_MS,
            action: { label: "Undo", onClick: undo },
        });
    },
    failed(entry, what, error) {
        toast.error(`Could not ${what} "${entry.label}": ${messageOf(error)}`, { id: NOTE_ID, duration: UNDO_NOTE_MS });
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
