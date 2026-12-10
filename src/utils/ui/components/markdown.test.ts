import { describe, expect, it } from "bun:test";
import { renderMarkdown } from "./markdown";

describe("renderMarkdown headingOffset", () => {
    it("keeps the levels without an offset", () => {
        expect(renderMarkdown("# A")).toBe("<h1>A</h1>\n");
    });

    it("moves every heading down and stops at h6", () => {
        expect(renderMarkdown("# A\n\n## B\n\n##### E", { headingOffset: 2 })).toBe(
            "<h3>A</h3>\n<h4>B</h4>\n<h6>E</h6>\n"
        );
    });

    it("leaves a heading tag that the source writes as text alone", () => {
        const html = renderMarkdown("`<h1>x</h1>`\n\n<h2>raw</h2>", { headingOffset: 2 });

        expect(html).not.toContain("<h3>");
        expect(html).not.toContain("<h4>");
        expect(html).toContain("&lt;h1&gt;");
        expect(html).toContain("&lt;h2&gt;");
    });
});
