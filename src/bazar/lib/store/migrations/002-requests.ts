import type { Migration } from "@genesiscz/utils/database/migrations";

/** The index of the request log: one row per wire request (or pacing refusal); the full body is in `file`. */
const SQL = `
CREATE TABLE requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    run_id INTEGER,
    source TEXT NOT NULL,
    transport TEXT,
    sent INTEGER NOT NULL,
    url TEXT NOT NULL,
    status INTEGER,
    duration_ms INTEGER NOT NULL,
    error TEXT,
    response_bytes INTEGER NOT NULL,
    file TEXT NOT NULL
);
CREATE INDEX requests_at ON requests (at);
CREATE INDEX requests_run ON requests (run_id);
`;

export const migration002: Migration = {
    id: "002-requests",
    description: "bazar: index of the full request log",
    apply(db) {
        db.exec(SQL);
    },
};
