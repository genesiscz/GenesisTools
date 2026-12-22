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
export type ActionStep =
    | { op: "click"; target: ControlName }
    | { op: "type"; text: string; target: ControlName }
    | { op: "key"; key: string }
    | { op: "scroll"; direction: "up" | "down" | "left" | "right"; target?: ControlName }
    | { op: "point"; x: number; y: number };
export type ScriptStep =
    | ActionStep
    | { op: "expect"; text: string }
    | { op: "confirm"; question: string; step: ActionStep }
    | { op: "look" }
    | { op: "done" }
    | { op: "answer"; answer: string }
    | { op: "stop"; reason: string };
/** `step` is missing when the line is not in the language. Such a line holds the queue: nothing is guessed. */
export interface ScriptLine {
    line: string;
    step?: ScriptStep;
}

export const scriptGuide = `One step per line, and nothing else: no numbers, no comments, no code fence. Names and texts are JSON strings.
click "Name"            press the control with exactly this name
type "text" in "Name"   replace the text of a field
key "cmd+f"             press a key or a chord
scroll down in "Name"   up, down, left or right; without a name it scrolls the main area
expect "Text"           wait until this text is visible, when the next step needs the result of the last one
point 512 300           click a place in the picture, 0 to 999 from the top left; only for a thing without a name
look                    end the list here, because the next step depends on something you cannot know yet
done                    the goal is reached
answer "Text"           the answer to a question
stop "reason"           the goal cannot be reached, or you are not sure
Write #2 after a name for the second of several equal names, as in: click "Edit" #2`;

const literal = String.raw`("(?:[^"\\\r\n]|\\.)*")`;
const control = String.raw`${literal}(?:\s*#([1-9]\d?))?`;
const LINE_LIMIT = 6000;

function text(source: string) {
    return SafeJSON.parse(source, { strict: true }) as string;
}

function named(name: string, nth?: string): ControlName {
    return { name: text(name), ...(nth ? { nth: Number(nth) } : {}) };
}

const actions: Array<{ form: RegExp; read(match: string[]): ActionStep }> = [
    { form: new RegExp(`^click ${control}$`), read: ([, name, nth]) => ({ op: "click", target: named(name, nth) }) },
    {
        form: new RegExp(`^type ${literal} in ${control}$`),
        read: ([, value, name, nth]) => ({ op: "type", text: text(value), target: named(name, nth) }),
    },
    { form: new RegExp(`^key ${literal}$`), read: ([, key]) => ({ op: "key", key: text(key) }) },
    {
        form: new RegExp(`^scroll (up|down|left|right)(?: in ${control})?$`),
        read: ([, direction, name, nth]) => ({
            op: "scroll",
            direction: direction as "up" | "down" | "left" | "right",
            ...(name ? { target: named(name, nth) } : {}),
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

/** Turns streamed model text into lines. Bullets, numbers and code fences around a step are not part of it. */
export class ScriptReader {
    private rest = "";

    push(chunk: string): ScriptLine[] {
        const parts = (this.rest + chunk).split("\n");
        this.rest = parts.pop() ?? "";
        const lines = parts.flatMap((part) => this.read(part));
        if (this.rest.length > LINE_LIMIT) {
            lines.push({ line: `${this.rest.slice(0, 80)}…` });
            this.rest = "";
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
        const line = source
            .trim()
            .replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, "")
            .replace(/^`([^`]+)`$/, "$1");
        if (!line || line.startsWith("```")) {
            return [];
        }

        const step = readStep(line);
        return [step ? { line, step } : { line }];
    }
}
