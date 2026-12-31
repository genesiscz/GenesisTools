import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { z } from "zod";
import type { Connector } from "../connectors/types";
import { type WorkContext, write } from "../service";
import { applyChange } from "../store/apply";
import { openWorkDb } from "../store/db";
import { type IntakeEntry, itemOfEntry } from "../store/decide";
import { selectItem } from "../store/rows";
import { ORIGIN_KEY_SQL } from "../store/schema";
import { sqlView } from "../store/view";
import { defineIntegration, defineIntegrations } from "./define";
import { type IntakeDeps, type IntakeOptions, intakeActor, runIntake } from "./run";
import { configOf, integrationsDocument, withChange } from "./settings";
import type { IntegrationConfig } from "./shapes";
import { intakeStore } from "./state";
import type { Finding, Integration } from "./types";

interface Note {
    n: number;
    scope: string | null;
    at: string;
    findings: Finding<never, "work">[];
}

const DELIVERY: WorkContext["ports"]["delivery"] = {
    place: async () => null,
    deliver: async () => ({ outcome: "unknown", to: null, at: "" }),
};
const NOW = new Date("2026-12-31T12:00:00.000Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

let db: Database;
let notes: Note[];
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
            return { kind: "page", things, end: things.at(-1)?.after ?? null, more: rest.length > limit };
        },
        find: ({ findings }) => findings,
    },
});

function item(
    id: string,
    extra: Partial<Extract<Finding<never, "work">, { kind: "item" }>> = {}
): Finding<never, "work"> {
    return {
        kind: "item",
        id,
        title: `do ${id}`,
        type: "todo",
        said: { who: null, place: "Design", quote: null, link: null, remote: null, at: "2026-12-30T09:00:00.000Z" },
        ...extra,
    };
}

function note(findings: Finding<never, "work">[], extra: Partial<Note> = {}): void {
    notes.push({ n: notes.length + 1, scope: "web", at: "2026-12-30T09:00:00.000Z", findings, ...extra });
}

const CONFIG: IntegrationConfig = {
    enabled: true,
    project: "Home",
    from: "2026-12-17",
    scopes: { web: { project: "Shop", from: "2026-12-17" } },
    settings: {},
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

            const made = reply.data.changes.length;
            return { made, known: command.entries.length - made };
        },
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
            waitingFor: { who: "Bob", what: "other" },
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

    test("counts what it leaves out, once for each thing, and names the scopes nobody named", async () => {
        note([item("1#a")], { scope: "private" });
        note([item("2#a")], { scope: null });
        note([item("3#a")], { at: "2026-12-01T09:00:00.000Z" });
        note([
            { kind: "withheld", id: "4#a", why: "unknown-person" },
            { kind: "withheld", id: "4#a", why: "unknown-person" },
            { ...item("4#b"), kind: "maybe", text: "maybe" } as Finding<never, "work">,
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
                "no-judge": 1,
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
        expect((await run()).outcome).toBe("busy");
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
});

describe("a dry run", () => {
    test("goes through every page, leaves out what the store holds, and writes nothing", async () => {
        note([item("1#a")]);
        await run();
        note([item("2#a")]);
        note([item("2#a"), item("3#a")]);
        const before = db.query("SELECT * FROM intake_state").all();
        const report = await run({ config: { ...CONFIG, from: "2026-12-18" } }, { dryRun: true, limit: 1 });
        expect(report).toMatchObject({ made: 0, known: 1, read: 3 });
        expect(report.preview.map(({ title }) => title)).toEqual(["do 2#a", "do 3#a"]);
        expect(db.query("SELECT * FROM intake_state").all()).toEqual(before);
        expect(items()).toHaveLength(1);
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

test("the search for an origin key uses the unique index", () => {
    const plan = db
        .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN SELECT id FROM items WHERE ${ORIGIN_KEY_SQL} = ?`)
        .all("notes:x");
    expect(plan.map(({ detail }) => detail).join()).toContain("items_origin_key");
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
    const page = async () => ({ kind: "page", things: [], end: null, more: false }) as const;
    const chat = defineIntegration({ ...base, id: "chat", privacy: "personal" });

    const other = {} as Connector<unknown> & { readonly id: "d" };
    const said = { who: null, place: "x", quote: null, link: null, remote: null, at: "x" };
    const maybe = { kind: "maybe", id: "1", text: "x", said } as const;

    // @ts-expect-error: the key of a row is the id of its integration.
    defineIntegrations({ mail: chat });
    defineIntegration({
        ...base,
        id: "a",
        privacy: "personal",
        // @ts-expect-error: a personal source reads only the scopes that the owner named.
        reads: { everyMinutes: 5, scopes: "any", cursor: z.string(), read: page, find: () => [] },
    });
    defineIntegration({
        ...base,
        id: "b",
        privacy: "personal",
        reads: {
            everyMinutes: 5,
            scopes: "named",
            cursor: z.string(),
            read: page,
            // @ts-expect-error: a personal source has no finding that a model must judge.
            find: () => [maybe],
        },
    });
    // @ts-expect-error: the connector of an integration has its id.
    defineIntegration({ ...base, id: "c", privacy: "work", connector: other });
    expect(() => defineIntegration({ ...base, id: "Bad Id", privacy: "work" })).toThrow("lower-case");
});
