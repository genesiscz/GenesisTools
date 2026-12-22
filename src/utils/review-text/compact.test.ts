import { describe, expect, test } from "bun:test";
import { commentExcerpt, commentTitle, compactComment, compactCommentText, placesIn, placesOutside } from "./compact";

const FENCE = "```";

function section(title: string, body: string): string {
    return `<details>\n<summary>${title}</summary>\n\n${body}\n\n</details>`;
}

describe("compactComment", () => {
    test("a comment without HTML is returned as written, blank lines and all", () => {
        const body = "Please rename this.\n\n\n    indented  \n`a < b` is fine | x |";

        expect(compactComment(body.replace("a < b", "a b"))).toEqual({
            text: body.replace("a < b", "a b"),
            folded: [],
        });
        expect(compactComment(body).text).toContain("`a < b` is fine | x |");
    });

    test("code keeps its HTML, its comments and its blank lines, inside quotes and lists too", () => {
        const code = `${FENCE}html\n<!-- keep -->\n\n\n<details><summary>Prompt for AI agents</summary></details>\n${FENCE}`;
        const quoted = code.replace(/^/gm, "> ");
        const listed = `- step\n  ${code.replace(/\n/g, "\n  ")}`;
        const body = `<!-- gone -->\n${code}\n\n${quoted}\n\n${listed}\n\n<pre>a <b>c</b></pre> and \`<img alt="x">\``;
        const { text, folded } = compactComment(body);

        for (const kept of [code, quoted, listed, "<pre>a <b>c</b></pre>", '`<img alt="x">`']) {
            expect(text).toContain(kept);
        }

        expect(text).not.toContain("gone");
        expect(folded).toEqual([]);
    });

    test("a fence inside a hidden comment does not hide the text after it", () => {
        expect(compactComment(`<!-- state\n${FENCE}\n-->\nThe lock is never released.`).text).toBe(
            "The lock is never released."
        );
    });

    test("a code span that crosses a line keeps its HTML comment, also inside a quote", () => {
        const span = "`before\nthe <!-- example --> comment\nafter`";

        expect(compactComment(span).text).toBe(span);
        expect(compactComment(span.replace(/^/gm, "> ")).text).toBe(span.replace(/^/gm, "> "));
    });

    test.each(["\n\n", "\n- item ", "\n## ", "\n***\n", "\n- - -\n", "\n___\n", "\n<!-- marker -->\n"])(
        "a stray backtick does not pair across %p",
        (gap) => {
            const text = compactComment(`a \`stray${gap}one <!-- hidden --> two \``).text;

            expect(text).not.toContain("hidden");
        }
    );

    test("an icon becomes its alt text, a picture with content keeps its link", () => {
        const icon = '<picture><source srcset="d.svg"><img src="l.svg" alt=""></picture> Major';
        const named = '<img src="https://example.com/severity-high.svg" width="20"> Path traversal';
        const photo = '<img alt="the broken row" width="900" height="62" src="https://example.com/shot.png">';

        expect(compactComment(icon).text).toBe("Major");
        expect(compactComment('<img alt="High severity" src="h.svg"> Leak').text).toBe("High severity Leak");
        expect(compactComment(named).text).toBe("severity-high Path traversal");
        expect(compactComment(photo).text).toBe("![the broken row](https://example.com/shot.png)");
    });

    test("layout tags become the markdown that says the same, and unknown tags stay", () => {
        const body =
            '<h3>Two <code>a &lt; b</code> checks</h3><p>See <a href="https://example.com/r"><b>rule 7</b></a>.</p>' +
            "<ul><li>one</li><li>2<sup>10</sup> rows</li></ul><del>old</del> Use Map<string, Row>.";

        expect(compactComment(body).text).toBe(
            "### Two `a < b` checks\n\nSee [rule 7](https://example.com/r).\n\n- one\n- 2^10 rows\n\n~~old~~ Use Map<string, Row>."
        );
        expect(compactComment('Read <a href="https://example.com/x">more').text).toContain("https://example.com/x");
    });

    test("table cells stay on their row", () => {
        const html =
            "<table>\n<tr>\n<td>Rust</td>\n<td>passed</td>\n</tr>\n<tr><td>Go</td><td>failed</td></tr></table>";

        expect(compactComment(html).text).toBe("Rust | passed\n\nGo | failed");
        expect(compactComment("| a<br>b | c |").text).toBe("| a b | c |");
    });

    test("a section that repeats the finding for an agent is folded and named with its size", () => {
        const prompt = section("🤖 Prompt for AI Agents", "x".repeat(1024));
        const text = compactCommentText(`The lock leaks.\n\n${prompt}`);

        expect(text).toMatch(/^The lock leaks\.\n\[folded: 🤖 Prompt for AI Agents 1\.\d KB\]$/);
    });

    test("a place that only a folded section or a hidden comment names is reported", () => {
        const prompt = section(
            "Prompt to fix all issues (2)",
            "In `@src/a.ts` around lines 12 - 14: fix it.\nsrc/b.ts:7 too."
        );
        const body = `See src/b.ts:7.\n${prompt}\n<!-- LOCATIONS lib/c.py#L3-L9 -->`;

        expect(compactComment(body).folded.map((part) => part.places)).toEqual([["src/a.ts:12-14"], ["lib/c.py:3-9"]]);
        expect(compactComment(body, { known: ["src/a.ts:12"] }).folded[0].places).toEqual([]);
    });

    test("a severity that only a hidden comment gives is reported once", () => {
        expect(compactCommentText("<!-- severity:minor -->\nRename it.")).toBe(
            "Rename it.\n[folded: hidden comment, severity minor 0.0 KB]"
        );
        expect(compactCommentText("<!-- severity:minor -->\n<b>Minor</b>: rename it.")).toBe("Minor: rename it.");
    });

    test.each([
        "Prompt injection through the title",
        "src/agent-prompt.ts (2)",
        "Commits are lost on a retry",
        "Tell me more",
        "Outside diff range comments (1)",
    ])("a section with the unknown title %p is kept", (title) => {
        const { text, folded } = compactComment(section(title, "The token is logged."));

        expect(text).toBe(`▸ ${title}\n\nThe token is logged.`);
        expect(folded).toEqual([]);
    });

    test("a known section is kept when it holds a suggested change or a declared severity", () => {
        const suggestion = `${FENCE}suggestion\nconst a = 1;\n${FENCE}`;

        for (const finding of [suggestion, "**Major** · **Security**\n\nThe token is logged."]) {
            const { text, folded } = compactComment(section("Learnings used", finding));
            expect(text).toContain(finding);
            expect(folded).toEqual([]);
        }
    });

    test.each([
        "- ```suggestion\n  const a = 1;\n  ```",
        "1. ~~~suggestion\n   const a = 1;\n   ~~~",
        "> **Major** · **Security**\n> The token is logged.",
    ])("a known section is kept when its finding sits behind list or quote marks: %p", (finding) => {
        expect(compactComment(section("Prompt for AI Agents", finding)).folded).toEqual([]);
    });

    test("only the leaves of a container are folded, so a finding beside them stays", () => {
        const inner = [
            section("Commits", "abc..def"),
            section("Additional comments (1)", "`4-5`: The token is logged."),
        ];
        const { text, folded } = compactComment(section("Review details", inner.join("\n")));

        expect(text).toBe("▸ Review details\n\n▸▸ Additional comments (1)\n\n`4-5`: The token is logged.");
        expect(folded.map((part) => part.title)).toEqual(["Commits"]);
        expect(compactComment(section("Review details", inner[0])).text).toBe("");
    });

    test("a section nobody closed is kept to the end", () => {
        const { text, folded } = compactComment("<details><summary>Commits</summary>\nThe token is logged.");

        expect(text).toBe("▸ Commits\n\nThe token is logged.");
        expect(folded).toEqual([]);
    });
});

describe("a comment on one line", () => {
    const body =
        '<!-- generated:v1 -->\n\n**<picture><img src="a.svg" alt=""></picture> Major** · **Security**\n\n**The `token` is logged.**\n\nIt reaches the day log.';

    test("the title is the first line that is not a badge or the declared severity", () => {
        expect(commentTitle(body)).toBe("The token is logged.");
        expect(commentTitle("![high](https://example.com/h.svg)\n\n## Use a map")).toBe("Use a map");
        expect(commentTitle("![high](https://example.com/h.svg)")).toBeNull();
    });

    test("a section before the sentence that names the defect does not become the title", () => {
        const ran = section("Checked against the callers", "```sh\nrg -n lock\n```");

        expect(commentTitle(`${ran}\n\n**The lock is never released.**`)).toBe("The lock is never released.");
        expect(commentExcerpt(`${ran}\n\n**The lock is never released.**`, 60)).toBe("**The lock is never released.**");
        expect(commentTitle(section("The lock is never released", "It leaks."))).toBe("The lock is never released");
    });

    test("the excerpt flattens the rest and cuts it", () => {
        expect(commentExcerpt(body, 60)).toBe("**The `token` is logged.** It reaches the day log.");
        expect(commentExcerpt("one two\nthree", 8)).toBe("one two…");
    });
});

describe("placesIn", () => {
    test("reads places written out, in words, as a GitHub anchor, and as entries under a file", () => {
        const text =
            "src/a.ts:12-14 and (lib\\b.py:7). At 12:30 see https://example.com/c.ts:1\n" +
            "In `@src/d.ts` around lines 3 to 5\nweb/e.tsx#L8-L9\n▸ src/f.ts (2)\n> `20-21`: The token is logged.";

        expect(placesIn(text)).toEqual([
            "src/a.ts:12-14",
            "lib\\b.py:7",
            "src/d.ts:3-5",
            "web/e.tsx:8-9",
            "src/f.ts:20-21",
        ]);
        expect(placesOutside(["src/a.ts:12", "src/f.ts:20-22"], text)).toEqual([
            "lib\\b.py:7",
            "src/d.ts:3-5",
            "web/e.tsx:8-9",
        ]);
    });
});
