// Written by scripts/recorder/write-tables.ts from the files of this folder. Do not edit it by hand.
// biome-ignore-all format: generated, one row to a line
// biome-ignore-all assist/source/organizeImports: generated, in the order of the file names
import { inOrder } from "../../row-table";
import * as row_bar_plate from "./bar-plate";
import * as row_duo_plates from "./duo-plates";
import * as row_frame_box from "./frame-box";
import * as row_handwritten from "./handwritten";
import * as row_pill_tag from "./pill-tag";
import * as row_plain_line from "./plain-line";
import * as row_strip from "./strip";
import * as row_ticket from "./ticket";

export const ROWS = inOrder([
    row_bar_plate,
    row_duo_plates,
    row_frame_box,
    row_handwritten,
    row_pill_tag,
    row_plain_line,
    row_strip,
    row_ticket,
]);
