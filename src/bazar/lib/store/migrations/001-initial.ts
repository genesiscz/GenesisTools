import type { Migration } from "@genesiscz/utils/database/migrations";

/**
 * Design 4.1 with the grafts: events.class_at_event (G1), events.dedupe so one listing can take several
 * verdict-time reclassified events against the same run, cursors by last event id (G4). events.kind has no CHECK,
 * so delisted (G5) and later kinds need no migration: the closed list is EVENT_KINDS in TypeScript.
 */
const SQL = `
CREATE TABLE runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    trigger TEXT NOT NULL,
    tool_version TEXT NOT NULL,
    snapshot_path TEXT,
    profile TEXT NOT NULL DEFAULT ''
);
CREATE TABLE queries (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    query_key TEXT NOT NULL,
    query_json TEXT NOT NULL,
    seeded_run_id INTEGER REFERENCES runs(id),
    UNIQUE (source, query_key)
);
CREATE TABLE reads (
    run_id INTEGER NOT NULL REFERENCES runs(id),
    query_id INTEGER NOT NULL REFERENCES queries(id),
    source TEXT NOT NULL,
    route TEXT NOT NULL,
    depth TEXT NOT NULL CHECK (depth IN ('head', 'full')),
    status TEXT NOT NULL,
    complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
    total_reported INTEGER,
    rows_seen INTEGER NOT NULL,
    requests INTEGER NOT NULL,
    skipped_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    PRIMARY KEY (run_id, query_id),
    CHECK (complete = 0 OR (status = 'ok' AND depth = 'full'))
);
CREATE INDEX reads_source ON reads (source, run_id);
CREATE TABLE listings (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    description_complete INTEGER NOT NULL DEFAULT 0,
    price_kind TEXT NOT NULL,
    price_czk INTEGER,
    availability TEXT NOT NULL,
    condition TEXT NOT NULL,
    topped INTEGER NOT NULL DEFAULT 0,
    locality TEXT,
    zip TEXT,
    image_url TEXT,
    seller_key TEXT,
    seller_kind TEXT NOT NULL DEFAULT 'unknown',
    posted_at TEXT,
    bumped_at TEXT,
    attributes_json TEXT NOT NULL DEFAULT '{}',
    content_hash TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'missing', 'gone')),
    seeded INTEGER NOT NULL DEFAULT 0,
    first_seen_run INTEGER NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_run INTEGER NOT NULL,
    last_seen_at TEXT NOT NULL,
    missing_since_run INTEGER,
    absent_reads INTEGER NOT NULL DEFAULT 0,
    last_probed_at TEXT,
    gone_at TEXT,
    gone_reason TEXT,
    repost_of INTEGER REFERENCES listings(id) ON DELETE SET NULL,
    UNIQUE (source, source_id)
);
CREATE INDEX listings_state ON listings (source, state);
CREATE INDEX listings_seller ON listings (seller_key);
CREATE TABLE listing_queries (
    listing_id INTEGER NOT NULL REFERENCES listings(id),
    query_id INTEGER NOT NULL REFERENCES queries(id),
    last_seen_run INTEGER NOT NULL,
    PRIMARY KEY (listing_id, query_id)
);
CREATE INDEX listing_queries_query ON listing_queries (query_id);
CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES runs(id),
    at TEXT NOT NULL,
    listing_id INTEGER NOT NULL REFERENCES listings(id),
    kind TEXT NOT NULL,
    profile TEXT NOT NULL DEFAULT '',
    old_json TEXT,
    new_json TEXT,
    class_at_event TEXT,
    dedupe TEXT NOT NULL DEFAULT '',
    UNIQUE (run_id, listing_id, kind, profile, dedupe)
);
CREATE INDEX events_run ON events (run_id, id);
CREATE INDEX events_listing ON events (listing_id, id);
CREATE TABLE classifications (
    listing_id INTEGER NOT NULL REFERENCES listings(id),
    profile TEXT NOT NULL,
    ladder_version INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    class TEXT NOT NULL,
    likely TEXT,
    confidence REAL NOT NULL,
    rule_id TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    flags_json TEXT NOT NULL,
    classified_at TEXT NOT NULL,
    PRIMARY KEY (listing_id, profile)
);
CREATE TABLE verdicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_id INTEGER NOT NULL REFERENCES listings(id),
    profile TEXT NOT NULL,
    class TEXT NOT NULL,
    flags_json TEXT NOT NULL DEFAULT '[]',
    note TEXT,
    author TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    price_czk_at INTEGER,
    at TEXT NOT NULL
);
CREATE INDEX verdicts_listing ON verdicts (listing_id, profile, id);
CREATE VIEW listing_class AS
SELECT c.listing_id, c.profile, COALESCE(v.class, c.class) AS class,
       CASE WHEN v.id IS NULL THEN 'ladder' ELSE 'verdict' END AS decided_by,
       CASE WHEN v.id IS NULL THEN c.confidence ELSE 1.0 END AS confidence,
       c.class AS ladder_class, c.likely, c.rule_id, c.evidence_json, c.flags_json, c.input_hash, c.ladder_version,
       v.id AS verdict_id, v.flags_json AS verdict_flags_json, v.note, v.author,
       EXISTS (SELECT 1 FROM verdicts sv WHERE sv.listing_id = c.listing_id AND sv.profile = c.profile
               AND sv.input_hash != c.input_hash) AND v.id IS NULL AS verdict_stale
FROM classifications c
LEFT JOIN verdicts v ON v.id = (
    SELECT id FROM verdicts WHERE listing_id = c.listing_id AND profile = c.profile AND input_hash = c.input_hash
    ORDER BY id DESC LIMIT 1);
CREATE TABLE cursors (
    name TEXT PRIMARY KEY,
    last_event_id INTEGER NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe_key TEXT NOT NULL UNIQUE,
    profile TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    listing_id INTEGER REFERENCES listings(id),
    event_id INTEGER REFERENCES events(id),
    seller_key TEXT,
    root_key TEXT,
    price_czk INTEGER,
    title TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    open_url TEXT,
    time_sensitive INTEGER NOT NULL DEFAULT 0,
    reserved_at TEXT NOT NULL,
    sent_at TEXT,
    delivered INTEGER,
    channels_json TEXT,
    attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notifications_reserved ON notifications (reserved_at);
CREATE TABLE source_state (
    source TEXT PRIMARY KEY,
    next_allowed_at TEXT,
    cooldown_until TEXT,
    cooldown_reason TEXT,
    failing_since_run INTEGER,
    health_notified_at TEXT
);
`;

export const migration001: Migration = {
    id: "001-initial",
    description: "bazar: runs, queries, reads, listings, events, classifications, verdicts, cursors, notifications",
    apply(db) {
        db.exec(SQL);
    },
};
