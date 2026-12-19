import { describe, expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { renderMarkdown } from "@app/dev-dashboard/lib/obsidian/markdown";
import { offlineShareAssets } from "@app/dev-dashboard/lib/obsidian/offline-assets";
import { noteSection } from "@app/dev-dashboard/lib/obsidian/share-assets";

const noop = { resolveWikilink: () => null };

test("offline asset reads retry after transient failures", async () => {
    const read = spyOn(fsPromises, "readFile");
    try {
        read.mockRejectedValueOnce(new Error("temporary CSS read failure"));
        await expect(offlineShareAssets(false)).rejects.toThrow("temporary CSS read failure");
        expect((await offlineShareAssets(false)).css).toContain("data:font/woff2;base64,");

        read.mockRejectedValueOnce(new Error("temporary Mermaid read failure"));
        await expect(offlineShareAssets(true)).rejects.toThrow("temporary Mermaid read failure");
        expect((await offlineShareAssets(true)).mermaid?.length).toBeGreaterThan(0);
    } finally {
        read.mockRestore();
    }
});

describe("renderMarkdown", () => {
    test("renders basic markdown", () => {
        const { html } = renderMarkdown("# Hello\n\nWorld", noop);

        expect(html).toContain("<h1");
        expect(html).toContain("Hello");
    });

    test("wikilink to unpublished note renders plain styled text", () => {
        const { html } = renderMarkdown("see [[Other Note]] here", noop);

        expect(html).toContain("Other Note");
        expect(html).not.toContain("href=");
    });

    test("wikilink to vault note links to obsidian route", () => {
        const { html } = renderMarkdown("See [[2026-05-17-TranscriptionFixes]]", {
            resolveWikilink: () => null,
            resolveVaultNotePath: (name) =>
                name === "2026-05-17-TranscriptionFixes" ? "GenesisTools/2026-05-17-TranscriptionFixes.md" : null,
        });

        expect(html).toContain('data-obsidian-note="GenesisTools/2026-05-17-TranscriptionFixes.md"');
        expect(html).toContain("/obsidian?note=GenesisTools%2F2026-05-17-TranscriptionFixes.md");
    });

    test("wikilink to a heading of a vault note keeps the heading in the obsidian route", () => {
        const { html } = renderMarkdown("See [[Other#Some Part]]", {
            resolveWikilink: () => null,
            resolveVaultNotePath: (name) => (name === "Other" || name === "Other#Some Part" ? "Other.md" : null),
        });

        expect(html).toContain('href="/obsidian?note=Other.md#some-part"');
        expect(html).toContain('data-obsidian-note="Other.md"');
    });

    test("wikilink to published note links to share slug", () => {
        const { html } = renderMarkdown("see [[Other Note]] here", {
            resolveWikilink: (name) => (name === "Other Note" ? "abc123" : null),
        });

        expect(html).toContain('href="/share/abc123"');
        expect(html).toContain(">Other Note</a>");
    });

    test("wikilink aliases use alias text", () => {
        const { html } = renderMarkdown("see [[Other Note|this note]] here", {
            resolveWikilink: (name) => (name === "Other Note" ? "abc123" : null),
        });

        expect(html).toContain('href="/share/abc123"');
        expect(html).toContain(">this note</a>");
    });

    test("renders leading tags as metadata pills instead of body text", () => {
        const { html } = renderMarkdown("tags: [braindump, research]\n# Title", noop);

        expect(html).toContain('class="dd-md-meta"');
        expect(html).toContain(">#braindump</span>");
        expect(html).not.toContain("<p>tags:");
    });

    test("strips yaml frontmatter from the article body", () => {
        const { html } = renderMarkdown("---\ntags:\n  - cmux\n---\n# Title", noop);

        expect(html).toContain('class="dd-md-meta"');
        expect(html).not.toContain("<hr>");
        expect(html).not.toContain("tags:");
    });

    test("renders gfm tables and task lists", () => {
        const { html } = renderMarkdown("- [x] done\n\n| A | B |\n| - | - |\n| 1 | 2 |", noop);

        expect(html).toContain('type="checkbox"');
        expect(html).toContain("<table>");
    });

    test("does NOT process wikilinks inside inline code spans", () => {
        const { html } = renderMarkdown("use `[[NotALink]]` literally", noop);

        expect(html).toContain("<code>[[NotALink]]</code>");
        expect(html).not.toContain("dd-wikilink");
    });

    test("does NOT process wikilinks inside fenced code blocks", () => {
        const md = "```\n[[Widgets]] should stay literal\n```";
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain("[[Widgets]]");
        expect(html).not.toContain("dd-wikilink");
    });

    test("renders GFM-style alert callouts", () => {
        const md = "> [!warning]\n> something to watch";
        const { html } = renderMarkdown(md, noop);

        expect(html.toLowerCase()).toContain("markdown-alert");
        expect(html.toLowerCase()).toContain("warning");
    });

    test("maps Obsidian [!check] to the success color group", () => {
        const { html } = renderMarkdown("> [!check]\n> all green", noop);

        expect(html).toContain("markdown-alert markdown-alert-success");
        expect(html).toContain('data-callout="check"');
        expect(html).toContain("all green");
    });

    test("uses the custom callout title and parses inline markdown in it", () => {
        const md = "> [!check] Ověření 3 nezávislými **agenty** (2026-05-18)\n> body line";
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain('class="markdown-alert-title"');
        expect(html).toContain("Ověření 3 nezávislými <strong>agenty</strong> (2026-05-18)");
        expect(html).not.toContain("[!check]");
        expect(html).toContain("body line");
    });

    test("falls back to the type name when no custom title is given", () => {
        const { html } = renderMarkdown("> [!summary]\n> x", noop);

        expect(html).toContain("markdown-alert-abstract");
        expect(html).toContain("<span>Summary</span>");
    });

    test("strips the fold marker and records fold state", () => {
        const { html } = renderMarkdown("> [!info]- collapsed\n> hidden", noop);

        expect(html).toContain('data-callout-fold="closed"');
        expect(html).toContain("<span>collapsed</span>");
        expect(html).not.toContain("]-");
    });

    test("leaves a plain blockquote (no [!type]) untouched", () => {
        const { html } = renderMarkdown("> just a quote", noop);

        expect(html).toContain("<blockquote>");
        expect(html).not.toContain("markdown-alert");
    });

    test("highlights fenced code blocks with hljs classes", () => {
        const md = "```ts\nconst x: number = 1;\n```";
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain("hljs language-ts");
        expect(html).toContain("hljs-keyword");
    });

    // Only the languages that occur are registered. Any other one must stay a styling loss on
    // every path (QA, Obsidian render, share): escaped text, never a throw or raw HTML.
    test("renders an unregistered fence language as a plain escaped block", () => {
        const md = '```haskell\nmain = putStrLn "<script>alert(1)</script>"\n```';
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain("<pre><code");
        expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(html).not.toContain("<script>");
        expect(html).not.toContain("hljs-");
    });

    test("hides comment-only HTML (include markers, stamps) and still escapes any other raw HTML", () => {
        const md = [
            '<!-- md:include sig=1a2b3c4d5e6f {{lines path="/x/a.ts" range="1-2"}} -->',
            "```ts",
            "const a = 1;",
            "```",
            "<!-- /md:include -->",
            "",
            "<!-- updated 2026-10-01 18:00: note -->",
            "",
            '<font color="red">bold</font> <!-- inline comment -->',
        ].join("\n");
        const { html } = renderMarkdown(md, noop);

        expect(html).not.toContain("md:include");
        expect(html).not.toContain("updated 2026");
        expect(html).toContain('<code class="hljs language-ts">');
        expect(html).toContain("&lt;font color=&quot;red&quot;&gt;bold&lt;/font&gt;");
    });

    test("passes mermaid blocks through and sets hasMermaid", () => {
        const md = "```mermaid\ngraph TD; A-->B;\n```";
        const result = renderMarkdown(md, noop);

        expect(result.html).toContain('<div class="mermaid">');
        expect(result.hasMermaid).toBe(true);
    });

    test("renders inline math via katex and sets hasMath", () => {
        const result = renderMarkdown("Euler $e^{i\\pi} + 1 = 0$ wow", noop);

        expect(result.hasMath).toBe(true);
        expect(result.html).toContain("katex");
    });

    test("styles bare body tags as pills", () => {
        const { html } = renderMarkdown("plain text #braindump and more text", noop);

        expect(html).toContain("dd-md-inline-tag");
        expect(html).toContain(">#braindump</span>");
    });

    test("does NOT mistake H1 hash for an inline tag", () => {
        const { html } = renderMarkdown("# Heading\n\nplain", noop);

        expect(html).toContain("<h1");
        expect(html).not.toContain('dd-md-inline-tag">#Heading');
    });

    test("renders ![[file]] embeds as a stub", () => {
        const { html } = renderMarkdown("![[image.png]]", noop);

        expect(html).toContain("dd-md-embed-stub");
        expect(html).toContain("image.png");
    });
});

describe("details and summary", () => {
    test("a details block with blank lines inside becomes one fold with its body inside", () => {
        const md = "Before\n\n<details> <summary>Diff (testy)</summary>\n\n```diff\n-a\n+b\n```\n\n</details>\n\nAfter";
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain('<details class="dd-details">');
        expect(html).toContain('<span class="dd-details-title">Diff (testy)</span>');
        expect(html.indexOf("dd-details-body")).toBeLessThan(html.indexOf("language-diff"));
        expect(html.indexOf("language-diff")).toBeLessThan(html.indexOf("</details>"));
        expect(html.indexOf("</details>")).toBeLessThan(html.indexOf("After"));
        expect(html).not.toContain("&lt;details");
    });

    test("a one-block details, the open attribute and a nested fold all work", () => {
        const one = renderMarkdown("<details open><summary>S</summary>inline **body**</details>", noop).html;
        expect(one).toContain('<details class="dd-details" open>');
        expect(one).toContain("<strong>body</strong>");

        const nested = renderMarkdown(
            "<details>\n<summary>A</summary>\n\n<details>\n<summary>B</summary>\n\nx\n\n</details>\n\n</details>",
            noop
        ).html;
        expect(nested.match(/<details /g)?.length).toBe(2);
        expect(nested.match(/<\/details>/g)?.length).toBe(2);
    });

    test("markup in the summary and an unmatched tag stay inert", () => {
        const html = renderMarkdown(
            "<details><summary><img src=x onerror=alert(1)></summary>\n\ntext\n\n</details>\n\n<details>\n\nlost",
            noop
        ).html;
        // The summary's <img> is rebuilt without its handler, as Obsidian's sanitizer does.
        expect(html).toContain('<img src="x" alt="" />');
        expect(html).not.toContain("onerror");
        expect(html).toContain("&lt;details&gt;");
    });

    test("line anchors keep the fold in one block", () => {
        const html = renderMarkdown("<details>\n<summary>S</summary>\n\nbody\n\n</details>", {
            ...noop,
            lineAnchors: true,
        }).html;
        expect(html.match(/dd-src-block/g)?.length).toBe(1);
    });
});

describe("image size", () => {
    const asset = {
        resolveWikilink: () => null,
        resolveAsset: (target: string) =>
            target.endsWith(".webp") ? { url: `/a/${target}`, kind: "image" as const, name: target } : null,
    };

    test("![alt|360](x) and ![alt|360x200](x) size a local image and drop the suffix from the alt", () => {
        const { html } = renderMarkdown("![shot|360](x.webp)\n\n![shot|360x200](x.webp)", asset);

        expect(html).toContain('<img src="/a/x.webp" alt="shot" class="dd-md-asset-img" width="360" loading="lazy" />');
        expect(html).toContain('alt="shot" class="dd-md-asset-img" width="360" style="height:200px"');
    });

    test("![[x|360]] and ![[x|caption|360x200]] size an embed", () => {
        const { html } = renderMarkdown("![[x.webp|360]]\n\n![[x.webp|Before|360x200]]\n\n![[x.webp|Caption]]", asset);

        expect(html).toContain('alt="x.webp" class="dd-md-asset-img" width="360" loading');
        expect(html).toContain('alt="Before" class="dd-md-asset-img" width="360" style="height:200px"');
        expect(html).toContain('alt="x.webp" class="dd-md-asset-img" loading');
    });

    test("a remote image takes the same size", () => {
        const { html } = renderMarkdown("![logo|120](https://example.org/l.png)", noop);

        expect(html).toContain('<img src="https://example.org/l.png" alt="logo" width="120" />');
    });

    test("<img src alt width height> renders as an image, local src resolved, percent as a style", () => {
        const { html } = renderMarkdown(
            'Inline <img src="x.webp" alt="half" width="50%"> here\n\n<img src=\'https://example.org/l.png\' width="80" height="40">',
            asset
        );

        expect(html).toContain('<img src="/a/x.webp" alt="half" class="dd-md-asset-img" style="width:50%" loading');
        expect(html).toContain('<img src="https://example.org/l.png" alt="" width="80" style="height:40px" />');
    });

    test("<img> keeps only src, alt and size: a handler or style is dropped, a script src neutered", () => {
        const { html } = renderMarkdown(
            '<img src="x.webp" onerror="alert(1)">\n\n<img src="javascript:alert(1)" width="10">\n\n<img src="x.webp" style="position:fixed">',
            asset
        );

        expect(html).toContain('<img src="#" alt="" width="10" />');
        expect(
            html.match(/<img src="\/a\/x\.webp" alt="x\.webp" class="dd-md-asset-img" loading="lazy" \/>/g)
        ).toHaveLength(2);
        expect(html).not.toContain("onerror");
        expect(html).not.toContain("position");
        expect(html).not.toContain("javascript:");
    });

    test("an entity in an attribute is read as the browser reads it and escaped once", () => {
        const { html } = renderMarkdown(
            '<a href="https://example.org/?a=1&amp;b=2" title="Tom &amp; Jerry">q</a>\n\n<img src="my&#32;shot.webp" alt="A &lt;b&gt;">\n\n<a href="&#106;avascript:alert(1)">x</a>',
            {
                ...asset,
                resolveAsset: (target: string) => (target === "my shot.webp" ? asset.resolveAsset(target) : null),
            }
        );

        expect(html).toContain('href="https://example.org/?a=1&amp;b=2"');
        expect(html).not.toContain("&amp;amp;");
        expect(html).toContain('title="Tom &amp; Jerry"');
        expect(html).toContain('<img src="/a/my shot.webp" alt="A &lt;b&gt;"');
        expect(html).not.toContain("javascript:");
    });
});

describe("app deep links", () => {
    test("an app scheme link (myapp://path) keeps its href; script and data schemes are still blocked", () => {
        const { html } = renderMarkdown(
            "[myapp://support/landing](myapp://support/landing) [x](JavaScript://%0aalert(1)) [y](data://text/html,hi) [z](vbscript://a)",
            noop
        );

        expect(html).toContain('<a href="myapp://support/landing">myapp://support/landing</a>');
        expect(html).not.toContain('href="JavaScript:');
        expect(html).not.toContain('href="data:');
        expect(html).not.toContain('href="vbscript:');
    });

    test("handlers that act on the visitor's machine (an Obsidian advanced-uri write, a Shortcuts run) lose their href", () => {
        const { html } = renderMarkdown(
            "[a](obsidian://advanced-uri?vault=v&filepath=n.md&data=x&mode=overwrite) [b](Shortcuts://run-shortcut?name=x) [c](myapp://ok)",
            noop
        );

        expect(html).not.toContain('href="obsidian:');
        expect(html).not.toContain('href="Shortcuts:');
        expect(html).toContain('<a href="myapp://ok">c</a>');
    });

    test("a Keyboard Maestro macro run (kmtrigger://macro=...) loses its href", () => {
        const { html } = renderMarkdown("[run](kmtrigger://macro=FixtureMacro) [ok](myapp://ok)", noop);

        expect(html).not.toContain("kmtrigger:");
        expect(html).toContain('<a href="myapp://ok">ok</a>');
    });
});

describe("Obsidian syntax", () => {
    test("==highlight== becomes <mark> and keeps inline markdown inside", () => {
        const { html } = renderMarkdown("a ==**big** word== and a == b", noop);

        expect(html).toContain("<mark><strong>big</strong> word</mark>");
        expect(html).toContain("a == b");
    });

    test("%%comments%% are hidden, inline and as a block, but not inside code", () => {
        const { html } = renderMarkdown("keep %%hidden%% this\n\n%%\nblock secret\n%%\n\n`%%code%%`", noop);

        expect(html).toContain("keep  this");
        expect(html).not.toContain("hidden");
        expect(html).not.toContain("block secret");
        expect(html).toContain("<code>%%code%%</code>");
    });

    test("footnotes number in citation order and list under the note; inline footnotes too", () => {
        const md =
            "First[^b] then[^a] and again[^b] and ^[an *inline* one].\n\n[^a]: Alpha.\n[^b]: Beta with `code`.\n[^unused]: Nobody cites me.";
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain('<sup class="footnote-ref"><a href="#fn-1" id="fnref-1">1</a></sup>');
        expect(html).toContain('<a href="#fn-2" id="fnref-2">2</a>');
        expect(html).toContain('again<sup class="footnote-ref"><a href="#fn-1">1</a></sup>');
        expect(html).toContain('<li id="fn-1">Beta with <code>code</code>.');
        expect(html).toContain('<li id="fn-2">Alpha.');
        expect(html).toContain('<li id="fn-3">an <em>inline</em> one');
        expect(html).not.toContain("Nobody cites me");
    });

    test("a citation with no definition stays text", () => {
        const { html } = renderMarkdown("See [^missing].", noop);

        expect(html).toContain("See [^missing].");
        expect(html).not.toContain("footnotes");
    });

    test("a repeated heading never takes an id a later heading spells out", () => {
        const { html } = renderMarkdown("# Foo\n\n# Foo\n\n# Foo-1\n\n# Foo", noop);

        expect(html).toContain('<h1 id="foo">Foo</h1>');
        expect(html).toContain('<h1 id="foo-1">Foo</h1>');
        expect(html).toContain('<h1 id="foo-1-1">Foo-1</h1>');
        expect(html).toContain('<h1 id="foo-2">Foo</h1>');
        expect(html.match(/ id="foo-1"/g)).toHaveLength(1);
    });

    test("a markdown image takes a size only after a pipe; a numeric alt stays an alt", () => {
        const sized = renderMarkdown("![alt|360](https://example.com/x.png)", noop).html;
        const numeric = renderMarkdown("![2026](https://example.com/x.png)", noop).html;

        expect(sized).toContain('alt="alt"');
        expect(sized).toContain('width="360"');
        expect(numeric).toContain('alt="2026"');
        expect(numeric).not.toContain("width=");
    });

    test("headings get ids, and [[#Heading]] and [[#^block]] link to them", () => {
        const md =
            "# My Heading!\n\n## My Heading\n\nA paragraph ^para-1\n\n[[#My Heading]] [[#^para-1|the paragraph]]";
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain('<h1 id="my-heading">My Heading!</h1>');
        expect(html).toContain('<h2 id="my-heading-1">My Heading</h2>');
        expect(html).toContain('A paragraph<span class="dd-block-id" id="^para-1"></span>');
        expect(html).toContain('<a href="#my-heading" class="dd-wikilink">My Heading</a>');
        expect(html).toContain('<a href="#^para-1" class="dd-wikilink">the paragraph</a>');
    });

    test("[[Note#Heading]] links to the shared note at that heading", () => {
        const { html } = renderMarkdown("[[Other#Some Part]]", {
            resolveWikilink: (name) => (name === "Other" ? "abc" : null),
        });

        expect(html).toContain('<a href="/share/abc#some-part" class="dd-wikilink">Other &gt; Some Part</a>');
    });

    test("published page assets retain heading and block fragments", () => {
        const { html } = renderMarkdown("[[Other#Some Part]] [[Other#^block]]", {
            resolveWikilink: () => null,
            resolveAsset: () => ({ kind: "page", url: "/share/abc", name: "Other" }),
        });

        expect(html).toContain('href="/share/abc#some-part"');
        expect(html).toContain('href="/share/abc#^block"');
    });

    test("a wikilink to this note's own heading jumps inside the page, also when it leaves out a colon", () => {
        // Obsidian writes `[[Note#11. A: b]]` without the colon; the share page resolved the note's own file as a
        // markdown asset, so every such link opened the note again in a panel, at its top (2026-11-09).
        const md = [
            "## 11. Nabídka hodnot pole: `FieldSchemaDto.suggestions`",
            "",
            "## Typ `Result<T>` a {type}?",
            "",
            "[[Notes.proposal#11. Nabídka hodnot pole `FieldSchemaDto.suggestions`|Bod 11]]",
            "[[Notes.proposal#Typ `Result<T>` a {type}?]]",
            "[[Notes.proposal|top]]",
        ].join("\n");
        const { html } = renderMarkdown(md, {
            resolveWikilink: () => null,
            isCurrentNote: (target) => target === "Notes.proposal",
            resolveAsset: (target) =>
                target.startsWith("Notes.proposal")
                    ? { kind: "markdown", url: "/share/x?asset=h1", name: "Notes.proposal.md" }
                    : null,
        });
        const ids = [...html.matchAll(/<h2 id="([^"]+)"/g)].map((match) => match[1]);
        const jumps = [...html.matchAll(/<a href="#([^"]*)" class="dd-wikilink">/g)].map((match) => match[1]);

        expect(html).not.toContain("data-asset-panel");
        expect(ids).toEqual(["11-nabídka-hodnot-pole-fieldschemadtosuggestions", "typ-result-a-type"]);
        expect(jumps).toEqual([...ids, ""]);
    });

    test("a wikilink to another note's heading opens its panel at that heading; a line link keeps its lines", () => {
        const { html } = renderMarkdown("[[Other#Some Part]] [[Code.ts#L12]]", {
            resolveWikilink: () => null,
            resolveAsset: (target) =>
                target === "Other"
                    ? { kind: "markdown", url: "/share/x?asset=h2", name: "Other.md" }
                    : target === "Code.ts#L12"
                      ? { kind: "code", url: "/share/x?asset=h3#L12", name: "Code.ts" }
                      : null,
        });

        expect(html).toContain(
            'href="/share/x?asset=h2#some-part" class="dd-md-asset-chip dd-md-asset-markdown" data-asset-panel="/share/x?asset=h2"'
        );
        expect(html).toContain('href="/share/x?asset=h3#L12"');
    });

    test("a link to an image is marked for the share page's viewer, a link to another file is not", () => {
        const { html } = renderMarkdown("[![Tiles|480](shot.webp)](shot.webp) [data](data.json)", {
            resolveWikilink: () => null,
            resolveAsset: (target) =>
                target === "shot.webp"
                    ? { kind: "image", url: "/share/x?asset=a1", name: "shot.webp" }
                    : target === "data.json"
                      ? { kind: "json", url: "/share/x?asset=a2", name: "data.json" }
                      : null,
        });

        expect(html).toContain('<a href="/share/x?asset=a1" class="dd-md-asset-link" data-asset-image><img');
        expect(html).toContain('alt="Tiles"');
        expect(html).not.toMatch(/asset=a2"[^>]*data-asset-image/);
    });

    test("raw HTML and Mermaid labels cannot inject markup before diagram rendering", () => {
        const source = [
            '<iframe srcdoc="<script>window.bad=1</script>"></iframe>',
            '<svg onload="window.bad=2"></svg>',
            '<form action="https://example.test"><input></form>',
            '<span style="position:fixed" onclick="window.bad=3">text</span>',
            '```mermaid\ngraph TD\nA["<img src=x onerror=window.bad=4>"] --> B\n```',
        ].join("\n\n");
        const { html } = renderMarkdown(source, noop);

        expect(html).not.toContain("<iframe");
        expect(html).not.toContain("<svg");
        expect(html).not.toContain("<form");
        expect(html).not.toContain("<img src=x");
        expect(html).not.toContain('style="position:fixed"');
        expect(html).not.toContain(' onclick="window.bad=3"');
        expect(html).toContain("&lt;img src=x onerror=window.bad=4&gt;");
    });

    test("unmatched HTML closes cannot escape, and open tags close before footnotes", () => {
        const { html } = renderMarkdown(
            '</div>\n\n<div align="center">\n\ntext\n\n</div>\n\n<a href="https://example.test">open\n\ntext[^x]\n\n[^x]: footnote',
            noop
        );
        expect(html).not.toMatch(/^<\/div>/);
        expect(html).toContain('<div align="center">');
        expect(html).toMatch(/<\/div>[\s\S]*<a href=/);
        expect(html.indexOf('</a><section class="footnotes"')).toBeGreaterThan(-1);
    });

    test("a folded callout is a native fold: [!note]- closed, [!tip]+ open", () => {
        const { html } = renderMarkdown("> [!note]- Closed\n> body\n\n> [!tip]+ Open\n> body", noop);

        expect(html).toContain(
            '<details class="markdown-alert markdown-alert-note" data-callout="note" data-callout-fold="closed">'
        );
        expect(html).toContain('<summary class="markdown-alert-title">');
        expect(html).toContain('data-callout-fold="open" open>');
    });

    test("formatting tags pass, a safe style stays, a script stays text", () => {
        const { html } = renderMarkdown(
            'Press <kbd>Ctrl</kbd>+<kbd>C</kbd>, H<sub>2</sub>O, x<sup>2</sup>, <u>under</u><br>next <span style="color:red">no</span> <script>x</script>',
            noop
        );

        expect(html).toContain("<kbd>Ctrl</kbd>+<kbd>C</kbd>");
        expect(html).toContain("H<sub>2</sub>O");
        expect(html).toContain("x<sup>2</sup>");
        expect(html).toContain("<u>under</u><br>next");
        expect(html).toContain('<span style="color:red">no</span>');
        expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    });
});

describe("raw HTML allowlist", () => {
    test("a block keeps its structure, align and safe styles; everything else is dropped or text", () => {
        const md = [
            '<div align="center" style="color: #f00; position: fixed; background-image: url(x)" onclick="steal()">',
            '<a href="https://example.org" target="_top">site</a> <a href="javascript:alert(1)">bad</a>',
            "<!-- hidden -->Tom &amp; Jerry &copy; 3 < 4",
            '<iframe src="https://evil.example"></iframe><table><tr><td colspan="2" onmouseover="x">c</td></tr></table>',
            "</div>",
        ].join("\n");
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain('<div align="center" style="color:#f00">');
        expect(html).toContain('<a href="https://example.org" rel="noopener noreferrer" target="_blank">site</a>');
        expect(html).toContain("<a>bad</a>");
        expect(html).toContain("Tom &amp; Jerry &copy; 3 &lt; 4");
        expect(html).toContain("&lt;iframe src=&quot;https://evil.example&quot;&gt;&lt;/iframe&gt;");
        expect(html).toContain('<td colspan="2">c</td>');
        expect(html).not.toContain("hidden");
        expect(html).not.toContain("onclick");
        expect(html).not.toContain("onmouseover");
        expect(html).not.toContain("url(");
        expect(html).not.toContain("_top");
    });

    test("broken tags end up as text, never as markup", () => {
        const { html } = renderMarkdown(
            '<div class="x" <img src=x onerror=alert(1)//>\n\n<span title="a>b" onclick=x>t</span>',
            noop
        );

        expect(html).not.toContain("onerror=");
        expect(html).not.toContain("onclick=");
        expect(html).not.toContain('class="x"');
    });
});

describe("Obsidian tasks, properties and nested callouts", () => {
    test("any status character is a checked box that keeps the character; [ ] and [x] stay GFM", () => {
        const { html } = renderMarkdown("- [/] half **way**\n- [x] done\n- [ ] open\n\n- [-] loose", noop);

        expect(html).toContain(
            '<input checked="" disabled="" type="checkbox" data-task="/"> half <strong>way</strong>'
        );
        expect(html).toContain('<input checked="" disabled="" type="checkbox"> done');
        expect(html).toContain('<input disabled="" type="checkbox"> open');
        expect(html).toContain('<p><input checked="" disabled="" type="checkbox" data-task="-"> loose');
        expect(html).not.toContain("[/]");
        expect(html).not.toContain("[-]");
    });

    test("frontmatter properties show in a box: scalars, lists, booleans; tags stay chips", () => {
        const md = [
            "---",
            "title: 'A note'",
            "tags: [one]",
            "aliases:",
            "  - First",
            "  - Second",
            'related: [a, "b"]',
            "draft: true",
            "---",
            "Body",
        ].join("\n");
        const { html } = renderMarkdown(md, noop);

        expect(html).toContain('<details class="dd-md-properties" open><summary>Properties</summary><dl>');
        expect(html).toContain("<dt>title</dt><dd>A note</dd>");
        expect(html).toContain(
            '<dt>aliases</dt><dd><span class="dd-md-prop-chip">First</span><span class="dd-md-prop-chip">Second</span></dd>'
        );
        expect(html).toContain('<span class="dd-md-prop-chip">b</span>');
        expect(html).toContain('<dt>draft</dt><dd><input type="checkbox" disabled="" checked=""');
        expect(html).not.toContain("<dt>tags</dt>");
        expect(html).toContain('<span class="dd-md-tag">#one</span>');
    });

    test("a callout nested in a callout renders as a callout inside the body", () => {
        const { html } = renderMarkdown("> [!note] Outer\n> text\n> > [!warning] Inner\n> > careful", noop);

        expect(html).toContain('markdown-alert-note" data-callout="note"');
        expect(html).toMatch(/markdown-alert-body">[\s\S]*markdown-alert-warning/);
    });

    test("a callout indented under a list item renders inside that item", () => {
        const note =
            "1. **First.** The question.\n   > [!failure] Not answered\n   > Nothing about it.\n2. **Second.** Next.";
        const { html } = renderMarkdown(note, noop);

        expect(html).toContain(
            '<li><strong>First.</strong> The question.<div class="markdown-alert markdown-alert-failure"'
        );
        expect(html).toContain("<li><strong>Second.</strong> Next.</li>");
        expect(html).not.toContain("[!failure]");
    });
});

describe("note sections follow the renderer's headings", () => {
    /** The heading ids the page itself renders, so a section test cannot agree with itself instead of the page. */
    function pageHeadings(note: string): string[] {
        return [...renderMarkdown(note, noop).html.matchAll(/<h[1-6] id="([^"]+)"/g)].map((match) => match[1]);
    }

    test("a heading inside a code fence is code, not a section start or end", () => {
        const note = "# Top\n\n## Setup\n```sh\n# install\n```\n~~~\n## not a heading\n~~~\nafter\n## Next\nend";

        expect(pageHeadings(note)).toEqual(["top", "setup", "next"]);
        expect(noteSection(note, "Setup")).toBe("## Setup\n```sh\n# install\n```\n~~~\n## not a heading\n~~~\nafter");
        expect(noteSection(note, "install")).toBe("");
        expect(noteSection(note, "not a heading")).toBe("");
    });

    test("a heading-like line in frontmatter is not a section", () => {
        const note = "---\ntitle: Plan\n# comment: not a heading\n---\n# Real\nbody\n";

        expect(pageHeadings(note)).toEqual(["real"]);
        expect(noteSection(note, "comment: not a heading")).toBe("");
        expect(noteSection(note, "Real")).toBe("# Real\nbody\n");
        expect(noteSection(note, "")).toBe("# Real\nbody\n");
    });

    test("a Setext heading after an indented code block is found by its own text", () => {
        const note = "Intro\n\n    indented code\nSetup\n-----\nconfigure\n\n## Next\nend";

        expect(pageHeadings(note)).toEqual(["setup", "next"]);
        expect(noteSection(note, "Setup")).toBe("Setup\n-----\nconfigure\n");
        expect(noteSection(note, "indented code Setup")).toBe("");
    });

    test("a thematic break ends the paragraph, so the page's Setext heading is only the text after it", () => {
        const note = "Intro\n***\nSetup\n-----\nbody";

        expect(pageHeadings(note)).toEqual(["setup"]);
        expect(renderMarkdown(note, noop).html).toContain("<hr>");
        expect(noteSection(note, "Setup")).toBe("Setup\n-----\nbody");
    });

    test("a heading with inline code matches the id the page gives it, and a deeper heading stays inside", () => {
        const note = "# Guide\n\n## Install `bun` first ##\nrun it\n### The `bun x` flags\nflags\n## Next\nend";

        expect(pageHeadings(note)).toEqual(["guide", "install-bun-first", "the-bun-x-flags", "next"]);
        expect(noteSection(note, "Install bun first")).toBe(
            "## Install `bun` first ##\nrun it\n### The `bun x` flags\nflags"
        );
        expect(noteSection(note, "The `bun x` flags")).toBe("### The `bun x` flags\nflags");
    });
});
