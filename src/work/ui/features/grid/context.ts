import type { PathStep } from "@app/work/ui/components/item-path";
import type { TimeOptions } from "@app/work/ui/lib/time-tone";
import type { SeverityWording } from "@app/work/ui/lib/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { createContext, useContext } from "react";

/** What a cell needs from the grid around it: the titles of the rows, and the place a refusal shows. */
export interface GridContextValue {
    /** The project of the page; empty on the page across projects, where each write goes to its row's project. */
    project: string;
    /** The grid holds the rows of every project, each under one project row. */
    allProjects: boolean;
    /** The title of each row the grid holds, by ref. */
    titles: ReadonlyMap<string, string>;
    /** The whole days each state may last before its row is marked stale, from the settings (M3-14). */
    staleDays: Partial<Record<string, number>>;
    /** How the time cells read and whether they take a tone (round 4, point 13). */
    time: TimeOptions;
    /** A write the store or the door refused: the grid shows its diagnostics above the rows. */
    reportError: (error: unknown) => void;
    /** How a severity head reads ("P1 High" or "High"). */
    severityWording: SeverityWording;
    /** The rows carry an edge in their severity's tone: the list is grouped by severity. */
    severityEdge: boolean;
    /** The words of the search, marked in the titles (M2-20); empty when there is no search. */
    words: readonly string[];
    /** The time of your last look; a row changed after it carries a dot (M2-10). Absent: no dots. */
    seenTs?: string;
    /** The rows are filtered by whom they wait for and the Waiting for column is hidden: a title names the who. */
    waitBadge?: boolean;
    /** The plan parents of a row, the top first, for the quiet line beside its title; absent: no such line. */
    pathOf?: (node: OutlineNode) => readonly PathStep[];
    /** A click on a tag chip: filter by it, or with exclude hide it; absent when a click edits the tags. */
    onTagFilter?: (tag: string, exclude: boolean) => void;
}

export const GridContext = createContext<GridContextValue | null>(null);

export function useGridContext(): GridContextValue {
    const value = useContext(GridContext);

    if (value === null) {
        throw new Error("A grid cell rendered outside GridView.");
    }

    return value;
}
