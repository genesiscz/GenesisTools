import { callWorkDoor } from "@app/work/doors";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { env } from "@genesiscz/utils/env";
import { formatCount } from "@genesiscz/utils/format";
import { heldTerms } from "@genesiscz/utils/text/question-terms";
import { DASHBOARDS, resolveDashboardPort } from "@genesiscz/utils/ui/dashboards";
import type { ShowResult } from "@genesiscz/utils/work/read";
import type { listRowSchema } from "@genesiscz/utils/work/wire";
import type { z } from "zod";
import type { BrainSource, Passage } from "../types";

type ListRow = z.output<typeof listRowSchema>;

/** The most rows of one word that the store gives in one page. A row is five short fields. */
const ROWS_PER_WORD = 5000;
const BODIES = 16;
/** How many bodies are read at most in the search for `BODIES` that hold a word. */
const READ_AT_MOST = 400;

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
    async find({ terms, since, until, signal }) {
        // The store finds rows that hold every word, so each word is a question of its own.
        const pages = await Promise.all(
            terms.map(async (term) => ({
                term,
                rows:
                    (await read<ListRow[]>("list", {
                        q: term.find,
                        order: "updated",
                        limit: ROWS_PER_WORD,
                        fields: ["ref", "title", "state", "project", "updated"],
                        // Inside the store, before its limit.
                        ...(since ? { since: since.toISOString() } : {}),
                        ...(until ? { until: until.toISOString() } : {}),
                    })) ?? [],
            }))
        );
        const found = new Map<string, { row: ListRow; weight: number }>();

        for (const { term, rows } of pages) {
            for (const row of rows) {
                const at = Date.parse(row.updated ?? "");

                // A server store of an older build ignores `since` and `until`.
                if (row.ref === undefined || (since && at < since.getTime()) || (until && at > until.getTime())) {
                    continue;
                }

                const before = found.get(row.ref)?.weight ?? 0;
                found.set(row.ref, { row, weight: before + term.weight });
            }
        }

        // A title that holds the words goes first. The store also finds longer words ("centrum" for "cen"), so bodies
        // are read until enough of them hold a word. The rows stand newest first, and the sort keeps that order between equals.
        const ordered = [...found.values()]
            .map((entry) => ({ ...entry, named: heldTerms(entry.row.title ?? "", terms).length }))
            .sort((a, b) => b.named - a.named || b.weight - a.weight);
        const passages: Passage[] = [];

        for (let from = 0; from < Math.min(ordered.length, READ_AT_MOST) && passages.length < BODIES; from += BODIES) {
            signal.throwIfAborted();
            const batch = await Promise.all(
                ordered.slice(from, from + BODIES).map(async ({ row }): Promise<Passage> => {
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
            passages.push(...batch.filter(({ title, text }) => heldTerms(`${title} ${text}`, terms).length > 0));
        }

        return {
            passages: passages.slice(0, BODIES),
            scope: `${formatCount(found.size, "item")} with one of the words`,
        };
    },
};
