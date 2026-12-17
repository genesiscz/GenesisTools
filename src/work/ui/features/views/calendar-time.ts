/** The calendar's times by the shared verdict of every time (lib/time-tone.ts): the calendar keeps no late rule of its own. */
import { type TimeOptions, timeVerdict } from "@app/work/ui/lib/time-tone";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { itemNodes } from "./calendar-model";

/**
 * The open items whose due day has passed, by the shared verdict of every time (no rule of the calendar's own), the
 * oldest first.
 */
export function lateNodes(nodes: readonly OutlineNode[], time: TimeOptions, now: Date = new Date()): OutlineNode[] {
    return itemNodes(nodes)
        .filter(
            (node) =>
                node.due !== undefined &&
                timeVerdict({ kind: "due", at: node.due, state: node.state, options: time, now }).status === "overdue"
        )
        .sort((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
}
