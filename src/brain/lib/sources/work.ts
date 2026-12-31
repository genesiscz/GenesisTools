import { callWorkDoor } from "@app/work/doors";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { env } from "@genesiscz/utils/env";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import type { ShowResult } from "@genesiscz/utils/work/read";
import type { listRowSchema } from "@genesiscz/utils/work/wire";
import type { z } from "zod";
import type { BrainSource, Passage } from "../types";

type ListRow = z.output<typeof listRowSchema>;

const ROWS_PER_WORD = 200;
const BODIES = 16;

async function read<T>(method: "list" | "show", params: Record<string, unknown>): Promise<T | null> {
    const reply = await callWorkDoor(method, params, { quiet: true });

    if (!reply.ok) {
        throw new Error(reply.diagnostics[0]?.message ?? `the work store did not answer ${method}`);
    }

    return (reply.data as T | undefined) ?? null;
}

const pageOf = (ref: string) =>
    `http://127.0.0.1:${resolveDashboardPort(env.work.getUiPort(), DASHBOARDS.work.port)}/item/${ref}`;

export const workSource: BrainSource = {
    label: "Work items",
    reads: "the title and the body of every work item, the done ones too",
    models: true,
    days: null,
    async find({ terms, since, until }) {
        // The store finds rows that hold every word, so each word is a question of its own.
        const pages = await Promise.all(
            terms.map(async (term) => ({
                term,
                rows:
                    (await read<ListRow[]>("list", {
                        q: term.stem,
                        order: "updated",
                        limit: ROWS_PER_WORD,
                        fields: ["ref", "title", "state", "project", "updated"],
                    })) ?? [],
            }))
        );
        const found = new Map<string, { row: ListRow; weight: number }>();

        for (const { term, rows } of pages) {
            for (const row of rows) {
                const at = Date.parse(row.updated ?? "");

                if (row.ref === undefined || (since && at < since.getTime()) || (until && at > until.getTime())) {
                    continue;
                }

                const before = found.get(row.ref)?.weight ?? 0;
                found.set(row.ref, { row, weight: before + term.weight });
            }
        }

        // The rows stand newest first, and the sort keeps that order between equals.
        const best = [...found.values()].sort((a, b) => b.weight - a.weight).slice(0, BODIES);
        const passages = await Promise.all(
            best.map(async ({ row }): Promise<Passage> => {
                const ref = row.ref ?? "";
                const shown = await read<ShowResult>("show", { ref });
                const origin = shown?.item.fields.origin;
                return {
                    title: `${row.title ?? ref} (${row.state})`,
                    text: shown?.item.body ?? "",
                    by: origin === undefined ? null : `from ${origin.label}`,
                    at: row.updated ?? null,
                    project: row.project ?? null,
                    url: pageOf(ref),
                    command: toolCommand("work", "show", ref),
                };
            })
        );
        return { passages, scope: `${found.size} items with one of the words` };
    },
};
