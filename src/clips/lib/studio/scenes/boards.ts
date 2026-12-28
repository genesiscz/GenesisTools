import type { Drawing } from "../drawing";

/** The plain drawings that can stand in a scene. The table of the drawings gives them, because it holds the scene too. */
let boards: ReadonlyMap<string, Drawing> = new Map();

export const setBoards = (drawings: readonly Drawing[]): void => {
    boards = new Map(drawings.map((drawing) => [drawing.id, drawing]));
};

export function boardNamed(id: string): Drawing {
    const board = boards.get(id);

    if (!board) {
        throw new Error(`No drawing ${id} can stand in a scene`);
    }

    return board;
}
