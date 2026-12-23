import { SafeJSON } from "@genesiscz/utils/json";

/**
 * The language a planner writes: one step per line. A line counts only when it is complete, so the hands can run
 * the first step while the model still writes the last one.
 */
export interface ControlName {
    name: string;
    /** The n-th of several controls with this name, counted from 1 in reading order. */
    nth?: number;
}
/** A place in the picture, 0 to 999 from the top left. */
export interface Spot {
    x: number;
    y: number;
}
export type ClickKind = "double" | "right" | "cmd" | "shift";
export type ActionStep =
    | { op: "click"; target: ControlName; how?: ClickKind }
    | { op: "type"; text: string; target: ControlName }
    | { op: "paste"; target: ControlName }
    | { op: "key"; key: string }
    | { op: "scroll"; direction: "up" | "down" | "left" | "right"; target?: ControlName; until?: string }
    | ({ op: "point" } & Spot)
    | { op: "menu"; path: string[] }
    | { op: "drag"; from: ControlName | Spot; to: ControlName | Spot };
export type ScriptStep =
    | ActionStep
    | { op: "expect"; text: string }
    | { op: "when"; text: string; target: ControlName }
    | { op: "copy"; target: ControlName }
    | { op: "show"; target: ControlName }
    | { op: "window"; title: string }
    | { op: "open"; app: string }
    | { op: "confirm"; question: string; step: ActionStep }
    | { op: "look" }
    | { op: "done" }
    | { op: "answer"; answer: string }
    | { op: "stop"; reason: string };
/** `step` is missing when the line is not in the language. Such a line holds the queue: nothing is guessed. */
export interface ScriptLine {
    line: string;
    /** For a step from memory: how its switch was when the step ran before. */
    was?: boolean;
    step?: ScriptStep;
}

export const scriptGuide = `One step per line, and nothing else: no numbers, no comments, no code fence. Names and texts are JSON strings.
click "Name"            press the control with exactly this name
double click "Name"     open an item of a list or a file; a button needs one click
right click "Name"      open the menu of an item; then choose with menu "Item"
cmd click "Name"        add a row of a list to the selection, never a button; shift click selects all rows up to it
type "text" in "Name"   replace the text of a field
key "cmd+f"             press a key or a chord
menu "File > Export…"   choose an item of the menu bar, or of the menu that is open
scroll down in "Name"   up, down, left or right; without a name it scrolls the main area
scroll down in "Name" until "Text"   scroll on until this text comes up, to find something in a long list or page
drag "Name" to "Name"   for a thing without a name write a place in the picture, as in: drag point 100 200 to point 600 300
expect "Text"           wait until this text is visible, when the next step needs the result of the last one
when "Text" click "Name"   wait for a text that comes later and press the control in the same moment
copy "Name"             keep the text of a field or a line, also for another window
paste in "Name"         put the kept text into a field
show "Name"             point at a control for the user and do not press it
window "Title"          go to another window of this app, or wait for one that opens slowly
open "App"              go to another app that the list APPS names. You do not know its window yet: end the list here
point 512 300           click a place in the picture, 0 to 999 from the top left; only for a thing without a name
look                    end the list here and get a picture of the window, for a thing that has no name
done                    the goal is reached
answer "Text"           the answer to a question
stop "reason"           the goal cannot be reached, or you are not sure
Write #2 after a name for the second of several equal names, as in: click "Edit" #2`;

const literal = String.raw`("(?:[^"\\\r\n]|\\.)*")`;
const control = String.raw`${literal}(?:\s*#([1-9]\d?))?`;
const LINE_LIMIT = 6000;
/** Such a press does nothing, because no step holds a key down for the next one. */
const onlyModifiers = /^(?:(?:cmd|command|meta|super|shift|alt|opt|option|ctrl|control|fn)(?:\s*\+\s*|$))+$/i;

function text(source: string) {
    return SafeJSON.parse(source, { strict: true }) as string;
}

function named(name: string, nth?: string): ControlName {
    return { name: text(name), ...(nth ? { nth: Number(nth) } : {}) };
}

const place = String.raw`(?:${control}|point (\d{1,3}) (\d{1,3}))`;

function spot([name, nth, x, y]: string[]): ControlName | Spot {
    return name ? named(name, nth) : { x: Number(x), y: Number(y) };
}

const actions: Array<{ form: RegExp; read(match: string[]): ActionStep | undefined }> = [
    {
        form: new RegExp(`^(?:(double|right|cmd|shift) )?click ${control}$`),
        read: ([, how, name, nth]) => ({
            op: "click",
            target: named(name, nth),
            ...(how ? { how: how as ClickKind } : {}),
        }),
    },
    { form: new RegExp(`^paste in ${control}$`), read: ([, name, nth]) => ({ op: "paste", target: named(name, nth) }) },
    {
        form: new RegExp(`^menu ${literal}$`),
        read: ([, path]) => {
            const titles = text(path)
                .split(/\s*[>›→]\s*/)
                .map((title) => title.trim());
            return titles.length <= 6 && titles.every(Boolean) ? { op: "menu", path: titles } : undefined;
        },
    },
    {
        form: new RegExp(`^drag ${place} to ${place}$`),
        read: (match) => ({ op: "drag", from: spot(match.slice(1, 5)), to: spot(match.slice(5, 9)) }),
    },
    {
        form: new RegExp(`^type ${literal} in ${control}$`),
        read: ([, value, name, nth]) => ({ op: "type", text: text(value), target: named(name, nth) }),
    },
    {
        form: new RegExp(`^key ${literal}$`),
        read: ([, source]) => {
            const key = text(source);
            return onlyModifiers.test(key) ? undefined : { op: "key", key };
        },
    },
    {
        form: new RegExp(`^scroll (up|down|left|right)(?: in ${control})?(?: until ${literal})?$`),
        read: ([, direction, name, nth, until]) => ({
            op: "scroll",
            direction: direction as "up" | "down" | "left" | "right",
            ...(name ? { target: named(name, nth) } : {}),
            ...(until ? { until: text(until) } : {}),
        }),
    },
    { form: /^point (\d{1,3}) (\d{1,3})$/, read: ([, x, y]) => ({ op: "point", x: Number(x), y: Number(y) }) },
];

function readAction(line: string): ActionStep | undefined {
    for (const { form, read } of actions) {
        const match = form.exec(line);
        if (match) {
            return read(match);
        }
    }

    return undefined;
}

const others: Array<{ form: RegExp; read(match: string[]): ScriptStep | undefined }> = [
    { form: new RegExp(`^expect ${literal}$`), read: ([, value]) => ({ op: "expect", text: text(value) }) },
    {
        form: new RegExp(`^when ${literal} click ${control}$`),
        read: ([, value, name, nth]) => ({ op: "when", text: text(value), target: named(name, nth) }),
    },
    { form: new RegExp(`^copy ${control}$`), read: ([, name, nth]) => ({ op: "copy", target: named(name, nth) }) },
    { form: new RegExp(`^show ${control}$`), read: ([, name, nth]) => ({ op: "show", target: named(name, nth) }) },
    { form: new RegExp(`^window ${literal}$`), read: ([, title]) => ({ op: "window", title: text(title) }) },
    { form: new RegExp(`^open ${literal}$`), read: ([, app]) => ({ op: "open", app: text(app) }) },
    {
        form: new RegExp(`^confirm ${literal} (.+)$`),
        read: ([, question, rest]) => {
            const step = readAction(rest);
            return step && { op: "confirm", question: text(question), step };
        },
    },
    { form: /^look$/, read: () => ({ op: "look" }) },
    { form: /^done$/, read: () => ({ op: "done" }) },
    { form: new RegExp(`^answer ${literal}$`), read: ([, value]) => ({ op: "answer", answer: text(value) }) },
    { form: new RegExp(`^stop ${literal}$`), read: ([, value]) => ({ op: "stop", reason: text(value) }) },
];

export function readStep(line: string): ScriptStep | undefined {
    try {
        const action = readAction(line);
        if (action) {
            return action;
        }
        for (const { form, read } of others) {
            const match = form.exec(line);
            if (match) {
                return read(match);
            }
        }
    } catch {
        // A broken escape inside a JSON string: the line is not in the language.
    }

    return undefined;
}

const verb = String.raw`(?:double|right|cmd|shift|click|paste|menu|drag|type|key|scroll|point|expect|when|copy|show|window|open|confirm|look|done|answer|stop)\b`;
const startsStep = new RegExp(`^${verb}`);
const betweenSteps = new RegExp(String.raw`(?<=\S)\s*(?=${verb})`, "g");

/**
 * One line, or the steps in it when the model forgot the line breaks and every part is a whole step. A model that
 * starts its reply again right after a step writes this step twice in one line, and it means it once.
 */
function splitSteps(line: string): ScriptLine[] {
    const step = readStep(line);
    if (step) {
        return [{ line, step }];
    }
    for (const { index } of line.matchAll(betweenSteps)) {
        const head = line.slice(0, index);
        const first = readStep(head);
        const rest = first ? splitSteps(line.slice(index).trim()) : [];
        if (first && rest.every((part) => part.step)) {
            return rest[0]?.line === head.trim() ? rest : [{ line: head, step: first }, ...rest];
        }
    }

    return [{ line }];
}

/** A line without a step, so the hands hold and the planner hears why. */
const tooLong = (source: string): ScriptLine => ({ line: `${source.slice(0, 80)}…` });

/**
 * Turns streamed model text into lines. Bullets, numbers and code fences around a step are not part of it, and
 * neither is a remark after a step. A line that begins like a step or quotes a name is never taken for a remark.
 */
export class ScriptReader {
    private rest = "";
    private started = false;
    /** The line under way is too long. Its tail must not run as steps of its own. */
    private discarding = false;

    push(chunk: string): ScriptLine[] {
        let text = chunk;
        if (this.discarding) {
            const end = text.indexOf("\n");
            if (end < 0) {
                return [];
            }
            text = text.slice(end + 1);
            this.discarding = false;
        }
        const parts = (this.rest + text).split("\n");
        this.rest = parts.pop() ?? "";
        const lines = parts.flatMap((part) => this.read(part));
        if (this.rest.length > LINE_LIMIT) {
            lines.push(tooLong(this.rest));
            this.rest = "";
            this.discarding = true;
        }

        return lines;
    }

    /** The last line needs no line break when the model has ended its reply. */
    end(): ScriptLine[] {
        const last = this.rest;
        this.rest = "";
        return this.read(last);
    }

    private read(source: string): ScriptLine[] {
        // A whole line can come in one chunk, so the limit holds here too.
        if (source.length > LINE_LIMIT) {
            return [tooLong(source)];
        }
        const line = source
            .trim()
            .replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, "")
            .replace(/^`([^`]+)`$/, "$1");
        if (!line || line.startsWith("```")) {
            return [];
        }

        const lines = splitSteps(line);
        const isStep = lines.some(({ step }) => step);
        if (this.started && !isStep && !startsStep.test(line) && !line.includes('"')) {
            return [];
        }
        this.started ||= isStep;
        return lines;
    }
}
