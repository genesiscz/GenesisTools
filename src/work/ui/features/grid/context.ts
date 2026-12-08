import { createContext, useContext } from "react";

/** What a cell needs from the grid around it: the titles of the rows, and the place a refusal shows. */
export interface GridContextValue {
    /** The project of the page; empty on the page across projects, where each write goes to its row's project. */
    project: string;
    /** The grid holds the rows of every project, each under one project row. */
    allProjects: boolean;
    /** The title of each row the grid holds, by ref. */
    titles: ReadonlyMap<string, string>;
    /** A write the store or the door refused: the grid shows its diagnostics above the rows. */
    reportError: (error: unknown) => void;
}

export const GridContext = createContext<GridContextValue | null>(null);

export function useGridContext(): GridContextValue {
    const value = useContext(GridContext);

    if (value === null) {
        throw new Error("A grid cell rendered outside GridView.");
    }

    return value;
}
