import type { SQLQueryBindings } from "bun:sqlite";
import type { Sql } from "@app/bazar/lib/store/db";
import type { CursorRow } from "@app/bazar/lib/store/schema";

type Params = SQLQueryBindings[];

/** G4: a cursor is the last event id its consumer read, because a verdict writes events outside a run. */
export function getCursor(sql: Sql, name: string): CursorRow | null {
    return sql.query<CursorRow, Params>("SELECT * FROM cursors WHERE name = ?").get(name);
}

export function listCursors(sql: Sql): CursorRow[] {
    return sql.query<CursorRow, Params>("SELECT * FROM cursors ORDER BY name").all();
}

export function setCursor(sql: Sql, input: { name: string; lastEventId: number; at: string }): void {
    sql.query<never, Params>(
        `INSERT INTO cursors (name, last_event_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET last_event_id = excluded.last_event_id, updated_at = excluded.updated_at`
    ).run(input.name, input.lastEventId, input.at);
}

export function deleteCursor(sql: Sql, name: string): boolean {
    return sql.query<never, Params>("DELETE FROM cursors WHERE name = ?").run(name).changes === 1;
}
