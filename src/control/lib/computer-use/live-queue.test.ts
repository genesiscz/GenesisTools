import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { Storage } from "@genesiscz/utils/storage";
import type { z } from "zod";
import { solidPng } from "../__fixtures__/fake-ax";
import { LiveBridge } from "./live-bridge";
import type { ConfirmAnswer, ConfirmRequest } from "./live-confirm";
import type { driveSchema } from "./live-contract";
import { filePlanMemory, type PlanMemory } from "./live-memory";
import type { PlanRequest } from "./live-planner";
import { STOPPED_ON_SCREEN, type StatusAdapter } from "./live-status";
import { ComputerUse } from "./session";

interface Row {
    role: string;
    label: string;
    value?: string;
    disabled?: boolean;
    /** A row under a sheet has depth 2, and the sheet itself is modal at depth 1. */
    depth?: number;
    modal?: boolean;
    id?: string;
    focused?: boolean;
    selected?: boolean;
}
interface Window {
    id: number;
    title: string;
    rows: Row[];
    modal?: boolean;
}
interface App {
    /** The first window. */
    rows: Row[];
    /** Windows that open later. */
    others: Window[];
    /** Input that reached the application, in order. */
    sent: string[];
    /** Observations, in order with `sent`. */
    log: string[];
}
type Reply = Record<string, unknown>;
interface World {
    rows: Array<string | Row>;
    /** What the model writes in each round. A function may wait, or read the prompt. */
    script: Array<string | ((request: PlanRequest) => unknown)>;
    press?: (label: string, app: App) => void;
    /** Overrides a native reply, for a refusal. */
    native?: (args: string[], app: App) => Reply | undefined;
    confirm?: (request: ConfirmRequest, app: App) => ConfirmAnswer["answer"] | ConfirmAnswer;
    drive?: Partial<z.input<typeof driveSchema>>;
    goal?: string;
    timeoutMs?: number;
    /** What macOS calls the application, whatever the caller typed. */
    appName?: string;
    /** Titles of the menu items, joined with " > ". */
    menus?: string[];
    /** A second application, named Notes. */
    notes?: Row[];
    /** The file of every screenshot. */
    screenshot?: string;
    status?: StatusAdapter;
    memory?: PlanMemory;
    /** Replies of the Mac itself, to the list of apps and to a launch. */
    mac?: (args: string[]) => Reply & { ok: boolean };
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const button = (label: string): Row => ({ role: "AXButton", label });
const field = (label: string, value = ""): Row => ({ role: "AXTextField", label, value });
const said = (label: string): Row => ({ role: "AXStaticText", label });
const open: ComputerUse[] = [];

afterEach(() => {
    for (const computer of open.splice(0)) {
        computer.close_session();
    }
});

function flag(args: string[], name: string) {
    const at = args.indexOf(name);
    return at < 0 ? undefined : args[at + 1];
}

/** The native side of one pretend application. */
function pretend(name: string, pid: number, rows: Row[], options: World) {
    const app: App = { rows, others: [], sent: [], log: [] };
    let observed: Row[] = [];
    let version = 0;
    let at = 10;
    const windows = (): Window[] => [{ id: 10, title: name, rows: app.rows }, ...app.others];
    function snapshot(id = at) {
        const window = windows().find((candidate) => candidate.id === id);
        if (!window) {
            return undefined;
        }
        at = id;
        observed = window.rows.map((row) => ({ ...row }));
        return {
            ok: true,
            app: name,
            appName: options.appName,
            pid,
            processLaunch: 123,
            scope: "window",
            snapshot: `s${++version}`,
            window: { id, title: window.title, x: 0, y: 0, width: 400, height: 1000 },
            windows: listed(),
            screenshot: { path: options.screenshot ?? "/fixture.png", width: 400, height: 1000 },
            ...(options.screenshot
                ? { perception: { capture: { id: `p${version}`, pngHash: sha256(readFileSync(options.screenshot)) } } }
                : {}),
            elements: [
                { index: 0, depth: 0, role: "AXWindow", actions: ["AXRaise"], x: 0, y: 0, width: 400, height: 1000 },
                ...observed.map((row, i) => ({
                    index: i + 1,
                    depth: row.depth ?? 1,
                    role: row.role,
                    AXTitle: row.label,
                    AXValue: row.value,
                    ...(row.id ? { AXIdentifier: row.id } : {}),
                    ...(row.focused ? { AXFocused: "1" } : {}),
                    ...(row.selected ? { AXSelected: "1" } : {}),
                    ...(row.modal ? { AXModal: "1" } : {}),
                    ...(row.disabled ? { AXEnabled: "0" } : {}),
                    actions: row.role === "AXButton" || row.role === "AXCheckBox" ? ["AXPress"] : [],
                    x: 10,
                    y: 10 + i * 20,
                    width: 100,
                    height: 16,
                })),
            ],
        };
    }
    function listed() {
        return windows().map(({ id, title, modal = false }) => ({
            windowId: id,
            title,
            modal,
            secondary: false,
            width: 400,
            height: 1000,
        }));
    }
    function press(row: Row, how = "") {
        if (row.role === "AXCheckBox") {
            row.value = row.value === "1" ? "0" : "1";
        }
        app.sent.push(`${how}${row.label}`);
        app.log.push(`press ${row.label}`);
        options.press?.(row.label, app);
    }
    function answer(args: string[]): Reply {
        const special = options.native?.(args, app);
        if (special) {
            return special;
        }
        const rowsNow = windows().find((candidate) => candidate.id === at)?.rows ?? [];
        switch (args[0]) {
            case "see": {
                app.log.push("see");
                const wanted = flag(args, "--window-id");
                const seen = snapshot(wanted ? Number(wanted) : at);
                if (seen && args.includes("--no-image")) {
                    return { ...seen, screenshot: {} };
                }
                return (
                    seen ?? {
                        ok: false,
                        refusal: "window_gone",
                        error: "the window closed",
                        windows: listed(),
                    }
                );
            }
            case "tap": {
                const row = observed[Number(args[1]) - 1];
                const live = rowsNow.find((candidate) => candidate.label === row?.label && candidate.role === row.role);
                if (!live || live.label !== flag(args, "--label") || live.disabled) {
                    return {
                        ok: false,
                        dispatchState: "not_started",
                        refusal: "tap_changed",
                        error: "the element is gone",
                    };
                }
                const value = flag(args, "--value");
                if (value === undefined) {
                    press(live);
                    return { ok: true, dispatchState: "dispatched", dispatchMs: 1 };
                }
                live.value = value;
                app.sent.push(`${live.label}=${value}`);
                return { ok: true, dispatchState: "dispatched", dispatchMs: 1, value };
            }
            case "act": {
                const row = rowsNow[Number(flag(args, "--element") ?? 0) - 1];
                const keys = flag(args, "--keys");
                const value = flag(args, "--value");
                if (keys) {
                    app.sent.push(`key ${keys}`);
                } else if (flag(args, "--action") === "drag") {
                    app.sent.push(`drag ${flag(args, "--coords")} to ${flag(args, "--to")}`);
                } else if (row && value !== undefined) {
                    row.value = value;
                } else if (row) {
                    app.log.push("strict");
                    const held = flag(args, "--modifiers");
                    const isRight = flag(args, "--button") === "right";
                    press(row, args.includes("--double") ? "double " : held ? `${held} ` : isRight ? "right " : "");
                }
                return { ok: true, dispatchState: "dispatched", after: snapshot() };
            }
            case "menu": {
                const path = (SafeJSON.parse(flag(args, "--path") ?? "[]") as string[]).join(" > ");
                const same = (title: string) =>
                    title.replace("…", "").toLowerCase() === path.replace("…", "").toLowerCase();
                // One title may stand for its whole path.
                const item = options.menus?.find((title) => same(title) || same(title.split(" > ").at(-1) ?? ""));
                if (!item) {
                    return {
                        ok: false,
                        dispatchState: "not_started",
                        refusal: "tap_changed",
                        error: `the menu bar has no "${path}"`,
                        choices: options.menus,
                    };
                }
                if (args.includes("--press")) {
                    app.sent.push(`menu ${item}`);
                    options.press?.(item, app);
                }
                return { ok: true, path: item.split(" > "), enabled: true };
            }
            case "react": {
                const text = flag(args, "--when") ?? "";
                const target = rowsNow.find((row) => row.label === flag(args, "--label"));
                if (!target || !rowsNow.some((row) => row.label.includes(text))) {
                    return { ok: true, fired: false };
                }
                press(target);
                return { ok: true, fired: true, reactMs: 4, dispatchState: "dispatched" };
            }
            case "show":
                app.log.push(`show ${observed[Number(args[1]) - 1]?.label}`);
                return { ok: true, shown: true };
            case "wake":
                return { ok: true, sequence: 1 };
            case "quiet":
                return { ok: true, quiet: true, idleMs: 1500 };
            default:
                return { ok: true, current: true };
        }
    }

    return { app, answer };
}

/** Pretend applications behind the real session, bridge and hands. */
function world(options: World) {
    const named = (rows: Array<string | Row>) => rows.map((row) => (typeof row === "string" ? button(row) : row));
    const first = pretend("Fixture", 7, named(options.rows), options);
    const notes = pretend("Notes", 8, options.notes ?? [], options);
    const { app } = first;
    const prompts: string[] = [];
    const pictures: boolean[] = [];
    const questions: ConfirmRequest[] = [];

    const computer = new ComputerUse({
        native: {
            async run({ args }) {
                return options.mac?.(args) ?? { ok: true, apps: [{ pid: 8, name: "Notes", bundleId: "test.notes" }] };
            },
        },
        liveFactory: (name) =>
            new LiveBridge(name, {
                async request({ input }) {
                    const args = (input.args as string[]).slice();
                    await Bun.sleep(args[0] === "wake" ? 5 : 0);
                    return (name === "Notes" ? notes : first).answer(args);
                },
                close() {},
            }),
        livePlanner: async () => ({
            async plan(request) {
                prompts.push(request.prompt);
                pictures.push(request.frame !== undefined);
                const next = options.script[prompts.length - 1] ?? 'stop "nothing left"';
                const text = typeof next === "string" ? next : await next(request);
                request.signal.throwIfAborted();
                request.onText(typeof text === "string" ? text : "");
                return { totalMs: 1, sentBytes: request.prompt.length };
            },
            close() {},
        }),
        liveStatus: options.status,
        liveMemory: options.memory,
        liveConfirm: {
            async ask(request) {
                questions.push(request);
                const answer = options.confirm?.(request, app) ?? "no";
                return typeof answer === "string" ? { answer, reason: "user", dropped: [] } : answer;
            },
        },
    });
    open.push(computer);
    const live = computer.live({ app: "Fixture", timeout_ms: options.timeoutMs ?? 5000 });
    const run = async () => {
        const result = await live.drive({
            goal: options.goal ?? "Do the task",
            model: { kind: "chat", model: "fixture", share_window: true },
            picture: "never",
            ...options.drive,
        });
        if (result.pace !== "queue") {
            throw new Error("A chat model drives at pace queue");
        }
        return result;
    };
    /** A goal that is one plain command. */
    const say = (goal: string) =>
        live.drive({ goal, model: { kind: "chat", model: "fixture", share_window: true }, picture: "never" });
    return { run, say, live, computer, app, notes: notes.app, prompts, pictures, questions };
}

test("one reply runs five steps, and the first one goes while the model still writes", async () => {
    const clicked = Promise.withResolvers<void>();
    let whileWriting: string[] = [];
    const w = world({
        rows: ["Export", field("Name"), said("Budget")],
        goal: "Export the budget as Q4",
        script: [
            async ({ onText }) => {
                onText('click "Export"\ntype "Q4" in');
                await clicked.promise;
                whileWriting = [...w.app.sent];
                onText(' "Name"\nclick "Next"\nexpect "saved"\ndone');
            },
        ],
        press(label, app) {
            app.rows.push(label === "Export" ? button("Next") : said("Saved to disk"));
            clicked.resolve();
        },
    });
    const result = await w.run();
    expect(result).toMatchObject({ ok: true, status: "reported", completed: 4, metrics: { requests: 1, actions: 3 } });
    expect(whileWriting).toEqual(["Export"]);
    expect(w.app.sent).toEqual(["Export", "Name=Q4", "Next"]);
});

test("ten harmless presses read the window once for every two of them", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `Item ${i + 1}`);
    const w = world({ rows: names, script: [`${names.map((name) => `click "${name}"`).join("\n")}\ndone`] });
    const start = performance.now();
    expect(await w.run()).toMatchObject({ ok: true, completed: 10, metrics: { requests: 1 } });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(w.app.sent).toEqual(names);
    const between = w.app.log
        .join("|")
        .split("see")
        .map((part) => part.split("press").length - 1);
    expect(Math.max(...between)).toBe(2);
});

test("a wrong name sends nothing, and the planner reads why", async () => {
    const w = world({ rows: ["Export", "Import"], script: ['click "Exprt"\nclick "Import"', 'click "Export"\ndone'] });
    const result = await w.run();
    expect(result).toMatchObject({ ok: true, completed: 1, rounds: [{ dropped: 1 }, { dropped: 0 }] });
    expect(w.prompts[1]).toContain('PROBLEM: There is no control named "Exprt".');
    expect(w.app.sent).toEqual(["Export"]);
});

test("a name that the goal gives gets the time of a slow window, and another name does not", async () => {
    const goal = "Open the report and press Mark as read";
    const press = (label: string, app: App) => {
        if (label === "Open") {
            setTimeout(() => app.others.push({ id: 11, title: "Report", rows: [button("Mark as read")] }), 1900);
        }
    };
    const w = world({ rows: ["Open"], goal, press, script: ['click "Open"\nclick "Mark as read"\ndone'] });
    // The window comes later than any other name may take.
    const other = world({ rows: ["Open"], goal, press, script: ['click "Open"\nclick "Archive"\ndone', 'stop "no"'] });
    const [given, guessed] = await Promise.all([w.run(), other.run()]);
    expect(given).toMatchObject({ ok: true, completed: 2, rounds: [{}] });
    expect(guessed).toMatchObject({ ok: false, rounds: [{ held: 'There is no control named "Archive".' }, {}] });
});

/** A list of 30 lines that shows five of them, and what a scroll does to it. */
function longList() {
    let top = 0;
    const page = () => [
        { role: "AXScrollArea", label: "Invoices" },
        ...Array.from({ length: 5 }, (_, i) => button(`Invoice ${top + i}`)),
    ];
    const native = (args: string[], app: App) => {
        if (args[0] !== "act" || flag(args, "--action") !== "scroll") {
            return undefined;
        }
        top = Math.min(25, top + 5);
        app.sent.push("scroll");
        app.rows = page();
        return { ok: true, dispatchState: "dispatched" };
    };
    return { rows: page(), native };
}

test("one step scrolls through a long list until the text is there, and the end of the list ends it", async () => {
    const found = world({
        ...longList(),
        script: ['scroll down in "Invoices" until "Invoice 17"\nclick "Invoice 17"\ndone'],
    });
    expect(await found.run()).toMatchObject({ ok: true, completed: 2, rounds: [{}] });
    expect(found.app.sent).toEqual(["scroll", "scroll", "scroll", "Invoice 17"]);
    const missing = world({ ...longList(), script: ['scroll down until "Invoice 99"', 'stop "not in the list"'] });
    const result = await missing.run();
    expect(result.rounds[0].held).toBe('This is the end, and "Invoice 99" did not come up.');
    expect(missing.app.sent).toHaveLength(6);
});

test("the same wrong name twice ends the run without any input", async () => {
    const w = world({ rows: ["Export"], script: ['click "Exprt"', 'click "Exprt"', 'click "Export"'] });
    expect(await w.run()).toMatchObject({ ok: false, status: "stopped", completed: 0 });
    expect(w.app.sent).toEqual([]);
});

test("a failure at step four stops the steps after it", async () => {
    const w = world({
        rows: ["1", "2", "3", "4", "5", "6"],
        script: ['click "1"\nclick "2"\nclick "3"\nclick "4"\nexpect "Four"\nclick "5"\nclick "6"', 'stop "It failed"'],
        press(label, app) {
            if (label === "4") {
                app.rows.push(said("Error"));
            }
        },
        timeoutMs: 1000,
    });
    const result = await w.run();
    expect(result).toMatchObject({ ok: false, error: "It failed", rounds: [{ dropped: 2 }, {}] });
    expect(w.app.sent).toEqual(["1", "2", "3", "4"]);
    expect(w.prompts[1]).toContain('"Error"');
    expect(w.prompts[1]).toContain('STEPS THAT RAN:\nclick "1"');
});

test("a control that moved under the name is found again, and the press goes once", async () => {
    let refused = 0;
    const w = world({
        rows: ["Export"],
        script: ['click "Export"\ndone'],
        native: (args) =>
            args[0] === "tap" && refused++ === 0
                ? { ok: false, dispatchState: "not_started", refusal: "tap_changed", error: "the element is gone" }
                : undefined,
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1, metrics: { actions: 1 } });
    expect(w.app.sent).toEqual(["Export"]);
});

test("input that may have arrived is never sent again", async () => {
    const w = world({
        rows: ["Export"],
        script: ['click "Export"\ndone', 'click "Export"\ndone'],
        native(args, app) {
            if (args[0] !== "tap") {
                return undefined;
            }
            app.sent.push("maybe");
            return { ok: false, dispatchState: "uncertain", refusal: "refused", error: "no answer" };
        },
    });
    expect(await w.run()).toMatchObject({ ok: false, status: "stopped", steps: [{ effect: "unknown" }] });
    expect(w.app.sent).toEqual(["maybe"]);
});

test.each(["yes", "no"] as const)("a step that cannot be undone waits for the user, who says %s", async (answer) => {
    const w = world({
        rows: ["Bold", "Italic", "Send"],
        // The model did not ask. The queue does.
        script: ['click "Bold"\nclick "Italic"\nclick "Send"\nclick "Bold"\ndone'],
        confirm(_, app) {
            app.log.push("asked");
            return answer;
        },
    });
    const result = await w.run();
    expect(w.questions).toMatchObject([
        { app: "Fixture", steps: [{ label: 'Click "Send"', bounds: { x: 10, y: 50 } }] },
    ]);
    const asked = w.app.log.indexOf("asked");
    // Both harmless presses were checked before the question, and the window is read again after the yes.
    expect(w.app.log.slice(0, asked).at(-1)).toBe("see");
    if (answer === "yes") {
        expect(result).toMatchObject({ ok: true, completed: 4 });
        expect(w.app.log.slice(asked, asked + 4)).toEqual(["asked", "see", "strict", "press Send"]);
    } else {
        expect(result).toMatchObject({ ok: false, error: 'The user said no to: Click "Send".' });
        expect(w.app.sent).toEqual(["Bold", "Italic"]);
    }
});

test("a yes counts only for the control that was shown", async () => {
    const w = world({
        rows: ["Send", "Bold"],
        script: ['confirm "Send it?" click "Send"', 'stop "It changed"'],
        confirm(_, app) {
            app.rows.push(button("Send"));
            return "yes";
        },
    });
    expect(await w.run()).toMatchObject({ ok: false, completed: 0 });
    expect(w.app.sent).toEqual([]);
});

test("a caller that cannot show a question gets the action that waits", async () => {
    const w = world({ rows: ["Smazat účet"], script: ['click "Smazat účet"'], drive: { confirm: "refuse" } });
    expect(await w.run()).toMatchObject({ ok: false, needs: 'Click "Smazat účet"' });
    expect(w.questions).toEqual([]);
    expect(w.app.sent).toEqual([]);
});

test("only text of the goal is typed, unless the caller allows more", async () => {
    for (const compose of [false, true]) {
        const w = world({
            rows: [field("Note")],
            goal: "Write a note",
            script: ['type "Dear Alice" in "Note"\ndone', 'stop "not allowed"'],
            drive: { compose },
        });
        expect((await w.run()).ok).toBe(compose);
        expect(w.app.sent).toEqual(compose ? ["Note=Dear Alice"] : []);
    }
});

test("a field that keeps another value stops the list", async () => {
    const w = world({
        rows: [field("Amount"), "Next"],
        goal: "Set the amount to 1200 and go on",
        script: ['type "1200" in "Amount"\nclick "Next"', 'stop "wrong"'],
        native: (args) =>
            args.includes("--value") ? { ok: true, dispatchState: "dispatched", value: "12" } : undefined,
    });
    expect((await w.run()).ok).toBe(false);
    expect(w.prompts[1]).toContain('The field "Amount" now says "12".');
    expect(w.app.sent).toEqual([]);
});

test("a secret field is left to the user", async () => {
    const w = world({ rows: [field("Heslo")], goal: "Type hunter2", script: ['type "hunter2" in "Heslo"'] });
    expect(await w.run()).toMatchObject({ ok: false, status: "stopped" });
    expect(w.app.sent).toEqual([]);
});

test("the user takes over before a step: the run waits and then goes on", async () => {
    let taps = 0;
    const w = world({
        rows: ["Export"],
        script: ['click "Export"\ndone'],
        native: (args) =>
            args[0] === "tap" && taps++ === 0
                ? { ok: false, dispatchState: "not_started", refusal: "user_takeover", error: "the user is typing" }
                : undefined,
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1 });
    expect(w.app.sent).toEqual(["Export"]);
});

test("after a takeover in the middle of a step the planner looks first", async () => {
    let taps = 0;
    const w = world({
        rows: ["Export"],
        script: ['click "Export"\ndone', "done"],
        native: (args) =>
            args[0] === "tap" && taps++ === 0
                ? { ok: false, dispatchState: "uncertain", refusal: "user_takeover", error: "the user is typing" }
                : undefined,
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 0, steps: [{ effect: "unknown" }] });
    expect(w.prompts[1]).toContain("The user took over");
    expect(w.app.sent).toEqual([]);
});

test("Esc twice ends the run", async () => {
    const w = world({
        rows: ["Export"],
        script: ['click "Export"', 'click "Export"'],
        native: (args) =>
            args[0] === "tap"
                ? { ok: false, dispatchState: "not_started", refusal: "user_stop", error: "Esc" }
                : undefined,
    });
    expect(await w.run()).toMatchObject({ ok: false, metrics: { requests: 1 } });
});

test("Esc twice while the run waits for the user ends it, and nothing is sent", async () => {
    const w = world({
        rows: ["Export"],
        script: ['click "Export"\ndone'],
        native: (args) => {
            if (args[0] === "tap") {
                return {
                    ok: false,
                    dispatchState: "not_started",
                    refusal: "user_takeover",
                    error: "the user is typing",
                };
            }
            return args[0] === "quiet" ? { ok: true, stopped: true } : undefined;
        },
    });
    expect(await w.run()).toMatchObject({ ok: false, completed: 0, metrics: { requests: 1 } });
    expect(w.app.sent).toEqual([]);
});

test("the condition of the caller ends the run at once, and the words of the model do not", async () => {
    const until = { target: { label: "Complete" } };
    const early = world({
        rows: ["Next", "Extra"],
        script: ['click "Next"\nclick "Extra"\nclick "Extra"'],
        press: (label, app) => void (label === "Next" && app.rows.push(said("Complete"))),
        drive: { until },
    });
    // The third step saw the condition before it sent anything, so it did not run and is not counted.
    expect(await early.run()).toMatchObject({ ok: true, status: "verified", verifiedBy: "condition", completed: 2 });
    // One press may be under way when the window is read. The third step never is.
    expect(early.app.sent).toEqual(["Next", "Extra"]);

    const liar = world({ rows: ["Next"], script: ["done"], drive: { until }, timeoutMs: 400 });
    expect(await liar.run()).toMatchObject({ ok: false, status: "stopped", completed: 0 });
});

test("equal names need a number, and the number must still mean the same control", async () => {
    const w = world({
        rows: ["Edit", "Edit", "Add"],
        script: ['click "Edit"', 'click "Edit" #2\nclick "Add"\nclick "Edit" #2', 'stop "enough"'],
        press: (label, app) => void (label === "Add" && app.rows.unshift(button("Edit"))),
    });
    const result = await w.run();
    expect(w.prompts[1]).toContain("2 controls are named");
    expect(w.app.sent).toEqual(["Edit", "Add"]);
    expect(result).toMatchObject({ ok: false, error: "enough" });
    expect(w.prompts[2]).toContain("changed from 2 to 3");
});

test("a question gets an answer and never an action", async () => {
    const w = world({
        rows: ["Export", said("3 rows")],
        goal: "How many rows are there?",
        script: ['click "Export"', 'answer "Three"'],
    });
    expect(await w.run()).toMatchObject({ ok: true, status: "reported", answer: "Three", completed: 0 });
    expect(w.app.sent).toEqual([]);
});

test("a chord that the table does not know asks first, and an arrow key does not", async () => {
    const w = world({ rows: ["Row"], script: ['key "down"\nkey "cmd+backspace"'] });
    expect(await w.run()).toMatchObject({ ok: false, completed: 1 });
    expect(w.app.sent).toEqual(["key down"]);
    expect(w.questions).toMatchObject([{ steps: [{ label: "Press cmd+backspace" }] }]);
});

test("new words at step three replace steps four to eight", async () => {
    const w = world({
        rows: ["1", "2", "3", "4", "5", "6", "7", "8", "Other"],
        script: [
            ["1", "2", "3", "4", "5", "6", "7", "8"].map((name) => `click "${name}"`).join("\n"),
            'type "note 7" in "Name"\nclick "Other"\ndone',
            'click "Other"\ndone',
        ],
        press: (label) => void (label === "3" && w.live.steer("No, press the other one")),
    });
    const result = await w.run();
    expect(w.app.sent).toEqual(["1", "2", "3", "Other"]);
    expect(result).toMatchObject({ ok: true, completed: 4 });
    expect(result.steps.map((step) => step.round)).toEqual([0, 0, 0, 1, 2]);
    expect(w.prompts[1]).toContain("The user added while you worked: No, press the other one");
    expect(() => w.live.steer("more")).toThrow("Nothing to steer");
});

test.each(["Stop!", "přestaň", "nech toho"])("%s ends the run before the next step", async (words) => {
    const w = world({
        rows: ["1", "2"],
        script: ['click "1"\nclick "2"', 'click "2"'],
        press: () => w.live.steer(words),
    });
    expect(await w.run()).toMatchObject({ ok: false, status: "stopped", metrics: { requests: 1 } });
    expect(w.app.sent).toEqual(["1"]);
});

test("words that come while the model thinks start a new plan at once", async () => {
    const w = world({
        rows: ["1", "2"],
        script: [
            async ({ signal }) => {
                w.live.steer("The second one");
                await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
            },
            'click "2"\ndone',
        ],
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1, rounds: [{ held: expect.any(String) }, {}] });
    expect(w.app.sent).toEqual(["2"]);
});

test("a plan that is ready presses nothing until it is cleared, and a dropped one leaves no trace", async () => {
    for (const isKept of [true, false]) {
        const w = world({ rows: ["1", "2"], script: ['click "1"\nclick "2"\ndone'] });
        const { promise, resolve } = Promise.withResolvers<void>();
        const stop = new AbortController();
        const steps: string[] = [];
        const model = { kind: "chat", model: "p/m", share_window: true } as const;
        const goal = "Press the first one and after it the second one";
        const running = w.live.drive({ goal, model, earlier: ["Open the form"] }, stop.signal, {
            cleared: promise,
            onProgress: (progress) => {
                if (progress.kind === "step") {
                    steps.push(progress.step);
                }
            },
        });
        await Bun.sleep(30);
        expect(w.prompts[0]).toContain('THE USER ASKED BEFORE, AND IT IS OVER: "Open the form"');
        expect(w.app.sent).toEqual([]);
        if (isKept) {
            resolve();
        } else {
            stop.abort();
        }
        expect((await running).ok).toBe(isKept);
        expect(w.app.sent).toEqual(isKept ? ["1", "2"] : []);
        expect(steps).toHaveLength(isKept ? 2 : 0);
    }
});

test("a plan that is never cleared ends by its deadline, or when the session closes", async () => {
    const never = new Promise<void>(() => {});
    const model = { kind: "chat", model: "fixture", share_window: true } as const;
    for (const goal of ["scroll down", "Press the first one"]) {
        const w = world({ rows: ["1"], script: ['click "1"\ndone'] });
        const running = w.live.drive({ goal, model }, undefined, { cleared: never, clearedMs: 20 });
        const outcome = await running.then(
            (result) => (result.ok ? "" : result.error),
            (error: Error) => error.message
        );
        expect(outcome).toContain("never cleared");
        expect(w.app.sent).toEqual([]);
    }

    const w = world({ rows: ["1"], script: [] });
    const running = w.live.drive({ goal: "scroll down", model }, undefined, { cleared: never });
    w.live.close();
    await expect(running).rejects.toThrow("abort");
});

test("a plain command that is refused as busy leaves the running list in its app", async () => {
    const release = Promise.withResolvers<void>();
    const w = world({
        rows: ["1"],
        notes: [button("Bold")],
        drive: { apps: ["Notes"] },
        script: [
            async ({ onText }) => {
                onText('open "Notes"\n');
                await release.promise;
                onText('click "Bold"\ndone');
            },
        ],
    });
    const running = w.run();
    const deadline = Date.now() + 3000;
    let ended = false;
    void running.finally(() => {
        ended = true;
    });
    while (!w.notes.log.includes("see")) {
        if (ended || Date.now() > deadline) {
            throw new Error("The running list never read Notes");
        }
        await Bun.sleep(5);
    }

    await expect(w.say("scroll down")).rejects.toThrow("busy");
    release.resolve();
    expect(await running).toMatchObject({ ok: true });
    expect(w.notes.sent).toEqual(["Bold"]);
});

test("run_live starts an app that its list goes to", async () => {
    const launched: string[][] = [];
    const notes = { id: "test.notes", displayName: "Notes", path: "/Apps/Notes.app", isRunning: false, pids: [] };
    const w = world({
        rows: ["1"],
        notes: [button("Bold")],
        script: ['open "Notes"\nclick "Bold"\ndone'],
        mac(args) {
            if (args[0] === "launch-app") {
                launched.push(args);
                return { ok: true };
            }

            return args.includes("--installed")
                ? { ok: true, apps: [notes], truncated: false, roots: [] }
                : { ok: true, apps: [] };
        },
    });
    w.live.close();
    const result = await w.computer.run_live({
        session: { app: "Fixture" },
        drive: {
            goal: "Make it bold in Notes and no more",
            model: { kind: "chat", model: "fixture", share_window: true },
            picture: "never",
            apps: ["Notes"],
        },
    });
    expect(result).toMatchObject({ ok: true });
    expect(launched).toHaveLength(1);
    expect(w.notes.sent).toEqual(["Bold"]);
});

test("the screen follows a run, and Stop ends it before the next step", async () => {
    const shown: string[] = [];
    const stop = new AbortController();
    const ends: unknown[] = [];
    const w = world({
        rows: ["1", "2", "Send"],
        script: ['click "1"\nclick "Send"\nclick "2"\ndone'],
        confirm: () => {
            stop.abort(new Error("cut"));
            return "yes";
        },
        status: {
            begin: () => ({
                stopped: stop.signal,
                progress(progress) {
                    shown.push(
                        progress.kind === "step"
                            ? progress.step
                            : progress.kind === "wait"
                              ? `waits for ${progress.for}`
                              : `next ${progress.steps.at(0)}`
                    );
                },
                end: (result) => void ends.push(result),
            }),
        },
    });
    expect(await w.run()).toMatchObject({ ok: false, error: STOPPED_ON_SCREEN });
    expect(w.app.sent).toEqual(["1"]);
    expect(shown).toEqual([
        "waits for model",
        'next click "1"',
        'next click "1"',
        'click "1"',
        'next click "Send"',
        'click "Send"',
        "waits for yes",
    ]);
    expect(ends).toEqual([{ ok: false, text: STOPPED_ON_SCREEN }]);
});

const box = (label: string, value = "0"): Row => ({ role: "AXCheckBox", label, value });

test("undo does not overwrite text that a person typed while it looked at the field", async () => {
    let undoing = false;
    let sees = 0;
    const acts: string[] = [];
    const w = world({
        rows: [field("Name", "Q3")],
        goal: "Set the name to Q4",
        script: ['type "Q4" in "Name"\ndone'],
        native(args, app) {
            if (undoing && args[0] === "see" && ++sees === 3) {
                app.rows[0].value = "Q5";
            }
            if (undoing && args[0] === "act") {
                acts.push(args.join(" "));
            }
            return undefined;
        },
    });
    const result = await w.run();
    undoing = true;
    const undone = await w.live.undo(result.changes);
    expect(undone.rows).toMatchObject([{ state: "kept", reason: "The field was changed again after the drive." }]);
    expect(acts).toEqual([]);
    expect(w.app.rows[0].value).toBe("Q5");
});

test("an undo that was sent and did not take is not called kept", async () => {
    let undoing = false;
    const w = world({
        rows: [box("Sounds")],
        goal: "Flip the sounds",
        script: ['click "Sounds"\ndone'],
        press(_, app) {
            if (undoing) {
                app.rows[0].value = "1";
            }
        },
    });
    const result = await w.run();
    undoing = true;
    const undone = await w.live.undo(result.changes);
    expect(undone).toMatchObject({ ok: false, rows: [{ state: "unknown" }] });
});

test("undo puts five changes back, and names the message that is gone", async () => {
    const w = world({
        rows: [field("Name", "Q3"), field("Note"), box("Sounds"), box("Badges", "1"), field("City", "Brno"), "Send"],
        goal: "Set the name to Q4, the note to Hello, the city to Prague, flip both switches and send it",
        script: [
            [
                'type "Q4" in "Name"',
                'type "Hello" in "Note"',
                'click "Sounds"',
                'click "Badges"',
                'type "Prague" in "City"',
                'click "Send"',
                "done",
            ].join("\n"),
        ],
        confirm: () => "yes",
    });
    const before = structuredClone(w.app.rows);
    const result = await w.run();
    expect(result.ok).toBe(true);
    expect(w.app.rows).not.toEqual(before);
    const changes = result.changes;
    const undone = await w.live.undo(changes);
    expect(w.app.rows).toEqual(before);
    expect(undone.ok).toBe(false);
    expect(undone.rows.map((row) => row.state)).toEqual(["kept", "back", "back", "back", "back", "back"]);
    expect(undone.rows[0]).toMatchObject({
        change: { step: 'Click "Send"' },
        reason: "This step has no safe opposite.",
    });
});

test("undo leaves a value that a person changed afterwards", async () => {
    const w = world({ rows: [field("Name", "Q3")], goal: "Set the name to Q4", script: ['type "Q4" in "Name"\ndone'] });
    const result = await w.run();
    w.app.rows[0].value = "Q5";
    const undone = await w.live.undo(result.changes);
    expect(undone.rows).toMatchObject([{ state: "kept", reason: "The field was changed again after the drive." }]);
    expect(w.app.rows[0].value).toBe("Q5");
});

test("the window of a private app is never described to a model", async () => {
    const w = world({ rows: ["Export"], script: ['click "Export"'], appName: "Bitwarden" });
    expect(await w.run()).toMatchObject({ ok: false, error: expect.stringContaining("Bitwarden is a private app") });
    expect(w.prompts).toEqual([]);
    expect(w.app.sent).toEqual([]);
});

test("a check outside the window ends the run, and the model hears why it does not pass yet", async () => {
    const file = join(tmpdir(), `live-queue-${crypto.randomUUID()}.txt`);
    const w = world({
        rows: ["Export", "Save"],
        script: ['click "Export"\ndone', 'click "Save"\nclick "Export"'],
        drive: { until: { kind: "file", path: file, contains: "saved" } },
        press(label) {
            if (label === "Save") {
                writeFileSync(file, "saved");
            }
        },
        timeoutMs: 2000,
    });
    try {
        expect(await w.run()).toMatchObject({
            ok: true,
            status: "verified",
            verifiedBy: "check",
            check: { passed: true, output: "saved" },
        });
    } finally {
        rmSync(file, { force: true });
    }
    expect(w.prompts[1]).toContain("You wrote done, but the file does not exist.");
});

const sheet = (...rows: Row[]): Row[] => [
    { role: "AXSheet", label: "Save changes?", modal: true },
    ...rows.map((row) => ({ ...row, depth: 2 })),
];

test("a sheet has the window to itself, and the list goes on behind it when it is gone", async () => {
    const w = world({
        rows: ["Close document", "Export"],
        script: ['click "Export"\nclick "Keep"\nclick "Export"\ndone'],
        press(label, app) {
            if (label === "Export" && app.sent.length === 1) {
                app.rows.push(...sheet(button("Keep"), button("Export")));
            }
            if (label === "Keep") {
                app.rows.splice(2);
            }
        },
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 3 });
    expect(w.app.sent).toEqual(["Export", "Keep", "Export"]);
});

test("a planner that reads a dialog sees nothing behind it", async () => {
    const w = world({ rows: ["Export", ...sheet(button("Keep"))], script: ['click "Export"', 'click "Keep"\ndone'] });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1 });
    expect(w.prompts[0]).toContain("A dialog is open.");
    expect(w.prompts[0]).not.toContain('button "Export"');
    expect(w.app.sent).toEqual(["Keep"]);
});

test("the hands go to the window that a step opened, and back when it closes", async () => {
    const w = world({
        rows: ["New", "Next"],
        goal: "Create a note named Lunch",
        script: ['click "New"\ntype "Lunch" in "Title"\nclick "Create"\nclick "Next"\ndone'],
        press(label, app) {
            if (label === "New") {
                app.others.push({ id: 11, title: "New note", rows: [field("Title"), button("Create")] });
            }
            if (label === "Create") {
                app.others = [];
            }
        },
    });
    const result = await w.run();
    expect(result).toMatchObject({ ok: true, completed: 4, state: { window: { id: 10 } } });
    expect(w.app.sent).toEqual(["New", "Title=Lunch", "Create", "Next"]);
    // Undo works in the first window, so it says where the text of the other one is.
    const undone = await w.live.undo(result.changes);
    expect(undone.rows.at(-2)).toMatchObject({
        change: { kind: "text", where: '"New note" of Fixture' },
        state: "kept",
    });
});

test("a goal that closes the last window is done, and a step after it stops the run", async () => {
    const gone = { ok: false, refusal: "window_gone", error: "the window closed", windows: [] };
    const close = (rest: string) => {
        const w = world({
            rows: ["Leave"],
            script: [`click "Leave"\n${rest}`],
            native: ([command]) => (command === "see" && w.app.sent.length ? gone : undefined),
        });
        return w.run();
    };
    expect(await close("done")).toMatchObject({ ok: true, status: "reported", completed: 1 });
    expect(await close('click "Next"\ndone')).toMatchObject({
        ok: false,
        completed: 1,
        error: "The window closed, and the app has no other one.",
    });
});

test("a window that the user opens does not pull the hands away, and window goes there", async () => {
    const w = world({
        rows: ["Export"],
        script: [
            async () => {
                w.app.others.push({ id: 11, title: "Report – March", rows: [button("Print")] });
                return "look";
            },
            'window "report"\nclick "Print"\ndone',
        ],
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 2 });
    expect(w.prompts[1]).toContain('OTHER WINDOWS: "Report – March"');
    expect(w.prompts[1]).toContain('button "Export"');
    expect(w.app.sent).toEqual(["Print"]);
});

test("a menu item runs by its path, a wrong one names the choices, and Delete asks first", async () => {
    const w = world({
        rows: ["Row"],
        menus: ["File > Export…", "Edit > Delete"],
        script: ['menu "File > Print"', 'menu "File > Export"\nmenu "Edit > Delete"\ndone'],
    });
    expect(await w.run()).toMatchObject({ ok: false, completed: 1 });
    expect(w.prompts[1]).toContain('There is: "File > Export…", "Edit > Delete".');
    expect(w.app.sent).toEqual(["menu File > Export…"]);
    expect(w.questions).toMatchObject([{ steps: [{ label: 'Choose "Edit > Delete" in the menu' }] }]);
});

test("names without an action are dragged and opened with the mouse, and a drag to the trash asks", async () => {
    const w = world({
        rows: [said("Report"), said("Archive"), said("Trash")],
        script: ['drag "Report" to "Archive"\ndouble click "Archive"\ndrag "Report" to "Trash"'],
    });
    expect(await w.run()).toMatchObject({ ok: false, completed: 2 });
    expect(w.app.sent).toEqual(["drag 60,18 to 60,38", "double Archive"]);
    const once = world({ rows: ["Invoice 1"], script: ['double click "Invoice 1"\ndone'] });
    await once.run();
    // The row is a button, which a double click would press twice.
    expect(once.app.sent).toEqual(["Invoice 1"]);
    expect(w.questions).toMatchObject([{ steps: [{ label: 'Drag "Report" to "Trash"' }] }]);
});

test("a click with the mouse right after a quick press takes the control of the new window state", async () => {
    const w = world({
        rows: ["Refresh", said("Report"), said("Archive")],
        script: ['click "Refresh"\ncmd click "Archive"\nright click "Report"\ncmd click "Refresh"', "done"],
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 3 });
    expect(w.app.sent).toEqual(["Refresh", "cmd Archive", "right Report"]);
    expect(w.prompts[1]).toContain('"Refresh" is a button, and it takes only a plain click.');
});

test("when presses the moment its text is there, and never something that needs a yes", async () => {
    let waits = 0;
    const w = world({
        rows: ["Join", "Send"],
        script: ['when "Your turn" click "Send"', 'when "Your turn" click "Join"\ndone'],
        native(args, app) {
            if (args[0] === "react" && ++waits === 2) {
                app.rows.push(said("Your turn now"));
            }
            return undefined;
        },
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1, steps: [{}, { via: "react", reactMs: 4 }] });
    expect(w.prompts[1]).toContain('"Send" needs a yes from the user');
    expect(w.app.sent).toEqual(["Join"]);
});

test("when also sees the text that a new window brings", async () => {
    const w = world({
        rows: ["Open report"],
        script: ['click "Open report"\nwhen "Report" click "Mark as read"\ndone'],
        // The control is not there yet, so no native wait runs. The window comes while the run waits.
        press: (label, app) =>
            void (
                label === "Open report" &&
                setTimeout(() => app.others.push({ id: 11, title: "Report", rows: [button("Mark as read")] }), 50)
            ),
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 2, metrics: { requests: 1 } });
    expect(w.app.sent).toEqual(["Open report", "Mark as read"]);
});

test("new words end a wait for something that never comes", async () => {
    let waits = 0;
    const w = world({
        rows: ["Join"],
        script: ['when "Your turn" click "Join"'],
        native: (args) => void (args[0] === "react" && ++waits === 3 && w.live.steer("stop")),
    });
    expect(await w.run()).toMatchObject({ ok: false, error: "The user said: stop", metrics: { requests: 1 } });
    expect(w.app.sent).toEqual([]);
});

test("a text goes to another app, and the planner reads only its length", async () => {
    const w = world({
        rows: [field("Address", "Dlouhá 12, Brno"), field("Heslo", "x")],
        notes: [field("Body"), button("Bold")],
        script: ['copy "Address"\nopen "Notes"\npaste in "Body"\nlook', 'open "Mail"', 'copy "Heslo"'],
        drive: { apps: ["Notes"] },
    });
    await w.run();
    expect(w.notes.sent).toEqual(["Body=Dlouhá 12, Brno"]);
    expect(w.prompts[1]).toContain('KEPT TEXT: 15 characters from "Address"');
    expect(w.prompts[1]).toContain('APPS: "Notes"');
    expect(w.prompts[2]).toContain("This run may go only to Fixture, Notes.");
});

test("an answer that was written before the other app was seen does not count", async () => {
    const w = world({
        rows: ["Open"],
        notes: [button("Shopping list")],
        goal: "What is in Notes?",
        script: ['open "Notes"\nanswer "Nothing"', 'click "Shopping list"\nanswer "A list"', 'answer "Shopping list"'],
        drive: { apps: ["Notes"] },
    });
    expect(await w.run()).toMatchObject({ ok: true, answer: "Shopping list", metrics: { requests: 3, actions: 0 } });
    expect(w.prompts[1]).toContain("Shopping list");
    expect(w.notes.sent).toEqual([]);
});

test("a secret is not copied, and another app needs a word of the caller", async () => {
    const w = world({ rows: [field("Heslo", "x")], script: ['copy "Heslo"', 'open "Notes"', 'paste in "Heslo"'] });
    expect((await w.run()).ok).toBe(false);
    expect(w.prompts[1]).toContain("Only the user copies it");
    expect(w.prompts[2]).toContain("This run works in one app");
});

test("a question can be answered with a place, and nothing is pressed", async () => {
    const w = world({ rows: ["Export"], goal: "Where is the export?", script: ['show "Export"\nanswer "Here"'] });
    const result = await w.run();
    expect(result).toMatchObject({ ok: true, answer: "Here", metrics: { actions: 0 } });
    expect(result.shown).toMatchObject([{ name: "Export", bounds: { x: 10, y: 10 } }]);
    expect(w.app.log).toContain("show Export");
    expect(w.app.sent).toEqual([]);
});

test("a long text is put back whole or not at all", async () => {
    const long = "a".repeat(900);
    const w = world({
        rows: [field("Note", long), field("Huge", "b".repeat(17_000))],
        goal: "Write Hi",
        script: ['type "Hi" in "Note"\ntype "Hi" in "Huge"\ndone'],
    });
    const undone = await w.live.undo((await w.run()).changes);
    expect(undone.rows.map((row) => row.state)).toEqual(["kept", "back"]);
    expect(w.app.rows[0].value).toBe(long);
});

test("a window counts from the moment the screen shows it, and a longer title is not the one that comes", async () => {
    let reads = 0;
    const w = world({
        rows: ["Open"],
        script: ['click "Open"\nwindow "Report"\nclick "Read"\ndone'],
        press: (label) => void (label === "Open" && setTimeout(() => w.app.others.push(report), 60)),
        native: (args) =>
            args.includes("11") && args[0] === "see" && reads++ < 2
                ? { ok: false, refusal: "window_gone", error: "not on the screen", windows: listed }
                : undefined,
    });
    const report = { id: 11, title: "Report", rows: [button("Read")] };
    const size = { modal: false, secondary: false, width: 400, height: 1000 };
    const listed = [
        { windowId: 10, title: "Reports of March", ...size },
        { windowId: 11, title: "Report", ...size },
    ];
    w.app.others.push({ id: 12, title: "Reports of April", rows: [] });
    expect(await w.run()).toMatchObject({ ok: true, completed: 3 });
    expect(w.app.sent).toEqual(["Open", "Read"]);
});

test("a plain command runs at once, and no model is asked", async () => {
    const w = world({ rows: ["Save", "Delete"], menus: ["File > Export as PDF…"], script: [] });
    expect(await w.say("click Save")).toMatchObject({
        ok: true,
        pace: "instant",
        metrics: { requests: 0, actions: 1 },
    });
    expect(await w.say("další karta")).toMatchObject({ ok: true, pace: "instant" });
    expect(await w.say("again")).toMatchObject({ ok: true, pace: "instant" });
    expect(await w.say("Export as PDF")).toMatchObject({ ok: true, pace: "instant" });
    expect(w.app.sent).toEqual(["Save", "key ctrl,tab", "key ctrl,tab", "menu File > Export as PDF…"]);
    expect(w.prompts).toEqual([]);
});

test("a command whose name is not in the window goes to the planner, and nothing was sent before", async () => {
    const w = world({ rows: ["Save"], script: ['click "Save"\ndone'] });
    expect(await w.say("click Save and close the window")).toMatchObject({ ok: true, pace: "queue", completed: 1 });
    expect(w.app.sent).toEqual(["Save"]);
    expect(w.prompts).toHaveLength(1);
});

test("a plain command that cannot be undone still waits for a yes", async () => {
    const w = world({ rows: ["Delete"], script: [] });
    expect(await w.say("click Delete")).toMatchObject({ ok: false, status: "stopped" });
    expect(w.app.sent).toEqual([]);
    expect(w.questions).toHaveLength(1);
});

test("a key that does not exist is a mistake of one step, and the planner writes another one", async () => {
    const w = world({
        rows: ["Save"],
        script: ['key "cmd+f"', 'click "Save"\ndone'],
        native: (args) =>
            args[0] === "act" && args.includes("--keys")
                ? {
                      ok: false,
                      dispatchState: "not_started",
                      refusal: "invalid_arguments",
                      error: "key requires exactly one supported key",
                  }
                : undefined,
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1, metrics: { requests: 2 } });
    expect(w.prompts[1]).toContain("one supported key");
    expect(w.app.sent).toEqual(["Save"]);
});

test("a window that never stands still is worked by its names, without a picture", async () => {
    const w = world({
        rows: ["Save"],
        script: ['click "Save"\ndone'],
        drive: { picture: "always" },
        native: (args) =>
            args[0] === "see" && !args.includes("--no-image")
                ? { ok: false, error: "UI changed during observation; run see again" }
                : undefined,
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1 });
    expect(w.pictures).toEqual([false]);
    expect(w.prompts[0]).toContain("there is no picture");
});

/** A white picture of the pretend window. */
async function withPicture(use: (screenshot: string, root: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "live-queue-"));
    try {
        const screenshot = join(root, "window.png");
        writeFileSync(screenshot, await solidPng({ width: 400, height: 1000, color: [255, 255, 255] }));
        await use(screenshot, root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

test("look costs no second reply while the model has the picture of this window, and one after a step", async () => {
    await withPicture(async (screenshot) => {
        const w = world({
            rows: ["Save", "Print"],
            script: ['look\nclick "Save"\nlook', 'click "Print"\ndone'],
            screenshot,
            drive: { picture: "always" },
        });
        expect(await w.run()).toMatchObject({ ok: true, completed: 2, metrics: { requests: 2 } });
        expect(w.pictures).toEqual([true, true]);
    });
});

test("a look at another app gives its names first, and a picture only when the planner asks again", async () => {
    await withPicture(async (screenshot) => {
        const w = world({
            rows: ["Open"],
            notes: [button("Shopping list")],
            script: ['open "Notes"\nlook', "look", "done"],
            screenshot,
            drive: { apps: ["Notes"], picture: "auto" },
        });
        expect(await w.run()).toMatchObject({ ok: true });
        expect(w.prompts[1]).toContain("Shopping list");
        expect(w.pictures).toEqual([false, false, true]);
    });
});

test("done right after a drop at a place in the picture gets one more look, and only one", async () => {
    await withPicture(async (screenshot) => {
        const w = world({
            rows: ["Save"],
            script: [
                "drag point 100 100 to point 500 500\ndone",
                "drag point 500 500 to point 700 500\ndone",
                'stop "a third look"',
            ],
            screenshot,
            drive: { picture: "always" },
        });
        expect(await w.run()).toMatchObject({ ok: true, completed: 2, metrics: { requests: 2, actions: 2 } });
        expect(w.prompts[1]).toContain("PROBLEM: The last drag is over");
    });
});

test("a guide has one line for each step that ran, and a marked picture for each control", async () => {
    await withPicture(async (screenshot, root) => {
        const guide = join(root, "guide");
        const script = ['click "Nope"', 'type "Q4" in "Name"\nclick "Save"\nexpect "Saved"\ndone'];
        const w = world({
            rows: [field("Name"), "Save"],
            goal: "Save *it* as Q4",
            script,
            screenshot,
            drive: { guide },
            press: (_, app) => void app.rows.push(said("Saved")),
        });
        const result = await w.run();
        expect(result).toMatchObject({ ok: true, guide: { file: join(guide, "guide.md"), steps: 3, pictures: 2 } });
        const text = readFileSync(join(guide, "guide.md"), "utf8");
        expect(text).toStartWith("# Save \\*it\\* as Q4\n");
        expect(text.match(/^\d+\. .*/gm)).toEqual([
            '1. Type \\"Q4\\" in \\"Name\\"',
            '2. Click \\"Save\\"',
            '3. Check that \\"Saved\\" is there',
        ]);
        expect(readdirSync(guide).sort()).toEqual(["guide.md", "step-1.png", "step-2.png"]);
        const { loadImage, createCanvas } = await import("@napi-rs/canvas");
        const canvas = createCanvas(400, 1000);
        const context = canvas.getContext("2d");
        context.drawImage(await loadImage(join(guide, "step-2.png")), 0, 0);
        // "Save" is the second row: x 10 to 110, y 30 to 46.
        const [, green] = context.getImageData(60, 24, 1, 1).data;
        expect(green).toBeLessThan(200);
        expect(context.getImageData(300, 500, 1, 1).data[1]).toBe(255);

        const again = world({ rows: ["Save"], script: ['click "Save"\ndone'], screenshot, drive: { guide } });
        await expect(again.run()).rejects.toThrow("not empty");
        expect(again.app.sent).toEqual([]);
    });
});

test("a list without done asks again, and says that its steps are over although the window looks the same", async () => {
    const w = world({ rows: ["Beep"], goal: "Press Beep once", script: ['click "Beep"', "done"] });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1, metrics: { requests: 2, actions: 1 } });
    expect(w.prompts[1]).toContain(
        'STEPS THAT RAN:\nclick "Beep"\nEach of these steps ran, also when the window looks the same.'
    );
});

describe("a switch on another tab", () => {
    const week = { role: "AXCheckBox", label: "Show week numbers", value: "0" };
    const play = async (goal: string, script: World["script"]) => {
        const w = world({
            rows: ["Mail", "Calendar"],
            goal,
            script,
            press(label, app) {
                if (label === "Calendar") {
                    app.rows = [button("Mail"), button("Calendar"), { ...week }];
                }
            },
        });
        return { result: await w.run(), w };
    };
    const goal = "Open the Calendar tab and turn on Show week numbers.";

    test("done is not believed while the goal names a control that came up later and no step used", async () => {
        const { result, w } = await play(goal, ['click "Calendar"\ndone', 'click "Show week numbers"\ndone']);
        expect(result).toMatchObject({ ok: true, completed: 2, metrics: { requests: 2 } });
        expect(w.app.rows[2].value).toBe("1");
        expect(w.prompts[1]).toContain('but the goal names "Show week numbers"');
        // A planner that says done again has a reason.
        const again = await play(goal, ['click "Calendar"\ndone', "done"]);
        expect(again.result).toMatchObject({ ok: true, completed: 1, metrics: { requests: 2 } });
        const other = await play("Open the Calendar tab.", ['click "Calendar"\ndone']);
        expect(other.result).toMatchObject({ ok: true, metrics: { requests: 1 } });
    });

    test("a later list does not put the switch back that this run pressed", async () => {
        const press = 'click "Show week numbers"';
        const { result, w } = await play(goal, [`click "Calendar"\n${press}`, `${press}\ndone`, "done"]);
        expect(result).toMatchObject({ ok: true, completed: 2, metrics: { requests: 3, actions: 2 } });
        expect(w.app.rows[2].value).toBe("1");
        expect(w.prompts[2]).toContain('"Show week numbers" is on now, because this run pressed it.');
        // One list may do it, and so may a planner that writes it again after it read why it was held.
        const both = await play("Turn Show week numbers on and off", [`click "Calendar"\n${press}\n${press}\ndone`]);
        expect(both.w.app.rows[2].value).toBe("0");
        const meant = await play(goal, [`click "Calendar"\n${press}`, press, `${press}\ndone`]);
        expect(meant.result.ok).toBe(true);
        expect(meant.w.app.rows[2].value).toBe("0");
    });
});

test("a goal that was done runs again without a model, and a changed window goes back to it", async () => {
    const memory = filePlanMemory(new Storage(`control-queue-${process.pid}`));
    const play = async (rows: World["rows"], script: World["script"], said = "Network settings") => {
        const w = world({
            rows,
            goal: "Open Network",
            script,
            memory,
            drive: { until: { target: { label: "Network settings" } } },
            press: (label, app) => {
                app.rows = label === "Network" ? [button("Network"), { role: "AXStaticText", label: said }] : app.rows;
            },
        });
        return { result: await w.run(), w };
    };
    const first = await play(["Mail", "Network"], ['click "Network"\ndone']);
    expect(first.result).toMatchObject({ status: "verified", metrics: { requests: 1 } });

    const second = await play(["Mail", "Network", "3 new"], []);
    expect(second.result).toMatchObject({ status: "verified", metrics: { requests: 0, actions: 1 } });
    expect(second.result.rounds).toMatchObject([{ remembered: true, promptChars: 0 }]);
    expect(second.w.app.sent).toEqual(["Network"]);

    // An update of the app gave the button another name.
    const third = await play(["Mail", "Network & Internet"], ['stop "The names are new."']);
    expect(third.result).toMatchObject({
        ok: false,
        error: "The names are new.",
        metrics: { requests: 1, actions: 0 },
    });
    expect(third.w.prompts[0]).toContain('PROBLEM: There is no control named "Network"');
    expect((await play(["Mail", "Network"], ['click "Network"\ndone'])).result.metrics.requests).toBe(1);
});

test("a goal that took two lists is one list from memory, and a run with a failed step is not kept", async () => {
    const memory = filePlanMemory(new Storage(`control-lists-${process.pid}`));
    const play = async (script: World["script"], goal = "Press Left, then Right") => {
        const w = world({
            rows: ["Left", "Right"],
            goal,
            script,
            memory,
            drive: { until: { target: { label: "Right was pressed" } } },
            press: (label, app) => void (label === "Right" && app.rows.push(said("Right was pressed"))),
        });
        return { result: await w.run(), w };
    };
    expect((await play(['click "Left"', 'click "Right"\ndone'])).result).toMatchObject({ metrics: { requests: 2 } });
    const second = await play([]);
    expect(second.result).toMatchObject({ status: "verified", metrics: { requests: 0 } });
    expect(second.w.app.sent).toEqual(["Left", "Right"]);

    const talk = ['click "Right"\nNow "Right" is pressed.'];
    expect((await play(talk, "Press Right now")).result).toMatchObject({ ok: true, metrics: { requests: 1 } });
    expect((await play([], "Press Right now")).result).toMatchObject({ ok: true, metrics: { requests: 0 } });

    const detour = ['click "Middle"', 'click "Right"\ndone'];
    expect((await play(detour, "Press Right")).result).toMatchObject({ ok: true, metrics: { requests: 2 } });
    expect((await play(detour, "Press Right")).result).toMatchObject({ ok: true, metrics: { requests: 2 } });
});

test("a remembered switch is pressed only when it is as it was", async () => {
    const memory = filePlanMemory(new Storage(`control-switch-${process.pid}`));
    const play = async (value: string, script: World["script"]) => {
        const w = world({
            rows: [{ role: "AXCheckBox", label: "Sounds", value }, "Later"],
            goal: "Turn on Sounds. Finish when Sounds are on appears.",
            script,
            memory,
            press: (_, app) => void app.rows.push(said("Sounds are on")),
        });
        return { result: await w.run(), w };
    };
    expect((await play("0", ['click "Sounds"\ndone'])).result).toMatchObject({ status: "verified" });
    expect((await play("0", [])).result).toMatchObject({ status: "verified", metrics: { requests: 0 } });
    const on = await play("1", ['stop "It is on."']);
    expect(on.w.app.sent).toEqual([]);
    expect(on.w.prompts[0]).toContain('"Sounds" is on already');
});

test("a card that failed is named, and not as a cancelled run", async () => {
    const w = world({
        rows: ["Send"],
        script: ['click "Send"'],
        confirm: () => ({ answer: "no", reason: "cancelled", dropped: [], error: "The card gave no answer: boom" }),
    });
    expect(await w.run()).toMatchObject({
        ok: false,
        error: 'The question could not be answered: Click "Send". The card gave no answer: boom',
    });
    expect(w.app.sent).toEqual([]);
});

test("a switch that was pressed after a question is not put back by a later list", async () => {
    const w = world({
        rows: [{ role: "AXCheckBox", label: "Sync", value: "0" }],
        script: ['confirm "Turn it on?" click "Sync"', 'click "Sync"\ndone', 'stop "enough"'],
        confirm: () => "yes",
    });
    await w.run();
    expect(w.app.sent).toEqual(["Sync"]);
    expect(w.prompts[2]).toContain("this run pressed it");
});

test.each([
    ['click "Send"\ndone', 'Click "Send"'],
    ['key "down"\ndone', "Press down"],
])("a step that makes the condition true is still a change: %s", async (script, step) => {
    const sent = (_: string, app: App) => void app.rows.push(said("Sent"));
    const w = world({
        rows: ["Send"],
        script: [script],
        press: sent,
        confirm: () => "yes",
        native(args, app) {
            if (args[0] === "act" && flag(args, "--keys")) {
                sent("", app);
            }
            return undefined;
        },
        drive: { until: { target: { label: "Sent" } } },
    });
    expect(await w.run()).toMatchObject({ ok: true, status: "verified", changes: [{ kind: "other", step }] });
});

test("a yes to a key counts only while the focus is where the question said", async () => {
    const rows = (focus: string): Row[] => [
        { ...button("Report A"), focused: focus === "A" },
        { ...button("Report B"), focused: focus === "B" },
    ];
    const w = world({
        rows: rows("A"),
        script: ['key "cmd+backspace"', 'stop "moved"'],
        confirm(_, app) {
            app.rows.splice(0, 2, ...rows("B"));
            return "yes";
        },
    });
    expect(await w.run()).toMatchObject({ ok: false, completed: 0 });
    expect(w.app.sent).toEqual([]);
    expect(w.prompts[1]).toContain("the focus or the selection changed");
});

test("a yes to a click or a text counts only for the rows that were selected", async () => {
    for (const step of ['click "Delete"', 'confirm "Write it?" type "Q4" in "Name"']) {
        const rows = (selected: string): Row[] => [
            { ...button("Report A"), selected: selected === "A" },
            { ...button("Report B"), selected: selected === "B" },
        ];
        const w = world({
            rows: [...rows("A"), button("Delete"), field("Name")],
            goal: "Write Q4 and delete",
            script: [step, 'stop "moved"'],
            confirm(_, app) {
                app.rows.splice(0, 2, ...rows("B"));
                return "yes";
            },
        });
        expect(await w.run()).toMatchObject({ ok: false, completed: 0 });
        expect(w.app.sent).toEqual([]);
        expect(w.app.rows[3].value).toBe("");
        expect(w.prompts[1]).toContain("the focus or the selection changed");
    }
});

test("a yes to a drag counts only for the two ends that were shown", async () => {
    for (const [end, name] of [
        [0, "Report"],
        [1, "Trash"],
    ] as const) {
        const w = world({
            rows: [said("Report"), said("Trash")],
            script: ['drag "Report" to "Trash"', 'stop "replaced"'],
            confirm(_, app) {
                app.rows.splice(end, 1, { ...said(name), id: "another" });
                return "yes";
            },
        });
        expect(await w.run()).toMatchObject({ ok: false, completed: 0 });
        expect(w.app.sent).toEqual([]);
        expect(w.prompts[1]).toContain("the control changed while the user decided");
    }
});

test("a start of a drag that is replaced while the end is searched for gets nothing", async () => {
    const w = world({
        rows: [said("Report"), said("Trash")],
        script: ['drag "Report" to "Trash"', 'stop "replaced"'],
        confirm(_, app) {
            app.rows.splice(1, 1);
            setTimeout(() => app.rows.splice(0, 1, { ...said("Report"), id: "another" }, said("Trash")), 60);
            return "yes";
        },
    });
    expect(await w.run()).toMatchObject({ ok: false, completed: 0 });
    expect(w.app.sent).toEqual([]);
    expect(w.prompts[1]).toContain("the control changed while the user decided");
});

test("an answer is no proof when the caller asked for one", async () => {
    const file = join(tmpdir(), `live-queue-${crypto.randomUUID()}.txt`);
    const w = world({
        rows: ["Export"],
        script: ['answer "Done"', 'stop "no"'],
        drive: { until: { kind: "file", path: file, contains: "saved" } },
        timeoutMs: 2000,
    });
    expect(await w.run()).toMatchObject({ ok: false });
    expect(w.prompts[1]).toContain("You wrote answer, but the file does not exist.");
});

test("a yes to a menu item or a key counts only for the rows that were selected", async () => {
    for (const step of ['menu "Edit > Delete"', 'key "cmd+backspace"']) {
        const rows = (selected: string): Row[] => [
            { ...button("Report A"), selected: selected === "A" },
            { ...button("Report B"), selected: selected === "B" },
        ];
        const w = world({
            rows: rows("A"),
            menus: ["Edit > Delete"],
            script: [step, 'stop "moved"'],
            confirm(_, app) {
                app.rows.splice(0, 2, ...rows("B"));
                return "yes";
            },
        });
        expect(await w.run()).toMatchObject({ ok: false, completed: 0 });
        expect(w.app.sent).toEqual([]);
        expect(w.prompts[1]).toContain("the focus or the selection changed");
    }
});

test("after a takeover a key does not go to another focus", async () => {
    let isRefused = false;
    const w = world({
        rows: [{ ...button("Report A"), focused: true }, button("Report B")],
        script: ['key "down"', 'stop "moved"'],
        native(args, app) {
            if (args[0] === "act" && !isRefused) {
                isRefused = true;
                app.rows.splice(0, 2, button("Report A"), { ...button("Report B"), focused: true });
                return { ok: false, dispatchState: "not_started", refusal: "user_takeover", error: "typing" };
            }
            return undefined;
        },
    });
    await w.run();
    expect(w.app.sent).toEqual([]);
    expect(w.prompts[1]).toContain("the focus or the selection changed");
});

test("a yes to a text counts only for the field that was shown", async () => {
    const w = world({
        rows: [field("Name")],
        goal: "Write Q4",
        script: ['confirm "Write it?" type "Q4" in "Name"', 'stop "changed"'],
        confirm(_, app) {
            app.rows.splice(0, 1, { ...field("Name"), id: "another" });
            return "yes";
        },
    });
    expect(await w.run()).toMatchObject({ ok: false, completed: 0 });
    expect(w.app.sent).toEqual([]);
});

test("a scroll with a question asks once and still goes on until the text is there", async () => {
    const w = world({
        ...longList(),
        script: ['confirm "Scroll?" scroll down in "Invoices" until "Invoice 17"\ndone'],
        confirm: () => "yes",
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1 });
    expect(w.app.sent).toEqual(["scroll", "scroll", "scroll"]);
    expect(w.questions).toHaveLength(1);
});

test.each(["resume", "stop"] as const)("a takeover before a drag follows the setting %s", async (takeover) => {
    let isRefused = false;
    const w = world({
        rows: [said("Report"), said("Archive")],
        script: ['drag "Report" to "Archive"\ndone'],
        drive: { takeover },
        native(args) {
            if (args[0] === "act" && !isRefused) {
                isRefused = true;
                return { ok: false, dispatchState: "not_started", refusal: "user_takeover", error: "typing" };
            }
            return undefined;
        },
    });
    const result = await w.run();
    if (takeover === "resume") {
        expect(result).toMatchObject({ ok: true, completed: 1, metrics: { requests: 1 } });
        expect(w.app.sent).toHaveLength(1);
    } else {
        expect(result).toMatchObject({ ok: false, error: "The user took over.", metrics: { requests: 1 } });
        expect(w.app.sent).toEqual([]);
    }
});

test("a refused drag is tried again with the places of the window as it is then", async () => {
    let isRefused = false;
    const w = world({
        rows: [said("Report"), said("Archive")],
        script: ['drag "Report" to "Archive"\ndone'],
        native(args, app) {
            if (args[0] === "act" && !isRefused) {
                isRefused = true;
                app.rows.unshift(said("New"));
                return { ok: false, dispatchState: "not_started", refusal: "tap_changed", error: "it moved" };
            }
            return undefined;
        },
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 1 });
    expect(w.app.sent).toEqual(["drag 60,38 to 60,58"]);
});

test("when never presses a control that is risky by what is behind its name", async () => {
    const w = world({
        rows: [{ ...button("OK"), id: "delete-account" }, said("Ready")],
        script: ['when "Ready" click "OK"', 'stop "no"'],
    });
    await w.run();
    expect(w.app.sent).toEqual([]);
    expect(w.prompts[1]).toContain('"OK" needs a yes from the user');
});

test("when tells the native side which kind of control it may press, and counts one action for a new window", async () => {
    let waits = 0;
    const asked: string[][] = [];
    const w = world({
        rows: ["Open report", { ...button("Mark as read"), id: "read" }],
        script: ['click "Open report"\nwhen "Report" click "Mark as read"\ndone'],
        drive: { max_actions: 2 },
        native(args, app) {
            if (args[0] !== "react") {
                return undefined;
            }
            asked.push(args);
            if (++waits === 2) {
                app.others.push({ id: 11, title: "Report", rows: [button("Mark as read")] });
            }
            return { ok: true, fired: false };
        },
    });
    expect(await w.run()).toMatchObject({ ok: true, completed: 2, metrics: { actions: 2 } });
    expect(asked[0].slice(-6)).toEqual(["--role", "AXButton", "--identifier", "read", "--element", "2"]);
});

test("a control that is replaced while when waits is checked again before it is pressed", async () => {
    const w = world({
        rows: [button("OK")],
        script: ['when "Ready" click "OK"', 'stop "asks first"'],
        native(args, app) {
            if (args[0] !== "react") {
                return undefined;
            }
            app.rows.splice(0, 1, said("Ready"), { ...button("OK"), id: "deleteAccount" });
            return { ok: true, fired: false, replaced: true };
        },
    });
    await w.run();
    expect(w.app.sent).toEqual([]);
    expect(w.prompts[1]).toContain('"OK" needs a yes from the user');
});

test.each(["done", 'answer "Done"'])("words that come while the last line settles are not lost: %s", async (last) => {
    let isSaid = false;
    const w = world({
        rows: ["1", "2"],
        script: [`click "1"\n${last}`, 'click "2"\ndone'],
        native(args, app) {
            if (args[0] === "see" && app.sent.length === 1 && !isSaid) {
                isSaid = true;
                w.live.steer("Also the second one");
            }
            return undefined;
        },
    });
    await w.run();
    expect(w.app.sent).toEqual(["1", "2"]);
});

test("words that nobody can act on any more are named, and later ones are refused", async () => {
    let isClosed = false;
    const w = world({
        rows: ["Shut"],
        script: ['click "Shut"\ndone'],
        press: () => {
            isClosed = true;
        },
        native(args) {
            if (args[0] === "see" && isClosed) {
                w.live.steer("Wait, the other one");
                return { ok: false, refusal: "window_gone", error: "the window closed", windows: [] };
            }
            return undefined;
        },
    });
    expect(await w.run()).toMatchObject({
        ok: false,
        error: "The run ended before it could take these words: Wait, the other one",
    });
    expect(() => w.live.steer("more")).toThrow("Nothing to steer");
});

test("the check of the caller is asked after the last window closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-queue-closed-"));
    const saved = join(dir, "saved");
    let isClosed = false;
    const w = world({
        rows: ["Shut"],
        script: ['click "Shut"\ndone'],
        press: () => {
            isClosed = true;
            setTimeout(() => writeFileSync(saved, "yes"), 100);
        },
        native: (args) =>
            args[0] === "see" && isClosed
                ? { ok: false, refusal: "window_gone", error: "the window closed", windows: [] }
                : undefined,
        drive: { until: { kind: "file", path: saved } },
    });
    try {
        expect(await w.run()).toMatchObject({ ok: true, status: "verified", verifiedBy: "check" });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
