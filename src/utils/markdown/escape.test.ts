import { expect, test } from "bun:test";
import { escapeMarkdown } from "./escape";

test("no character of a text is markup after it", () => {
    expect(escapeMarkdown("# *a* [b](c) <i> `x`")).toBe("\\# \\*a\\* \\[b\\]\\(c\\) \\<i\\> \\`x\\`");
    expect(escapeMarkdown("Uložit 12 kusů")).toBe("Uložit 12 kusů");
});
