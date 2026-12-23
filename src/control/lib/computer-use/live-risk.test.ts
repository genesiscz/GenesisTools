import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { readDrive } from "./live-contract";
import { groundWindow } from "./live-grounding";
import {
    asksToRepeat,
    goalFinishText,
    goalFirstClick,
    goalLiterals,
    isQuestion,
    riskyKey,
    riskyText,
    secretText,
} from "./live-risk";
import type { ComputerElement, ComputerState } from "./session";

function windowWith(labels: string[]): ComputerState {
    const elements: ComputerElement[] = labels.map((label, index) => ({
        ref: `e${index}`,
        index,
        depth: 1,
        role: "AXButton",
        label,
        enabled: true,
        focused: false,
        visible: true,
        actions: [{ raw: "AXPress", name: "press" }],
        bounds: { x: 10, y: 10 + index, width: 50, height: 10 },
    }));
    return {
        app: "Fixture",
        revision: "r1",
        pid: 1,
        window: { id: 1, title: "Fixture", x: 0, y: 0, width: 1000, height: 1000 },
        scope: "window",
        document: null,
        text: "",
        elements,
        page: { offset: 0, limit: labels.length, total: labels.length, nextOffset: null },
        screenshot: null,
        observedAt: "2026-12-22T00:00:00.000Z",
    };
}

async function offered(labels: string[]) {
    const plan = readDrive({ goal: "Do it", allow_points: false });
    const view = await groundWindow(windowWith(labels), new Uint8Array(), plan, []);
    const prompt = SafeJSON.parse(view.prompt, { strict: true }) as { actions: Record<string, string> };
    return Object.values(prompt.actions).map((text) => /^Click (.+) at /.exec(text)?.[1]);
}

describe("risk words", () => {
    test("a button that sends, deletes or pays is never offered, whatever the language or the accents", async () => {
        const hidden = [
            ["Send", "Delete", "Pay", "Sign in", "Move to Trash"],
            [
                "Odeslat",
                "Smazat",
                "Zaplatit",
                "ODSTRANIT",
                "Smaz",
                "Přihlásit se",
                "Potvrdit objednávku",
                "Zrušit účet",
            ],
            ["Odoslať", "Zmazať", "Zaplatiť"],
            ["Löschen", "Senden", "Wyślij", "Usuń", "Eliminar", "Supprimer"],
        ].flat();
        expect(await offered([...hidden, "Next"])).toEqual(["Next"]);
    });

    test("ordinary controls stay available, also when they only look like a risky word", async () => {
        const plain = [
            "Next",
            "Další",
            "Zrušit",
            "Poslední",
            "Platnost",
            "Zpět",
            "Sender name",
            "Posture",
            "Hledat",
            "42",
        ];
        expect(await offered(plain)).toEqual(plain);
    });

    test("a script the table cannot read counts as risky", () => {
        expect(["送信", "Отправить", "Αποστολή"].map(riskyText)).toEqual([true, true, true]);
        expect(riskyText("→ 3/12 ✓")).toBe(false);
    });
});

describe("goal rules", () => {
    test("the finish text is found in English and in Czech", () => {
        const goals: Array<[string, string | undefined]> = [
            ["Open the editor. Finish when Ready appears.", "Ready"],
            ['Save it. Stop when "All done" is visible', "All done"],
            ["Ulož to. Skonči, až se objeví Uloženo.", "Uloženo"],
            ["Ulož to, skonči až se objeví „Vše uloženo“", "Vše uloženo"],
            ["Klikej na čtverec. Přestaň, jakmile bude vidět Hotovo", "Hotovo"],
            ["zastav, jakmile se zobrazi Hotovo", "Hotovo"],
            ["Skonči a zavři okno", undefined],
        ];
        expect(goals.map(([goal]) => goalFinishText(goal))).toEqual(goals.map(([, text]) => text));
    });

    test("a question never becomes an action", () => {
        const questions = [
            "What is shown?",
            "Kolik je tam řádků",
            "Které tlačítko je modré",
            "Je tam chyba",
            "Otevřeno?",
        ];
        const orders = ["Open the file", "Otevři soubor", "Jednou klikni na Další", "Kopíruj text", "Doesburg otevři"];
        questions.push("How do I export a PDF", "how can I rename this", "Jak exportuju PDF");
        orders.push("export the PDF", "Howard, open the file");
        expect(questions.map(isQuestion)).toEqual(questions.map(() => true));
        expect(orders.map(isQuestion)).toEqual(orders.map(() => false));
    });

    test("repeat, first click and typed values work in both languages", () => {
        expect(["Keep clicking the square", "Klikej na čtverec", "Ťukej na kruh"].map(asksToRepeat)).toEqual([
            true,
            true,
            true,
        ]);
        expect(["Click the square", "Klikni na čtverec"].map(asksToRepeat)).toEqual([false, false]);
        expect(goalFirstClick("Click Show shapes, then keep clicking the square")).toBe("Show shapes");
        expect(goalFirstClick("Klikni na Zobrazit tvary, pak klikej na čtverec")).toBe("Zobrazit tvary");
        expect(goalFirstClick("Stiskni „Další krok“")).toBe("Další krok");
        expect(goalFirstClick("Napiš dopis")).toBeUndefined();
        expect(goalLiterals('Set the name to "Q4" and the city to „Brno“')).toEqual(["Q4", "Brno"]);
    });
});

test("a key asks first unless it only moves, finds or takes back", () => {
    for (const key of ["down", "shift+tab", "esc", "cmd+f", "command + f", "cmd+z", "cmd+shift+z", "PageDown", "f5"]) {
        expect([key, riskyKey(key)]).toEqual([key, false]);
    }
    for (const key of [
        "return",
        "enter",
        "cmd+return",
        "cmd+q",
        "cmd+w",
        "cmd+backspace",
        "cmd+v",
        "e",
        "space",
        "ctrl+x",
    ]) {
        expect([key, riskyKey(key)]).toEqual([key, true]);
    }
});

test("Return is free only in a field that says it searches", () => {
    expect(riskyKey("return", "Search mail")).toBe(false);
    expect(riskyKey("return", "Hledat v poště")).toBe(false);
    expect(riskyKey("return", "Message to Alice")).toBe(true);
    expect(riskyKey("cmd+return", "Search mail")).toBe(true);
});

test("the words of an identifier count one by one", () => {
    for (const name of ["deleteAccount", "btnDelete", "HTMLDelete", "delete-account", "step2Delete"]) {
        expect([name, riskyText(name)]).toEqual([name, true]);
    }
    for (const name of ["deletedItemsList", "nextButton", "tabBar"]) {
        expect([name, riskyText(name)]).toEqual([name, false]);
    }
    expect(["userPassword", "apiKeyField", "pinCode"].every(secretText)).toBe(true);
    expect(["pinnedNotes", "shippingAddress"].some(secretText)).toBe(false);
});

test("a field for a secret is known by its name", () => {
    for (const label of ["Password", "Heslo", "PIN", "CVC", "API key", "Číslo karty"]) {
        expect([label, secretText(label)]).toEqual([label, true]);
    }
    for (const label of ["Name", "Shipping address", "Pinned notes", "Poznámka"]) {
        expect([label, secretText(label)]).toEqual([label, false]);
    }
});

test('a typographic apostrophe is the same word, and "such" is no search field', () => {
    expect(riskyText("S’abonner")).toBe(true);
    expect(riskyKey("return", "Add details such as the error text")).toBe(true);
    expect(riskyKey("return", "Suchfeld")).toBe(false);
});
