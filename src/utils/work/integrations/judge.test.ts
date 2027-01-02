/** The engine with a model in it: a fake one, so what is proved here is what is asked, counted, filed and left for later. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { type WorkContext, write } from "../service";
import { openWorkDb } from "../store/db";
import { itemOfEntry } from "../store/decide";
import { sqlView } from "../store/view";
import { defineIntegration } from "./define";
import { type JudgeAsk, type JudgeCall, type JudgeStop, judgePrompt, verdictsOf } from "./judge";
import { type IntakeOptions, intakeActor, runIntake } from "./run";
import type { IntegrationConfig, Reader } from "./shapes";
import { intakeStore } from "./state";
import type { Finding } from "./types";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const PER_DAY = 3;
const PORTS: WorkContext["ports"] = {
    delivery: { place: async () => null, deliver: async () => ({ outcome: "unknown", to: null, at: "" }) },
};

interface Line {
    n: number;
    text: string;
    chat?: string;
    minute?: number;
    /** The source is sure of this one. With "read", a model says how urgent it is and by which day. */
    sure?: boolean | "read";
    /** The title when the model writes none. */
    title?: string;
}

let db: Database;
let lines: Line[];
let asked: JudgeAsk[];
let refreshed: number;
let refresh: () => Promise<void>;
let context: { model: string; outcomes: [string, string][] };

const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 9, minute)).toISOString();

const chats = () =>
    defineIntegration({
        id: "chats",
        label: "Chats",
        glyph: "chat",
        privacy: "work",
        settings: z.object({}),
        reads: {
            everyMinutes: 5,
            scopes: "named",
            cursor: z.object({ n: z.number() }),
            ai: { by: "account", does: "finds your tasks", task: "A row that begins with do is a task." },
            refresh: () => refresh(),
            async read({ cursor, limit, model: reads, outcomes }) {
                context = { model: reads, outcomes: [...outcomes] };
                const rest = lines.filter(({ n }) => n > (cursor?.n ?? 0));
                const things = rest.slice(0, limit).map((line) => ({
                    id: String(line.n),
                    after: { n: line.n },
                    scope: "web",
                    at: at(line.minute ?? line.n),
                    raw: line,
                }));
                const end = things.at(-1)?.after ?? null;
                return { kind: "page", things, unreadable: [], end, more: rest.length > limit };
            },
            find({ n, text, chat = "Alice", minute = n, sure, title }): Finding<never>[] {
                const id = String(n);
                const said = { who: null, place: chat, quote: text, link: null, remote: null, at: at(minute) };
                const words = sure === "read" ? { text } : {};
                return [
                    sure
                        ? { kind: "item", id, said, title: text, type: "todo", ...words }
                        : { kind: "maybe", id, said, text, ...(title !== undefined ? { title } : {}) },
                ];
            },
        },
    });

/** Says yes to each line that begins with "do". */
const model: JudgeCall = async (ask) => {
    asked.push(ask);
    const rows = ask.prompt.split("\n").map((row) => SafeJSON.parse(row, { strict: true }));
    return {
        ok: true,
        reply: {
            lines: rows.map(({ ref, text }: { ref: string; text: string }) => ({
                ref,
                mine: text.startsWith("do"),
                title: text.startsWith("do") ? `${text}, please` : null,
                due: text.includes("friday") ? "2027-01-01" : null,
                urgent: text.includes("now"),
                reply: false,
                waits: false,
            })),
        },
    };
};

const stops =
    (stop: JudgeStop): JudgeCall =>
    async (ask) => {
        asked.push(ask);
        return { ok: false, stop, reason: `it ${stop}`, fix: null };
    };

const CONFIG: IntegrationConfig = {
    enabled: true,
    project: "Home",
    from: "2026-12-17",
    scopes: { web: { project: "Shop", from: "2026-12-17" } },
    settings: {},
    ai: { callsPerDay: PER_DAY, about: "", notes: true },
    approvals: {},
};
const often = { ...CONFIG, ai: { ...CONFIG.ai, callsPerDay: 9 } };

const run = (judge: JudgeCall | null = model, options: Partial<IntakeOptions> = {}, config = CONFIG, now = NOW) =>
    runIntake(
        chats(),
        {
            store: intakeStore(db),
            config,
            isLocal: () => true,
            holds: (entry) => itemOfEntry("chats", entry, sqlView(db)) !== null,
            async takeIn(command) {
                const actor = intakeActor("chats");
                const reply = await write(
                    { db, actor, project: "Home", ports: PORTS, now: () => now.toISOString() },
                    command
                );

                if (!reply.ok) {
                    throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
                }

                const made = intakeStore(db).made(reply.data.changes);
                return { made, known: command.entries.length - made };
            },
            judge,
            notes: async () => "He runs the shop.",
            owner: "run-1",
            now: () => now,
        },
        {
            since: null,
            force: true,
            dryRun: false,
            signal: AbortSignal.timeout(5000),
            pages: 10,
            rest: false,
            limit: 10,
            ...options,
        }
    );

const say = (...texts: string[]) => {
    for (const text of texts) {
        lines.push({ n: lines.length + 1, text });
    }
};
const titles = () =>
    db
        .query<{ title: string }, []>("SELECT title FROM items ORDER BY rowid")
        .all()
        .map(({ title }) => title);
const today = () => intakeStore(db).judgeCalls("chats", formatLocalDate(NOW));

beforeEach(() => {
    db = openWorkDb(":memory:");
    lines = [];
    asked = [];
    refreshed = 0;
    refresh = async () => void refreshed++;
});

afterEach(() => db.close());

describe("the model", () => {
    test("one call reads a page; its yes is a task with its title and day, and its no is counted", async () => {
        say("do the login by friday", "thanks", "do the docs");
        expect(await run()).toMatchObject({ outcome: "ran", read: 3, made: 2, counts: { "no-task": 1 } });
        expect(titles()).toEqual(["do the login by friday, please", "do the docs, please"]);
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ integration: "chats", label: "Chats" });
        expect(asked[0].lines).toHaveLength(3);

        const [row] = db.query<{ fields: string; type: string; state: string }, []>("SELECT * FROM items").all();
        expect(row).toMatchObject({ type: "task", state: "spotted" });
        expect(SafeJSON.parse(row.fields)).toMatchObject({
            due: "2027-01-01",
            origin: { key: "chats:1", quote: "do the login by friday" },
        });

        // Nothing new: no call.
        await run();
        expect(asked).toHaveLength(1);
        expect(today()).toBe(1);
    });

    test("a line that the source is sure of asks no model", async () => {
        lines.push({ n: 1, text: "sign it", sure: true });
        expect(await run()).toMatchObject({ made: 1 });
        expect(asked).toEqual([]);
        expect(today()).toBe(0);
    });

    test("reads each chat in the order of its time, whatever the order of arrival", async () => {
        lines.push({ n: 1, text: "b2", chat: "Bob", minute: 9 }, { n: 2, text: "a1", minute: 5 });
        lines.push({ n: 3, text: "b1", chat: "Bob", minute: 3 });
        await run();
        const rows = asked[0]?.prompt.split("\n").map((row) => SafeJSON.parse(row, { strict: true }).text);
        expect(rows).toEqual(["a1", "b1", "b2"]);
    });

    test("a line that it left out is counted, never guessed", async () => {
        say("do one", "do two");
        const first: JudgeCall = async () => ({
            ok: true,
            reply: {
                lines: [{ ref: "m1", mine: true, title: "two", due: null, urgent: false, reply: false, waits: false }],
            },
        });
        expect(await run(first)).toMatchObject({ made: 1, counts: { "not-judged": 1 } });
        expect(titles()).toEqual(["two"]);
    });

    test("a dry run asks no model, counts no call and refreshes nothing; it says how many lines there are", async () => {
        say("do one", "do two");
        const report = await run(model, { dryRun: true });
        expect(report).toMatchObject({ outcome: "ran", made: 0, counts: { "no-judge": 2 }, preview: [] });
        expect(asked).toEqual([]);
        expect(refreshed).toBe(0);
        expect(today()).toBe(0);
    });

    test("a chat that nobody named reaches no model", async () => {
        say("do one");
        expect(await run(model, {}, { ...CONFIG, scopes: {} })).toMatchObject({ outcome: "blocked", made: 0 });
        await run(model, {}, { ...CONFIG, scopes: { other: { project: "Shop", from: "2026-12-17" } } });
        expect(asked).toEqual([]);
    });
});

describe("when it does not answer", () => {
    test("the lines wait: what stood before them is filed, and the next run asks about them again", async () => {
        lines.push({ n: 1, text: "sign it", sure: true });
        say("do two", "do three");
        expect(await run(stops("waits"))).toMatchObject({ outcome: "blocked", problem: "it waits", made: 1 });
        expect(titles()).toEqual(["sign it"]);
        // Nothing was sent, so it is no call of the day.
        expect(today()).toBe(0);

        expect(await run()).toMatchObject({ outcome: "ran", made: 2 });
        expect(titles()).toEqual(["sign it", "do two, please", "do three, please"]);
    });

    test("a sure item behind a line that waits is filed, and the line is read again", async () => {
        say("do one");
        lines.push({ n: 2, text: "sign it", sure: true });
        expect(await run(stops("waits"))).toMatchObject({ outcome: "blocked", made: 1 });
        expect(titles()).toEqual(["sign it"]);
        expect(await run()).toMatchObject({ outcome: "ran", made: 1, known: 1 });
    });

    test("a wait on the first line keeps a read from further back going", async () => {
        say("do one");
        await run();
        say("do two");
        await run(stops("waits"), { since: "2026-12-20" });
        expect(intakeStore(db).peek("chats").since).toBe("2026-12-20");
        expect(await run()).toMatchObject({ made: 1, known: 1 });
        expect(intakeStore(db).peek("chats").since).toBeNull();
    });

    test("a wait after a change of the settings passes nothing over", async () => {
        say("do one");
        await run();
        const wider = { ...CONFIG, scopes: { ...CONFIG.scopes, other: { project: "Shop", from: "2026-12-17" } } };
        lines[0].text = "do one, but later";
        await run(stops("waits"), {}, wider);
        // The old position belongs to the old settings, so the first line is read again.
        expect(await run(model, {}, wider)).toMatchObject({ read: 1, known: 1 });
    });

    test("the limit of a day holds, and the next day goes on", async () => {
        const one = { pages: 1, limit: 1 };
        say("do one", "do two", "do three", "do four");

        for (let n = 0; n < PER_DAY; n++) {
            expect(await run(model, one)).toMatchObject({ made: 1 });
        }

        expect(await run(model, one)).toMatchObject({
            outcome: "blocked",
            made: 0,
            problem: expect.stringContaining("3 times today"),
        });
        expect(asked).toHaveLength(PER_DAY);
        const tomorrow = new Date(NOW.getTime() + 86_400_000);
        expect(await run(model, one, CONFIG, tomorrow)).toMatchObject({ outcome: "ran", made: 1 });
    });

    test("a call that broke is counted and asked again; one that never reads is passed over after two runs", async () => {
        say("do one", "do two");
        expect(await run(stops("failed"))).toMatchObject({ outcome: "failed", made: 0 });
        expect(today()).toBe(1);
        expect(await run(stops("unreadable"), {}, often)).toMatchObject({ outcome: "failed" });
        // The network says nothing about the answer: it neither counts as one nor starts the count again.
        expect(await run(stops("failed"), {}, often)).toMatchObject({ outcome: "failed" });
        expect(await run(stops("unreadable"), {}, often)).toMatchObject({ outcome: "failed" });
        const passed = await run(stops("unreadable"), {}, often);
        expect(passed).toMatchObject({ outcome: "ran", counts: { "not-judged": 2 } });
        expect(await run(model, {}, often)).toMatchObject({ read: 0, made: 0 });
        // The next line gets its own tries.
        say("do three");
        expect(await run(stops("unreadable"), {}, often)).toMatchObject({ outcome: "failed" });
        expect(await run(model, {}, often)).toMatchObject({ made: 1 });
    });

    test("an answer that reads starts the count again, also between the pages of one run", async () => {
        say("do one", "do two", "do three");
        const onePerPage = { pages: 2, limit: 1 };
        const readThenNot = (): JudgeCall => {
            let calls = 0;
            return (ask) => (calls++ === 0 ? model(ask) : stops("unreadable")(ask));
        };
        await run(stops("unreadable"), {}, often);
        await run(stops("unreadable"), {}, often);
        const got = await run(readThenNot(), onePerPage, often);
        expect(got).toMatchObject({ outcome: "failed", made: 1 });
        expect(got.counts["not-judged"]).toBeUndefined();
        expect(intakeStore(db).peek("chats").lastRead?.unreadable).toBe(1);
    });

    test("a page with sure items only takes no try from the next line", async () => {
        for (const n of [1, 2]) {
            lines.push({ n, text: "sign it", sure: "read" });
            expect(await run(stops("unreadable"), {}, often)).toMatchObject({ outcome: "failed", made: 1 });
        }

        lines.push({ n: 3, text: "do it" });
        const first = await run(stops("unreadable"), {}, often);
        expect(first).toMatchObject({ outcome: "failed", made: 0 });
        expect(first.counts["not-judged"]).toBeUndefined();
        expect(await run(model, {}, often)).toMatchObject({ made: 1 });
    });

    test("a reader that needs more than one request counts each, and gets none over the limit of the day", async () => {
        say("do one");
        const left: boolean[] = [];
        const again: JudgeCall = async (ask) => {
            for (let n = 0; n < PER_DAY; n++) {
                left.push(ask.another());
            }

            return model(ask);
        };
        expect(await run(again)).toMatchObject({ made: 1 });
        expect(left).toEqual([...Array(PER_DAY - 1).fill(true), false]);
        expect(today()).toBe(PER_DAY);
    });

    test("a request that went out counts in the limit of the day, also when a wait follows it", async () => {
        say("do one");
        const afterSend: JudgeCall = async () => ({
            ok: false,
            stop: "waits",
            reason: "limit",
            fix: null,
            sent: true,
        });
        expect(await run(afterSend)).toMatchObject({ outcome: "blocked" });
        expect(today()).toBe(1);
    });

    test("a broken line is never passed over because the network was away", async () => {
        say("do one");

        for (let n = 0; n < 4; n++) {
            expect(await run(stops("failed"), {}, often)).toMatchObject({ outcome: "failed" });
        }

        expect(await run(stops("unreadable"), {}, often)).toMatchObject({ outcome: "failed" });
        expect(await run(model, {}, often)).toMatchObject({ made: 1 });
    });
});

test("a read that is not at its end and a place that was just named do not wait for the next hour", async () => {
    say("do one", "do two", "do three");
    const auto = { force: false, pages: 1, limit: 2 };
    expect(await run(model, auto)).toMatchObject({ outcome: "ran", read: 2 });
    expect(await run(model, auto)).toMatchObject({ outcome: "ran", read: 1 });
    expect(await run(model, auto)).toMatchObject({ outcome: "not-due" });
    const wider = { ...CONFIG, scopes: { ...CONFIG.scopes, other: { project: "Shop", from: "2026-12-17" } } };
    expect(await run(model, auto, wider)).toMatchObject({ outcome: "ran", known: 2 });
});

test("a read that broke goes on with the next tick, three times, and then waits as long as any other", async () => {
    say("do one", "do two", "do three");
    const auto = { force: false, pages: 2, limit: 1 };
    let calls = 0;
    const breaks: JudgeCall = async (ask) => (calls++ === 0 ? model(ask) : stops("failed")(ask));
    expect(await run(breaks, auto, often)).toMatchObject({ outcome: "failed", made: 1 });

    for (let n = 0; n < 2; n++) {
        expect(await run(breaks, auto, often)).toMatchObject({ outcome: "failed" });
    }

    expect(await run(breaks, auto, often)).toMatchObject({ outcome: "not-due" });
    expect(await run(model, { ...auto, force: true }, often)).toMatchObject({ outcome: "ran", made: 2 });
});

test("a run whose time is used files what it read, and is no failure", async () => {
    say("do one", "do two", "do three");
    const time = new AbortController();
    const slow: JudgeCall = async (ask) => {
        time.abort();
        return model(ask);
    };
    const auto = { force: false, limit: 1 };
    expect(await run(slow, { ...auto, signal: time.signal })).toMatchObject({ outcome: "ran", made: 1 });
    expect(await run(model, auto)).toMatchObject({ outcome: "ran", made: 2 });
});

test("a run that reads to the end asks the model until nothing waits, and the limit of a day still holds", async () => {
    say(...Array.from({ length: 6 }, (_, n) => `do ${n}`));
    expect(await run(model, { limit: 1 }, often)).toMatchObject({ outcome: "ran", made: 4 });
    expect(await run(model, { limit: 1, rest: true }, often)).toMatchObject({ outcome: "ran", made: 2 });
    say(...Array.from({ length: 6 }, (_, n) => `do ${n + 6}`));
    expect(await run(model, { limit: 1, rest: true }, often)).toMatchObject({ outcome: "blocked", made: 3 });
});

test("a window that nobody answered comes back after a day, and at once for a person or with another reader", async () => {
    say("do one");
    const noYes: JudgeCall = async (ask) => {
        asked.push(ask);
        return { ok: false, stop: "waits", reason: "no yes", fix: null, asked: true };
    };
    const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
    const auto = { force: false };
    expect(await run(noYes, auto)).toMatchObject({ outcome: "blocked", problem: "no yes" });
    // What needs no model does not wait for the yes.
    lines.push({ n: 2, text: "sign it", sure: true });
    expect(await run(noYes, auto, CONFIG, later(1))).toMatchObject({ outcome: "blocked", problem: "no yes", made: 1 });
    expect(await run(noYes, auto, CONFIG, later(23))).toMatchObject({ outcome: "blocked", made: 0 });
    expect(asked).toHaveLength(1);
    // Nothing was sent, so it costs nothing of the day.
    expect(today()).toBe(0);

    const other = { ...CONFIG, ai: { ...CONFIG.ai, reader: { by: "account", account: "work" } as const } };
    await run(noYes, auto, other, later(24));
    expect(asked).toHaveLength(2);
    await run(noYes, auto, other, later(47));
    expect(asked).toHaveLength(2);
    await run(noYes, auto, other, later(48));
    expect(asked).toHaveLength(3);
    expect(await run(model, {}, other, later(49))).toMatchObject({ outcome: "ran", made: 1 });
    say("do two");
    expect(await run(model, auto, other, later(50))).toMatchObject({ outcome: "ran", made: 1 });
});

test("a run that has nothing to ask keeps the question that got no yes", async () => {
    lines.push({ n: 1, text: "sign it", sure: "read" });
    const noYes: JudgeCall = async (ask) => {
        asked.push(ask);
        return { ok: false, stop: "waits", reason: "no yes", fix: null, asked: true };
    };
    const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
    const auto = { force: false };
    await run(noYes, auto);
    lines.push({ n: 2, text: "file it", sure: true });
    expect(await run(noYes, auto, CONFIG, later(1))).toMatchObject({ outcome: "ran", made: 1 });
    say("do two");
    expect(await run(noYes, auto, CONFIG, later(2))).toMatchObject({ outcome: "blocked" });
    expect(asked).toHaveLength(1);
});

test("the copy is refreshed before a run, and an old copy still reads", async () => {
    say("do one");
    await run();
    expect(refreshed).toBe(1);
    refresh = async () => {
        throw new Error("Teams is not here");
    };
    say("do two");
    expect(await run()).toMatchObject({
        outcome: "ran",
        made: 1,
        problem: expect.stringContaining("Teams is not here"),
    });
});

describe("the reader that the owner chose", () => {
    const by = (reader: Reader, about = ""): IntegrationConfig => ({ ...CONFIG, ai: { ...CONFIG.ai, reader, about } });

    test("is the one that is asked, with what matters to him; without a choice the integration says it", async () => {
        say("do one");
        await run(model, {}, by({ by: "proxy", model: "acme/small" }, "Only bills."));
        say("do two");
        await run();
        expect(asked.map(({ reader }) => reader)).toEqual([{ by: "proxy", model: "acme/small" }, { by: "account" }]);
        expect(asked.map(({ system }) => system.includes("Only bills."))).toEqual([true, false]);
        expect(asked[0]).toMatchObject({ integration: "chats", label: "Chats", does: "finds your tasks" });
        const day = `${formatLocalDate(NOW)} ${NOW.toLocaleDateString("en-US", { weekday: "short" })}`;
        expect(asked[0].task).toStartWith(`A row that begins with do is a task.\nToday is ${day}.`);
        expect(context.model).toBe("reads");
    });

    test("no model: what only a model can judge is counted, and the source knows that nobody reads", async () => {
        say("do one");
        lines.push({ n: 2, text: "sign it", sure: "read" });
        expect(await run(model, {}, by({ by: "off" }))).toMatchObject({ made: 1, counts: { "no-reader": 1 } });
        expect(titles()).toEqual(["sign it"]);
        expect([asked.length, today(), context.model]).toEqual([0, 0, "none"]);

        // A model that he chooses later reads what nobody read before.
        expect(await run()).toMatchObject({ made: 1, known: 1 });
        expect(titles()).toEqual(["sign it", "do one, please"]);
    });

    test("it knows who the owner is, unless he keeps his notes from it", async () => {
        say("do one");
        await run();
        say("do two");
        await run(model, {}, { ...CONFIG, ai: { ...CONFIG.ai, notes: false } });
        expect(asked.map(({ system }) => system.includes("He runs the shop."))).toEqual([true, false]);
        // A reader without a prompt answers yes or no to few words, so his notes are not in the task.
        expect(asked[0].task).not.toContain("He runs the shop.");
    });

    test("another account reads nothing again, and other words about him do", async () => {
        say("do one");
        await run();
        expect(await run(model, {}, by({ by: "jev", paid: true }))).toMatchObject({ read: 0 });
        expect(await run(model, {}, by({ by: "account" }, "Only bills."))).toMatchObject({ read: 1, known: 1 });
    });

    test("a look says that a model would read, and the source opens no text for it", async () => {
        say("do one");
        await run(model, { dryRun: true });
        expect(context.model).toBe("not-asked");
    });
});

describe("what a verdict adds", () => {
    const severities = () => db.query<{ severity: string | null }, []>("SELECT severity FROM items ORDER BY id").all();

    test("urgent is high, never critical, and a title that the model left out comes from the source", async () => {
        lines.push({ n: 1, text: "do it now", title: "Pay the bill" });
        const untitled: JudgeCall = async () => ({
            ok: true,
            reply: {
                lines: [{ ref: "m0", mine: true, title: null, due: null, urgent: true, reply: false, waits: false }],
            },
        });
        await run(untitled);
        expect(titles()).toEqual(["Pay the bill"]);
        expect(severities()).toEqual([{ severity: "high" }]);
    });

    test("a sure item gets its day and its urgency, and stays an item when the model says no", async () => {
        lines.push({ n: 1, text: "review by friday now", sure: "read" });
        await run();
        expect(asked[0].lines).toMatchObject([{ sure: true, text: "review by friday now" }]);
        expect(titles()).toEqual(["review by friday now"]);
        expect(severities()).toEqual([{ severity: "high" }]);
        expect(db.query("SELECT json_extract(fields, '$.due') AS due FROM items").get()).toEqual({ due: "2027-01-01" });
    });

    test("a sure item never waits for the model", async () => {
        lines.push({ n: 1, text: "sign it", sure: "read" });
        expect(await run(stops("waits"))).toMatchObject({ outcome: "blocked", problem: "it waits", made: 1 });
        expect(titles()).toEqual(["sign it"]);
        expect(await run()).toMatchObject({ read: 0, made: 0 });
    });

    test("the source hears what became of its earlier items, also of the page before in the same run", async () => {
        say("do one", "do two", "do three");
        await run();
        db.run("UPDATE items SET state = 'dropped' WHERE title LIKE 'do one%'");
        db.run("UPDATE items SET state = 'open' WHERE title LIKE 'do two%'");
        await run();
        expect(context.outcomes.sort()).toEqual([
            ["1", "dropped"],
            ["2", "open"],
            ["3", "waits"],
        ]);

        say("do four", "do five");
        await run(model, { limit: 1 });
        expect(context.outcomes).toContainEqual(["4", "waits"]);
    });
});

test("the question and the answer: one JSON row for each line, and only a real day is a day", () => {
    // The model gets the day of this Mac, so the time is one of this Mac too.
    const noon = new Date(2026, 11, 30, 12).toISOString();
    const prompt = judgePrompt([
        { place: "Alice", at: noon, text: 'a "quoted"\nline', before: "earlier" },
        { place: "Bob", at: noon, text: "b" },
    ]);
    const rows = prompt.split("\n").map((row) => SafeJSON.parse(row, { strict: true }));
    expect(rows).toEqual([
        { ref: "m0", place: "Alice", at: "2026-12-30 Wed", text: 'a "quoted"\nline', before: "earlier" },
        { ref: "m1", place: "Bob", at: "2026-12-30 Wed", text: "b" },
    ]);

    const calm = { urgent: false, reply: false, waits: false };
    const reply = {
        lines: [
            { ref: "m0", mine: true, title: "call", due: "next friday", ...calm },
            { ref: "m1", mine: true, title: "  ", due: null, ...calm },
            { ref: "m9", mine: true, title: "invented", due: null, ...calm },
        ],
    };
    expect(verdictsOf(reply, 3)).toEqual([
        { mine: true, title: "call", due: null, ...calm },
        { mine: true, title: null, due: null, ...calm },
        null,
    ]);
});
