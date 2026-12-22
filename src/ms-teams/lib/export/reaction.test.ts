import { describe, expect, test } from "bun:test";
import { reactionEmoji, reactionsLine } from "./reaction";

describe("reactions", () => {
    test("a named Teams reaction becomes its emoji", () => {
        expect(reactionEmoji("like")).toBe("👍");
    });

    test("a reaction named by its code point becomes that emoji", () => {
        expect(reactionEmoji("1f389_partypopper")).toBe("🎉");
    });

    test("an unknown reaction keeps its name", () => {
        expect(reactionEmoji("companylogo")).toBe("companylogo");
    });

    test("a name that only looks like a known one keeps its name", () => {
        for (const name of ["constructor", "toString", "ffffff_x", "dead_beef"]) {
            expect(reactionEmoji(name)).toBe(name);
        }
    });

    test("the line shows a count only above one", () => {
        expect(
            reactionsLine([
                { emotion: "like", count: 2 },
                { emotion: "heart", count: 1 },
            ])
        ).toBe("👍 2 · ❤️");
    });
});
