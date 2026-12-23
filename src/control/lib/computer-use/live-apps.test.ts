import { expect, test } from "bun:test";
import { appNamed, appsNamedIn, asksToGo, isDistinct } from "./live-apps";

const open = [
    "T3 Code (Beta)",
    "Brave Browser",
    "Genesis",
    "Genesis Markdown",
    "Microsoft Teams",
    "Messages",
    "ChatGPT",
];
const others = ["Google Chrome", "Google Docs", "Calculator", "Calendar", "Code", "Mail", "System Settings"];

test("an app is found by the name that people say", () => {
    const names: Record<string, string | undefined> = {
        brave: "Brave Browser",
        "Brave browser": "Brave Browser",
        teams: "Microsoft Teams",
        "T3 code": "T3 Code (Beta)",
        "chat GPT": "ChatGPT",
        genesis: "Genesis",
        messages: "Messages",
        microsoft: undefined,
        browser: undefined,
        "": undefined,
        "?": undefined,
    };
    for (const [spoken, app] of Object.entries(names)) {
        expect([spoken, appNamed(spoken, open)]).toEqual([spoken, app]);
    }
    expect(appNamed("contacts", ["Microsoft Contacts", "Google Contacts"])).toBeUndefined();
});

test("a sentence names the apps on the screen anywhere, and the others only as a place to go", () => {
    const named: Record<string, string[]> = {
        "Open Google in Brave": ["Brave Browser"],
        // What a recognizer made of the same words.
        "Open Google and Brave.": ["Brave Browser"],
        "Open Google, I'm brave.": ["Brave Browser"],
        "Show me the tabs in Chrome": ["Google Chrome"],
        "Open the calculator and type 5": ["Calculator"],
        "Put this into my calendar": [],
        "Put this into the Calendar": ["Calendar"],
        "Show me the messages": [],
        "Find Alice in Messages": ["Messages"],
        "Ukaž mi karty v Brave": ["Brave Browser"],
        "Otevři aplikaci Calculator": ["Calculator"],
        "Copy this from Teams to Mail": ["Microsoft Teams", "Mail"],
        "Switch to Genesis Markdown": ["Genesis Markdown"],
        "Copy it from Genesis to Genesis Markdown": ["Genesis", "Genesis Markdown"],
        "Which teams won": [],
        "Format the code": [],
        "Send it": [],
    };
    for (const [sentence, apps] of Object.entries(named)) {
        expect([sentence, appsNamedIn(sentence, { open, others })]).toEqual([sentence, apps]);
    }
});

test("a name that is a plain word is not distinct", () => {
    expect(["Calculator", "Brave Browser", "T3 Code (Beta)"].filter(isDistinct)).toHaveLength(3);
    expect(["Calendar", "Google Docs", "Microsoft Word", "Mail"].filter(isDistinct)).toEqual([]);
});

test("only a sentence that asks for an app brings it to the front", () => {
    expect(["Open Google in Brave", "show me the tabs in Brave", "Přepni na Notes a piš"].every(asksToGo)).toBe(true);
    expect(["Copy this to Notes", "Showcase", "What is open in Brave?"].some(asksToGo)).toBe(false);
});
