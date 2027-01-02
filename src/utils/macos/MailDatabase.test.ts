import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { MailDatabase, selectStaleMailChunkIds } from "./MailDatabase";
import { mailAnswer, readWaitingMails, sentFrom, type WaitingAsk } from "./mail/waiting";

function setupIndex(db: Database): void {
    db.exec(
        `CREATE TABLE macos_mail_content (
            id INTEGER PRIMARY KEY,
            source_id TEXT NOT NULL,
            content TEXT,
            metadata_json TEXT
        )`
    );
}

function setupEnvelope(db: Database): void {
    db.exec(
        `CREATE TABLE messages (
            ROWID INTEGER PRIMARY KEY,
            date_sent INTEGER,
            deleted INTEGER DEFAULT 0
        )`
    );
}

describe("selectStaleMailChunkIds", () => {
    it("selects chunks whose ROWID no longer exists in the envelope", () => {
        const idx = new Database(":memory:");
        const env = new Database(":memory:");
        setupIndex(idx);
        setupEnvelope(env);

        idx.exec(
            `INSERT INTO macos_mail_content (id, source_id, metadata_json) VALUES
                (1001, '100', '{"dateSent":1700000000}'),
                (1002, '200', '{"dateSent":1700000100}')`
        );
        // Only ROWID 200 lives; 100 has been deleted/compacted from the envelope.
        env.exec("INSERT INTO messages (ROWID, date_sent) VALUES (200, 1700000100)");

        expect(selectStaleMailChunkIds(idx, env, "macos_mail")).toEqual(["1001"]);
        // Selector must NOT mutate the index.
        expect((idx.query("SELECT COUNT(*) AS n FROM macos_mail_content").get() as { n: number }).n).toBe(2);
    });

    it("selects chunks whose live row is soft-deleted", () => {
        const idx = new Database(":memory:");
        const env = new Database(":memory:");
        setupIndex(idx);
        setupEnvelope(env);

        idx.exec(
            "INSERT INTO macos_mail_content (id, source_id, metadata_json) VALUES (1001, '100', '{\"dateSent\":1700000000}')"
        );
        env.exec("INSERT INTO messages (ROWID, date_sent, deleted) VALUES (100, 1700000000, 1)");

        expect(selectStaleMailChunkIds(idx, env, "macos_mail")).toEqual(["1001"]);
    });

    it("selects chunks whose live row's date_sent diverges from indexed value", () => {
        const idx = new Database(":memory:");
        const env = new Database(":memory:");
        setupIndex(idx);
        setupEnvelope(env);

        idx.exec(
            "INSERT INTO macos_mail_content (id, source_id, metadata_json) VALUES (1001, '100', '{\"dateSent\":1700000000}')"
        );
        // Same ROWID, different date_sent — covers rare server-side date
        // corrections (IMAP/Exchange resync). NOTE: Mail.app uses
        // AUTOINCREMENT so ROWIDs are never recycled; this isn't the
        // "old slot got a new message" case (that can't happen).
        env.exec("INSERT INTO messages (ROWID, date_sent) VALUES (100, 1800000000)");

        expect(selectStaleMailChunkIds(idx, env, "macos_mail")).toEqual(["1001"]);
    });

    it("keeps chunks whose ROWID + dateSent still match", () => {
        const idx = new Database(":memory:");
        const env = new Database(":memory:");
        setupIndex(idx);
        setupEnvelope(env);

        idx.exec(
            "INSERT INTO macos_mail_content (id, source_id, metadata_json) VALUES (1001, '100', '{\"dateSent\":1700000000}')"
        );
        env.exec("INSERT INTO messages (ROWID, date_sent) VALUES (100, 1700000000)");

        expect(selectStaleMailChunkIds(idx, env, "macos_mail")).toEqual([]);
    });

    it("is a no-op on an empty content table", () => {
        const idx = new Database(":memory:");
        const env = new Database(":memory:");
        setupIndex(idx);
        setupEnvelope(env);
        env.exec("INSERT INTO messages (ROWID, date_sent) VALUES (1, 1700000000)");

        expect(selectStaleMailChunkIds(idx, env, "macos_mail")).toEqual([]);
    });
});

describe("MailDatabase.getMailChunkDateRange", () => {
    it("returns MIN/MAX dateSent across the content table", () => {
        const idx = new Database(":memory:");
        setupIndex(idx);
        idx.exec(
            `INSERT INTO macos_mail_content (source_id, metadata_json) VALUES
                ('1', '{"dateSent":1700000000}'),
                ('2', '{"dateSent":1700001000}'),
                ('3', '{"dateSent":1699990000}')`
        );

        const r = MailDatabase.getMailChunkDateRange(idx, "macos_mail");
        expect(r.minTs).toBe(1699990000);
        expect(r.maxTs).toBe(1700001000);
    });

    it("returns nulls for an empty content table", () => {
        const idx = new Database(":memory:");
        setupIndex(idx);

        const r = MailDatabase.getMailChunkDateRange(idx, "macos_mail");
        expect(r.minTs).toBeNull();
        expect(r.maxTs).toBeNull();
    });
});

describe("MailDatabase null-sender JOIN regression", () => {
    // Live envelope inspection: 56 of 62,748 messages have m.sender = NULL
    // (all unsent drafts in Drafts/All-Mail mailboxes). MailDatabase used
    // INNER JOIN on addresses → those rows were silently dropped from every
    // search. This test pins the SQL pattern itself: INNER JOIN drops the
    // NULL-sender row, LEFT JOIN keeps it with a.address as null.
    it("LEFT JOIN on m.sender = a.ROWID keeps NULL-sender rows", () => {
        const env = new Database(":memory:");
        env.exec(`
            CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, sender INTEGER);
            CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT);
            INSERT INTO messages VALUES (100, NULL), (101, 1);
            INSERT INTO addresses VALUES (1, 'live@example.com');
        `);

        // The bug: INNER JOIN drops ROWID=100 because sender=NULL has no addresses match.
        const inner = env
            .query("SELECT m.ROWID FROM messages m INNER JOIN addresses a ON a.ROWID = m.sender ORDER BY m.ROWID")
            .all() as Array<{ ROWID: number }>;
        expect(inner.map((r) => r.ROWID)).toEqual([101]);

        // The fix: LEFT JOIN keeps ROWID=100 with a.address = null.
        const left = env
            .query(
                "SELECT m.ROWID, a.address FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender ORDER BY m.ROWID"
            )
            .all() as Array<{ ROWID: number; address: string | null }>;
        expect(left).toHaveLength(2);
        expect(left[0]).toEqual({ ROWID: 100, address: null });
        expect(left[1]).toEqual({ ROWID: 101, address: "live@example.com" });
    });
});

describe("mails that wait for the owner's answer", () => {
    const HOUR = 3600;
    const DAY = 24 * HOUR;
    const START = 1_800_000_000;
    const OWN = ["me@example.com", "alias@example.com"];
    const ANSWERED = 4;
    const DRAFT = 64;

    /** Mail's own tables, as far as the reader looks at them. */
    function mailbox() {
        const db = new Database(":memory:");
        db.exec(`
            CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, global_message_id INTEGER, sender INTEGER, subject INTEGER,
                date_sent INTEGER, date_received INTEGER, mailbox INTEGER, flags INTEGER DEFAULT 0,
                deleted INTEGER DEFAULT 0, conversation_id INTEGER, list_id_hash INTEGER, unsubscribe_type INTEGER,
                automated_conversation INTEGER);
            CREATE TABLE message_global_data (ROWID INTEGER PRIMARY KEY, message_id_header TEXT);
            CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT, comment TEXT);
            CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
            CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT UNIQUE, total_count INTEGER DEFAULT 1);
            CREATE TABLE recipients (message INTEGER, address INTEGER, type INTEGER);
        `);
        const idOf = (table: string, column: string, value: string) => {
            const held = db.query(`SELECT ROWID AS id FROM ${table} WHERE ${column} = ?`).get(value) as {
                id: number;
            } | null;
            return held?.id ?? Number(db.run(`INSERT INTO ${table} (${column}) VALUES (?)`, [value]).lastInsertRowid);
        };
        let row = 0;

        return {
            db,
            /** at: hours after the start. */
            add(mail: {
                from: string;
                to?: string;
                cc?: string;
                at: number;
                thread: number;
                box?: string;
                flags?: number;
                list?: number;
                machine?: number;
                noId?: true;
                account?: string;
            }) {
                row++;
                const sent = START + mail.at * HOUR;
                db.run("INSERT INTO message_global_data VALUES (?, ?)", [
                    row,
                    mail.noId ? null : `<m${row}@example.com>`,
                ]);
                db.run(
                    `INSERT INTO messages (ROWID, global_message_id, sender, subject, date_sent, date_received, mailbox,
                        flags, conversation_id, list_id_hash, automated_conversation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        row,
                        row,
                        idOf("addresses", "address", mail.from),
                        idOf("subjects", "subject", `Thread ${mail.thread}`),
                        sent,
                        sent,
                        idOf("mailboxes", "url", `imap://${mail.account ?? "ACC-1"}/${mail.box ?? "INBOX"}`),
                        mail.flags ?? 0,
                        mail.thread,
                        mail.list ?? null,
                        mail.machine ?? 0,
                    ]
                );

                for (const [type, address] of [mail.to ?? "Me@Example.com", mail.cc].entries()) {
                    if (address !== undefined) {
                        db.run("INSERT INTO recipients VALUES (?, ?, ?)", [
                            row,
                            idOf("addresses", "address", address),
                            type,
                        ]);
                    }
                }

                return row;
            },
        };
    }

    const ask = (over: Partial<WaitingAsk> = {}): WaitingAsk => ({
        own: OWN,
        accounts: null,
        after: null,
        from: new Date(START * 1000),
        waitSeconds: DAY,
        limit: 50,
        ...over,
    });
    const threads = (db: Database, over: Partial<WaitingAsk> = {}) =>
        readWaitingMails(db, ask(over)).mails.map(({ subject, known }) => `${subject}${known ? "" : " (stranger)"}`);

    /** Mail received something two days later, so its clock is past every wait. */
    const later = (box: ReturnType<typeof mailbox>) =>
        box.add({ from: "news@example.org", at: 72, thread: 999, list: 5 });

    it("takes a person's mail to him, and none of a list, a machine, a copy, his own, or one he answered", () => {
        const box = mailbox();
        box.add({ from: "me@example.com", to: "ann@example.org", at: 0, thread: 1 });
        box.add({ from: "ann@example.org", at: 1, thread: 1 });
        box.add({ from: "news@example.org", at: 1, thread: 2, list: 77 });
        box.add({ from: "shop@example.org", at: 1, thread: 3, machine: 2 });
        box.add({ from: "ann@example.org", to: "bob@example.org", cc: "me@example.com", at: 1, thread: 4 });
        box.add({ from: "ann@example.org", at: 1, thread: 5 });
        box.add({ from: "alias@example.com", to: "ann@example.org", at: 2, thread: 5 });
        box.add({ from: "ann@example.org", at: 1, thread: 6, flags: ANSWERED });
        box.add({ from: "zoe@example.org", at: 1, thread: 7 });
        box.add({ from: "ann@example.org", at: 1, thread: 8, box: "Junk" });
        box.add({ from: "ann@example.org", at: 1, thread: 9, box: "Odstran%C4%9Bn%C3%A1%20po%C5%A1ta" });
        later(box);
        expect(threads(box.db)).toEqual(["Thread 1", "Thread 7 (stranger)"]);
    });

    it("counts a draft as no answer, by its flag and by its mailbox", () => {
        const box = mailbox();
        box.add({ from: "ann@example.org", at: 1, thread: 1 });
        box.add({ from: "me@example.com", to: "ann@example.org", at: 2, thread: 1, flags: DRAFT, box: "Local" });
        box.add({ from: "ann@example.org", at: 1, thread: 2 });
        box.add({ from: "me@example.com", to: "ann@example.org", at: 2, thread: 2, box: "Koncepty" });
        later(box);
        expect(threads(box.db)).toHaveLength(2);
    });

    it("takes no draft for a mail he sent: nobody is known by it, and it is no sign that Mail received", () => {
        const box = mailbox();
        box.add({ from: "me@example.com", to: "zoe@example.org", at: 0, thread: 1, flags: DRAFT, box: "Local" });
        box.add({ from: "me@example.com", to: "zoe@example.org", at: 0, thread: 2, box: "Drafts" });
        box.add({ from: "zoe@example.org", at: 1, thread: 3 });
        box.add({ from: "me@example.com", to: "ann@example.org", at: 72, thread: 4, box: "Outbox" });
        // Only the draft in the outbox is two days later: Mail received nothing since the mail.
        expect(threads(box.db)).toEqual([]);
        later(box);
        expect(threads(box.db)).toEqual(["Thread 3 (stranger)"]);
    });

    it("waits from the first mail after one that a mail program marked as answered, also with no sent mail", () => {
        const box = mailbox();
        const marked = box.add({ from: "ann@example.org", at: 1, thread: 1, flags: ANSWERED });
        const follow = box.add({ from: "ann@example.org", at: 2, thread: 1 });
        const older = box.add({ from: "bob@example.org", at: 1, thread: 2 });
        box.add({ from: "bob@example.org", at: 2, thread: 2, flags: ANSWERED });
        later(box);
        const { mails } = readWaitingMails(box.db, ask());
        expect(mails.map(({ waitId, known }) => [waitId, known])).toEqual([[`<m${follow}@example.com>`, true]]);
        expect(mailAnswer(box.db, OWN, `m${follow}@example.com`)).toEqual({ state: "waiting" });
        expect(mailAnswer(box.db, OWN, `m${marked}@example.com`)).toEqual({ state: "answered", at: null });
        expect(mailAnswer(box.db, OWN, `m${older}@example.com`)).toEqual({ state: "answered", at: null });
    });

    it("looks at no more mails than the limit, and goes on after the last one it looked at", () => {
        const box = mailbox();
        const rows = [1, 2, 3].map((thread) => box.add({ from: "ann@example.org", at: thread, thread }));

        for (const thread of [1, 2]) {
            box.add({ from: "me@example.com", to: "ann@example.org", at: 4, thread });
        }

        later(box);
        const page = readWaitingMails(box.db, ask({ limit: 2 }));
        expect(page).toEqual({ mails: [], end: rows[1], more: true });
        expect(threads(box.db, { limit: 2, after: page.end })).toEqual(["Thread 3"]);
    });

    it("takes what his sent mailbox carries as its sender for his own, also when no account lists it", () => {
        const box = mailbox();
        const sent = encodeURIComponent("Odeslaná pošta".normalize("NFD"));
        box.add({ from: "ann@example.org", to: "me@example.com", at: 1, thread: 1 });
        const answered = box.add({ from: "ann@example.org", at: 1, thread: 2 });
        box.add({ from: "Hello@example.com", to: "ann@example.org", at: 2, thread: 2, box: sent });
        box.add({ from: "hello@example.com", to: "me@example.com", at: 3, thread: 3 });
        box.add({ from: "desk@example.com", to: "ann@example.org", at: 2, thread: 4, box: "%5BGmail%5D/Sent%20Mail" });
        box.add({ from: "sentry@example.net", at: 2, thread: 5, box: "Sentry" });
        const waiting = encodeURIComponent("Pošta k odeslání".normalize("NFD"));
        box.add({ from: "draft@example.com", to: "ann@example.org", at: 2, thread: 6, box: waiting });
        later(box);

        expect(sentFrom(box.db).sort()).toEqual(["desk@example.com", "hello@example.com"]);
        const own = [...OWN, ...sentFrom(box.db)];
        expect(threads(box.db, { own })).toEqual(["Thread 1", "Thread 5 (stranger)"]);
        expect(mailAnswer(box.db, own, `m${answered}@example.com`)).toEqual({
            state: "answered",
            at: START + 2 * HOUR,
        });
    });

    it("keeps one wait for a thread, from the first mail since his last answer", () => {
        const box = mailbox();
        box.add({ from: "ann@example.org", at: 0, thread: 1 });
        box.add({ from: "me@example.com", to: "ann@example.org", at: 1, thread: 1 });
        const first = box.add({ from: "ann@example.org", at: 2, thread: 1 });
        box.add({ from: "ann@example.org", at: 3, thread: 1 });
        later(box);
        const { mails } = readWaitingMails(box.db, ask());
        expect(mails.map(({ waitId, rowid }) => [waitId, rowid])).toEqual([[`<m${first}@example.com>`, first]]);
    });

    it("stands still while Mail receives nothing, and goes on from the row it stopped at", () => {
        const box = mailbox();
        const old = box.add({ from: "ann@example.org", at: 0, thread: 1 });
        box.add({ from: "ann@example.org", at: 30, thread: 2 });
        // 30 hours after the first mail, the second is the newest: it is no day old by the clock of Mail.
        const page = readWaitingMails(box.db, ask());
        expect(page).toMatchObject({ end: old, more: false });
        expect(page.mails).toHaveLength(1);
        expect(readWaitingMails(box.db, ask({ after: page.end }))).toEqual({ mails: [], end: null, more: false });
        later(box);
        expect(threads(box.db, { after: page.end })).toEqual(["Thread 2 (stranger)"]);
    });

    it("gives a full page and says that there is more", () => {
        const box = mailbox();
        const rows = [1, 2, 3].map((thread) => box.add({ from: "ann@example.org", at: thread, thread }));
        later(box);
        const page = readWaitingMails(box.db, ask({ limit: 2 }));
        expect(page).toMatchObject({ end: rows[1], more: true });
        expect(readWaitingMails(box.db, ask({ limit: 2, after: page.end }))).toMatchObject({ more: false });
        expect(threads(box.db, { after: page.end })).toEqual(["Thread 3 (stranger)"]);
    });

    it("reads nothing without an address of the owner, and nothing from before the first day", () => {
        const box = mailbox();
        box.add({ from: "ann@example.org", at: 0, thread: 1 });
        later(box);
        expect(threads(box.db, { own: [] })).toEqual([]);
        expect(threads(box.db, { from: new Date((START + HOUR) * 1000) })).toEqual([]);
    });

    it("queries only the mails of the named accounts, and an answer from another account still ends the wait", () => {
        const box = mailbox();
        box.add({ from: "ann@example.org", at: 1, thread: 1 });
        box.add({ from: "bob@example.org", at: 1, thread: 2, account: "ACC-2" });
        box.add({ from: "me@example.com", to: "cid@example.org", at: 1, thread: 3, account: "ACC-2", box: "Sent" });
        box.add({ from: "cid@example.org", at: 2, thread: 4 });
        box.add({ from: "ann@example.org", at: 1, thread: 5 });
        box.add({ from: "me@example.com", to: "ann@example.org", at: 2, thread: 5, account: "ACC-2", box: "Sent" });
        later(box);
        const named = new Set(["ACC-1"]);
        expect(threads(box.db, { accounts: named })).toEqual(["Thread 1 (stranger)", "Thread 4 (stranger)"]);
        expect(threads(box.db)).toEqual(["Thread 1", "Thread 2 (stranger)", "Thread 4"]);
        // The other account's rows take no place of a page either.
        expect(readWaitingMails(box.db, ask({ accounts: named, limit: 2 })).mails).toHaveLength(2);
        expect(threads(box.db, { accounts: new Set() })).toEqual([]);
    });

    it("names the ids a wait had before a mail with an earlier date arrived, and none for mails in order", () => {
        const box = mailbox();
        const second = box.add({ from: "ann@example.org", at: 2, thread: 1 });
        const third = box.add({ from: "ann@example.org", at: 3, thread: 1 });
        later(box);
        const ids = (over: Partial<WaitingAsk> = {}) =>
            readWaitingMails(box.db, ask(over)).mails.map(({ waitId, formerly }) => ({ waitId, formerly }));
        const key = (row: number) => `<m${row}@example.com>`;
        expect(ids()).toEqual([{ waitId: key(second), formerly: [] }]);
        const first = box.add({ from: "ann@example.org", at: 1, thread: 1 });
        box.add({ from: "news@example.org", at: 96, thread: 999, list: 5 });
        const expected = [{ waitId: key(first), formerly: [key(second), key(third)] }];
        expect(ids()).toEqual(expected);
        expect(ids({ after: first - 1 })).toEqual(expected);
    });

    it("takes the address of an account from its sent mails, also in a mailbox with a local name", async () => {
        const box = mailbox();
        const sent = encodeURIComponent("Odeslaná pošta");

        for (const thread of [1, 2]) {
            box.add({ from: "me@example.com", to: "ann@example.org", at: thread, thread, box: sent });
        }

        box.add({ from: "ann@example.org", to: "me@example.com", at: 3, thread: 1 });

        class Invented extends MailDatabase {
            protected override getDb(): Database {
                return box.db;
            }
        }

        const accounts = await new Invented().listAccounts();
        expect(accounts.map(({ uuid, email }) => [uuid, email])).toEqual([["ACC-1", "me@example.com"]]);
    });

    it("says whether a mail was answered, and never takes a mail that is gone for an answer", () => {
        const box = mailbox();
        const mail = box.add({ from: "ann@example.org", at: 1, thread: 1 });
        const marked = box.add({ from: "ann@example.org", at: 1, thread: 2, flags: ANSWERED });
        const id = `m${mail}@example.com`;
        expect(mailAnswer(box.db, OWN, id)).toEqual({ state: "waiting" });
        expect(mailAnswer(box.db, OWN, `<m${marked}@example.com>`)).toEqual({ state: "answered", at: null });
        box.add({ from: "me@example.com", to: "ann@example.org", at: 4, thread: 1 });
        expect(mailAnswer(box.db, OWN, id)).toEqual({ state: "answered", at: START + 4 * HOUR });
        box.db.run("UPDATE messages SET deleted = 1 WHERE ROWID = ?", [mail]);
        expect(mailAnswer(box.db, OWN, id)).toEqual({ state: "gone" });
    });
});
