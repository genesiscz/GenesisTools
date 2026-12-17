/**
 * Sprints (w_jdvvcrif): a named span of local days in one project. The `sprints` table (migration
 * `2026-12-work-sprints`) holds them beside the items; it is not journaled, like the tag registry, because a sprint is a
 * calendar fact and not work. Within one project no two sprints share a day, so a project has one current sprint or
 * none, and the UI draws one band.
 */
import type { Database } from "bun:sqlite";

export interface SprintRow {
    /** "s_<random>": stable across a rename and a new span. */
    id: string;
    project: string;
    name: string;
    /** The first day, local YYYY-MM-DD. */
    start: string;
    /** The last day, local YYYY-MM-DD; the sprint holds it. */
    end: string;
    /** Today (local) is a day of the sprint. */
    current: boolean;
    createdTs: string;
    updatedTs: string;
}

export interface SprintQuery {
    /** Any of these projects; every project when absent. */
    projects?: readonly string[];
    /** The local day that decides `current`. */
    today: string;
    /** Only the sprint that holds today. */
    current?: boolean;
}

export interface SprintInput {
    id: string;
    project: string;
    name: string;
    start: string;
    end: string;
}

interface StoredSprint {
    id: string;
    project: string;
    name: string;
    start_day: string;
    end_day: string;
    created_ts: string;
    updated_ts: string;
}

const COLUMNS = "id, project, name, start_day, end_day, created_ts, updated_ts";

function rowOf(stored: StoredSprint, today: string): SprintRow {
    return {
        id: stored.id,
        project: stored.project,
        name: stored.name,
        start: stored.start_day,
        end: stored.end_day,
        current: stored.start_day <= today && today <= stored.end_day,
        createdTs: stored.created_ts,
        updatedTs: stored.updated_ts,
    };
}

/** Sprints by project, then by first day. */
export function listSprints(db: Database, query: SprintQuery): SprintRow[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (query.projects !== undefined && query.projects.length > 0) {
        clauses.push(`project IN (${query.projects.map(() => "?").join(", ")})`);
        params.push(...query.projects);
    }

    if (query.current === true) {
        clauses.push("start_day <= ? AND end_day >= ?");
        params.push(query.today, query.today);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    return db
        .query<StoredSprint, string[]>(`SELECT ${COLUMNS} FROM sprints${where} ORDER BY project, start_day, name`)
        .all(...params)
        .map((stored) => rowOf(stored, query.today));
}

export function findSprint(db: Database, id: string, today: string): SprintRow | null {
    const stored = db.query<StoredSprint, [string]>(`SELECT ${COLUMNS} FROM sprints WHERE id = ?`).get(id);
    return stored === null ? null : rowOf(stored, today);
}

/** The sprint of a project named so, without case. */
export function sprintNamed(db: Database, project: string, name: string, today: string): SprintRow | null {
    const stored = db
        .query<StoredSprint, [string, string]>(
            `SELECT ${COLUMNS} FROM sprints WHERE project = ? AND lower(name) = lower(?) ORDER BY start_day LIMIT 1`
        )
        .get(project, name.trim());
    return stored === null ? null : rowOf(stored, today);
}

/** Another sprint of the project that shares a day with start..end. */
export function overlappingSprint(
    db: Database,
    input: Pick<SprintInput, "id" | "project" | "start" | "end">,
    today: string
): SprintRow | null {
    const stored = db
        .query<StoredSprint, [string, string, string, string]>(
            `SELECT ${COLUMNS} FROM sprints WHERE project = ? AND id <> ? AND start_day <= ? AND end_day >= ?
             ORDER BY start_day LIMIT 1`
        )
        .get(input.project, input.id, input.end, input.start);
    return stored === null ? null : rowOf(stored, today);
}

/** Inserts the sprint, or replaces the one with its id. The caller checked the days and the overlap. */
export function saveSprint(db: Database, input: SprintInput, now: string): void {
    db.run(
        `INSERT INTO sprints (id, project, name, start_day, end_day, created_ts, updated_ts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT (id) DO UPDATE SET project = ?2, name = ?3, start_day = ?4, end_day = ?5, updated_ts = ?6`,
        [input.id, input.project, input.name.trim(), input.start, input.end, now]
    );
}

export function deleteSprint(db: Database, id: string): void {
    db.run("DELETE FROM sprints WHERE id = ?", [id]);
}
