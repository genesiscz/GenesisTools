import { afterEach, describe, expect, it, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { sidebarKeyWidth } from "../components/sidebar";
import { Button } from "./button/button";
import { Combobox } from "./combobox/combobox";
import { FilterToolbar } from "./filter-toolbar/filter-toolbar";
import { Progress } from "./progress/progress";
import { htmlToMarkdown, linkFromDraft, markdownToHtml } from "./rich-text-editor/rich-text-editor";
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
