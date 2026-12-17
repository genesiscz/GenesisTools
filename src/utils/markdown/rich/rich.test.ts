import { describe, expect, it } from "bun:test";
import {
    buildRichCopy,
    cutSections,
    listHeadings,
    richProfile,
    SectionNotFoundError,
} from "@genesiscz/utils/markdown/rich";

const NOTE = `---
created: 2026-12-15 10:00
---

# Draft

## Summary

1. First point
2. Second point

<!-- -->

5. Fifth point, after a break
   - a sub-point

## Full

- **Example:**

  Before:

  \`\`\`java
  List<String> keys;
  \`\`\`

  After:

  \`\`\`ts
  keys: string[];
  \`\`\`
- Next bullet

> [!note] Struck out, no change needed
> EA already knows \`object\`.

> [!quote]-
> Quoted text.

## Removed

Old point.
`;

describe("cutSections", () => {
    it("keeps the body under one heading, without the frontmatter and the heading itself", () => {
        const text = cutSections(NOTE, { section: "Summary" });

        expect(text.startsWith("1. First point")).toBe(true);
        expect(text).not.toContain("## Full");
        expect(text).not.toContain("created:");
    });

    it("drops an excluded section and matches headings without case or emphasis", () => {
        const text = cutSections(NOTE, { excludeSections: ["removed"] });

        expect(text).toContain("## Full");
        expect(text).not.toContain("Old point");
        expect(cutSections("## ~~4. Free~~\n\nBody\n", { section: "4. free" })).toBe("Body\n");
    });

    it("names the headings when the section is missing", () => {
        expect(() => cutSections(NOTE, { section: "Nope" })).toThrow(SectionNotFoundError);
        expect(listHeadings(NOTE).map((heading) => heading.text)).toEqual(["Draft", "Summary", "Full", "Removed"]);
    });
});

describe("buildRichCopy for teams", () => {
    const teams = (section: string) => buildRichCopy({ markdown: NOTE, profile: richProfile("teams"), section }).html;

    it("writes list numbers as text, so Teams cannot renumber them, and drops comments", () => {
        const html = teams("Summary");

        expect(html).not.toContain("<ol");
        expect(html).not.toContain("<!--");
        expect(html).toContain("<p>1. First point</p>");
        expect(html).toContain("<p>5. Fifth point, after a break</p>\n<ul>\n<li>a sub-point</li>");
    });

    it("ends the list before a code block, keeps the order, and drops the language class", () => {
        const html = teams("Full");
        const before = html.indexOf("Before:");
        const java = html.indexOf("List&lt;String&gt; keys;");
        const after = html.indexOf("After:");
        const ts = html.indexOf("keys: string[];");

        expect(before).toBeGreaterThan(-1);
        expect(java).toBeGreaterThan(before);
        expect(after).toBeGreaterThan(java);
        expect(ts).toBeGreaterThan(after);
        expect(html.slice(before, java)).toContain("</ul>");
        expect(html).toContain("<pre><code>List&lt;String&gt; keys;");
        expect(html).not.toContain("language-");
        expect(html).toContain("<li><p>Next bullet</p>");
    });

    it("turns callouts into quotes with a bold title, and headings into bold lines", () => {
        const html = buildRichCopy({ markdown: NOTE, profile: richProfile("teams") }).html;

        expect(html).not.toContain("[!note]");
        expect(html).toContain("<p><strong>Struck out, no change needed</strong></p>\n<p>EA already knows");
        expect(html).toContain("<strong>Quote</strong>");
        expect(html).toContain("<p><strong>Summary</strong></p>");
        expect(html).not.toContain("<h2");
    });
});

describe("rich copy edge cases", () => {
    const teams = (markdown: string) => buildRichCopy({ markdown, profile: richProfile("teams") }).html;

    it("a callout title with a trailing space still gets its body on a line of its own", () => {
        expect(teams("> [!note] Title \n> Body\n")).toContain("<p><strong>Title</strong></p>\n<p>Body");
        expect(teams("> [!tip] Run `x` now\n> Body\n")).toContain("<strong>Run</strong> <code>x</code> now");
    });

    it("takes a code block out of every list around it, also from a nested item", () => {
        const html = teams("- Parent\n  - Child\n\n    ```text\n    payload\n    ```\n");
        const pre = html.indexOf("<pre");
        const opened = html.slice(0, pre).split("<li>").length - 1;
        const closed = html.slice(0, pre).split("</li>").length - 1;

        expect(pre).toBeGreaterThan(-1);
        expect(opened).toBe(closed);
        expect(html.indexOf("Child")).toBeGreaterThan(html.indexOf("Parent"));
        expect(html.indexOf("Child")).toBeLessThan(pre);
    });

    it("a loose numbered task list shows one box per item", () => {
        const html = teams("1. [ ] one\n\n2. [x] two\n");

        expect(html).not.toContain("<input");
        expect(html).toContain("1. ☐");
        expect(html).toContain("2. ☑");
    });

    it("a cut section keeps the reference definitions it uses and the indent of its first line", () => {
        const text = cutSections(
            "[docs]: https://example.com\n[other]: https://other.example\n\n## Summary\n\n[Read][docs]\n",
            {
                section: "Summary",
            }
        );

        expect(text).toBe("[Read][docs]\n\n[docs]: https://example.com\n");
        expect(cutSections("## Code\n\n    run();\n", { section: "Code" })).toBe("    run();\n");
        expect(teams("[docs]: https://example.com\n\n## Summary\n\n[Read][docs]\n")).toContain(
            'href="https://example.com"'
        );
    });
});

describe("buildRichCopy for html and email", () => {
    it("html keeps standard lists, headings and language classes", () => {
        const html = buildRichCopy({ markdown: NOTE, profile: richProfile("html") }).html;

        expect(html).toContain('<ol start="5">');
        expect(html).toContain("<h2>Summary</h2>");
        expect(html).toContain('class="language-java"');
    });

    it("email puts inline CSS on code and quotes", () => {
        const html = buildRichCopy({ markdown: NOTE, profile: richProfile("email") }).html;

        expect(html).toMatch(/<pre style="[^"]*monospace/);
        expect(html).toMatch(/<code style="[^"]*monospace[^"]*">object<\/code>/);
        expect(html).toMatch(/<blockquote style="[^"]*border-left/);
    });
});
