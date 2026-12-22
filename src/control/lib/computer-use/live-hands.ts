import { abortableSleep } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import type { LiveBridge } from "./live-bridge";
import type { ConfirmAdapter } from "./live-confirm";
import type { Change, QueuePlan } from "./live-contract";
import { windowObserver } from "./live-drive";
import { assertPoint } from "./live-grounding";
import { type Control, findControl, type Page, readPage, showsText } from "./live-page";
import { foldText, riskyKey, secretText } from "./live-risk";
import type { ActionStep, ControlName, ScriptStep } from "./live-script";
import type { ComputerState, ComputerUse } from "./session";

export const PATIENCE = {
    /** A control that the last steps should have brought up. */
    findMs: 1500,
    /** The same, when nothing was sent since the planner read the window. */
    findStillMs: 300,
    expectMs: 4000,
    quietMs: 1500,
    takeoverMs: 120_000,
    confirmMs: 60_000,
    /** Presses that may be under way before the window is read again. */
    lag: 2,
};

/**
 * Why the hands put a step down. `hold`: what happened is known, so the planner may write new steps. `stop`: the run
 * ends. `reached`: the condition the caller named is true.
 */
export class Halt extends Error {
    constructor(
        readonly kind: "hold" | "stop" | "reached",
        message: string,
        /** The action that waits for a yes, when nobody could be asked. */
        readonly needs?: string
    ) {
        super(message);
    }
}

export interface HandsDriver {
    computer: ComputerUse;
    bridge: LiveBridge;
    budget: OperationBudget;
    confirm: ConfirmAdapter;
    /** A checked observation. Throws when the window shows a login or a modal. */
    observe(picture: boolean): Promise<ComputerState>;
    accept(state: ComputerState): ComputerState;
    satisfied(state: ComputerState): boolean;
    patience?: Partial<typeof PATIENCE>;
}
export interface StepReceipt {
    via?: "tap" | "act" | "check";
    effect: "none" | "not_started" | "dispatched" | "unknown";
    findMs?: number;
    sendMs?: number;
}
const STOPPED_BY_USER = "The user pressed Esc twice. Only the user starts the work again.";
type Sent = { ok: true } | { ok: false; reason: string; user?: true };
type Handled = ActionStep | Extract<ScriptStep, { op: "expect" | "confirm" }>;

const say = (text: string) => SafeJSON.stringify(text);
const numbered = ({ name, nth, count }: Control) => ({ name, ...(count > 1 ? { nth } : {}) });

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

function nameStep(step: ActionStep) {
    switch (step.op) {
        case "click":
            return `Click ${say(step.target.name)}`;
        case "type":
            return `Type ${say(step.text)} in ${say(step.target.name)}`;
        case "key":
            return `Press ${step.key}`;
        case "scroll":
            return `Scroll ${step.direction}`;
        case "point":
            return "Click a place in the picture";
    }
}

/**
 * Runs named steps in one window. A harmless press is checked on its own element and goes at once, and the window is
 * read again after two of them. A step that cannot be undone waits for all checks, for a yes, and for a full check of
 * the window. No step is sent twice unless the native side says that it never started.
 */
export class Hands {
    private current?: Page;
    /** What the planner read. Its numbers (#2) and its points mean something only against this page. */
    private seen?: Page;
    private sinceSeen = 0;
    private unchecked = 0;
    private dirty = false;
    private receipt: StepReceipt = { effect: "none" };
    /** The changes of this run, oldest first. */
    readonly changes: Change[] = [];
    private readonly patience: typeof PATIENCE;
    private readonly observer: ReturnType<typeof windowObserver>;

    constructor(
        private readonly plan: QueuePlan,
        private readonly driver: HandsDriver
    ) {
        this.patience = { ...PATIENCE, ...driver.patience };
        this.observer = windowObserver(driver.bridge, driver.budget);
    }

    get page(): Page {
        if (!this.current) {
            throw new Error("Observe the window first");
        }

        return this.current;
    }

    /** The planner is about to read the current page. */
    show() {
        this.seen = this.page;
        this.sinceSeen = 0;
    }

    async observe(picture = false) {
        return this.take(await this.driver.observe(picture));
    }

    /** Read again only when something was sent since the last look. */
    async settle() {
        return this.dirty ? this.observe() : this.page;
    }

    private take(state: ComputerState) {
        this.current = readPage(state);
        this.dirty = false;
        this.unchecked = 0;
        if (this.driver.satisfied(state)) {
            throw new Halt("reached", "The condition is true");
        }

        return this.current;
    }

    /** Throws a Halt when the step cannot go on. The receipt says what was sent, also after a throw. */
    async run(step: Handled, receipt: StepReceipt) {
        this.receipt = receipt;
        switch (step.op) {
            case "expect":
                receipt.via = "check";
                return this.expect(step.text);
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
                return this.type(step, question);
            case "key":
                return this.key(step, question);
            case "scroll":
                return this.scroll(step, question);
            case "point":
                return this.point(step, question);
        }
    }

    private async find(target: ControlName, fits: (control: Control) => boolean): Promise<Control> {
        const start = performance.now();
        if (this.unchecked >= this.patience.lag) {
            await this.observe();
        }
        const limit = this.sinceSeen === 0 ? this.patience.findStillMs : this.patience.findMs;
        let looked = false;
        for (;;) {
            const found = findControl(this.page, target, fits, this.seen);
            if ("control" in found) {
                this.receipt.findMs = performance.now() - start;
                return found.control;
            }
            if (this.dirty) {
                await this.observe();
                continue;
            }
            const left = start + limit - performance.now();
            if (found.missing && left > 0) {
                await this.observer.wake(Math.min(200, left));
                await this.observe();
                continue;
            }
            if (found.missing && !looked) {
                // The words may be there for the eye only.
                looked = true;
                await this.observe(true);
                continue;
            }

            this.receipt.findMs = performance.now() - start;
            throw new Halt("hold", found.problem);
        }
    }

    /** Find, send, and find again when the native side sent nothing. */
    private async deliver(find: () => Promise<Control | undefined>, send: (control?: Control) => Promise<Sent>) {
        for (let attempt = 1, counted = false; ; ) {
            const control = await find();
            if (!counted) {
                this.driver.budget.take("action");
                counted = true;
            }
            const start = performance.now();
            const sent = await send(control);
            this.receipt.sendMs = performance.now() - start;
            if (sent.ok) {
                this.receipt.effect = "dispatched";
                this.sinceSeen++;
                return;
            }
            this.receipt.effect = "not_started";
            if (sent.user) {
                await this.untilUserLeaves();
            } else if (attempt++ === 3) {
                throw new Halt("hold", `Nothing was sent: ${sent.reason}`);
            }
            await this.observe();
        }
    }

    private async tap(control: Control, value?: string): Promise<Sent & { value?: string }> {
        const { row } = control;
        const { bridge, budget } = this.driver;
        this.receipt.via = "tap";
        this.receipt.effect = "unknown";
        const result = await bridge.run({
            args: [
                "tap",
                String(row.index),
                "--role",
                row.role,
                ...(row.truncated?.includes("label") ? [] : ["--label", row.label]),
                ...(row.identifier ? ["--identifier", row.identifier] : []),
                ...(value === undefined ? [] : ["--value", value]),
            ],
            signal: budget.signal,
            timeoutMs: budget.remaining(),
        });
        if (result.ok) {
            this.dirty = true;
            this.unchecked++;
            return { ok: true, ...(typeof result.value === "string" ? { value: result.value } : {}) };
        }

        return this.refused(result.refusal, result.dispatchState, result.error);
    }

    /** One action through the full check: the window must be exactly as observed. */
    private async strict(run: (common: StrictCall) => ReturnType<ComputerUse["click"]>): Promise<Sent> {
        const { state } = await this.settle();
        const { budget } = this.driver;
        this.receipt.via = "act";
        this.receipt.effect = "unknown";
        const result = await run({
            app: state.app,
            window_id: state.window.id,
            signal: budget.signal,
            timeout_ms: budget.remaining(),
        });
        if (result.ok) {
            this.dirty = true;
            if (result.state) {
                this.receipt.effect = "dispatched";
                this.take(this.driver.accept(result.state));
            }

            return { ok: true };
        }

        return this.refused(
            result.refusal,
            result.action.effect === "not_started" ? "not_started" : "uncertain",
            result.error
        );
    }

    private async refused(refusal: unknown, dispatchState: unknown, error = "the app gave no reason"): Promise<Sent> {
        if (refusal === "user_stop") {
            throw new Halt("stop", STOPPED_BY_USER);
        }
        if (dispatchState === "not_started") {
            this.receipt.effect = "not_started";
            return { ok: false, reason: error, ...(refusal === "user_takeover" ? { user: true as const } : {}) };
        }
        this.dirty = true;
        if (refusal === "user_takeover") {
            await this.untilUserLeaves();
            await this.observe();
            throw new Halt("hold", "The user took over while this step was sent. It may have run, so look first.");
        }

        throw new Halt("stop", `Nobody knows if this step ran: ${error}`);
    }

    /** The clock stands still while the user works in the window. */
    private async untilUserLeaves() {
        const { bridge, budget } = this.driver;
        if (this.plan.takeover === "stop") {
            throw new Halt("stop", "The user took over.");
        }
        const wait = budget.hold();
        try {
            const end = performance.now() + this.patience.takeoverMs;
            for (;;) {
                const left = Math.floor(end - performance.now());
                if (left <= 0) {
                    throw new Halt("stop", "The user is still working in this window.");
                }
                const longest = Math.min(10_000, left);
                const result = await bridge.run({
                    args: ["quiet", String(this.patience.quietMs), String(longest)],
                    signal: budget.signal,
                    timeoutMs: longest + 2000,
                });
                if (result.stopped === true) {
                    throw new Halt("stop", STOPPED_BY_USER);
                }
                if (!result.ok) {
                    throw new Error(result.error ?? "Could not see if the user is done");
                }
                if (result.quiet === true) {
                    return;
                }
                await abortableSleep(1, budget.signal);
            }
        } finally {
            wait.release();
        }
    }

    /** A person says yes to the real control, not to the sentence the model wrote about it. */
    private async permission(action: string, control: Control | undefined, question?: string) {
        const { budget, confirm } = this.driver;
        const { app } = this.page.state;
        if (this.plan.confirm === "refuse") {
            throw new Halt("stop", `${action} needs a yes from the user.`, action);
        }
        const wait = budget.hold();
        try {
            const { answer, reason } = await confirm.ask({
                app,
                question: question?.slice(0, 300) || `${action}?`,
                steps: [{ label: action, bounds: control?.row.bounds }],
                timeoutMs: this.patience.confirmMs,
                signal: budget.signal,
            });
            if (answer !== "yes") {
                const why = {
                    user: `The user said no to: ${action}.`,
                    timeout: `Nobody answered in time: ${action}.`,
                    no_screen: `Nobody can be asked on this Mac now: ${action}.`,
                    cancelled: "The run was cancelled.",
                }[reason];
                throw new Halt("stop", why, reason === "user" ? undefined : action);
            }
        } finally {
            wait.release();
        }
    }

    /** All checks first, then the question, then one strict action on the same control. */
    private async final(
        action: string,
        find: () => Promise<Control | undefined>,
        send: (control?: Control) => Promise<Sent>,
        question?: string
    ) {
        await this.settle();
        const asked = await find();
        await this.permission(action, asked, question);
        const same = async () => {
            await this.observe(asked?.region !== undefined);
            const now = await find();
            if (
                now?.row.role !== asked?.row.role ||
                now?.row.label !== asked?.row.label ||
                now?.row.identifier !== asked?.row.identifier ||
                now?.count !== asked?.count
            ) {
                throw new Halt("hold", `${action}: the control changed while the user decided.`);
            }

            return now;
        };
        await this.deliver(same, send);
    }

    private async click(step: Extract<ActionStep, { op: "click" }>, question?: string) {
        const find = () => this.find(step.target, (control) => control.pressable);
        const { computer } = this.driver;
        const press = (control?: Control) =>
            this.strict((common) =>
                computer.click({
                    ...common,
                    background: true,
                    ...(control?.region ? { region_ref: control.region } : { element_ref: control?.row.ref }),
                })
            );
        const first = await find();
        const before = switchedOn(first);
        const change: Change =
            before === undefined
                ? { kind: "other", step: nameStep(step) }
                : { kind: "toggle", ...numbered(first), before };
        if (first.risky || question) {
            await this.final(nameStep(step), find, press, question);
            this.changes.push(change);
            return;
        }

        await this.deliver(find, async (control) => {
            if (!control || control.risky) {
                // The page changed under the name since the first look.
                throw new Halt("hold", `${nameStep(step)}: the control changed.`);
            }

            return control.region || this.plan.strict ? press(control) : this.tap(control);
        });
        this.changes.push(change);
    }

    private async type(step: Extract<ActionStep, { op: "type" }>, question?: string) {
        if (!this.plan.compose && !foldText(this.plan.goal).includes(foldText(step.text))) {
            throw new Halt("hold", `Only text from the goal may be typed, and ${say(step.text)} is not in it.`);
        }
        const find = async () => {
            const control = await this.find(step.target, (candidate) => candidate.editable);
            if (secretText(`${control.row.label} ${control.row.identifier ?? ""}`)) {
                throw new Halt("stop", `${say(control.name)} asks for a secret. The user types it.`, nameStep(step));
            }

            return control;
        };
        if (question) {
            await this.settle();
            await this.permission(nameStep(step), await find(), question);
        }
        const first = await find();
        if (first.row.value === step.text) {
            return;
        }
        let written: string | undefined;
        await this.deliver(find, async (control) => {
            if (!control) {
                throw new Halt("hold", `There is no field ${say(step.target.name)}.`);
            }
            if (this.plan.strict) {
                return this.strict((common) =>
                    this.driver.computer.set_value({ ...common, element_ref: control.row.ref, value: step.text })
                );
            }
            const sent = await this.tap(control, step.text);
            written = sent.value;
            return sent;
        });
        if (written === undefined) {
            await this.settle();
            written = String((await find()).row.value ?? "");
        }
        this.changes.push({
            kind: "text",
            ...numbered(first),
            before: String(first.row.value ?? ""),
            after: written,
        });
        if (written !== step.text && !(step.text.trim() && Number(written) === Number(step.text))) {
            throw new Halt("hold", `The field ${say(step.target.name)} now says ${say(written.slice(0, 200))}.`);
        }
    }

    private async key(step: Extract<ActionStep, { op: "key" }>, question?: string) {
        const { elements } = (await this.settle()).state;
        const focused = elements.find((row) => row.focused);
        const send = () =>
            this.strict((common) => this.driver.computer.press_key({ ...common, key: step.key, activate: false }));
        const nothing = async () => undefined;
        if (question || riskyKey(step.key, focused && `${focused.label} ${focused.identifier ?? ""}`)) {
            const place = focused?.label ? ` in ${say(focused.label.slice(0, 80))}` : "";
            await this.final(`${nameStep(step)}${place}`, nothing, send, question);
        } else {
            await this.deliver(nothing, send);
        }
        this.changes.push({ kind: "other", step: nameStep(step) });
    }

    private async scroll(step: Extract<ActionStep, { op: "scroll" }>, question?: string) {
        const area = ({ row }: Control) => (row.bounds ? row.bounds.width * row.bounds.height : 0);
        const find = async () => {
            if (step.target) {
                return this.find(step.target, (control) => control.scrollable);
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
                this.driver.computer.scroll({
                    ...common,
                    element_ref: control?.row.ref,
                    direction: step.direction,
                    seconds: 0,
                })
            );
        return question ? this.final(nameStep(step), find, send, question) : this.deliver(find, send);
    }

    /** A place means something only in the picture the planner saw. */
    private async point(step: Extract<ActionStep, { op: "point" }>, question?: string) {
        const { state } = this.page;
        const { screenshot } = state;
        if (!this.plan.allow_points) {
            throw new Halt("hold", "Points are turned off for this run. Use a name.");
        }
        if (!screenshot || this.seen !== this.page || this.sinceSeen > 0 || !(await this.observer.current())) {
            throw new Halt("hold", "The window is not the one in your picture any more.");
        }
        const [x, y] = [step.x / 1000, step.y / 1000];
        const covered = this.page.controls.find(({ row, risky }) => {
            const b = row.bounds;
            const px = state.window.x + x * state.window.width;
            const py = state.window.y + y * state.window.height;
            return risky && b && px >= b.x && px < b.x + b.width && py >= b.y && py < b.y + b.height;
        });
        if (covered) {
            throw new Halt("hold", `That place is ${say(covered.name)}. Click it by its name.`);
        }
        try {
            assertPoint(state, x, y);
        } catch (error) {
            throw new Halt("hold", error instanceof Error ? error.message : "That place cannot be clicked.");
        }
        if (question) {
            await this.permission(nameStep(step), undefined, question);
            if (!(await this.observer.current())) {
                throw new Halt("hold", "The window changed while the user decided.");
            }
        }
        this.driver.budget.take("action");
        const start = performance.now();
        const sent = await this.strict((common) =>
            this.driver.computer.click({
                ...common,
                x: x * screenshot.width,
                y: y * screenshot.height,
                coordinate_space: "image",
                background: true,
            })
        );
        this.receipt.sendMs = performance.now() - start;
        if (!sent.ok) {
            throw new Halt("hold", `Nothing was sent: ${sent.reason}`);
        }
        this.sinceSeen++;
        this.changes.push({ kind: "other", step: `${nameStep(step)} (${step.x} ${step.y})` });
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
                throw new Halt("hold", `${say(text)} did not appear.`);
            }
            await this.observer.wake(Math.min(250, limit - spent));
            // Late in the wait, read the words of the picture too: a canvas has no other text.
            await this.observe(spent > limit / 2);
        }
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
            await this.observer.wake(Math.min(250, left));
            await this.observe();
        }
    }
}
type StrictCall = { app: string; window_id: number; signal: AbortSignal; timeout_ms: number };
