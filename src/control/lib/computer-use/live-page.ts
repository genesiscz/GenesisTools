import { SafeJSON } from "@genesiscz/utils/json";
import { hideText, openRegions, openRows, openValue } from "./live-privacy";
import { foldText, riskyText } from "./live-risk";
import type { ControlName } from "./live-script";
import type { ComputerElement, ComputerState } from "./session";

/** What a window looks like to a planner that sees names and not references. */
export interface Control {
    row: ComputerElement;
    kind: string;
    name: string;
    /** Position among the controls with this name, from 1, and how many there are. */
    nth: number;
    count: number;
    editable: boolean;
    scrollable: boolean;
    pressable: boolean;
    /** The action may not be undone, so a person says yes first. */
    risky: boolean;
    /** It belongs to a row of a list, where the same few controls come again and again. */
    inRow?: boolean;
    /** Text that only the picture shows. It is clicked by its place, and only while those pixels stay the same. */
    region?: string;
}
export interface Page {
    state: ComputerState;
    controls: Control[];
    /** Rows, cells, pictures and texts with a name. They have no action of their own, but the mouse reaches them. */
    things: Control[];
    text: string[];
    /** Words that only the picture shows: none of a secret field, and with a dialog only those inside it. */
    regions: NonNullable<ComputerState["visual"]>["regions"];
    /** A sheet or a dialog covers the window. The page is that dialog, and nothing behind it can be used. */
    dialog: boolean;
}
export type Found = { control: Control } | { problem: string; missing?: true };

const NAME_LIMIT = 80;
const kinds: Record<string, string> = {
    AXButton: "button",
    AXCheckBox: "checkbox",
    AXSwitch: "switch",
    AXRadioButton: "option",
    AXTabButton: "tab",
    AXPopUpButton: "menu",
    AXMenuButton: "menu",
    AXMenuItem: "menu item",
    AXLink: "link",
    AXTextField: "field",
    AXSearchField: "field",
    AXTextArea: "field",
    AXComboBox: "field",
    AXScrollArea: "scroll area",
    AXDisclosureTriangle: "disclosure",
    AXSlider: "slider",
    AXImage: "image",
};

/** Secrets go first: half a token does not look like one. */
function shorten(text: string, limit = NAME_LIMIT) {
    const line = hideText(text).replace(/\s+/g, " ").trim();
    return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

function onScreen(row: ComputerElement, { window }: ComputerState) {
    const b = row.bounds;
    if (row.visible === false || !b || b.width <= 0 || b.height <= 0) {
        return false;
    }
    const x = b.x + b.width / 2 - window.x;
    const y = b.y + b.height / 2 - window.y;
    return x >= 0 && x < window.width && y >= 0 && y < window.height;
}

/** Words that the picture shows and the accessibility tree does not. */
function pictureControls(state: ComputerState, named: Control[]): Control[] {
    const { screenshot, visual, window } = state;
    if (!screenshot || !visual) {
        return [];
    }
    const known = new Set(named.map((control) => foldText(control.name)));
    return openRegions(state).flatMap((region): Control[] => {
        const label = region.text.trim();
        // Two dots are what the reader makes of two circles. A name has a letter or a digit.
        if (
            region.element_ref ||
            region.confidence < 0.7 ||
            !/[\p{L}\p{N}]/u.test(label) ||
            label.length > NAME_LIMIT
        ) {
            return [];
        }
        if (known.has(foldText(label))) {
            return [];
        }
        const { x, y, width, height } = region.source;
        return [
            {
                row: {
                    ref: region.ref,
                    index: -1,
                    depth: 0,
                    role: "AXStaticText",
                    label,
                    enabled: true,
                    focused: false,
                    actions: [],
                    bounds: {
                        x: window.x + x / screenshot.scaleX,
                        y: window.y + y / screenshot.scaleY,
                        width: width / screenshot.scaleX,
                        height: height / screenshot.scaleY,
                    },
                },
                kind: "text",
                name: shorten(label),
                nth: 1,
                count: 1,
                pressable: true,
                editable: false,
                scrollable: false,
                risky: riskyText(label),
                region: region.ref,
            },
        ];
    });
}

/** The rows of the dialog in front, or nothing when there is none. Rows come in tree order, parents first. */
function dialogRows({ elements }: ComputerState) {
    const start = elements.findLastIndex((row) => row.modal && row.visible !== false);
    if (start < 0) {
        return undefined;
    }
    const sheet = elements[start];
    const end = elements.findIndex((row, index) => index > start && row.depth <= sheet.depth);
    return { sheet, rows: elements.slice(start + 1, end < 0 ? undefined : end) };
}

/** The picture shows the whole window, so with a dialog in front only the words inside it count. */
function dialogRegions(regions: Page["regions"], { screenshot, window }: ComputerState, { bounds }: ComputerElement) {
    if (!screenshot || !bounds) {
        return [];
    }

    return regions.filter(({ source }) => {
        const x = window.x + (source.x + source.width / 2) / screenshot.scaleX - bounds.x;
        const y = window.y + (source.y + source.height / 2) / screenshot.scaleY - bounds.y;
        return x >= 0 && x < bounds.width && y >= 0 && y < bounds.height;
    });
}

/** A list item repeats its name in its cell and in its text. The outermost of them stands for all. */
function namedThings(rows: ComputerElement[]): Control[] {
    const open: Array<{ depth: number; name: string }> = [];
    return rows.flatMap((row): Control[] => {
        while (open.length && open[open.length - 1].depth >= row.depth) {
            open.pop();
        }
        const isText = row.role === "AXStaticText";
        const name = shorten(isText && typeof row.value === "string" && row.value ? row.value : row.label);
        if (!name || open.some((parent) => parent.name === name)) {
            return [];
        }
        open.push({ depth: row.depth, name });
        return [
            {
                row,
                kind: kinds[row.role] ?? row.role.replace(/^AX/, "").toLowerCase(),
                name,
                nth: 1,
                count: 1,
                editable: false,
                scrollable: false,
                pressable: false,
                risky: riskyText(`${name} ${row.identifier ?? ""}`),
            },
        ];
    });
}

function numberSame(controls: Control[]) {
    // Grouped as `called` looks them up, or two spellings of one name would both be #1.
    for (const same of Map.groupBy(controls, (control) => foldText(control.name)).values()) {
        for (const [index, control] of same.entries()) {
            control.nth = index + 1;
            control.count = same.length;
        }
    }
}

export function readPage(state: ComputerState): Page {
    const controls: Control[] = [];
    const text: string[] = [];
    const inert: ComputerElement[] = [];
    const inDialog = dialogRows(state);
    let listRow = Number.POSITIVE_INFINITY;
    for (const row of openRows(inDialog?.rows ?? state.elements)) {
        if (row.depth <= listRow) {
            listRow = row.role === "AXRow" ? row.depth : Number.POSITIVE_INFINITY;
        }
        // A sheet can hang out of its window, so its rows are not measured against it.
        if (inDialog ? row.visible === false || !row.bounds?.width || !row.bounds.height : !onScreen(row, state)) {
            continue;
        }
        const kind = kinds[row.role] ?? row.role.replace(/^AX/, "").toLowerCase();
        const pressable = row.actions.some((action) => action.raw === "AXPress");
        const editable = kind === "field";
        const scrollable = kind === "scroll area";
        if (row.role === "AXStaticText") {
            const line = shorten(typeof row.value === "string" && row.value ? row.value : row.label, 160);
            if (line) {
                text.push(line);
            }
        }
        if (!row.enabled || !(pressable || editable || scrollable)) {
            if (row.enabled && row.role !== "AXWindow") {
                inert.push(row);
            }
            continue;
        }
        controls.push({
            row,
            kind,
            name: shorten(row.label || row.identifier || kind),
            nth: 1,
            count: 1,
            pressable,
            editable,
            scrollable,
            inRow: row.depth > listRow,
            // Text in a field goes nowhere until a later step sends it.
            risky:
                !editable &&
                (Boolean(row.truncated?.includes("label")) || riskyText(`${row.label} ${row.identifier ?? ""}`)),
        });
    }
    if (!inDialog) {
        controls.push(...pictureControls(state, controls));
    }
    const things = namedThings(inert);
    numberSame(controls);
    numberSame(things);
    const open = openRegions(state);
    const regions = inDialog ? dialogRegions(open, state, inDialog.sheet) : open;
    return { state, controls, things, text, regions, dialog: inDialog !== undefined };
}

function called(controls: Control[], name: string) {
    const exact = controls.filter((control) => control.name === name);
    return exact.length ? exact : controls.filter((control) => foldText(control.name) === foldText(name));
}

/** What a step looks for. */
export interface Wanted {
    fits: (control: Control) => boolean;
    /** The mouse can reach it, so a thing without an action counts when no control has the name. */
    things?: boolean;
}

/** Exactly one control, or the reason why there is none. `seen` is the page the planner wrote its names from. */
export function findControl(page: Page, target: ControlName, wanted: Wanted, seen?: Page): Found {
    const folded = foldText(target.name);
    const own = called(page.controls, target.name);
    const isThing = wanted.things === true && own.length === 0;
    const all = isThing ? called(page.things, target.name) : own;
    const fits = isThing ? () => true : wanted.fits;
    if (all.length === 0) {
        const near = page.controls.filter((control) => {
            const name = foldText(control.name);
            return name.includes(folded) || (name.length > 2 && folded.includes(name));
        });
        const hint = near.length ? ` Similar: ${near.slice(0, 4).map(quote).join(", ")}.` : "";
        return { problem: `There is no control named ${SafeJSON.stringify(target.name)}.${hint}`, missing: true };
    }
    if (target.nth !== undefined) {
        // A number only means something on the page it was read from.
        if (seen && seen.state.window.id !== page.state.window.id) {
            return {
                problem: `You have not read this window yet, so the number of ${SafeJSON.stringify(target.name)} means nothing.`,
            };
        }
        const before = seen && called(isThing ? seen.things : seen.controls, target.name).length;
        if (before !== undefined && before !== all.length) {
            return {
                problem: `The number of controls named ${SafeJSON.stringify(target.name)} changed from ${before} to ${all.length}.`,
            };
        }
        const chosen = all.find((control) => control.nth === target.nth);
        if (!chosen) {
            return { problem: `There are only ${all.length} controls named ${SafeJSON.stringify(target.name)}.` };
        }

        return fits(chosen) ? { control: chosen } : { problem: `${quote(chosen)} cannot do that.` };
    }

    const fitting = all.filter(fits);
    if (fitting.length === 1) {
        return { control: fitting[0] };
    }
    if (fitting.length === 0) {
        return { problem: `${quote(all[0])} is a ${all[0].kind} and cannot do that.` };
    }

    return {
        problem: `${fitting.length} controls are named ${SafeJSON.stringify(target.name)}. Write one of ${fitting.map((control) => `#${control.nth}`).join(", ")} after the name.`,
    };
}

function quote(control: Control) {
    return `${SafeJSON.stringify(control.name)}${control.count > 1 ? ` #${control.nth}` : ""}`;
}

/** True when a person can read this text in the window. */
export function showsText(page: Page, wanted: string) {
    const folded = foldText(wanted);
    return (
        page.text.some((line) => foldText(line).includes(folded)) ||
        page.controls.some(
            ({ name, row }) =>
                foldText(name).includes(folded) ||
                (typeof row.value === "string" && foldText(row.value).includes(folded))
        ) ||
        page.regions.some((region) => foldText(region.text).includes(folded))
    );
}

const CONTROL_LIMIT = 120;
const TEXT_LIMIT = 40;

/** Endings change with the case and the number, so a word counts from its stem: "faktury" finds "Faktura". */
export function stems(text: string) {
    return foldText(text)
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 2)
        .map((word) => (word.length > 3 ? word.slice(0, word.length > 5 ? -2 : -1) : word));
}

/** The items that the goal talks about, and then the first ones, in reading order. Those that `repeats` come last. */
export function relevant<T>(
    items: T[],
    goal: string,
    limit: number,
    text: (item: T) => string,
    repeats: (item: T) => boolean = () => false
): T[] {
    if (items.length <= limit) {
        return items;
    }
    const words = Array.from(new Set(stems(goal)));
    const ranked = items.map((item, index) => {
        const folded = foldText(text(item));
        return { item, index, last: repeats(item), score: words.filter((word) => folded.includes(word)).length };
    });
    ranked.sort((a, b) => b.score - a.score || Number(a.last) - Number(b.last) || a.index - b.index);
    return ranked
        .slice(0, limit)
        .sort((a, b) => a.index - b.index)
        .map(({ item }) => item);
}

function position({ row }: Control, { window }: ComputerState) {
    const b = row.bounds;
    return b
        ? ` at ${Math.floor(((b.x + b.width / 2 - window.x) / window.width) * 1000)} ${Math.floor(((b.y + b.height / 2 - window.y) / window.height) * 1000)}`
        : "";
}

function describe(control: Control, state: ComputerState) {
    const { row, kind, editable, pressable } = control;
    const value = openValue(row);
    const parts = [`${kind} ${quote(control)}`];
    if (control.count > 1 || control.name === kind) {
        parts.push(position(control, state));
    }
    if (editable) {
        parts.push(` = ${SafeJSON.stringify(shorten(String(value ?? ""), 120))}`);
    } else if (pressable && (value === "1" || value === 1 || value === true || row.selected)) {
        parts.push(" (on)");
    } else if (typeof value === "string" && value && value !== "0" && value !== row.label) {
        parts.push(` = ${SafeJSON.stringify(shorten(value))}`);
    }
    if (row.focused) {
        parts.push(" (focused)");
    }
    if (control.risky) {
        parts.push(" (the user is asked first)");
    }

    return parts.join("");
}

export interface PageRequest {
    goal: string;
    /** What the user asked before, oldest first: "the other one" means nothing without it. */
    earlier?: string[];
    /** Other apps that `open` may name. */
    apps?: string[];
    /** Where the text that `copy` keeps comes from, and its length. The text itself stays on this Mac. */
    kept?: { name: string; length: number };
    page: Page;
    done: string[];
    problem?: string;
    /** Only an answer is allowed. */
    question?: boolean;
    picture: boolean;
}

/** A list that goes on outside the view. Without this line a missing name reads as "it does not exist". */
function longLists({ state, dialog }: Page) {
    const lists = dialog ? [] : state.elements.filter((row) => row.childrenOmitted && row.role !== "AXWebArea");
    return lists.map((row) => `LONG LIST ${SafeJSON.stringify(shorten(row.label || "list"))}: ${row.childrenOmitted}`);
}

/** The planner's view of the window: names, values and visible text. No reference and no coordinate that acts. */
export function pagePrompt({ goal, earlier, page, done, problem, question, picture, apps, kept }: PageRequest) {
    const { state } = page;
    const others = (state.windows ?? []).filter(
        (window) => window.windowId !== state.window.id && !window.secondary && window.title
    );
    const names = new Set(page.controls.map((control) => control.name));
    const seen = page.text.length ? page.text : page.regions.map((region) => shorten(region.text, 160));
    const text = relevant(
        Array.from(new Set(seen)).filter((line) => !names.has(line)),
        goal,
        TEXT_LIMIT,
        (line) => line
    );
    const controls = relevant(
        page.controls,
        goal,
        CONTROL_LIMIT,
        ({ name }) => name,
        ({ inRow }) => inRow === true
    );
    const left = page.controls.length - controls.length;
    return [
        earlier?.length
            ? `THE USER ASKED BEFORE, AND IT IS OVER: ${earlier.map((text) => SafeJSON.stringify(text)).join(", ")}`
            : undefined,
        `GOAL: ${goal}`,
        question
            ? "This is a question. The only steps you may write are answer and show, and open or window to get there first."
            : undefined,
        `APP: ${shorten(state.appName ?? state.app)}${state.window.title ? `, window ${SafeJSON.stringify(shorten(state.window.title, 160))}` : ""}${state.document ? `, page ${SafeJSON.stringify(shorten(state.document.title, 160))}` : ""}`,
        others.length
            ? `OTHER WINDOWS: ${others
                  .slice(0, 8)
                  .map((window) => SafeJSON.stringify(shorten(window.title)))
                  .join(", ")}`
            : undefined,
        apps?.length ? `APPS: ${apps.map((app) => SafeJSON.stringify(app)).join(", ")}` : undefined,
        kept ? `KEPT TEXT: ${kept.length} characters from ${SafeJSON.stringify(shorten(kept.name))}` : undefined,
        page.dialog ? "A dialog is open. You see only the dialog, and nothing behind it can be used." : undefined,
        controls.length ? "CONTROLS:" : "CONTROLS: none",
        ...controls.map((control) => describe(control, state)),
        left > 0 ? `and ${left} more` : undefined,
        ...longLists(page),
        text.length ? "VISIBLE TEXT:" : undefined,
        ...text.map((line) => SafeJSON.stringify(line)),
        picture ? "The picture shows the window now." : undefined,
        done.length ? "STEPS THAT RAN:" : undefined,
        ...done.slice(-20),
        problem
            ? `PROBLEM: ${hideText(problem)} Continue from the window as it is now. Do not repeat a step that ran.`
            : done.length
              ? // Not every window shows what a click did, and then the click looks as if it never happened.
                "Each of these steps ran, also when the window looks the same. Write only what the goal still needs. When that is nothing, write done."
              : undefined,
    ]
        .filter((line) => line !== undefined)
        .join("\n");
}
