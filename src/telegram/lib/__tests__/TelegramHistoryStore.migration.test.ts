import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markedChatIdFromLocalData, TelegramHistoryStore } from "../TelegramHistoryStore";

function tmpDbPath() {
    return join(tmpdir(), `telegram-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

describe("TelegramHistoryStore migrations", () => {
    let store: TelegramHistoryStore;
    let dbPath: string;

    beforeEach(() => {
        dbPath = tmpDbPath();
        store = new TelegramHistoryStore();
    });

    afterEach(() => {
        store.close();

        if (existsSync(dbPath)) {
            unlinkSync(dbPath);
        }
    });

    it("creates all V2 tables on fresh database", () => {
        store.open(dbPath);
        const db = (store as unknown as { db: Database }).db;

        const chats = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='chats'").get();
        expect(chats).toBeTruthy();

        const revisions = db
            .query("SELECT name FROM sqlite_master WHERE type='table' AND name='message_revisions'")
            .get();
        expect(revisions).toBeTruthy();

        const attachments = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='attachments'").get();
        expect(attachments).toBeTruthy();

        const segments = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='sync_segments'").get();
        expect(segments).toBeTruthy();

        const version = db.query("PRAGMA user_version").get() as { user_version: number };
        expect(version.user_version).toBe(5);
    });

    it("adds the current message columns when opening a fresh database", () => {
        store.open(dbPath);
        const db = (store as unknown as { db: Database }).db;

        const cols = db.query("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
        const colNames = cols.map((c) => c.name);

        expect(colNames).toContain("edited_date_unix");
        expect(colNames).toContain("is_deleted");
        expect(colNames).toContain("deleted_at_iso");
        expect(colNames).toContain("reply_to_msg_id");
    });

    it("migrates existing V1 database to the current version", () => {
        const db = new Database(dbPath);
        db.run("PRAGMA journal_mode = WAL");
        db.run(`CREATE TABLE IF NOT EXISTS messages (
			id INTEGER NOT NULL,
			chat_id TEXT NOT NULL,
			sender_id TEXT,
			text TEXT,
			media_desc TEXT,
			is_outgoing INTEGER NOT NULL,
			date_unix INTEGER NOT NULL,
			date_iso TEXT NOT NULL,
			PRIMARY KEY (chat_id, id)
		)`);
        db.run(`CREATE TABLE IF NOT EXISTS sync_state (
			chat_id TEXT PRIMARY KEY,
			last_synced_id INTEGER NOT NULL,
			last_synced_at TEXT NOT NULL
		)`);
        db.run("PRAGMA user_version = 1");
        db.close();

        store.open(dbPath);
        const storeDb = (store as unknown as { db: Database }).db;

        const version = storeDb.query("PRAGMA user_version").get() as { user_version: number };
        expect(version.user_version).toBe(5);

        const cols = storeDb.query("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
        const colNames = cols.map((c) => c.name);
        expect(colNames).toContain("is_deleted");
    });

    it("idempotent: opening a current database doesn't re-migrate", () => {
        store.open(dbPath);
        store.close();

        store = new TelegramHistoryStore();
        store.open(dbPath);

        const db = (store as unknown as { db: Database }).db;
        const version = db.query("PRAGMA user_version").get() as { user_version: number };
        expect(version.user_version).toBe(5);
    });

    it("migrates a V2 database to the current version: adds an empty peers table and keeps the messages", () => {
        store.open(dbPath);
        store.insertMessages("9001", [
            {
                id: 1,
                senderId: "5001",
                text: "invented text",
                mediaDescription: undefined,
                isOutgoing: false,
                date: "2026-01-01T00:00:00.000Z",
                dateUnix: 1_767_225_600,
            },
        ]);
        const current = (store as unknown as { db: Database }).db;
        current.run("DROP TABLE peers");
        current.run("PRAGMA user_version = 2");
        store.close();

        store = new TelegramHistoryStore();
        store.open(dbPath);
        const db = (store as unknown as { db: Database }).db;

        expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(5);
        expect(db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='peers'").get()).toBeTruthy();
        expect((db.query("SELECT COUNT(*) AS n FROM peers").get() as { n: number }).n).toBe(0);
        expect(store.getUnknownSenders("9001")).toEqual([{ senderId: "5001", messageId: 1 }]);
    });

    it("migrates a V3 database to the current version: the bare-id peers table becomes the empty typed one", () => {
        store.open(dbPath);
        const current = (store as unknown as { db: Database }).db;
        current.run("DROP TABLE peers");
        current.run(`CREATE TABLE peers (
            peer_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            display_name TEXT NOT NULL,
            username TEXT,
            access_hash TEXT,
            updated_at_unix INTEGER NOT NULL
        )`);
        current.run("INSERT INTO peers VALUES ('5001', 'user', 'Invented', NULL, '7', 0)");
        current.run("PRAGMA user_version = 3");
        store.close();

        store = new TelegramHistoryStore();
        store.open(dbPath);
        const db = (store as unknown as { db: Database }).db;
        const columns = (db.query("PRAGMA table_info(peers)").all() as Array<{ name: string }>).map((c) => c.name);

        expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(5);
        expect(columns).toContain("peer_key");
        expect(columns).toContain("peer_type");
        expect((db.query("SELECT COUNT(*) AS n FROM peers").get() as { n: number }).n).toBe(0);
    });

    it("takes no chat type from V3 peer rows: a same-id channel or a borrowed hash does not move a history", () => {
        store.open(dbPath);
        const current = (store as unknown as { db: Database }).db;
        current.run("DROP TABLE peers");
        current.run(`CREATE TABLE peers (
            peer_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            display_name TEXT NOT NULL,
            username TEXT,
            access_hash TEXT,
            updated_at_unix INTEGER NOT NULL
        )`);
        // 7001: a private history saved without a chats row; the V3 cache holds a broadcast channel with that id.
        current.run("INSERT INTO peers VALUES ('7001', 'channel', 'Invented News', NULL, '5', 0)");
        // 7002: a basic group whose V3 row kept a user's hash; its own messages name it as -7002.
        current.run("INSERT INTO peers VALUES ('7002', 'group', 'Invented group', NULL, '6', 0)");
        current.run(
            "INSERT INTO chats (chat_id, chat_type, title, username) VALUES ('7002', 'group', 'Invented group', NULL)"
        );
        const insert = current.prepare(
            "INSERT INTO messages (chat_id, id, sender_id, text, is_outgoing, date_unix, date_iso) VALUES (?, ?, ?, 'invented', 0, 1767225601, '2026-01-01T00:00:01.000Z')"
        );
        insert.run("7001", 1, "7001");
        insert.run("7002", 1, "-7002");
        current.run("PRAGMA user_version = 3");
        store.close();

        store = new TelegramHistoryStore();
        store.open(dbPath);
        const db = (store as unknown as { db: Database }).db;

        expect(db.query("SELECT DISTINCT chat_id FROM messages ORDER BY chat_id").all()).toEqual([
            { chat_id: "-7002" },
            { chat_id: "7001" },
        ]);
    });

    it("records a typeless bare-id history as unresolved, and a later dialog read moves it to its channel's id", () => {
        store.open(dbPath);
        const current = (store as unknown as { db: Database }).db;
        const insert = current.prepare(
            "INSERT INTO messages (chat_id, id, sender_id, text, is_outgoing, date_unix, date_iso) VALUES (?, ?, ?, 'invented', 0, 1767225601, '2026-01-01T00:00:01.000Z')"
        );
        insert.run("7101", 1, "5001");
        insert.run("7101", 2, "5002");
        insert.run("7102", 1, "7102");
        current.run(
            "INSERT INTO sync_segments (chat_id, from_date_unix, to_date_unix, from_msg_id, to_msg_id, synced_at) VALUES ('7101', 1, 2, 1, 2, 'x')"
        );
        current.run("PRAGMA user_version = 4");
        store.close();

        store = new TelegramHistoryStore();
        store.open(dbPath);
        expect(store.listUnresolvedChats()).toEqual(["7101", "7102"]);
        expect(store.countMessages("7101", {})).toBe(2);

        store.upsertPeers([
            {
                peer_key: "-1007101",
                peer_id: "7101",
                peer_type: "channel",
                kind: "group",
                display_name: "Invented supergroup",
                username: null,
                access_hash: "5",
            },
            {
                peer_key: "7102",
                peer_id: "7102",
                peer_type: "user",
                kind: "user",
                display_name: "Invented Ada",
                username: null,
                access_hash: "6",
            },
        ]);
        expect(store.reconcileUnresolvedChats()).toEqual(["7101 -> -1007101"]);

        const db = (store as unknown as { db: Database }).db;
        expect(store.listUnresolvedChats()).toEqual([]);
        expect([
            store.countMessages("7101", {}),
            store.countMessages("-1007101", {}),
            store.countMessages("7102", {}),
        ]).toEqual([0, 2, 1]);
        expect(db.query("SELECT chat_id FROM sync_segments").all()).toEqual([{ chat_id: "-1007101" }]);
    });

    describe("V5: chats move to their marked id", () => {
        function msg(id: number, senderId: string) {
            return {
                id,
                senderId,
                text: "invented text",
                mediaDescription: undefined,
                isOutgoing: false,
                date: "2026-01-01T00:00:00.000Z",
                dateUnix: 1_767_225_600 + id,
            };
        }

        /** A current database turned back into a V4 one that holds these bare-id chats. */
        function openAsV4(setup: (db: Database, s: TelegramHistoryStore) => void): Database {
            store.open(dbPath);
            const current = (store as unknown as { db: Database }).db;
            setup(current, store);
            current.run("PRAGMA user_version = 4");
            store.close();
            store = new TelegramHistoryStore();
            store.open(dbPath);
            return (store as unknown as { db: Database }).db;
        }

        const chatIds = (db: Database, table: string): string[] =>
            (
                db.query(`SELECT DISTINCT chat_id FROM ${table} ORDER BY chat_id`).all() as Array<{ chat_id: string }>
            ).map((row) => row.chat_id);

        it("keeps a user, moves a channel to -100<id>, a group the peers table names as basic to -<id>, and an unknown group to -100<id>", () => {
            const db = openAsV4((_db, s) => {
                s.upsertChat({ chat_id: "1001", chat_type: "user", title: "Invented Ada", username: null });
                s.upsertChat({ chat_id: "2002", chat_type: "channel", title: "Invented News", username: null });
                s.upsertChat({ chat_id: "3003", chat_type: "group", title: "Invented Basic", username: null });
                s.upsertChat({ chat_id: "4004", chat_type: "group", title: "Invented Unknown", username: null });
                s.upsertPeers([
                    {
                        peer_key: "-3003",
                        peer_id: "3003",
                        peer_type: "chat",
                        kind: "group",
                        display_name: "Invented Basic",
                        username: null,
                        access_hash: null,
                    },
                ]);

                for (const chatId of ["1001", "2002", "3003", "4004"]) {
                    s.insertMessages(chatId, [msg(1, "1001")]);
                    s.insertSyncSegment(chatId, { fromDateUnix: 1, toDateUnix: 2, fromMsgId: 1, toMsgId: 1 });
                }
            });

            const expected = ["-1002002", "-1004004", "-3003", "1001"];
            expect(chatIds(db, "chats")).toEqual(expected);
            expect(chatIds(db, "messages")).toEqual(expected);
            expect(chatIds(db, "sync_segments")).toEqual(expected);
            expect(store.search("-3003", "invented", {}).length).toBe(1);
        });

        it("moves a group that one of its messages names as a supergroup sender, and keeps a chat without a chats row", () => {
            const db = openAsV4((_db, s) => {
                s.upsertChat({ chat_id: "5005", chat_type: "group", title: "Invented Super", username: null });
                s.insertMessages("5005", [msg(1, "-1005005")]);
                s.insertMessages("6006", [msg(1, "6006")]);
            });

            expect(chatIds(db, "messages")).toEqual(["-1005005", "6006"]);
        });

        it("runs once: a reopened database keeps the marked ids", () => {
            openAsV4((_db, s) => {
                s.upsertChat({ chat_id: "2002", chat_type: "channel", title: "Invented News", username: null });
                s.insertMessages("2002", [msg(1, "2002")]);
            });
            store.close();
            store = new TelegramHistoryStore();
            store.open(dbPath);
            const db = (store as unknown as { db: Database }).db;

            expect(chatIds(db, "messages")).toEqual(["-1002002"]);
            expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(5);
        });
    });
});

describe("markedChatIdFromLocalData", () => {
    const none = new Set<string>();

    it("marks a group without evidence, or with evidence for both forms, as a guessed supergroup", () => {
        expect(
            markedChatIdFromLocalData({ bareId: "7", chatType: "group", peerTypes: none, selfSenders: none })
        ).toEqual({
            chatId: "-1007",
            guessed: true,
        });
        expect(
            markedChatIdFromLocalData({
                bareId: "7",
                chatType: "group",
                peerTypes: new Set(["chat"]),
                selfSenders: new Set(["-1007"]),
            })
        ).toEqual({ chatId: "-1007", guessed: true });
    });

    it("keeps a chat without a chats row unless its peers rows name only a group or a channel", () => {
        expect(
            markedChatIdFromLocalData({ bareId: "8", chatType: undefined, peerTypes: none, selfSenders: none })
        ).toEqual({
            chatId: "8",
            guessed: false,
        });
        expect(
            markedChatIdFromLocalData({
                bareId: "8",
                chatType: undefined,
                peerTypes: new Set(["chat"]),
                selfSenders: none,
            })
        ).toEqual({ chatId: "-8", guessed: false });
        expect(
            markedChatIdFromLocalData({
                bareId: "8",
                chatType: undefined,
                peerTypes: new Set(["user", "channel"]),
                selfSenders: none,
            })
        ).toEqual({ chatId: "8", guessed: false });
    });
});
