/**
 * One part of the item detail asks another to open the editor of a place with some text in view: the attachments ask
 * it for a link that the text, the acceptance or a comment names, and the text blocks and the activity answer.
 */
import type { AttachmentPlace } from "@app/work/ui/features/comments/attachment-model";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";

export interface EditAsk {
    place: AttachmentPlace;
    /** The text to bring into view and select, such as a link. */
    target: string;
}

/** Serves an ask and returns true, or returns false for a place it does not hold. */
type EditAnswer = (ask: EditAsk) => boolean;

export interface EditPlaces {
    /** True when a part of the detail took the ask. */
    ask: (ask: EditAsk) => boolean;
    listen: (answer: EditAnswer) => () => void;
}

export function createEditPlaces(): EditPlaces {
    const answers = new Set<EditAnswer>();

    return {
        ask: (ask) => [...answers].some((answer) => answer(ask)),
        listen: (answer) => {
            answers.add(answer);
            return () => {
                answers.delete(answer);
            };
        },
    };
}

const EditPlacesContext = createContext<EditPlaces | null>(null);

export function EditPlacesProvider({ children }: { children: ReactNode }) {
    const [places] = useState(createEditPlaces);
    return <EditPlacesContext.Provider value={places}>{children}</EditPlacesContext.Provider>;
}

/** The places of the detail this part sits in; null outside a detail. */
export function useEditPlaces(): EditPlaces | null {
    return useContext(EditPlacesContext);
}

/** Answers the asks of the detail around; the answer of the latest render is the one used. */
export function useEditAnswer(answer: EditAnswer): void {
    const places = useEditPlaces();
    const latest = useRef(answer);
    latest.current = answer;

    useEffect(() => {
        if (places === null) {
            return;
        }

        return places.listen((ask) => latest.current(ask));
    }, [places]);
}

/** The editor shows in a render after the ask, so the search tries for about half a second of frames. */
const REVEAL_FRAMES = 30;

function selectRange(range: Range): void {
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
}

/** An open editor inside `box`: a text field or the rich editor's editable area. */
const EDITOR = 'textarea, [contenteditable="true"]';

/**
 * `box` once the editor the ask opened is drawn in it, else null: a reveal waits for the editor instead of selecting
 * the link in the read text that the editor is about to replace (item 7 of the round-2 UX fixes).
 */
export function withEditor(box: Element | null | undefined): Element | null {
    return box?.querySelector(EDITOR) != null ? box : null;
}

/** The editable area a node sits in takes the focus, so the selection is live and the next key types there. */
function focusEditable(node: Node): void {
    const editable = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
        '[contenteditable="true"]'
    );
    editable?.focus({ preventScroll: true });
}

/** Selects `target` inside `box` and scrolls it to the middle: in a text field, or in rich or read text. */
function selectIn(box: Element, target: string): boolean {
    const field = box.querySelector("textarea");

    if (field !== null) {
        const at = field.value.indexOf(target);

        if (at < 0) {
            return false;
        }

        field.focus({ preventScroll: true });
        field.setSelectionRange(at, at + target.length);
        // A field scrolls its own text: the target's line goes near the middle of the field.
        const line = field.value.slice(0, at).split("\n").length - 1;
        const lineHeight = Number.parseFloat(getComputedStyle(field).lineHeight) || 16;
        field.scrollTop = Math.max(0, line * lineHeight - field.clientHeight / 2);
        field.scrollIntoView({ block: "center" });
        return true;
    }

    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);

    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = node.textContent?.indexOf(target) ?? -1;

        if (at >= 0) {
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + target.length);
            focusEditable(node);
            selectRange(range);
            node.parentElement?.scrollIntoView({ block: "center" });
            return true;
        }
    }

    // A link whose words are not its address.
    const link = [...box.querySelectorAll("a[href]")].find((anchor) => anchor.getAttribute("href") === target);

    if (link !== undefined) {
        const range = document.createRange();
        range.selectNodeContents(link);
        focusEditable(link);
        selectRange(range);
        link.scrollIntoView({ block: "center" });
        return true;
    }

    return false;
}

/**
 * Brings `target` into view inside what `root` returns once it is drawn, and selects it. When it is not found within
 * the frames, the root itself scrolls into view.
 */
export function revealText(root: () => Element | null, target: string): void {
    let frames = 0;
    const attempt = (): void => {
        const box = root();

        if (box !== null && selectIn(box, target)) {
            return;
        }

        frames += 1;

        if (frames < REVEAL_FRAMES) {
            requestAnimationFrame(attempt);
            return;
        }

        box?.scrollIntoView({ block: "center" });
    };
    requestAnimationFrame(attempt);
}
