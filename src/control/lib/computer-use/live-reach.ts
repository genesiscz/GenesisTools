import { abortableSleep } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import type { OperationBudget } from "@genesiscz/utils/operation-budget";
import type { ObservedWindow } from "../decision/observation";
import { type LiveBridge, UNSTABLE_OBSERVATION, windowGone } from "./live-bridge";
import type { ConfirmAdapter } from "./live-confirm";
import type { Drive, DriveHooks } from "./live-contract";
import { windowObserver } from "./live-drive";
import { type Control, findControl, type Page, readPage, type Wanted } from "./live-page";
import { foldText } from "./live-risk";
import type { ControlName } from "./live-script";
import type { VisionFrame } from "./live-vision";
import type { ComputerState, ComputerUse } from "./session";

export const PATIENCE = {
    /** A control that the last steps should have brought up. */
    findMs: 1500,
    /** The same, when nothing was sent since the planner read the window. */
    findStillMs: 300,
    expectMs: 4000,
    /** `when` waits for something that comes later, so it may take as long as the run allows. */
    whenMs: 60_000,
    /** A window that comes up this long after a step still belongs to it. */
    openMs: 5000,
    /** `scroll until` ends after this many pages. */
    pages: 40,
    /** Between the moment an app names a new window and the moment it is on the screen. */
    appearMs: 1000,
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

/** The app has no window left. After the last step that can be what the goal asked for. */
export class LastWindowClosed extends Halt {
    constructor() {
        super("stop", "The window closed, and the app has no other one.");
    }
}

/** One app the hands can work in. */
export interface Place {
    computer: ComputerUse;
    bridge: LiveBridge;
}
export interface HandsDriver extends Pick<DriveHooks, "onProgress"> {
    budget: OperationBudget;
    confirm: ConfirmAdapter;
    /** Where the hands work now. */
    place(): Place;
    /** A checked observation of that place. Throws when it asks for a login. */
    observe(picture: boolean): Promise<ComputerState>;
    accept(state: ComputerState): ComputerState;
    satisfied(state: ComputerState): boolean;
    /** The next observation reads this window of the same app. */
    goTo(windowId: number): void;
    /** Goes to another app. Returns the reason when that is not allowed. */
    enter?(app: string): Promise<string | undefined>;
    /** A step is about to use this control, and the page has a picture. For a guide. */
    onTarget?(control: Control, page: Page): Promise<void>;
    /** Throws when the user has new words. The hands ask while they wait. */
    attend?(): void;
    patience?: Partial<typeof PATIENCE>;
}
export interface StepReceipt {
    via?: "tap" | "act" | "menu" | "react" | "check";
    effect: "none" | "not_started" | "dispatched" | "unknown";
    findMs?: number;
    sendMs?: number;
    /** How the switch was right before this step pressed it. */
    was?: boolean;
    /** Time between the text that `when` waited for and the end of the press. */
    reactMs?: number;
}
export type Sent = { ok: true; value?: string } | { ok: false; reason: string; user?: true };
type StrictCall = { app: string; window_id: number; signal: AbortSignal; timeout_ms: number };

const STOPPED_BY_USER = "The user pressed Esc twice. Only the user starts the work again.";

/** What a key, a menu item or a yes acts on: the window, the focus and the selection. */
const actsOn = ({ window, elements }: ComputerState) =>
    SafeJSON.stringify([
        window.id,
        ...elements
            .filter((row) => row.focused || row.selected)
            .map((row) => [row.role, row.label, row.identifier, row.focused, row.selected]),
    ]);

/** Smaller than this is a hint or a badge, not a window to work in. */
const ROOM = { width: 120, height: 60 };

/** Which windows of each app the hands have seen, and where they came from. */
class WindowTrail {
    private readonly apps = new Map<number, { known: Set<number>; trail: number[] }>();

    /** A window to go to: a dialog that blocks the others, or one that the last step opened. */
    next({ pid, window, windows = [] }: ComputerState, sent: boolean): number | undefined {
        const before = this.apps.get(pid);
        const app = before ?? { known: new Set<number>(), trail: [] };
        this.apps.set(pid, app);
        const fresh = windows.filter(({ windowId }) => windowId !== window.id && !app.known.has(windowId));
        for (const { windowId } of [...windows, { windowId: window.id }]) {
            app.known.add(windowId);
        }
        app.trail = [...app.trail.filter((id) => id !== window.id), window.id];
        const dialog = fresh.find((candidate) => candidate.modal);
        if (dialog || !before || !sent) {
            return dialog?.windowId;
        }

        return fresh.find(({ secondary, width, height }) => !secondary && width >= ROOM.width && height >= ROOM.height)
            ?.windowId;
    }

    /** After a window closed: the one before it, else the first one of the app. */
    back(pid: number | undefined, windows: ObservedWindow[], closed: Set<number>) {
        const open = windows.filter(({ windowId }) => !closed.has(windowId));
        const trail = pid === undefined ? [] : (this.apps.get(pid)?.trail ?? []);
        return (
            trail.findLast((id) => open.some(({ windowId }) => windowId === id)) ??
            open.find(({ secondary }) => !secondary)?.windowId
        );
    }
}

/**
 * Finding a named control and sending one input to it. A harmless press is checked on its own element and goes at
 * once, and the window is read again after two of them. A step that cannot be undone waits for all checks, for a
 * yes, and for a full check of the window. No input is sent twice unless the native side says that it never started.
 */
export class Reach {
    private current?: Page;
    /** The window that the next observation reads. */
    private aim?: number;
    /** What the planner read. Its numbers (#2) and its points mean something only against this page. */
    protected seen?: Page;
    protected seenFrame?: VisionFrame;
    protected readonly frames = new WeakMap<Page, VisionFrame>();
    protected sinceSeen = 0;
    /** Names of the controls that a step used. */
    protected readonly used = new Set<string>();
    private unchecked = 0;
    private dirty = false;
    /** The action of the next `deliver` is taken from the budget already. */
    protected prepaid = false;
    private sentAt = Number.NEGATIVE_INFINITY;
    /** The step that has its picture for `onTarget`. */
    private pictured?: StepReceipt;
    protected receipt: StepReceipt = { effect: "none" };
    protected readonly patience: typeof PATIENCE;
    private readonly observers = new WeakMap<LiveBridge, ReturnType<typeof windowObserver>>();
    private readonly windows = new WindowTrail();

    constructor(
        protected readonly plan: Drive,
        protected readonly driver: HandsDriver
    ) {
        this.patience = { ...PATIENCE, ...driver.patience };
    }

    get page(): Page {
        if (!this.current) {
            throw new Error("Observe the window first");
        }

        return this.current;
    }

    protected get computer() {
        return this.driver.place().computer;
    }

    protected get observer() {
        const { bridge } = this.driver.place();
        const observer = this.observers.get(bridge) ?? windowObserver(bridge, this.driver.budget);
        this.observers.set(bridge, observer);
        return observer;
    }

    /** The planner is about to read the current page, and this picture of it when there is one. */
    show(frame?: VisionFrame) {
        this.seen = this.page;
        this.seenFrame = frame;
        if (frame) {
            this.frames.set(this.page, frame);
        }
        this.sinceSeen = 0;
    }

    /** Reads the window. Goes to a dialog or a window that the last step opened, and back when one closed. */
    async observe(picture = false): Promise<Page> {
        const closed = new Set<number>();
        const start = performance.now();
        for (;;) {
            let state: ComputerState;
            try {
                state = await this.driver.observe(picture);
            } catch (error) {
                if (picture && error instanceof Error && error.message.includes(UNSTABLE_OBSERVATION)) {
                    // A window that never stands still has no picture that is true. Its names still are.
                    picture = false;
                    continue;
                }
                const windows = windowGone(error instanceof Error && "details" in error ? error.details : undefined);
                if (!windows) {
                    throw error;
                }
                const isListed = windows.some(({ windowId }) => windowId === this.aim);
                if (isListed && performance.now() - start < this.patience.appearMs) {
                    // The app names a new window before the screen shows it.
                    await abortableSleep(40, this.driver.budget.signal);
                    continue;
                }
                if (this.aim !== undefined) {
                    closed.add(this.aim);
                }
                const back = this.windows.back(this.current?.state.pid, windows, closed);
                if (back === undefined) {
                    throw new LastWindowClosed();
                }
                this.aim = back;
                this.driver.goTo(back);
                continue;
            }
            const page = this.take(state);
            if (!this.follow(state)) {
                return page;
            }
        }
    }

    /** Read again only when something was sent since the last look. */
    async settle() {
        return this.dirty ? this.observe() : this.page;
    }

    private take(state: ComputerState) {
        this.current = readPage(state);
        this.aim = state.window.id;
        this.dirty = false;
        this.unchecked = 0;
        if (this.driver.satisfied(state)) {
            throw new Halt("reached", "The condition is true");
        }

        return this.current;
    }

    private follow(state: ComputerState) {
        const next = this.windows.next(state, performance.now() - this.sentAt < this.patience.openMs);
        if (next === undefined) {
            return false;
        }
        this.turnTo(next);
        return true;
    }

    /** From here on the page is old: the next step reads the other window first. */
    protected turnTo(windowId: number) {
        this.aim = windowId;
        this.driver.goTo(windowId);
        this.moved();
    }

    protected moved(app = false) {
        if (app) {
            this.aim = undefined;
        }
        this.dirty = true;
        this.sinceSeen++;
    }

    /** Input is on its way. `look`: it may have opened something, so nothing follows it blindly. */
    protected sent(look = false) {
        this.dirty = true;
        this.unchecked = look ? this.patience.lag : this.unchecked + 1;
        this.sentAt = performance.now();
        this.receipt.effect = "dispatched";
    }

    /** Waits for the window, and for the user when they have something to say. */
    protected async pause(ms: number) {
        this.driver.attend?.();
        await this.observer.wake(ms);
        this.driver.attend?.();
    }

    /** Two presses under way are the limit. */
    protected async keepUp() {
        if (this.unchecked >= this.patience.lag) {
            await this.observe();
        }
    }

    /** How long a caller's proof may take to come up. */
    get expectMs() {
        return this.patience.expectMs;
    }

    /** How long something may take to come up. */
    protected get findLimit() {
        return this.sinceSeen === 0 ? this.patience.findStillMs : this.patience.findMs;
    }

    /** A name of the goal is right, so it gets the time that a slow window needs. Another name can be a mistake. */
    private limitFor(name: string) {
        const isGiven = this.sinceSeen > 0 && foldText(this.plan.goal).includes(foldText(name));
        const slow = Math.min(this.patience.expectMs, this.driver.budget.remaining() / 2);
        return isGiven && this.findLimit > 0 ? Math.max(this.findLimit, slow) : this.findLimit;
    }

    /** `isChecked`: this control gets the full check, which takes only a control of the window as it is now. */
    protected async find(
        target: ControlName,
        wanted: Wanted,
        isChecked: (control: Control) => boolean = () => false
    ): Promise<Control> {
        const start = performance.now();
        await this.keepUp();
        const soon = this.findLimit;
        const limit = this.limitFor(target.name);
        let looked = false;
        for (;;) {
            const found = findControl(this.page, target, wanted, this.seen);
            if (this.dirty && (!("control" in found) || isChecked(found.control))) {
                await this.observe();
                continue;
            }
            if ("control" in found) {
                if (this.driver.onTarget && this.pictured !== this.receipt) {
                    this.pictured = this.receipt;
                    await this.observe(true);
                    continue;
                }
                await this.driver.onTarget?.(found.control, this.page);
                this.used.add(found.control.name);
                this.receipt.findMs = performance.now() - start;
                return found.control;
            }
            const spent = performance.now() - start;
            if (found.missing && !looked && soon > 0 && spent >= soon) {
                // The words may be there for the eye only.
                looked = true;
                await this.observe(true);
                continue;
            }
            if (found.missing && spent < limit) {
                await this.pause(Math.min(200, limit - spent));
                await this.observe();
                continue;
            }

            this.receipt.findMs = performance.now() - start;
            throw new Halt("hold", found.problem);
        }
    }

    /** Find, send, and find again when the native side sent nothing. */
    protected async deliver(find: () => Promise<Control | undefined>, send: (control?: Control) => Promise<Sent>) {
        for (let attempt = 1, counted = false; ; ) {
            const control = await find();
            if (!counted) {
                if (!this.prepaid) {
                    this.driver.budget.take("action");
                }
                this.prepaid = false;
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

    protected call(args: string[], timeoutMs = this.driver.budget.remaining()) {
        return this.driver.place().bridge.run({ args, signal: this.driver.budget.signal, timeoutMs });
    }

    /** One input that the native side checks on its own target, without a new observation. */
    protected async direct(via: "tap" | "menu", args: string[]): Promise<Sent> {
        this.receipt.via = via;
        this.receipt.effect = "unknown";
        const result = await this.call(args);
        if (result.ok) {
            this.sent(via === "menu" || result.opened === "dialog");
            return { ok: true, ...(typeof result.value === "string" ? { value: result.value } : {}) };
        }

        return this.refused(result.refusal, result.dispatchState, result.error);
    }

    protected tap({ row }: Control, value?: string) {
        return this.direct("tap", [
            "tap",
            String(row.index),
            "--role",
            row.role,
            ...(row.truncated?.includes("label") ? [] : ["--label", row.label]),
            ...(row.identifier ? ["--identifier", row.identifier] : []),
            ...(value === undefined ? [] : ["--value", value]),
        ]);
    }

    /** One action through the full check: the window must be exactly as observed. */
    protected async strict(run: (common: StrictCall) => ReturnType<ComputerUse["click"]>): Promise<Sent> {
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
            this.sent();
            if (result.state) {
                const after = this.driver.accept(result.state);
                this.take(after);
                this.follow(after);
            }

            return { ok: true };
        }

        return this.refused(
            result.refusal,
            result.action.effect === "not_started" ? "not_started" : "uncertain",
            result.error
        );
    }

    /** What a refusal means. Returns only when it is certain that nothing was sent. */
    protected async refused(
        refusal: unknown,
        dispatchState: unknown,
        error = "the app gave no reason"
    ): Promise<Extract<Sent, { ok: false }>> {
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
    protected async untilUserLeaves() {
        const { budget } = this.driver;
        if (this.plan.takeover === "stop") {
            throw new Halt("stop", "The user took over.");
        }
        this.driver.onProgress?.({ kind: "wait", for: "user" });
        const wait = budget.hold();
        try {
            const end = performance.now() + this.patience.takeoverMs;
            for (;;) {
                const left = Math.floor(end - performance.now());
                if (left <= 0) {
                    throw new Halt("stop", "The user is still working in this window.");
                }
                const longest = Math.min(10_000, left);
                const result = await this.call(
                    ["quiet", String(this.patience.quietMs), String(longest)],
                    longest + 2000
                );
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
    protected async permission(action: string, control: Control | undefined, question?: string) {
        const { budget, confirm } = this.driver;
        const { app } = this.page.state;
        if (this.plan.confirm === "refuse") {
            throw new Halt("stop", `${action} needs a yes from the user.`, action);
        }
        this.driver.onProgress?.({ kind: "wait", for: "yes" });
        const wait = budget.hold();
        try {
            const { answer, reason, error } = await confirm.ask({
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
                    // A card that failed gives this reason too, and its error says what happened.
                    cancelled: error
                        ? `The question could not be answered: ${action}. ${error}`
                        : "The run was cancelled.",
                }[reason];
                throw new Halt("stop", why, reason === "user" ? undefined : action);
            }
        } finally {
            wait.release();
        }
    }

    /** All checks first, then the question, then one strict action on the same control. */
    protected async final(
        action: string,
        find: () => Promise<Control | undefined>,
        send: (control?: Control) => Promise<Sent>,
        question?: string
    ) {
        await this.settle();
        const asked = await find();
        const { state } = this.page;
        await this.permission(action, asked, question);
        await this.deliver(this.approved(action, asked, find, state), send);
    }

    /** A yes counts for the control that was shown, with the focus and the selection it was shown with. */
    protected approved<T extends Control | undefined>(
        action: string,
        asked: T,
        find: () => Promise<T>,
        before: ComputerState
    ) {
        const sameControl = this.unchanged(action, asked, find);
        const samePick = this.still(action, before);
        return async (): Promise<T> => {
            const now = await sameControl();
            await samePick();
            return now;
        };
    }

    /** Reads the window again, and stops the step when the focus or the selection is another one than in `before`. */
    protected still(step: string, before: ComputerState) {
        return async () => {
            const { state } = await this.settle();
            if (actsOn(state) !== actsOn(before)) {
                throw new Halt("hold", `${step}: the focus or the selection changed.`);
            }

            return undefined;
        };
    }

    /** A yes counts only for the control that was shown. Reads the window again each time. */
    protected unchanged<T extends Control | undefined>(action: string, asked: T, find: () => Promise<T>) {
        return async (): Promise<T> => {
            await this.observe(asked?.region !== undefined);
            const now = await find();
            this.asShown(action, asked, now);
            return now;
        };
    }

    protected asShown(action: string, asked: Control | undefined, now: Control | undefined) {
        if (
            now?.row.role !== asked?.row.role ||
            now?.row.label !== asked?.row.label ||
            now?.row.identifier !== asked?.row.identifier ||
            now?.count !== asked?.count
        ) {
            throw new Halt("hold", `${action}: the control changed while the user decided.`);
        }
    }
}
