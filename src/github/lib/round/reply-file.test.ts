import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { parseRoundReplies, replyBody, replyMode } from "./reply-file";

const item = {
    threadId: "PRRT_one",
    reviewer: "coderabbit",
    where: "src/a.ts:12",
    title: "a title",
    context: "what was flagged",
    severity: "medium",
    verdict: "fixed",
    commits: ["abc1234"],
    howFixed: "how",
    confidence: 90,
    reply: "Fixed in abc1234.",
};
const file = (items: unknown[], over: Record<string, unknown> = {}) =>
    SafeJSON.stringify({ pr: 7, round: 1, model: "Model A", intro: "Round 1.", items, ...over }, { strict: true });

describe("parseRoundReplies", () => {
    test("accepts a finding without a thread, a session ref, a deferral and one excerpt alone", () => {
        const parsed = parseRoundReplies(
            file([
                item,
                { ...item, threadId: undefined, ref: "t2", codeAfter: { lang: "ts", code: "a();" } },
                { ...item, threadId: undefined, verdict: "deferred", reason: "waits", commits: undefined },
            ])
        );

        expect(parsed.ok && parsed.replies.items.map((i) => i.commits)).toEqual([["abc1234"], ["abc1234"], []]);
    });

    test("lists every problem with its JSON path", () => {
        const parsed = parseRoundReplies(
            file([{ ...item, severity: undefined, commits: [], extra: 1 }, item], { pr: "7" })
        );
        const paths = parsed.ok ? [] : parsed.problems.map((problem) => problem.split(":")[0]);

        expect(paths).toEqual(["pr", "items[0].extra", "items[0].severity", "items[0].commits", "items"]);
    });

    test("an optional field of the wrong type is a problem, not dropped", () => {
        const parsed = parseRoundReplies(
            file([{ ...item, verdict: "rejected", commits: null, reason: 1, howFixed: 2, verdictNote: 42, model: [] }])
        );
        const paths = parsed.ok ? [] : parsed.problems.map((problem) => problem.split(":")[0]);

        expect(paths).toEqual(
            ["reason", "howFixed", "verdictNote", "model", "commits"].map((field) => `items[0].${field}`)
        );
    });

    test("a file that is not JSON is one problem, not a throw", () => {
        const parsed = parseRoundReplies("{ nope");

        expect(parsed.ok).toBe(false);
    });
});

describe("reviewer rules", () => {
    const rule = { reviewer: "coderabbit", verdict: "fixed", severity: "medium" } as const;

    test("the thread's opener decides, by login and account type", () => {
        expect(replyMode(rule)).toBe("silent");
        expect(replyMode({ ...rule, severity: "major" })).toBe("now");
        expect(replyMode(rule, { login: "carol", accountType: "User" })).toBe("now");
        expect(replyMode(rule, { login: "some-linter", accountType: "Bot" })).toBe("held");
    });

    test("a posted text names a billed bot by its label and marks a deferral", () => {
        expect(replyBody({ reply: "@coderabbitai see abc", verdict: "fixed" })).toBe("CR see abc");
        expect(replyBody({ reply: "later", verdict: "deferred" })).toBe("later\n\n<!-- review-loop: deferred -->");
    });
});
