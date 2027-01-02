/** The mails that the owner sent: the rules, what a reader makes of them, and the reply that ends a wait. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { env } from "@genesiscz/utils/env";
import { readIncomingMails } from "@genesiscz/utils/macos/mail/incoming";
import { mailReply, readSentMails } from "@genesiscz/utils/macos/mail/sent";
import { mailAnswer, readWaitingMails, sentFrom } from "@genesiscz/utils/macos/mail/waiting";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { WorkDoorCall } from "@genesiscz/utils/work/door";
import type { JudgeLine, JudgeVerdict } from "@genesiscz/utils/work/integrations/judge";
import type { IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import type { Outcome, Page, PageInput, RunTally } from "@genesiscz/utils/work/integrations/types";
import { callWorkDoor } from "../../doors";
import { mailKind } from "../../triggers/mail";
import type { MailReader } from "../../triggers/mail/reader";
import { mailIntegration } from ".";

const ME = "me@example.com";
const ANN = "ann@example.org";
const BOB = "bob@example.org";
const DRAFT = 64;
const HOUR = 3_600;
/** Noon of a local day, so that an hour more or less stays on that day. */
const START = new Date(2027, 0, 4, 12).getTime() / 1000;

interface Mail {
    from?: string;
    to?: string[];
    /** Hours after the start. */
    at: number;
    thread: number;
    box?: string;
    account?: string;
    flags?: number;
    list?: number;
    subject?: string;
    prefix?: string;
    text?: string;
}

/** Mail's own tables, as far as the readers look at them. A mail of the owner goes to "Sent" unless it says else. */
function mailbox() {
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, global_message_id INTEGER, sender INTEGER,
            subject_prefix TEXT, subject INTEGER, date_sent INTEGER, date_received INTEGER, mailbox INTEGER,
            flags INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, conversation_id INTEGER, list_id_hash INTEGER,
            unsubscribe_type INTEGER, automated_conversation INTEGER, flagged INTEGER DEFAULT 0);
        CREATE TABLE message_global_data (ROWID INTEGER PRIMARY KEY, message_id_header TEXT, model_category INTEGER);
        CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT, comment TEXT);
        CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
        CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT UNIQUE);
        CREATE TABLE recipients (ROWID INTEGER PRIMARY KEY, message INTEGER, address INTEGER, type INTEGER);
    `);
    const idOf = (table: string, column: string, value: string) => {
        const held = db.query(`SELECT ROWID AS id FROM ${table} WHERE ${column} = ?`).get(value) as {
            id: number;
        } | null;
        return held?.id ?? Number(db.run(`INSERT INTO ${table} (${column}) VALUES (?)`, [value]).lastInsertRowid);
    };
    const texts = new Map<number, string>();
    let row = 0;

    const add = (mail: Mail) => {
        row++;
        const from = mail.from ?? ME;
        const sent = START + mail.at * HOUR;
        const box = mail.box ?? (from === ME ? "Sent" : "INBOX");
        db.run("INSERT INTO message_global_data VALUES (?, ?, NULL)", [row, `<m${row}@example.com>`]);
        db.run(
            `INSERT INTO messages (ROWID, global_message_id, sender, subject_prefix, subject, date_sent, date_received,
                mailbox, flags, conversation_id, list_id_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                row,
                row,
                idOf("addresses", "address", from),
                mail.prefix ?? "",
                idOf("subjects", "subject", mail.subject ?? `Thread ${mail.thread}`),
                sent,
                sent,
                idOf("mailboxes", "url", `imap://${mail.account ?? "ACC-1"}/${box}`),
                mail.flags ?? 0,
                mail.thread,
                mail.list ?? null,
            ]
        );

        for (const address of mail.to ?? [from === ME ? ANN : ME]) {
            db.run("INSERT INTO recipients (message, address, type) VALUES (?, ?, 0)", [
                row,
                idOf("addresses", "address", address),
            ]);
        }

        texts.set(row, mail.text ?? "Some words.");
        return row;
    };

    const sentLimits: number[] = [];
    const reader: MailReader = {
        accounts: async () =>
            new Map([
                ["ACC-1", ME],
                ["ACC-2", "home@example.com"],
            ]),
        sentFrom: async () => sentFrom(db),
        waiting: (ask) => readWaitingMails(db, ask),
        incoming: (ask) => readIncomingMails(db, ask),
        sent: (ask) => {
            sentLimits.push(ask.limit);
            return readSentMails(db, ask);
        },
        texts: async (rows) => new Map(rows.map((one) => [one, texts.get(one) ?? ""])),
        answer: (own, id) => mailAnswer(db, own, id),
        reply: (own, id) => mailReply(db, own, id),
        close: () => {},
    };
    return {
        db,
        add,
        reader,
        sentLimits,
        integration: mailIntegration(
            async () => reader,
            () => null
        ),
    };
}

const configOf = (settings: Record<string, unknown>): IntegrationConfig => ({
    enabled: true,
    project: "Home",
    from: "2027-01-01",
    scopes: { [ME]: { project: "Shop", from: "2027-01-01" } },
    settings,
    ai: { callsPerDay: 40, about: "", notes: true },
    approvals: {},
});
const ON = { sent: true, sentSince: "2027-01-04" };

const no: JudgeVerdict = { mine: false, title: null, due: null, urgent: false, reply: false, waits: false };
/** "PROMISE" and "ASK" in the words of a mail stand for what a reader would see in them. */
const byWords = (line: JudgeLine): JudgeVerdict => {
    if (line.text.includes("PROMISE")) {
        return { ...no, mine: true, title: "Send the plan" };
    }

    return line.text.includes("ASK") ? { ...no, mine: true, waits: true, title: "Get the offer" } : no;
};

/** Reads to the end, each page from the cursor of the one before, as the engine does. */
async function read(
    box: ReturnType<typeof mailbox>,
    {
        settings = ON,
        limit = 25,
        outcomes = new Map<string, Outcome>(),
        judge = "reads",
        from = null,
        integration = box.integration,
    }: {
        settings?: Record<string, unknown>;
        limit?: number;
        outcomes?: Map<string, Outcome>;
        judge?: "reads" | "none";
        /** The position of the read before. */
        from?: { row: number } | null;
        integration?: ReturnType<typeof mailbox>["integration"];
    } = {}
) {
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const entries: Page["entries"][number][] = [];
    const asked: JudgeLine[] = [];
    /** How many mails each page gave to the reader. */
    const perPage: number[] = [];
    const call: PageInput["judge"] = async (lines) => {
        asked.push(...lines);
        perPage.push(lines.length);
        return { ok: true, verdicts: lines.map(byWords) };
    };
    let cursor: unknown = from;

    for (let n = 0; n < 50; n++) {
        const signal = AbortSignal.timeout(2000);
        const page = await integration.reads?.page(
            {
                config: configOf(settings),
                cursor,
                since: null,
                limit,
                looking: false,
                signal,
                tally,
                outcomes,
                ...(judge === "reads" ? { judge: call } : {}),
            },
            () => true
        );

        if (page?.kind !== "page") {
            throw new Error(page?.reason);
        }

        entries.push(...page.entries);
        cursor = page.cursor ?? cursor;

        if (!page.more) {
            break;
        }
    }

    return { entries, tally, asked, perPage };
}

describe("the mails that the owner sent", () => {
    test("while the setting is off, none is read", async () => {
        const box = mailbox();
        box.add({ at: 0, thread: 1, text: "ASK" });
        const got = await read(box, { settings: {} });
        expect(box.sentLimits).toEqual([]);
        expect(got.entries).toEqual([]);
        expect(got.asked).toEqual([]);
    });

    test("rules leave out what is no promise and no wait, and count it", async () => {
        const box = mailbox();
        box.add({ at: 0, thread: 1, to: [ME] });
        box.add({ at: 0, thread: 2, subject: "Out of office: the plan" });
        box.add({ at: 0, thread: 3, to: Array.from({ length: 11 }, (_, n) => `p${n}@example.org`) });
        box.add({ from: "list@example.org", at: 0, thread: 4, list: 7 });
        box.add({ at: 1, thread: 4 });
        box.add({ at: 0, thread: 5 });
        box.add({ from: ANN, at: 1, thread: 5 });
        box.add({ at: 0, thread: 6, prefix: "Fwd: ", text: "Begin forwarded message:\n> From: Ann\n> ASK" });
        box.add({ at: 0, thread: 7, account: "ACC-2" });
        box.add({ at: 0, thread: 8, flags: DRAFT });
        box.add({ at: -48, thread: 9, text: "ASK" });
        box.add({ at: 0, thread: 10, prefix: "Fwd: ", text: "ASK for it\n\nBegin forwarded message:\n> old" });
        const got = await read(box);
        expect(got.tally.counts).toMatchObject({
            "sent-to-self": 1,
            "sent-automatic": 1,
            "sent-to-many": 2,
            "sent-answered": 1,
            "sent-forward-bare": 1,
        });
        expect(got.entries.map(({ origin }) => origin.place)).toEqual(["Thread 10"]);
        const sentAsked = got.asked.filter(({ text }) => text.startsWith("[the owner sent"));
        expect(sentAsked).toHaveLength(1);
        expect(sentAsked[0].text).toBe(
            `[the owner sent this mail; to ${ANN}; he wrote 7 mails to this address]\nTo: ${ANN}\nASK for it`
        );
    });

    test("a promise is a task of his, and a question waits for the person until a reply ends it", async () => {
        const box = mailbox();
        box.add({ at: 0, thread: 1, text: "PROMISE" });
        box.add({ at: 0, thread: 2, text: "ASK" });
        box.add({ at: 0, thread: 3, text: "thanks" });
        const { entries, tally } = await read(box);
        expect(entries.map((one) => [one.title, one.origin.key, one.waitsFor, one.watch?.on])).toEqual([
            ["Send the plan", "mail:<m1@example.com>", undefined, undefined],
            ["Get the offer", "mail:wait:<m2@example.com>", ANN, "replied"],
        ]);
        expect(entries.map(({ origin }) => origin.quote)).toEqual([null, null]);
        expect(entries[1].watch).toMatchObject({ kind: "mail", effect: "finish" });
        expect(tally.counts["no-task"]).toBe(1);

        const kind = mailKind(
            async () => box.reader,
            () => []
        );
        const watch = entries[1].watch;

        if (watch === undefined) {
            throw new Error("the wait has no watch");
        }

        const def = { id: "r1", addedTs: "2027-01-04T12:00:00.000Z", ...watch };
        const seen = () => kind.observe(def, null, { now: new Date(), signal: AbortSignal.timeout(1000) });
        box.add({ from: ANN, at: 2, thread: 2, subject: "Automatic reply: Thread 2" });
        box.add({ from: BOB, at: 2, thread: 2 });
        box.add({ at: 2, thread: 2 });
        expect(await seen()).toMatchObject({ fired: null });
        box.add({ from: ANN, at: 3, thread: 2 });
        expect(await seen()).toMatchObject({
            fired: { event: "replied", text: "a reply to your mail came on 2027-01-04" },
        });
    });

    test("one thread has one wait that stands, and a new one only after he closed it", async () => {
        const box = mailbox();
        box.add({ at: 0, thread: 1, text: "ASK" });
        box.add({ at: 1, thread: 1, text: "ASK again" });
        const keys = async (outcomes?: Map<string, Outcome>) =>
            (await read(box, { outcomes })).entries.map(({ origin }) => origin.key);
        expect(new Set(await keys())).toEqual(new Set(["mail:wait:<m1@example.com>"]));

        // Bob wrote, and the question was for Ann: it still waits.
        box.add({ from: BOB, at: 2, thread: 1 });
        box.add({ at: 3, thread: 1, text: "ASK once more" });
        expect(await keys(new Map([["wait:<m1@example.com>", "waits"]]))).toEqual(["mail:wait:<m1@example.com>"]);
        expect(await keys(new Map([["wait:<m1@example.com>", "done"]]))).toEqual(["mail:wait:<m4@example.com>"]);
    });

    test("a question after the reply has a wait of its own, also while the one before it is not closed yet", async () => {
        const box = mailbox();
        box.add({ at: 0, thread: 1, text: "ASK" });
        box.add({ from: ANN, at: 1, thread: 1 });
        box.add({ at: 2, thread: 1, text: "ASK something else" });
        const { entries } = await read(box, { outcomes: new Map([["wait:<m1@example.com>", "waits"]]) });
        expect(entries.map(({ origin }) => origin.key)).toEqual(["mail:wait:<m3@example.com>"]);
        expect(entries[0].watch?.target).toContain("m3@example.com");
    });

    test("with no model the sent mails are counted and none is read", async () => {
        const box = mailbox();
        box.add({ at: 0, thread: 1, text: "ASK" });
        box.add({ from: ANN, at: 0, thread: 2 });
        box.add({ from: "news@example.org", at: 72, thread: 3, list: 5 });
        const got = await read(box, { judge: "none" });
        expect(got.tally.counts["sent-without-reader"]).toBe(1);
        expect(got.entries.every(({ origin }) => !origin.key.includes("wait:"))).toBe(true);
    });

    test("with no model the count is read in pages, and it names what the rules left out", async () => {
        const box = mailbox();

        for (let n = 1; n <= 5; n++) {
            box.add({ at: n, thread: n });
            box.add({ from: ANN, at: n, thread: 10 + n });
        }

        box.add({ at: 6, thread: 20, subject: "Out of office: the plan" });
        box.add({ from: "news@example.org", at: 200, thread: 21, list: 5 });
        const got = await read(box, { judge: "none", limit: 2 });
        expect(got.tally.counts).toMatchObject({ "sent-without-reader": 5, "sent-automatic": 1 });
        expect(new Set(box.sentLimits)).toEqual(new Set([2]));
        expect(got.entries.map(({ origin }) => origin.place).toSorted()).toEqual(
            [11, 12, 13, 14, 15].map((n) => `Thread ${n}`)
        );
    });

    test("pages of both kinds of mail take each one once, in the order of the rows", async () => {
        const box = mailbox();

        for (let n = 1; n <= 9; n++) {
            box.add(n % 3 === 0 ? { from: ANN, at: n, thread: n, text: "ASK" } : { at: n, thread: n, text: "ASK" });
        }

        const got = await read(box, { limit: 2 });
        const rows = got.asked.map(({ place }) => Number(place.split(" ")[1]));
        expect(rows.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(got.entries).toHaveLength(9);
        expect(Math.max(...got.perPage)).toBe(2);
    });

    test("turned on later, it reads from that day, and off forgets the day", () => {
        const { integration } = mailbox();
        expect(integration.stamp({ sent: true }, "2027-01-09")).toEqual({ sent: true, sentSince: "2027-01-09" });
        expect(integration.stamp({ sent: true, sentSince: "2027-01-09" }, "2027-02-01")).toEqual({
            sent: true,
            sentSince: "2027-01-09",
        });
        expect(integration.stamp({ sent: false, sentSince: "2027-01-09" }, "2027-02-01")).toEqual({ sent: false });
    });

    test("with no day in the file it goes on from its position, also after midnight", async () => {
        const box = mailbox();
        const before = box.add({ at: 1, thread: 1, text: "PROMISE" });
        box.add({ at: 2, thread: 2, text: "PROMISE" });
        const integration = mailIntegration(
            async () => box.reader,
            () => null,
            undefined,
            () => new Date("2027-02-01T08:00:00")
        );
        const settings = { sent: true };

        expect((await read(box, { integration, settings, from: { row: before } })).entries).toHaveLength(1);
        expect((await read(box, { integration, settings })).entries).toHaveLength(0);
    });

    test("the door keeps the day when he turns it on", async () => {
        const before = env.tools.getHome();
        env.testing.set("GENESIS_TOOLS_HOME", makeTempDir("work-sent"));

        try {
            const door: WorkDoorCall = { caller: { kind: "surface", project: "Home", surface: "hub" }, store: "local" };
            const use = (settings: object) =>
                callWorkDoor("integrationUse", { integration: "mail", project: "Home", settings }, door);
            await use({ never: ["shop.example"] });
            const reply = await use({ sent: true });
            expect(reply).toMatchObject({
                ok: true,
                data: {
                    integration: {
                        settings: {
                            never: ["shop.example"],
                            sent: true,
                            sentSince: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
                        },
                    },
                },
            });
        } finally {
            env.testing.set("GENESIS_TOOLS_HOME", before);
        }
    });
});
