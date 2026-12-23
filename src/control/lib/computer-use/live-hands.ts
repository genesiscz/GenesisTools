import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { Change } from "./live-contract";
import { frameFor } from "./live-drive";
import { assertPoint } from "./live-grounding";
import { type Control, findControl, type Page, showsText, type Wanted } from "./live-page";
import { samePlace } from "./live-place";
import { secretField } from "./live-privacy";
import { Halt, Reach, type Sent, type StepReceipt } from "./live-reach";
import { foldText, isTrash, plainWords, riskyKey, riskyText, secretText } from "./live-risk";
import type { ActionStep, ClickKind, ControlName, ScriptStep, Spot } from "./live-script";
import type { ComputerState, ComputerUse } from "./session";

export { Halt, type HandsDriver, LastWindowClosed, type StepReceipt } from "./live-reach";

type Step<Op extends ScriptStep["op"]> = Extract<ScriptStep, { op: Op }>;
/** The steps that the queue does not handle itself. */
type Handled = Exclude<ScriptStep, { op: "look" | "done" | "answer" | "stop" }>;
type ClickOptions = Parameters<ComputerUse["click"]>[0];

/** The longest text that a field takes and that a change can carry. */
const TEXT_LIMIT = 16_000;
export const CHANGED_SINCE = "The field was changed again after the drive.";
/** A window that repaints can refuse a place once or twice. */
const PLACE_TRIES = 3;
/** How long a page may take to draw after a scroll. A change of the window ends the wait. */
const PAGE_MS = 120;
const say = (text: string) => SafeJSON.stringify(text);
const numbered = ({ name, nth, count }: Control) => ({ name, ...(count > 1 ? { nth } : {}) });
/** A double click would press these twice. The planner cannot see the kind of a thing that a scroll brings up. */
const notSelected = new Set(["button", "checkbox", "switch"]);
const oneClick = new Set([...notSelected, "link"]);
const clicks: Record<ClickKind, { name: string; options: Partial<ClickOptions> }> = {
    double: { name: "Double", options: { click_count: 2 } },
    right: { name: "Right", options: { mouse_button: "right" } },
    cmd: { name: "Cmd", options: { modifiers: ["cmd"] } },
    shift: { name: "Shift", options: { modifiers: ["shift"] } },
};
const anything: Wanted = { fits: () => true, things: true };
const nothing = async () => undefined;

/** On or off, or nothing for a control that has no such state. */
export function switchedOn({ kind, row }: Control): boolean | undefined {
    if (kind !== "checkbox" && kind !== "switch") {
        return undefined;
    }
    if (row.value === "1" || row.value === 1 || row.value === true) {
        return true;
    }
    if (row.value === "0" || row.value === 0 || row.value === false) {
        return false;
    }

    return undefined;
}

function nameSpot(spot: ControlName | Spot) {
    return "name" in spot ? say(spot.name) : `the place ${spot.x} ${spot.y}`;
}

function nameStep(step: ActionStep): string {
    switch (step.op) {
        case "click":
            return `${step.how ? `${clicks[step.how].name} click` : "Click"} ${say(step.target.name)}`;
        case "type":
            return `Type ${say(step.text)} in ${say(step.target.name)}`;
        case "paste":
            return `Paste the kept text in ${say(step.target.name)}`;
        case "key":
            return `Press ${step.key}`;
        case "scroll":
            return `Scroll ${step.direction}`;
        case "point":
            return "Click a place in the picture";
        case "menu":
            return `Choose ${say(step.path.join(" > "))} in the menu`;
        case "drag":
            return `Drag ${nameSpot(step.from)} to ${nameSpot(step.to)}`;
    }
}

/** The step in words for a person who does it by hand. */
export function tellStep(step: Handled): string {
    switch (step.op) {
        case "expect":
            return `Check that ${say(step.text)} is there`;
        case "when":
            return `Wait for ${say(step.text)}, then click ${say(step.target.name)}`;
        case "copy":
            return `Copy the text of ${say(step.target.name)}`;
        case "show":
            return `Look at ${say(step.target.name)}`;
        case "window":
            return `Go to the window ${say(step.title)}`;
        case "open":
            return `Open ${step.app}`;
        case "confirm":
            return nameStep(step.step);
        default:
            return nameStep(step);
    }
}

function middle({ bounds: b }: Control["row"]) {
    return b && { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** Runs named steps, one after the other. `Reach` finds the controls and guards every input. */
export class Hands extends Reach {
    /** The changes of this run, oldest first. */
    readonly changes: Change[] = [];
    /** What `show` pointed at. */
    readonly shown: Array<{ name: string; bounds?: Control["row"]["bounds"] }> = [];
    /** The text that `copy` keeps. It never goes to the clipboard or to the planner. */
    private keeping?: { name: string; text: string };
    private home?: { pid: number; window: number };
    /** A step from memory or an undo presses its switch only when it is as it was then. */
    private expectedSwitch?: boolean;
    /** An undo writes a field only while it holds this text. */
    private expectedText?: string;
    /** The switches this run pressed, and in which list. */
    private readonly switched = new Map<string, number>();
    private list = 0;

    /** The planner starts to write another list. After new words of the user a switch may go back. */
    nextList({ newWords = false } = {}) {
        this.list++;
        if (newWords) {
            this.switched.clear();
        }
    }

    get kept() {
        return this.keeping && { name: this.keeping.name, length: this.keeping.text.length };
    }

    /**
     * A control that the goal names, that came up after the planner read the window, and that no step used. A name of
     * one word does not count: "Open" is too often only a word of the goal.
     */
    overlooked(): Control | undefined {
        const said = plainWords(this.plan.goal);
        const read = new Set(this.seen?.controls.map(({ name }) => name));
        return this.page.controls.find(({ name, pressable, editable }) => {
            const words = plainWords(name);
            const isNew = (pressable || editable) && !read.has(name) && !this.used.has(name);
            return isNew && words.trim().includes(" ") && said.includes(words);
        });
    }

    /** Throws a Halt when the step cannot go on. The receipt says what was sent, also after a throw. */
    async run(step: Handled, receipt: StepReceipt, expected: { was?: boolean; text?: string } = {}) {
        this.receipt = receipt;
        this.prepaid = false;
        this.expectedSwitch = expected.was;
        this.expectedText = expected.text;
        this.home ??= { pid: this.page.state.pid, window: this.page.state.window.id };
        switch (step.op) {
            case "expect":
                receipt.via = "check";
                return this.expect(step.text);
            case "when":
                return this.when(step);
            case "copy":
                return this.copy(step);
            case "show":
                return this.pointOut(step);
            case "window":
                return this.window(step.title);
            case "open":
                return this.open(step.app);
            case "confirm":
                return this.act(step.step, step.question);
            default:
                return this.act(step);
        }
    }

    private act(step: ActionStep, question?: string) {
        switch (step.op) {
            case "click":
                return this.click(step, question);
            case "type":
                if (!this.plan.compose && !foldText(this.plan.goal).includes(foldText(step.text))) {
                    throw new Halt("hold", `Only text from the goal may be typed, and ${say(step.text)} is not in it.`);
                }

                return this.fill(step, step.text, question);
            case "paste":
                if (!this.keeping) {
                    throw new Halt("hold", "No text is kept. Write copy first.");
                }

                return this.fill(step, this.keeping.text, question);
            case "key":
                return this.key(step, question);
            case "scroll":
                return this.scroll(step, question);
            case "point":
                return this.point(step, question);
            case "menu":
                return this.menu(step, question);
            case "drag":
                return this.drag(step, question);
        }
    }

    /** A change of another window is named with its place, because undo works only in the first one. */
    private changed(change: Change) {
        const { state } = this.page;
        const elsewhere = this.home && (this.home.pid !== state.pid || this.home.window !== state.window.id);
        this.changes.push(
            elsewhere && change.kind !== "other"
                ? { ...change, where: `${say(state.window.title.slice(0, 200))} of ${state.appName ?? state.app}` }
                : change
        );
    }

    /** Input that went out is recorded also when the condition of the caller ends the run inside its step. */
    private async recorded(act: () => Promise<unknown>, change: () => Change) {
        try {
            await act();
        } catch (error) {
            if (error instanceof Halt && error.kind === "reached" && this.receipt.effect === "dispatched") {
                this.changed(change());
            }
            throw error;
        }
        this.changed(change());
    }

    private async click(step: Step<"click">, question?: string) {
        const { how } = step;
        // A right click only opens a menu. The choice in it is the step that counts.
        const harmful = (control: Control) => control.risky && how !== "right";
        // An open menu answers a press only when it closes, and the full action knows that.
        const isChecked = (control: Control) =>
            how !== undefined ||
            control.region !== undefined ||
            !control.pressable ||
            control.kind === "menu" ||
            this.plan.strict;
        const find = async () => {
            const control = await this.find(
                step.target,
                { fits: (candidate) => how !== undefined || candidate.pressable || candidate.editable, things: true },
                isChecked
            );
            if ((how === "cmd" || how === "shift") && notSelected.has(control.kind)) {
                throw new Halt("hold", `${say(control.name)} is a ${control.kind}, and it takes only a plain click.`);
            }

            return control;
        };
        const press = (control?: Control) =>
            this.strict((common) =>
                this.computer.click({
                    ...common,
                    background: true,
                    ...(how && !(how === "double" && oneClick.has(control?.kind ?? "")) ? clicks[how].options : {}),
                    ...(control?.region ? { region_ref: control.region } : { element_ref: control?.row.ref }),
                })
            );
        const first = await find();
        const before = how ? undefined : switchedOn(first);
        if (this.expectedSwitch !== undefined && this.expectedSwitch !== before) {
            throw new Halt("hold", `${say(first.name)} is ${before ? "on" : "off"} already.`);
        }
        const key = `${this.page.state.window.id} ${first.nth} ${first.name}`;
        const list = this.switched.get(key);
        if (before !== undefined && list !== undefined && list !== this.list) {
            // A planner that means it writes the same step again, and then it runs.
            this.switched.delete(key);
            throw new Halt(
                "hold",
                `${say(first.name)} is ${before ? "on" : "off"} now, because this run pressed it. One more press puts it back.`
            );
        }
        this.receipt.was = before;
        const change: Change =
            before === undefined
                ? { kind: "other", step: nameStep(step) }
                : { kind: "toggle", ...numbered(first), before };
        const send = async (control?: Control) => {
            if (!control || harmful(control)) {
                // The page changed under the name since the first look.
                throw new Halt("hold", `${nameStep(step)}: the control changed.`);
            }
            return isChecked(control) ? press(control) : this.tap(control);
        };
        await this.recorded(
            () =>
                harmful(first) || question
                    ? this.final(nameStep(step), find, press, question)
                    : this.deliver(find, send),
            () => change
        );
        if (before !== undefined) {
            this.switched.set(key, this.list);
        }
    }

    /** The whole value of a control. An observation cuts a long one. */
    whole({ row }: Control): string | undefined {
        if (!row.truncated?.includes("value")) {
            return String(row.value ?? "");
        }
        const [full] = this.computer.get_elements({
            app: this.page.state.app,
            offset: row.index,
            limit: 1,
            text_limit: TEXT_LIMIT,
        }).elements;
        return full?.ref === row.ref && !full.truncated?.includes("value") ? String(full.value ?? "") : undefined;
    }

    private async fill(step: Step<"type" | "paste">, text: string, question?: string) {
        const find = async () => {
            const control = await this.find(
                step.target,
                { fits: (candidate) => candidate.editable },
                () => this.plan.strict
            );
            if (secretText(`${control.row.label} ${control.row.identifier ?? ""}`)) {
                throw new Halt("stop", `${say(control.name)} asks for a secret. The user types it.`, nameStep(step));
            }

            return control;
        };
        let shown = find;
        if (question) {
            await this.settle();
            const asked = await find();
            const { state } = this.page;
            await this.permission(nameStep(step), asked, question);
            shown = this.approved(nameStep(step), asked, find, state);
        }
        const first = await shown();
        const before = this.whole(first);
        if (before === text) {
            return;
        }
        let written: string | undefined;
        const write = async (found?: Control) => {
            let control = found;
            if (control && this.expectedText !== undefined) {
                // Read again right before the write: text typed since the last look belongs to that person.
                await this.observe();
                control = await find();
                if (this.whole(control) !== this.expectedText) {
                    throw new Halt("hold", CHANGED_SINCE);
                }
            }
            if (!control) {
                throw new Halt("hold", `There is no field ${say(step.target.name)}.`);
            }
            if (this.plan.strict) {
                return this.strict((common) =>
                    this.computer.set_value({ ...common, element_ref: control.row.ref, value: text })
                );
            }
            const sent = await this.tap(control, text);
            written = sent.ok ? sent.value : undefined;
            return sent;
        };
        await this.recorded(
            async () => {
                await this.deliver(shown, write);
                if (written === undefined) {
                    await this.settle();
                    written = this.whole(await find()) ?? "";
                }
            },
            () => {
                // The run can end before the field was read again. The page it ended on has the new value.
                const found = findControl(this.page, step.target, { fits: (control) => control.editable }, this.seen);
                written ??= ("control" in found ? this.whole(found.control) : undefined) ?? text;
                return before === undefined || written.length > TEXT_LIMIT
                    ? // Half of the old text is worse than none, so this one is not offered to undo.
                      { kind: "other", step: nameStep(step).slice(0, 1000) }
                    : { kind: "text", ...numbered(first), before, after: written };
            }
        );
        if (written !== undefined && written !== text && !(text.trim() && Number(written) === Number(text))) {
            throw new Halt("hold", `The field ${say(step.target.name)} now says ${say(written.slice(0, 200))}.`);
        }
    }

    private async key(step: Step<"key">, question?: string) {
        const { state } = await this.settle();
        const focused = state.elements.find((row) => row.focused);
        const send = () =>
            this.strict((common) => this.computer.press_key({ ...common, key: step.key, activate: false }));
        // The key goes where the focus is. The question and the risk check are about this focus only.
        const same = this.still(nameStep(step), state);
        const isAsked = question || riskyKey(step.key, focused && `${focused.label} ${focused.identifier ?? ""}`);
        const place = focused?.label ? ` in ${say(focused.label.slice(0, 80))}` : "";
        await this.recorded(
            () => (isAsked ? this.final(`${nameStep(step)}${place}`, same, send, question) : this.deliver(same, send)),
            () => ({ kind: "other", step: nameStep(step) })
        );
    }

    private async scroll(step: Step<"scroll">, question?: string) {
        const area = ({ row }: Control) => (row.bounds ? row.bounds.width * row.bounds.height : 0);
        const find = async () => {
            if (step.target) {
                return this.find(step.target, { fits: (control) => control.scrollable }, () => true);
            }
            const [largest] = (await this.settle()).controls
                .filter((control) => control.scrollable)
                .sort((a, b) => area(b) - area(a));
            if (!largest) {
                throw new Halt("hold", "This window has no area that scrolls.");
            }

            return largest;
        };
        const send = (control?: Control) =>
            this.strict((common) =>
                this.computer.scroll({
                    ...common,
                    element_ref: control?.row.ref,
                    direction: step.direction,
                    seconds: 0,
                })
            );
        if (step.until === undefined) {
            return question ? this.final(nameStep(step), find, send, question) : this.deliver(find, send);
        }
        // One yes covers the step: it is asked before the first scroll.
        let unasked = question;
        // Words that the planner had to look for in a picture are looked for in pictures here too.
        const picture = this.seen?.state.visual !== undefined;
        const words = ({ text, controls, state }: Page) =>
            [
                ...text,
                ...controls.map(({ name }) => name),
                ...(state.visual?.regions ?? []).map(({ text }) => text),
            ].join("\n");
        await this.settle();
        for (let page = 0; !showsText(this.page, step.until); page++) {
            const before = words(this.page);
            if (page === this.patience.pages) {
                throw new Halt("hold", `${say(step.until)} did not come up in ${page} pages.`);
            }
            if (unasked) {
                await this.final(nameStep(step), find, send, unasked);
                unasked = undefined;
            } else {
                await this.deliver(find, send);
            }
            await this.pause(PAGE_MS);
            await this.observe(picture);
            if (words(this.page) === before) {
                throw new Halt("hold", `This is the end, and ${say(step.until)} did not come up.`);
            }
        }
    }

    /** A place means something only in the picture the planner saw. Returns it on the screen and in the picture. */
    private async spot({ x: thousandthX, y: thousandthY }: Spot) {
        if (!this.plan.allow_points) {
            throw new Halt("hold", "Points are turned off for this run. Use a name.");
        }
        const [x, y] = [thousandthX / 1000, thousandthY / 1000];
        const { state, screenshot } = await this.unmoved(x, y);
        const { window } = state;
        const screen = { x: window.x + x * window.width, y: window.y + y * window.height };
        const covered = this.page.controls.find(({ row: { bounds: b }, risky }) => {
            return (
                risky &&
                b &&
                screen.x >= b.x &&
                screen.x < b.x + b.width &&
                screen.y >= b.y &&
                screen.y < b.y + b.height
            );
        });
        if (covered) {
            throw new Halt("hold", `That place is ${say(covered.name)}. Click it by its name.`);
        }
        try {
            assertPoint(state, x, y);
        } catch (error) {
            throw new Halt("hold", error instanceof Error ? error.message : "That place cannot be clicked.");
        }

        return { screen, image: { x: x * screenshot.width, y: y * screenshot.height } };
    }

    /** The window now, when this place looks as it did in the picture that the planner saw. */
    private async unmoved(x: number, y: number) {
        const { seen, seenFrame } = this;
        const before = seen?.state.screenshot;
        if (!before || !seenFrame) {
            throw new Halt("hold", "A place needs a picture. Write look first.");
        }
        await this.settle();
        if (!this.page.state.screenshot || !(await this.observer.current())) {
            await this.observe(true);
        }
        const { page } = this;
        const { state } = page;
        const { screenshot } = state;
        if (!screenshot || state.window.id !== seen.state.window.id) {
            throw new Halt("hold", "The window is not the one in your picture any more.");
        }
        if (page !== seen) {
            const frame = this.frames.get(page) ?? (await frameFor(state, this.computer));
            this.frames.set(page, frame);
            const scale = (image: { width: number }, { window }: ComputerState) => image.width / window.width;
            const same = await samePlace(
                { ...before, bytes: seenFrame.bytes, scale: scale(before, seen.state) },
                { ...screenshot, bytes: frame.bytes, scale: scale(screenshot, state) },
                { x, y }
            );
            if (!same) {
                throw new Halt("hold", "That place does not look as in your picture any more.");
            }
        }
        return { state, screenshot };
    }

    private async point(step: Step<"point">, question?: string) {
        await this.spot(step);
        if (question) {
            await this.permission(nameStep(step), undefined, question);
            if (!(await this.observer.current())) {
                throw new Halt("hold", "The window changed while the user decided.");
            }
        }
        const send = async () => {
            const { image } = await this.spot(step);
            return this.strict((common) =>
                this.computer.click({ ...common, ...image, coordinate_space: "image", background: true })
            );
        };
        await this.recorded(
            () => this.once(send),
            () => ({ kind: "other", step: `${nameStep(step)} (${step.x} ${step.y})` })
        );
    }

    /** Input by place. `send` checks the place each time, and it runs again only when nothing was sent. */
    private async once(send: () => Promise<Sent>) {
        this.driver.budget.take("action");
        const start = performance.now();
        for (let left = PLACE_TRIES; ; ) {
            const sent = await send();
            this.receipt.sendMs = performance.now() - start;
            if (sent.ok) {
                break;
            }
            if (sent.user) {
                await this.untilUserLeaves();
            } else if (--left === 0) {
                throw new Halt("hold", `Nothing was sent: ${sent.reason}`);
            }
            // The next try works with the window as it is now.
            await this.observe();
        }
        this.sinceSeen++;
    }

    private async menuItem(path: string[]) {
        const start = performance.now();
        for (;;) {
            const reply = await this.call(["menu", "--path", SafeJSON.stringify(path)]);
            const { data } = z.object({ path: z.array(z.string()).min(1), enabled: z.boolean() }).safeParse(reply);
            if (reply.ok && data?.enabled) {
                this.receipt.findMs = performance.now() - start;
                return data.path;
            }
            const choices = z.array(z.string()).safeParse(reply.choices).data ?? [];
            const problem = data
                ? `${say(data.path.join(" > "))} is off now.`
                : `In the menus: ${reply.error ?? "nothing found"}.${choices.length ? ` There is: ${choices.map(say).join(", ")}.` : ""}`;
            if (performance.now() - start >= this.findLimit) {
                throw new Halt("hold", problem);
            }
            await this.pause(150);
        }
    }

    private async menu(step: Step<"menu">, question?: string) {
        await this.keepUp();
        const titles = await this.menuItem(step.path);
        const named = nameStep({ op: "menu", path: titles });
        const { state } = await this.settle();
        const send = () => this.direct("menu", ["menu", "--path", SafeJSON.stringify(titles), "--press", "true"]);
        await this.recorded(
            () =>
                question || titles.some(riskyText)
                    ? this.final(named, this.still(named, state), send, question)
                    : this.deliver(nothing, send),
            () => ({ kind: "other", step: named })
        );
    }

    private async drag(step: Step<"drag">, question?: string) {
        const end = async (spot: ControlName | Spot) => {
            if (!("name" in spot)) {
                return { ...(await this.spot(spot)).screen, risky: false, control: undefined };
            }
            const control = await this.find(spot, anything);
            const place = middle(control.row);
            if (!place) {
                throw new Halt("hold", `${say(control.name)} has no place on the screen.`);
            }

            return { ...place, risky: control.risky || isTrash(control.name), control };
        };
        await this.settle();
        // A place in the picture comes first: it can read a window that repaints, and a name is then found in that look.
        const isToFirst = "name" in step.from && !("name" in step.to);
        /** Both ends in one look at the window. While one is searched for, the other can move or be replaced. */
        const ends = async () => {
            for (let tries = 0; tries < PLACE_TRIES; tries++) {
                const first = await end(isToFirst ? step.to : step.from);
                const { page } = this;
                const second = await end(isToFirst ? step.from : step.to);
                if (this.page === page || !(first.control || second.control)) {
                    return isToFirst ? { from: second, to: first } : { from: first, to: second };
                }
            }

            throw new Halt(
                "hold",
                `${nameStep(step)}: the window changed each time while the two ends were looked up.`
            );
        };
        const asked = await ends();
        const isAsked = Boolean(question) || asked.to.risky;
        const { state } = this.page;
        if (isAsked) {
            await this.permission(nameStep(step), undefined, question);
            // Both ends are found again below, and a place in the picture is refused when the window changed.
            await this.observe(Boolean(asked.from.control?.region || asked.to.control?.region));
        }
        const send = async () => {
            const { from, to } = await ends();
            if (isAsked) {
                // The yes was for these two controls and this selection, so a replacement gets nothing.
                this.asShown(nameStep(step), asked.from.control, from.control);
                this.asShown(nameStep(step), asked.to.control, to.control);
                await this.still(nameStep(step), state)();
            }
            if (to.risky && !isAsked) {
                // The page changed under the name since the first look.
                throw new Halt("hold", `${nameStep(step)}: the control changed.`);
            }
            return this.strict((common) =>
                this.computer.drag({
                    ...common,
                    from_x: from.x,
                    from_y: from.y,
                    to_x: to.x,
                    to_y: to.y,
                    coordinate_space: "screen",
                    background: true,
                })
            );
        };
        await this.recorded(
            () => this.once(send),
            () => ({ kind: "other", step: nameStep(step) })
        );
    }

    private async expect(text: string) {
        const start = performance.now();
        // One missing word must leave time for another plan.
        const limit = Math.min(this.patience.expectMs, this.driver.budget.remaining() / 2);
        await this.settle();
        for (;;) {
            if (showsText(this.page, text)) {
                return;
            }
            const spent = performance.now() - start;
            if (spent >= limit) {
                const isGiven = foldText(this.plan.goal).includes(foldText(text));
                throw new Halt(
                    "hold",
                    `${say(text)} did not appear.${isGiven ? "" : " The goal does not name this text, so the steps before it may be right. Write done when nothing else is left."}`
                );
            }
            await this.pause(Math.min(250, limit - spent));
            // Late in the wait, read the words of the picture too: a canvas has no other text.
            await this.observe(spent > limit / 2);
        }
    }

    /**
     * The native side watches for the text and presses at once. Text and control are both chosen before the event, so
     * it watches only for a control that is there and needs no yes, and it presses only one of that kind.
     */
    private async when({ text, target }: Step<"when">) {
        const needsYes = () =>
            new Halt(
                "hold",
                `${say(target.name)} needs a yes from the user, so it cannot be pressed at once. Write expect, and then click.`
            );
        if (riskyText(target.name)) {
            throw needsYes();
        }
        if (target.nth) {
            throw new Halt("hold", "when needs a name that only one control has. A number is not possible there.");
        }
        await this.settle();
        const { budget } = this.driver;
        const { receipt } = this;
        const end = performance.now() + Math.min(this.patience.whenMs, budget.remaining() - 500);
        receipt.via = "react";
        let taken = false;
        for (;;) {
            this.driver.attend?.();
            const left = Math.floor(end - performance.now());
            if (left <= 0) {
                receipt.effect = "none";
                throw new Halt("hold", `${say(text)} did not appear, or ${say(target.name)} did not.`);
            }
            const found = findControl(this.page, target, { fits: (control) => control.pressable }, this.seen);
            if (!("control" in found) && !found.missing) {
                throw new Halt("hold", found.problem);
            }
            const control = "control" in found ? found.control : undefined;
            if (control?.risky) {
                throw needsYes();
            }
            if (control && !control.region) {
                if (!taken) {
                    budget.take("action");
                    taken = true;
                }
                receipt.effect = "unknown";
                const slice = Math.min(1000, left);
                const { role, identifier, index } = control.row;
                const reply = await this.call(
                    [
                        "react",
                        String(slice),
                        "--when",
                        text,
                        "--label",
                        target.name,
                        "--role",
                        role,
                        ...(identifier ? ["--identifier", identifier] : []),
                        // A control that takes its place meanwhile is read and checked again below.
                        "--element",
                        String(index),
                    ],
                    slice + 4000
                );
                if (!reply.ok) {
                    const { user, reason } = await this.refused(reply.refusal, reply.dispatchState, reply.error);
                    if (!user) {
                        throw new Halt("hold", `Nothing was sent: ${reason}`);
                    }
                    await this.untilUserLeaves();
                    await this.observe();
                    continue;
                }
                if (reply.fired === true) {
                    this.sent(reply.opened === "dialog");
                    this.sinceSeen++;
                    receipt.reactMs = typeof reply.reactMs === "number" ? reply.reactMs : undefined;
                    this.used.add(target.name);
                    this.changed({ kind: "other", step: `Click ${say(target.name)}` });
                    return;
                }
                receipt.effect = "none";
            } else {
                await this.pause(Math.min(250, left));
            }
            // The native side watches one window. The text can also be the one that a new window brings.
            const { page } = this;
            await this.observe();
            const { window } = this.page.state;
            const isNew = window.id !== page.state.window.id;
            if (isNew && (foldText(window.title).includes(foldText(text)) || showsText(this.page, text))) {
                this.prepaid = taken;
                return this.click({ op: "click", target });
            }
        }
    }

    private async copy({ target }: Step<"copy">) {
        await this.settle();
        const control = await this.find(target, anything);
        if (secretField(control.row)) {
            throw new Halt("hold", `${say(control.name)} holds a secret. Only the user copies it.`);
        }
        const value = this.whole(control);
        if (value === undefined) {
            throw new Halt("hold", `The text of ${say(control.name)} is too long to keep.`);
        }
        const text = value || (control.editable ? "" : control.row.label);
        if (!text.trim()) {
            throw new Halt("hold", `${say(control.name)} is empty.`);
        }
        this.keeping = { name: control.name, text };
    }

    /** The user presses it. The hands only point. */
    private async pointOut({ target }: Step<"show">) {
        const control = await this.find(target, anything);
        if (!control.region) {
            const reply = await this.call(["show", String(control.row.index)]);
            if (!reply.ok) {
                throw new Halt("hold", `${say(control.name)} cannot be shown: ${reply.error ?? "no reason"}`);
            }
        }
        this.shown.push({ name: control.name, bounds: control.row.bounds });
    }

    private async window(title: string) {
        const wanted = foldText(title);
        await this.settle();
        // The planner knows that a window comes, so it gets more time than a name that may be wrong.
        const limit =
            performance.now() +
            (this.sinceSeen === 0
                ? this.patience.findStillMs
                : Math.min(this.patience.expectMs, this.driver.budget.remaining() / 2));
        for (;;) {
            const here = this.page.state.window.id;
            const windows = (this.page.state.windows ?? []).filter((window) => !window.secondary);
            const same = windows.filter((window) => foldText(window.title) === wanted);
            const alike = same.length ? same : windows.filter((window) => foldText(window.title).includes(wanted));
            const others = alike.filter((window) => window.windowId !== here);
            const isHere = others.length < alike.length;
            const late = performance.now() >= limit;
            // "Reports" is open while "Report" comes, so a title that is only alike counts here at the end of the wait.
            if (isHere && (same.length || late)) {
                return;
            }
            if (others.length > 1) {
                throw new Halt("hold", `${others.length} windows are named ${say(title)}.`);
            }
            if (others.length === 1) {
                this.turnTo(others[0].windowId);
                await this.settle();
                return;
            }
            if (late) {
                const titles = windows.flatMap((window) => (window.title ? [say(window.title)] : []));
                throw new Halt("hold", `There is no window ${say(title)}. There is: ${titles.join(", ") || "one"}.`);
            }
            await this.pause(150);
            await this.observe();
        }
    }

    private async open(app: string) {
        await this.settle();
        const problem = this.driver.enter
            ? await this.driver.enter(app)
            : "This run works in one app. The caller names the others.";
        if (problem) {
            throw new Halt("hold", problem);
        }
        this.moved(true);
        await this.settle();
    }

    /**
     * Waits for the proof of the caller. A condition throws `reached` out of an observation, and `prove` throws it
     * for a check outside the window.
     */
    async untilSatisfied(prove: () => Promise<void>) {
        const end = performance.now() + Math.min(this.patience.expectMs, this.driver.budget.remaining() / 2);
        await this.observe();
        for (;;) {
            await prove();
            const left = end - performance.now();
            if (left <= 0) {
                return;
            }
            await this.pause(Math.min(250, left));
            await this.observe();
        }
    }
}
