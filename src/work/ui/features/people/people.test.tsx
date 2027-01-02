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
    localStorage: dom.window.localStorage,
    scrollTo: () => undefined,
    MutationObserver: dom.window.MutationObserver,
    // The switch of a source asks whether it stands in a form.
    HTMLFormElement: dom.window.HTMLFormElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
    },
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
const { markedParts } = await import("@app/work/ui/features/ask/brain");
const { savedTokenServes } = await import("@app/work/ui/features/settings/ConnectionSettings");
const { ReminderPanel } = await import("@app/work/ui/features/waits/ReminderPanel");
const { WaitsPage } = await import("@app/work/ui/features/waits/WaitsPage");
const { WeekPage } = await import("@app/work/ui/features/week/WeekPage");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } = await import("@tanstack/react-router");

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

describe("the answer on the ask page", () => {
    test("an asked word is marked whole, also in another form", () => {
        const marked = (text: string, words: string[]) =>
            markedParts(text, words)
                .map((part) => (part.hit ? `[${part.text}]` : part.text))
                .join("");

        expect(marked("Fix the checkout total", ["checkout"])).toBe("Fix the [checkout] total");
        expect(marked("O platbách: platby čekají", ["platba"])).toBe("O [platbách]: [platby] čekají");
    });

    const passage = (n: number, source: string, title: string) => ({
        n,
        source,
        title,
        text: "",
        by: null,
        at: null,
        project: null,
        url: null,
        command: null,
    });
    const found = (passages: ReturnType<typeof passage>[]) => ({
        question: "hosting",
        words: ["hosting"],
        passages,
        sources: [],
        weak: false,
    });

    test("keeps every passage and says how many sources no model may read", async () => {
        const both = [passage(1, "mail", "Closed letter"), passage(2, "work", "Open item")];
        const note = "Only sources that no model may read hold these words, so no model was asked.";
        const replies = [
            Response.json({ data: found(both) }),
            Response.json({
                data: {
                    found: found([...both, passage(3, "work", "Found with the answer")]),
                    answer: { text: null, enough: false, by: null, note, closed: "No model may read 3 sources." },
                },
            }),
        ];
        const spy = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(async () => replies.shift() ?? replies[0]!, { preconnect: fetch.preconnect })
        );

        try {
            await show(<AskPage question="hosting" onAsk={() => undefined} />);
            await act(() => Bun.sleep(20));
            const write = [...app().querySelectorAll("button")].find(
                (button) => button.textContent === "Write an answer"
            );
            await act(async () => {
                write?.click();
                await Bun.sleep(20);
            });
            expect(app().textContent).toContain(note);
            expect(app().textContent).toContain("No model may read 3 sources.");
            // The numbers of an answer name the passages of its own read, not of the first one.
            for (const title of ["Closed letter", "Open item", "Found with the answer"]) {
                expect(app().textContent).toContain(title);
            }
        } finally {
            spy.mockRestore();
        }
    });

    const answered = (title: string, text: string) =>
        Response.json({
            data: {
                found: found([passage(1, "work", title)]),
                answer: { text, enough: true, by: "work, a model", note: null, closed: null },
            },
        });

    /** The ask page with a search that always gives "First passage", and an answer a test replaces. */
    async function asking(answer: () => Promise<Response> | Response, searches: () => Response | Promise<Response>) {
        const spy = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(
                async (address: RequestInfo | URL) =>
                    String(address).endsWith("/answer") ? await answer() : await searches(),
                { preconnect: fetch.preconnect }
            )
        );
        await show(<AskPage question="hosting" onAsk={() => undefined} />);
        await act(() => Bun.sleep(20));
        return spy;
    }

    const click = (words: string) =>
        act(async () => {
            button(words).click();
            await Bun.sleep(20);
        });
    const submit = () =>
        act(async () => {
            app()
                .querySelector("form")
                ?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
            await Bun.sleep(20);
        });
    const first = () => Response.json({ data: found([passage(1, "work", "First passage")]) });

    test("a search of his own clears the answer before it, with the passages that answer named", async () => {
        const spy = await asking(() => answered("Passage of the answer", "It is 40 euro [1]."), first);

        try {
            await click("Write an answer");
            expect(app().textContent).toContain("40 euro");
            await submit();

            expect(app().textContent).not.toContain("40 euro");
            expect(app().textContent).not.toContain("Passage of the answer");
            expect(app().textContent).toContain("First passage");
        } finally {
            spy.mockRestore();
        }
    });

    test("a question typed over an answer in flight drops it, and frees the button", async () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        const spy = await asking(() => promise, first);

        try {
            await click("Write an answer");
            await type(input("Ask everything on this Mac"), "invoice");

            expect(button("Write an answer").disabled).toBe(false);
            await act(async () => {
                resolve(answered("Passage of the answer", "It is 40 euro [1]."));
                await Bun.sleep(20);
            });
            expect(app().textContent).not.toContain("40 euro");
        } finally {
            spy.mockRestore();
        }
    });

    test("a question typed over a search in flight ends its wait", async () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        const spy = await asking(first, () => promise);

        try {
            expect(button("Looking…").disabled).toBe(true);
            await type(input("Ask everything on this Mac"), "invoice");

            expect(button("Ask").disabled).toBe(false);
            expect(app().textContent).not.toContain("Looking through");
            await act(async () => {
                resolve(first());
                await Bun.sleep(20);
            });
            expect(app().textContent).not.toContain("First passage");
        } finally {
            spy.mockRestore();
        }
    });

    test("says that his notes are off, with a switch and no failure", async () => {
        const replies: Record<string, unknown> = {
            notes: { folder: "/vault/Brain", notes: [], empty: [], left: [], off: true },
            sources: [],
        };
        const spy = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(
                async (address: RequestInfo | URL) =>
                    Response.json({ data: replies[String(address).split("/").at(-1) ?? ""] }),
                { preconnect: fetch.preconnect }
            )
        );

        try {
            await show(<AskPage question={undefined} onAsk={() => undefined} />);
            await act(() => Bun.sleep(20));
            expect(app().textContent).toContain("Your notes are off.");
            expect(app().textContent).not.toContain("Nothing is written yet");
            expect(app().querySelector('[aria-label="Turn your notes on"]')).not.toBeNull();
        } finally {
            spy.mockRestore();
        }
    });
});

describe("the waits page", () => {
    const item = (ref: string) => ({
        ref,
        title: `Item ${ref}`,
        what: "answer" as const,
        since: "2026-12-10",
        days: 3,
        unaccepted: false,
    });
    const person = { who: "Alice", days: 3, remindedAt: null, items: [item("w_a"), item("w_b")] };
    const reply = (data: unknown) => Response.json({ v: 1, verb: "x", ok: true, data, diagnostics: [], next: [] });
    const refusal = () =>
        Response.json({
            v: 1,
            verb: "reminded",
            ok: false,
            diagnostics: [{ code: "REFUSED", severity: "error", message: "the store is busy" }],
            next: [],
        });
    /** What each method answers; a test replaces one. */
    let answers: Record<string, () => Promise<Response> | Response>;
    let spy: { mockRestore: () => void };

    beforeEach(() => {
        dom.window.localStorage.clear();
        answers = {
            waits: () => reply([person]),
            triggers: () => reply({ reminders: { wait: { afterDays: 7 } } }),
            reminderDraft: () => reply({ text: "Fixed text", language: "en" }),
            reminderWrite: () => reply({ text: "Model text", language: "en", by: "work, a model" }),
            reminded: refusal,
        };
        spy = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(
                async (address: RequestInfo | URL) => {
                    const method = String(address).split("/").at(-1) ?? "";
                    return (await answers[method]?.()) ?? refusal();
                },
                { preconnect: fetch.preconnect }
            )
        );
    });

    afterEach(() => spy.mockRestore());

    const settle = () => act(() => Bun.sleep(20));

    async function press(words: string): Promise<void> {
        const found = [...app().querySelectorAll<HTMLElement>("button, [role=radio], [role=tab]")].find(
            (element) => element.textContent?.trim() === words
        );

        if (found === undefined) {
            throw new Error(`no control ${words}`);
        }

        await act(async () => {
            found.click();
            await Bun.sleep(20);
        });
    }

    function textarea(): HTMLTextAreaElement {
        const found = app().querySelector("textarea");

        if (found === null) {
            throw new Error("no text field");
        }

        return found;
    }

    async function write(text: string): Promise<void> {
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
        await act(async () => {
            setter?.call(textarea(), text);
            textarea().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        });
    }

    async function panel(refs?: string[], client = new QueryClient()): Promise<InstanceType<typeof QueryClient>> {
        root ??= createRoot(app());
        await act(async () =>
            root?.render(
                <QueryClientProvider client={client}>
                    <ReminderPanel person={person} refs={refs} />
                </QueryClientProvider>
            )
        );
        await settle();
        return client;
    }

    async function page(who: string | undefined, itemRef: string): Promise<void> {
        const rootRoute = createRootRoute({ component: () => <WaitsPage who={who} itemRef={itemRef} /> });
        const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory() });
        await show(<RouterProvider router={router} />);
        await settle();
    }

    test("a text written for one item does not stand when the selection widens", async () => {
        const client = await panel(["w_a"]);
        await write("Only about w_a");
        await panel(undefined, client);

        expect(textarea().value).toBe("Fixed text");

        await panel(["w_a"], client);
        expect(textarea().value).toBe("Only about w_a");
    });

    test("a model's text keeps what was typed, says who wrote it, and gives the typed text back", async () => {
        await panel();
        await write("My own words");
        await press("Write with a model");

        expect(textarea().value).toBe("Model text");
        expect(app().textContent).toContain("Written by work, a model.");

        await press("Back to the fixed text");
        expect(textarea().value).toBe("Fixed text");
        expect(app().textContent).not.toContain("Written by");

        await press("Back to my text");
        expect(textarea().value).toBe("My own words");
    });

    test("no typed text is lost over several texts of a model", async () => {
        await panel();
        await write("My own words");
        await press("Write with a model");
        await write("Model text, changed");
        await press("Write with a model");
        expect(textarea().value).toBe("Model text");

        await press("Back to my text");
        expect(textarea().value).toBe("Model text, changed");
        await press("Back to my text");
        expect(textarea().value).toBe("My own words");

        await write("One more");
        await press("Back to the fixed text");
        await press("Back to my text");
        expect(textarea().value).toBe("One more");
    });

    test("the text cannot be typed into while a model writes, and the field says why", async () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        answers.reminderWrite = () => promise;
        await panel();
        await press("Write with a model");

        expect(textarea().readOnly).toBe(true);
        expect(app().textContent).toContain("A model writes the text.");

        await act(async () => {
            resolve(reply({ text: "Model text", language: "en" }));
            await Bun.sleep(20);
        });
        expect([textarea().readOnly, textarea().value]).toEqual([false, "Model text"]);
    });

    test("while the draft of another tone loads, the text is not editable and cannot be copied or marked", async () => {
        await panel();
        const { promise } = Promise.withResolvers<Response>();
        answers.reminderDraft = () => promise;
        await press("Firm");

        expect([textarea().readOnly, button("Copy").disabled, button("Mark as reminded").disabled]).toEqual([
            true,
            true,
            true,
        ]);
    });

    test("a failed mark shows its error in the panel, which stays open", async () => {
        await panel();
        await press("Mark as reminded");

        expect(app().textContent).toContain("Not marked: the store is busy");
        expect(textarea().value).toBe("Fixed text");
    });

    test("a named item that no longer waits is said, and nothing widens to the other waits by itself", async () => {
        await page("Alice", "w_gone");

        expect(app().textContent).toContain("The item w_gone no longer waits for Alice.");
        expect(app().textContent).toContain("Show all waits of Alice");
        expect(app().textContent).not.toContain("Mark as reminded");
        expect(app().textContent).not.toContain("Write a reminder");
        expect(app().querySelector("textarea")).toBeNull();
    });
});

describe("the week page in a narrow window", () => {
    const day = (date: string) => ({
        day: date,
        past: date < "2027-01-08",
        meetings: null,
        free: 8,
        standing: 0,
        room: 6,
    });
    const week = {
        today: "2027-01-08",
        monday: "2027-01-04",
        days: ["2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08"].map(day),
        proposals: [],
        left: [],
        standing: [],
        unranked: 0,
        calendar: { state: "without", reason: null, fix: null, seen: [] },
        settings: { from: "09:00", to: "17:00", days: [1, 2, 3, 4, 5], defaultHours: 1, keepFree: 20, calendars: [] },
    };

    test("today comes to the left edge at the first paint, and a new read leaves the scroll alone", async () => {
        const proto = dom.window.HTMLElement.prototype;
        const spies = [
            spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
                return { left: this.dataset.weekDay === week.today ? 500 : 12 } as DOMRect;
            }),
            spyOn(globalThis, "fetch").mockImplementation(
                Object.assign(
                    async () => Response.json({ v: 1, verb: "week", ok: true, data: week, diagnostics: [], next: [] }),
                    { preconnect: fetch.preconnect }
                )
            ),
        ];
        Object.defineProperty(proto, "scrollWidth", { configurable: true, get: () => 900 });
        const client = new QueryClient();
        const rootRoute = createRootRoute({ component: () => <WeekPage search={{}} onSearch={() => undefined} /> });
        const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory() });

        try {
            root ??= createRoot(app());
            await act(async () =>
                root?.render(
                    <QueryClientProvider client={client}>
                        <RouterProvider router={router} />
                    </QueryClientProvider>
                )
            );
            await act(() => Bun.sleep(30));
            const days = app().querySelector<HTMLElement>(`[data-week-day="${week.today}"]`)?.parentElement;
            expect(days?.scrollLeft).toBe(488);

            if (days) {
                days.scrollLeft = 30;
            }

            await act(async () => {
                await client.invalidateQueries();
                await Bun.sleep(30);
            });
            expect(days?.scrollLeft).toBe(30);
        } finally {
            Reflect.deleteProperty(proto, "scrollWidth");

            for (const spy of spies) {
                spy.mockRestore();
            }
        }
    });
});
