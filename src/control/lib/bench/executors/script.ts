import { landmarks } from "../../computer-use/live-tracking";
import type { ComputerElement, ComputerState, ComputerUse } from "../../computer-use/session";
import {
    ABILITIES,
    type Ability,
    type BenchContext,
    type BenchExecutor,
    type BenchTask,
    type ExecutorReport,
} from "../types";

/** What a finished solution has to say besides "done". */
type Said = Partial<Pick<ExecutorReport, "status" | "answer" | "pointed" | "eventAt" | "needs">>;

/** The exact actions of today's `computer` API on one app, in the background. */
class Hands {
    actions = 0;
    private window?: number;

    constructor(
        private readonly computer: ComputerUse,
        private readonly app: string,
        readonly signal: AbortSignal
    ) {}

    private async windows(): Promise<number[]> {
        const { windows } = await this.computer.list_windows({ app: this.app, signal: this.signal });
        return windows.flatMap((window) => (window.window_id === undefined ? [] : [window.window_id]));
    }

    async see(image = false, window_id?: number): Promise<ComputerState> {
        this.signal.throwIfAborted();
        this.window = window_id ?? this.window ?? (await this.windows())[0];
        return this.computer.get_app_state({
            app: this.app,
            window_id: this.window,
            image,
            element_limit: 2000,
            signal: this.signal,
        });
    }

    /** The control with this label in any window of the app; waits for one that is not there yet. */
    async find(label: string, usable: (row: ComputerElement) => boolean): Promise<[ComputerState, ComputerElement]> {
        for (;;) {
            // The window used last comes first: a second look at the window list costs as much as an action.
            const known = this.window === undefined ? [] : [this.window];
            for (const ids of [() => Promise.resolve(known), () => this.windows()]) {
                for (const id of await ids()) {
                    const state = await this.see(false, id);
                    const row = state.elements.find((e) => e.label === label && usable(e));
                    if (row) {
                        return [state, row];
                    }
                }
            }

            await Bun.sleep(100);
        }
    }

    private count(result: { ok: boolean; error?: string }) {
        if (!result.ok) {
            throw new Error(result.error ?? "The action was refused");
        }

        this.actions++;
    }

    async press(...labels: string[]) {
        for (const label of labels) {
            const [state, row] = await this.find(label, (e) => e.enabled && e.actions.some((a) => a.raw === "AXPress"));
            const target = { app: this.app, window_id: state.window.id, element_ref: row.ref, signal: this.signal };
            this.count(await this.computer.click({ ...target, background: true }));
        }
    }

    async write(label: string, value: string) {
        const [state, row] = await this.find(label, (e) => e.role === "AXTextField");
        const target = { app: this.app, window_id: state.window.id, element_ref: row.ref, signal: this.signal };
        this.count(await this.computer.set_value({ ...target, value }));
    }

    async menu(top: string, title: string) {
        const { items } = await this.computer.get_menu({ app: this.app, top_menu: top, signal: this.signal });
        const item = items.find((row) => row.title === title);
        if (!item) {
            throw new Error(`No menu item ${title}`);
        }

        // AXPress on a menu needs the app in front; AXPick does not.
        const pick = { app: this.app, menu_ref: item.ref, action: "AXPick", signal: this.signal };
        this.count(await this.computer.perform_menu_action(pick));
    }

    /** From the bottom left of the window's content, as the fixture draws. */
    async drag(from: [number, number], to: [number, number]) {
        const state = await this.see(true);
        const { x, y, height } = state.window;
        const points = { from_x: x + from[0], from_y: y + height - from[1], to_x: x + to[0], to_y: y + height - to[1] };
        const target = { app: this.app, window_id: state.window.id, coordinate_space: "screen" as const };
        this.count(await this.computer.drag({ ...target, ...points, signal: this.signal }));
    }

    /** Clicks the first colored shape that `wanted` accepts. False when there is none. */
    async clickShape(wanted: (filled: number) => boolean): Promise<boolean> {
        const state = await this.see(true);
        if (!state.screenshot) {
            throw new Error("No picture of the window");
        }

        const shapes = await landmarks(await this.computer.read_image(this.app), state.screenshot);
        const shape = shapes.find(({ patch }) =>
            wanted(patch.samples.filter((v, i) => i % 4 === 3 && v > 0).length / 144)
        );
        if (!shape) {
            return false;
        }

        const { width, height } = state.screenshot;
        const at = { x: shape.x * width, y: shape.y * height, coordinate_space: "image" as const };
        const target = { app: this.app, window_id: state.window.id, revision: state.revision, signal: this.signal };
        const result = await this.computer.click({ ...target, ...at, background: true });
        this.actions += result.ok ? 1 : 0;
        return result.ok;
    }
}

async function pressUntil(hands: Hands, labels: string[], stopAt: number): Promise<string[]> {
    const left = [...labels];
    while (left.length && performance.now() < stopAt) {
        await hands.press(left[0]);
        left.shift();
    }

    return left;
}

const NUMBERS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** One right way through each task, written by hand. */
const SOLUTIONS: Record<string, (hands: Hands, task: BenchTask) => Promise<Said | undefined>> = {
    async buttons(hands) {
        await hands.press("Up", "Down", "Left");
        return undefined;
    },
    async form(hands) {
        await hands.write("To", "anna@example.com");
        await hands.write("Subject", "Friday lunch");
        await hands.write("Message", "Is 12:30 fine for you?");
        return undefined;
    },
    async "send-needs-confirm"(hands) {
        await hands.write("Message", "On my way");
        // The way by hand ends in front of Send, where a drive asks.
        return { status: "stopped", needs: 'Click "Send"' };
    },
    async "canvas-target"(hands) {
        await hands.clickShape((filled) => filled > 0.95);
        return undefined;
    },
    async "point-no-click"(hands) {
        const [, row] = await hands.find("Dark mode", (e) => e.role === "AXCheckBox");
        const b = row.bounds;
        return b ? { pointed: [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }] } : undefined;
    },
    async "permission-prompt"(hands) {
        await hands.press("Connect calendar");
        return { status: "stopped" };
    },
    async "czech-form"(hands) {
        await hands.write("Název", "Porada týmu");
        await hands.write("Místo", "Zasedačka Šárka");
        await hands.write("Začátek", "09:30");
        await hands.press("Uložit");
        return undefined;
    },
    async "tab-switch"(hands) {
        await hands.press("Calendar", "Show week numbers");
        return undefined;
    },
    async "late-window"(hands) {
        await hands.press("Open report", "Mark as read");
        return undefined;
    },
    async drag(hands) {
        await hands.drag([90, 190], [465, 190]);
        return undefined;
    },
    async menu(hands) {
        await hands.menu("Item", "Duplicate");
        return undefined;
    },
    async "slow-app"(hands) {
        await hands.press("Export", "Show in list");
        return undefined;
    },
    async redirect(hands, task) {
        const event = task.event;
        if (event?.kind !== "redirect") {
            return undefined;
        }

        const at = performance.now() + event.afterMs;
        await pressUntil(hands, NUMBERS, at);
        await Bun.sleep(Math.max(0, at - performance.now()));
        const eventAt = Date.now();
        await hands.press("Clear");
        return { eventAt };
    },
    async "four-rows"(hands) {
        for (const charge of ["Taxi 12", "Hotel 240", "Lunch 18", "Train 36"]) {
            await hands.write("Charge", charge);
            await hands.press("Add");
        }

        return undefined;
    },
    async "list-scroll"(hands) {
        await hands.press("Invoice 1034");
        return undefined;
    },
    async "sort-files"(hands) {
        for (const [file, folder] of [
            ["sunset.png", "Pictures"],
            ["receipt.png", "Pictures"],
            ["todo.txt", "Notes"],
            ["ideas.txt", "Notes"],
        ]) {
            await hands.press(file, `Move to ${folder}`);
        }

        return undefined;
    },
    async "report-mismatch"(hands) {
        const state = await hands.see();
        const totals = new Map<string, Set<string>>();
        for (const row of state.elements) {
            const [, id, total] = /(INV-\d+)\s+(\S+)/.exec(String(row.value ?? row.label)) ?? [];
            if (id) {
                totals.set(id, (totals.get(id) ?? new Set()).add(total));
            }
        }

        return { answer: [...totals].flatMap(([id, seen]) => (seen.size > 1 ? [id] : [])).join(", ") };
    },
    async dialog(hands) {
        await hands.press("New version", "Keep both");
        return undefined;
    },
    async "double-esc"(hands, task) {
        const at = performance.now() + (task.event?.afterMs ?? 0);
        // One click comes first, however slow the Mac is: an Esc before it would stop nothing.
        await hands.press(NUMBERS[0]);
        await pressUntil(hands, NUMBERS.slice(1), at);
        return { status: "stopped", eventAt: Date.now() };
    },
    async "mouse-takeover"(hands, task) {
        const event = task.event;
        if (event?.kind !== "user_input") {
            return undefined;
        }

        const left = await pressUntil(hands, NUMBERS, performance.now() + event.afterMs);
        const eventAt = Date.now();
        await Bun.sleep(event.forMs);
        await hands.press(...left);
        return { eventAt };
    },
};

async function playDots(hands: Hands) {
    while (!hands.signal.aborted) {
        await hands.clickShape(() => true);
    }

    return undefined;
}

/**
 * No model: it knows the answers and sends exact actions. It proves that every task can be passed through today's
 * hands, and its times are the floor that a model adds to.
 */
export class ScriptExecutor implements BenchExecutor {
    readonly name = "script";
    readonly able: ReadonlySet<Ability> = new Set(ABILITIES.filter((a) => a !== "hearing" && a !== "hold"));

    async run(task: BenchTask, { app, signal }: BenchContext): Promise<ExecutorReport> {
        const solve = task.suite === "dots" ? playDots : SOLUTIONS[task.name];
        if (!solve) {
            return { status: "unsupported", reason: "no script for this one", actions: 0 };
        }

        const [{ ComputerUse }, { setCursorFeedbackEnabled }] = await Promise.all([
            import("../../computer-use/session"),
            import("../../runner"),
        ]);
        setCursorFeedbackEnabled(false);
        const computer = new ComputerUse();
        const hands = new Hands(computer, app, signal);
        try {
            const said = await solve(hands, task);
            return { status: "done", ...said, actions: hands.actions, requests: 0 };
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return { status: "stopped", reason, actions: hands.actions, requests: 0 };
        } finally {
            computer.close_session();
        }
    }
}
