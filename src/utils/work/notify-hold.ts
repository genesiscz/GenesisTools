/**
 * A banner that comes while a call runs waits: its line goes into the inbox at once, without a sound, and one banner
 * names what waited when the call is over.
 */
import type { Database } from "bun:sqlite";
import type { Item } from "./model/item";
import type { NotifyDeps, NotifyLine } from "./notify";
import { selectItem } from "./store/rows";

/** Each write of the store asks whether something waits, and a look at the microphones is not free. */
const LOOK_EVERY_MS = 60_000;
/** More titles than this end with a number. */
const TITLES = 5;

export function sourceOf({ fields: { origin } }: Pick<Item, "fields">): Pick<NotifyLine, "source"> {
    return origin?.link ? { source: { label: origin.label, link: origin.link } } : {};
}

export function holdBanner(db: Database, item: Pick<Item, "id">, now = new Date()): void {
    db.run("INSERT OR REPLACE INTO held_banners (item, looked_ts) VALUES (?, ?)", [item.id, now.toISOString()]);
}

/** After the call: one banner for all that waited. The rows go before the banner, so two runs never tell it twice. */
export async function tellHeld({ db, inbox, inCall }: NotifyDeps, now = new Date()): Promise<number> {
    const looks = db.run(
        "UPDATE held_banners SET looked_ts = ?1 WHERE NOT EXISTS (SELECT 1 FROM held_banners WHERE looked_ts > ?2)",
        [now.toISOString(), new Date(now.getTime() - LOOK_EVERY_MS).toISOString()]
    );

    if (looks.changes === 0 || (await inCall?.()) === true) {
        return 0;
    }

    const held = db
        .query<{ item: string }, []>("DELETE FROM held_banners RETURNING item")
        .all()
        .flatMap(({ item }) => selectItem(db, item) ?? []);
    const [first] = held;

    if (first === undefined) {
        return 0;
    }

    const alone = held.length === 1;
    const rest = held.length - TITLES;
    const lines = held.slice(0, TITLES).map(({ id, title }) => `- ${title} (${id})`);
    await inbox({
        item: first.id,
        project: first.project,
        type: first.type,
        action: alone ? "held" : "held-many",
        level: "banner",
        title: alone ? `${first.type} ${first.id} came during your call` : `${held.length} items came during your call`,
        text: alone ? first.title : [...lines, ...(rest > 0 ? [`and ${rest} more`] : [])].join("\n"),
        ...(alone ? sourceOf(first) : {}),
        sessionId: null,
    });
    return held.length;
}
