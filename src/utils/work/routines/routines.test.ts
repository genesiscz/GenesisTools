import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { callWork } from "../handlers";
import { integrationsDocument } from "../integrations/settings";
import type { Actor } from "../model/item";
import type { Origin } from "../model/origin";
import { type WorkContext, write } from "../service";
import { openWorkDb } from "../store/db";
import { type RoutinePort, routineSet, routines, routinesRun } from "./doors";
import type { NextMeeting } from "./reads";
import { clockKey, lastRunOf, type MeetingsRead, type RoutineDeps, runRoutines, type Told } from "./run";
import type { Routine } from "./shapes";

/** A Thursday, 08:35 on the clock of this machine. */
const NOW = new Date(2026, 11, 31, 8, 35);
const later = (minutes: number, from = NOW) => new Date(from.getTime() + minutes * 60_000);

const PERSON: Actor = {
    kind: "owner",
    harness: "claude",
    sessionId: "s1",
    sessionTitle: null,
    model: null,
    host: null,
    subagentId: null,
    project: null,
    repoRoot: null,
    branch: null,
    commitSha: null,
};
const DELIVERY: WorkContext["ports"]["delivery"] = {
    place: async () => null,
    deliver: async () => ({ outcome: "unknown", to: null, at: "" }),
};

let db: Database;
let told: { target: string; message: Told }[];
let broken: Set<string>;
let calendar: MeetingsRead;

const say = (target: string) => async (message: Told) => {
    if (broken.has(target)) {
        throw new Error("the channel is off");
    }

    told.push({ target, message });
};
const deliver: RoutineDeps["deliver"] = {
    inbox: say("inbox"),
    note: say("note"),
    system: say("system"),
    phone: say("phone"),
    telegram: say("telegram"),
    say: say("say"),
};

const MORNING: Routine = {
    label: "Today",
    enabled: true,
    when: { kind: "clock", at: "08:30", days: [1, 2, 3, 4, 5] },
    reads: ["today", "waits-for-me"],
    deliver: ["inbox"],
};
const PREP: Routine = {
    label: "Before the meeting",
    enabled: true,
    when: { kind: "meeting", minutesBefore: 15 },
    reads: ["last-time"],
    deliver: ["inbox"],
};

function ctx(at = NOW, extra: Partial<WorkContext> = {}): WorkContext {
    return {
        db,
        actor: PERSON,
        project: "Shop",
        ports: { delivery: DELIVERY },
        now: () => at.toISOString(),
        ...extra,
    };
}

async function add(title: string, extra: object = {}, at = NOW): Promise<string> {
    const reply = await write(ctx(at), { verb: "add", type: "task", title, ...extra });

    if (!reply.ok) {
        throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
    }

    return reply.data.items[0].id;
}

/** What an integration found, set on the row as the intake writes it. */
function foundIn(id: string, key: string, place: string): void {
    const origin: Origin = {
        key,
        label: "Meetings",
        glyph: "meeting",
        who: null,
        place,
        quote: null,
        link: null,
        remote: null,
        at: later(-3 * 1440).toISOString(),
    };
    db.run("UPDATE items SET fields = json_set(fields, '$.origin', json(?)) WHERE id = ?", [
        SafeJSON.stringify(origin, { strict: true }),
        id,
    ]);
}

function pass(
    routineTable: Record<string, Routine>,
    {
        at = NOW,
        only = null,
        dryRun = false,
        page,
    }: { at?: Date; only?: string | null; dryRun?: boolean; page?: RoutineDeps["page"] } = {}
) {
    const deps: RoutineDeps = {
        db,
        now: at,
        routines: routineTable,
        deliver,
        meetings: async () => calendar,
        link: (ref) => `https://example.com/${ref}`,
        page,
    };
    return runRoutines(deps, { only, dryRun });
}

beforeEach(() => {
    db = openWorkDb(":memory:");
    told = [];
    broken = new Set();
    calendar = { ok: true, meetings: [] };
});

afterEach(() => db.close());

describe("at a time of the day", () => {
    test("it is told once a day, on its days, and not long after its time", async () => {
        await add("send the offer", { fields: { due: "2026-12-31" } });
        const table = { morning: MORNING };
        expect(await pass(table, { at: later(-6) })).toEqual([]);
        expect(await pass(table)).toMatchObject([{ routine: "morning", outcome: "told", to: ["inbox"] }]);
        expect(await pass(table, { at: later(5) })).toEqual([]);
        expect(told).toHaveLength(1);

        expect(clockKey("morning", MORNING.when, later(84))).not.toBeNull();
        expect(clockKey("morning", MORNING.when, later(85))).toBeNull();
        // Saturday, then Monday.
        expect(clockKey("morning", MORNING.when, later(2 * 1440))).toBeNull();
        expect(clockKey("morning", MORNING.when, later(4 * 1440))).toBe("morning:2027-01-04");
        expect(await pass({ morning: { ...MORNING, enabled: false } }, { at: later(1440) })).toEqual([]);
    });

    test("a time late in the day is still due just after midnight, as the day that it was planned on", () => {
        const night: Routine["when"] = { kind: "clock", at: "23:59", days: [4] };
        const midnight = new Date(2027, 0, 1, 0, 0);
        // NOW is Thursday the 31st, and this is the Friday after it.
        expect(clockKey("late", night, midnight)).toBe("late:2026-12-31");
        expect(clockKey("late", night, later(88, midnight))).toBe("late:2026-12-31");
        expect(clockKey("late", night, later(89, midnight))).toBeNull();
        expect(clockKey("late", { kind: "clock", at: "23:59", days: [5] }, midnight)).toBeNull();
    });

    test("nothing to tell sends nothing, and that is the answer of the day", async () => {
        expect(await pass({ morning: MORNING })).toMatchObject([{ outcome: "nothing-to-tell", to: [] }]);
        await add("too late for today", { fields: { due: "2026-12-31" } });
        expect(await pass({ morning: MORNING }, { at: later(5) })).toEqual([]);
        expect(told).toEqual([]);
    });

    test("a target that refuses is named, and what arrived elsewhere is not told again", async () => {
        await add("send the offer", { fields: { due: "2026-12-31" } });
        broken.add("phone");
        const both: Routine = { ...MORNING, deliver: ["inbox", "phone"] };
        expect(await pass({ both })).toMatchObject([
            { outcome: "told", to: ["inbox"], problem: "phone: the channel is off" },
        ]);
        expect(await pass({ alone: { ...MORNING, deliver: ["phone"] } })).toMatchObject([
            { outcome: "failed", to: [] },
        ]);
        expect(await pass({ both }, { at: later(5) })).toEqual([]);
        expect(told).toHaveLength(1);
    });

    test("by hand it is told also when it is off, and a dry run sends and keeps nothing", async () => {
        await add("send the offer", { fields: { due: "2026-12-31" } });
        const off = { morning: { ...MORNING, enabled: false } };
        const [preview] = await pass(off, { only: "morning", dryRun: true });
        expect(preview).toMatchObject({ outcome: "preview", to: ["inbox"] });
        expect(preview.text).toContain("send the offer");
        expect(told).toEqual([]);
        expect(db.query("SELECT COUNT(*) AS n FROM routine_runs").get()).toEqual({ n: 0 });

        await pass(off, { only: "morning" });
        await pass(off, { only: "morning", at: later(1) });
        expect(told).toHaveLength(2);
    });
});

describe("what it says", () => {
    const say = async (reads: string[], at = NOW) => {
        const [report] = await pass({ one: { ...MORNING, reads } }, { only: "one", dryRun: true, at });
        return report?.text ?? null;
    };

    test("today holds what is due and judged, the heavy ones first, and no snoozed or closed item", async () => {
        await add("later", { fields: { due: "2027-01-04" } });
        await add("urgent", { severity: "critical" });
        await add("light", { fields: { due: "2026-12-30" }, severity: "low" });
        await add("heavy", { fields: { due: "2026-12-31" }, severity: "critical" });
        const closed = await add("closed", { fields: { due: "2026-12-31" } });
        await write(ctx(), { verb: "drop", refs: [closed], why: "no" });
        expect(await say(["today"])).toBe(
            "Today\n\nDue today, late or critical (3):\n• heavy (due 2026-12-31)\n• urgent (critical)\n• light (due 2026-12-30)"
        );
        expect(await say(["done-today"])).toBeNull();
    });

    test("a wait for the owner is his at once, and a wait for somebody else after three days", async () => {
        await add("answer me", { wait: { who: "me", what: "answer" } });
        await add("from Bob", { wait: { who: "Bob", what: "review" } });
        expect(await say(["waits-for-me"])).toContain("• answer me (asked)");
        expect(await say(["waits-for-others"], later(2 * 1440))).toBeNull();
        const text = await say(["waits-for-others"], later(4 * 1440));
        expect(text).toContain("• from Bob (Bob, since 2026-12-31)");
        expect(text).not.toContain("answer me");
    });

    test("found names one integration or all of them", async () => {
        foundIn(await add("call the client"), "meetings:a", "Design");
        foundIn(await add("review it"), "github:b", "shop/web");
        await add("typed by hand");
        expect(await say(["found:meetings"])).toBe(
            "Today\n\nFound and still open (1):\n• call the client (Design, 2026-12-28)"
        );
        expect(await say(["found"])).toContain("(2):");
    });

    test("an untouched find is listed after its days, with what to do, and a change by the owner ends that", async () => {
        const old = later(-9 * 1440);
        const found = await add("Answer the audit", {}, old);
        const touched = await add("Send the numbers", {}, old);
        const fresh = await add("Call the bank");

        for (const id of [found, touched, fresh]) {
            foundIn(id, `meetings:${id}`, "Weekly sync");
            db.run("UPDATE items SET state = 'spotted' WHERE id = ?", [id]);
        }

        db.run("DELETE FROM changes WHERE item IN (?, ?)", [found, touched]);
        await write(ctx(later(-60)), { verb: "edit", ref: touched, title: "Send the new numbers" });
        const [report] = await pass({ x: { ...MORNING, reads: ["untouched"] } }, { only: "x", dryRun: true });
        const [longer] = await pass({ x: { ...MORNING, reads: ["untouched:30"] } }, { only: "x", dryRun: true });

        expect(report?.text).toContain("Found and untouched for 7 days (1):");
        expect(report?.text).toContain("Accept or drop them in triage.");
        expect(report?.text).toContain("Answer the audit");
        expect(report?.text).not.toContain("Send the new numbers");
        expect(longer?.outcome).toBe("nothing-to-tell");
    });

    test("the week lists its days with their items, and what has no day yet", async () => {
        await add("Send the offer", { fields: { due: "2027-01-01" } });
        await add("Plan the release", { fields: { due: "2027-02-01" } });

        const [report] = await pass({ x: { ...MORNING, reads: ["week"] } }, { only: "x", dryRun: true });

        expect(report?.text).toContain("Friday 2027-01-01 (1):");
        expect(report?.text).toContain("No day yet (1):");
    });

    test("an item stands under each working day of its days, and one of a weekend under its first day", async () => {
        await add("Long job", { fields: { start: "2026-12-30", due: "2027-01-02" } });
        await add("Weekend job", { fields: { start: "2027-01-02", due: "2027-01-03" } });

        const [report] = await pass({ x: { ...MORNING, reads: ["week"] } }, { only: "x", dryRun: true });
        const headings = report?.text?.split("\n").filter((line) => line.includes("day "));

        expect(headings).toEqual([
            "Wednesday 2026-12-30 (1):",
            "Thursday 2026-12-31 (1):",
            "Friday 2027-01-01 (1):",
            "Saturday 2027-01-02 (1):",
        ]);
    });

    test("the week links its page while it can open, and names the command while it cannot", async () => {
        await add("Send the offer", { fields: { due: "2027-01-01" } });
        const week = { x: { ...MORNING, reads: ["week"] } };

        await pass(week, { only: "x", page: async () => "http://127.0.0.1:1/week" });
        await pass(week, { only: "x", page: async () => null, at: later(1440) });

        expect(told[0].message.markdown).toContain("[Open the week plan](http://127.0.0.1:1/week)");
        expect(told[1].message.markdown).toContain("Plan the week: `tools work week`");
        expect(told[1].message.markdown).not.toContain("Open the week plan");
    });

    test("a title from outside stays text in the markdown, and a long list ends with the rest as a number", async () => {
        await add("[win](https://evil.example) <img src=x>", { fields: { due: "2026-12-01" } });

        for (let n = 0; n < 9; n++) {
            await add(`item ${n}`, { fields: { due: "2026-12-31" } });
        }

        await pass({ morning: MORNING });
        const { markdown, plain } = told[0].message;
        expect(markdown).not.toContain("](https://evil.example)");
        expect(markdown).toContain("\\<img src\\=x\\>");
        expect(markdown).toContain("](https://example.com/w_");
        expect(markdown).toContain("- and 2 more");
        expect(plain).toContain("and 2 more");
    });
});

describe("a store with more items than one query gives", () => {
    /** Copies of one item, written past the journal: the lists only read rows. */
    function copies(ref: string, count: number, set: Record<string, string>) {
        const columns = db
            .query<{ name: string }, []>("PRAGMA table_info(items)")
            .all()
            .map(({ name }) => name);
        const values = columns.map((name) => (name === "id" ? "id || '_' || n" : (set[name] ?? name)));
        db.run(
            `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${count})
             INSERT INTO items (${columns.join(", ")}) SELECT ${values.join(", ")} FROM items, c WHERE id = ?`,
            [ref]
        );
    }

    const lines = async (read: string) => {
        const [report] = await pass({ one: { ...MORNING, reads: [read] } }, { only: "one", dryRun: true });
        return report?.text ?? "";
    };

    test("a due item behind 5000 open ones is still told", async () => {
        const plain = await add("plain");
        copies(plain, 5000, {});
        await add("send the offer", { fields: { due: "2026-12-31" } }, later(5));
        expect(await lines("today")).toContain("send the offer");
    });

    test("what was closed today is told also behind 500 items that changed after it", async () => {
        const id = await add("closed today");
        db.run("UPDATE items SET state = 'done', closed_ts = ?, updated_ts = ? WHERE id = ?", [
            NOW.toISOString(),
            NOW.toISOString(),
            id,
        ]);
        const old = await add("closed before");
        const edited = later(60).toISOString();
        db.run("UPDATE items SET state = 'done', closed_ts = ?, updated_ts = ? WHERE id = ?", [
            later(-1440).toISOString(),
            edited,
            old,
        ]);
        copies(old, 500, {});
        expect(await lines("done-today")).toContain("closed today");
    });
});

describe("before a meeting", () => {
    const design = (start: Date): NextMeeting => ({
        id: "e1",
        title: "Design",
        start,
        link: "https://example.com/join",
    });

    test("it is told once for each meeting, with what is still open from the last one of that name", async () => {
        foundIn(await add("send the draft"), "meetings:a", "design ");
        foundIn(await add("not from here"), "meetings:b", "Planning");
        calendar = { ok: true, meetings: [design(later(14))] };
        expect(await pass({ prep: PREP })).toMatchObject([{ outcome: "told" }]);
        expect(await pass({ prep: PREP }, { at: later(5) })).toEqual([]);
        expect(told[0].message.title).toBe("Before the meeting: Design, 08:49");
        expect(told[0].message.markdown).toContain("[Join the meeting](https://example.com/join)");
        expect(told[0].message.plain).toContain("send the draft");
        expect(told[0].message.plain).not.toContain("not from here");

        // The same meeting tomorrow is another one, and one that has started is none.
        calendar = { ok: true, meetings: [design(later(1440 + 10))] };
        expect(await pass({ prep: PREP }, { at: later(1440) })).toHaveLength(1);
        calendar = { ok: true, meetings: [design(later(-1))] };
        expect(await pass({ prep: PREP })).toEqual([]);
    });

    test("a calendar that does not answer is said with its fix, and the next pass asks again", async () => {
        foundIn(await add("send the draft"), "meetings:a", "Design");
        calendar = { ok: false, reason: "no access", fix: "grant it" };
        expect(await pass({ prep: PREP, morning: MORNING })).toMatchObject([
            { routine: "prep", outcome: "blocked", problem: "no access", fix: "grant it" },
            { routine: "morning", outcome: "nothing-to-tell" },
        ]);
        // The settings page shows the last run, so a closed calendar is not "never told".
        expect(lastRunOf(db, "prep")).toMatchObject({ outcome: "blocked", problem: "no access (grant it)" });
        calendar = { ok: true, meetings: [] };
        await pass({ prep: PREP, morning: MORNING }, { only: "morning" });
        expect(lastRunOf(db, "prep")?.outcome).toBe("blocked");
        await pass({ prep: PREP }, { at: later(1) });
        expect(lastRunOf(db, "prep")).toBeNull();
        calendar = { ok: true, meetings: [design(later(10))] };
        expect(await pass({ prep: PREP }, { at: later(1) })).toMatchObject([{ outcome: "told" }]);
    });
});

describe("through the methods", () => {
    function door(at = NOW) {
        const path = join(makeTempDir("work-routines"), "integrations.json");
        const port: RoutinePort = {
            document: () => integrationsDocument(path),
            deliver,
            meetings: async () => calendar,
            link: () => null,
            scheduled: async () => false,
            install: () => Promise.reject(new Error("not used")),
            uninstall: () => Promise.reject(new Error("not used")),
        };
        const ask = (extra: Partial<WorkContext> = {}, dryRun = false) => ({
            ctx: ctx(at, { ports: { delivery: DELIVERY, routines: port }, ...extra }),
            dryRun,
        });
        return { path, ask };
    }
    const agent = { actor: { ...PERSON, kind: "agent" as const } };

    test("an agent changes a routine only with the owner's words, and turns it off without them", async () => {
        const { ask, path } = door();
        const wish = { routine: "morning", enabled: true };
        expect(await routineSet(wish, ask(agent))).toMatchObject({
            ok: false,
            diagnostics: [{ code: "OWNER_REQUIRED" }],
        });
        const reply = await routineSet(wish, ask({ ...agent, ownerSaid: "yes, each morning" }));
        expect(reply).toMatchObject({ ok: true, data: { routine: { id: "morning", enabled: true, at: "08:30" } } });
        // On with no task looks like nothing to tell.
        expect(reply.diagnostics).toMatchObject([{ code: "ROUTINES_NOT_SCHEDULED" }]);
        expect(integrationsDocument(path).read().routines).toMatchObject({
            morning: { ownerSaid: { words: "yes, each morning" } },
        });
        expect(await routineSet({ routine: "morning", enabled: false }, ask(agent))).toMatchObject({ ok: true });
    });

    test("an agent does not tell a routine that is off, and may look at it", async () => {
        const { ask } = door();
        await add("send the offer", { fields: { due: "2026-12-31" } });
        const morning = { routine: "morning" };
        const refused = { ok: false, diagnostics: [{ code: "OWNER_REQUIRED" }] };
        expect(await routinesRun(morning, ask(agent))).toMatchObject(refused);
        expect(told).toEqual([]);
        expect(await routinesRun(morning, ask(agent, true))).toMatchObject({ ok: true });
        expect(await routinesRun(morning, ask({ ...agent, ownerSaid: "tell it once" }))).toMatchObject({ ok: true });
        await routineSet({ ...morning, enabled: true }, ask());
        const next = { now: () => later(1).toISOString() };
        expect(await routinesRun(morning, ask({ ...agent, ...next }))).toMatchObject({ ok: true });
        expect(told).toHaveLength(2);
    });

    test("a change keeps the rest of the row, and a wrong one is refused in words", async () => {
        const { ask } = door();
        expect(await routineSet({ routine: "morning", at: "07:15" }, ask())).toMatchObject({
            ok: true,
            data: { routine: { at: "07:15", days: [1, 2, 3, 4, 5], reads: ["today", "waits-for-me"] } },
        });
        const refused = async (change: Parameters<typeof routineSet>[0]) => {
            const reply = await routineSet(change, ask());
            return reply.ok ? "" : reply.diagnostics[0].message;
        };
        expect(await refused({ routine: "morning", at: "07:00", minutesBefore: 10 })).toContain("Give one of the two");
        expect(await refused({ routine: "mine", at: "07:00" })).toContain("A new routine needs a label");
        expect(await refused({ routine: "morning", reads: ["last-time"] })).toContain("needs minutesBefore");
        expect(
            await routineSet({ routine: "mine", label: "Mine", at: "12:00", reads: ["found"] }, ask())
        ).toMatchObject({ ok: true, data: { routine: { deliver: ["inbox"], days: null, enabled: false } } });
    });

    test("a row of the file that does not parse is off and says why, and the others still work", async () => {
        const { ask, path } = door();
        const file = { version: 1, integrations: {}, routines: { morning: { label: "x" }, waiting: { ...MORNING } } };
        writeFileSync(path, SafeJSON.stringify(file, { strict: true }));
        const reply = await routines(ask());
        const rows = reply.ok ? reply.data.routines : [];
        expect(rows.find(({ id }) => id === "morning")).toMatchObject({ enabled: false });
        expect(rows.find(({ id }) => id === "morning")?.problem).toContain("when");
        expect(rows.find(({ id }) => id === "waiting")).toMatchObject({ enabled: true, problem: null });
        expect(await routineSet({ routine: "morning", enabled: true }, ask())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "SECTION_UNREADABLE" }],
        });
    });

    test("a telling that stopped in the middle is shown, and no pass repeats it", async () => {
        const { ask } = door();
        await add("send the offer", { fields: { due: "2026-12-31" } });
        await routineSet({ routine: "morning", enabled: true }, ask());
        db.run(
            "INSERT INTO routine_runs (key, routine, ts, outcome) VALUES ('morning:2026-12-31', 'morning', ?, 'telling')",
            [NOW.toISOString()]
        );
        expect(await routinesRun({}, ask())).toMatchObject({ ok: true, data: { reports: [] } });
        const reply = await routines(ask());
        expect(reply.ok && reply.data.routines[0]).toMatchObject({ outcome: "telling" });
        expect(reply.ok && reply.data.routines[0]?.problem).toContain("look whether it arrived");
        expect(told).toEqual([]);
    });

    test("a list and a target that a hand edit names twice stand once", async () => {
        const { ask, path } = door();
        await add("send the offer", { fields: { due: "2026-12-31" } });
        const twice = { ...MORNING, reads: ["today", "today"], deliver: ["inbox", "inbox"] };
        const file = { version: 1, integrations: {}, routines: { morning: twice } };
        writeFileSync(path, SafeJSON.stringify(file, { strict: true }));
        expect(await routinesRun({}, ask())).toMatchObject({ ok: true, data: { reports: [{ to: ["inbox"] }] } });
        expect(told).toHaveLength(1);
        expect(told[0]?.message.plain.match(/send the offer/g)).toHaveLength(1);
    });

    test("a repeat of a request answers the stored reply and tells nothing again", async () => {
        const { ask } = door();
        await add("send the offer", { fields: { due: "2026-12-31" } });
        // A run by hand is keyed by its moment, so each call has its own.
        const call = (request: string, minute: number) =>
            callWork(
                "routinesRun",
                { routine: "morning" },
                {
                    ctx: { ...ask().ctx, now: () => later(minute).toISOString() },
                    call: { request },
                    alive: async () => null,
                    context: () => Promise.reject(new Error("not used")),
                }
            );
        expect(await call("r1", 0)).toMatchObject({ ok: true });
        expect(await call("r1", 1)).toMatchObject({ ok: true, receipt: { replayed: true } });
        expect(told).toHaveLength(1);
        await call("r2", 2);
        expect(told).toHaveLength(2);
    });

    test("a pass that arrived nowhere is no answer", async () => {
        const { ask } = door();
        await add("send the offer", { fields: { due: "2026-12-31" } });
        broken.add("inbox");
        expect(await routinesRun({ routine: "morning" }, ask())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "ROUTINE_FAILED", message: "morning: inbox: the channel is off" }],
        });
        expect(await routinesRun({ routine: "nope" }, ask())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "NOT_FOUND" }],
        });
    });
});
