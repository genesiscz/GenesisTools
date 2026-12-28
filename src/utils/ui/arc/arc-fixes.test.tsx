import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { sidebarKeyWidth } from "../components/sidebar";
import { Button } from "./button/button";
import { Combobox } from "./combobox/combobox";
import { FilterToolbar } from "./filter-toolbar/filter-toolbar";
import { Progress } from "./progress/progress";
import { htmlToMarkdown, linkFromDraft, markdownToHtml, sanitizeHtml } from "./rich-text-editor/rich-text-editor";
import { SearchField } from "./search-field/search-field";
import { Timeline } from "./timeline/timeline";

let root: Root | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    restore?.();
    restore = undefined;
});

function install() {
    const dom = new JSDOM("<!doctype html><div id='app'></div>", { pretendToBeVisual: true });
    const win = dom.window;
    const values: Record<string, unknown> = {
        window: win,
        document: win.document,
        navigator: win.navigator,
        Node: win.Node,
        DOMParser: win.DOMParser,
        Element: win.Element,
        HTMLElement: win.HTMLElement,
        getComputedStyle: win.getComputedStyle.bind(win),
        IS_REACT_ACT_ENVIRONMENT: true,
    };
    const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }

    restore = () => {
        for (const [key, descriptor] of descriptors) {
            if (descriptor) {
                Object.defineProperty(globalThis, key, descriptor);
            } else {
                Reflect.deleteProperty(globalThis, key);
            }
        }

        win.close();
    };
    return win;
}

function mount(element: ReactElement) {
    const win = install();
    const container = win.document.getElementById("app");
    if (!container) {
        throw new Error("missing test fixture");
    }

    root = createRoot(container);
    act(() => root?.render(element));
    return { win, container, render: (next: ReactElement) => act(() => root?.render(next)) };
}

describe("arc kit review fixes", () => {
    it("never rounds 199 of 200 up to complete", () => {
        const html = renderToStaticMarkup(<Progress value={199} max={200} />);
        expect(html).toContain('aria-valuetext="99%"');
        expect(html).not.toContain("data-complete");
    });

    it("skips an unreadable timestamp and names the day before a clock change Yesterday", () => {
        const events = [
            { id: "a", at: "2026-10-24T10:00:00Z", title: "deployed" },
            { id: "b", at: "not a date", title: "broken" },
        ];
        const html = renderToStaticMarkup(
            <Timeline events={events} now={Date.parse("2026-10-25T22:30:00Z")} timeZone="Europe/Prague" label="Feed" />
        );
        expect(html).toContain("deployed");
        expect(html).not.toContain("broken");
        expect(html).toContain("Yesterday");
    });

    it("refuses a script link and leaves marks out of a URL", () => {
        expect(linkFromDraft("javascript:alert(1)")).toBeNull();
        expect(markdownToHtml("[x](javascript:alert(1))")).not.toContain("javascript:");
        const url = "https://example.com/__init__/*a*";
        expect(markdownToHtml(`[docs](${url})`)).toContain(`href="${url}"`);
    });

    it("keeps hard line breaks and backtick fences through a round trip", () => {
        install();
        expect(htmlToMarkdown(markdownToHtml("one\\\ntwo"))).toBe("one\\\ntwo");
        const fenced = "````\n```\ninner\n```\n````";
        expect(htmlToMarkdown(markdownToHtml(fenced))).toBe(fenced);
    });

    it("gives typed Markdown characters back as typed after a save and a reopen", () => {
        const win = install();
        const typed = [
            "*not italic* and _not either_",
            "**not bold** ~~kept~~",
            "a `tick` pair",
            "# not a heading",
            "- not a list",
            "+ nor this",
            "1. not numbered",
            "> not a quote",
            "---",
            "``` not a fence",
            "[not](https://example.com)",
            "__init__",
            "back\\*slash",
            "ends with \\",
        ];
        for (const text of typed) {
            const paragraph = win.document.createElement("p");
            paragraph.textContent = text;
            const saved = htmlToMarkdown(paragraph.outerHTML);
            const reopened = win.document.createElement("div");
            reopened.innerHTML = markdownToHtml(saved);
            expect(reopened.innerHTML).toBe(paragraph.outerHTML);
            expect(htmlToMarkdown(reopened.innerHTML)).toBe(saved);
        }
    });

    it("escapes only what would change, so ordinary text is saved as typed", () => {
        install();
        for (const text of [
            "2 * 3 = 6, see snake_case_name (v1.2) - done #4",
            "C:\\temp\\new and a > b",
            "# Title\n\n- one\n- two\n\n> quote",
            "**bold** and _italic_ with `code`",
        ]) {
            expect(htmlToMarkdown(markdownToHtml(text))).toBe(text);
        }

        expect(htmlToMarkdown("<p># one</p>")).toBe("\\# one");
        expect(htmlToMarkdown("<p>*a*</p>")).toBe("*a\\*");
    });

    it("writes a long paragraph of Markdown characters without judging every backslash, and it still reads back", () => {
        const win = install();
        const paragraph = win.document.createElement("p");
        paragraph.textContent = "snake_case_name 2 * 3 [x] *star* `tick` ~~no~~ ".repeat(400).trim();
        const html = paragraph.outerHTML;
        const split = spyOn(String.prototype, "split");
        const saved = htmlToMarkdown(html);
        // One conversion splits the text into lines once, so the count of those calls is the count of conversions.
        const conversions = split.mock.calls.filter(([separator]) => String(separator) === "\n").length;
        split.mockRestore();
        expect(conversions).toBeLessThan(12);
        const reopened = win.document.createElement("div");
        reopened.innerHTML = markdownToHtml(saved);
        expect(reopened.innerHTML).toBe(html);
    });

    it("keeps the marker character a text holds itself, in prose and in code", () => {
        install();
        for (const html of [
            "<p>\uE000</p>",
            "<p>a \uE000* b \uE000\uE000</p>",
            "<p><code>x\uE000y</code></p>",
            "<pre>\uE000-1</pre>",
            '<p><a href="https://example.com/\uE000">link</a></p>',
        ]) {
            const saved = htmlToMarkdown(html);
            expect(saved.split("\uE000").length).toBe(html.split("\uE000").length);
            expect(htmlToMarkdown(markdownToHtml(saved))).toBe(saved);
        }
    });

    it("keeps inline code that holds backticks", () => {
        const win = install();
        for (const code of ["a `b` c", "`", "x``y", "plain"]) {
            const paragraph = win.document.createElement("p");
            const element = paragraph.appendChild(win.document.createElement("code"));
            element.textContent = code;
            const reopened = win.document.createElement("div");
            reopened.innerHTML = markdownToHtml(htmlToMarkdown(paragraph.outerHTML));
            expect(reopened.innerHTML).toBe(paragraph.outerHTML);
        }
    });

    it("keeps one line per DIV of pasted HTML", () => {
        install();
        expect(sanitizeHtml("<div>first</div><div>second</div>")).toBe("<p>first</p><p>second</p>");
        expect(sanitizeHtml("<div><div>first</div><div><br></div><div>second</div></div>")).toBe(
            "<p>first</p><p><br></p><p>second</p>"
        );
        expect(sanitizeHtml("<ul><li><div>first</div><div>second</div></li></ul>")).toBe(
            "<ul><li>first<br>second</li></ul>"
        );
    });

    it("offers no clear button on a disabled or read-only search field", () => {
        const noop = () => {};
        const html = (props: { disabled?: boolean; readOnly?: boolean }) =>
            renderToStaticMarkup(<SearchField label="Find" value="abc" onValueChange={noop} {...props} />);
        expect(html({})).toContain("<button");
        expect(html({ disabled: true })).not.toContain("<button");
        expect(html({ readOnly: true })).not.toContain("<button");
    });

    it("submits the chosen value under the combobox name, not its label", () => {
        const html = renderToStaticMarkup(
            <Combobox label="Fruit" name="fruit" defaultValue="f1" options={[{ value: "f1", label: "Apple" }]} />
        );
        expect(html).toMatch(/<input type="hidden" name="fruit"[^>]*value="f1"/);
    });

    it("shows a chip's option label and no Clear all without a handler", () => {
        const fields = [{ id: "owner", label: "Owner", options: [{ value: "u-1", label: "Alice" }] }];
        const filters = [{ id: "owner", label: "Owner", value: "u-1" }];
        const html = renderToStaticMarkup(
            <FilterToolbar filters={filters} onRemove={() => {}} addFilter={{ fields, onAdd: () => {} }} />
        );
        expect(html).toContain("Alice");
        expect(html).not.toContain("u-1");
        expect(html).not.toContain("Clear all");
    });

    it("does nothing when an aria-disabled button is pressed", () => {
        const onClick = mock(() => {});
        const { container } = mount(
            <Button aria-disabled onClick={onClick}>
                Save
            </Button>
        );
        act(() => container.querySelector("button")?.click());
        expect(onClick).not.toHaveBeenCalled();
    });

    it("resizes the sidebar rail from the keyboard within its bounds", () => {
        expect(sidebarKeyWidth("ArrowRight", { width: 300, fromLeft: true })).toBe(316);
        expect(sidebarKeyWidth("ArrowRight", { width: 300, fromLeft: false })).toBe(284);
        expect(sidebarKeyWidth("ArrowLeft", { width: 200, fromLeft: true, big: true })).toBe(192);
        expect(sidebarKeyWidth("End", { width: 200, fromLeft: true })).toBe(480);
        expect(sidebarKeyWidth("a", { width: 200, fromLeft: true })).toBeNull();
    });
});
