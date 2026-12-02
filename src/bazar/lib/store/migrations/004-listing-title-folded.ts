import { foldText } from "@app/bazar/lib/store/listings";
import type { Migration } from "@genesiscz/utils/database/migrations";

/**
 * listings.title_folded holds foldText(title), so repost matching selects the seller's newest gone listing with the
 * same folded title through an index and LIMIT 1, instead of folding every gone title of the seller in code.
 */
export const migration004: Migration = {
    id: "004-listing-title-folded",
    description: "bazar: folded listing title for indexed repost matching",
    apply(db) {
        db.exec("ALTER TABLE listings ADD COLUMN title_folded TEXT");
        const update = db.prepare("UPDATE listings SET title_folded = ? WHERE id = ?");

        for (const row of db.query<{ id: number; title: string }, []>("SELECT id, title FROM listings").iterate()) {
            update.run(foldText(row.title), row.id);
        }

        db.exec("CREATE INDEX listings_repost ON listings (source, seller_key, title_folded, gone_at)");
    },
};
