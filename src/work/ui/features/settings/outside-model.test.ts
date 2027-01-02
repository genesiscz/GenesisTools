import { describe, expect, test } from "bun:test";
import type { LastRead } from "@genesiscz/utils/work/integrations/shapes";
import {
    guessProject,
    namesToChoose,
    projectsToOffer,
    routineWords,
    runProblem,
    withSavedRow,
    withScope,
} from "./outside-model";

const lastRead = (unnamed: string[]): LastRead => ({ at: "", read: 0, made: 0, known: 0, counts: {}, unnamed });
const scopes = {
    "acme/web": { project: "Shop", from: "2026-12-17" },
    "acme/api": { project: "Api", from: "2026-12-17" },
};

describe("the names an integration may read", () => {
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

    test("the project that a name has is offered also when no item has it yet", () => {
        expect(projectsToOffer(["Shop"], "Docs")).toEqual(["Docs", "Shop"]);
        expect(projectsToOffer(["Shop"], "Shop")).toEqual(["Shop"]);
        expect(projectsToOffer(["Shop"], undefined)).toEqual(["Shop"]);
    });

    test("the saved row stands in the read at once, so the next choice does not bring a removed name back", () => {
        const rows = [
            { id: "github", scopes },
            { id: "gitlab", scopes: {} },
        ];
        const saved = { id: "github", scopes: { "acme/api": scopes["acme/api"] } };
        const [github, gitlab] = withSavedRow(rows, saved);
        expect(withScope(github, "acme/docs", "Docs")).toEqual({ "acme/api": "Api", "acme/docs": "Docs" });
        expect(gitlab).toBe(rows[1]);
    });

    test("a project with the name of the repository is offered as such", () => {
        expect(guessProject("acme/shop-web", ["Home", "Shop-Web"])).toBe("Shop-Web");
        expect(guessProject("acme/other", ["Home"])).toBeNull();
    });
});

test("a run that was stopped says how to fix it", () => {
    expect(runProblem({ problem: "No access.", fix: "Grant it." })).toBe("No access. Fix: Grant it.");
    expect(runProblem({ problem: "No access.", fix: null })).toBe("No access.");
    expect(runProblem({ problem: null, fix: null })).toBeNull();
});

test("a routine says what it tells, and why the last time was silent", () => {
    const words = routineWords({ reads: ["done-today", "found:meetings"], problem: null, outcome: "nothing-to-tell" });
    expect(words).toContain("what was done today, then what meetings found and is still open");
    expect(words).toContain("there was nothing to tell");
    expect(routineWords({ reads: ["today"], problem: "phone: off", outcome: "told" })).toContain("phone: off");
});
