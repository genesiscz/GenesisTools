import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { z } from "zod";
import type { Connector } from "../connectors/types";
import { callWork } from "../handlers";
import { runNotifyOnce } from "../notify";
import type { LegacyHandoffs } from "../ports";
import { itemEndedByEventAt, READ_CAP, showItem, triage, workerOf } from "../read";
import { loadWorkRules } from "../rules/load";
import { type WorkContext, write } from "../service";
import { applyChange } from "../store/apply";
import { openWorkDb } from "../store/db";
import { type IntakeEntry, itemOfEntry } from "../store/decide";
import { selectItem } from "../store/rows";
import { ORIGIN_ALSO_SQL, ORIGIN_KEY_SQL } from "../store/schema";
import { sqlView } from "../store/view";
import { armedItems, runTriggersOnce, TRIGGER_ACTOR, triggerStates } from "../triggers/run";
import { DEFAULT_TRIGGER_SETTINGS, type TriggerKind, type TriggerPort } from "../triggers/types";
import { defineIntegration, defineIntegrations } from "./define";
import { intakeRun, integrationOff, integrations, integrationUse, readers } from "./doors";
import { type IntakeDeps, type IntakeOptions, intakeActor, runIntake } from "./run";
import { configOf, integrationsDocument, withChange } from "./settings";
import type { IntegrationConfig, Reader, ReaderOption } from "./shapes";
import { intakeStore } from "./state";
import type { Finding, Integration, Watch } from "./types";

interface Note {
    n: number;
    scope: string | null;
    at: string;
    findings: Finding<never>[];
}

const DELIVERY: WorkContext["ports"]["delivery"] = {
    place: async () => null,
    deliver: async () => ({ outcome: "unknown", to: null, at: "" }),
};
const NOW = new Date("2026-12-31T12:00:00.000Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

let db: Database;
let notes: Note[];
let unreadable: string[];
let reads: number;

/** A source over an array: `n` is the order of arrival. */
const source: Integration<"notes"> = defineIntegration({
    id: "notes",
    label: "Notes",
    glyph: "note",
    privacy: "work",
    settings: z.object({ me: z.string().default("alice") }),
    reads: {
        everyMinutes: 5,
        scopes: "named",
        cursor: z.object({ n: z.number() }),
        async read({ cursor, limit }) {
            reads++;
            const rest = notes.filter(({ n }) => n > (cursor?.n ?? 0));
            const things = rest.slice(0, limit).map((note) => ({
                id: `note-${note.n}`,
                after: { n: note.n },
                scope: note.scope,
                at: note.at,
                raw: note,
            }));
            const end = things.at(-1)?.after ?? null;
            return { kind: "page", things, unreadable, end, more: rest.length > limit };
        },
        find: ({ findings }) => findings,
    },
});

/** One that a model could read for. */
const letters = defineIntegration({
    id: "letters",
    label: "Letters",
    glyph: "mail",
    privacy: "personal",
    settings: z.object({}),
    reads: {
        everyMinutes: 5,
        scopes: "named",
        cursor: z.object({}),
        ai: { by: "account", does: "finds the letters that need you", task: "Each row is a letter." },
        read: async () => ({ kind: "page", things: [], unreadable: [], end: null, more: false }),
        find: () => [],
    },
});

function item(id: string, extra: Partial<Extract<Finding<never>, { kind: "item" }>> = {}): Finding<never> {
    return {
        kind: "item",
        id,
        title: `do ${id}`,
        type: "todo",
        said: { who: null, place: "Design", quote: null, link: null, remote: null, at: "2026-12-30T09:00:00.000Z" },
        ...extra,
    };
}

function note(findings: Finding<never>[], extra: Partial<Note> = {}): void {
    notes.push({ n: notes.length + 1, scope: "web", at: "2026-12-30T09:00:00.000Z", findings, ...extra });
}

const CONFIG: IntegrationConfig = {
    enabled: true,
    project: "Home",
    from: "2026-12-17",
    scopes: { web: { project: "Shop", from: "2026-12-17" } },
    settings: {},
    ai: { callsPerDay: 40, about: "", notes: true },
    approvals: {},
};

function ctx(extra: Partial<WorkContext> = {}): WorkContext {
    return {
        db,
        actor: intakeActor("notes"),
        project: "Home",
        ports: { delivery: DELIVERY },
        now: () => NOW.toISOString(),
        ...extra,
    };
}

const owner = () =>
    ctx({ actor: { ...intakeActor("notes"), kind: "owner", harness: "claude", sessionId: "owner-session" } });

function deps(extra: Partial<IntakeDeps> = {}): IntakeDeps {
    return {
        store: intakeStore(db),
        config: CONFIG,
        isLocal: () => true,
        holds: (entry) => itemOfEntry("notes", entry, sqlView(db)) !== null,
        async takeIn(command) {
            const reply = await write(ctx(), command);

            if (!reply.ok) {
                throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
            }

            const made = intakeStore(db).made(reply.data.changes);
            return { made, known: command.entries.length - made };
        },
        judge: null,
        notes: async () => "",
        owner: "run-1",
        now: () => NOW,
        ...extra,
    };
}

const run = (extra: Partial<IntakeDeps> = {}, options: Partial<IntakeOptions> = {}) =>
    runIntake(source, deps(extra), {
        since: null,
        force: true,
        dryRun: false,
        signal: AbortSignal.timeout(5000),
        pages: 10,
        rest: false,
        limit: 10,
        ...options,
    });

const items = () =>
    db
        .query<{ id: string }, []>("SELECT id FROM items ORDER BY created_ts, rank")
        .all()
        .map(({ id }) => selectItem(db, id)!);

beforeEach(() => {
    db = openWorkDb(":memory:");
    notes = [];
    unreadable = [];
    reads = 0;
});

afterEach(() => db.close());

describe("one pass", () => {
    test("files a fact once, as a spotted item with its origin, whatever becomes of the item", async () => {
        note([item("1#a", { due: "2027-01-05", waitsFor: "Bob" })]);
        expect(await run()).toMatchObject({ outcome: "ran", read: 1, made: 1, known: 0 });

        const [made] = items();
        expect(made).toMatchObject({ state: "spotted", type: "todo", project: "Shop", title: "do 1#a" });
        expect(made.fields).toMatchObject({
            origin: { key: "notes:1#a", label: "Notes", glyph: "note", place: "Design" },
            due: "2027-01-05",
            waitingFor: { who: "Bob", what: "other", since: NOW.toISOString() },
        });

        expect((await write(owner(), { verb: "drop", refs: [made.id], why: "no" })).ok).toBe(true);
        note([item("1#a", { title: "said again, in other words" })]);
        expect(await run()).toMatchObject({ read: 1, made: 0, known: 1 });
        expect(items().map(({ title, state }) => [title, state])).toEqual([["do 1#a", "dropped"]]);
    });

    test("knows a fact by a key it had before, and by a ticket that somebody paired by hand", async () => {
        const said = { who: null, place: "Design", quote: null, link: null, at: "2026-12-30T09:00:00.000Z" };
        note([item("old#a")]);
        await run();
        const [first] = items();
        applyChange(db, {
            v: 1,
            ts: NOW.toISOString(),
            item: first.id,
            actor: intakeActor("notes"),
            kind: "paired",
            origin: { via: "connector", id: "notes" },
            payload: {
                pairing: {
                    item: first.id,
                    connector: "notes",
                    remoteKey: "T-7",
                    born: "remote",
                    origin: {},
                    state: "in-sync",
                    updatedTs: NOW.toISOString(),
                },
            },
        });
        note([
            item("new#a", { formerly: ["old#a"] }),
            item("ticket", { said: { ...said, remote: "T-7" } }),
            item("other", { said: { ...said, remote: "T-8" } }),
        ]);
        expect(await run()).toMatchObject({ made: 1, known: 2 });
    });

    test("a recording that was joined first keeps the keys of its parts, in the same page and later", async () => {
        const joined = item("joined#a", { formerly: ["part1#a", "part2#a"] });
        note([joined, item("part1#a")]);
        expect(await run()).toMatchObject({ made: 1 });
        note([item("part2#a")]);
        expect(await run()).toMatchObject({ made: 0, known: 1 });
        expect(items()).toHaveLength(1);
    });

    test("a part, then the joined recording, then its other part are one fact, also in one run", async () => {
        const facts = [item("part1#b"), item("joined#b", { formerly: ["part1#b", "part2#b"] }), item("part2#b")];

        for (const [at, fact] of facts.entries()) {
            note([fact]);
            expect(await run()).toMatchObject({ made: at === 0 ? 1 : 0, known: at === 0 ? 0 : 1 });
        }

        const [first] = items();
        expect(first.fields.origin).toMatchObject({ key: "notes:part1#b", also: ["notes:joined#b", "notes:part2#b"] });
        expect(first).toMatchObject({ title: "do part1#b", state: "spotted" });

        // The same three in one page, and none of them takes a key that another item holds.
        const other = ["part1#c", "joined#c", "part2#c"];
        note([item(other[0]), item(other[1], { formerly: [other[0], other[2], "part1#b"] }), item(other[2])]);
        expect(await run()).toMatchObject({ made: 1, known: 2 });
        expect(items()[1].fields.origin?.also).toEqual(["notes:joined#c", "notes:part2#c"]);
        expect(items()).toHaveLength(2);
    });

    test("what does not read is counted, and what stands beside it is filed", async () => {
        unreadable = ["cut", "cut", "old"];
        note([item("1#a")]);
        expect(await run()).toMatchObject({ outcome: "ran", read: 3, made: 1, counts: { "not-readable": 2 } });
    });

    test("cuts a long title and place, keeps each on one line, and leaves out a due day that is no day", async () => {
        const said = { who: null, quote: null, link: null, remote: null, at: "2026-12-30T09:00:00.000Z" };
        note([
            item("1#a", { title: "t".repeat(500), said: { ...said, place: "p".repeat(500) }, due: "soon" }),
            item("1#b", { title: "one\n  w_forged  bug\ttwo ", said: { ...said, place: "Design\nroom" } }),
            item("1#c", { title: " \n " }),
        ]);
        expect(await run()).toMatchObject({ made: 2, counts: { "no-title": 1, "bad-due": 1 } });
        const [long, lines] = items();
        expect([long.title.length, long.fields.origin?.place.length, long.fields.due]).toEqual([200, 200, undefined]);
        expect([lines.title, lines.fields.origin?.place]).toEqual(["one w_forged bug two", "Design room"]);
    });

    test("counts what it leaves out, once for each thing, and names the scopes nobody named", async () => {
        note([item("1#a")], { scope: "private" });
        note([item("2#a")], { scope: null });
        note([item("3#a")], { at: "2026-12-01T09:00:00.000Z" });
        note([
            { kind: "withheld", id: "4#a", why: "unknown-person" },
            { kind: "withheld", id: "4#a", why: "unknown-person" },
            { ...item("4#b"), kind: "maybe", text: "maybe" } as Finding<never>,
            item("4#c", {
                said: { who: null, place: "", quote: null, link: null, remote: null, at: "2026-12-30T09:00:00.000Z" },
            }),
        ]);
        expect(await run()).toMatchObject({
            read: 4,
            made: 0,
            unnamed: ["private"],
            counts: {
                "scope-not-named": 2,
                "before-first-day": 1,
                "unknown-person": 1,
                "no-reader": 1,
                "bad-place": 1,
            },
        });
        expect(items()).toEqual([]);
    });

    test("a run that lost its lease after the write files nothing twice", async () => {
        note([item("1#a")]);
        const store = intakeStore(db);
        const lost = await run({ store: { ...store, advance: () => false } });
        expect(lost).toMatchObject({ outcome: "failed", made: 1 });
        expect(await run()).toMatchObject({ outcome: "ran", made: 0, known: 1 });
        expect(intakeStore(db).peek("notes")).toMatchObject({ failures: 0, problem: null });
    });

    test("a second run stays out while the first one holds the lease, and gets it when the lease is old", async () => {
        intakeStore(db).take("notes", { owner: "run-0", now: NOW, since: null });
        // A run that was killed holds it too, so the answer says when it ends.
        expect(await run()).toMatchObject({ outcome: "busy", until: minutes(5).toISOString() });
        expect((await run({ now: () => minutes(6) })).outcome).toBe("ran");
    });

    test("a source that throws is a failed run, and the next run starts at the same place", async () => {
        note([item("1#a")]);
        const broken = await run({ takeIn: () => Promise.reject(new Error("disk full")) });
        expect(broken).toMatchObject({ outcome: "failed", problem: "disk full", made: 0 });
        expect(intakeStore(db).peek("notes")).toMatchObject({ failures: 1, cursor: null });
        expect(await run()).toMatchObject({ made: 1 });
    });

    test("is due half a tick early, counted from the start of the last run", async () => {
        const at = (n: number) => run({ now: () => minutes(n) }, { force: false });
        expect((await at(0)).outcome).toBe("ran");
        expect((await at(2)).outcome).toBe("not-due");
        expect((await at(4.9)).outcome).toBe("ran");
    });

    test("a run before its time still says that the last one stood still, and since when is kept", async () => {
        const broken = { takeIn: () => Promise.reject(new Error("disk full")) };
        note([item("1#a")]);

        // The first failures are tried again at once; after them it waits for its time.
        for (const minute of [0, 5, 10, 15]) {
            await run({ ...broken, now: () => minutes(minute) });
        }

        const early = await run({ now: () => minutes(16) }, { force: false });
        expect(early).toMatchObject({ outcome: "not-due", problem: "disk full" });
        expect(intakeStore(db).stop("notes")?.from).toBe(minutes(0).toISOString());
        await run({ now: () => minutes(20) });
        expect(intakeStore(db).stop("notes")).toBeNull();
        expect(intakeStore(db).stops({ from: minutes(0), to: minutes(60) })).toMatchObject([
            { outcome: "failed", to: minutes(20).toISOString() },
        ]);
    });
});

describe("the first day and the cursor", () => {
    test("a day that somebody named is kept until the read reached the end", async () => {
        for (const id of ["a", "b", "c"]) {
            note([item(id)], { at: "2026-11-05T09:00:00.000Z" });
        }

        expect(await run()).toMatchObject({ made: 0, counts: { "before-first-day": 3 } });
        expect(await run({}, { since: "2026-11-01", pages: 1, limit: 2 })).toMatchObject({ made: 2 });
        expect(await run({}, { limit: 2 })).toMatchObject({ made: 1 });
        expect(intakeStore(db).peek("notes").since).toBeNull();
        note([item("d")], { at: "2026-11-05T09:00:00.000Z" });
        expect(await run()).toMatchObject({ made: 0, counts: { "before-first-day": 1 } });
    });

    test("a change of scopes, also by hand in the file, reads again what the old ones passed over", async () => {
        note([item("1#a")], { scope: "app" });
        expect(await run()).toMatchObject({ made: 0 });
        expect(await run()).toMatchObject({ read: 0 });
        const scopes = { ...CONFIG.scopes, app: { project: "App", from: "2026-12-17" } };
        expect(await run({ config: { ...CONFIG, scopes } })).toMatchObject({ read: 1, made: 1 });
    });

    test("a change of the settings reads again too", async () => {
        note([item("1#a")]);
        await run();
        expect(await run()).toMatchObject({ read: 0 });
        expect(await run({ config: { ...CONFIG, settings: { me: "bob" } } })).toMatchObject({ read: 1, known: 1 });
    });
});

describe("a dry run", () => {
    test("goes through every page, leaves out what the store holds, and writes nothing", async () => {
        note([item("1#a")]);
        await run();
        note([item("2#a")]);
        note([item("2#a"), item("3#a")]);
        const before = db.query("SELECT * FROM intake_state").all();
        const report = await run({ config: { ...CONFIG, from: "2026-12-18" } }, { dryRun: true, limit: 1 });
        // Known: the one in the store, and the second time that this run meets "2#a".
        expect(report).toMatchObject({ made: 0, known: 2, read: 3 });
        expect(report.preview.map(({ title }) => title)).toEqual(["do 2#a", "do 3#a"]);
        expect(db.query("SELECT * FROM intake_state").all()).toEqual(before);
        expect(items()).toHaveLength(1);
    });

    test("before a setup it names what there is to pick from, and the command that sets it up", async () => {
        note([item("1#a")]);
        const report = await run({ config: null }, { dryRun: true });
        expect(report).toMatchObject({ outcome: "blocked", unnamed: ["web"], made: 0 });
        expect(report.fix?.command).toContain("--enabled true --project <project> --scopes");
        expect(await run({ config: null })).toMatchObject({ outcome: "off", read: 0 });
        expect(items()).toEqual([]);
    });

    test("of one that the owner turned off, it names the places and opens none", async () => {
        note([item("1#a")]);
        await run();
        const report = await run({ config: { ...CONFIG, enabled: false } }, { dryRun: true });
        expect(report).toMatchObject({ outcome: "blocked", unnamed: ["web"], preview: [], known: 0 });
        expect(report.problem).toContain("It is off");
        expect(report.fix?.command).toEndWith("--enabled true");
        reads = 0;
        expect(await run({ config: { ...CONFIG, enabled: false } })).toMatchObject({ outcome: "off" });
        expect(reads).toBe(0);
    });
});

describe("a source that cannot read says why, and how to fix it", () => {
    const cases: [name: string, config: Partial<IntegrationConfig>, extra: Partial<IntakeDeps>, fix: string][] = [
        ["the settings do not fit", { settings: { me: 7 } }, {}, "--settings"],
        ["its project is on a server", {}, { isLocal: () => false }, "--project"],
    ];

    test.each(cases)("%s", async (_name, config, extra, fix) => {
        const report = await run({ config: { ...CONFIG, ...config }, ...extra });
        expect(report).toMatchObject({ outcome: "blocked", read: 0 });
        expect(report.fix?.command).toContain(fix);
        expect(intakeStore(db).peek("notes").problem).toBe(report.problem);
        expect(reads).toBe(0);
    });

    test("with no scope named, a run by hand lists the names and files nothing, and the task reads nothing", async () => {
        note([item("1#a")]);
        note([item("2#a")], { scope: "app" });
        const config = { ...CONFIG, scopes: {} };
        const byHand = await run({ config });
        expect(byHand).toMatchObject({ outcome: "blocked", unnamed: ["app", "web"], made: 0 });
        expect(byHand.fix?.command).toContain("--scopes");
        expect(await run({ config, now: () => minutes(5) }, { force: false })).toMatchObject({
            outcome: "blocked",
            read: 0,
        });
        expect(reads).toBe(1);
        expect(await run()).toMatchObject({ outcome: "ran", made: 1 });
    });

    test("a saved position that does not parse waits for a day from a person", async () => {
        note([item("1#a")]);
        await run();
        db.run("UPDATE intake_state SET cursor = '{\"line\":4}'");
        const report = await run();
        expect(report.outcome).toBe("blocked");
        expect(report.fix?.command).toContain("--since");
        expect(await run({}, { since: "2026-12-20" })).toMatchObject({ outcome: "ran", known: 1 });
    });

    test("a scope whose project is on a server files into the integration's own project", async () => {
        note([item("1#a")]);
        await run({ isLocal: (project) => project === "Home" });
        expect(items()[0].project).toBe("Home");
    });
});

describe("the event outside that ends an item", () => {
    const doc: TriggerKind = {
        id: "doc",
        label: "Doc",
        events: [{ id: "signed", label: "is signed" }],
        network: true,
        accepts: (input) => input.startsWith("https://"),
        normalize: async (input) =>
            input.startsWith("https://") ? { ok: true, target: input, label: input } : { ok: false, error: "no page" },
        observe: async () => ({ ok: true, snapshot: "", fired: null }),
    };
    const page = "https://docs.example.com/7";

    /** One item that waits for the event, and what the triggers run writes when it comes. */
    async function filed(watch: Partial<Watch<"doc">> = {}) {
        const signs = defineIntegration({
            id: "notes",
            label: "Notes",
            glyph: "note",
            privacy: "work",
            settings: z.object({}),
            evidence: { doc },
            reads: {
                everyMinutes: 5,
                scopes: "named",
                cursor: z.object({ n: z.number() }),
                read: async () => {
                    const at = "2026-12-30T09:00:00.000Z";
                    const things = [{ id: "1", after: { n: 1 }, scope: "web", at, raw: null }];
                    return { kind: "page", things, unreadable: [], end: { n: 1 }, more: false };
                },
                find: () => [
                    {
                        kind: "item",
                        id: "1",
                        title: "sign it",
                        type: "task",
                        said: {
                            who: null,
                            place: "Docs",
                            quote: null,
                            link: page,
                            remote: null,
                            at: "2026-12-30T09:00:00.000Z",
                        },
                        watch: { kind: "doc", target: page, on: "signed", effect: "finish", ...watch },
                    },
                ],
            },
        });
        const options = {
            since: null,
            force: true,
            dryRun: false,
            signal: AbortSignal.timeout(5000),
            pages: 1,
            rest: false,
            limit: 5,
        };
        const report = await runIntake(signs, deps(), options);
        return { report, item: items()[0] };
    }

    const fire = (ref: string, rules?: WorkContext["rules"]) =>
        write(ctx({ actor: TRIGGER_ACTOR, ...(rules !== undefined ? { rules } : {}) }), {
            verb: "trigger-fired",
            ref,
            trigger: "r1",
            event: "signed",
            text: "doc 7 was signed",
        });
    const now = (id: string) => selectItem(db, id);
    const proofs = (id: string) =>
        db
            .query<{ text: string }, [string]>(
                "SELECT json_extract(payload, '$.proof.text') AS text FROM changes WHERE item = ? AND kind = 'moved' AND text NOT NULL"
            )
            .all(id)
            .map(({ text }) => text);

    test("the intake arms it, and the event finishes the item once, with itself as the proof", async () => {
        const { item } = await filed();
        expect(item.fields.triggers).toEqual([
            { id: "r1", kind: "doc", target: page, on: "signed", effect: "finish", addedTs: NOW.toISOString() },
        ]);
        expect((await write(owner(), { verb: "accept", refs: [item.id] })).ok).toBe(true);
        expect((await fire(item.id)).ok).toBe(true);
        expect(now(item.id)?.state).toBe("done");
        expect(proofs(item.id)).toEqual([`auto: [doc 7 was signed](${page})`]);
        expect(showItem(db, item.id)?.eventEnded).toBe(NOW.toISOString());
        expect(itemEndedByEventAt(db, item.id)).toBe(NOW.toISOString());
        const ended = async (since: Date, page: { order?: "updated"; limit?: number } = {}) => {
            const fields = ["ref", "eventEnded", "reopenTells"];
            return callWork(
                "list",
                { state: ["done"], byEvent: true, since: since.toISOString(), fields, ...page },
                {
                    ctx: ctx({ actor: TRIGGER_ACTOR }),
                    call: {},
                    alive: async () => null,
                    context: async () => {
                        throw new Error("a list needs no context report");
                    },
                }
            );
        };
        expect(await ended(NOW)).toMatchObject({
            ok: true,
            data: [{ ref: item.id, eventEnded: NOW.toISOString(), reopenTells: false }],
        });
        expect(await ended(new Date(NOW.getTime() + 1000))).toMatchObject({ ok: true, data: [] });
        // A later change of the item does not move when the event ended it.
        const later = new Date(NOW.getTime() + 3_600_000);
        expect(
            (await write(ctx({ now: () => later.toISOString() }), { verb: "edit", ref: item.id, title: "sign it now" }))
                .ok
        ).toBe(true);
        expect(await ended(new Date(NOW.getTime() + 1000))).toMatchObject({ ok: true, data: [] });

        // A newer item that a person finished takes no place of the page.
        const own = await write(owner(), { verb: "add", type: "task", project: "Home", title: "Done by hand" });
        const hand = own.ok ? own.data.items[0].id : "";
        const newest = { ...owner(), now: () => new Date(NOW.getTime() + 7_200_000).toISOString() };
        expect((await write(newest, { verb: "finish", ref: hand, proof: "done" })).ok).toBe(true);
        expect(await ended(NOW, { order: "updated", limit: 1 })).toMatchObject({ ok: true, data: [{ ref: item.id }] });
        // The event did no work, so the item names no worker and a reopen sends it no message.
        expect([now(item.id)?.worker, workerOf(db, item.id)]).toEqual([undefined, null]);
        expect(now(item.id)?.fields.triggers).toBeUndefined();
        expect(await fire(item.id)).toMatchObject({ ok: true, data: { noop: true } });

        // The undo: the owner opens it again, and no trigger is left that could close it once more.
        expect((await write(owner(), { verb: "reopen", ref: item.id, why: "not yet" })).ok).toBe(true);
        expect(now(item.id)?.state).toBe("reopened");
        expect(showItem(db, item.id)?.eventEnded).toBeUndefined();
        expect(itemEndedByEventAt(db, item.id)).not.toBeNull();
        expect(armedItems(db)).toEqual([]);

        // Finished again by hand: done, and no event ended it.
        expect((await write(owner(), { verb: "finish", ref: item.id, proof: "signed by hand" })).ok).toBe(true);
        expect(await ended(NOW)).toMatchObject({ ok: true, data: [] });
    });

    const listedByEvent = (params: Record<string, unknown>) =>
        callWork(
            "list",
            { state: ["done"], byEvent: true, ...params },
            {
                ctx: ctx({ actor: TRIGGER_ACTOR }),
                call: {},
                alive: async () => null,
                context: async () => {
                    throw new Error("a list needs no context report");
                },
            }
        );

    test("the event is a condition of the query: no number of finishes by hand pushes an item off the page", async () => {
        const { item } = await filed();
        await write(owner(), { verb: "accept", refs: [item.id] });
        await fire(item.id);
        const own = await write(owner(), { verb: "add", type: "task", project: "Home", title: "Done by hand" });
        const hand = own.ok ? own.data.items[0].id : "";
        expect((await write(owner(), { verb: "finish", ref: hand, proof: "done" })).ok).toBe(true);
        // Older than the event's item, and as many as one read takes.
        db.run("CREATE TEMP TABLE one AS SELECT * FROM items WHERE id = ?", [hand]);
        db.transaction(() => {
            for (let index = 0; index < READ_CAP; index += 1) {
                db.run("UPDATE one SET id = ?, created_ts = '2000-01-01T00:00:00Z'", [`w_hand${index}`]);
                db.run("INSERT INTO items SELECT * FROM one");
            }
        })();

        expect(await listedByEvent({ fields: ["ref"], limit: 1 })).toMatchObject({ data: [{ ref: item.id }] });
    });

    test("a proof that was edited decides, as it does for one item", async () => {
        const { item } = await filed();
        await fire(item.id);
        db.run(
            `INSERT INTO changes (v, ts, item, actor, kind, payload, origin)
             SELECT v, ts, item, actor, 'proof-edited', json_object('finish', seq, 'text', 'signed by hand'), origin
             FROM changes WHERE item = ? AND kind = 'moved' AND json_type(payload, '$.proof.text') = 'text'`,
            [item.id]
        );

        expect(itemEndedByEventAt(db, item.id)).toBeNull();
        expect(await listedByEvent({ fields: ["ref"] })).toMatchObject({ ok: true, data: [] });
    });

    test("a row, its end and its revision come from one moment, also when another process writes meanwhile", async () => {
        const path = join(makeTempDir("work-snapshot"), "work.db");
        db = openWorkDb(path);
        const { item } = await filed();
        await fire(item.id);
        const rev = now(item.id)?.rev;
        const other = openWorkDb(path);
        const real = db.query.bind(db);
        let wrote = false;
        const spy = spyOn(db, "query").mockImplementation(((sql: string) => {
            // The first read of a journal: the rows are read, their revisions and ends are not.
            if (!wrote && sql.includes("FROM changes") && !sql.includes("FROM items")) {
                wrote = true;
                other.run("UPDATE items SET rev = rev + 100 WHERE id = ?", [item.id]);
            }

            return real(sql);
        }) as typeof db.query);

        try {
            expect(await listedByEvent({ fields: ["ref", "rev", "eventEnded"] })).toMatchObject({
                data: [{ ref: item.id, rev, eventEnded: NOW.toISOString() }],
            });
            expect(wrote).toBe(true);
        } finally {
            spy.mockRestore();
            other.close();
        }
    });

    test("an item a session claimed says that a reopen will message it", async () => {
        const { item } = await filed();
        expect((await write(owner(), { verb: "accept", refs: [item.id] })).ok).toBe(true);
        expect((await write(owner(), { verb: "claim", ref: item.id })).ok).toBe(true);
        expect((await fire(item.id)).ok).toBe(true);
        expect(showItem(db, item.id)).toMatchObject({ eventEnded: NOW.toISOString(), reopenTells: true });
        const listed = await callWork(
            "list",
            { state: ["done"], byEvent: true, fields: ["reopenTells"] },
            {
                ctx: ctx({ actor: TRIGGER_ACTOR }),
                call: {},
                alive: async () => null,
                context: async () => {
                    throw new Error("a list needs no context report");
                },
            }
        );
        expect(listed).toMatchObject({ ok: true, data: [{ reopenTells: true }] });
    });

    test("an item that nobody accepted ends here too, and still counts as not accepted", async () => {
        const { item } = await filed();
        await fire(item.id);
        expect(now(item.id)?.state).toBe("done");
        expect(sqlView(db).accepted(item.id)).toBe(false);
    });

    test("a close check is a question for a person, so the item waits for the owner with the proof", async () => {
        const { item } = await filed();
        const closeCheck = { text: "does it look right?" };
        expect((await write(owner(), { verb: "edit", ref: item.id, closeCheck })).ok).toBe(true);
        await fire(item.id);
        expect(now(item.id)?.state).toBe("fixed");
        expect(proofs(item.id)).toHaveLength(1);
    });

    test("the notice of an ended item says that it is done, and a note only that its trigger fired", async () => {
        const titles: string[] = [];
        const tell = () =>
            runNotifyOnce({
                db,
                loadRules: (location) =>
                    loadWorkRules({ ...location, configPath: join(makeTempDir("work-notices"), "none.json") }),
                inbox: async ({ action, title }) => void (action === "triggered" && titles.push(title)),
            });
        await tell();
        const { item } = await filed();
        await fire(item.id);
        await tell();
        expect(titles).toEqual([`task ${item.id} is done: its event came`]);
    });

    test("the effect note only tells", async () => {
        const { item } = await filed({ effect: "note" });
        await fire(item.id);
        expect(now(item.id)?.state).toBe("spotted");
        expect(now(item.id)?.fields.triggers).toBeUndefined();
    });

    const triggers = (integrationOff: (id: string) => boolean, outcome: "fired" | "held" = "fired") => {
        const signed: TriggerKind = {
            ...doc,
            observe: async () => ({ ok: true, snapshot: "s", fired: { event: "signed", text: "signed" } }),
        };
        const port: TriggerPort = {
            kinds: () => [signed],
            power: async () => "ac",
            scheduled: async () => true,
            install: () => Promise.reject(new Error("not used")),
            uninstall: () => Promise.reject(new Error("not used")),
        };
        return runTriggersOnce({
            db,
            port,
            settings: DEFAULT_TRIGGER_SETTINGS,
            now: NOW,
            dryRun: false,
            force: true,
            deadlineMs: 60_000,
            integrationOff,
            fire: async () => outcome,
        });
    };

    test("the armed trigger waits while its integration is off, and a person's own trigger does not", async () => {
        const { item } = await filed();
        const off = await triggers((id) => id === "notes");
        expect(off).toMatchObject({ checked: 0, skipped: [{ reason: "integration-off", count: 1 }] });

        const own = { verb: "trigger", ref: item.id, def: { kind: "doc", target: `${page}8`, on: "signed" } } as const;
        expect((await write(owner(), { ...own, def: { ...own.def, effect: "finish" } })).ok).toBe(true);
        expect((await triggers(() => true)).fired).toHaveLength(1);
        expect((await triggers(() => false)).skipped).toEqual([]);
    });

    test("a firing that the old handoff log does not take keeps the trigger and waits an hour", async () => {
        const { item } = await filed();
        const report = await triggers(() => false, "held");
        expect(report.failed).toMatchObject([{ item: item.id, trigger: "r1" }]);
        expect(triggerStates(db).get(`${item.id} r1`)?.next_check_ts).toBe(minutes(60).toISOString());
        expect(now(item.id)?.fields.triggers).toHaveLength(1);
    });

    test("a task of a handoff in the old log is ticked there, or the trigger stays", async () => {
        const { item } = await filed();
        expect((await write(owner(), { verb: "accept", refs: [item.id] })).ok).toBe(true);
        expect((await write(owner(), { verb: "handoff", title: "follow-up", from: [item.id] })).ok).toBe(true);
        const written: string[] = [];
        let takes = false;
        const legacy: LegacyHandoffs = {
            write: async (action) => {
                written.push(action.action);
                return { ok: true };
            },
            check: async (actions) => actions.map(() => (takes ? { ok: true } : { ok: false, error: "no claim" })),
        };
        const firing = () =>
            write(ctx({ actor: TRIGGER_ACTOR, ports: { delivery: DELIVERY, legacy } }), {
                verb: "trigger-fired",
                ref: item.id,
                trigger: "r1",
                event: "signed",
                text: "doc 7 was signed",
            });

        expect(await firing()).toMatchObject({ ok: false, diagnostics: [{ code: "LEGACY_REFUSED" }] });
        expect(now(item.id)?.fields.triggers).toHaveLength(1);

        takes = true;
        expect((await firing()).ok).toBe(true);
        expect(written).toEqual(["check_task"]);
        expect(now(item.id)?.fields.triggers).toBeUndefined();
    });

    test("a watch that its kind cannot read is counted, and the item is filed without it", async () => {
        const { report, item } = await filed({ target: "page seven" });
        expect(report).toMatchObject({ made: 1, counts: { "bad-watch": 1 } });
        expect(item.fields.triggers).toBeUndefined();
    });
});

test("triage offers a find for a drop after a week with no change, and never what somebody spotted on purpose", async () => {
    const entry = (key: string): IntakeEntry => ({
        title: key,
        type: "todo",
        project: "Shop",
        formerly: [],
        origin: {
            key: `notes:${key}`,
            label: "Notes",
            glyph: "note",
            who: null,
            place: "Design",
            quote: null,
            link: null,
            remote: null,
            at: NOW.toISOString(),
        },
    });
    await write(ctx(), { verb: "take-in", integration: "notes", entries: [entry("found"), entry("spotted")] });
    // The same row with no origin is what an agent spots.
    db.run("UPDATE items SET fields = json_remove(fields, '$.origin') WHERE title = 'spotted'");

    const groups = async (days: number) => {
        const rows = await triage(db, "Shop", async () => null, minutes(days * 1440));
        return Object.fromEntries(rows.map(({ title, group }) => [title, group]));
    };
    expect(await groups(6)).toEqual({ found: "spotted", spotted: "spotted" });
    expect(await groups(8)).toEqual({ found: "found-untouched", spotted: "spotted" });

    const [offered] = (await triage(db, "Shop", async () => null, minutes(8 * 1440))).filter(
        ({ group }) => group === "found-untouched"
    );
    expect(offered?.next.map(({ call }) => call?.method)).toEqual(["drop", "accept"]);
    expect(offered?.state).toBe("spotted");
});

test("only the intake reaches take-in", async () => {
    const entry: IntakeEntry = {
        title: "forged",
        type: "todo",
        project: "Shop",
        formerly: [],
        origin: {
            key: "notes:x",
            label: "Notes",
            glyph: "note",
            who: null,
            place: "Design",
            quote: null,
            link: null,
            remote: null,
            at: NOW.toISOString(),
        },
    };
    const reply = await write(owner(), { verb: "take-in", integration: "notes", entries: [entry] });
    expect(reply).toMatchObject({ ok: false, diagnostics: [{ code: "ROLE_REFUSED" }] });
    expect(items()).toEqual([]);
});

describe("through the methods", () => {
    const agent = (extra: Partial<WorkContext> = {}, table: Integration[] = [source, letters]) => {
        const path = join(makeTempDir("work-integrations"), "integrations.json");
        const port = {
            call: () => Promise.reject(new Error("not used")),
            problem: async (reader: Reader) => ("paid" in reader || reader.by !== "proxy" ? null : "It costs money."),
            options: async (): Promise<ReaderOption[]> => [
                { reader: { by: "off" }, title: "No model", costs: "nothing", note: null },
            ],
            notes: async () => "",
        };
        const integrationsPort = {
            table: () => table,
            document: () => integrationsDocument(path),
            person: () => null,
            readers: () => port,
            isLocal: () => true,
            scheduled: async () => true,
            install: () => Promise.reject(new Error("not used")),
            uninstall: () => Promise.reject(new Error("not used")),
        };
        const actor = { ...intakeActor("notes"), kind: "agent" as const, harness: "claude", sessionId: "s1" };
        const ports = { delivery: DELIVERY, integrations: integrationsPort };
        return { path, ask: { ctx: ctx({ actor, ports, ...extra }), dryRun: false } };
    };
    const wish = { integration: "notes", enabled: true, project: "Home", scopes: { web: "Shop" } };

    test("an agent names what may be read only with the owner's words, and turns it off without them", async () => {
        const { ask, path } = agent();
        expect(await integrationUse(wish, ask)).toMatchObject({ ok: false, diagnostics: [{ code: "OWNER_REQUIRED" }] });
        expect(await Bun.file(path).exists()).toBe(false);

        const said = { ...ask, ctx: { ...ask.ctx, ownerSaid: "read the web notes" } };
        expect((await integrationUse(wish, said)).ok).toBe(true);
        const words = { words: "read the web notes", at: NOW.toISOString() };
        expect(await Bun.file(path).json()).toMatchObject({ integrations: { notes: { ownerSaid: words } } });

        // Off alone needs no words; a change that rides along with it does.
        const rides = { integration: "notes", enabled: false, scopes: { web: "Shop", app: "App" } };
        expect(await integrationUse(rides, ask)).toMatchObject({
            ok: false,
            diagnostics: [{ code: "OWNER_REQUIRED" }],
        });
        expect((await integrationUse({ integration: "notes", enabled: false }, ask)).ok).toBe(true);
        expect(await Bun.file(path).json()).toMatchObject({
            integrations: { notes: { enabled: false, ownerSaid: words } },
        });
    });

    test("a name that leaves the settings loses the id that was kept for it", async () => {
        const { ask } = agent({ ownerSaid: "read the web notes" });
        const store = intakeStore(db);
        await integrationUse({ ...wish, scopes: { web: "Shop", app: "App" } }, ask);
        store.bind(
            "notes",
            ["web", "app"],
            new Map([
                ["web", "1"],
                ["app", "2"],
            ])
        );

        await integrationUse(wish, ask);

        expect(store.peek("notes").bound).toEqual({ web: "1" });
    });

    describe("a source whose names can move to another place", () => {
        let rooms: Map<string, string>;
        let opened: string[];
        const wishes = (scopes: Record<string, string>) => ({ ...wish, integration: "rooms", scopes });
        const source = defineIntegration({
            id: "rooms",
            label: "Rooms",
            glyph: "chat",
            privacy: "work",
            settings: z.object({}),
            reads: {
                everyMinutes: 5,
                scopes: "named",
                cursor: z.object({ n: z.number() }),
                idsOf: async ({ names }) =>
                    rooms.size > 0
                        ? new Map([...rooms].filter(([, name]) => names.has(name)).map(([id, name]) => [name, id]))
                        : { kind: "blocked", code: "nothing-to-read", reason: "There are no rooms.", fix: null },
                async read({ cursor, named, bound }) {
                    const ids = cursor === null ? [...bound].filter(([name]) => named.has(name)) : [];
                    opened.push(...ids.map(([, id]) => id));
                    return { kind: "page", things: [], unreadable: [], end: { n: 1 }, more: false };
                },
                find: () => [],
            },
        });
        const door = () => agent({ ownerSaid: "read the design room" }, [source]);

        beforeEach(() => {
            rooms = new Map([
                ["1", "Design"],
                ["2", "Sales"],
            ]);
            opened = [];
        });

        test("keeps the place that had the name when he gave it, also when the name moves before the first read", async () => {
            const { ask } = door();
            expect((await integrationUse(wishes({ Design: "Shop" }), ask)).ok).toBe(true);
            rooms = new Map([
                ["1", "Old design"],
                ["2", "Design"],
            ]);
            await intakeRun({ integration: "rooms", force: true }, ask);
            expect(opened).toEqual(["1"]);

            // Out and in again: the name is the place that has it now, and that one is read from its first day.
            await integrationUse(wishes({ "Old design": "Shop" }), ask);
            await integrationUse(wishes({ Design: "Shop" }), ask);
            await intakeRun({ integration: "rooms", force: true }, ask);
            expect(opened).toEqual(["1", "2"]);
        });

        test("refuses a name that no place has, and one that it cannot look up, and writes nothing", async () => {
            const { ask, path } = door();
            expect(await integrationUse(wishes({ Design: "Shop", Desing: "Shop" }), ask)).toMatchObject({
                ok: false,
                diagnostics: [{ code: "NO_SUCH_PLACE", message: expect.stringContaining('"Desing"') }],
            });
            rooms = new Map();
            expect(await integrationUse(wishes({ Design: "Shop" }), ask)).toMatchObject({
                ok: false,
                diagnostics: [{ code: "PLACES_UNREADABLE", message: expect.stringContaining("no rooms") }],
            });
            expect(await Bun.file(path).exists()).toBe(false);
            expect(intakeStore(db).peek("rooms").bound).toEqual({});
        });
    });

    test("the owner chooses who reads; one that costs money is refused without the word, and null goes back", async () => {
        const { ask, path } = agent({ ownerSaid: "let the small model read them" });
        const letter = { integration: "letters", project: "Home" };
        const saved = async () => (await Bun.file(path).json()).integrations.letters.ai;
        // Nothing chosen is not "off": the integration says it itself.
        expect(await integrationUse({ ...letter, ai: { about: "bills", callsPerDay: 7 } }, ask)).toMatchObject({
            ok: true,
            data: { integration: { ai: { reader: { by: "account" }, chosen: false, callsPerDay: 7, about: "bills" } } },
        });

        const costly = { by: "proxy", model: "metered/small" } as const;
        expect(await integrationUse({ ...letter, ai: { reader: costly } }, ask)).toMatchObject({
            ok: false,
            diagnostics: [{ code: "READER_REFUSED", message: "It costs money." }],
        });
        expect(await saved()).toEqual({ about: "bills", callsPerDay: 7, notes: true });

        await integrationUse({ ...letter, ai: { reader: { ...costly, paid: true } } }, ask);
        expect(await saved()).toEqual({
            about: "bills",
            callsPerDay: 7,
            notes: true,
            reader: { ...costly, paid: true },
        });
        expect(await integrationUse({ ...letter, ai: { reader: null } }, ask)).toMatchObject({
            data: { integration: { ai: { reader: { by: "account" }, chosen: false } } },
        });
        expect(await saved()).toEqual({ about: "bills", callsPerDay: 7, notes: true });
    });

    test("an integration with no work for a model takes none, an agent asks first, and the choices are a read", async () => {
        const { ask } = agent({ ownerSaid: "yes" });
        const off = { ai: { reader: { by: "off" as const } } };
        expect(await integrationUse({ integration: "notes", project: "Home", ...off }, ask)).toMatchObject({
            diagnostics: [{ code: "NO_READER" }],
        });
        expect(await integrationUse({ integration: "letters", project: "Home", ...off }, agent().ask)).toMatchObject({
            diagnostics: [{ code: "OWNER_REQUIRED" }],
        });
        expect(await readers(agent().ask)).toMatchObject({ ok: true, data: { readers: [{ title: "No model" }] } });
    });

    test("an integration whose items end by themselves says when no task runs the triggers", async () => {
        const answer: TriggerKind = {
            id: "answer",
            label: "Answer",
            events: [{ id: "answered", label: "is answered" }],
            network: false,
            accepts: () => true,
            normalize: async (input) => ({ ok: true, target: input, label: input }),
            observe: async () => ({ ok: true, snapshot: "", fired: null }),
        };
        const watching = { ...source, evidence: { answer } };
        const unused = () => Promise.reject(new Error("not used"));
        const triggers: TriggerPort = {
            kinds: () => [answer],
            power: async () => "ac",
            scheduled: async () => false,
            install: unused,
            uninstall: unused,
        };
        const codes = async (table: Integration[]) => {
            const { ask } = agent({ ownerSaid: "read the web notes" }, table);
            const ctx = { ...ask.ctx, ports: { ...ask.ctx.ports, triggers } };
            const used = await integrationUse(wish, { ...ask, ctx });
            const listed = await integrations({ ...ask, ctx });
            return [used, listed].map((reply) => reply.diagnostics.map(({ code }) => code));
        };
        expect(await codes([watching])).toEqual([["TRIGGERS_NOT_SCHEDULED"], ["TRIGGERS_NOT_SCHEDULED"]]);
        expect(await codes([source])).toEqual([[], []]);
    });

    test("it turns off also when its project moved to a server", async () => {
        const { ask } = agent({ ownerSaid: "read the web notes" });
        await integrationUse(wish, ask);
        const port = ask.ctx.ports.integrations;
        const moved = {
            ...ask.ctx,
            ports: { ...ask.ctx.ports, integrations: port && { ...port, isLocal: () => false } },
        };
        const off = await integrationUse({ integration: "notes", enabled: false }, { ...ask, ctx: moved });
        expect(off).toMatchObject({ ok: true, data: { integration: { enabled: false } } });
        const on = await integrationUse({ integration: "notes", enabled: true }, { ...ask, ctx: moved });
        expect(on).toMatchObject({ ok: false, diagnostics: [{ code: "PROJECT_NOT_HERE" }] });
        expect(port && integrationOff(port)("notes")).toBe(true);
    });

    test("a run that failed is a failed reply, so a script and the daemon see it", async () => {
        const { ask } = agent({ ownerSaid: "read the web notes" });
        await integrationUse(wish, ask);
        note([item("1#a")]);
        db.run("CREATE TRIGGER full BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'disk full'); END");
        const failed = await intakeRun({ integration: "notes", force: true }, ask);
        expect(failed).toMatchObject({ ok: false, diagnostics: [{ code: "INTAKE_FAILED" }] });
        db.run("DROP TRIGGER full");
        expect(await intakeRun({ integration: "notes", force: true }, ask)).toMatchObject({
            ok: true,
            data: { reports: [{ made: 1 }] },
        });
    });

    test("a slow source leaves the others for the next run, which reads them first", async () => {
        const { ask } = agent({ ownerSaid: "read the web notes" });
        await integrationUse(wish, ask);
        const port = ask.ctx.ports.integrations;

        if (port === undefined) {
            throw new Error("the fixture has no integrations");
        }

        let first = true;
        const slow = (one: Integration): Integration => ({
            ...one,
            reads: one.reads && {
                ...one.reads,
                async page(input, isLocal) {
                    // Only the first run is slow. 60 of its 100 ms are gone then.
                    await Bun.sleep(first ? 60 : 0);
                    return one.reads?.page(input, isLocal) ?? Promise.reject(new Error("it reads nothing"));
                },
            },
        });
        const other = { ...source, id: "other", label: "Other" } as Integration;
        const two = { ...port, table: () => [slow(source), other] };
        const ctx = { ...ask.ctx, ports: { ...ask.ctx.ports, integrations: two } };
        const named = async () => {
            const reply = await intakeRun({ force: true }, { ctx, dryRun: false, limitMs: 100 });
            return {
                read: reply.ok && reply.data.reports.map(({ integration }) => integration),
                says: reply.diagnostics,
            };
        };
        expect(await named()).toMatchObject({ read: ["notes"], says: [{ code: "INTAKE_LATER" }] });
        first = false;
        expect(await named()).toMatchObject({ read: ["other", "notes"], says: [] });
    });

    test("a slow source leaves the others for the next run, which reads them first", async () => {
        const { ask } = agent({ ownerSaid: "read the web notes" });
        await integrationUse(wish, ask);
        const port = ask.ctx.ports.integrations;

        if (port === undefined) {
            throw new Error("the fixture has no integrations");
        }

        let first = true;
        const slow = (one: Integration): Integration => ({
            ...one,
            reads: one.reads && {
                ...one.reads,
                async page(input, isLocal) {
                    // Only the first run is slow. 60 of its 100 ms are gone then.
                    await Bun.sleep(first ? 60 : 0);
                    return one.reads?.page(input, isLocal) ?? Promise.reject(new Error("it reads nothing"));
                },
            },
        });
        const other = { ...source, id: "other", label: "Other" } as Integration;
        const two = { ...port, table: () => [slow(source), other] };
        const ctx = { ...ask.ctx, ports: { ...ask.ctx.ports, integrations: two } };
        const named = async () => {
            const reply = await intakeRun({ force: true }, { ctx, dryRun: false, limitMs: 100 });
            return {
                read: reply.ok && reply.data.reports.map(({ integration }) => integration),
                says: reply.diagnostics,
            };
        };
        expect(await named()).toMatchObject({ read: ["notes"], says: [{ code: "INTAKE_LATER" }] });
        first = false;
        expect(await named()).toMatchObject({ read: ["other", "notes"], says: [] });
    });
});

test("the search for an origin key uses the unique index", () => {
    const plan = db
        .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN SELECT id FROM items WHERE ${ORIGIN_KEY_SQL} = ?`)
        .all("notes:x");
    expect(plan.map(({ detail }) => detail).join()).toContain("items_origin_key");
    const others = db
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN SELECT id FROM items WHERE ${ORIGIN_ALSO_SQL} IS NOT NULL`)
        .all();
    expect(others.map(({ detail }) => detail).join()).toContain("items_origin_also");
});

describe("the owner's file", () => {
    test("one section that does not parse turns off that one, and a write keeps what a newer build wrote", async () => {
        const path = join(makeTempDir("work-integrations"), "integrations.json");
        const later = { version: 1, routines: { on: true }, integrations: { chat: { enabled: "yes" }, notes: CONFIG } };
        await Bun.write(path, SafeJSON.stringify(later));
        const document = integrationsDocument(path);
        expect(configOf(document.read(), "chat")).toMatchObject({
            config: null,
            problem: expect.stringContaining("enabled"),
        });
        expect(configOf(document.read(), "notes")).toEqual({ config: CONFIG, problem: null });
        expect(configOf(document.read(), "toString")).toEqual({ config: null, problem: null });
        await document.mutate((file) => {
            file.integrations.notes = { ...CONFIG, enabled: false };
        });
        expect(await Bun.file(path).json()).toMatchObject({
            routines: { on: true },
            integrations: { chat: { enabled: "yes" } },
        });
    });

    test("a new scope starts 14 days back, a kept one keeps its day, and a pause is not filed at once", () => {
        const now = new Date(2026, 11, 31, 12);
        expect(withChange(null, { enabled: true }, now)).toBeNull();

        const made = withChange(null, { project: "Home", scopes: { web: "Shop" } }, now);
        expect(made).toMatchObject({ enabled: false, from: "2026-12-17", scopes: { web: { from: "2026-12-17" } } });

        const old = { ...CONFIG, from: "2026-10-01", scopes: { web: { project: "Shop", from: "2026-10-01" } } };
        const added = withChange(old, { scopes: { web: "Shop", app: "App" } }, now);
        expect(added?.scopes).toEqual({
            web: { project: "Shop", from: "2026-10-01" },
            app: { project: "App", from: "2026-12-17" },
        });

        const resumed = withChange({ ...old, enabled: false }, { enabled: true }, now);
        expect(resumed).toMatchObject({ from: "2026-12-17", scopes: { web: { from: "2026-12-17" } } });
    });
});

test("a definition that breaks a rule of the contract does not compile", () => {
    const base = { label: "X", glyph: "chat", settings: z.object({}) } as const;
    const page = async () => ({ kind: "page", things: [], unreadable: [], end: null, more: false }) as const;
    const chat = defineIntegration({ ...base, id: "chat", privacy: "personal" });

    const other = { id: "d" } as Connector<unknown> & { readonly id: "d" };

    // @ts-expect-error: the key of a row is the id of its integration.
    defineIntegrations({ mail: chat });
    const any = { everyMinutes: 5, scopes: "any", cursor: z.string(), read: page, find: () => [] } as const;
    // @ts-expect-error: a personal source reads only the scopes that the owner named.
    expect(() => defineIntegration({ ...base, id: "a", privacy: "personal", reads: any })).toThrow("named scopes");
    const either = "personal" as "personal" | "work";
    // @ts-expect-error: a source that may be personal is held to the same.
    expect(() => defineIntegration({ ...base, id: "a", privacy: either, reads: any })).toThrow("named scopes");
    // @ts-expect-error: the connector of an integration has its id.
    expect(() => defineIntegration({ ...base, id: "c", privacy: "work", connector: other })).toThrow('the id "d"');
    expect(() => defineIntegration({ ...base, id: "Bad Id", privacy: "work" })).toThrow("lower-case");
});
