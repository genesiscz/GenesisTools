/** What every row file of a generated table exports. */
export interface RowModule<T> {
    /** Where the row stands in the list, lowest first. Two rows with one order stand by their file name. */
    ORDER: number;
    ROW: T;
}

/** The rows of a generated table, in their order. The modules arrive sorted by file name. */
export function inOrder<T>(modules: ReadonlyArray<RowModule<T>>): readonly T[] {
    return [...modules].sort((a, b) => a.ORDER - b.ORDER).map((module) => module.ROW);
}
