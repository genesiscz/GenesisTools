import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import type { ControlStatusStay } from "@genesiscz/utils/ai/evaluation/settings";
import { createStatus, type StatusLine, statusScreen } from "./live-status";

function screen(stay: ControlStatusStay = "short") {
    const lines: StatusLine[] = [];
    const state = { opened: 0, closed: 0, stop: () => {} };
    const status = createStatus(async (stop) => {
        state.opened++;
        state.stop = stop;
        return {
            stay,
            write: (line) => void lines.push(line),
            close: () => void state.closed++,
        };
    }, 5);
    return { status, lines, state, last: () => lines.at(-1) };
}

const opened = () => Bun.sleep(15);

describe("the status of a run", () => {
    test("says what runs now, what comes next and what the run waits for", async () => {
        const { status, last } = screen();
        const run = status.begin("tidy the list");
        run.progress({ kind: "step", step: 'click "One"' });
        await opened();
        expect(last()).toEqual({ title: 'click "One"', detail: "tidy the list", mark: "busy" });
        run.progress({ kind: "queue", steps: ['click "Two"', "done"] });
        expect(last()).toEqual({ title: 'click "One"', detail: 'Next: click "Two"', mark: "busy" });
        run.progress({ kind: "wait", for: "yes" });
        expect(last()).toMatchObject({ title: "Waiting for your answer", mark: "wait" });
        run.progress({ kind: "wait", for: "model" });
        expect(last()).toMatchObject({ title: "Thinking", mark: "busy" });
        run.end({ ok: true, text: "Three items" });
        expect(last()).toMatchObject({ title: "Three items", mark: "ok", lingerMs: expect.any(Number) });
    });

    test("the setting says how long the last line stays, and a problem stays longer", async () => {
        const stays: Array<number | undefined> = [];
        for (const stay of ["short", "long"] as const) {
            for (const ok of [true, false]) {
                const { status, last } = screen(stay);
                const run = status.begin("tidy the list");
                await opened();
                run.end({ ok });
                stays.push(last()?.lingerMs);
            }
        }
        expect(stays).toEqual([1500, 4000, 5000, 15_000]);
    });

    test("a short run and a plan that is dropped show nothing", async () => {
        const { status, state } = screen();
        status.begin("scroll down").end({ ok: true });
        const dropped = status.begin("a draft", Promise.reject(new Error("other words")));
        await opened();
        expect(state.opened).toBe(0);
        dropped.end({ ok: false });
        const { promise, resolve } = Promise.withResolvers<void>();
        const draft = status.begin("a plan", promise);
        await opened();
        expect(state.opened).toBe(0);
        resolve();
        await opened();
        expect(state.opened).toBe(1);
        draft.end({ ok: true });
        expect(state.closed).toBe(1);
    });

    test("Stop aborts the run with a reason that a person can read", async () => {
        const { status, state, last } = screen();
        const run = status.begin("tidy the list");
        await opened();
        expect(run.stopped.aborted).toBe(false);
        state.stop();
        expect(run.stopped.aborted).toBe(true);
        expect(run.stopped.reason).toHaveProperty("message", "You stopped this run.");
        run.end({ ok: false, text: "You stopped this run." });
        expect(last()).toMatchObject({ mark: "failed" });
    });

    test("a window that does not open, or is turned off, does not disturb the run", async () => {
        for (const open of [async () => undefined, async () => Promise.reject(new Error("no binary"))]) {
            const run = createStatus(open, 1).begin("tidy");
            await opened();
            run.progress({ kind: "step", step: "click" });
            run.end({ ok: true });
            expect(run.stopped.aborted).toBe(false);
        }
    });

    test("the window process gets one JSON line for each change, and its stop line arrives", async () => {
        let stops = 0;
        const expected = `{"title":"a","detail":"b","mark":"busy"}`;
        const script = `read -r line; if [ "$line" = '${expected}' ]; then echo '{"kind":"stop"}'; else echo no; fi; cat > /dev/null`;
        const child = spawn("/bin/sh", ["-c", script], { stdio: "pipe", env: process.env });
        const answered = new Promise((resolve) => child.stdout.once("data", resolve));
        const window = statusScreen(child, () => stops++);
        window.write({ title: "a", detail: "b", mark: "busy" });
        await answered;
        expect(stops).toBe(1);
        window.close();
        window.write({ title: "late", detail: "", mark: "busy" });
        const code = await new Promise((resolve) => child.once("exit", resolve));
        expect(code).toBe(0);
    });
});
