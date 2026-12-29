import type { Drawing } from "../drawing";
import { setBoards } from "../scenes/boards";
import { Scene } from "../scenes/scene";
import { Arrows } from "./arrows";
import { BeforeAfter } from "./before-after";
import { Blocks } from "./blocks";
import { Counter } from "./counter";
import { Cube } from "./cube";
import { Drops } from "./drops";
import { Inside } from "./inside";
import { Journey } from "./journey";
import { Path } from "./path";
import { Ruler } from "./ruler";
import { SourceLine } from "./source-line";
import { Who } from "./who";

/** Every drawing by its id. A new one is a file with a class and a line here. */
export const DRAWINGS: readonly Drawing[] = [
    new Scene(),
    new Counter(),
    new Blocks(),
    new Drops(),
    new Cube(),
    new Ruler(),
    new Arrows(),
    new Journey(),
    new Inside(),
    new Path(),
    new BeforeAfter(),
    new Who(),
    new SourceLine(),
];
setBoards(DRAWINGS);

export function drawingNamed(id: string): Drawing {
    const drawing = DRAWINGS.find((item) => item.id === id);

    if (!drawing) {
        throw new Error(`No drawing ${id}. There are: ${DRAWINGS.map((item) => item.id).join(", ")}`);
    }

    return drawing;
}
