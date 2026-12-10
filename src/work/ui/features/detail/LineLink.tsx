/**
 * A link to one line of an item's activity (M2-24, M3-15): every line carries the anchor `log-<seq>`, a comment and a
 * line with a diff offer Copy link, and an address with that anchor opens the item scrolled to the line.
 */
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { useLocation } from "@tanstack/react-router";
import { useEffect } from "react";
import { toast } from "sonner";

/** The anchor of one journal line. */
export function logAnchor(seq: string | number): string {
    return `log-${seq}`;
}

/** The address of one line: the item's page with the line's anchor. */
export function lineLink(itemRef: string, seq: string | number): string {
    return `${window.location.origin}/item/${encodeURIComponent(itemRef)}#${logAnchor(seq)}`;
}

export function CopyLineLink({ link }: { link: string }) {
    return (
        <Button
            size="sm"
            variant="ghost"
            data-copy-line-link={link}
            onClick={() =>
                void navigator.clipboard
                    .writeText(link)
                    .then(() => toast("Copied the link of this line"))
                    .catch((error: unknown) => console.debug("[work activity] the clipboard refused", error))
            }
        >
            Copy link
        </Button>
    );
}

/**
 * Scrolls to the line the address names once the lines are drawn, and marks it. `ready` changes when the lines do,
 * so a line that arrives with a later read is still found.
 */
export function useLineAnchor(ready: unknown): string | undefined {
    const hash = useLocation({ select: (location) => location.hash });
    const target = hash.startsWith("log-") ? hash : undefined;

    // ready stands for the drawn lines: the effect runs again when they change.
    useEffect(() => {
        if (target === undefined) {
            return;
        }

        const line = document.getElementById(target)?.closest("li");

        if (line instanceof HTMLElement) {
            line.scrollIntoView({ block: "center" });
            line.dataset.anchored = "";
        }
    }, [target, ready]);

    return target;
}
