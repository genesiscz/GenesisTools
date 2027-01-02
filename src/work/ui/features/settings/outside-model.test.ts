import { describe, expect, test } from "bun:test";
import type { LastRead } from "@genesiscz/utils/work/integrations/shapes";
import {
    guessProject,
    integrationWords,
    namesToChoose,
    routineWords,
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

    test("a project with the name of the repository is offered as such", () => {
        expect(guessProject("acme/shop-web", ["Home", "Shop-Web"])).toBe("Shop-Web");
        expect(guessProject("acme/other", ["Home"])).toBeNull();
    });
});

test("a routine says what it tells, and why the last time was silent", () => {
    const words = routineWords({ reads: ["done-today", "found:meetings"], problem: null, outcome: "nothing-to-tell" });
    expect(words).toContain("what was done today, then what meetings found and is still open");
    expect(words).toContain("there was nothing to tell");
    expect(routineWords({ reads: ["today"], problem: "phone: off", outcome: "told" })).toContain("phone: off");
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
