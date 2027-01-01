/**
 * What a change of the journal touches, as subjects: `<what>` or `<what>:<project>`. A reader that knows which subjects
 * it shows can leave its cached answer alone when a change names none of them. A subject with no project touches
 * every project.
 */
import type { Database } from "bun:sqlite";
import type { Change, ChangeKind } from "../model/change";

// "tags", "sprints" and "settings" are written outside the journal: the feed sees them by comparing.
export const SUBJECT_NAMES = [
    "items",
    "tree",
    "order",
    "comments",
    "log",
    "pairings",
    "watches",
    "pointers",
    "tags",
    "sprints",
    "settings",
] as const;

export type SubjectName = (typeof SUBJECT_NAMES)[number];

export type WorkSubject = SubjectName | `${SubjectName}:${string}`;

// Exhaustive on purpose: a new kind of change does not compile until somebody says what it touches.
export const SUBJECTS_OF_KIND: Record<ChangeKind, readonly SubjectName[]> = {
    created: ["items"],
    edited: ["items"],
    moved: ["items"],
    claimed: ["items"],
    released: ["items"],
    commented: ["comments"],
    "comment-edited": ["comments"],
    "comment-deleted": ["comments"],
    "proof-edited": ["log"],
    linked: ["tree"],
    unlinked: ["tree"],
    pointed: ["pointers"],
    unpointed: ["pointers"],
    logged: ["log"],
    delivered: ["log"],
    paired: ["pairings"],
    unpaired: ["pairings"],
    ranked: ["order"],
    // A trigger carries the patch it applied, so the item changed too.
    triggered: ["items", "watches"],
    reminded: ["watches"],
};

/** The most items one walk up the tree reads; above it a change touches every project. */
const ANCESTOR_LIMIT = 200;

export interface ChangedFact {
    item: string;
    kind: ChangeKind;
    /** The item at the other end of a link. */
    other?: string | null;
    /** The change set another project, so the old one is not on the item any more. */
    movedProject?: boolean;
}

/** The facts of a change that is already in hand, as the feed reads them from the journal. */
export function changedFactOf(change: Pick<Change, "item" | "kind" | "payload">): ChangedFact {
    const payload = (change.payload ?? {}) as { to?: unknown; set?: { project?: unknown } };
    const linked = change.kind === "linked" || change.kind === "unlinked";

    return {
        item: change.item,
        kind: change.kind,
        other: linked && typeof payload.to === "string" ? payload.to : null,
        movedProject: payload.set?.project !== undefined,
    };
}

/**
 * The subjects of these changes, each once. A project also counts when an item of it is linked with a changed one:
 * a blocker or a member in another project changes what that project shows. So does the project of every item above
 * a changed one, whose outline counts it and its hours.
 */
export function subjectsOfChanges(db: Database, facts: readonly ChangedFact[]): WorkSubject[] {
    const projectOf = db.query<{ project: string }, [string]>("SELECT project FROM items WHERE id = ?");
    const linkedProjects = db.query<{ project: string }, [string]>(
        `SELECT DISTINCT items.project AS project FROM refs
         JOIN items ON items.id = CASE WHEN refs.from_id = ?1 THEN refs.to_id ELSE refs.from_id END
         WHERE refs.from_id = ?1 OR refs.to_id = ?1`
    );
    // The item itself and all above it: parents, and the handoffs that hold it. UNION ends a loop.
    const above = db.query<{ project: string | null }, [string, number]>(
        `WITH RECURSIVE up(id) AS (
            VALUES (?1)
            UNION
            SELECT refs.to_id FROM refs JOIN up ON refs.from_id = up.id WHERE refs.kind = 'parent'
            UNION
            SELECT refs.from_id FROM refs JOIN up ON refs.to_id = up.id WHERE refs.kind = 'member'
            LIMIT ?2
         )
         SELECT items.project AS project FROM up LEFT JOIN items ON items.id = up.id`
    );
    const known = new Map<string, string[] | null>();
    /** Null when the walk up did not end within the limit, so any project can show the item. */
    const projectsOf = (item: string): string[] | null => {
        let projects = known.get(item);

        if (projects === undefined) {
            const own = projectOf.get(item)?.project;
            const ancestors = above.all(item, ANCESTOR_LIMIT + 1);

            if (ancestors.length > ANCESTOR_LIMIT) {
                projects = null;
            } else {
                const held = ancestors.flatMap((row) => (row.project === null ? [] : [row.project]));
                projects =
                    own === undefined ? [] : [own, ...linkedProjects.all(item).map((row) => row.project), ...held];
            }

            known.set(item, projects);
        }

        return projects;
    };
    const out = new Set<WorkSubject>();

    for (const fact of facts) {
        const own = projectsOf(fact.item);
        const other = typeof fact.other === "string" ? projectsOf(fact.other) : [];
        const projects = [...(own ?? []), ...(other ?? [])];

        for (const name of SUBJECTS_OF_KIND[fact.kind]) {
            // An item that is gone, or one that left its project, cannot name every project it touched.
            if (own === null || other === null || own.length === 0 || fact.movedProject) {
                out.add(name);
                continue;
            }

            for (const project of projects) {
                out.add(`${name}:${project}`);
            }
        }
    }

    return [...out];
}

/** The subjects of watches that were set or taken off. A watch is not in the journal, and only its item changes. */
export function subjectsOfWatches(db: Database, items: readonly string[]): WorkSubject[] {
    const projectOf = db.query<{ project: string }, [string]>("SELECT project FROM items WHERE id = ?");
    const out = new Set<WorkSubject>();

    for (const item of items) {
        const project = projectOf.get(item)?.project;
        out.add(project === undefined ? "watches" : `watches:${project}`);
    }

    return [...out];
}
