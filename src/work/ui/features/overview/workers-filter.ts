/**
 * The filter of the Workers page (work UX round 4, point 6), as the URL holds it, and the pure checks behind it: a
 * worker link opens the page filtered to that worker, and the page filters by name or id, harness, live or gone, and
 * project, as the Activity page does.
 */
import type { WorkerFace } from "@app/work/ui/components/worker-face";
import type { SessionRow } from "@genesiscz/utils/work/sessions";
import type { WorkerCard } from "./needs-model";

export const WORKERS_SHOW = ["all", "live", "gone"] as const;
export type WorkersShow = (typeof WORKERS_SHOW)[number];

export interface WorkersSearch {
    /**
     * One worker, as a worker link names it: the store's label ("claude-code 3f4e9da4", "Owner · web"), a whole session
     * id, a session title or "owner". The Activity page's "Who" takes the same parameter.
     */
    actor?: string;
    /** A part of the name, the session id, the harness or a project. */
    q?: string;
    /** A harness word ("claude-code"), or "owner" for the owner at a surface. */
    harness?: string;
    /** All workers, the live ones, or those with a claim of a gone session; absent: the setting's default. */
    show?: WorkersShow;
    project?: string;
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** A filter that does not parse is dropped, so an old link still opens. */
export function parseWorkersSearch(search: Record<string, unknown>): WorkersSearch {
    const out: WorkersSearch = {};
    const actor = text(search.actor);
    const q = text(search.q);
    const harness = text(search.harness);
    const show = WORKERS_SHOW.find((value) => value === search.show);
    const project = text(search.project);

    if (actor !== undefined) {
        out.actor = actor;
    }

    if (q !== undefined) {
        out.q = q;
    }

    if (harness !== undefined) {
        out.harness = harness;
    }

    if (show !== undefined) {
        out.show = show;
    }

    if (project !== undefined) {
        out.project = project;
    }

    return out;
}

/** The harness a face belongs to, for the harness filter: its word, or "owner" for the owner. */
export function harnessKey(face: WorkerFace): string {
    return face.kind === "owner" ? "owner" : (face.harness ?? "other");
}

export interface WorkersFilter {
    actor?: string;
    q: string;
    harness?: string;
    show: WorkersShow;
    project?: string;
}

function same(a: string | null | undefined, b: string): boolean {
    return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

/** Whether a worker is the one a "Who" filter names: by its label, its whole session id, its title, or "owner". */
export function actorIs(card: Pick<WorkerCard, "worker">, face: WorkerFace, actor: string): boolean {
    return (
        same(card.worker, actor) ||
        same(face.sessionId, actor) ||
        same(face.title, actor) ||
        same(face.fullTitle, actor) ||
        (face.kind === "owner" && actor.toLowerCase() === "owner")
    );
}

/** The "Who" of a worker for the Activity page: its session id, "owner", else its title or label (the store's actor filter). */
export function actorOf(card: Pick<WorkerCard, "worker">, face: WorkerFace): string {
    return face.kind === "owner" ? "owner" : (face.sessionId ?? face.title ?? card.worker);
}

function holds(values: readonly (string | null | undefined)[], needle: string): boolean {
    return values.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}

/** Whether a worker's card passes the filter. The owner is a person at a surface, never a session that dies: live. */
export function cardPasses(card: WorkerCard, face: WorkerFace, filter: WorkersFilter): boolean {
    const live = face.kind === "owner" || face.live === true;

    if ((filter.show === "live" && !live) || (filter.show === "gone" && card.goneClaims === 0)) {
        return false;
    }

    if (filter.actor !== undefined && !actorIs(card, face, filter.actor)) {
        return false;
    }

    if (filter.harness !== undefined && harnessKey(face) !== filter.harness) {
        return false;
    }

    if (filter.project !== undefined && !card.claims.some((claim) => claim.project === filter.project)) {
        return false;
    }

    const needle = filter.q.trim().toLowerCase();
    return (
        needle === "" ||
        holds(
            [
                card.worker,
                face.fullTitle ?? face.title,
                face.sessionId,
                face.harness,
                face.harnessLabel,
                face.project,
                ...card.claims.map((claim) => claim.project),
            ],
            needle
        )
    );
}

/** Whether a session that holds no active item passes the filter (the "gone" view has none of them). */
export function sessionPasses(row: SessionRow, filter: WorkersFilter): boolean {
    if ((filter.show === "live" && row.live !== true) || filter.show === "gone") {
        return false;
    }

    if (
        filter.actor !== undefined &&
        !same(row.sessionId, filter.actor) &&
        !same(row.title, filter.actor) &&
        !same(`${row.harness} ${row.sessionId.slice(0, 8)}`, filter.actor)
    ) {
        return false;
    }

    if (filter.harness !== undefined && row.harness !== filter.harness) {
        return false;
    }

    if (filter.project !== undefined && row.project !== filter.project && !row.projects.includes(filter.project)) {
        return false;
    }

    const needle = filter.q.trim().toLowerCase();
    return (
        needle === "" ||
        holds([row.title, row.sessionId, row.harness, row.harnessLabel, row.project, ...row.projects], needle) ||
        holds([`${row.harness} ${row.sessionId.slice(0, 8)}`], needle)
    );
}
