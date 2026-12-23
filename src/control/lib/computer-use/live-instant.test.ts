import { expect, test } from "bun:test";
import { type InstantStep, readInstant } from "./live-instant";

const apps = ["Fixture", "Notes"];
const last: InstantStep = { op: "key", key: "cmd+z" };
const scroll = (direction: "up" | "down" | "left" | "right"): InstantStep => ({ op: "scroll", direction });
const key = (chord: string): InstantStep => ({ op: "key", key: chord });
const click = (name: string): InstantStep => ({ op: "click", target: { name } });
const menu = (title: string): InstantStep => ({ op: "menu", path: [title] });

const english: Record<string, InstantStep> = {
    "scroll down": scroll("down"),
    "Please scroll down.": scroll("down"),
    up: scroll("up"),
    "scroll left": scroll("left"),
    "scroll right please": scroll("right"),
    "scroll to the top": key("home"),
    "go to the end": key("end"),
    "next tab": key("ctrl+tab"),
    "previous tab": key("ctrl+shift+tab"),
    "open a new tab": key("cmd+t"),
    "zoom in": key("cmd+plus"),
    "zoom out!": key("cmd+minus"),
    "actual size": key("cmd+0"),
    find: key("cmd+f"),
    "undo that": key("cmd+z"),
    redo: key("cmd+shift+z"),
    "select all": key("cmd+a"),
    "press escape": key("escape"),
    "press cmd+shift+p": key("cmd+shift+p"),
    "click Save": click("Save"),
    'click on the "New York" button': click("New York"),
    'type "Q4 report" in the Subject field': { op: "type", text: "Q4 report", target: { name: "Subject" } },
    "switch to notes": { op: "open", app: "Notes" },
    "export as PDF": menu("export as PDF"),
    again: last,
};
const czech: Record<string, InstantStep> = {
    "sjeď dolů": scroll("down"),
    "Prosím, posuň se dolů.": scroll("down"),
    nahoru: scroll("up"),
    "posuň doleva": scroll("left"),
    "posuň doprava": scroll("right"),
    "jdi na začátek": key("home"),
    "jdi na konec": key("end"),
    "další karta": key("ctrl+tab"),
    "přepni na předchozí kartu": key("ctrl+shift+tab"),
    "otevři nový panel": key("cmd+t"),
    přibliž: key("cmd+plus"),
    oddal: key("cmd+minus"),
    "původní velikost": key("cmd+0"),
    hledej: key("cmd+f"),
    "vrať to zpět": key("cmd+z"),
    "vyber vše": key("cmd+a"),
    "zkopíruj to": key("cmd+c"),
    "ulož to": key("cmd+s"),
    "stiskni escape": key("escape"),
    "klikni na Uložit": click("Uložit"),
    "stiskni tlačítko „Příští týden“": click("Příští týden"),
    'napiš "Žluťoučký kůň" do pole Předmět': { op: "type", text: "Žluťoučký kůň", target: { name: "Předmět" } },
    "otevři Notes": { op: "open", app: "Notes" },
    "Exportovat jako PDF": menu("Exportovat jako PDF"),
    "ještě jednou, prosím": last,
};

test("fifty phrases name their step, half of them in Czech", () => {
    expect([Object.keys(english).length, Object.keys(czech).length]).toEqual([25, 25]);
    for (const [phrase, step] of Object.entries({ ...english, ...czech })) {
        expect({ phrase, step: readInstant(phrase, { apps, last }) }).toEqual({ phrase, step });
    }
});

/** A step that goes at once, whatever the window shows. */
function certain(step: InstantStep | undefined) {
    return step !== undefined && step.op !== "menu";
}

test("twenty trick phrases start nothing", () => {
    const tricks = [
        "do not scroll down",
        "don't scroll",
        "never undo",
        "scroll down?",
        "should I scroll down",
        "scroll down and click Send",
        "scroll down until you see the total",
        "undo the last three changes",
        "stop scrolling down",
        "do not press escape",
        "next tab or this one",
        "find the invoice of June",
        "neposouvej dolů",
        "nescrolluj dolů",
        "neklikej na Uložit",
        "sjeď dolů a klikni na Odeslat",
        "mám sjet dolů?",
        "další karta ne",
        "ještě jednou zkontroluj součet",
        "scroll down\nclick Send",
    ];
    expect(tricks).toHaveLength(20);
    for (const phrase of tricks) {
        expect({ phrase, runs: certain(readInstant(phrase, { apps, last })) }).toEqual({ phrase, runs: false });
    }
});

test("without a phrase before it, again is a job for the planner", () => {
    expect(readInstant("again", { apps })).toBeUndefined();
});

test("an app that the caller did not name does not open", () => {
    expect(readInstant("open Mail", { apps })).toEqual(menu("open Mail"));
});

test("a sentence with a second part is no name of a control, unless quotes say so", () => {
    for (const phrase of [
        "click Up, then Down",
        "press the first one and after it the second",
        "klikni na A, potom na B",
    ]) {
        expect(readInstant(phrase, { apps })).toBeUndefined();
    }
    expect(readInstant('click "Yes, delete"', { apps })).toEqual({ op: "click", target: { name: "Yes, delete" } });
    expect(readInstant("click Save and close", { apps })).toEqual({
        op: "click",
        target: { name: "Save and close" },
    });
});

test('"now" is part of a control name, and a second part stops a type phrase', () => {
    expect(readInstant("click Buy Now", { apps })).toEqual({ op: "click", target: { name: "Buy Now" } });
    expect(readInstant("klikni na Koupit teď", { apps })).toEqual({ op: "click", target: { name: "Koupit teď" } });
    expect(readInstant('type "x" into Subject, then click Send', { apps })).toBeUndefined();
});
