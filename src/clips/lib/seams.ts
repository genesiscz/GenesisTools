import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import { newId } from "@genesiscz/utils/recording-editor/project";
import { gapsBetween, splitAround, type TextSpan } from "@genesiscz/utils/recording-editor/split-text";
import { withOps } from "./agent/change";
import type { MadeItem } from "./made-item";

/** A cut through a caption block: the block ends at the cut and the rest starts after it, in the same step. */

const CUTTING: ReadonlySet<EditOp["op"]> = new Set([
    "cut",
    "keep",
    "cutWords",
    "cutFillers",
    "removeIdle",
    "deleteClip",
]);

const keptOf = (edit: EditProject) => edit.clips.map((part) => ({ from: part.fromUs / 1e6, to: part.toUs / 1e6 }));

/** The splits that `ops` call for, to be written after them. */
export async function seamOps(edit: EditProject, ops: readonly EditOp[]): Promise<EditOp[]> {
    if (!ops.some((op) => CUTTING.has(op.op)) || !(edit.texts ?? []).some((text) => text.words)) {
        return [];
    }

    const after = await withOps(ops)(edit);
    const was = gapsBetween(keptOf(edit));
    const isNew = (gap: TextSpan) =>
        !was.some((old) => Math.abs(old.from - gap.from) < 0.001 && Math.abs(old.to - gap.to) < 0.001);
    const gaps = gapsBetween(keptOf(after)).filter(isNew);
    return (after.texts ?? []).flatMap((note): EditOp[] => {
        if (!note.words) {
            return [];
        }

        const splits: EditOp[] = [];
        let id = note.id;
        let block = {
            from: note.startUs / 1e6,
            to: note.endUs / 1e6,
            text: note.text,
            words: note.words.map((word) => ({ from: word.fromUs / 1e6, to: word.toUs / 1e6 })),
        };

        for (const gap of gaps) {
            const pieces = splitAround(block, gap);

            if (!pieces) {
                continue;
            }

            const into = newId("t");
            splits.push({ op: "splitText", id, at: gap.from, resume: gap.to, into });
            const last = pieces[pieces.length - 1];
            block = { ...last, words: last.words ?? [] };
            id = pieces.length > 1 ? into : id;
        }

        return splits;
    });
}

/** What the proposals remember of their items, after some of them were split. */
export function madeAfterSplits(
    made: Readonly<Record<string, readonly MadeItem[]>>,
    splits: readonly EditOp[],
    edit: EditProject
): Record<string, MadeItem[]> {
    const pieces = new Map<string, string[]>();

    for (const op of splits) {
        if (op.op !== "splitText") {
            continue;
        }

        const first = [...pieces].find(([, ids]) => ids.includes(op.id))?.[0] ?? op.id;
        pieces.set(first, [...(pieces.get(first) ?? [first]), ...(op.into ? [op.into] : [])]);
    }

    const texts = new Map((edit.texts ?? []).map((text) => [text.id, text]));
    return Object.fromEntries(
        Object.entries(made).map(([proposal, items]) => [
            proposal,
            items.flatMap((item): MadeItem[] => {
                const ids = item.kind === "text" ? pieces.get(item.id) : undefined;

                if (!ids) {
                    return [item];
                }

                return ids.flatMap((id) => {
                    const now = texts.get(id);
                    return now ? [{ kind: "text" as const, id, item: { ...now } }] : [];
                });
            }),
        ])
    );
}
