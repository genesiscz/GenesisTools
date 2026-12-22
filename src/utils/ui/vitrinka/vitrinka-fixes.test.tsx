import { afterEach, describe, expect, it, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MetaLine } from "./atoms/meta-line";
import { useArrivals } from "./atoms/motion";
import { useKanbanItem } from "./collection/kanban-item";
import { Tree } from "./collection/tree";
import { trailing } from "./collection/values";
import { play } from "./core/motion";
import { ROW_CONTROL } from "./core/row-press";
import { QuickAddForm } from "./domain/quick-add";
import { returnModalFocus } from "./layout/modal";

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

function Arrivals({ keys }: { keys: string[] }) {
    return <output>{[...useArrivals(keys)].join(",")}</output>;
}

function Composer() {
    const [value, setValue] = useState("write tests");
    const refuse = () => Promise.reject(new Error("fixture refused"));
    return <QuickAddForm add={{ label: "New task", value, onValueChange: setValue, onAdd: refuse }} />;
}

function Card() {
    const item = useKanbanItem("card-1");
    return (
        <div ref={item.ref} {...item.attributes} {...item.listeners}>
            card
        </div>
    );
}

describe("vitrinka kit review fixes", () => {
    it("keeps a zero in the trailing values", () => {
        expect(trailing([0, null, "", false, 2])).toEqual([0, 2]);
    });

    it("drops a narrow person part with its separator", () => {
        const html = renderToStaticMarkup(<MetaLine parts={["a", { person: { name: "Alice Novak" }, drop: "narrow" }]} />);
        expect(html).toMatch(/class="[^"]*kit-meta-drop[^"]*"[^>]*data-drop="narrow"[^>]*>(?:(?!<\/span>).)*Alice/);
    });

    it("gives the tree one tab stop and lets an open row own its group", () => {
        const nodes = [{ id: "a", label: "A", children: [{ id: "b", label: "B" }] }];
        const html = renderToStaticMarkup(
            <Tree nodes={nodes} aria-label="Folders" open={new Set(["a"])} onOpen={() => {}} current="gone" onSelect={() => {}} />
        );
        const owned = html.match(/aria-owns="([^"]+)"/)?.[1];
        expect(owned).toBeDefined();
        expect(html).toContain(`id="${owned}"`);
        expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    });

    it("counts a live arrival as history for the rows after it", () => {
        const view = mount(<Arrivals keys={["a"]} />);
        view.render(<Arrivals keys={["a", "b"]} />);
        view.render(<Arrivals keys={["a", "older", "b"]} />);
        expect(view.container.textContent).toBe("b");
    });

    it("cancels only the animation it started", () => {
        install();
        const own: { cancel: ReturnType<typeof mock> }[] = [];
        const foreign = mock(() => {});
        const el = document.createElement("div");
        Object.assign(el, {
            getAnimations: () => [{ cancel: foreign }],
            animate: () => {
                const animation = { cancel: mock(() => {}) };
                own.push(animation);
                return animation;
            },
        });
        play(el, [{ opacity: 0 }], { duration: 1 });
        play(el, [{ opacity: 1 }], { duration: 1 });
        expect(foreign).not.toHaveBeenCalled();
        expect(own[0]?.cancel).toHaveBeenCalledTimes(1);
    });

    it("treats a role link and any editable region as a row control", () => {
        install();
        document.body.innerHTML = '<span role="link"></span><div contenteditable=""></div><div contenteditable="false"></div>';
        expect(document.querySelectorAll(ROW_CONTROL)).toHaveLength(2);
    });

    it("leaves a card outside a board without a drag role or tab stop", () => {
        const html = renderToStaticMarkup(<Card />);
        expect(html).toBe("<div>card</div>");
    });

    it("returns focus to the opener unless the caller vetoes", () => {
        install();
        const opener = document.body.appendChild(document.createElement("button"));
        const event = new window.Event("focusout", { cancelable: true });
        returnModalFocus(event, { onCloseAutoFocus: (e) => e.preventDefault(), opener });
        expect(document.activeElement === document.body).toBe(true);
        returnModalFocus(new window.Event("focusout", { cancelable: true }), { opener });
        expect(document.activeElement === opener).toBe(true);
    });

    it("gives a refused quick add its draft back and says why", async () => {
        const { win, container } = mount(<Composer />);
        await act(async () => {
            container.querySelector("form")?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
        });
        expect(container.querySelector("input")?.value).toBe("write tests");
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("fixture refused");
    });
});
