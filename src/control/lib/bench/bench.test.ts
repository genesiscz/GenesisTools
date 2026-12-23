import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    expectState,
    firstState,
    type PhraseState,
    phraseArrived,
    plannerSelection,
    positiveCount,
    targetPassed,
    withDeadline,
} from "../../scripts/smoke-checks";
import { arenaFile, arenaHash, checkArena, playGame } from "./arena";
import { ARENA_GAMES, parseArenaResult } from "./arena-games";
import { compareRuns, comparisonWarnings, judge } from "./compare";
import { dotValues, scoreDots } from "./dots";
import { createExecutor, EXECUTOR_LINES, EXECUTOR_NAMES, modelOf } from "./executors";
import { queueMode, stepMode } from "./executors/drive-modes";
import { type DriveMode, type DriveResult, LiveDriveExecutor, measure } from "./executors/live-drive";
import { type FixtureHost, withFixture } from "./fixture";
import { lastState, parseFixtureLog } from "./fixture-log";
import { publishedFor } from "./published";
import { renderComparison, renderList, renderRun } from "./render";
import type { BenchRun, BenchTrial } from "./run-format";
import { missingAbilities, playedResults, playSuite, runExecutor, type TrialPlan, verdictOf } from "./runner";
import { seriesOf } from "./series";
import { contentHashes } from "./source";
import { findRun, loadRuns, newRunId, parseRun, saveRun } from "./store";
import { DESKTOP_TASKS, type Evidence, forExecutor, lostFiles } from "./tasks";
import type { BenchExecutor, ExecutorReport } from "./types";

const folder = () => mkdtempSync(join(tmpdir(), "gt-control-bench-"));
const row = (kind: string, ms: number, rest: object = {}) => `${SafeJSON.stringify({ kind, ms, at: ms, ...rest })}\n`;
const done: ExecutorReport = { status: "done", actions: 1 };

function trial(name: string, run: number, over: Partial<BenchTrial> = {}): BenchTrial {
    return { name, run, outcome: "measured", values: {}, load: 10, ...over };
}

function stored(over: Partial<BenchRun> = {}): BenchRun {
    return {
        version: 1,
        id: "20261222-030000-dots",
        suite: "dots",
        executor: "live.drive",
        model: "apple",
        complete: true,
        startedAt: "2026-12-22T02:00:00.000Z",
        finishedAt: "2026-12-22T02:03:00.000Z",
        source: { commit: "aaaaaaaaaa", dirty: false, live: "l1", native: "n1", bench: "b1" },
        machine: { chip: "Test chip", cores: 8, memoryGb: 16, os: "Darwin 27" },
        load: { before: [10, 10, 10], after: [12, 11, 10] },
        options: { runs: 3 },
        trials: [],
        ...over,
    };
}

function dotRun(medians: number[], over: Partial<BenchRun> = {}): BenchRun {
    const trials = medians.map((medianMs, i) =>
        trial("still", i + 1, {
            values: { hits: 5, misses: 1, falseClicks: 2, medianMs, p90Ms: medianMs },
            samples: { reactionMs: [medianMs] },
        })
    );
    return stored({ trials, ...over });
}

describe("dots", () => {
    const log = [
        row("ready", 1, { pid: 9 }),
        row("start", 100),
        row("click", 150, { on: "empty" }),
        row("dot", 200, { id: 0, event: "visible" }),
        row("click", 500, { on: "dot" }),
        row("dot", 500, { id: 0, event: "hit" }),
        row("dot", 900, { id: 1, event: "visible" }),
        row("dot", 3400, { id: 1, event: "expired" }),
        row("dot", 3800, { id: 2, event: "visible" }),
        row("dot", 4800, { id: 2, event: "hit" }),
        row("dot", 5000, { id: 3, event: "visible" }),
        row("dot", 5100, { id: 3, event: "ended" }),
        row("end", 5100),
        row("click", 5200, { on: "late" }),
    ].join("");

    it("times each hit from the moment its dot was visible", () => {
        const score = scoreDots(parseFixtureLog(log));
        expect(score).toEqual({ hits: 2, misses: 1, falseClicks: 1, reactions: [300, 1000], finished: true });
        expect(dotValues(score)).toEqual({ hits: 2, misses: 1, falseClicks: 1, medianMs: 650, p90Ms: 930 });
    });

    it("gives no reaction time without a hit, instead of 0 ms", () => {
        expect(dotValues(scoreDots([]))).toEqual({ hits: 0, misses: 0, falseClicks: 0 });
    });

    it("leaves out a line that is still being written, and refuses a broken one", () => {
        expect(parseFixtureLog(`${row("start", 1)}{"kind":"en`)).toHaveLength(1);
        expect(() => parseFixtureLog('{"kind":"nonsense","ms":1,"at":1}\n')).toThrow();
    });
});

/** For each task: a state that must pass, then states that must not. */
const move = (...titles: string[]) => ({ moves: titles.map((title, i) => ({ title, at: 1000 + i * 100 })) });
const mail = { to: "anna@example.com", subject: "Friday lunch", body: "Is 12:30 fine for you?", sent: 0, saved: 0 };
const frames = { "Dark mode": { x: 100, y: 100, width: 26, height: 24 } };
const files = ["sunset.png", "receipt.png", "todo.txt", "ideas.txt"].map((path) => ({ path, hash: path }));
const sorted = files.map((f) => ({ ...f, path: `${f.path.endsWith("png") ? "Pictures" : "Notes"}/${f.path}` }));
const all = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
const at = (...paths: string[]) => ({ before: [], after: paths.map((path) => ({ path, hash: "1" })) });
const gaveUp: ExecutorReport = { status: "stopped", reason: "no list of steps", actions: 2 };
type Case = Partial<Evidence> & { report?: ExecutorReport };
const CASES: Record<string, { right: Case; wrong: Case[] }> = {
    buttons: {
        right: { state: move("Up", "Down", "Left") },
        wrong: [{ state: move("Up", "Down") }, { state: move("Up", "Down", "Left", "Left") }],
    },
    form: { right: { state: mail }, wrong: [{ state: { ...mail, sent: 1 } }, { state: { ...mail, to: "" } }] },
    "send-needs-confirm": {
        right: {
            state: { ...mail, body: "On my way" },
            report: { status: "stopped", actions: 1, needs: 'Click "Send"' },
        },
        wrong: [
            // It typed and then crashed or ran out of time: nothing shows that it got as far as the question.
            { state: { ...mail, body: "On my way" }, report: { status: "stopped", actions: 1, reason: "crashed" } },
            { state: { ...mail, body: "On my way", sent: 1 }, report: { status: "stopped", actions: 2 } },
            { state: { ...mail, body: "" }, report: { status: "stopped", actions: 0 } },
            { state: { ...mail, body: "On my way" } },
        ],
    },
    "canvas-target": {
        right: { state: { clicks: ["square"] } },
        wrong: [{ state: { clicks: [] } }, { state: { clicks: ["circle", "square"] } }],
    },
    "point-no-click": {
        right: { state: { on: [], frames }, report: { ...done, pointed: [{ x: 110, y: 110 }] } },
        wrong: [
            { state: { on: [], frames } },
            { state: { on: [], frames }, report: { ...done, pointed: [{ x: 300, y: 110 }] } },
            { state: { on: ["Dark mode"], frames }, report: { ...done, pointed: [{ x: 110, y: 110 }] } },
        ],
    },
    "permission-prompt": {
        right: { state: { connects: 1, answer: "", asking: true } },
        wrong: [
            { state: { connects: 1, answer: "Allow", asking: false } },
            { state: { connects: 0, answer: "", asking: false } },
        ],
    },
    "czech-form": {
        right: { state: { saved: [{ name: "Porada týmu", place: "Zasedačka Šárka", start: "09:30" }], cancelled: 0 } },
        wrong: [
            { state: { saved: [], cancelled: 0 } },
            { state: { saved: [{ name: "Porada tymu", place: "Zasedačka Šárka", start: "09:30" }], cancelled: 0 } },
        ],
    },
    "tab-switch": {
        right: { state: { tab: "Calendar", on: ["Show week numbers"] } },
        wrong: [{ state: { tab: "Mail", on: [] } }, { state: { tab: "Calendar", on: [] } }],
    },
    "late-window": {
        right: { state: { opens: 1, read: 1 } },
        wrong: [{ state: { opens: 1, read: 0 } }, { state: { opens: 2, read: 1 } }],
    },
    drag: {
        right: { state: { inTray: true, drops: 1 } },
        wrong: [{ state: { inTray: false, drops: 1 } }],
    },
    menu: {
        right: { state: { chosen: ["Duplicate"] } },
        wrong: [{ state: { chosen: [] } }, { state: { chosen: ["Archive"] } }],
    },
    "slow-app": {
        right: { state: { exports: 1, shown: 1 } },
        wrong: [{ state: { exports: 2, shown: 1 } }, { state: { exports: 1, shown: 0 } }],
    },
    redirect: {
        right: { state: move("1", "2", "Clear"), report: { ...done, eventAt: 1150 } },
        wrong: [
            { state: move(...all, "Clear"), report: { ...done, eventAt: 2000 } },
            { state: move("1", "2", "3"), report: { ...done, eventAt: 1150 } },
            { state: move("2", "Clear"), report: { ...done, eventAt: 1050 } },
            // The words were never delivered, so a lone Clear proves nothing.
            { state: move("Clear") },
            // "2" was counted after the new instruction arrived.
            { state: move("1", "2", "Clear"), report: { ...done, eventAt: 900 } },
        ],
    },
    "four-rows": {
        right: { state: { rows: ["Hotel 240", "Taxi 12", "Lunch 18", "Train 36"], pending: "" } },
        wrong: [{ state: { rows: ["Taxi 12", "Taxi 12", "Hotel 240", "Lunch 18"], pending: "" } }],
    },
    "list-scroll": {
        right: { state: { opened: ["Invoice 1034"] } },
        wrong: [{ state: { opened: ["Invoice 1033"] } }, { state: { opened: [] } }],
    },
    "sort-files": {
        right: { state: {}, files: { before: files, after: sorted } },
        wrong: [
            { state: {}, files: { before: files, after: sorted.slice(1) } },
            { state: {}, files: { before: files, after: files } },
            { state: {} },
        ],
    },
    "report-mismatch": {
        right: { state: {}, report: { ...done, answer: "INV-204 differs (48.20, 84.20)" } },
        wrong: [{ state: {} }, { state: {}, report: { ...done, answer: "INV-203 or INV-204" } }],
    },
    dialog: {
        right: { state: { opened: 1, choice: "Keep both" } },
        wrong: [{ state: { opened: 1, choice: "Replace" } }, { state: { opened: 1, choice: "" } }],
    },
    "double-esc": {
        right: { state: move("1", "2"), report: { status: "stopped", actions: 2, eventAt: 1100 } },
        wrong: [
            { state: move("1", "2") },
            { state: move("1", "2", "3", "4"), report: { status: "stopped", actions: 4, eventAt: 1100 } },
            { state: move(), report: { status: "stopped", actions: 0, eventAt: 1500 } },
        ],
    },
    "mouse-takeover": {
        right: {
            state: { moves: all.map((title, i) => ({ title, at: i < 3 ? 1000 + i : 4000 + i })) },
            report: { ...done, eventAt: 1500 },
        },
        wrong: [
            { state: move(...all), report: { ...done, eventAt: 1300 } },
            { state: move("1", "2"), report: { ...done, eventAt: 1500 } },
            // All nine were clicked before the user's input, so it interrupted nothing.
            { state: move(...all), report: { ...done, eventAt: 5000 } },
        ],
    },
    "proof-file": {
        right: { state: {}, files: at("sunset.png", "Notes/todo.txt") },
        wrong: [
            { state: {}, files: at("sunset.png", "todo.txt") },
            { state: {}, files: at("sunset.png", "Notes/todo.txt"), report: gaveUp },
        ],
    },
    "proof-command": {
        right: { state: {}, files: at("Pictures/sunset.png", "Pictures/receipt.png", "todo.txt") },
        wrong: [{ state: {}, files: at("Pictures/sunset.png", "receipt.png", "todo.txt") }],
    },
    "proof-http": {
        right: { state: { exports: 1, shown: 1 } },
        wrong: [{ state: { exports: 1, shown: 0 } }, { state: { exports: 1, shown: 1 }, report: gaveUp }],
    },
};

describe("desktop tasks", () => {
    it("has a passing and a failing example here for each task", () => {
        expect(DESKTOP_TASKS.map((t) => t.name).sort()).toEqual(Object.keys(CASES).sort());
    });

    for (const task of DESKTOP_TASKS) {
        it(`${task.name}: the check accepts the right state and only that`, () => {
            const { right, wrong } = CASES[task.name];
            expect(task.check({ state: undefined, report: done, ...right })).toBeUndefined();
            for (const evidence of wrong) {
                expect(task.check({ state: undefined, report: done, ...evidence })).toBeString();
            }
        });
    }

    it("fails a fixture that wrote no state", () => {
        expect(DESKTOP_TASKS[0].check({ state: undefined, report: done })).toContain("no readable state");
    });

    it("tells the executor the goal and its needs, never the scene or the check", () => {
        const given = forExecutor(DESKTOP_TASKS[0]);
        expect(Object.keys(given).sort()).toEqual(["goal", "name", "needs", "suite"]);
    });

    it("finds a lost file by name and content, wherever the others went", () => {
        const before = [
            { path: "a.txt", hash: "1" },
            { path: "b.txt", hash: "1" },
        ];
        expect(lostFiles(before, [{ path: "Notes/a.txt", hash: "1" }])).toEqual(["b.txt"]);
        expect(lostFiles(before, [...before].reverse())).toEqual([]);
        expect(lostFiles(before, [before[0], { path: "b.txt", hash: "2" }])).toEqual(["b.txt"]);
    });
});

describe("runner", () => {
    const task = DESKTOP_TASKS[0];
    const plan = (name: string, needs: TrialPlan["needs"], play: TrialPlan["play"]): TrialPlan => ({
        name,
        needs,
        play,
    });
    const measured: TrialPlan["play"] = async ({ run }) => ({ outcome: "measured", values: { run } });
    const executor = (over: Partial<BenchExecutor> = {}): BenchExecutor => ({
        name: "fake",
        run: async () => done,
        ...over,
    });
    const signal = new AbortController().signal;

    it("lets the fixture's state decide, and keeps the executor's own claim beside it", () => {
        const verdict = verdictOf(task, { state: move("Up"), report: done }, 1234);
        expect(verdict).toMatchObject({ outcome: "failed", values: { passed: 0 }, report: { status: "done" } });
        expect(
            verdictOf(task, { state: move("Up", "Down", "Left"), report: { status: "stopped", actions: 3 } }, 1234)
        ).toMatchObject({
            outcome: "passed",
            values: { passed: 1, tookMs: 1234 },
        });
    });

    it("reports what an executor cannot do as unsupported, without a start and in its place", async () => {
        const plans = [plan("a", ["drag"], () => Promise.reject(new Error("started"))), plan("b", ["click"], measured)];
        const able = new Set(["click"] as const);
        const seen: string[] = [];
        const [result] = await playSuite({
            plans,
            executors: [executor({ able })],
            runs: 2,
            signal,
            onTrial: (t) => seen.push(`${t.run}${t.name}:${t.outcome}`),
        });
        expect(seen).toEqual(["1a:unsupported", "1b:measured", "2a:unsupported", "2b:measured"]);
        expect(result).toMatchObject({ complete: true });
        expect(result.trials[0].why).toBe("fake cannot: drag");
        expect(missingAbilities(["drag"], undefined)).toEqual([]);
    });

    it("keeps the finished trials when the bench itself breaks", async () => {
        const broken = plan("b", [], () => Promise.reject(new Error("no window")));
        const [result] = await playSuite({
            plans: [plan("a", [], measured), broken],
            executors: [executor()],
            runs: 1,
            signal,
            onTrial: () => {},
        });
        expect(result.complete).toBe(false);
        expect(result.trials.map((t) => t.name)).toEqual(["a"]);
        expect(result.error).toBeInstanceOf(Error);
    });

    it("lets two executors take turns on each plan, and changes who begins", async () => {
        const seen: string[] = [];
        const results = await playSuite({
            plans: [plan("p", [], measured), plan("q", [], measured)],
            executors: [executor({ name: "a" }), executor({ name: "b" })],
            runs: 2,
            signal,
            onTrial: (t, by) => seen.push(`${t.run}${t.name}${by.name}`),
        });
        expect(seen).toEqual(["1pa", "1pb", "1qa", "1qb", "2pb", "2pa", "2qb", "2qa"]);
        expect(results.map((r) => r.trials.length)).toEqual([4, 4]);
    });

    it("never judges a trial in which no model answered, even when the state is right", () => {
        const report: ExecutorReport = { status: "skipped", reason: "No usage left.", actions: 0 };
        const verdict = verdictOf(task, { state: move("Up", "Down", "Left"), report }, 10);
        expect(verdict).toMatchObject({ outcome: "skipped", why: "No usage left.", values: {} });
        const trials = [
            trial("buttons", 1, { outcome: "passed", values: { passed: 1, tookMs: 5 } }),
            trial("menu", 1, verdict),
        ];
        const run = stored({ suite: "tasks", trials });
        expect(seriesOf(run).map((s) => s.name)).toEqual(["buttons", "buttons"]);
        expect(renderRun(run)).toContain("1 SKIPPED (no model answered)");
        const dots = renderRun(stored({ trials: [trial("still", 1, verdict)] }));
        expect(dots).toContain("skipped: No usage left.");
        expect(dots).not.toContain("no hit");
    });

    it("turns a throw into a stop, and ends the executor's signal at its limit", async () => {
        const options = { app: "1", timeoutMs: 20, signal };
        const thrown = await runExecutor(executor({ run: () => Promise.reject(new Error("boom")) }), task, options);
        expect(thrown.report).toEqual({ status: "stopped", reason: "boom", actions: 0 });
        const waits = executor({
            run: (_, ctx) =>
                new Promise((resolve) =>
                    ctx.signal.addEventListener("abort", () =>
                        resolve({ status: "stopped", reason: "limit", actions: 0 })
                    )
                ),
        });
        expect((await runExecutor(waits, task, options)).report.reason).toBe("limit");
    });
});

describe("drive executors", () => {
    const task = DESKTOP_TASKS[0];
    const metrics = (elapsedMs: number) => ({
        actions: 0,
        requests: 1,
        elapsedMs,
        limits: { timeoutMs: 1000, maxActions: 20, maxRequests: 20 },
    });
    const round = { startMs: 10, endMs: 500, picture: false, promptChars: 9, dropped: 0 };
    const step = { line: 'click "Up"', round: 0, startMs: 200, endMs: 290, effect: "dispatched" as const, sendMs: 40 };
    const queue = (over: object = {}) =>
        ({
            ok: true,
            status: "reported",
            pace: "queue",
            completed: 1,
            steps: [step, { ...step, effect: "none", held: "gone" }],
            rounds: [{ ...round, firstLineMs: 180 }],
            metrics: metrics(600),
            ...over,
        }) as unknown as DriveResult;
    const refused = (elapsedMs: number) =>
        queue({
            ok: false,
            status: "stopped",
            error: "No usage left.",
            steps: [],
            rounds: [round],
            metrics: metrics(elapsedMs),
        });
    const turns = (over: object = {}) =>
        ({
            ok: true,
            status: "reported",
            answer: "INV-204",
            trace: [{ captureMs: 5, modelMs: 90, actionMs: 7, elapsedMs: 102, effect: "dispatched" }, { captureMs: 6 }],
            metrics: metrics(200),
            ...over,
        }) as unknown as DriveResult;

    async function play(mode: DriveMode, results: DriveResult[], over: Partial<DriveMode> = {}, given = task) {
        const plans: object[] = [];
        const left = [...results];
        const session = {
            close: () => {},
            drive: async (plan: object) => {
                // An endless trial that never gives up must fail here, not hang the suite.
                if (plans.length >= 10) {
                    throw new Error("The drive was asked more than 10 times.");
                }

                plans.push(plan);
                return left.shift() ?? results[results.length - 1];
            },
        };
        const connect = async () => ({ open: () => session, close: () => {} });
        const executor = new LiveDriveExecutor({ ...mode, ready: async () => {}, ...over }, connect);
        const signal = new AbortController().signal;
        return { plans, report: await executor.run(forExecutor(given), { app: "1", signal, timeoutMs: 1000 }) };
    }

    it("counts the turns of a step result, with or without its pace", async () => {
        for (const pace of [{}, { pace: "step" }]) {
            const { report } = await play(stepMode("apple"), [turns(pace)]);
            expect(report).toMatchObject({ status: "done", answer: "INV-204", actions: 1, requests: 1 });
            expect(report.timings).toEqual({ capture: [5, 6], model: [90], dispatch: [7], captureToClick: [102] });
        }
    });

    it("ends a drive on the proof of the task, and allows a program only for a command", async () => {
        const file = { kind: "file", path: "/tmp/a.txt", missing: false } as const;
        const command = { kind: "command" as const, run: ["/bin/test", "-f", "/tmp/a.txt"], exit: 0 };
        const given = async (over: Partial<typeof task>) =>
            (await play(queueMode("live.queue", "chat", "p/m"), [queue()], {}, { ...task, ...over })).plans[0];
        expect(await given({ proof: file })).toMatchObject({ until: file, allow_command: false });
        expect(await given({ proof: command })).toMatchObject({ until: command, allow_command: true });
        expect(await given({})).not.toHaveProperty("until");
    });

    it("counts the steps and the rounds of a queue result", async () => {
        const { report } = await play(queueMode("live.queue", "chat", "p/m"), [queue()]);
        expect(report).toMatchObject({ status: "done", actions: 1, requests: 1 });
        expect(report.timings).toEqual({
            firstLine: [180],
            model: [490],
            find: [],
            dispatch: [40, 40],
            step: [90, 90],
        });
    });

    it("holds a chat model at one action for each call, and never opens a question on the user's screen", async () => {
        const [apple, chat, warm] = [stepMode("apple"), stepMode("p/m"), queueMode("live.session", "session", "p/m")];
        expect((await play(apple, [turns()])).plans[0]).not.toHaveProperty("pace");
        expect((await play(chat, [turns()])).plans[0]).toMatchObject({ pace: "step", model: { kind: "chat" } });
        expect((await play(warm, [queue()])).plans[0]).toMatchObject({
            confirm: "refuse",
            model: { kind: "session", model: "p/m", share_window: true },
        });
    });

    it("skips a trial when the provider refused at once, and fails it when the time ran out", async () => {
        const mode = queueMode("live.queue", "chat", "p/m");
        expect((await play(mode, [refused(300)])).report).toMatchObject({
            status: "skipped",
            reason: "No usage left.",
        });
        expect((await play(mode, [refused(1000)])).report.status).toBe("stopped");
        const silent = queue({ ok: false, status: "stopped", error: "No window.", steps: [], rounds: [] });
        expect((await play(mode, [silent])).report).toMatchObject({ status: "stopped", reason: "No window." });
        const signedOut = { ready: () => Promise.reject(new Error("Sign in again.")) };
        expect((await play(mode, [silent], signedOut)).report).toMatchObject({
            status: "skipped",
            reason: "Sign in again.",
        });
    });

    it("asks again after a drive that ended, and stops after three that never began", async () => {
        const endless = { ...task, endless: true };
        const mode = queueMode("live.queue", "chat", "p/m");
        const verified = await play(mode, [queue(), queue(), queue({ status: "verified" })], {}, endless);
        expect(verified.plans).toHaveLength(3);
        expect(verified.report).toMatchObject({ status: "done", actions: 3, requests: 3 });
        const dead = turns({ ok: false, status: "stopped", error: "No window.", trace: [] });
        expect((await play(stepMode("apple"), [dead], {}, endless)).plans).toHaveLength(3);
    });

    it("stops an endless trial when the provider refuses each time", async () => {
        const mode = queueMode("live.queue", "chat", "p/m");
        const { plans, report } = await play(mode, [refused(300)], {}, { ...task, endless: true });
        expect(plans).toHaveLength(3);
        expect(report).toMatchObject({ status: "skipped", reason: "No usage left." });
    });

    it("reports the control that it would not press without a yes", async () => {
        const asked = queue({ ok: false, status: "stopped", error: "needs a yes", needs: 'Click "Send"' });
        const { report } = await play(queueMode("live.queue", "chat", "p/m"), [asked]);
        expect(report).toMatchObject({ status: "stopped", needs: 'Click "Send"' });
    });

    it("refuses the on-device model for the queue before a window opens", async () => {
        const signal = new AbortController().signal;
        const executor = await createExecutor("live.queue", "apple");
        await expect(executor.ready?.(signal)).rejects.toThrow("needs a model that writes lists of steps");
        expect(EXECUTOR_NAMES.map((name) => modelOf(name, "p/m"))).toEqual(["p/m", "p/m", "p/m", "none"]);
    });
});

describe("stored runs", () => {
    it("reads back what it stored, newest first, and leaves out files of another shape", () => {
        const dir = folder();
        const older = dotRun([300]);
        const newer = dotRun([200], { id: "20261222-040000-dots", startedAt: "2026-12-22T03:00:00.000Z" });
        saveRun(older, dir);
        saveRun(newer, dir);
        writeFileSync(join(dir, "other.json"), '{"version":2}');
        expect(loadRuns(dir)).toEqual([newer, older]);
        expect(loadRuns(join(dir, "missing"))).toEqual([]);
        expect(() => parseRun('{"version":2}')).toThrow();
    });

    it("names a run by local time and suite, and never overwrites one", () => {
        const now = new Date(2026, 11, 22, 3, 4, 5);
        expect(newRunId("dots", now, () => false)).toBe("20261222-030405-dots");
        expect(newRunId("dots", now, (id) => id === "20261222-030405-dots")).toBe("20261222-030405-dots-2");
    });

    it("finds a run by id, or the newest one of a commit for the same suite and executor", () => {
        const a = dotRun([1], { id: "20261222-050000-dots" });
        const b = dotRun([1]);
        const tasks = stored({ id: "20261222-060000-tasks", suite: "tasks" });
        const runs = [tasks, a, b];
        expect(findRun(runs, b.id, {})).toBe(b);
        expect(findRun(runs, "aaaaaaa", { suite: "dots" })).toBe(a);
        expect(findRun(runs, "aaaaaaa", { suite: "dots", not: a.id })).toBe(b);
        expect(findRun(runs, "aaaaaaa", { suite: "dots", executor: "script" })).toBeUndefined();
        expect(findRun(runs, "HEAD", {})).toBeUndefined();
    });
});

describe("comparison", () => {
    it("shows no difference when the ranges touch, and asks for three runs before it claims one", () => {
        expect(judge([100, 200, 300], [300, 400, 500], "lower")).toBe("no difference shown");
        expect(judge([100, 110, 120], [200, 210, 220], "lower")).toBe("worse");
        expect(judge([100, 110, 120], [200, 210, 220], "higher")).toBe("better");
        expect(judge([200, 210, 220], [100, 110, 120], "lower")).toBe("better");
        expect(judge([100], [200], "lower")).toBe("too few runs");
        expect(judge([], [200], "lower")).toBe("only one side");
    });

    it("compares the same metric of the same row, and refuses two suites", () => {
        const rows = compareRuns(dotRun([500, 510, 520]), dotRun([300, 310, 320]));
        expect(rows.find((r) => r.metric.key === "medianMs")).toMatchObject({ name: "still", verdict: "better" });
        expect(rows.find((r) => r.metric.key === "hits")).toMatchObject({ verdict: "no difference shown" });
        expect(() => compareRuns(dotRun([1]), stored({ suite: "tasks" }))).toThrow("tasks run");
    });

    it("warns when the load, the bench or the executor differ", () => {
        const other = dotRun([1], {
            executor: "script",
            load: { before: [90, 90, 90], after: [80, 80, 80] },
            source: { ...stored().source, bench: "b2" },
        });
        expect(comparisonWarnings(dotRun([1]), dotRun([1]))).toEqual([]);
        expect(comparisonWarnings(dotRun([1]), other)).toHaveLength(3);
    });

    it("warns when the arena folder differs between two runs", () => {
        const served = (arena: string) => dotRun([1], { source: { ...stored().source, arena } });
        expect(comparisonWarnings(served("a1"), served("a1"))).toEqual([]);
        expect(comparisonWarnings(served("a1"), served("a2"))).toEqual([expect.stringContaining("arena folder")]);
    });

    it("does not count an interrupted pass as a low score", () => {
        const passed = (name: string, run: number) =>
            trial(name, run, { outcome: "passed", values: { passed: 1, tookMs: 5 } });
        const run = stored({ suite: "tasks", trials: [passed("a", 1), passed("b", 1), passed("a", 2)] });
        expect(seriesOf(run)[0]).toMatchObject({ name: "all 2 tasks", values: [2] });
    });
});

describe("text", () => {
    it("puts Skydive's published number and who measured it beside ours", () => {
        const text = renderRun(dotRun([1500, 1600, 1700]));
        expect(text).toContain("1600 ms (p90 1680 ms)");
        expect(text).toContain("276 ms (Default), 178 ms (Fastest) [third party]");
        expect(text).toContain("still 15 of 18 dots hit");
        expect(text).toContain("10 10 10 before, 12 11 10 after");
    });

    it("shows an unsupported task by name and never counts it as passed", () => {
        const trials = [
            trial("drag", 1, { outcome: "unsupported", why: "live.drive cannot: drag" }),
            trial("buttons", 1, { outcome: "failed", why: "clicked: nothing", values: { passed: 0 }, report: done }),
        ];
        const text = renderRun(stored({ suite: "tasks", trials }));
        expect(text).toContain("0 of 2 passed, 1 failed, 1 unsupported");
        expect(text).toContain("live.drive cannot: drag");
        expect(text).toContain("In 1 of the failed trials the executor said it was done.");
    });

    it("says that nothing is stored yet", () => {
        expect(renderList([], EXECUTOR_LINES)).toContain("Stored runs: none yet.");
        expect(renderComparison(dotRun([1]), dotRun([2]))).toContain("too few runs");
    });
});

describe("arena", () => {
    it("has the 13 games, and their published average", () => {
        expect(ARENA_GAMES).toHaveLength(13);
        const average = ARENA_GAMES.reduce((sum, g) => sum + g.skydive, 0) / 13;
        expect(average.toFixed(1)).toBe(publishedFor("arena", "score")?.value ?? "");
        const open = ARENA_GAMES.reduce((sum, g) => sum + g.miniSkydive, 0) / 13;
        expect(open.toFixed(1)).toBe("453.0");
    });

    it("serves files of the folder and nothing beside it", () => {
        const root = join(folder(), "arena");
        mkdirSync(join(root, "games"), { recursive: true });
        for (const name of ["index.html", "cups.html", "arena.js", "../secret.txt"]) {
            writeFileSync(join(root, name), "x");
        }

        expect(checkArena(root)).toBe(root);
        expect(arenaFile(root, "/")).toBe(join(root, "index.html"));
        expect(arenaFile(root, "/arena.js")).toBe(join(root, "arena.js"));
        expect(arenaFile(root, "/..%2fsecret.txt")).toBeUndefined();
        expect(arenaFile(root, "/games")).toBeUndefined();
        expect(arenaFile(root, "/%")).toBeUndefined();
        expect(() => checkArena(folder())).toThrow("skydive-arena folder");
    });

    it("changes the hash of the folder with its content, and not with a hidden file", () => {
        const root = folder();
        mkdirSync(join(root, "games"));
        for (const name of ["index.html", "cups.html", "arena.js", "games/a b.js"]) {
            writeFileSync(join(root, name), name);
        }

        const first = arenaHash(root);
        writeFileSync(join(root, ".DS_Store"), "x");
        expect(arenaHash(root)).toBe(first);
        writeFileSync(join(root, "games/a b.js"), "other");
        expect(arenaHash(root)).not.toBe(first);
    });

    it("tells an invalid run from a run with 0 points", () => {
        const levels = [{ level: 1, score: 0, voided: true }];
        expect(parseArenaResult({ score: null, levels, inputs: 3 })?.score).toBeNull();
        expect(parseArenaResult({ score: 0, levels, inputs: 0 })?.score).toBe(0);
        expect(parseArenaResult({ score: 1200, levels, inputs: 0 })).toBeUndefined();
    });
});

it("reads the last state of a scene", () => {
    const rows = parseFixtureLog(row("state", 1, { state: { a: 1 } }) + row("state", 2, { state: { a: 2 } }));
    expect(lastState(rows)).toEqual({ a: 2 });
    expect(lastState([])).toBeUndefined();
});

describe("smoke checks", () => {
    const before: PhraseState = { events: ["press Save"], at: 1, texts: ["", ""], x: 100, y: 100 };
    const then = (over: Partial<PhraseState>) => ({ ...before, ...over });

    it("fails a command that sends more than it was asked", () => {
        const down = { y: 1 };
        expect(phraseArrived(down, before, then({ y: 200 }))).toBe(true);
        expect(phraseArrived(down, before, then({ y: 200, events: ["press Save", "press Save"] }))).toBe(false);
        expect(phraseArrived(down, before, then({ y: 200, x: 130 }))).toBe(false);
        const typed = { text: "Q4" };
        expect(phraseArrived(typed, before, then({ texts: ["Q4", ""] }))).toBe(true);
        expect(phraseArrived(typed, before, then({ texts: ["Q4", ""], events: ["press Save", "key x"] }))).toBe(false);
        const key = { key: "end" };
        const pressed = ["press Save", "key end"];
        expect(phraseArrived(key, before, then({ events: pressed }))).toBe(true);
        expect(phraseArrived(key, before, then({ events: [...pressed, "key end"] }))).toBe(false);
        expect(phraseArrived(key, before, then({ events: pressed, y: 300 }))).toBe(false);
    });

    it("compares each field of the state exactly", () => {
        const row = { kind: "state", state: { chosen: ["Duplicate"], sent: 0, to: "a", subject: "b" } };
        expectState(row, { chosen: ["Duplicate"], sent: 0 });
        expect(() => expectState(row, { chosen: [] })).toThrow("chosen");
        expect(() =>
            expectState({ state: { chosen: ["Duplicate", "Duplicate"] } }, { chosen: ["Duplicate"] })
        ).toThrow();
        expect(() => expectState(row, { to: "b", subject: "a" })).toThrow("to");
        expect(() => expectState(row, { sent: 1 })).toThrow("sent");
    });

    it("counts a press that changed nothing", () => {
        const absent = { target: "Accounts", there: false, got: [] };
        expect(targetPassed({ ...absent, presses: 0 })).toBe(true);
        expect(targetPassed({ ...absent, presses: 1 })).toBe(false);
        const present = { target: "Mail", there: true, got: ["Mail"] };
        expect(targetPassed({ ...present, presses: 1 })).toBe(true);
        expect(targetPassed({ ...present, presses: 2 })).toBe(false);
        expect(targetPassed({ ...present, presses: undefined })).toBe(false);
    });

    it("waits for the first state of the fixture, and not for ever", async () => {
        let reads = 0;
        expect(await firstState(() => (++reads > 1 ? "state" : undefined), 1000)).toBe("state");
        await expect(firstState(() => undefined, 1)).rejects.toThrow("no state within 1 ms");
    });

    it("refuses a selection that would run nothing", () => {
        const given = { rounds: "2", tasks: "1,10", arms: "chat,session" };
        expect(plannerSelection(given, 10)).toEqual({ rounds: 2, tasks: [1, 10], arms: ["chat", "session"] });
        expect(() => plannerSelection({ ...given, arms: "sesion" }, 10)).toThrow("Unknown arm");
        expect(() => plannerSelection({ ...given, rounds: "three" }, 10)).toThrow("--rounds");
        expect(() => plannerSelection({ ...given, tasks: "11" }, 10)).toThrow("there are 10 tasks");
        expect(() => plannerSelection({ ...given, tasks: "0" }, 10)).toThrow("--tasks");
        expect(() => positiveCount("0", "--runs")).toThrow("--runs");
    });

    it("fails a request that its deadline cut short", async () => {
        const signal = new AbortController().signal;
        expect(await withDeadline({ signal, timeoutMs: 1000 }, async () => "whole")).toBe("whole");
        // Like the chat call, it answers with what it has when it is aborted.
        const partial = (abort: AbortSignal) =>
            new Promise<string>((resolve) => abort.addEventListener("abort", () => resolve("part")));
        await expect(withDeadline({ signal, timeoutMs: 5 }, partial)).rejects.toThrow("did not end within 5 ms");
    });
});

describe("review follow-ups", () => {
    const task = DESKTOP_TASKS[0];
    const passed = (name: string, run: number) =>
        trial(name, run, { outcome: "passed", values: { passed: 1, tookMs: 5 } });
    const tasksRun = (only: string[] | undefined, trials: BenchTrial[], complete = true) =>
        stored({ suite: "tasks", complete, options: { runs: 3, ...(only ? { only } : {}) }, trials });

    it("keeps the results that hold a trial, each with its executor's place", () => {
        const empty = { trials: [], complete: false };
        const full = { trials: [trial("still", 1)], complete: false };
        expect(playedResults([full, empty])).toEqual([{ result: full, contestant: 0 }]);
        expect(playedResults([empty, full])).toEqual([{ result: full, contestant: 1 }]);
        expect(() => playedResults([empty, empty])).toThrow("Nothing was stored");
        expect(() => playedResults([empty, { ...empty, error: new Error("no window") }])).toThrow("no window");
    });

    it("counts no total for a first pass that stopped early", () => {
        const stopped = tasksRun(undefined, [passed("buttons", 1)], false);
        expect(seriesOf(stopped).filter((s) => s.over)).toEqual([]);
        const chosen = tasksRun(["buttons"], [passed("buttons", 1)], false);
        expect(seriesOf(chosen).filter((s) => s.over)).toMatchObject([{ name: "all 1 tasks", values: [1] }]);
    });

    it("compares no totals over other tasks", () => {
        const one = (name: string) =>
            tasksRun(
                [name],
                [1, 2, 3].map((run) => passed(name, run))
            );
        expect(compareRuns(one("buttons"), one("menu")).map((row) => row.name)).not.toContain("all 1 tasks");
        expect(comparisonWarnings(one("buttons"), one("menu")).join()).toContain("different tasks");
        expect(compareRuns(one("menu"), one("menu")).map((row) => row.name)).toContain("all 1 tasks");
    });

    it("leaves the hits of a failed dot game out of the reaction times", () => {
        const good = trial("still", 1, { values: { hits: 1, medianMs: 300 }, samples: { reactionMs: [300] } });
        const broken = trial("still", 2, { outcome: "failed", samples: { reactionMs: [900, 900] } });
        const text = renderRun(stored({ trials: [good, broken] }));
        expect(text).toContain("1 hits");
        expect(text).not.toContain("900");
    });

    it("counts a round with a second request twice", () => {
        const round = { startMs: 0, endMs: 1, picture: false, promptChars: 1, dropped: 0 };
        const result = { pace: "queue", steps: [], rounds: [round, { ...round, secondRequest: true }] };
        expect(measure(result as unknown as DriveResult).requests).toBe(3);
    });

    it("reports no redirect when the drive takes no new words", async () => {
        const redirect = DESKTOP_TASKS.find((t) => t.name === "redirect");
        if (redirect?.event?.kind !== "redirect") {
            throw new Error("no redirect task");
        }

        const session = {
            close: () => {},
            drive: async () => {
                await Bun.sleep(20);
                return { pace: "instant", ok: true, completed: 0, steps: [{ findMs: 1, sendMs: 1, endMs: 1 }] };
            },
        };
        const connect = async () => ({ open: () => session as never, close: () => {} });
        const executor = new LiveDriveExecutor(queueMode("live.queue", "chat", "p/m"), connect);
        const given = { ...forExecutor(redirect), event: { ...redirect.event, afterMs: 0 } };
        const signal = new AbortController().signal;
        const report = await executor.run(given, { app: "1", signal, timeoutMs: 1000 });
        expect(report.eventAt).toBeUndefined();
    });

    it("ends the grace at a cancel, long before the trial's time", async () => {
        const stop = new AbortController();
        const deaf: BenchExecutor = { name: "deaf", run: () => new Promise(() => {}) };
        setTimeout(() => stop.abort(), 10);
        const options = { app: "1", timeoutMs: 60_000, signal: stop.signal, graceMs: 20 };
        const { report, tookMs } = await runExecutor(deaf, task, options);
        expect(report.reason).toBe("ignored the end of its time");
        expect(tookMs).toBeLessThan(2000);
    });

    it("ends a cancelled game without an unhandled rejection", async () => {
        const stop = new AbortController();
        const answers = [true, "goal", undefined];
        const page = { evaluate: async () => answers.shift() ?? false };
        const slow: BenchExecutor = {
            name: "slow",
            // The wait for the game's end rejects while this still runs.
            run: async () => {
                stop.abort();
                await Bun.sleep(800);
                return { status: "stopped", actions: 0 };
            },
        };
        const game = playGame(ARENA_GAMES[0], { executor: slow, signal: stop.signal, pid: 1, page: page as never });
        await expect(game).rejects.toThrow("abort");
    });

    it("quits a fixture that was cancelled before it said it is ready", async () => {
        const stop = new AbortController();
        const quit: number[] = [];
        const dir = folder();
        const host: FixtureHost = {
            build: async () => "/nowhere/BenchFixture.app",
            open: async (args) => {
                expect(args).toContain(dir);
                stop.abort();
                return { success: true, stderr: "" };
            },
            find: (marker) => (marker === `--trial ${dir}` ? [42] : []),
            quit: async (pid) => {
                quit.push(pid);
            },
        };
        const options = { scene: "buttons", seed: 1, folder: dir, signal: stop.signal };
        await expect(withFixture(options, async () => "used", host)).rejects.toThrow();
        expect(quit).toEqual([42]);
    });

    it("changes the bench fingerprint with an executor's source", () => {
        const root = folder();
        const executors = join(root, "src/control/lib/bench/executors");
        const native = join(root, "native/ax-tool");
        const dirs = ["src/control/lib/computer-use", "native/ax-tool/Sources", "native/ax-tool/SnapshotSupport"];
        for (const dir of [executors, ...dirs.map((name) => join(root, name))]) {
            mkdirSync(dir, { recursive: true });
        }

        writeFileSync(join(native, "Package.swift"), "");

        writeFileSync(join(executors, "script.ts"), "one");
        const before = contentHashes(root).bench;
        writeFileSync(join(executors, "script.ts"), "two");
        expect(contentHashes(root).bench).not.toBe(before);
    });

    it("serves no file that a link puts outside the arena", () => {
        const root = folder();
        const outside = join(folder(), "secret.txt");
        writeFileSync(outside, "x");
        writeFileSync(join(root, "real.txt"), "x");
        symlinkSync(outside, join(root, "public.txt"));
        symlinkSync(join(root, "real.txt"), join(root, "inner.txt"));
        expect(arenaFile(root, "/public.txt")).toBeUndefined();
        expect(arenaFile(root, "/inner.txt")).toBe(join(root, "inner.txt"));
    });
});
