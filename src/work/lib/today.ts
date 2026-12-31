/** The two work lists of the morning brief, as a routine reads them. */

import { type RoutineLine, readLists } from "@genesiscz/utils/work/routines/reads";
import { openWorkDb } from "@genesiscz/utils/work/store/db";

export interface TodayWork {
    due: RoutineLine[];
    dueTotal: number;
    waiting: number;
}

const SHOWN = 5;

export function todayWork(now: Date, db = openWorkDb()): TodayWork {
    try {
        const [due, waiting] = readLists(["today", "waits-for-me"], { db, now, meeting: null });
        return { due: due.lines.slice(0, SHOWN), dueTotal: due.lines.length, waiting: waiting.lines.length };
    } finally {
        db.close();
    }
}
