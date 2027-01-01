import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { env } from "@genesiscz/utils/env";
import { workFormatters } from "../formatters";
import type { Actor, Item } from "../model/item";
import { showItem } from "../read";
import { type WorkContext, write } from "../service";
import { openWorkDb } from "../store/db";
import { selectAllItems } from "../store/view";
import { type BusyReader, weekAccept, weekPlan } from "./doors";
import { type BusyEvent, freeOfDay, workDays } from "./free";
import { placeItems, sortWeek } from "./plan";
import { DEFAULT_WEEK_SETTINGS, resolveWeekSettings } from "./shapes";

/** Monday 2027-01-04, 08:00 on the clock of this machine. */
const NOW = new Date(2027, 0, 4, 8, 0);
const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute);
const meeting = (day: number, from: number, to: number, extra: Partial<BusyEvent> = {}): BusyEvent => ({
    start: at(day, Math.floor(from), (from % 1) * 60).toISOString(),
    end: at(day, Math.floor(to), (to % 1) * 60).toISOString(),
    calendar: "Work",
    ...extra,
});
const free = (events: BusyEvent[], now = NOW, calendars: string[] = []) =>
    freeOfDay({ day: at(4, 0), from: "09:00", to: "17:00", events, calendars, now });

describe("the free time of a day", () => {
    test("meetings count once where they overlap, and an all-day event counts as nothing", () => {
        const day = free([meeting(4, 10, 11.5), meeting(4, 11, 12), meeting(4, 9, 17, { allDay: true })]);

        expect(day.meetings).toEqual({ count: 2, minutes: 120 });
        expect(day.freeMinutes).toBe(6 * 60);
    });

    test("a day that is partly over counts from now", () => {
        const day = free([meeting(4, 10, 11), meeting(4, 15, 16)], at(4, 13));

        expect(day.freeMinutes).toBe(3 * 60);
        expect(free([], at(4, 18))).toMatchObject({ past: true, freeMinutes: 0 });
    });

    test("only the named calendars count, by name without case", () => {
        const events = [meeting(4, 9, 10), meeting(4, 10, 11, { calendar: "Family" })];

        expect(free(events, NOW, ["work"]).freeMinutes).toBe(7 * 60);
    });

    test("a day of a clock change has its true length", async () => {
        await env.testing.withOverrides({ TZ: "Europe/Prague" }, () => {
            const day = freeOfDay({
                day: new Date(2027, 2, 28),
                from: "00:00",
                to: "06:00",
                events: [],
                calendars: [],
                now: new Date(2027, 2, 27),
            });

            expect(day.freeMinutes).toBe(5 * 60);
        });
    });

    test("the work days of a week start at its Monday", () => {
        const days = workDays(at(7, 12), [1, 5, 7]);

        expect(days.map((day) => day.getDate())).toEqual([4, 8, 10]);
    });
});

let db: Database;

const OWNER: Actor = {
    kind: "owner",
    harness: "web",
    sessionId: null,
    sessionTitle: null,
    model: null,
    host: null,
    subagentId: null,
    project: null,
    repoRoot: null,
    branch: null,
    commitSha: null,
};
const AGENT: Actor = { ...OWNER, kind: "agent", harness: "claude", sessionId: "s1" };

const ctx = (actor = OWNER): WorkContext => ({
    db,
    actor,
    project: "Shop",
    ports: { delivery: { place: async () => null, deliver: async () => ({ outcome: "unknown", to: null, at: "" }) } },
    now: () => NOW.toISOString(),
});

async function add(title: string, extra: object = {}): Promise<Item["id"]> {
    const reply = await write(ctx(), { verb: "add", type: "task", title, ...extra });

    if (!reply.ok) {
        throw new Error(reply.diagnostics[0]?.message);
    }

    const id = reply.data.items[0]?.id;

    if (id === undefined) {
        throw new Error("no id");
    }

    return id;
}

const openItems = (): Item[] => selectAllItems(db, { states: ["open", "active", "reopened"] });
const WEEK = { first: "2027-01-04", last: "2027-01-10" };

beforeEach(() => {
    db = openWorkDb(":memory:");
});

afterEach(() => {
    db.close();
});

describe("which items are planned", () => {
    test("open work of the owner that needs a day, by due day, then severity", async () => {
        const critical = await add("Fix the checkout", { severity: "critical" });
        const dated = await add("Send the offer", { fields: { due: "2027-01-15" } });
        const held = await add("Already on Tuesday", { fields: { start: "2027-01-05" }, severity: "high" });
        await add("Waits for Petr", { severity: "high", wait: { who: "Petr" } });
        await add("Of somebody else", { severity: "high", fields: { assignee: "dana" } });
        await add("No severity and no day");

        const sorted = sortWeek({ items: openItems(), week: WEEK, blocked: new Set() });

        expect(sorted.candidates.map((item) => item.id)).toEqual([dated, critical]);
        expect(sorted.standing.map(({ item }) => item.id)).toEqual([held]);
        expect(sorted.unranked).toBe(1);
    });

    test("an item larger than a day goes on, and one that cannot end before its due day stays out", async () => {
        const large = await add("Write the plan", { severity: "high", fields: { estimate: 10 } });
        const tight = await add("Due before that week", { fields: { due: "2027-01-08", estimate: 9 } });
        const late = await add("Late report", { fields: { due: "2026-12-29", estimate: 1 } });
        const rooms = ["2027-01-11", "2027-01-12", "2027-01-13"].map((day) => ({ day, minutes: 360 }));
        const week = { first: "2027-01-11", last: "2027-01-17" };

        // Planned from Monday the 4th for the week after: a due day between the two is still to come.
        const { placed, left } = placeItems({
            candidates: sortWeek({ items: openItems(), week, blocked: new Set() }).candidates,
            rooms,
            defaultHours: 1,
            today: "2027-01-04",
        });

        expect(left.map(({ item }) => item.id)).toEqual([tight]);
        expect(placed.map(({ item }) => item.id)).toEqual([late, large]);
        expect(placed[0]?.parts).toEqual([{ day: "2027-01-11", minutes: 60 }]);
        expect(placed[1]?.parts).toEqual([
            { day: "2027-01-11", minutes: 300 },
            { day: "2027-01-12", minutes: 300 },
        ]);
    });
});

const busy =
    (events: BusyEvent[]): BusyReader =>
    async () => ({ ok: true, events });

const ask = (reader: BusyReader | undefined) => ({
    ctx: ctx(),
    settings: DEFAULT_WEEK_SETTINGS,
    busy: reader,
    now: NOW,
});

describe("week", () => {
    test("proposes around the meetings, keeps a share free and leaves an own due day alone", async () => {
        const dated = await add("Send the offer", { fields: { due: "2027-01-15", estimate: 6 } });
        const reply = await weekPlan({}, ask(busy([meeting(4, 9, 17)])));

        if (!reply.ok) {
            throw new Error(reply.diagnostics[0]?.message);
        }

        expect(reply.data.days[0]).toMatchObject({ day: "2027-01-04", free: 0, room: 0, meetings: { count: 1 } });
        expect(reply.data.days[1]).toMatchObject({ free: 8, room: 6.4 });
        expect(reply.data.proposals).toEqual([
            expect.objectContaining({ ref: dated, start: "2027-01-05", due: "2027-01-15", ownDue: "2027-01-15" }),
        ]);
    });

    test("a calendar that cannot be read is named with its fix and proposes nothing until planned without it", async () => {
        await add("Send the offer", { severity: "high" });
        const blocked: BusyReader = async () => ({ ok: false, reason: "no access", fix: "grant it" });

        const first = await weekPlan({}, ask(blocked));
        const second = await weekPlan({ withoutCalendar: true }, ask(blocked));

        expect(first.ok && first.data.calendar).toMatchObject({
            state: "blocked",
            reason: "no access",
            fix: "grant it",
        });
        expect(first.ok && first.data.proposals).toEqual([]);
        // Nobody counted the meetings, so no number about them is given, here or in the text of the CLI and MCP.
        expect(first.ok && first.data.days[0]).toMatchObject({ meetings: null, free: null, room: null });
        const text = first.ok
            ? workFormatters()
                  .week.text(first.data, {} as never)
                  .join("\n")
            : "";
        expect(text).toContain("2027-01-04  free hours not known\n");
        expect(text).not.toContain("meeting");
        expect(second.ok && second.data.calendar.state).toBe("without");
        expect(second.ok && second.data.days[0]).toMatchObject({ meetings: null, free: 8 });
        expect(second.ok && second.data.proposals).toHaveLength(1);
    });

    test("an item that stands takes its hours once, from its start, not a share of every day", async () => {
        await add("Send the offer", { fields: { start: "2027-01-04", due: "2027-01-15", estimate: 2 } });
        const reply = await weekPlan({}, ask(busy([])));

        expect(reply.ok && reply.data.standing).toEqual([expect.objectContaining({ day: "2027-01-04", hours: 2 })]);
        expect(reply.ok && reply.data.days[1]).toMatchObject({ standing: 0, room: 6.4 });
    });

    test("an item whose days overlap the week stands in it, and gets no new start", async () => {
        const spanning = await add("Long job", { fields: { start: "2026-12-28", due: "2027-01-22", estimate: 3 } });
        const reply = await weekPlan({}, ask(busy([])));

        expect(reply.ok && reply.data.proposals).toEqual([]);
        expect(reply.ok && reply.data.standing).toEqual([
            expect.objectContaining({ ref: spanning, day: "2027-01-04", hours: 3 }),
        ]);

        // The week after: the item is there, and its hours are held once, in the week before.
        const next = await weekPlan({ from: "2027-01-11" }, ask(busy([])));
        expect(next.ok && next.data.proposals).toEqual([]);
        expect(next.ok && next.data.standing).toEqual([
            expect.objectContaining({ ref: spanning, day: "2027-01-11", hours: 0 }),
        ]);
        expect(next.ok && next.data.days[0]).toMatchObject({ standing: 0, room: 6.4 });
    });

    test("the text names what stands in each day beside what is proposed", async () => {
        const held = await add("Send the offer", { fields: { start: "2027-01-05", estimate: 2 } });
        await add("Fix the checkout", { severity: "high" });
        const reply = await weekPlan({}, ask(busy([])));
        const text = reply.ok ? workFormatters().week.text(reply.data, {} as never) : [];

        expect(text).toContain(`already planned  2027-01-05  ${held}  2 h  Send the offer`);
    });

    test("working hours that are empty are refused", async () => {
        const settings = resolveWeekSettings({ from: "18:00" });
        const reply = await weekPlan({}, { ...ask(undefined), settings });

        expect(reply.ok === false && reply.diagnostics[0]?.code).toBe("WEEK_HOURS");
    });

    test("only the owner accepts, and the reply keeps the days from before for an undo", async () => {
        const id = await add("Send the offer", { severity: "high" });
        const items = [{ ref: id, start: "2027-01-05", due: "2027-01-06" }];

        const refused = await weekAccept({ items }, { ctx: ctx(AGENT), dryRun: false, request: undefined });
        expect(refused.ok === false && refused.diagnostics[0]?.code).toBe("OWNER_REQUIRED");

        const taken = await weekAccept({ items }, { ctx: ctx(), dryRun: false, request: undefined });
        expect(taken.ok && taken.data.items[0]?.before).toEqual({ start: null, due: null });

        expect(showItem(db, id)?.item.fields).toMatchObject({ start: "2027-01-05", due: "2027-01-06" });
    });

    test("a due day that the item has never moves later", async () => {
        const id = await add("Send the offer", { fields: { due: "2027-01-06" } });
        const accept = (due: string, dryRun = false) =>
            weekAccept({ items: [{ ref: id, start: "2027-01-05", due }] }, { ctx: ctx(), dryRun, request: undefined });

        const later = await accept("2027-01-15");
        expect(later.ok === false && later.diagnostics[0]?.code).toBe("DUE_LATER");
        expect(later.diagnostics[0]?.message).toStartWith(`${id} is due on 2027-01-06, and the plan says 2027-01-15.`);
        expect((await accept("2027-01-15", true)).ok).toBe(false);
        expect(showItem(db, id)?.item.fields).toMatchObject({ due: "2027-01-06" });
        expect(showItem(db, id)?.item.fields.start).toBeUndefined();
        expect((await accept("2027-01-06")).ok).toBe(true);
    });

    test("a change that comes between the check and the write refuses the row", async () => {
        const id = await add("Send the offer", { severity: "high" });
        const items = [{ ref: id, start: "2027-01-05", due: "2027-01-06" }];
        const accepting = weekAccept({ items }, { ctx: ctx(), dryRun: false, request: undefined });
        await write(ctx(), { verb: "edit", ref: id, fields: { due: "2027-01-04" } });
        const reply = await accepting;

        expect(reply.ok === false && reply.diagnostics[0]?.code).toBe("REV_CONFLICT");
        expect(showItem(db, id)?.item.fields.due).toBe("2027-01-04");
    });

    test("one bad row writes none of them", async () => {
        const id = await add("Send the offer", { severity: "high" });
        const items = [
            { ref: id, start: "2027-01-05", due: "2027-01-05" },
            { ref: "w_nothing1", start: "2027-01-05", due: "2027-01-05" },
        ];

        const reply = await weekAccept({ items }, { ctx: ctx(), dryRun: false, request: undefined });

        expect(reply.ok).toBe(false);
        expect(openItems()[0]?.fields.start).toBeUndefined();
    });
});
