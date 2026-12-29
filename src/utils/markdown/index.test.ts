import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveLineWidth, renderMarkdownToCli } from "@genesiscz/utils/markdown";
import { htmlToText } from "@genesiscz/utils/markdown/html-to-text";
import { codeLinksToTokens, collapseIncludes, linesToken, resolveIncludes } from "@genesiscz/utils/markdown/includes";
import { mapOutsideCode } from "@genesiscz/utils/markdown/outside-code";
import { UNREAD_FORMULA, UNREAD_SPLIT } from "@genesiscz/utils/text/unread";

/**
 * Runs `fn` with `process.stdout.columns` set to `columns`, then puts back exactly what was there:
 * the original own property, or no own property at all. A piped stdout often has no own `columns`,
 * and assigning the old value back to a property `defineProperty` created read-only would throw.
 */
function withStdoutColumns(columns: number | undefined, fn: () => void): void {
    const original = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true, writable: true });

    try {
        fn();
    } finally {
        if (original) {
            Object.defineProperty(process.stdout, "columns", original);
        } else {
            Reflect.deleteProperty(process.stdout, "columns");
        }
    }
}

/**
 * Two markdown-it 15 / @mdit/plugin-alert 2 adaptations fail SILENTLY, which is
 * why they are pinned here rather than left to a typecheck:
 *
 *  - plugin-alert 2 renamed `openRender`/`closeRender`/`titleRender` to
 *    `openRenderer`/`closeRenderer`/`titleRenderer`. An unknown option is
 *    ignored and the plugin falls back to a plain blockquote, so the icon and
 *    the palette colour just disappear.
 *  - markdown-it 15 lets `attrGet` return a number, so the alignment probe has
 *    to stringify before `includes()`. A non-string simply reports "no
 *    alignment" and every column quietly renders left-aligned.
 */

describe("renderMarkdownToCli", () => {
    it("renders GitHub alerts through the custom renderers, icon and title included", () => {
        const out = renderMarkdownToCli("> [!WARNING]\n> careful now\n", { width: 40, color: false });

        expect(out).toContain("⚠️ Warning");
        expect(out).toContain("careful now");
    });

    it("gives each alert kind its own icon", () => {
        const note = renderMarkdownToCli("> [!NOTE]\n> take note\n", { width: 40, color: false });
        const tip = renderMarkdownToCli("> [!TIP]\n> a tip\n", { width: 40, color: false });

        expect(note).toContain("ℹ️ Note");
        expect(tip).toContain("💡 Tip");
    });

    it("keeps the alert body under its own title", () => {
        const out = renderMarkdownToCli("> [!CAUTION]\n> stop\n", { width: 40, color: false });

        expect(out).toContain("🔴 Caution");
        expect(out.indexOf("🔴 Caution")).toBeLessThan(out.indexOf("stop"));
    });

    it("right-aligns a column the table header marks as right-aligned", () => {
        const aligned = renderMarkdownToCli("| head | num |\n|:-----|----:|\n| a | 7 |\n", {
            width: 40,
            color: false,
        });
        const unaligned = renderMarkdownToCli("| head | num |\n|------|-----|\n| a | 7 |\n", {
            width: 40,
            color: false,
        });

        expect(aligned).toContain("│   7 │");
        expect(unaligned).toContain("│ 7   │");
    });

    it("centres a column the table header marks as centred", () => {
        const out = renderMarkdownToCli("| head | mid |\n|:-----|:---:|\n| a | 7 |\n", { width: 40, color: false });

        expect(out).toContain("│  7  │");
    });

    // Regression test: #452 — cli-html's own default width is `Math.min(120, terminalSize()
    // .columns - 2)`. A pseudo-terminal that reports 0 columns (script, some CI runners,
    // editors' embedded terminals) made that go negative, which wrapped every single word
    // onto its own line. `effectiveLineWidth` is the value this module now hands cli-html
    // instead of letting it compute its own.
    it("treats a terminal width of 0 as 80 columns instead of going negative", () => {
        withStdoutColumns(0, () => {
            expect(effectiveLineWidth(undefined)).toBe(80);
        });
    });

    it("treats an undefined terminal width as 80 columns", () => {
        // `columns` is typed as always present; piped/non-TTY stdout reports it as
        // `undefined` at runtime regardless, which is the case being reproduced here.
        withStdoutColumns(undefined, () => {
            expect(effectiveLineWidth(undefined)).toBe(80);
        });
    });

    it("an explicit width always wins over the terminal width", () => {
        withStdoutColumns(0, () => {
            expect(effectiveLineWidth(40)).toBe(40);
        });
    });

    it("keeps cli-html's two-column margin on a normal terminal", () => {
        withStdoutColumns(100, () => {
            expect(effectiveLineWidth(undefined)).toBe(98);
        });
    });

    it("keeps cli-html's 120-column cap on a wide terminal", () => {
        withStdoutColumns(200, () => {
            expect(effectiveLineWidth(undefined)).toBe(120);
        });
    });
});

describe("markdown includes", () => {
    const dir = mkdtempSync(join(tmpdir(), "md-includes-"));
    const source = join(dir, "widget.ts");
    const fixed = () => new Date("2026-10-01T16:00:00Z");
    const later = () => new Date("2026-10-02T09:00:00Z");

    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("resolves a token into a marked block that collapses back to the token", async () => {
        writeFileSync(source, "const a = 1;\nconst b = 2;\nconst c = 3;\n");
        const text = `# Note\n\n{{lines path="widget.ts" range="2-3"}}\n\nAfter.\n`;
        const result = await resolveIncludes(text, { cwd: dir, now: fixed });

        expect(result.outcomes.map((o) => o.action)).toEqual(["added"]);
        expect(result.text).toContain("<!-- md:include sig=");
        expect(result.text).toContain("const b = 2;\nconst c = 3;");
        expect(result.text).not.toContain("const a = 1;");
        expect(collapseIncludes(result.text)).toBe(text);
    });

    it("a refresh with the same content leaves the file byte for byte, a changed file refreshes the block", async () => {
        writeFileSync(source, "const a = 1;\nconst b = 2;\nconst c = 3;\n");
        const first = await resolveIncludes(`{{lines path="widget.ts" range="2-3"}}\n`, { cwd: dir, now: fixed });
        const again = await resolveIncludes(first.text, { cwd: dir, now: later });

        expect(again.text).toBe(first.text);
        expect(again.outcomes.map((o) => o.action)).toEqual(["unchanged"]);

        writeFileSync(source, "const a = 1;\nconst b = 20;\nconst c = 3;\n");
        const changed = await resolveIncludes(first.text, { cwd: dir, now: later });

        expect(changed.outcomes.map((o) => o.action)).toEqual(["refreshed"]);
        expect(changed.text).toContain("const b = 20;");
        expect(collapseIncludes(changed.text)).toBe(collapseIncludes(first.text));
        expect((await resolveIncludes(first.text, { cwd: dir, refresh: false })).text).toBe(first.text);
    });

    it("a failing token stays as written, a failing refresh keeps the old block, an image token is skipped", async () => {
        writeFileSync(source, "const a = 1;\n");
        const missing = '{{lines path="gone.ts" range="1-2"}}';
        const failed = await resolveIncludes(`${missing}\n{{image path="x.png"}}\n`, { cwd: dir });

        expect(failed.text).toBe(`${missing}\n{{image path="x.png"}}\n`);
        expect(failed.outcomes.map((o) => o.action)).toEqual(["failed", "skipped"]);

        const block = (await resolveIncludes('{{lines path="widget.ts" range="1-1"}}\n', { cwd: dir })).text;
        renameSync(source, `${source}.moved`);

        try {
            const kept = await resolveIncludes(block, { cwd: dir });

            expect(kept.text).toBe(block);
            expect(kept.outcomes[0]?.action).toBe("failed");
        } finally {
            renameSync(`${source}.moved`, source);
        }
    });

    it("an include block written inside a fenced example stays text, and so does a token after it in the fence", async () => {
        writeFileSync(source, "const a = 1;\n");
        const block = (await resolveIncludes('{{lines path="widget.ts" range="1-1"}}\n', { cwd: dir, now: fixed }))
            .text;
        writeFileSync(source, "const a = 2;\n");
        const text = `Example:\n\n\`\`\`\`\n${block}{{lines path="widget.ts" range="1-1"}}\n\`\`\`\`\n`;
        const result = await resolveIncludes(text, { cwd: dir, now: later });

        expect(result.text).toBe(text);
        expect(result.outcomes).toEqual([]);
    });

    it("a marker line with an info string does not close a fence, so the block after the fence still refreshes", async () => {
        writeFileSync(source, "const a = 1;\n");
        const block = (await resolveIncludes('{{lines path="widget.ts" range="1-1"}}\n', { cwd: dir, now: fixed }))
            .text;
        writeFileSync(source, "const a = 2;\n");
        const fenced = "```md\nexample\n```js\n```\n";
        const result = await resolveIncludes(`${fenced}\nReal:\n\n${block}`, { cwd: dir, now: later });

        expect(result.outcomes.map((o) => o.action)).toEqual(["refreshed"]);
        expect(result.text.startsWith(fenced)).toBe(true);
        expect(result.text).toContain("const a = 2;");
    });

    it("an escaped token example stays escaped when a real token beside it resolves", async () => {
        writeFileSync(source, "const a = 1;\n");
        const text = 'Write \\{{lines path="x.ts"}} for an excerpt:\n\n{{lines path="widget.ts" range="1-1"}}\n';
        const result = await resolveIncludes(text, { cwd: dir, now: fixed });

        expect(result.outcomes.map((o) => o.action)).toEqual(["added"]);
        expect(result.text.startsWith('Write \\{{lines path="x.ts"}} for an excerpt:\n\n')).toBe(true);
        expect(collapseIncludes(result.text)).toBe(text);
    });

    it("an include block written inside an inline code span stays text", async () => {
        writeFileSync(source, "const a = 2;\n");
        const text =
            'Write `<!-- md:include sig=abc {{lines path="widget.ts" range="1-1"}} -->old<!-- /md:include -->` to keep it.\n';
        const result = await resolveIncludes(text, { cwd: dir, now: later });

        expect(result.text).toBe(text);
        expect(result.outcomes).toEqual([]);
    });

    it("a token inside a sentence gets its own paragraph and still collapses to the sentence", async () => {
        writeFileSync(source, "const a = 1;\nconst b = 2;\n");
        const text = 'See {{lines path="widget.ts" range="1-2"}} for the setup.\n';
        const result = await resolveIncludes(text, { cwd: dir });

        expect(result.text).toContain("See \n\n<!-- md:include sig=");
        expect(result.text).toContain(" inline {{lines");
        expect(collapseIncludes(result.text)).toBe(text);
    });

    it("adds a lines token under the paragraph of each link to source lines, once", () => {
        writeFileSync(source, "x\n".repeat(40));
        const text = [
            `**Loader.** [widget.ts:5](file://${source}#L5) and more`,
            "same paragraph",
            "",
            `[whole](file://${source})`,
            "",
            `\`[syntax](file://${source}#L12)\` is how a link is written`,
            "",
            "```",
            `[in code](file://${source}#L9)`,
            "```",
            `[range](file://${source}#L20-L24)`,
            "",
            `[pasted](file://${source}#L30)`,
            "",
            "```ts",
            "x",
            "```",
        ].join("\n");
        const result = codeLinksToTokens(text, { context: 4 });

        expect(result.inserted.map((i) => i.range)).toEqual(["5-8", "20-24"]);
        expect(result.text.split("\n").slice(0, 5)).toEqual([
            `**Loader.** [widget.ts:5](file://${source}#L5) and more`,
            "same paragraph",
            "",
            linesToken(source, "5-8"),
            "",
        ]);
        expect(result.skipped.map((s) => s.reason)).toEqual([
            "links to the whole file, not to lines",
            "a code block already follows the paragraph",
        ]);
        expect(codeLinksToTokens(result.text, { context: 4 }).inserted).toEqual([]);
    });
});

describe("mapOutsideCode", () => {
    it("hands prose over line by line, minus inline code, and leaves fences as written", () => {
        const seen: string[] = [];
        const text = [
            "a `b` c ``d`` e",
            "```md",
            "in fence `x`",
            "```",
            "~~~",
            "also fenced",
            "~~~~",
            "tail `open",
        ].join("\n");

        const out = mapOutsideCode(text, (prose) => {
            seen.push(prose);
            return prose.toUpperCase();
        });

        expect(seen).toEqual(["a ", " c ", " e", "tail ", "open"]);
        expect(out).toBe(
            ["A `b` C ``d`` E", "```md", "in fence `x`", "```", "~~~", "also fenced", "~~~~", "TAIL `OPEN"].join("\n")
        );
    });

    it("a fence closes only on a fence at least as long, and an unclosed one runs to the end", () => {
        const upper = (prose: string) => prose.toUpperCase();

        expect(mapOutsideCode(["````", "```", "x", "````", "y"].join("\n"), upper)).toBe(
            ["````", "```", "x", "````", "Y"].join("\n")
        );
        expect(mapOutsideCode(["```", "x", "y"].join("\n"), upper)).toBe(["```", "x", "y"].join("\n"));
    });
});

it("a page as text keeps what stands above and below the line", () => {
    const page = [
        "<p>One cloud holds 10<sup>9</sup> droplets of H<sub>2</sub>O, 5 m<sup>2</sup> wide.<sup><a href='#1'>[1]</a></sup></p>",
        "<p>The 19<sup>th</sup> try gave 10<sup>-3</sup> of v<sub>max</sub> and 3&sup2;.</p>",
    ].join("");
    expect(htmlToText(page)).toBe(
        "One cloud holds 10⁹ droplets of H₂O, 5 m² wide. The 19th try gave 10⁻³ of v_(max) and 3²."
    );
});

it.each([
    ["10<span class='sup'>9</span> drops", "10⁹ drops"],
    ["10<span style='vertical-align: super'>9</span> drops", "10⁹ drops"],
    ["10<span class='x7'>9</span> drops", `10${UNREAD_SPLIT}9 drops`],
    ["1<span>,</span>000<wbr>000", "1,000000"],
    ["<math><mrow><msup><mn>10</mn><mn>9</mn></msup></mrow></math> drops", "10⁹ drops"],
    [
        "<span style='display: none' class='mwe-math-mathml'><math><mn>1.5</mn><mo>×</mo><msup><mn>10</mn><mn>9</mn></msup><annotation>x</annotation></math></span><img class='mwe-math-fallback' alt='{\\displaystyle}'> drops",
        "1.5 × 10⁹ drops",
    ],
    ["<math><msqrt><mn>2</mn></msqrt></math> m", `${UNREAD_FORMULA} m`],
    ["<img class='latex' src='a.png'> m", `${UNREAD_FORMULA} m`],
    ["<del>500 tonnes</del> 5 <s>kg</s> tonnes <span style='text-decoration: line-through'>net</span>", "5 tonnes"],
    ["<del><p>500 tonnes</p></del><p>5 tonnes</p>", "5 tonnes"],
    ["<p>It <s>is</p><p>was</p>", "It was"],
    [
        "500<sup>[2]</sup> t, 500<sup class='reference'><a href='#n2'>2</a></sup> t. Clouds<sup>3</sup> fly.",
        "500 t, 500 t. Clouds fly.",
    ],
    ["<a href='#top'>10<sup>9</sup> drops</a> of 5 metres<sup>2</sup>", "10⁹ drops of 5 metres²"],
    ["<span hidden>no</span><div style='display:none'><div>no</div></div>yes", "yes"],
    ["<span hidden=''>no</span><span hidden=\"until-found\">no</span><span data-x='hidden'>yes</span>", "yes"],
    ["yes<script>var secret = 1;", "yes"],
    ["yes<style>p { color: red }", "yes"],
    ["<math><mfenced><mi>x</mi><mi>y</mi></mfenced></math> m", "(x, y) m"],
    ["<math><mfenced open='[' close=']' separators=';'><mn>1</mn><mn>2</mn></mfenced></math> m", "[1; 2] m"],
    ["<math><mfenced separators=''><mi>a</mi><mo>+</mo><mi>b</mi></mfenced></math> m", "(a + b) m"],
])("what a reader sees of %p", (html, text) => {
    expect(htmlToText(html)).toBe(text);
});

it("the words of a page: named references keep their case, and a drawing or template inside its own kind is skipped whole", () => {
    expect(htmlToText("<p>&alpha; &Alpha; &copy; &constructor; &nope;</p>")).toBe("α Α © &constructor; &nope;");
    expect(
        htmlToText("<p>P&rcaron;&iacute;li&scaron; &Zcaron;lu&tcaron;; &aring; &lstrok; &bacute; a&nbsp;b</p>")
    ).toBe("Příliš Žluť; å ł &bacute; a b");
    const nested = "<p>a</p><svg><svg/><svg><text>x</text></svg><text>y</text></svg><p>b</p>";
    expect(htmlToText(nested)).toBe("a b");
    expect(htmlToText("<p>a</p><template><template>x</template>y</template><p>b</p>")).toBe("a b");
});
