import type { Migration } from "@genesiscz/utils/database/migrations";
import { SafeJSON } from "@genesiscz/utils/json";
import { ranksFor } from "../model/rank";
import { ITEM_STATES, isDerivedTag, isOneOf, tagsForState } from "../model/vocab";
import { handleKeyOf } from "../people/types";

/** The scope of the work store's migrations in `_migrations`. */
export const WORK_SCHEMA_SCOPE = "work";

/** The origin key of a row, as the unique index holds it. json_valid first: one damaged row must not stop the migration. */
export const ORIGIN_KEY_SQL = "CASE WHEN json_valid(fields) THEN json_extract(fields, '$.origin.key') END";
/** The other keys of a row, as the partial index names them: only a joined recording has some. */
export const ORIGIN_ALSO_SQL = "CASE WHEN json_valid(fields) THEN json_extract(fields, '$.origin.also') END";

export const WORK_MIGRATIONS: Migration[] = [
    {
        id: "2026-11-work-v1",
        description: "items, references, pointers, claims, handoffs, pairings, the journal, requests, cursors",
        apply(db) {
            db.run(`CREATE TABLE items (
                id TEXT PRIMARY KEY,
                type TEXT NOT NULL,
                state TEXT NOT NULL,
                project TEXT NOT NULL,
                rev INTEGER NOT NULL,
                title TEXT NOT NULL,
                body TEXT,
                acceptance TEXT,
                severity TEXT,
                for_who TEXT,
                tags TEXT NOT NULL DEFAULT '[]',
                fields TEXT NOT NULL DEFAULT '{}',
                worker TEXT,
                created_by TEXT NOT NULL,
                created_ts TEXT NOT NULL,
                updated_ts TEXT NOT NULL,
                closed_ts TEXT
            )`);
            db.run("CREATE INDEX items_project_state ON items(project, state)");
            db.run("CREATE INDEX items_type ON items(type)");

            db.run(`CREATE TABLE refs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                to_id TEXT NOT NULL,
                slot TEXT,
                by TEXT NOT NULL,
                ts TEXT NOT NULL
            )`);
            db.run("CREATE UNIQUE INDEX refs_one_parent ON refs(from_id) WHERE kind = 'parent'");
            db.run("CREATE UNIQUE INDEX refs_member_slot ON refs(from_id, slot) WHERE kind = 'member'");
            db.run("CREATE UNIQUE INDEX refs_pair ON refs(from_id, kind, to_id) WHERE kind <> 'member'");
            db.run("CREATE INDEX refs_to ON refs(to_id, kind)");

            db.run(`CREATE TABLE pointers (
                item TEXT NOT NULL,
                kind TEXT NOT NULL,
                target TEXT NOT NULL,
                meta TEXT,
                ts TEXT NOT NULL,
                PRIMARY KEY (item, kind, target)
            )`);

            db.run(`CREATE TABLE claims (
                item TEXT NOT NULL,
                session_id TEXT NOT NULL,
                by TEXT NOT NULL,
                ts TEXT NOT NULL,
                active INTEGER NOT NULL,
                PRIMARY KEY (item, session_id)
            )`);
            db.run("CREATE INDEX claims_session ON claims(session_id, active)");

            // The edit credential of a handoff is stored here and selected by no read.
            db.run(`CREATE TABLE handoff_meta (
                id TEXT PRIMARY KEY,
                name TEXT,
                target TEXT,
                edit_credential TEXT
            )`);

            db.run(`CREATE TABLE pairings (
                item TEXT NOT NULL,
                connector TEXT NOT NULL,
                remote_key TEXT NOT NULL,
                born TEXT NOT NULL,
                origin TEXT NOT NULL,
                state TEXT NOT NULL,
                updated_ts TEXT NOT NULL,
                PRIMARY KEY (item, connector)
            )`);

            db.run(`CREATE TABLE changes (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                v INTEGER NOT NULL,
                ts TEXT NOT NULL,
                item TEXT NOT NULL,
                actor TEXT NOT NULL,
                kind TEXT NOT NULL,
                payload TEXT NOT NULL,
                origin TEXT NOT NULL,
                request TEXT,
                stamp TEXT
            )`);
            db.run("CREATE INDEX changes_item ON changes(item, seq)");

            db.run(`CREATE TABLE requests (
                principal TEXT NOT NULL,
                request_id TEXT NOT NULL,
                reply TEXT NOT NULL,
                ts TEXT NOT NULL,
                PRIMARY KEY (principal, request_id)
            )`);

            db.run(`CREATE TABLE cursors (
                consumer TEXT PRIMARY KEY,
                seq INTEGER NOT NULL,
                lease_owner TEXT,
                lease_until TEXT
            )`);

            db.run(`CREATE TABLE legacy_cursor (
                uid TEXT PRIMARY KEY,
                handoff TEXT NOT NULL,
                ts TEXT NOT NULL
            )`);

            db.run("CREATE VIRTUAL TABLE items_fts USING fts5(id UNINDEXED, title, body)");
        },
    },
    {
        id: "2026-11-work-v2-handoff-meta",
        description:
            "the work store's own handoff table becomes handoff_meta; the name handoffs is the legacy view's (P6)",
        apply(db) {
            // A store that ran the original v1 has the Work columns in handoffs.
            const columns = db.query<{ name: string }, []>("PRAGMA table_info(handoffs)").all();

            if (columns.some(({ name }) => name === "edit_credential")) {
                db.run("ALTER TABLE handoffs RENAME TO handoff_meta");
            }
        },
    },
    {
        id: "2026-12-work-v3-rank",
        description: "one manual order: every item gets a rank, filled once in creation order",
        apply(db) {
            db.run("ALTER TABLE items ADD COLUMN rank TEXT");
            const ids = db.query<{ id: string }, []>("SELECT id FROM items ORDER BY created_ts, id").all();
            const ranks = ranksFor(ids.length);
            const update = db.prepare("UPDATE items SET rank = ? WHERE id = ?");

            for (const [index, { id }] of ids.entries()) {
                update.run(ranks[index], id);
            }

            db.run("CREATE INDEX items_rank ON items(rank)");
        },
    },
    {
        id: "2026-12-work-v4-awaits-owner",
        description:
            "a state may give a tag (fixed gives awaits-owner): every row carries the tags of its state and no typed copy",
        apply(db) {
            // The state column has no constraint, so the new state needs no DDL. A row from an older build may hold
            // a typed awaits-owner tag; the store owns that tag now, so the row keeps only what its state gives.
            const rows = db
                .query<{ id: string; state: string; tags: string }, []>("SELECT id, state, tags FROM items")
                .all();
            const update = db.prepare("UPDATE items SET tags = ? WHERE id = ?");

            for (const row of rows) {
                const parsed: unknown = SafeJSON.parse(row.tags, { strict: true });

                if (!Array.isArray(parsed) || !isOneOf(ITEM_STATES, row.state)) {
                    continue;
                }

                const tags = parsed.filter((tag): tag is string => typeof tag === "string");
                const next = tagsForState(tags, row.state);

                if (next.length !== parsed.length || next.some((tag, index) => tag !== parsed[index])) {
                    update.run(SafeJSON.stringify(next, { strict: true }), row.id);
                }
            }
        },
    },
    {
        id: "2026-12-work-v5-tags",
        description:
            "the tag registry: saved, colour, note and scope of a tag word; one unsaved row per tag in use, spelled as most items spell it",
        apply(db) {
            db.run(`CREATE TABLE tags (
                scope TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL COLLATE NOCASE,
                saved INTEGER NOT NULL DEFAULT 0,
                color TEXT,
                note TEXT,
                created_ts TEXT NOT NULL,
                updated_ts TEXT NOT NULL,
                PRIMARY KEY (scope, name)
            )`);
            // Items are not rewritten: each keeps the spelling it was given until a rename or a merge.
            const rows = db
                .query<{ tag: string; n: number }, []>(
                    `SELECT j.value AS tag, COUNT(*) AS n FROM items, json_each(items.tags) AS j
                     WHERE json_valid(items.tags) AND typeof(j.value) = 'text' GROUP BY j.value`
                )
                .all();
            const best = new Map<string, { tag: string; n: number }>();

            for (const row of rows) {
                const key = row.tag.trim().toLowerCase();
                const held = best.get(key);

                if (key === "" || isDerivedTag(row.tag)) {
                    continue;
                }

                if (held === undefined || row.n > held.n || (row.n === held.n && row.tag < held.tag)) {
                    best.set(key, row);
                }
            }

            const now = new Date().toISOString();
            const insert = db.prepare(
                "INSERT OR IGNORE INTO tags (scope, name, saved, created_ts, updated_ts) VALUES ('', ?, 0, ?, ?)"
            );

            for (const { tag } of best.values()) {
                insert.run(tag, now, now);
            }
        },
    },
    {
        id: "2026-12-work-v6-ui-state",
        description: "durable UI state: one row per namespaced key (web.settings, work.templates) with a revision",
        apply(db) {
            db.run(`CREATE TABLE ui_state (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                rev INTEGER NOT NULL,
                updated_ts TEXT NOT NULL
            )`);
        },
    },
    {
        id: "2026-12-work-v7-watch",
        description: "who watches which item: one row per item and watcher (the owner, or a session)",
        apply(db) {
            db.run(`CREATE TABLE watches (
                item TEXT NOT NULL,
                who TEXT NOT NULL,
                ts TEXT NOT NULL,
                PRIMARY KEY (item, who)
            )`);
            db.run("CREATE INDEX watches_who ON watches (who, ts)");
        },
    },
    {
        id: "2026-12-work-trigger-state",
        description: "the run state of each trigger (snapshot, last and next check, failures); not journaled",
        apply(db) {
            db.run(`CREATE TABLE trigger_state (
                item TEXT NOT NULL,
                trigger TEXT NOT NULL,
                snapshot TEXT,
                last_check_ts TEXT,
                next_check_ts TEXT,
                failures INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                PRIMARY KEY (item, trigger)
            )`);
        },
    },
    // Sprints (w_jdvvcrif).
    {
        id: "2026-12-work-sprints",
        description: "sprints: a named span of local days per project, no two sharing a day; not journaled",
        apply(db) {
            db.run(`CREATE TABLE sprints (
                id TEXT PRIMARY KEY,
                project TEXT NOT NULL,
                name TEXT NOT NULL,
                start_day TEXT NOT NULL,
                end_day TEXT NOT NULL,
                created_ts TEXT NOT NULL,
                updated_ts TEXT NOT NULL
            )`);
            db.run("CREATE INDEX sprints_project ON sprints (project, start_day)");
        },
    },
    // Hosted mode (w_hyhprbal): the people of a store, their own UI state and their sign-in identities. Empty on a Mac.
    {
        id: "2026-12-work-people",
        description: "the people of a store: a handle unique without case, an access level, a revoked time",
        apply(db) {
            db.run(`CREATE TABLE people (
                id TEXT PRIMARY KEY,
                handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
                name TEXT NOT NULL,
                access TEXT NOT NULL,
                created_ts TEXT NOT NULL,
                revoked_ts TEXT
            )`);
        },
    },
    {
        id: "2026-12-work-person-ui-state",
        description:
            "durable UI state of one person: one row per person and key, with a revision; ui_state stays the store's",
        apply(db) {
            db.run(`CREATE TABLE person_ui_state (
                person TEXT NOT NULL,
                key TEXT NOT NULL,
                value TEXT NOT NULL,
                rev INTEGER NOT NULL,
                updated_ts TEXT NOT NULL,
                PRIMARY KEY (person, key)
            )`);
        },
    },
    {
        id: "2026-12-work-person-identities",
        description:
            "the identities that sign a person in (a passkey, later another provider), one row per provider and subject",
        apply(db) {
            db.run(`CREATE TABLE person_identities (
                provider TEXT NOT NULL,
                subject TEXT NOT NULL,
                person TEXT NOT NULL,
                label TEXT NOT NULL,
                data TEXT,
                created_ts TEXT NOT NULL,
                last_used_ts TEXT,
                PRIMARY KEY (provider, subject)
            )`);
            db.run("CREATE INDEX person_identities_person ON person_identities (person)");
        },
    },
    {
        id: "2026-12-work-people-handle-key",
        description: "people.handle_key: the handle folded for any letter, unique; NOCASE folds only ASCII letters",
        apply(db) {
            db.run("ALTER TABLE people ADD COLUMN handle_key TEXT");
            const keys = new Set<string>();

            for (const row of db
                .query<{ id: string; handle: string }, []>("SELECT id, handle FROM people ORDER BY created_ts, rowid")
                .all()) {
                const key = handleKeyOf(row.handle);

                // A later row whose key an older one holds keeps no key: the index stays unique, and no new person
                // can take that key either.
                if (!keys.has(key)) {
                    keys.add(key);
                    db.run("UPDATE people SET handle_key = ? WHERE id = ?", [key, row.id]);
                }
            }

            db.run("CREATE UNIQUE INDEX people_handle_key ON people (handle_key)");
        },
    },
    {
        id: "2027-01-work-intake",
        description: "intake: one item per origin key for ever, and the run state of each integration",
        apply(db) {
            db.run(
                `CREATE UNIQUE INDEX items_origin_key ON items (${ORIGIN_KEY_SQL}) WHERE ${ORIGIN_KEY_SQL} IS NOT NULL`
            );
            db.run(`CREATE INDEX items_origin_also ON items (id) WHERE ${ORIGIN_ALSO_SQL} IS NOT NULL`);
            // Run state of this Mac, like trigger_state: not journaled.
            db.run(`CREATE TABLE intake_state (
                integration TEXT PRIMARY KEY,
                cursor TEXT,
                read_with TEXT,
                since TEXT,
                lease_owner TEXT,
                lease_until TEXT,
                last_run_ts TEXT,
                last_outcome TEXT,
                failures INTEGER NOT NULL DEFAULT 0,
                problem TEXT,
                last_read TEXT
            )`);
        },
    },
    {
        id: "2027-01-work-routine-runs",
        description: "routines: one row for each telling, so a day is told once",
        apply(db) {
            // Run state of this Mac, like intake_state: not journaled.
            db.run(`CREATE TABLE routine_runs (
                key TEXT PRIMARY KEY,
                routine TEXT NOT NULL,
                ts TEXT NOT NULL,
                outcome TEXT NOT NULL,
                problem TEXT
            )`);
            db.run("CREATE INDEX routine_runs_last ON routine_runs (routine, ts)");
        },
    },
    {
        id: "2027-01-work-outbox",
        description: "outbox: one row for each text that goes outside, so one yes is one send",
        apply(db) {
            // Run state of this Mac, like intake_state: not journaled. The text leaves the row when it is sent.
            db.run(`CREATE TABLE outbox (
                id TEXT PRIMARY KEY,
                integration TEXT NOT NULL,
                action TEXT NOT NULL,
                item TEXT NOT NULL,
                place TEXT NOT NULL,
                payload TEXT,
                state TEXT NOT NULL,
                asks INTEGER NOT NULL,
                note TEXT,
                ts TEXT NOT NULL
            )`);
            db.run("CREATE INDEX outbox_item ON outbox (item, ts)");
            db.run("CREATE INDEX outbox_asked ON outbox (ts) WHERE state = 'asked'");
        },
    },
    {
        id: "2027-01-work-held-banners",
        description: "notify: the banners that wait for the end of a call",
        apply(db) {
            // Run state of this Mac, like intake_state: not journaled.
            db.run("CREATE TABLE held_banners (item TEXT PRIMARY KEY, looked_ts TEXT NOT NULL)");
        },
    },
    {
        id: "2027-01-work-agent-starts",
        description: "agents: which agent the owner started on which item",
        apply(db) {
            // Run state of this Mac, like intake_state: not journaled, so an account name never leaves with a sync.
            db.run(`CREATE TABLE agent_starts (
                id INTEGER PRIMARY KEY,
                item TEXT NOT NULL,
                agent TEXT NOT NULL,
                account TEXT NOT NULL,
                folder TEXT NOT NULL,
                name TEXT,
                error TEXT,
                ts TEXT NOT NULL
            )`);
            db.run("CREATE INDEX agent_starts_item ON agent_starts (item, id)");
        },
    },
    {
        id: "2027-01-work-held-banners-claim",
        description: "notify: a held banner is claimed while it is told, and leaves only once the inbox has it",
        apply(db) {
            db.run("ALTER TABLE held_banners ADD COLUMN claimed_ts TEXT");
        },
    },
    {
        id: "2027-01-work-agent-starts-launched",
        description: "agents: a start whose launcher never ran is told from one that may have made a session",
        apply(db) {
            db.run("ALTER TABLE agent_starts ADD COLUMN launched INTEGER NOT NULL DEFAULT 1");
        },
    },
    {
        id: "2027-01-work-judge",
        description: "intake: how often a model read for an integration on a day",
        apply(db) {
            db.run("ALTER TABLE intake_state ADD COLUMN judge_day TEXT");
            db.run("ALTER TABLE intake_state ADD COLUMN judge_calls INTEGER NOT NULL DEFAULT 0");
        },
    },
    {
        id: "2027-01-work-intake-bound",
        description: "intake: which chat each name that the owner gave stands for",
        apply(db) {
            db.run("ALTER TABLE intake_state ADD COLUMN bound TEXT");
        },
    },
    {
        id: "2027-01-work-intake-stops",
        description: "intake: from when to when an integration stood still, and why",
        apply(db) {
            // Run state of this Mac, like intake_state: not journaled.
            db.run(`CREATE TABLE intake_stops (
                id INTEGER PRIMARY KEY,
                integration TEXT NOT NULL,
                from_ts TEXT NOT NULL,
                to_ts TEXT,
                outcome TEXT NOT NULL,
                problem TEXT,
                fix_command TEXT,
                fix_sentence TEXT
            )`);
            db.run("CREATE UNIQUE INDEX intake_stops_open ON intake_stops (integration) WHERE to_ts IS NULL");
            db.run("CREATE INDEX intake_stops_from ON intake_stops (from_ts)");
        },
    },
];
