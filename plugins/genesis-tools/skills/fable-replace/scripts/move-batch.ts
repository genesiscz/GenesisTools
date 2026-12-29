/**
 * fable-replace — MOVES AND EDITS IN ONE BATCH. A move becomes ordinary edits of the source, the target and every
 * importer; here they join the caller's own edits of the same files.
 */

import * as path from "node:path";
import { FableReplaceError } from "./internal";
import { expandMoves } from "./move-blocks";
import { MoveError } from "./move-imports-shared";
import type { EditRequest } from "./report-json";
import { mergeFileEdits } from "./sweep-many-files";
import type { FileEdit, Op } from "./types";

/** Whether an op of the batch writes `needle` into a file already: a warning that proposes it has nothing to say then. */
export const handledBy = (edits: FileEdit[], cwd: string): ((abs: string, needle: string) => boolean) => {
    const opsByFile = new Map<string, Op[]>();
    for (const edit of edits) {
        const abs = path.resolve(cwd, edit.file);
        opsByFile.set(abs, [...(opsByFile.get(abs) ?? []), ...(edit.ops ?? [])]);
    }

    return (abs, needle) =>
        (opsByFile.get(abs) ?? []).some((op) => {
            if ("text" in op && typeof op.text === "string" && op.text.includes(needle)) {
                return true;
            }

            if (!("find" in op)) {
                return false;
            }

            return typeof op.find === "string"
                ? op.find.includes(needle)
                : new RegExp(op.find.source, op.find.flags.replace("g", "")).test(needle);
        });
};

/** The planner answers in spec markers; a caller that wrote JSON gets the same fix in its own words. */
const inJson = (message: string): string =>
    message.includes("<<< ")
        ? `${message}\nIn the JSON form one marker is one item: { move: { from, symbol }, to, visibility: "widen" }.`
        : message;

/** The file edits of a JSON request: its moves first, then its own edits, one entry per file. */
export const editsOfRequest = (
    { edits, moves }: EditRequest,
    { cwd, onWarning }: { cwd: string; onWarning: (message: string) => void }
): FileEdit[] => {
    if (moves.length === 0) {
        return mergeFileEdits(edits, { cwd });
    }

    const files = new Map(
        edits.flatMap(({ file, createWith }) =>
            createWith === undefined ? [] : [[path.resolve(cwd, file), createWith] as const]
        )
    );
    try {
        const moved = expandMoves(
            moves.map(({ move }) => move),
            { cwd, files, isHandled: handledBy(edits, cwd), onWarning: (message) => onWarning(inJson(message)) }
        );
        return mergeFileEdits([...moved, ...edits], { cwd });
    } catch (error) {
        const at = error instanceof MoveError ? (moves[error.index]?.at ?? "") : "";
        const message = error instanceof Error ? error.message : String(error);
        throw new FableReplaceError(`edits JSON: ${at} ${inJson(message)}`.replace("  ", " "), 2);
    }
};
