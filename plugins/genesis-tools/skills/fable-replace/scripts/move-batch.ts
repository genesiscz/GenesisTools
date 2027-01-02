/**
 * fable-replace — MOVES AND EDITS IN ONE BATCH. A move becomes ordinary edits of the source, the target and every
 * importer; here they join the caller's own edits of the same files.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { applyOps } from "./edit-one-file";
import { FableReplaceError } from "./internal";
import { expandMoves } from "./move-blocks";
import { MoveError } from "./move-imports-shared";
import { maskNonCode } from "./move-imports-ts";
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

            if (typeof op.find === "string") {
                return op.find.includes(needle);
            }

            // A pattern handles the needle when it rewrites it. One that only matches it, such as `^` to add a line,
            // leaves the import as it was.
            const pattern = new RegExp(op.find.source, op.find.flags);
            if (!("replace" in op) || typeof op.replace !== "string") {
                return pattern.test(needle);
            }

            return !needle.replace(pattern, op.replace).includes(needle);
        });
};

/** The planner answers in spec markers; a caller that wrote JSON gets the same fix in its own words. */
const inJson = (message: string): string =>
    message.includes("<<< ")
        ? `${message}\nIn the JSON form one marker is one item: { move: { from, symbol }, to, visibility: "widen" }.`
        : message;

/**
 * A split ends with `{ file: "util.ts", delete: true }`: the moves cut everything out of that file, and then it goes. The cuts
 * are left out, because a file is either edited or deleted, but only when nothing but imports and comments would stay behind.
 */
const withoutEmptied = (moved: FileEdit[], edits: FileEdit[], cwd: string): FileEdit[] => {
    const goes = new Set(edits.filter((edit) => edit.delete === true).map((edit) => path.resolve(cwd, edit.file)));
    for (const abs of goes) {
        const ops = moved.filter((edit) => path.resolve(cwd, edit.file) === abs).flatMap((edit) => edit.ops ?? []);
        if (ops.length === 0) {
            continue;
        }

        const { content } = applyOps(fs.readFileSync(abs, "utf8"), ops, abs);
        const left = maskNonCode(content)
            .replace(/^\s*(?:import\b[^;]*?(?:from\s*)?(['"])[^'"]*\1|(?:import|use|namespace)\b[^\n;]*)[ \t]*;?/gm, "")
            .trim();
        if (left !== "") {
            throw new Error(
                `${path.relative(cwd, abs)} is to be deleted, but the moves leave code in it: "${left.split("\n")[0].slice(0, 80)}". Move that too, or do not delete the file`
            );
        }
    }

    return moved.filter((edit) => !goes.has(path.resolve(cwd, edit.file)));
};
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
        return mergeFileEdits([...withoutEmptied(moved, edits, cwd), ...edits], { cwd });
    } catch (error) {
        const at = error instanceof MoveError ? (moves[error.index]?.at ?? "") : "";
        const message = error instanceof Error ? error.message : String(error);
        throw new FableReplaceError(`edits JSON: ${at} ${inJson(message)}`.replace("  ", " "), 2);
    }
};
