import { describe, expect, it } from "bun:test";
import type { CalendarAuthorizedResult, CalendarInfo, SourceInfo } from "@genesiscz/darwinkit";
import {
    CALENDAR_PLACEHOLDER_IDENTIFIER,
    type CalendarAuthClient,
    CalendarPermissionError,
    DEFAULT_EVENT_WINDOW_DAYS,
    eventDatesAfterUpdate,
    eventRange,
    fetchCalendarSources,
    isPlaceholderCalendarList,
    resolveCalendarReadAccess,
    resolveCalendarWriteAccess,
} from "../apple-calendar";

interface FakeAuth extends CalendarAuthClient {
    requests: number;
    statusChecks: number;
}

type AuthStatus = CalendarAuthorizedResult["status"];

function fakeAuth(status: AuthStatus, afterUpgrade: AuthStatus = status): FakeAuth {
    const auth: FakeAuth = {
        requests: 0,
        statusChecks: 0,
        authorized: async () => ({ status, authorized: status === "fullAccess" }),
        authorizationStatus: async () => {
            auth.statusChecks++;
            return { status, authorized: status === "fullAccess" };
        },
        requestFullAccess: async () => {
            auth.requests++;
            return { status: afterUpgrade, authorized: afterUpgrade === "fullAccess" };
        },
    };
    return auth;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (error) {
        return error;
    }

    return null;
}

describe("resolveCalendarReadAccess", () => {
    it("passes on fullAccess without asking for an upgrade", async () => {
        const auth = fakeAuth("fullAccess");
        const result = await resolveCalendarReadAccess(auth, { requestUpgrade: true });
        expect(result.status).toBe("fullAccess");
        expect(auth.requests).toBe(0);
    });

    it("fails loudly on writeOnly (Add Only) and names the setting to flip", async () => {
        const auth = fakeAuth("writeOnly");
        const error = await rejection(resolveCalendarReadAccess(auth, { requestUpgrade: false }));
        expect(error).toBeInstanceOf(CalendarPermissionError);
        const perm = error as CalendarPermissionError;
        expect(perm.status).toBe("writeOnly");
        expect(perm.message).toContain("Add Only");
        expect(perm.message).toContain("Privacy & Security > Calendars");
        expect(perm.message).toContain("Full Access");
        expect(perm.message).toContain("tools macos calendar doctor");
        expect(auth.requests).toBe(0);
    });

    it("asks macOS once to upgrade writeOnly when requestUpgrade is on, and passes if granted", async () => {
        const auth = fakeAuth("writeOnly", "fullAccess");
        const result = await resolveCalendarReadAccess(auth, { requestUpgrade: true });
        expect(result.status).toBe("fullAccess");
        expect(auth.requests).toBe(1);
    });

    it("still fails when the upgrade is refused", async () => {
        const auth = fakeAuth("writeOnly");
        const error = await rejection(resolveCalendarReadAccess(auth, { requestUpgrade: true }));
        expect(error).toBeInstanceOf(CalendarPermissionError);
        expect(auth.requests).toBe(1);
    });

    it.each(["denied", "restricted", "notDetermined"] as const)(
        "fails on %s without an upgrade attempt",
        async (status) => {
            const auth = fakeAuth(status);
            const error = await rejection(resolveCalendarReadAccess(auth, { requestUpgrade: true }));
            expect(error).toBeInstanceOf(CalendarPermissionError);
            expect((error as CalendarPermissionError).status).toBe(status);
            expect(auth.requests).toBe(0);
        }
    );

    // Regression test: #448 — the caller needs to know BEFORE calling authorized() whether a
    // dialog is about to appear, so it can print "watch for a system dialog". Without a
    // status check, there is nothing to decide that on.
    it("checks the current status before resolving authorization", async () => {
        const auth = fakeAuth("notDetermined", "fullAccess");
        await rejection(resolveCalendarReadAccess(auth));
        expect(auth.statusChecks).toBeGreaterThan(0);
    });
});

describe("resolveCalendarWriteAccess", () => {
    it("accepts writeOnly and fullAccess", async () => {
        expect((await resolveCalendarWriteAccess(fakeAuth("writeOnly"))).status).toBe("writeOnly");
        expect((await resolveCalendarWriteAccess(fakeAuth("fullAccess"))).status).toBe("fullAccess");
    });

    it("rejects denied", async () => {
        const error = await rejection(resolveCalendarWriteAccess(fakeAuth("denied")));
        expect(error).toBeInstanceOf(CalendarPermissionError);
        expect((error as CalendarPermissionError).message).toContain("Add Only or Full Access");
    });
});

describe("isPlaceholderCalendarList", () => {
    const base: CalendarInfo = {
        identifier: "REAL-1",
        title: "Work",
        type: "exchange",
        color: "#000000",
        is_immutable: false,
        allows_content_modifications: true,
        source: "hello@example.com",
    };

    it("recognises the single EventKit placeholder by identifier", () => {
        expect(isPlaceholderCalendarList([{ ...base, identifier: CALENDAR_PLACEHOLDER_IDENTIFIER }])).toBe(true);
    });

    it("recognises the placeholder by its Calendar/Account shape", () => {
        expect(isPlaceholderCalendarList([{ ...base, title: "Calendar", source: "Account" }])).toBe(true);
    });

    it("does not flag real calendars", () => {
        expect(isPlaceholderCalendarList([base])).toBe(false);
        expect(isPlaceholderCalendarList([base, { ...base, identifier: CALENDAR_PLACEHOLDER_IDENTIFIER }])).toBe(false);
        expect(isPlaceholderCalendarList([])).toBe(false);
    });
});

describe("fetchCalendarSources", () => {
    const oneSource: SourceInfo[] = [{ identifier: "s1", title: "iCloud", source_type: "calDAV" }];

    // Regression test: #448 — `list-calendars` ran MacCalendar.listCalendars() (which awaits
    // the permission dialog) in Promise.all with the unguarded getSources(), so DarwinKit
    // rejected getSources() with "Calendar access not authorized. Call calendar.authorized
    // first." while the dialog was still on screen. fetchCalendarSources must not call the
    // raw fetch until the authorization decision has actually resolved.
    it("waits for the authorization decision before fetching sources, so it never races the permission dialog", async () => {
        const auth = fakeAuth("writeOnly");
        let decided = false;
        const originalAuthorized = auth.authorized;
        auth.authorized = async (opts) => {
            const result = await originalAuthorized(opts);
            decided = true;
            return result;
        };

        const fetchSources = async () => {
            if (!decided) {
                throw new Error("Calendar access not authorized. Call calendar.authorized first.");
            }

            return { sources: oneSource };
        };

        expect(await fetchCalendarSources(auth, fetchSources)).toEqual(oneSource);
    });

    it("accepts writeOnly, since listing sources does not require full read access", async () => {
        const auth = fakeAuth("writeOnly");
        const sources = await fetchCalendarSources(auth, async () => ({ sources: oneSource }));
        expect(sources).toEqual(oneSource);
    });

    it("rejects with a friendly CalendarPermissionError when access is denied", async () => {
        const auth = fakeAuth("denied");
        const error = await rejection(fetchCalendarSources(auth, async () => ({ sources: [] })));
        expect(error).toBeInstanceOf(CalendarPermissionError);
    });

    // Regression test: #448 — even if the guard passed, a stray raw DarwinKit message from
    // the underlying fetch must still reach the user translated, never as the internal hint.
    it("translates a raw DarwinKit access error from the fetch itself", async () => {
        const auth = fakeAuth("fullAccess");
        const fetchSources = async (): Promise<{ sources: SourceInfo[] }> => {
            throw new Error("Calendar access not authorized. Call calendar.authorized first.");
        };

        const error = (await rejection(fetchCalendarSources(auth, fetchSources))) as Error;
        expect(error.message).not.toContain("calendar.authorized first");
        expect(error.message).toContain("Calendar");
    });
});

describe("eventRange", () => {
    const now = new Date("2026-12-02T10:00:00.000Z");

    it("reads from now to 30 days later when it gets no range", () => {
        expect(DEFAULT_EVENT_WINDOW_DAYS).toBe(30);
        expect(eventRange({}, now)).toEqual({ from: now, to: new Date("2027-01-01T10:00:00.000Z") });
    });

    it("counts the default end from a given start, and keeps a given end", () => {
        const from = new Date("2026-11-25T00:00:00.000Z");
        const to = new Date("2026-11-30T00:00:00.000Z");

        expect(eventRange({ from }, now).to).toEqual(new Date("2026-12-25T00:00:00.000Z"));
        expect(eventRange({ from, to }, now)).toEqual({ from, to });
    });
});

describe("eventDatesAfterUpdate", () => {
    const existing = { start_date: "2026-11-27T12:00:00.000Z", end_date: "2026-11-27T12:30:00.000Z" };
    const moved = new Date("2026-12-05T12:00:00.000Z");

    it("moves the end with the start when asked to keep the length", () => {
        expect(eventDatesAfterUpdate(existing, { startDate: moved, keepDuration: true })).toEqual({
            startDate: moved,
            endDate: new Date("2026-12-05T12:30:00.000Z"),
        });
    });

    it("negative control: without the option the end stays, and a start after it is left for the caller to refuse", () => {
        const dates = eventDatesAfterUpdate(existing, { startDate: moved });

        expect(dates.endDate).toEqual(new Date(existing.end_date));
        expect(dates.endDate.getTime()).toBeLessThan(dates.startDate.getTime());
    });

    it("keeps a given end even when asked to keep the length", () => {
        const endDate = new Date("2026-12-05T14:00:00.000Z");

        expect(eventDatesAfterUpdate(existing, { startDate: moved, endDate, keepDuration: true }).endDate).toEqual(
            endDate
        );
    });

    it("changes nothing when it gets no dates", () => {
        expect(eventDatesAfterUpdate(existing, {})).toEqual({
            startDate: new Date(existing.start_date),
            endDate: new Date(existing.end_date),
        });
    });
});
