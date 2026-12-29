/**
 * The one table of keyboard shortcuts. A view passes handlers by id; the help sheet prints this table, so the sheet
 * and the behaviour cannot disagree. A sequence such as "g t" is two presses within 800 ms.
 */
import { ensureEscapeListener, escapeReachesPage, typesText } from "@app/work/ui/lib/layers";
import { workSettingsStore } from "@app/work/ui/lib/settings";
import { useEffect, useRef } from "react";

export interface WorkKeySpec {
    id: string;
    /** "j", "shift+c", "mod+k" (Cmd on a Mac, Ctrl elsewhere), or a sequence "g t". */
    keys: string;
    label: string;
    group: "Move" | "Item" | "View" | "Find";
    /** A second press that does the same. */
    alias?: string;
}

export const WORK_KEYS = [
    { id: "next", keys: "j", label: "Next row or card; an open detail follows", group: "Move" },
    { id: "previous", keys: "k", label: "Previous row or card; an open detail follows", group: "Move" },
    { id: "open", keys: "enter", label: "Open the item", group: "Move" },
    { id: "focus-detail", keys: "i", label: "Move the focus into the open detail", group: "Move" },
    { id: "close", keys: "escape", label: "Close the detail or clear the selection", group: "Move" },
    { id: "select", keys: "x", label: "Select the row", group: "Item" },
    { id: "create", keys: "c", label: "New item beside this one", group: "Item" },
    { id: "create-child", keys: "shift+c", label: "New item under this one", group: "Item" },
    { id: "edit", keys: "e", label: "Edit the title", group: "Item" },
    { id: "move", keys: "m", label: "Move to another parent", group: "Item" },
    { id: "set-state", keys: "s", label: "Change the state", group: "Item" },
    { id: "set-severity", keys: "p", label: "Set the severity", group: "Item" },
    { id: "set-type", keys: "shift+t", label: "Set the type of a new item", group: "Item" },
    { id: "set-tags", keys: "t", alias: "l", label: "Edit the tags", group: "Item" },
    { id: "assign", keys: "a", label: "Give it to a worker; Me is first", group: "Item" },
    // No key of its own: it runs from the worker menu and the command menu.
    { id: "claim", keys: "", label: "Claim it: active and yours", group: "Item" },
    { id: "set-due", keys: "shift+d", label: "Set the due day", group: "Item" },
    { id: "copy-ref", keys: "mod+.", label: "Copy the ref", group: "Item" },
    { id: "order-up", keys: "alt+arrowup", label: "Move up among its siblings", group: "Item" },
    { id: "order-down", keys: "alt+arrowdown", label: "Move down among its siblings", group: "Item" },
    { id: "view-tree", keys: "g t", label: "Tree view", group: "View" },
    { id: "view-list", keys: "g l", label: "List view", group: "View" },
    { id: "view-board", keys: "g b", label: "Board view", group: "View" },
    { id: "view-timeline", keys: "g d", label: "Timeline view", group: "View" },
    { id: "toggle-board", keys: "mod+b", label: "Switch between the list and the board", group: "View" },
    // The shell's sidebar listens for this one itself; the table lists it for the sheet and names its key.
    { id: "toggle-sidebar", keys: "[", label: "Open or close the sidebar", group: "View" },
    { id: "go-overview", keys: "g o", label: "Overview", group: "View" },
    { id: "go-my-work", keys: "g i", label: "My work", group: "View" },
    { id: "go-recent", keys: "g r", label: "Recent places", group: "View" },
    { id: "go-project", keys: "g p", label: "Jump to a project", group: "View" },
    { id: "filter", keys: "/", label: "Search the items", group: "Find" },
    { id: "add-filter", keys: "f", label: "Add a filter", group: "Find" },
    { id: "palette", keys: ".", label: "Command menu", group: "Find" },
    { id: "palette-mod", keys: "mod+k", label: "Command menu", group: "Find" },
    { id: "help", keys: "?", label: "This sheet", group: "Find" },
] as const satisfies readonly WorkKeySpec[];

export type WorkKeyId = (typeof WORK_KEYS)[number]["id"];
export type WorkKeyHandlers = Partial<Record<WorkKeyId, (event: KeyboardEvent) => void>>;

const SEQUENCE_MS = 800;
/** These fire while a text field has the focus too. Escape is not one: it goes through the layer stack (layers.ts). */
const ALWAYS: ReadonlySet<string> = new Set(["mod+k"]);

function pressOf(event: KeyboardEvent): string | undefined {
    // Alt with a letter or a digit types another character on a Mac, so only a named key (an arrow) takes Alt.
    if (event.altKey && event.key.length === 1) {
        return undefined;
    }

    const key = event.key.toLowerCase();
    const parts: string[] = [];

    if (event.metaKey || event.ctrlKey) {
        parts.push("mod");
    }

    if (event.altKey) {
        parts.push("alt");
    }

    if (event.shiftKey && /^[a-z]$/.test(key)) {
        parts.push("shift");
    }

    parts.push(key);
    return parts.join("+");
}

const MAC_FACES: Record<string, string> = { mod: "⌘", alt: "⌥", shift: "⇧", enter: "↵" };
const PC_FACES: Record<string, string> = { mod: "Ctrl", alt: "Alt", shift: "Shift", enter: "Enter" };
const NAMED_FACES: Record<string, string> = { escape: "Esc", arrowup: "↑", arrowdown: "↓" };

function onMac(): boolean {
    if (typeof navigator === "undefined") {
        return true;
    }

    return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

/** A shortcut as text, for a tooltip or a menu: "S", "⇧D", "⌘B", "G then T". Undefined for an action with no key. */
export function keyHint(id: WorkKeyId): string | undefined {
    const keys = WORK_KEYS.find((entry) => entry.id === id)?.keys;

    if (keys === undefined || keys === "") {
        return undefined;
    }

    const mac = onMac();
    const faces = mac ? MAC_FACES : PC_FACES;
    const face = (part: string) => faces[part] ?? NAMED_FACES[part] ?? (part.length === 1 ? part.toUpperCase() : part);
    return keys
        .split(" ")
        .map((step) =>
            step
                .split("+")
                .map(face)
                .join(mac ? "" : "+")
        )
        .join(" then ");
}

/** True for a press that types a character: one letter or sign, with or without Shift. */
export function isCharacterPress(press: string): boolean {
    return press.replace(/^shift\+/, "").length === 1;
}

/** False while the person turned single-letter shortcuts off in Settings. */
export function letterKeysOn(): boolean {
    return workSettingsStore().get().doc.global.letterKeys;
}

/**
 * The shortcut a press completes, after the first key of a sequence when one is waiting. A press that completes no
 * sequence is read on its own; `opens` says it is the first key of one.
 */
export function matchKeys(started: string | undefined, press: string) {
    const find = (keys: string) =>
        WORK_KEYS.find((entry) => entry.keys === keys || ("alias" in entry && entry.alias === keys));
    const spec = (started === undefined ? undefined : find(`${started} ${press}`)) ?? find(press);
    return { spec, opens: spec === undefined && WORK_KEYS.some((entry) => entry.keys.startsWith(`${press} `)) };
}

/** Calls the handler of each shortcut the person presses. A shortcut with no handler is left to the browser. */
export function useWorkKeys(handlers: WorkKeyHandlers, options: { enabled?: boolean } = {}): void {
    const latest = useRef(handlers);
    latest.current = handlers;
    const enabled = options.enabled ?? true;

    useEffect(() => {
        if (!enabled) {
            return;
        }

        ensureEscapeListener();
        let prefix: { press: string; at: number } | undefined;

        const onKeyDown = (event: KeyboardEvent): void => {
            const press = pressOf(event);

            if (press === undefined || (typesText(event.target) && !ALWAYS.has(press))) {
                return;
            }

            if (isCharacterPress(press) && !letterKeysOn()) {
                return;
            }

            // The page's Escape runs only when no popover, dialog or field took the press first.
            if (press === "escape" && !escapeReachesPage(event)) {
                return;
            }

            const started =
                prefix !== undefined && event.timeStamp - prefix.at <= SEQUENCE_MS ? prefix.press : undefined;
            prefix = undefined;
            const { spec, opens } = matchKeys(started, press);

            if (spec === undefined) {
                if (opens) {
                    prefix = { press, at: event.timeStamp };
                }

                return;
            }

            const handler = latest.current[spec.id];

            if (handler !== undefined) {
                event.preventDefault();
                handler(event);
            }
        };

        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [enabled]);
}
