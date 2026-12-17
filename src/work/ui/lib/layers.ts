/**
 * The one Escape stack of the dashboard. A popover, a dialog or a drawer that is open is a layer; Escape goes to the
 * top layer only, and the page's own Escape (close the detail, clear the selection) runs only when no layer is open.
 * A Radix popover or dialog handles its own Escape and marks the event, so it is a layer without registering here.
 * Escape in a text field first leaves the field, so a typed title is never lost to a close.
 */
import { useEffect, useRef } from "react";

interface Layer {
    id: number;
    onEscape: () => void;
    /** The element that had the focus when the layer opened; it gets the focus back after an Escape. */
    returnFocus: unknown;
}

export interface EscapeStack {
    push(onEscape: () => void, returnFocus?: unknown): number;
    remove(id: number): void;
    size(): number;
    /** Runs the top layer's handler and takes the layer off. Undefined when no layer is open. */
    escape(): { returnFocus: unknown } | undefined;
}

export function createEscapeStack(): EscapeStack {
    let next = 1;
    let layers: Layer[] = [];

    return {
        push(onEscape, returnFocus) {
            const id = next++;
            layers = [...layers, { id, onEscape, returnFocus }];
            return id;
        },
        remove(id) {
            layers = layers.filter((layer) => layer.id !== id);
        },
        size: () => layers.length,
        escape() {
            const top = layers.at(-1);

            if (top === undefined) {
                return undefined;
            }

            // The layer goes off first: its handler may unmount it, and the unmount must not find it again.
            layers = layers.slice(0, -1);
            top.onEscape();
            return { returnFocus: top.returnFocus };
        },
    };
}

/** What an Escape press means, in the order the stack decides it. */
export type EscapeRoute = "taken" | "field" | "layer" | "page";

export interface EscapeKeyEvent {
    defaultPrevented: boolean;
    target: EventTarget | null;
}

/**
 * Where an Escape goes: "taken" (a Radix layer or the control itself handled it), "field" (it leaves a text field),
 * "layer" (the top layer of the stack), or "page" (nothing is open; the page's own key may close or clear).
 */
export function escapeRoute(event: EscapeKeyEvent, stack: Pick<EscapeStack, "size">): EscapeRoute {
    if (event.defaultPrevented) {
        return "taken";
    }

    if (typesText(event.target)) {
        return "field";
    }

    return stack.size() > 0 ? "layer" : "page";
}

/** True for an element that takes typed text: an input, a text area, a select or an editable block. */
export function typesText(target: EventTarget | null): boolean {
    if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
        return false;
    }

    if (target.isContentEditable || ["TEXTAREA", "SELECT"].includes(target.tagName)) {
        return true;
    }

    if (target instanceof HTMLInputElement) {
        return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(target.type);
    }

    return false;
}

export const escapeStack = createEscapeStack();

let listening = false;

function restoreFocus(element: unknown): void {
    if (typeof HTMLElement === "undefined" || !(element instanceof HTMLElement)) {
        return;
    }

    // After the layer's close has rendered: only when the focus fell to the page, never away from a new owner.
    setTimeout(() => {
        const now = document.activeElement;

        if ((now === null || now === document.body) && element.isConnected) {
            element.focus({ preventScroll: true });
        }
    }, 0);
}

function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Escape") {
        return;
    }

    const route = escapeRoute(event, escapeStack);

    if (route === "field") {
        event.preventDefault();

        if (event.target instanceof HTMLElement) {
            event.target.blur();
        }

        return;
    }

    if (route === "layer") {
        event.preventDefault();
        restoreFocus(escapeStack.escape()?.returnFocus);
    }
}

/** Starts the one window listener. Idempotent; the hooks call it, so a page without a layer still routes Escape. */
export function ensureEscapeListener(): void {
    if (listening || typeof window === "undefined") {
        return;
    }

    listening = true;
    window.addEventListener("keydown", onKeyDown);
}

/** True when the page's own Escape may run: nothing took the press and no layer is open. */
export function escapeReachesPage(event: KeyboardEvent): boolean {
    return escapeRoute(event, escapeStack) === "page";
}

/**
 * Makes the caller a layer while `active`: Escape runs `onEscape` (which should close it) instead of the page's
 * Escape, and the focus goes back to where it was when the layer opened.
 */
export function useEscapeLayer(active: boolean, onEscape: () => void): void {
    const latest = useRef(onEscape);
    latest.current = onEscape;

    useEffect(() => {
        ensureEscapeListener();

        if (!active) {
            return;
        }

        const id = escapeStack.push(() => latest.current(), document.activeElement);
        return () => escapeStack.remove(id);
    }, [active]);
}
