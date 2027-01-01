import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { JudgeLine, JudgeLines } from "@genesiscz/utils/work/integrations/judge";
import { aiSchema, type IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import type { RunTally } from "@genesiscz/utils/work/integrations/types";
import type { ChatReader } from "../chats";
import { imessageIntegration } from "./index";
import { openImessage } from "./reader";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const EVA = "+420111000111";
const PETR = "+420222000222";
const SECOND_PETR = "+420333000333";
const day = (n: number, minute = 0) => Date.UTC(2026, 11, n, 9, minute);
const apple = (ms: number) => (ms / 1000 - 978_307_200) * 1_000_000_000;
const CONTACTS: Record<string, string> = { [EVA]: "Eva Invented", [PETR]: "Petr", [SECOND_PETR]: "Petr" };

interface Said {
    guid: string;
    chat: string;
    text: string;
    time: number;
    mine?: boolean;
    /** Deleted in Messages: the row stays and no chat holds it. */
    deleted?: boolean;
    retracted?: boolean;
    reaction?: boolean;
}

let path: string;
let asked: JudgeLine[][];
let selected: (string | null)[];

function store(said: Said[], file = path): void {
    const db = new Database(file, { create: true });
    db.run(`CREATE TABLE IF NOT EXISTS message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT,
        attributedBody BLOB, handle_id INTEGER, date INTEGER, is_from_me INTEGER, associated_message_type INTEGER,
        item_type INTEGER, date_retracted INTEGER)`);
    db.run(`CREATE TABLE IF NOT EXISTS chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT UNIQUE, display_name TEXT,
        style INTEGER)`);
    db.run("CREATE TABLE IF NOT EXISTS handle (ROWID INTEGER PRIMARY KEY, id TEXT UNIQUE)");
    db.run("CREATE TABLE IF NOT EXISTS chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER)");
    db.run("CREATE TABLE IF NOT EXISTS chat_handle_join (chat_id INTEGER, handle_id INTEGER)");

    for (const { guid, chat, text, time, mine = false, deleted, retracted, reaction } of said) {
        db.run("INSERT OR IGNORE INTO handle (id) VALUES (?)", [chat]);
        db.run("INSERT OR IGNORE INTO chat (chat_identifier, display_name, style) VALUES (?, '', 45)", [chat]);
        const chatId = db
            .query<{ id: number }, [string]>("SELECT ROWID AS id FROM chat WHERE chat_identifier = ?")
            .get(chat);
        const handle = db.query<{ id: number }, [string]>("SELECT ROWID AS id FROM handle WHERE id = ?").get(chat);
        db.run(
            "INSERT INTO chat_handle_join SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM chat_handle_join WHERE chat_id = ?)",
            [chatId?.id ?? 0, handle?.id ?? 0, chatId?.id ?? 0]
        );
        const row = db.run(
            `INSERT INTO message (guid, text, handle_id, date, is_from_me, associated_message_type, item_type, date_retracted)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
            [guid, text, handle?.id ?? 0, apple(time), mine ? 1 : 0, reaction ? 2000 : 0, retracted ? 1 : 0]
        );

        if (!deleted) {
            const joined = [chatId?.id ?? 0, Number(row.lastInsertRowid), apple(time)];
            db.run("INSERT INTO chat_message_join VALUES (?, ?, ?)", joined);
        }
    }

    db.close();
}

const open = async () => {
    const reader = openImessage({
        now: NOW,
        path,
        names: () => ({ of: (handle) => CONTACTS[handle] ?? handle, close: () => {} }),
    });
    const spied: ChatReader = {
        ...reader,
        lines(ask) {
            const lines = reader.lines(ask);
            selected.push(...lines.map(({ text }) => text));
            return lines;
        },
    };
    return spied;
};

const judge: JudgeLines = async (lines) => {
    asked.push([...lines]);
    return {
        ok: true,
        verdicts: lines.map(({ text }) => ({
            mine: text.includes("please"),
            title: "Do the thing",
            due: null,
            urgent: false,
            reply: false,
            waits: false,
        })),
    };
};

const config = (scopes: string[]): IntegrationConfig => {
    const from = "2026-12-17";
    const places = Object.fromEntries(scopes.map((scope) => [scope, { project: "Shop", from }]));
    const ai = aiSchema.parse({});
    return { enabled: true, project: "Home", from, scopes: places, settings: {}, ai, approvals: {} };
};

async function page(
    setup: IntegrationConfig,
    { cursor = null as unknown, model = judge as JudgeLines | "not-asked" | null, limit = 25 } = {}
) {
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const { reads } = imessageIntegration(open);
    const got = await reads?.page(
        {
            config: setup,
            cursor,
            since: null,
            limit,
            looking: false,
            signal: AbortSignal.timeout(5000),
            tally,
            outcomes: new Map(),
            ...(model ? { judge: model } : {}),
        },
        () => true
    );

    if (got?.kind !== "page") {
        throw new Error(`blocked: ${got?.reason}`);
    }

    return { ...got, tally };
}

beforeEach(() => {
    path = join(makeTempDir("imessage-source"), "chat.db");
    asked = [];
    selected = [];
    store([
        { guid: "old", chat: EVA, text: "hello", time: day(16) },
        { guid: "ask", chat: EVA, text: "bring the keys, please", time: day(18, 1) },
        { guid: "own", chat: EVA, text: "I will, please remind me", time: day(18, 2), mine: true },
        { guid: "gone", chat: EVA, text: "deleted, please", time: day(18, 3), deleted: true },
        { guid: "unsent", chat: EVA, text: "unsent, please", time: day(18, 4), retracted: true },
        { guid: "heart", chat: EVA, text: "Liked a message, please", time: day(18, 5), reaction: true },
        { guid: "picture", chat: EVA, text: "\uFFFC", time: day(18, 6) },
        { guid: "other", chat: PETR, text: "secret words, please", time: day(18, 7) },
        { guid: "other2", chat: SECOND_PETR, text: "more secret words", time: day(18, 8) },
    ]);
});

describe("a named chat", () => {
    test("files what is asked and promised, with no word of the message, and opens no other chat", async () => {
        const { entries, tally } = await page(config(["Eva Invented"]));

        expect(asked.flat().map(({ text }) => text)).toEqual([
            "Eva Invented to the owner: bring the keys, please",
            "the owner to Eva Invented: I will, please remind me",
        ]);
        expect(SafeJSON.stringify([asked, selected])).not.toContain("secret");
        expect(entries.map(({ origin }) => origin)).toMatchObject([
            { key: "imessage:ask", quote: null, link: null, who: { name: "Eva Invented", self: false } },
            { key: "imessage:own", quote: null, who: { name: "me", self: true } },
        ]);
        expect([...tally.unnamed].filter((name) => name.startsWith("Petr"))).toHaveLength(2);
    });

    test("takes the title of the model in its own words, and not one that repeats the message", async () => {
        const titled =
            (titles: string[]): JudgeLines =>
            async (lines) => ({
                ok: true,
                verdicts: lines.map((_, index) => ({
                    mine: true,
                    title: titles[index] ?? null,
                    due: null,
                    urgent: false,
                    reply: false,
                    waits: false,
                })),
            });
        const titlesOf = async (...titles: string[]) =>
            (await page(config(["Eva Invented"]), { model: titled(titles) })).entries.map(({ title }) => title);

        expect(await titlesOf("Take Eva what opens the door", "Do what you promised Eva")).toEqual([
            "Take Eva what opens the door",
            "Do what you promised Eva",
        ]);
        // The second one repeats the line before it.
        expect(await titlesOf("Bring the keys, please", "Now bring the keys please to Eva")).toEqual([
            "Message in Eva Invented",
            "Message in Eva Invented",
        ]);
    });

    test("two chats with one name are two names, so a yes for one never opens the other", async () => {
        const first = await page(config([]));
        const names = [...first.tally.unnamed].filter((name) => name.startsWith("Petr ("));

        expect(new Set(names).size).toBe(2);
        await page(config(["Petr"]));
        expect(asked).toEqual([]);
        await page(config([names[0] ?? ""]));
        expect(asked.flat()).toHaveLength(1);
    });

    test("with no model, and in a look, no text is selected; with no model the position stays", async () => {
        const none = await page(config(["Eva Invented"]), { model: null });

        expect(none.tally.counts["no-reader"]).toBe(3);
        expect(none.cursor).toBeNull();
        expect(none.more).toBe(false);

        const look = await page(config(["Eva Invented"]), { model: "not-asked" });

        expect(look.tally.counts["no-judge"]).toBe(3);
        expect(selected).toEqual([null, null, null, null, null, null]);
        expect(none.entries).toEqual([]);
        expect(look.entries).toEqual([]);
    });

    test("goes on by the row, and a Mac with another database is read from the first day again", async () => {
        const setup = config(["Eva Invented"]);
        const first = await page(setup);

        await page(setup, { cursor: first.cursor });
        expect(asked).toHaveLength(1);

        // The other database has more rows, so the number alone would skip its first ones.
        path = join(makeTempDir("imessage-restored"), "chat.db");
        store(
            Array.from({ length: 12 }, (_, n) => ({
                guid: `restored-${n}`,
                chat: EVA,
                text: `restored ${n}, please`,
                time: day(20, n),
            }))
        );
        const again = await page(setup, { cursor: first.cursor });

        expect(again.entries).toHaveLength(12);
    });

    test("small pages lose nothing", async () => {
        const setup = config(["Eva Invented"]);
        let cursor: unknown = null;
        const keys: string[] = [];

        for (let more = true; more; ) {
            const got = await page(setup, { cursor, limit: 1 });
            keys.push(...got.entries.map(({ origin }) => origin.key));
            cursor = got.cursor;
            more = got.more;
        }

        expect(keys.sort()).toEqual(["imessage:ask", "imessage:own"]);
    });
});

test("no grant is said with the fix, and never as nothing new", async () => {
    const { reads } = imessageIntegration(async () => openImessage({ path: join(path, "not-there") }));
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const got = await reads?.page(
        {
            config: config(["x"]),
            cursor: null,
            since: null,
            limit: 5,
            looking: false,
            signal: AbortSignal.timeout(1000),
            tally,
            outcomes: new Map(),
        },
        () => true
    );

    expect(got).toMatchObject({ kind: "blocked", code: "grant-missing" });
});
