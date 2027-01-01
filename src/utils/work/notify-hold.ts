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
/** A claim this old belongs to a process that died before it told, so the next pass takes the rows. */
const CLAIM_MS = 5 * 60_000;
/** More titles than this end with a number. */
const TITLES = 5;

export function sourceOf({ fields: { origin } }: Pick<Item, "fields">): Pick<NotifyLine, "source"> {
    return origin?.link ? { source: { label: origin.label, link: origin.link } } : {};
}

export function holdBanner(db: Database, item: Pick<Item, "id">, now = new Date()): void {
    db.run("INSERT OR REPLACE INTO held_banners (item, looked_ts) VALUES (?, ?)", [item.id, now.toISOString()]);
}

/**
 * After the call: one banner for all that waited. The rows are claimed first, so two runs never tell them twice, and
 * they leave only once the inbox has the banner, so a failed tell is tried again.
 */
export async function tellHeld({ db, inbox, inCall }: NotifyDeps, now = new Date()): Promise<number> {
    const looks = db.run(
        "UPDATE held_banners SET looked_ts = ?1 WHERE NOT EXISTS (SELECT 1 FROM held_banners WHERE looked_ts > ?2)",
        [now.toISOString(), new Date(now.getTime() - LOOK_EVERY_MS).toISOString()]
    );

    if (looks.changes === 0 || (await inCall?.()) === true) {
        return 0;
    }

    const claim = now.toISOString();
    const held = db
        .query<{ item: string }, [string, string]>(
            "UPDATE held_banners SET claimed_ts = ?1 WHERE claimed_ts IS NULL OR claimed_ts <= ?2 RETURNING item"
        )
        .all(claim, new Date(now.getTime() - CLAIM_MS).toISOString())
        .flatMap(({ item }) => selectItem(db, item) ?? []);
    // A row that was held again while this ran has no claim any more, so neither statement touches it.
    const told = () => db.run("DELETE FROM held_banners WHERE claimed_ts = ?", [claim]);
    const [first] = held;

    if (first === undefined) {
        told();
        return 0;
    }

    const alone = held.length === 1;
    const rest = held.length - TITLES;
    const lines = held.slice(0, TITLES).map(({ id, title }) => `- ${title} (${id})`);
    const banner: NotifyLine = {
        item: first.id,
        project: first.project,
        type: first.type,
        action: alone ? "held" : "held-many",
        level: "banner",
        title: alone ? `${first.type} ${first.id} came during your call` : `${held.length} items came during your call`,
        text: alone ? first.title : [...lines, ...(rest > 0 ? [`and ${rest} more`] : [])].join("\n"),
        ...(alone ? sourceOf(first) : {}),
        sessionId: null,
    };

    try {
        await inbox(banner);
    } catch (error) {
        db.run("UPDATE held_banners SET claimed_ts = NULL WHERE claimed_ts = ?", [claim]);
        throw error;
    }

    told();
    return held.length;
}
