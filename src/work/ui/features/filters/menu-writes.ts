/**
 * One menu action over several items (state, worker). Each item is written on its own, so a refusal of one stops no
 * other, and one undo takes back everything the action wrote.
 */
import { planUndo } from "@app/work/ui/lib/hooks";
import { pushUndo, type UndoEntry, type UndoResult } from "@app/work/ui/lib/undo";
import type { QueryClient } from "@tanstack/react-query";

export interface ItemWrite {
    method: string;
    params: Record<string, unknown>;
    project: string;
    /** Sends the write without an undo entry of its own. */
    send: () => Promise<{ data: unknown }>;
}

export interface EachWrite {
    client: QueryClient;
    refs: readonly string[];
    /** The past tense the undo note of several items starts with, "Claimed". */
    done: string;
    /** The writes of one item, in order; the first refusal skips the rest of that item. */
    writesOf: (ref: string) => ItemWrite[] | Promise<ItemWrite[]>;
    plan?: typeof planUndo;
    push?: (entry: UndoEntry) => void;
}

/** Runs every step, keeps the ones that failed for the next try, and reports the first failure. */
function replay(steps: readonly UndoEntry["undo"][]): () => Promise<UndoResult> {
    let left = steps;

    return async () => {
        const failed: UndoEntry["undo"][] = [];
        const kept: string[] = [];
        let first: { error: unknown } | undefined;

        for (const step of left) {
            try {
                const result = await step();
                kept.push(...(result?.kept ?? []));
            } catch (error) {
                failed.push(step);
                first ??= { error };
            }
        }

        left = first === undefined ? steps : failed;

        if (first !== undefined) {
            throw first.error;
        }

        return { kept };
    };
}

function joined(entries: readonly UndoEntry[], label: string): UndoEntry {
    const redos = entries.flatMap((entry) => (entry.redo === undefined ? [] : [entry.redo]));

    return {
        label,
        undo: replay(entries.map((entry) => entry.undo).reverse()),
        ...(redos.length === entries.length ? { redo: replay(redos) } : {}),
    };
}

export async function writeEach({
    client,
    refs,
    done,
    writesOf,
    plan = planUndo,
    push = pushUndo,
}: EachWrite): Promise<void> {
    const entries: UndoEntry[] = [];
    const written = new Set<string>();
    const refused: { ref: string; error: unknown }[] = [];

    for (const ref of refs) {
        try {
            for (const write of await writesOf(ref)) {
                let inverse: Awaited<ReturnType<typeof planUndo>>;

                try {
                    inverse = await plan(client, write.method, write.params, { project: write.project });
                } catch (error) {
                    // A failed read of the old values costs the undo, never the write.
                    console.debug("[work] no undo for this write", write.method, error);
                }

                const reply = await write.send();
                const entry = inverse?.(reply);

                if (entry !== undefined) {
                    entries.push(entry);
                    written.add(ref);
                }
            }
        } catch (error) {
            console.debug("[work] the store refused one item of a menu action", ref, error);
            refused.push({ ref, error });
        }
    }

    const first = entries[0];

    if (first !== undefined) {
        const label = written.size === 1 ? first.label : `${done} ${written.size} items`;
        push(entries.length === 1 ? first : joined(entries, label));
    }

    const stop = refused[0];

    if (stop === undefined) {
        return;
    }

    if (refs.length === 1) {
        throw stop.error;
    }

    const words = refused.map(({ ref, error }) => `${ref}: ${error instanceof Error ? error.message : String(error)}`);
    throw new Error(`${refused.length} of ${refs.length} items were refused. ${words.join(" ")}`);
}
