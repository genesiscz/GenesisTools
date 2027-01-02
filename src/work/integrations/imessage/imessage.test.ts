import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { JudgeCall, JudgeLine, JudgeLines } from "@genesiscz/utils/work/integrations/judge";
import { intakeActor, runIntake } from "@genesiscz/utils/work/integrations/run";
import { aiSchema, type IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import { intakeStore } from "@genesiscz/utils/work/integrations/state";
import type { RunTally } from "@genesiscz/utils/work/integrations/types";
import { write } from "@genesiscz/utils/work/service";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { itemOfEntry } from "@genesiscz/utils/work/store/decide";
import { sqlView } from "@genesiscz/utils/work/store/view";
import type { ChatReader } from "../chats";
import { namedIds } from "../chats.testing";
import { imessageIntegration } from "./index";
import { openImessage } from "./reader";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const EVA = "+420111000111";
const PETR = "+420222000222";
const SECOND_PETR = "+420333000333";
const SECOND_EVA = "+420444000444";
const day = (n: number, minute = 0) => Date.UTC(2026, 11, n, 9, minute);
const apple = (ms: number) => (ms / 1000 - 978_307_200) * 1_000_000_000;
const CONTACTS: Record<string, string> = {
    [EVA]: "Eva Invented",
    [PETR]: "Petr",
    [SECOND_PETR]: "Petr",
    [SECOND_EVA]: "Eva Invented",
};

interface Said {
    guid: string;
    chat: string;
    text: string;
    time: number;
    /** Nanoseconds after `time`, which the database keeps and a line does not. */
    nanos?: number;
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

    for (const { guid, chat, text, time, nanos = 0, mine = false, deleted, retracted, reaction } of said) {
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
            [guid, text, handle?.id ?? 0, apple(time) + nanos, mine ? 1 : 0, reaction ? 2000 : 0, retracted ? 1 : 0]
        );

        if (!deleted) {
            const joined = [chatId?.id ?? 0, Number(row.lastInsertRowid), apple(time) + nanos];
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
    const messages = imessageIntegration(open);
    const got = await messages.reads?.page(
        {
            config: setup,
            cursor,
            since: null,
            limit,
            looking: false,
            signal: AbortSignal.timeout(5000),
            tally,
            outcomes: new Map(),
            bound: await namedIds(messages, setup.scopes),
            ...(model ? { judge: model } : {}),
        },
        () => true
    );

    if (got?.kind !== "page") {
        throw new Error(`blocked: ${got?.reason}`);
    }

    return { ...got, tally };
}

/** The whole engine over an in-memory work store, with a model that calls each "please" a task. */
function engine() {
    const db = openWorkDb(":memory:");
    const store = intakeStore(db);
    const integration = imessageIntegration(open);
    const ctx = {
        db,
        actor: intakeActor("imessage"),
        project: "Home",
        ports: {
            delivery: {
                place: async () => null,
                deliver: async () => ({ outcome: "unknown" as const, to: null, at: "" }),
            },
        },
        now: () => NOW.toISOString(),
    };
    const call: JudgeCall = async ({ lines }) => {
        asked.push([...lines]);
        const verdicts = lines.map(({ text }, index) => ({
            ref: `m${index}`,
            mine: text.includes("please"),
            title: "Do the thing",
            due: null,
            urgent: false,
            reply: false,
            waits: false,
        }));
        return { ok: true, reply: { lines: verdicts } };
    };
    const bound = () => store.peek("imessage").bound;
    /** What the door does when the owner names these chats. */
    const name = async (scopes: string[]) => {
        const held = new Map(Object.entries(bound()));
        const fresh = scopes.filter((scope) => !held.has(scope)).map((scope) => [scope, true]);
        store.bind("imessage", scopes, await namedIds(integration, Object.fromEntries(fresh), held));
    };
    const read = (scopes: string[]) =>
        runIntake(
            integration,
            {
                store,
                config: config(scopes),
                isLocal: () => true,
                holds: (entry) => itemOfEntry("imessage", entry, sqlView(db)) !== null,
                async takeIn(command) {
                    const reply = await write(ctx, command);

                    if (!reply.ok) {
                        throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
                    }

                    const made = store.made(reply.data.changes);
                    return { made, known: command.entries.length - made };
                },
                judge: call,
                notes: async () => "",
                owner: "run-1",
                now: () => NOW,
            },
            {
                since: null,
                force: true,
                dryRun: false,
                signal: AbortSignal.timeout(5000),
                pages: 10,
                rest: true,
                limit: 25,
            }
        );
    const run = async (scopes: string[]) => {
        await name(scopes);
        return read(scopes);
    };
    return { db, run, read, bound };
}

const sent = () => asked.flat().map(({ text }) => text);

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
        // It has no message at the saved row.
        const db = new Database(path);
        db.run("DELETE FROM message WHERE ROWID = ?", [(first.cursor as { row: number }).row]);
        db.close();
        const again = await page(setup, { cursor: first.cursor });

        expect(again.entries).toHaveLength(11);
    });

    // The price of a deleted message at the saved row: the model reads the lines again, within its limit of a day.
    test("a deleted message at the saved position reads from the first day again, and makes no second item", async () => {
        const { db, run } = engine();
        expect(await run(["Eva Invented"])).toMatchObject({ made: 2, known: 0 });
        store([{ guid: "later", chat: PETR, text: "not named", time: day(19) }]);
        const messages = new Database(path);
        messages.run("DELETE FROM message WHERE guid = 'other2'");
        messages.close();

        expect(await run(["Eva Invented"])).toMatchObject({ made: 0, known: 2 });
        expect(asked).toHaveLength(2);
        db.close();
    });

    test("a name stays with the chat that had it first, also when that chat is gone", async () => {
        const { db, run, bound } = engine();
        await run(["Eva Invented"]);
        expect(bound()).toEqual({ "Eva Invented": EVA });

        store([
            { guid: "namesake", chat: SECOND_EVA, text: "open the door, please", time: day(19) },
            { guid: "more", chat: EVA, text: "ring me, please", time: day(19, 1) },
        ]);
        expect(await run(["Eva Invented", "Nobody Invented"])).toMatchObject({ made: 1 });
        expect(sent()).not.toContain("Eva Invented to the owner: open the door, please");

        const messages = new Database(path);
        messages.run(
            "DELETE FROM chat_message_join WHERE chat_id = (SELECT ROWID FROM chat WHERE chat_identifier = ?)",
            [EVA]
        );
        messages.close();
        store([{ guid: "late", chat: SECOND_EVA, text: "bring the code, please", time: day(20) }]);
        const gone = await run(["Eva Invented"]);

        expect(gone).toMatchObject({ made: 0, counts: { "named-gone": 1 } });
        expect(sent().filter((text) => text.includes("bring the code"))).toEqual([]);
        const [marked] = gone.unnamed.filter((name) => name.startsWith("Eva Invented ("));
        expect(marked).toBeDefined();
        expect(bound()).toEqual({ "Eva Invented": EVA });

        expect(await run(["Eva Invented", marked ?? ""])).toMatchObject({ made: 2 });
        await run([marked ?? ""]);
        expect(bound()).toEqual({ [marked ?? ""]: SECOND_EVA });
        db.close();
    });

    test("a name that has no id opens no line, and it is read from the first day once he names it again", async () => {
        const { db, run, read, bound } = engine();
        await run(["Petr Invented"]);
        asked = [];
        selected = [];
        // The file was changed by hand, or an older build kept no id.
        expect(await read(["Petr Invented", "Eva Invented"])).toMatchObject({
            made: 0,
            problem: expect.stringContaining("until you name it again"),
            fix: { command: expect.stringContaining("--scopes") },
        });
        expect(sent().join()).not.toContain("Eva Invented");
        db.run("UPDATE intake_state SET bound = NULL");
        selected = [];
        expect(await read(["Eva Invented"])).toMatchObject({ outcome: "blocked", made: 0 });
        expect([bound(), selected]).toEqual([{}, []]);

        expect(await run(["Eva Invented"])).toMatchObject({ outcome: "ran", made: 2, problem: null });
        db.close();
    });

    test("the lines beside a message are told apart below a millisecond", () => {
        path = join(makeTempDir("imessage-close"), "chat.db");
        store(
            ["first", "anchor", "last"].map((guid, n) => ({
                guid,
                chat: EVA,
                text: guid,
                time: day(18),
                nanos: 100_000 + n * 300_000,
            }))
        );
        const reader = openImessage({ now: NOW, path, names: () => ({ of: (one) => one, close: () => {} }) });
        const lines = reader.lines({ chats: reader.chats(), row: 0, from: new Date(day(17)), limit: 9, opens: true });
        const anchor = lines.find(({ id }) => id === "anchor");

        expect(anchor).toBeDefined();

        if (anchor) {
            expect(reader.beside(anchor, "before", 3).map(({ id }) => id)).toEqual(["first"]);
            expect(reader.beside(anchor, "after", 3).map(({ id }) => id)).toEqual(["last"]);
        }

        reader.close();
    });

    test("a chat that was named is listed also when it is silent for months", () => {
        const reader = openImessage({
            now: new Date("2027-08-01T12:00:00.000Z"),
            path,
            names: () => ({ of: (one) => one, close: () => {} }),
        });

        expect(reader.chats()).toEqual([]);
        expect(reader.chats({ names: new Set(), ids: new Set([EVA]) }).map(({ id }) => id)).toEqual([EVA]);
        reader.close();
    });

    test("a direct open refuses the owner's own messages and contacts in a test", () => {
        expect(() => openImessage()).toThrow("messages is refused in a test process");
        expect(() => openImessage({ path })).toThrow("contacts is refused in a test process");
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
