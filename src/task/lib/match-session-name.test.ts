import { describe, expect, it } from "bun:test";
import { formatSessionCandidates, matchSessionName } from "@app/task/lib/match-session-name";

const NAMES = ["lint", "zzp-1-admin-test", "metro-2026-05-26_14-30-22", "zzp-2-admin-test", "zzp-2-admin-lint"];

describe("matchSessionName", () => {
    it("takes an exact name even when other names contain it", () => {
        expect(matchSessionName("lint", [...NAMES, "lint-2"])).toEqual({ kind: "exact", name: "lint" });
    });

    it("takes a prefix that only one session has", () => {
        expect(matchSessionName("zzp-1-admin", NAMES)).toEqual({ kind: "unique", name: "zzp-1-admin-test" });
        expect(matchSessionName("metro", NAMES)).toEqual({ kind: "unique", name: "metro-2026-05-26_14-30-22" });
    });

    it("takes a substring that only one session has, ignoring case", () => {
        expect(matchSessionName("ADMIN-TEST-X", ["a-admin-test-x-1"])).toEqual({
            kind: "unique",
            name: "a-admin-test-x-1",
        });
        expect(matchSessionName("1-admin", NAMES)).toEqual({ kind: "unique", name: "zzp-1-admin-test" });
    });

    it("does not take a name that only holds the letters in order", () => {
        expect(matchSessionName("zzp-1-adm-tst", NAMES)).toEqual({ kind: "none" });
        expect(matchSessionName("lnt", NAMES)).toEqual({ kind: "none" });
    });

    it("lists every candidate, sorted, when two or more match", () => {
        expect(matchSessionName("zzp-2", NAMES)).toEqual({
            kind: "ambiguous",
            names: ["zzp-2-admin-lint", "zzp-2-admin-test"],
        });
    });

    it("matches nothing for an empty name or an empty list", () => {
        expect(matchSessionName("", NAMES)).toEqual({ kind: "none" });
        expect(matchSessionName("lint", [])).toEqual({ kind: "none" });
    });
});

describe("formatSessionCandidates", () => {
    it("lists at most five names and counts the rest", () => {
        const names = ["a", "b", "c", "d", "e", "f", "g"];

        expect(formatSessionCandidates(names)).toBe("a, b, c, d, e (and 2 more)");
        expect(formatSessionCandidates(names.slice(0, 5))).toBe("a, b, c, d, e");
        expect(formatSessionCandidates(["a"])).toBe("a");
    });
});
