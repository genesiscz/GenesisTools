import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { LiveBridge } from "./live-bridge";
import type { ConfirmAnswer, ConfirmRequest } from "./live-confirm";
import type { driveSchema } from "./live-contract";
import type { PlanRequest } from "./live-planner";
import { ComputerUse } from "./session";

interface Row {
    role: string;
    label: string;
    value?: string;
    disabled?: boolean;
}
interface App {
    rows: Row[];
    /** Input that reached the application, in order. */
    sent: string[];
    /** Observations, in order with `sent`. */
    log: string[];
}
type Reply = Record<string, unknown>;
interface World {
    rows: Array<string | Row>;
    /** What the model writes in each round. A function may wait, or read the prompt. */
    script: Array<string | ((request: PlanRequest) => Promise<void> | string)>;
    press?: (label: string, app: App) => void;
    /** Overrides a native reply, for a refusal. */
    native?: (args: string[], app: App) => Reply | undefined;
    confirm?: (request: ConfirmRequest, app: App) => ConfirmAnswer["answer"];
    drive?: Partial<z.input<typeof driveSchema>>;
    goal?: string;
    timeoutMs?: number;
    /** What macOS calls the application, whatever the caller typed. */
    appName?: string;
}

const button = (label: string): Row => ({ role: "AXButton", label });
const field = (label: string, value = ""): Row => ({ role: "AXTextField", label, value });
const said = (label: string): Row => ({ role: "AXStaticText", label });
const open: ComputerUse[] = [];

afterEach(() => {
    for (const computer of open.splice(0)) {
        computer.close_session();
    }
});

/** One window of a pretend application behind the real session, bridge and hands. */
function world(options: World) {
    const app: App = {
        rows: options.rows.map((row) => (typeof row === "string" ? button(row) : row)),
        sent: [],
        log: [],
    };
    let observed: Row[] = [];
    let version = 0;
    const prompts: string[] = [];
    const pictures: boolean[] = [];
    const questions: ConfirmRequest[] = [];
    function snapshot() {
        observed = app.rows.map((row) => ({ ...row }));
        return {
            ok: true,
            app: "Fixture",
            appName: options.appName,
            pid: 7,
            processLaunch: 123,
            scope: "window",
            snapshot: `s${++version}`,
            window: { id: 10, title: "Fixture", x: 0, y: 0, width: 400, height: 1000 },
            screenshot: { path: "/fixture.png", width: 400, height: 1000 },
            elements: [
                { index: 0, depth: 0, role: "AXWindow", actions: ["AXRaise"], x: 0, y: 0, width: 400, height: 1000 },
                ...observed.map((row, i) => ({
                    index: i + 1,
                    depth: 1,
                    role: row.role,
                    AXTitle: row.label,
                    AXValue: row.value,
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
    function flag(args: string[], name: string) {
        const at = args.indexOf(name);
        return at < 0 ? undefined : args[at + 1];
    }
    function press(row: Row) {
        if (row.role === "AXCheckBox") {
            row.value = row.value === "1" ? "0" : "1";
        }
        app.sent.push(row.label);
        app.log.push(`press ${row.label}`);
        options.press?.(row.label, app);
    }
    function answer(args: string[]): Reply {
        const special = options.native?.(args, app);
        if (special) {
            return special;
        }
        switch (args[0]) {
            case "see":
                app.log.push("see");
                return snapshot();
            case "tap": {
                const row = observed[Number(args[1]) - 1];
                const live = app.rows.find(
                    (candidate) => candidate.label === row?.label && candidate.role === row.role
                );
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
                const row = app.rows[Number(flag(args, "--element") ?? 0) - 1];
                const keys = flag(args, "--keys");
                const value = flag(args, "--value");
                if (keys) {
                    app.sent.push(`key ${keys}`);
                } else if (row && value !== undefined) {
                    row.value = value;
                } else if (row) {
                    app.log.push("strict");
                    press(row);
                }
                return { ok: true, dispatchState: "dispatched", after: snapshot() };
            }
            case "wake":
                return { ok: true, sequence: 1 };
            case "quiet":
                return { ok: true, quiet: true, idleMs: 1500 };
            default:
                return { ok: true, current: true };
        }
    }

    const computer = new ComputerUse({
        liveFactory: (name) =>
            new LiveBridge(name, {
                async request({ input }) {
                    const args = (input.args as string[]).slice();
                    await Bun.sleep(args[0] === "wake" ? 5 : 0);
                    return answer(args);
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
                request.onText(text ?? "");
                return { totalMs: 1, sentBytes: request.prompt.length };
            },
            close() {},
        }),
        liveConfirm: {
            async ask(request) {
                questions.push(request);
                return { answer: options.confirm?.(request, app) ?? "no", reason: "user", dropped: [] };
            },
        },
    });
    open.push(computer);
    const live = computer.live({ app: "Fixture", timeout_ms: options.timeoutMs ?? 5000 });
    const run = () =>
        live.drive({
            goal: options.goal ?? "Do the task",
            model: { kind: "chat", model: "fixture", share_window: true },
            picture: "never",
            ...options.drive,
        });
    return { run, live, app, prompts, pictures, questions };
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
    expect(await early.run()).toMatchObject({ ok: true, status: "verified", verifiedBy: "condition" });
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
    expect(result.pace === "queue" && result.steps.map((step) => step.round)).toEqual([0, 0, 0, 1, 2]);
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

const box = (label: string, value = "0"): Row => ({ role: "AXCheckBox", label, value });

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
    const changes = result.pace === "queue" ? result.changes : [];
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
    const undone = await w.live.undo(result.pace === "queue" ? result.changes : []);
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
