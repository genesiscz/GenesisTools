/** The writes of the week page: an accept with its Undo, and the days put back. */
import { callWork, unwrapWork, WorkCallError } from "@app/work/ui/lib/api";
import { writeWork } from "@app/work/ui/lib/hooks";
import { pushUndo } from "@app/work/ui/lib/undo";
import { type WeekAcceptResult, weekAcceptResultSchema } from "@genesiscz/utils/work/week/shapes";
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

export interface AcceptRow {
    ref: string;
    start: string;
    due: string;
}

type Written = WeekAcceptResult["items"];

export const title = (count: number) => (count === 1 ? "1 item" : `${count} items`);

/** What a refused accept says it wrote before it stopped, and what a refused batch says it ran. */
const acceptStopped = z.object({ completed: weekAcceptResultSchema.shape.items });
const batchStopped = z.object({ completed: z.array(z.unknown()) });

function completedOf<T>(error: WorkCallError, schema: z.ZodType<{ completed: T[] }>): T[] {
    return error.diagnostics.flatMap(({ data }) => {
        const read = schema.safeParse(data);
        return read.success ? read.data.completed : [];
    });
}

/** Puts back the days from before, but keeps a day that somebody changed after the accept. */
export async function putBack(client: QueryClient, items: Written) {
    const calls = [];
    const kept: string[] = [];

    for (const item of items) {
        const { fields, rev } = unwrapWork("show", await callWork("show", { ref: item.ref })).item;
        const start = fields.start ?? null;
        const due = fields.due ?? null;

        // Back already, by a try that stopped later on.
        if (start === item.before.start && due === item.before.due) {
            continue;
        }

        if (start !== item.start || due !== item.due) {
            kept.push(`the days of ${item.ref}`);
            continue;
        }

        calls.push({
            method: "edit",
            params: { ref: item.ref, start: item.before.start, due: item.before.due, ifRev: rev },
        });
    }

    if (calls.length > 0) {
        try {
            await writeWork(client, "batch", { params: { calls } });
        } catch (error) {
            if (!(error instanceof WorkCallError && error.diagnostics.some(({ code }) => code === "REV_CONFLICT"))) {
                throw error;
            }

            const refs = calls.map(({ params }) => params.ref);
            const done = completedOf(error, batchStopped).length;
            const back =
                done === 0 ? "Nothing was put back." : `Put back before it: ${refs.slice(0, done).join(", ")}.`;
            throw new Error(`${refs[done]} changed in the meantime, so the undo stopped there. ${back}`);
        }
    }

    return kept.length > 0 ? { kept } : undefined;
}

/** An accept that stops half way still gets an Undo for the rows it wrote. */
async function writeAccept(client: QueryClient, items: AcceptRow[]): Promise<Written> {
    try {
        return (await writeWork(client, "weekAccept", { params: { items } })).data.items;
    } catch (error) {
        const part = error instanceof WorkCallError ? completedOf(error, acceptStopped) : [];

        if (part.length > 0) {
            keepUndo(client, part);
        }

        throw error;
    }
}

function keepUndo(client: QueryClient, written: Written): void {
    pushUndo({
        label: `Planned ${title(written.length)}`,
        undo: () => putBack(client, written),
        redo: async () => {
            await writeAccept(
                client,
                written.map(({ ref, start, due }) => ({ ref, start, due }))
            );
        },
    });
}

/** Writes the start and due days, with one Undo. */
export async function acceptWeek(client: QueryClient, items: AcceptRow[]): Promise<void> {
    keepUndo(client, await writeAccept(client, items));
}
