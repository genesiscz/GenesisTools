import { createContext, useContext } from "react";

/** What a cell needs from the grid around it: the project its writes go to, and the place a refusal shows. */
export interface GridContextValue {
    project: string;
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
