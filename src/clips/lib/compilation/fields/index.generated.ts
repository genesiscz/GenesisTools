// Written by scripts/recorder/write-tables.ts from the files of this folder. Do not edit it by hand.
// biome-ignore-all format: generated, one row to a line
// biome-ignore-all assist/source/organizeImports: generated, in the order of the file names
import { inOrder } from "@genesiscz/utils/recording-editor/row-table";
import * as row_clipper from "./clipper";
import * as row_date from "./date";
import * as row_game from "./game";
import * as row_number from "./number";
import * as row_streamer from "./streamer";
import * as row_title from "./title";

export const ROWS = inOrder([
    row_clipper,
    row_date,
    row_game,
    row_number,
    row_streamer,
    row_title,
]);
