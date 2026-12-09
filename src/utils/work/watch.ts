import type { Database } from "bun:sqlite";
import type { Actor } from "./model/item";

/** The watcher id of the owner, on every surface. */
export const OWNER_WATCHER = "owner";

/** Who a watch belongs to: the owner on every surface (the web watches as the owner), else the session. */
export function watcherOf(actor: Actor): string {
    if (actor.kind === "owner") {
        return OWNER_WATCHER;
    }

    return actor.sessionId ?? actor.harness;
}

/** Start or stop watching an item; repeating either is a no-op. */
export function setWatch(db: Database, input: { item: string; who: string; on: boolean; now: string }): void {
    if (input.on) {
        db.run("INSERT OR IGNORE INTO watches (item, who, ts) VALUES (?, ?, ?)", [input.item, input.who, input.now]);
        return;
    }

    db.run("DELETE FROM watches WHERE item = ? AND who = ?", [input.item, input.who]);
}

export function isWatching(db: Database, item: string, who: string): boolean {
    return db.query("SELECT 1 FROM watches WHERE item = ? AND who = ?").get(item, who) !== null;
}

/** The items one watcher watches, the newest watch first. */
export function watchedItems(db: Database, who: string): string[] {
    return db
        .query<{ item: string }, [string]>("SELECT item FROM watches WHERE who = ? ORDER BY ts DESC, item")
        .all(who)
        .map((row) => row.item);
}
