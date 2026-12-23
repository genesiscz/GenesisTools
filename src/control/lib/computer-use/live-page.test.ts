import { expect, test } from "bun:test";
import { readDrive } from "./live-contract";
import { assertPoint, groundWindow } from "./live-grounding";
import { findControl, pagePrompt, readPage, showsText } from "./live-page";
import type { ComputerElement, ComputerState } from "./session";

function windowOf(rows: Array<Partial<ComputerElement> & { label: string }>): ComputerState {
    const elements = rows.map(
        (row, index): ComputerElement => ({
            ref: `r:${index}`,
            index,
            depth: 1,
            role: "AXButton",
            enabled: true,
            focused: false,
            actions: row.role && row.role !== "AXButton" ? [] : [{ raw: "AXPress", name: "press" }],
            bounds: { x: 10, y: 10 + index, width: 80, height: 10 },
            ...row,
        })
    );
    return {
        app: "Fixture",
        revision: "r",
        pid: 1,
        window: { id: 1, title: "Fixture", x: 0, y: 0, width: 1000, height: 1000 },
        scope: "window",
        document: null,
        text: "",
        elements,
        page: { offset: 0, limit: 4000, total: elements.length, nextOffset: null },
        screenshot: null,
        observedAt: "2026-12-22T00:00:00.000Z",
    };
}

test("the control the goal names is offered, however late it comes in the window", async () => {
    const state = windowOf(Array.from({ length: 400 }, (_, i) => ({ label: i === 380 ? "Faktura 2026" : `Row ${i}` })));
    const goal = "Otevři poslední faktury";
    const plan = readDrive({ goal, allow_points: false });
    const { prompt, codes } = await groundWindow(state, new Uint8Array(), plan, []);
    expect(prompt).toContain("Faktura 2026");
    expect(codes.filter((code) => /^A\d/.test(code))).toHaveLength(64);
    const text = pagePrompt({ goal, page: readPage(state), done: [], picture: false });
    expect(text).toContain('button "Faktura 2026"');
    expect(text).toContain("and 280 more");
});

test("the buttons of the window are offered before those that repeat in the rows of a list", () => {
    const rows = Array.from({ length: 150 }, (_, i) => [
        { role: "AXRow", label: "", depth: 3, actions: [] },
        { label: `${i} unread`, depth: 4 },
    ]).flat();
    const state = windowOf([...rows, { label: "New Message", depth: 2 }]);
    const text = pagePrompt({ goal: "Write a letter to Anna", page: readPage(state), done: [], picture: false });
    expect(text).toContain('button "New Message"');
    expect(text).toContain('button "0 unread"');
    expect(text).not.toContain('button "149 unread"');
    expect(text).toContain("and 31 more");
});

test("with 300 controls the wanted one is offered for each of 20 goals", async () => {
    const goals = [
        ["Open the monthly report", "Report for March"],
        ["Click the export button", "Export as PDF"],
        ["Turn on dark mode", "Dark appearance"],
        ["Show my invoices", "Invoice list"],
        ["Go to the settings", "Settings…"],
        ["Rename the folder", "Rename"],
        ["Add a new contact", "New Contact"],
        ["Search for the meeting notes", "Search notes"],
        ["Filter by the last week", "Last 7 days, week view"],
        ["Zoom in on the map", "Zoom In"],
        ["Otevři poslední faktury", "Faktura 2026"],
        ["Přepni na tmavý vzhled", "Tmavý režim"],
        ["Ukaž mi rezervace na zítra", "Rezervace"],
        ["Přidej nového zákazníka", "Nový zákazník"],
        ["Přejdi do nastavení účtu", "Nastavení"],
        ["Seřaď tabulku podle ceny", "Cena bez DPH"],
        ["Stáhni přílohu z mailu", "Příloha.pdf"],
        ["Najdi smlouvu s dodavatelem", "Smlouvy a dodatky"],
        ["Vyplň adresu firmy", "Adresa sídla"],
        ["Zobraz kalendář na příští týden", "Kalendář"],
    ];
    const missed: string[] = [];
    for (const [goal, label] of goals) {
        const state = windowOf(Array.from({ length: 300 }, (_, i) => ({ label: i === 290 ? label : `Item ${i}` })));
        const { prompt } = await groundWindow(state, new Uint8Array(), readDrive({ goal, allow_points: false }), []);
        if (
            !prompt.includes(label) ||
            !pagePrompt({ goal, page: readPage(state), done: [], picture: false }).includes(label)
        ) {
            missed.push(goal);
        }
    }
    expect(missed).toEqual([]);
});

test("the prompt says what a person sees and holds no reference", () => {
    const page = readPage(
        windowOf([
            { label: "Edit" },
            { label: "Edit" },
            { label: "Send" },
            { label: "Name", role: "AXTextField", value: "Q3", focused: true },
            { label: "Off", enabled: false },
            { label: "Hidden", visible: false },
            { label: "Wi-Fi", role: "AXCheckBox", value: "1", actions: [{ raw: "AXPress", name: "press" }] },
            { label: "Budget", role: "AXStaticText" },
        ])
    );
    const prompt = pagePrompt({ goal: "Go", page, done: ['click "Edit" #1'], problem: "It failed.", picture: false });
    expect(prompt.split("\n")).toEqual([
        "GOAL: Go",
        'APP: Fixture, window "Fixture"',
        "CONTROLS:",
        'button "Edit" #1 at 50 15',
        'button "Edit" #2 at 50 16',
        'button "Send" (the user is asked first)',
        'field "Name" = "Q3" (focused)',
        'checkbox "Wi-Fi" (on)',
        "VISIBLE TEXT:",
        '"Budget"',
        "STEPS THAT RAN:",
        'click "Edit" #1',
        "PROBLEM: It failed. Continue from the window as it is now. Do not repeat a step that ran.",
    ]);
});

test("the planner reads that a list has rows outside the view, and not behind a dialog", () => {
    const omitted = "4027 of 4042 rows were not read; scroll the list to bring them into view";
    const list = { role: "AXTable", label: "Messages", actions: [], childrenOmitted: omitted };
    const prompt = (rows: Parameters<typeof windowOf>[0]) =>
        pagePrompt({ goal: "Go", page: readPage(windowOf(rows)), done: [], picture: false });
    expect(prompt([{ label: "Reply" }, list])).toContain(`LONG LIST "Messages": ${omitted}`);
    expect(prompt([list, { role: "AXSheet", label: "Alert", modal: true }])).not.toContain("LONG LIST");
});

test("a name is found without its accents and case, and a near miss is only a hint", () => {
    const page = readPage(windowOf([{ label: "Uložit jako" }, { label: "Uložit" }]));
    const any = { fits: () => true };
    expect(findControl(page, { name: "ulozit" }, any)).toMatchObject({ control: { name: "Uložit" } });
    expect(findControl(page, { name: "Uloz" }, any)).toMatchObject({ missing: true });
    expect(showsText(page, "ulozit JAKO")).toBe(true);
    expect(showsText(page, "Hotovo")).toBe(false);
});

test("behind a dialog the words of the picture are not read", () => {
    const state: ComputerState = {
        ...windowOf([{ label: "Behind" }, { role: "AXSheet", label: "Alert", modal: true }]),
        screenshot: { url: "file:///x.png", width: 2000, height: 2000, coordinateSpace: "image", scaleX: 1, scaleY: 1 },
        visual: {
            method: "vision-ocr",
            expiresAt: 0,
            regions: [
                { text: "Saved", x: 1500 },
                { text: "Really delete", x: 100 },
            ].map(({ text, x }, id) => ({
                id,
                text,
                confidence: 0.9,
                ref: `r:visual:${id}`,
                source: { x, y: 100, width: 40, height: 20 },
            })) as never,
        },
    };
    const sheet = state.elements.findIndex((row) => row.modal);
    state.elements[sheet].bounds = { x: state.window.x, y: state.window.y, width: 400, height: 400 };
    const page = readPage(state);
    expect(showsText(page, "really delete")).toBe(true);
    expect(showsText(page, "Saved")).toBe(false);
    expect(pagePrompt({ goal: "Save", page, done: [], picture: false })).not.toContain("Saved");
});

test("the advice for equal names gives the numbers of those that fit", () => {
    const page = readPage(
        windowOf([
            { label: "Search" },
            { label: "Search", role: "AXTextField", actions: [] },
            { label: "Search", role: "AXTextField", actions: [] },
        ])
    );
    expect(findControl(page, { name: "Search" }, { fits: (control) => control.editable })).toMatchObject({
        problem: '2 controls are named "Search". Write one of #2, #3 after the name.',
    });
});

test("a window title in another script blocks no point, and a button with one still does", () => {
    const window = { role: "AXWindow", label: "Отчёт", actions: [], bounds: { x: 0, y: 0, width: 1000, height: 1000 } };
    expect(() => assertPoint(windowOf([window]), 0.5, 0.5)).not.toThrow();
    const button = { label: "Удалить", bounds: { x: 400, y: 400, width: 200, height: 200 } };
    expect(() => assertPoint(windowOf([window, button]), 0.5, 0.5)).toThrow("restricted");
});

test("a model is not offered to type into a PIN field", async () => {
    const state = windowOf([
        { label: "PIN", role: "AXTextField", actions: [] },
        { label: "Name", role: "AXTextField", actions: [] },
    ]);
    const plan = readDrive({ goal: 'Write "1234" into the form', allow_points: false });
    const { spoken } = await groundWindow(state, new Uint8Array(), plan, []);
    expect(spoken?.prompt).toContain("Set Name");
    expect(spoken?.prompt).not.toContain("Set PIN");
});

test("words that only the picture shows become controls, clicked by their place", () => {
    const state: ComputerState = {
        ...windowOf([{ label: "Close" }]),
        screenshot: { url: "file:///x.png", width: 2000, height: 2000, coordinateSpace: "image", scaleX: 2, scaleY: 2 },
        visual: {
            method: "vision-ocr",
            expiresAt: 0,
            regions: [
                { text: "Start", confidence: 0.9, ref: "r:visual:1" },
                { text: "Smazat", confidence: 0.9, ref: "r:visual:2" },
                { text: "Blurry", confidence: 0.3, ref: "r:visual:3" },
                { text: "Close", confidence: 0.9, ref: "r:visual:4", element_ref: "r:0" },
            ].map((region, id) => ({ ...region, id, source: { x: 200, y: 400, width: 100, height: 40 } })) as never,
        },
    };
    const { controls } = readPage(state);
    expect(controls.map(({ name, region, risky }) => [name, region, risky])).toEqual([
        ["Close", undefined, true],
        ["Start", "r:visual:1", false],
        ["Smazat", "r:visual:2", true],
    ]);
    expect(controls[1].row.bounds).toEqual({ x: 100, y: 200, width: 50, height: 20 });
});

test("two controls on top of each other still get an answer each", async () => {
    const state = windowOf([
        { label: "Edit", bounds: { x: 10, y: 10, width: 80, height: 10 } },
        { label: "Edit", bounds: { x: 10, y: 10, width: 80, height: 10 } },
    ]);
    const plan = readDrive({ goal: "Edit it", allow_points: false });
    const { spoken, codes } = await groundWindow(state, new Uint8Array(), plan, []);
    expect(Object.values(spoken?.answers ?? {})).toEqual(codes);
    expect(spoken?.prompt).toContain("- Click Edit at 50 15 (2)");
});

test("two spellings of one name are numbered together, as the lookup finds them", () => {
    const page = readPage(windowOf([{ label: "Uložit" }, { label: "ULOŽIT" }]));
    const wanted = { fits: () => true };
    expect(findControl(page, { name: "ulozit" }, wanted)).toMatchObject({
        problem: expect.stringMatching(/#1.*#2/),
    });
    expect(findControl(page, { name: "ulozit", nth: 2 }, wanted)).toMatchObject({ control: { name: "ULOŽIT" } });
    expect(findControl(page, { name: "Uložit" }, wanted)).toMatchObject({ control: { name: "Uložit" } });
});

test("the small model reads actions in words, and only equal names say where they are", async () => {
    const state = windowOf([{ label: "Edit" }, { label: "Edit" }, { label: "Sound\noutput" }]);
    const plan = readDrive({ goal: "Open the sound output", allow_points: false });
    const { spoken, codes } = await groundWindow(state, new Uint8Array(), plan, ["Click Settings at 100 200"]);
    expect(spoken?.prompt.split("\n")).toEqual([
        "Goal: Open the sound output",
        "Done so far: Click Settings",
        "Actions:",
        "- Click Edit at 50 15",
        "- Click Edit at 50 16",
        "- Click Sound output",
    ]);
    expect(spoken?.answers["Click Sound output"]).toBe("A3");
    expect(Object.values(spoken?.answers ?? {})).toEqual(codes);
});
