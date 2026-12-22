import { describe, expect, test } from "bun:test";
import { dropPendingCopies, replyExcerpt, replyFromHtml } from "./thread";

describe("replyExcerpt", () => {
    test("keeps the excerpt on one line", () => {
        expect(replyExcerpt('Fyi k tem CHR:\n"Ahoj, mám 2 tickety:\n\t1.\tpřesunutí sekce')).toBe(
            'Fyi k tem CHR: "Ahoj, mám 2 tickety: 1. přesunutí sekce'
        );
    });

    test("cuts a long excerpt and marks the cut", () => {
        const excerpt = replyExcerpt("a".repeat(300));
        expect(excerpt).toHaveLength(141);
        expect(excerpt.endsWith("…")).toBe(true);
    });
});

describe("replyFromHtml", () => {
    test("reads the author and the preview of a parent that is not in the export", () => {
        const html =
            '<p><blockquote itemscope itemtype="http://schema.skype.com/Reply" itemid="42">' +
            '<strong itemprop="mri" itemid="8:orgid:x">Ada Lovelace</strong><span itemprop="time" itemid="42"></span>' +
            '<p itemprop="preview">look at this &amp; comment\t1.\tfirst</p></blockquote>ok</p>';
        expect(replyFromHtml({ html, replyToId: "42" })).toEqual({
            id: "42",
            from: "Ada Lovelace",
            excerpt: "look at this & comment 1. first",
        });
    });

    test("returns null for a message with no reply quote", () => {
        expect(replyFromHtml({ html: "<p>plain</p>", replyToId: null })).toBeNull();
    });
});

describe("replyFromHtml on a preview with line breaks", () => {
    test("keeps the words of two lines apart", () => {
        const html =
            '<blockquote itemtype="http://schema.skype.com/Reply"><p itemprop="preview">first<br>second</p></blockquote>';
        expect(replyFromHtml({ html, replyToId: "1" })?.excerpt).toBe("first second");
    });
});

describe("dropPendingCopies", () => {
    const delivered = { sequenceId: 578, fromMri: "8:orgid:me", clientMessageId: "111" };
    const pending = { sequenceId: 0, fromMri: "8:orgid:me", clientMessageId: "111" };

    test("drops the local copy of a delivered message", () => {
        expect(dropPendingCopies([pending, delivered])).toEqual([delivered]);
    });

    test("keeps a message that was never delivered, however much it looks like a delivered one", () => {
        const unsent = { ...pending, clientMessageId: "222" };
        const unknown = { ...pending, clientMessageId: null };
        expect(dropPendingCopies([unsent, unknown, delivered])).toEqual([unsent, unknown, delivered]);
    });
});
