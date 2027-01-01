/**
 * The two work lists of the morning brief, over every store of this Mac: the local one, and each server that
 * `stores.json` binds a project to. The rules are the ones of the routine lists "today" and "waits-for-me".
 */

import { formatLocalDate } from "@genesiscz/utils/date";
import { logger } from "@genesiscz/utils/logger";
import { type DayFacts, dueOn, type RoutineLine, waitsHere } from "@genesiscz/utils/work/routines/reads";
import { listRowSchema } from "@genesiscz/utils/work/wire";
import type { z } from "zod";
import { callWorkDoor } from "../doors";
import { boundStores, LOCAL_STORE, loadStores } from "./stores";

export interface TodayWork {
    due: RoutineLine[];
    dueTotal: number;
    waiting: number;
    /** One line per store that gave nothing, so a count without it does not read as all. */
    warnings: string[];
}

type ListRow = z.output<typeof listRowSchema>;

const SHOWN = 5;
const PAGE = 5000;
const OPEN = ["spotted", "open", "active", "fixed", "reopened"] as const;
const FIELDS = ["ref", "title", "project", "state", "severity", "due", "waiting"];

/** Every open row of one store, page by page: one page holds 5000 rows at most. */
async function openRows(ask: { store?: string; projects?: string[] }): Promise<ListRow[]> {
    const rows: ListRow[] = [];
    let after: string | undefined;

    for (;;) {
        const params = {
            state: [...OPEN],
            fields: FIELDS,
            limit: PAGE,
            ...(ask.projects ? { projects: ask.projects } : {}),
            ...(after ? { after } : {}),
        };
        const reply = await callWorkDoor("list", params, { quiet: true, ...(ask.store ? { store: ask.store } : {}) });

        if (!reply.ok) {
            throw new Error(reply.diagnostics[0]?.message ?? "the work store did not answer");
        }

        const page = listRowSchema.array().parse(reply.data ?? []);
        rows.push(...page);
        after = page.at(-1)?.ref;

        if (page.length < PAGE || after === undefined) {
            return rows;
        }
    }
}

const factsOf = ({ state, severity, due, waiting }: ListRow): DayFacts => ({
    state: state ?? "",
    severity,
    due,
    waitsFor: waiting?.who,
});

export async function todayWork(now: Date): Promise<TodayWork> {
    const warnings: string[] = [];
    const loaded = loadStores();

    if (loaded.kind === "broken") {
        warnings.push(`work: stores.json does not read, so only this Mac's store is counted: ${loaded.reason}`);
    }

    const bound = loaded.kind === "ok" ? boundStores(loaded.file) : new Map<string, string[]>();
    const elsewhere = new Set([...bound.values()].flat());
    const remote = [...bound].map(async ([store, projects]) => {
        try {
            return await openRows({ projects });
        } catch (error) {
            logger.warn({ error, store }, "the morning brief got no work items of a store");
            const reason = error instanceof Error ? error.message : String(error);
            warnings.push(`work: the store ${store} did not answer: ${reason}`);
            return [];
        }
    });
    // A bound project's rows on this Mac are the ones from before its binding: its store is the server.
    const local = openRows({ store: LOCAL_STORE }).then((rows) =>
        rows.filter(({ project }) => project === undefined || !elsewhere.has(project))
    );
    const rows = (await Promise.all([local, ...remote])).flat();
    const due = dueOn(rows, factsOf, formatLocalDate(now));
    const waiting = rows.filter((row) => waitsHere(factsOf(row)));

    return {
        due: due.slice(0, SHOWN).map(({ row, note }) => ({
            ref: row.ref ?? "",
            title: row.title ?? "",
            project: row.project ?? "",
            note,
        })),
        dueTotal: due.length,
        waiting: waiting.length,
        warnings,
    };
}
