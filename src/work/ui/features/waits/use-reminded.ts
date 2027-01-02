/** "Mark as reminded" with its Undo: one write for all the items, and the times before it go back one by one. */
import { callWorkLoose, newRequestId, unwrapWork } from "@app/work/ui/lib/api";
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { invalidateWritten } from "@app/work/ui/lib/subjects";
import { pushUndo, type UndoResult } from "@app/work/ui/lib/undo";
import type { ReminderMark } from "@genesiscz/utils/work/wire";
import { useQueryClient } from "@tanstack/react-query";

/**
 * The calls that take a mark back ("from") or make it again ("to"), one for each pair of times. Each names the time it
 * expects, so a reminder that somebody noted since then stays.
 */
export function restoreCalls(who: string, marks: readonly ReminderMark[], side: "from" | "to") {
    const calls = new Map<string, { who: string; refs: string[]; at: string; expect: string }>();

    for (const mark of marks) {
        const at = mark[side] ?? "none";
        const expect = mark[side === "from" ? "to" : "from"] ?? "none";
        const call = calls.get(`${at} ${expect}`) ?? { who, refs: [], at, expect };
        call.refs.push(mark.ref);
        calls.set(`${at} ${expect}`, call);
    }

    return [...calls.values()];
}

export function useMarkReminded() {
    const client = useQueryClient();
    const write = useWorkWrite("reminded");

    const restore = async (who: string, marks: readonly ReminderMark[], side: "from" | "to"): Promise<UndoResult> => {
        const kept: string[] = [];

        for (const params of restoreCalls(who, marks, side)) {
            let reply: Awaited<ReturnType<typeof callWorkLoose>> | undefined;

            try {
                reply = await callWorkLoose("reminded", params, { request: newRequestId() });
                const { kept: left = [] } = unwrapWork("reminded", reply) as { kept?: string[] };
                kept.push(...left.map((ref) => `the reminder of ${ref}`));
            } finally {
                invalidateWritten(client, reply);
            }
        }

        return kept.length > 0 ? { kept } : undefined;
    };

    const run = async (who: string, refs?: string[]): Promise<boolean> => {
        try {
            const reply = await write.mutateAsync({ params: { who, ...(refs ? { refs } : {}) }, undo: false });
            const { marks = [] } = reply.data;
            pushUndo({
                label: `Marked ${who} as reminded`,
                undo: () => restore(who, marks, "from"),
                redo: () => restore(who, marks, "to"),
            });
            return true;
        } catch {
            // The mutation keeps the refusal, and the row shows it.
            return false;
        }
    };

    return { run, pending: write.isPending, error: write.error?.message ?? null };
}
