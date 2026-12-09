/**
 * A link to one item's own page. A plain click runs `onOpen` (the drawer, the peek or the page, as the place decides);
 * Cmd or Ctrl with a click, Shift with a click and a middle click stay the browser's own, so they open the item in a new
 * tab or window, and the browser's menu copies its address.
 */
import type { AnchorHTMLAttributes, MouseEvent } from "react";

/** The address of an item's own page. */
export function itemHref(ref: string): string {
    return `/item/${encodeURIComponent(ref)}`;
}

/** True for a click the page handles itself; false for a click the browser opens as a link (a modifier, another button). */
export function isPlainClick(event: MouseEvent<HTMLElement>): boolean {
    return !(
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
    );
}

/**
 * For a node that cannot be an anchor (a board card, a timeline bar): Cmd or Ctrl with a click, or a middle click, opens
 * the item's page in a new tab. Answers true when it did, so the caller skips its own open.
 */
export function openInNewTab(event: MouseEvent<HTMLElement>, ref: string): boolean {
    if (!(event.metaKey || event.ctrlKey || event.button === 1)) {
        return false;
    }

    event.preventDefault();
    window.open(itemHref(ref), "_blank", "noopener");
    return true;
}

export interface ItemLinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "onClick"> {
    itemRef: string;
    onOpen: (ref: string) => void;
}

export function ItemLink({ itemRef, onOpen, children, ...rest }: ItemLinkProps) {
    return (
        <a
            {...rest}
            href={itemHref(itemRef)}
            onClick={(event) => {
                if (!isPlainClick(event)) {
                    return;
                }

                event.preventDefault();
                onOpen(itemRef);
            }}
        >
            {children}
        </a>
    );
}
