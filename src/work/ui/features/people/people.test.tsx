import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Connection } from "@app/work/ui/lib/connection";
import { JSDOM } from "jsdom";
import type { ReactNode } from "react";

// react-dom reads the page's abilities (the input event among them) once, when it loads, so the window comes first
// and everything that loads react-dom is imported after it.
const dom = new JSDOM("<!doctype html><div id='app'></div>", { url: "https://work.example.com/" });
const GLOBALS = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    sessionStorage: dom.window.sessionStorage,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = Object.keys(GLOBALS).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);

for (const [key, value] of Object.entries(GLOBALS)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { CodeForm, JOIN_DEVICE_SCOPE } = await import("@app/work/ui/features/join/JoinScreen");
const { ADD_PERSON_SCOPE, AddPerson, OneTimeCode } = await import("@app/work/ui/features/people/PeopleSettings");
const { AskPage } = await import("@app/work/ui/features/ask/AskPage");
const { savedTokenServes } = await import("@app/work/ui/features/settings/ConnectionSettings");

let root: ReturnType<typeof createRoot> | undefined;
let clipboard: string[] = [];
let copyDone: (() => void)[] = [];

Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
        writeText: (text: string) =>
            new Promise<void>((resolve) => {
                clipboard.push(text);
                copyDone.push(resolve);
            }),
    },
});

beforeEach(() => {
    dom.window.sessionStorage.clear();
    clipboard = [];
    copyDone = [];
});

afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
});

afterAll(() => {
    for (const [key, descriptor] of saved) {
        if (descriptor) {
            Object.defineProperty(globalThis, key, descriptor);
        } else {
            Reflect.deleteProperty(globalThis, key);
        }
    }

    dom.window.close();
});
function app(): HTMLElement {
    const container = dom.window.document.getElementById("app");

    if (container === null) {
        throw new Error("missing test container");
    }

    return container;
}

async function show(node: ReactNode): Promise<void> {
    root ??= createRoot(app());
    const client = new QueryClient();
    await act(async () => root?.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
}

async function hide(): Promise<void> {
    await act(async () => root?.unmount());
    root = undefined;
}

function input(label: string): HTMLInputElement {
    const found = [...app().querySelectorAll("label")].find((element) => element.textContent?.trim() === label);
    const field = found?.htmlFor ? dom.window.document.getElementById(found.htmlFor) : null;

    if (!(field instanceof dom.window.HTMLInputElement)) {
        throw new Error(`no field labelled ${label}`);
    }

    return field;
}

async function type(field: HTMLInputElement, text: string): Promise<void> {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
        setter?.call(field, text);
        field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
}

function button(words: string): HTMLButtonElement {
    const found = [...app().querySelectorAll("button")].find((element) => element.textContent?.trim() === words);

    if (found === undefined) {
        throw new Error(`no button ${words}`);
    }

    return found;
}

describe("the one-time code", () => {
    const code = (text: string) => (
        <OneTimeCode
            code={text}
            expiresTs="2026-12-22T12:00:00.000Z"
            detail="Give it to alice."
            onHide={() => undefined}
        />
    );

    test("a new code shows Copy again, and a copy of the old one that ends late does not mark it", async () => {
        await show(code("AAAA-1111"));
        await act(async () => button("Copy").click());
        await act(async () => copyDone.shift()?.());
        expect(button("Copied")).toBeDefined();

        await show(code("BBBB-2222"));
        expect(button("Copy")).toBeDefined();

        await act(async () => button("Copy").click());
        await show(code("CCCC-3333"));
        await act(async () => copyDone.shift()?.());
        expect(clipboard).toEqual(["AAAA-1111", "BBBB-2222"]);
        expect(button("Copy")).toBeDefined();
    });
});

describe("the drafts of the hosted forms", () => {
    test("the handle and the name of a new person come back after the sheet closed", async () => {
        await show(<AddPerson onAdded={() => undefined} onProblem={() => undefined} />);
        await type(input("Handle"), "bob");
        await type(input("Name"), "Bob Example");
        await hide();

        await show(<AddPerson onAdded={() => undefined} onProblem={() => undefined} />);
        expect(input("Handle").value).toBe("bob");
        expect(input("Name").value).toBe("Bob Example");
        expect(dom.window.sessionStorage.length).toBeGreaterThan(0);
        expect(ADD_PERSON_SCOPE).toBe("people:add");
    });

    test("the device name comes back on the join screen; the invite code never does", async () => {
        const connection = { client: { auth: async () => ({}) } } as unknown as Connection;
        const way = { id: "invite" } as unknown as Connection["identity"][number];
        const form = () => <CodeForm way={way} connection={connection} onJoined={() => undefined} />;

        await show(form());
        await type(input("Invite code"), "SECRET-CODE");
        await type(input("Name of this device"), "Alice's laptop");
        await hide();

        await show(form());
        expect(input("Name of this device").value).toBe("Alice's laptop");
        expect(input("Invite code").value).toBe("");
        const kept = Object.keys(dom.window.sessionStorage).map((key) => dom.window.sessionStorage.getItem(key));
        expect(kept.join(" ")).not.toContain("SECRET-CODE");
        expect(Object.keys(dom.window.sessionStorage).some((key) => key.includes(JOIN_DEVICE_SCOPE))).toBe(true);
    });
});

describe("the ask page", () => {
    test("a failed refresh keeps the passages and says that the read failed", async () => {
        const found = {
            question: "hosting",
            words: ["hosting"],
            passages: [
                {
                    n: 1,
                    source: "work",
                    title: "Hosting",
                    text: "It costs 40 euro.",
                    by: null,
                    at: null,
                    project: null,
                    url: null,
                    command: null,
                },
            ],
            sources: [],
            weak: false,
        };
        const answers = [
            Response.json({ data: found }),
            Response.json({ error: "the store is busy" }, { status: 422 }),
        ];
        const spy = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(async () => answers.shift() ?? answers[0]!, { preconnect: fetch.preconnect })
        );

        try {
            await show(<AskPage question="hosting" onAsk={() => undefined} />);
            await act(() => Bun.sleep(20));
            expect(app().textContent).toContain("40 euro");
            const form = app().querySelector("form");
            await act(async () => {
                form?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
                await Bun.sleep(20);
            });
            expect(app().textContent).toContain("the store is busy");
            expect(app().textContent).toContain("40 euro");
        } finally {
            spy.mockRestore();
        }
    });
});

describe("the saved token of the HTTP API", () => {
    const saved = { baseUrl: "https://a.example", tokenSaved: true };

    test("serves the saved host only", () => {
        expect(savedTokenServes(saved, "https://a.example/api")).toBe(true);
        expect(savedTokenServes(saved, "https://b.example")).toBe(false);
        expect(savedTokenServes(saved, "https://a.example:8443")).toBe(false);
        expect(savedTokenServes(saved, "not an address")).toBe(false);
        expect(savedTokenServes({ tokenSaved: false, baseUrl: "https://a.example" }, "https://a.example")).toBe(false);
        expect(savedTokenServes({ tokenSaved: true }, "https://a.example")).toBe(false);
    });
});
