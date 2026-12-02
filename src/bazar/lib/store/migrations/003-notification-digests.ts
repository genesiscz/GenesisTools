import type { Migration } from "@genesiscz/utils/database/migrations";

/**
 * notifications.digest_id ties a digest item to the summary row that carried it, so the item takes its delivery from
 * the summary instead of a made-up "digest" channel. The (profile, root_key) index serves the price-drop baseline.
 */
const SQL = `
ALTER TABLE notifications ADD COLUMN digest_id INTEGER REFERENCES notifications(id);
CREATE INDEX notifications_digest ON notifications (digest_id);
CREATE INDEX notifications_root ON notifications (profile, root_key);
`;

export const migration003: Migration = {
    id: "003-notification-digests",
    description: "bazar: digest membership of notifications, price baseline index",
    apply(db) {
        db.exec(SQL);
    },
};
