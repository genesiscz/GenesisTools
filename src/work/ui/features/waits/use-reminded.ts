/** "Mark as reminded" with its Undo: one write for all the items, and the times before it go back one by one. */
import { useWorkWrite, writeWorkLoose } from "@app/work/ui/lib/hooks";
import { pushUndo } from "@app/work/ui/lib/undo";
import type { ReminderMark } from "@genesiscz/utils/work/wire";
import { useQueryClient } from "@tanstack/react-query";

export function useMarkReminded() {
    const client = useQueryClient();
    const write = useWorkWrite("reminded");

    /** Writes each time again, one call per distinct time. */
    const restore = async (who: string, marks: readonly ReminderMark[], side: "from" | "to") => {
        const byTime = new Map<string, string[]>();

        for (const mark of marks) {
            const at = mark[side] ?? "none";
            byTime.set(at, [...(byTime.get(at) ?? []), mark.ref]);
        }

        for (const [at, refs] of byTime) {
            await writeWorkLoose(client, "reminded", { who, refs, at });
        }
    };

    const run = async (who: string, refs?: string[]): Promise<boolean> => {
        try {
            const reply = await write.mutateAsync({ params: { who, ...(refs ? { refs } : {}) }, undo: false });
            const { marks } = reply.data;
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
