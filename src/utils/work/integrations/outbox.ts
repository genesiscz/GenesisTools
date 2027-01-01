/**
 * What goes out of this Mac for an item: one door, and one row of `outbox` for each text, before anything is sent. The
 * id of a row is a hash of what goes out, so the same text on the same item goes out once.
 */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { ItemId } from "../model/item";
import { OUTBOX_REQUEST } from "./outbox-request";
import type { IntegrationConfig, OutboxRow, OutboxState } from "./shapes";
import type { AnyOutsideAction, Approved } from "./types";

/** An answer after this many days is about something old, so the question is taken back. */
export const ASK_DAYS = 7;

export interface OutboxAsk {
    /** The request of the person area. */
    id: string;
    title: string;
    /** The exact text that goes out, and where. */
    text: string;
}

/** The owner, asked in a window of his. */
export interface OutboxPerson {
    ask(request: OutboxAsk): Promise<void>;
    /** waits: no answer yet. closed: marked as handled in a list, or withdrawn, which allows nothing. */
    answer(request: OutboxAsk): Promise<"yes" | "no" | "waits" | "closed">;
    takeBack(id: string): Promise<void>;
}

export interface OutboxDeps {
    db: Database;
    action(integration: string, action: string): AnyOutsideAction | undefined;
    /** The owner's section of the integration; null when it is not set up or does not parse. */
    config(integration: string): IntegrationConfig | null;
    /** null: a sandbox home. It reaches neither the owner nor anybody outside. */
    person: OutboxPerson | null;
    now(): Date;
    signal: AbortSignal;
}

interface Row {
    id: string;
    integration: string;
    action: string;
    item: string;
    place: string;
    payload: string | null;
    state: OutboxState;
    asks: number;
    note: string | null;
    ts: string;
}

export type OutboxRefusal = "no-such-action" | "bad-payload" | "off" | "action-off" | "sandbox";
export interface Refused {
    refused: OutboxRefusal;
    why?: string;
}

export interface OutboxCall {
    integration: string;
    action: string;
    payload: unknown;
    item: ItemId;
    place: string;
    /** He wrote it himself on a surface of his, so his send is the yes. */
    byOwner: boolean;
}

interface Checked {
    action: AnyOutsideAction;
    payload: unknown;
    /** What goes out, word for word. */
    text: string;
    /** The owner is asked first. */
    asks: boolean;
}

const approve = <A>(payload: A): Approved<A> => payload as Approved<A>;
const shown = ({ payload: _payload, asks: _asks, ...row }: Row): OutboxRow => row;
const rowOf = (db: Database, id: string) => db.query<Row, [string]>("SELECT * FROM outbox WHERE id = ?").get(id);

/**
 * From one state to the next, in one statement: of two runs at the same moment, one gets true. The text goes with the
 * send. `asks` names the question that the caller looked at: a row that was asked again since then does not move.
 */
function move(
    deps: OutboxDeps,
    id: string,
    from: OutboxState,
    to: OutboxState,
    note: string | null,
    asks: number | null = null
): boolean {
    return (
        deps.db.run(
            `UPDATE outbox SET state = ?1, note = ?2, ts = ?3, payload = CASE WHEN ?1 = 'asked' THEN payload END
             WHERE id = ?4 AND state = ?5 AND (?6 IS NULL OR asks = ?6)`,
            [to, note, deps.now().toISOString(), id, from, asks]
        ).changes > 0
    );
}

function levelOf(config: IntegrationConfig | null, action: string): "allow" | "ask" | "action-off" | "off" {
    if (config?.enabled !== true) {
        return "off";
    }

    const level = config.approvals[action] ?? "ask";
    return level === "off" ? "action-off" : level;
}

function askOf(row: Row, action: AnyOutsideAction, payload: unknown): OutboxAsk {
    return {
        id: `${OUTBOX_REQUEST}${row.id}:${row.asks}`,
        title: `${action.title} ${row.place}?`.slice(0, 200),
        text: action.describe(payload),
    };
}

const payloadOf = (row: Row, action: AnyOutsideAction) =>
    action.payload.safeParse(SafeJSON.parse(row.payload ?? "null", { strict: true }));

/** Whether it may go out at all, with nothing written: what a dry run answers too. */
export function checkOut(deps: OutboxDeps, call: OutboxCall): Checked | Refused {
    const action = deps.action(call.integration, call.action);

    if (action === undefined) {
        return { refused: "no-such-action" };
    }

    const parsed = action.payload.safeParse(call.payload);

    if (!parsed.success) {
        return { refused: "bad-payload", why: parsed.error.issues.map(({ message }) => message).join("; ") };
    }

    const level = levelOf(deps.config(call.integration), call.action);

    if (level === "off" || level === "action-off") {
        return { refused: level };
    }

    if (deps.person === null) {
        return { refused: "sandbox" };
    }

    const asks = level === "ask" && !call.byOwner;

    return { action, payload: parsed.data, text: action.describe(parsed.data), asks };
}

/** Sends one text, or asks the owner first. */
export async function sendOut(deps: OutboxDeps, call: OutboxCall): Promise<{ row: OutboxRow } | Refused> {
    const { db } = deps;
    const checked = checkOut(deps, call);

    if ("refused" in checked) {
        return checked;
    }

    const payload = SafeJSON.stringify(checked.payload, { strict: true });
    const what = [call.integration, call.action, call.item, payload].join("\n");
    const id = new Bun.CryptoHasher("sha256").update(what).digest("hex").slice(0, 24);
    db.run(
        `INSERT INTO outbox (id, integration, action, item, place, payload, state, asks, ts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'asked', 1, ?7)
         ON CONFLICT (id) DO UPDATE SET state = 'asked', payload = excluded.payload, ts = excluded.ts, note = NULL,
             asks = asks + 1
         WHERE state IN ('failed', 'lapsed') OR (state = 'declined' AND ?8)`,
        // What he refused from an agent he can still send himself, with the same words.
        [id, call.integration, call.action, call.item, call.place, payload, deps.now().toISOString(), call.byOwner]
    );
    const row = rowOf(db, id);

    if (row === null) {
        throw new Error("the outbox lost a row");
    }

    if (row.state === "asked" && checked.asks) {
        await deps.person?.ask(askOf(row, checked.action, checked.payload));
    }

    return { row: await settle(deps, id, call.byOwner) };
}

/** The intake pass calls it, and the window right after a yes: each text with an answer is sent or closed, once. */
export async function runOutbox(deps: OutboxDeps): Promise<OutboxRow[]> {
    if (deps.person === null) {
        return [];
    }

    // Every one: a row that still waits stays where it is, so a limit would hide the ones behind it for good.
    const asked = deps.db
        .query<{ id: string }, []>("SELECT id FROM outbox WHERE state = 'asked' ORDER BY ts, id")
        .all();
    const moved: OutboxRow[] = [];

    for (const { id } of asked) {
        try {
            const row = await settle(deps, id, false);

            if (row.state !== "asked") {
                moved.push(row);
            }
        } catch (error) {
            logger.warn({ error, id }, "work outbox: a row could not be looked at; the ones after it go on");
        }
    }

    return moved;
}

async function settle(deps: OutboxDeps, id: string, byOwner: boolean): Promise<OutboxRow> {
    const { db } = deps;
    const now = () => {
        const row = rowOf(db, id);

        if (row === null) {
            throw new Error("the outbox lost a row");
        }

        return row;
    };
    const row = now();
    const action = deps.action(row.integration, row.action);

    if (row.state !== "asked" || action === undefined) {
        return shown(row);
    }

    // A late answer belongs to the question that was read here, not to a later one about the same text.
    const leaveAsked = (to: OutboxState, note: string | null) => move(deps, id, "asked", to, note, row.asks);

    const saved = payloadOf(row, action);

    if (!saved.success) {
        leaveAsked("lapsed", "an older version saved this text, and this one cannot read it");
        return shown(now());
    }

    const payload = saved.data;
    const request = askOf(row, action, payload);

    if (deps.now().getTime() - new Date(row.ts).getTime() > ASK_DAYS * 86_400_000) {
        leaveAsked("lapsed", `no answer in ${ASK_DAYS} days`);
        await withdraw(deps, request.id);
        return shown(now());
    }

    // Nobody is looked up for an answer while it cannot go out anyway.
    const before = levelOf(deps.config(row.integration), row.action);

    if (before === "off" || before === "action-off") {
        return shown(row);
    }

    // His answer to this text comes before the level: "allow", set later, is no yes to a text that he refused.
    const said = byOwner ? "yes" : ((await deps.person?.answer(request)) ?? "waits");
    // Read after the wait: what was turned off or narrowed meanwhile sends nothing.
    const config = deps.config(row.integration);
    const level = levelOf(config, row.action);
    const answer = said === "waits" && level === "allow" ? "yes" : said;

    if (answer === "waits") {
        return shown(row);
    }

    if (answer !== "yes") {
        const [to, note] =
            answer === "no"
                ? (["declined", null] as const)
                : (["lapsed", "the question was closed without a yes"] as const);
        leaveAsked(to, note);
        return shown(now());
    }

    if (config === null || level === "off" || level === "action-off") {
        const why = level === "action-off" ? "this action is turned off" : "the integration is off";
        // The time of the question stays, so its age limit still counts from when he was asked.
        db.run("UPDATE outbox SET note = ? WHERE id = ? AND state = 'asked' AND asks = ?", [
            `not sent: ${why}`,
            id,
            row.asks,
        ]);
        return shown(now());
    }

    // From here on nobody may send it again: a crash or a lost answer leaves it in "sending", for a person to look at.
    if (!leaveAsked("sending", null)) {
        return shown(now());
    }

    if (byOwner || said === "waits") {
        // An agent asked for this same text before, and nothing is left to ask. Only after the row left "asked": a pass
        // that reads a withdrawn question on an "asked" row lapses the row, and then nothing would be sent.
        await withdraw(deps, request.id);
    }

    try {
        const result = await action.run(approve(payload), { settings: config.settings, signal: deps.signal });
        move(deps, id, "sending", result.ok ? "sent" : "failed", result.ok ? result.ref : result.error);
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        db.run("UPDATE outbox SET note = ? WHERE id = ? AND state = 'sending'", [why.slice(0, 500), id]);
    }

    return shown(now());
}

/** The question of a row whose state already says what happened: a withdraw that fails changes nothing of that. */
async function withdraw(deps: OutboxDeps, request: string): Promise<void> {
    try {
        await deps.person?.takeBack(request);
    } catch (error) {
        logger.warn({ error, request }, "the question of an outbox row stays open; it allows nothing any more");
    }
}

/** The newest first. */
export function outboxRows(
    db: Database,
    { item, state, limit = 50 }: { item?: ItemId; state?: OutboxState; limit?: number } = {}
): OutboxRow[] {
    return db
        .query<Row, [string | null, string | null, number]>(
            "SELECT * FROM outbox WHERE (?1 IS NULL OR item = ?1) AND (?2 IS NULL OR state = ?2) ORDER BY ts DESC, id LIMIT ?3"
        )
        .all(item ?? null, state ?? null, limit)
        .map(shown);
}
