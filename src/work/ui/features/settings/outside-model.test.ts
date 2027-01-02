import { describe, expect, test } from "bun:test";
import type { IntegrationRow, LastRead, ReaderOption } from "@genesiscz/utils/work/integrations/shapes";
import {
    guessProject,
    integrationWords,
    lookWords,
    namesToChoose,
    namesWith,
    projectsToOffer,
    readerGroups,
    readerKey,
    readerWords,
    routineLine,
    routineWords,
    switchChange,
    switchesOf,
    untouchedReads,
    withScope,
    withUntouched,
} from "./outside-model";

const lastRead = (unnamed: string[]): LastRead => ({ at: "", read: 0, made: 0, known: 0, counts: {}, unnamed });
const scopes = {
    "acme/web": { project: "Shop", from: "2026-12-17" },
    "acme/api": { project: "Api", from: "2026-12-17" },
};

describe("the names an integration may read", () => {
    test("one that is on with no name says that it reads nothing, not that it is not set up", () => {
        const row = { scopes: {}, problem: null, lastRead: null };
        expect(integrationWords({ ...row, enabled: true })).toBe("It is on and reads nothing: no name has a project.");
        expect(integrationWords({ ...row, enabled: false })).toStartWith("Not set up.");
    });

    test("one or two names stand in the line, and the last read says only what is new", () => {
        const row = { problem: null, enabled: true, scopes };

        expect(integrationWords({ ...row, lastRead: null })).toBe("It reads acme/api and acme/web. No read yet.");
        expect(integrationWords({ ...row, lastRead: { ...lastRead([]), made: 1, known: 4 } })).toEndWith(
            "The last read filed 1 new item."
        );
        expect(integrationWords({ ...row, lastRead: { ...lastRead([]), known: 4, behind: true } })).toEndWith(
            "The last read found nothing new. It is still at the older ones."
        );
        expect(
            integrationWords({
                ...row,
                scopes: { ...scopes, "acme/docs": scopes["acme/web"] },
                enabled: false,
                lastRead: null,
            })
        ).toBe("It reads 3 names when it is on.");
    });

    test("the chosen ones come first, and a name that a look and the last read both met stands once", () => {
        const row = { scopes, lastRead: lastRead(["acme/docs", "acme/web"]) };
        expect(namesToChoose(row, ["acme/docs", "acme/app"])).toEqual([
            "acme/api",
            "acme/web",
            "acme/app",
            "acme/docs",
        ]);
    });

    test("one choice keeps the others, and an empty one takes the name out", () => {
        expect(withScope({ scopes }, "acme/docs", "Docs")).toEqual({
            "acme/web": "Shop",
            "acme/api": "Api",
            "acme/docs": "Docs",
        });
        expect(withScope({ scopes }, "acme/web", "")).toEqual({ "acme/api": "Api" });
    });

    test("a filter finds a name without its accents, and an empty one keeps them all", () => {
        const names = ["Petra Malá", "Shop release", "Žaneta"];
        expect(namesWith(names, "mala")).toEqual(["Petra Malá"]);
        expect(namesWith(names, " zan")).toEqual(["Žaneta"]);
        expect(namesWith(names, "")).toEqual(names);
    });

    test("a project without an item yet is still offered, so its name never looks unread", () => {
        expect(projectsToOffer(["Home"], "Shop")).toEqual(["Shop", "Home"]);
        expect(projectsToOffer(["Home"], "Home")).toEqual(["Home"]);
        expect(projectsToOffer(["Home"], undefined)).toEqual(["Home"]);
    });

    test("a look never says that nothing would come from lines that only a model can read", () => {
        const one = { title: "a", project: "Home", place: "b", at: "2026-12-30T09:00:00.000Z" };
        expect(lookWords({ preview: [], counts: { "no-judge": 12 } })).toStartWith("A model would read 12 lines.");
        expect(lookWords({ preview: [one], counts: { "no-judge": 1 } })).toContain("would file 1 without it:");
        expect(lookWords({ preview: [], counts: { "no-task": 3 } })).toContain("would file nothing");
        expect(lookWords({ preview: [one, one], counts: {} })).toBe("A read now would file 2:");
        expect(lookWords({ preview: [], counts: { "no-reader": 5 } })).toBe(
            "Only a model can judge 5 lines, and you chose none."
        );
    });

    test("who reads says what a model gets, how often, and when a window asks first", () => {
        const ai = { chosen: false, does: "finds your tasks", callsPerDay: 40, today: 3, about: "", notes: true };
        const asks = readerWords({ ...ai, reader: { by: "account" } });
        expect(asks).toContain("asks which of your subscriptions");
        expect(asks).toContain("At most 40 calls a day, 3 today.");
        const work = readerWords({ ...ai, reader: { by: "account", account: "work" } });
        expect(work).not.toContain("asks which");
        expect(work).not.toContain("costs money");
        expect(readerWords({ ...ai, reader: { by: "jev", paid: true } })).toContain("Each call costs money.");
        expect(readerWords({ ...ai, reader: { by: "off" } })).toBe(
            "No model reads anything. One that you choose finds your tasks."
        );
    });

    test("the choices stand by what they cost, and the present one is there when this Mac offers it no more", () => {
        const off: ReaderOption = { reader: { by: "off" }, title: "No model", costs: "nothing", note: null };
        const jev: ReaderOption = { reader: { by: "jev", paid: true }, title: "Jev", costs: "money", note: null };
        const plan: ReaderOption = { reader: { by: "account" }, title: "Ask me", costs: "plan", note: null };
        const titles = (now: ReaderOption["reader"]) =>
            readerGroups([off, jev, plan], now).map((group) => group.options.map(({ title }) => title));
        expect(titles({ by: "off" })).toEqual([["No model"], ["Ask me"], ["Jev"]]);
        expect(titles({ by: "proxy", model: "gone/small" })).toEqual([["No model"], ["gone/small", "Ask me"], ["Jev"]]);
        expect(titles({ by: "account", account: "old", paid: true })[2]).toEqual(["old", "Jev"]);
        // The same account with "paid" is another choice: it may cost money.
        expect(readerKey({ by: "account", account: "a" })).not.toBe(
            readerKey({ by: "account", account: "a", paid: true })
        );
    });

    test("a project with the name of the repository is offered as such", () => {
        expect(guessProject("acme/shop-web", ["Home", "Shop-Web"])).toBe("Shop-Web");
        expect(guessProject("acme/other", ["Home"])).toBeNull();
    });
});

test("the switches of Mail say what stands, write one key, and say why they cannot be changed", () => {
    const ai: NonNullable<IntegrationRow["ai"]> = {
        reader: { by: "account" },
        chosen: false,
        does: "finds the mails that need you",
        callsPerDay: 40,
        today: 0,
        about: "",
        notes: true,
    };
    const row = (over: Partial<IntegrationRow>) =>
        ({ id: "mail", label: "Mail", project: "Home", settings: {}, ai, ...over }) as IntegrationRow;
    const sent = (over: Partial<IntegrationRow>) => switchesOf(row(over)).find(({ key }) => key === "sent");

    expect(sent({})).toMatchObject({ checked: false, off: null });
    expect(sent({ settings: { sent: true } })?.checked).toBe(true);
    expect(sent({})?.detail).not.toContain("only counted");
    expect(sent({ ai: { ...ai, reader: { by: "off" } } })?.detail).toContain("sent mails are only counted");
    expect(sent({ project: null })?.off).toBe("Set up Mail first: give at least one name a project.");
    expect(switchChange("sent", true)).toEqual({ settings: { sent: true } });
    expect(switchesOf(row({ id: "github" }))).toEqual([]);
});

test("a routine says what it tells, and why the last time was silent", () => {
    const words = routineWords({ reads: ["done-today", "found:meetings"], problem: null, outcome: "nothing-to-tell" });
    expect(words).toContain("what was done today, then what meetings found and is still open");
    expect(words).toContain("there was nothing to tell");
    expect(routineWords({ reads: ["today"], problem: "phone: off", outcome: "told" })).toContain("phone: off");
});

test("the closed line of a routine says when and where, and what went wrong", () => {
    const row = {
        at: "08:00",
        days: [5, 1, 2, 3, 4],
        minutesBefore: null,
        deliver: ["inbox", "say"],
        problem: null,
    } as const;

    expect(routineLine({ ...row, days: [...row.days], deliver: [...row.deliver] })).toBe(
        "Monday to Friday at 08:00 · Widget inbox, Voice"
    );
    expect(routineLine({ ...row, days: null, deliver: ["note"] })).toBe("Every day at 08:00 · Vault note");
    expect(routineLine({ ...row, days: [6, 3], deliver: ["note"] })).toBe("Wed, Sat at 08:00 · Vault note");
    expect(routineLine({ at: null, days: null, minutesBefore: 10, deliver: ["system"], problem: "phone: off" })).toBe(
        "10 minutes before a meeting · Banner. phone: off"
    );
});

test("each untouched read has its own days, and two that get the same number become one", () => {
    const reads = ["today", "untouched:7", "untouched:30"];

    expect(untouchedReads(reads)).toEqual([
        { read: "untouched:7", days: 7 },
        { read: "untouched:30", days: 30 },
    ]);
    expect(withUntouched(reads, "untouched:7", 14)).toEqual(["today", "untouched:14", "untouched:30"]);
    expect(withUntouched(reads, "untouched:7", 30)).toEqual(["today", "untouched:30"]);
    expect(routineWords({ reads: ["untouched:14"], problem: null, outcome: "told" })).toContain(
        "you have not touched for 14 days"
    );
});
