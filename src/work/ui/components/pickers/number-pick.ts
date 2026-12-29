/**
 * The number keys of a menu: 1 picks its first row, up to 9. A menu calls `useNumberPick` while it is open and prints
 * the numbers on its rows.
 */
import { typesText } from "@app/work/ui/lib/layers";
import { useEffect, useRef } from "react";

const MOST = 9;

export interface NumberPress {
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    repeat?: boolean;
    target: EventTarget | null;
}

/**
 * A digit in a one-line field that is still empty picks (the search box of a menu has the focus when it opens). In a
 * field with words, or in a text of several lines such as a proof, it types.
 */
function typesDigit(target: EventTarget | null): boolean {
    if (!typesText(target)) {
        return false;
    }

    return !(target instanceof HTMLInputElement) || target.value !== "";
}

/** The index of the row a press picks in a menu of `count` rows, else undefined. */
export function numberPickIndex(press: NumberPress, count: number): number | undefined {
    if (press.metaKey || press.ctrlKey || press.altKey || press.repeat || !/^[1-9]$/.test(press.key)) {
        return undefined;
    }

    const index = Number(press.key) - 1;

    if (index >= Math.min(count, MOST) || typesDigit(press.target)) {
        return undefined;
    }

    return index;
}

export function useNumberPick(
    count: number,
    onPick: (index: number) => void,
    options: { enabled?: boolean } = {}
): void {
    const latest = useRef({ count, onPick });
    latest.current = { count, onPick };
    const enabled = options.enabled ?? true;

    useEffect(() => {
        if (!enabled) {
            return;
        }

        const onKeyDown = (event: KeyboardEvent): void => {
            const index = numberPickIndex(event, latest.current.count);

            if (index === undefined) {
                return;
            }

            // Capture phase: the menu takes the press before its search box types it or a page shortcut reads it.
            event.preventDefault();
            event.stopPropagation();
            latest.current.onPick(index);
        };

        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [enabled]);
}
