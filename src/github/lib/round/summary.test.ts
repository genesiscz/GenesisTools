import { describe, expect, test } from "bun:test";
import type { RoundReplies } from "./reply-file";
import { renderRoundSummary } from "./summary";

const replies: RoundReplies = {
    pr: 7,
    round: 2,
    model: "Model A",
    judge: "Model B",
    intro: "Round 2, after @coderabbitai.",
    items: [
        {
            threadId: "PRRT_one",
            reviewer: "coderabbit",
            where: "src/a.ts:12",
            title: "A silent one",
            context: "flagged",
            severity: "low",
            verdict: "fixed",
            commits: ["abc1234def"],
            howFixed: "so",
            confidence: 80,
            reply: "Fixed.",
        },
        {
            reviewer: "carol",
            where: "src/b.ts:1",
            title: "No thread",
            context: "flagged",
            severity: "low",
            verdict: "deferred",
            reason: "waits for the parser",
            confidence: 60,
            reply: "Later.",
        },
    ],
};

describe("renderRoundSummary", () => {
    test("renders the heading in Prague time, linked commits and the answers that have no thread reply", () => {
        const text = renderRoundSummary({
            replies,
            repo: "acme/web",
            commits: [{ sha: "abc1234def000", subject: "fix a thing" }],
            now: new Date("2026-03-10T09:05:00Z"),
        });

        expect(text).toStartWith(
            "# Review fixes 2026-03-10 10:05 from Model A judged by Model B\n\nRound 2, after CR."
        );
        expect(text).toContain("## A silent one (CR)");
        expect(text).toContain("- **Commit(s)**: [abc1234de](https://github.com/acme/web/commit/abc1234def)");
        expect(text).toContain("- **Reply** (thread resolved, no thread reply): Fixed.");
        expect(text).toContain("## No thread (carol, no thread)");
        expect(text).toContain("- **Deferred because**: waits for the parser");
        expect(text).toContain("## Commits this round\n- [abc1234de](");
        expect(text).toContain("<sub>Threads: src/a.ts:12 accepted</sub>");
    });
});
