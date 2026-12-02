import { describe, expect, test } from "bun:test";
import { BriefBudgetError, briefFilePath, buildBrief, medianOf } from "@app/bazar/lib/brief";
import { PROFILES } from "@app/bazar/lib/profiles/index";
import { openBazarDb } from "@app/bazar/lib/store/db";

describe("brief helpers", () => {
    test("medianOf takes the middle value, or the mean of the two middle values", () => {
        expect(medianOf([10_000, 20_000])).toBe(15_000);
        expect(medianOf([1, 2, 9])).toBe(2);
        expect(medianOf([7])).toBe(7);
    });

    test("briefFilePath keeps a cursor name with a slash or dots inside the profile folder", () => {
        const path = briefFilePath({ profile: "ps5", headRunId: 3, label: "../../evil/x", root: "/briefs" });
        expect(path).toBe("/briefs/ps5/run-3...%2F..%2Fevil%2Fx.json");
    });
});

describe("buildBrief", () => {
    const profile = Object.values(PROFILES)[0];

    test("refuses a budget the smallest brief cannot fit, and builds no full brief without save", () => {
        const db = openBazarDb({ path: ":memory:" });

        try {
            const input = {
                sql: db.raw,
                profileId: "ps5",
                profile,
                targets: [],
                window: { mode: "cursor", name: "monitor" } as const,
                sources: ["bazos"],
                now: new Date(),
            };
            expect(() => buildBrief({ ...input, maxBytes: 100 })).toThrow(BriefBudgetError);

            const { brief, full, bytes } = buildBrief({ ...input, maxBytes: 48_000, db: "/scratch/bazar.db" });
            expect(full).toBeNull();
            expect(bytes + 1).toBeLessThanOrEqual(48_000);
            expect(brief.eventsCapped).toBe(false);
            expect(brief.next.verdict).toContain("--db /scratch/bazar.db");
        } finally {
            db.close();
        }
    });
});
