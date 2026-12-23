import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setJevSetting, unsetJevSetting } from "@genesiscz/utils/ai/evaluation/settings";
import { Storage } from "@genesiscz/utils/storage";
import { filePlanMemory, readKnown } from "./live-memory";

let count = 0;
function fresh(now?: () => number) {
    const storage = new Storage(`control-memory-${process.pid}-${++count}`);
    return { memory: filePlanMemory(storage, now), file: join(storage.getCacheDir(), "plans.json") };
}
const request = (more: object = {}) => ({
    goal: "Open the Network tab",
    app: "com.example.fixture",
    prompt: 'tab "Network"',
    isProvable: false,
    ...more,
});
const steps = [{ line: 'click "Network"' }];

test("without a proof, a plan needs two equal lists for the same window text", async () => {
    const { memory } = fresh();
    await memory.keep(request(), steps);
    expect(await memory.recall(request())).toBeUndefined();
    await memory.keep(request(), [{ line: 'click "Net"' }]);
    expect(await memory.recall(request())).toBeUndefined();
    await memory.keep(request(), steps);
    await memory.keep(request(), steps);
    expect(await memory.recall(request({ goal: "open the network tab." }))).toEqual(steps);
    expect(await memory.recall(request({ prompt: 'tab "Network", 3 new' }))).toBeUndefined();
    expect(await memory.recall(request({ app: "com.example.other" }))).toBeUndefined();
    await memory.forget(request());
    expect(await memory.recall(request())).toBeUndefined();
});

test("a proven plan runs at once, and in a window with other content only with a proof and with names of the goal", async () => {
    const { memory } = fresh();
    const proven = request({ isProvable: true });
    await memory.keep(proven, steps);
    expect(await memory.recall(request())).toEqual(steps);
    expect(await memory.recall({ ...proven, prompt: "other content" })).toEqual(steps);
    expect(await memory.recall(request({ prompt: "other content" }))).toBeUndefined();

    const newest = { ...proven, goal: "Open the newest invoice" };
    await memory.keep(newest, [{ line: 'click "Invoice 1040"' }]);
    expect(await memory.recall(newest)).toEqual([{ line: 'click "Invoice 1040"' }]);
    expect(await memory.recall({ ...newest, prompt: 'button "Invoice 1041"' })).toBeUndefined();
});

test("typed text, kept text and places never go to the disk, and neither does the goal", async () => {
    const goal = 'Write "Dear Anna" to Message and press Save';
    expect(readKnown(goal, [{ line: 'click "Save"' }])).toEqual({ given: true });
    expect(readKnown(goal, [{ line: 'click "Print"' }])).toEqual({ given: false });
    expect(readKnown(goal, [{ line: 'click "Save" #2' }])).toEqual({ given: false });
    for (const line of [
        'type "Dear Anna" in "Message"',
        'paste in "Message"',
        "point 10 20",
        'drag point 1 2 to "Save"',
    ]) {
        expect(readKnown(goal, [{ line: 'click "Save"' }, { line }])).toBeUndefined();
    }
    expect(readKnown(goal, [])).toBeUndefined();

    const { memory, file } = fresh();
    await memory.keep(request({ goal }), [{ line: 'type "Dear Anna" in "Message"' }]);
    expect(existsSync(file)).toBe(false);
    await memory.keep(request({ goal }), [{ line: 'click "Save"' }]);
    expect(readFileSync(file, "utf8")).not.toContain("Anna");
    expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("old plans go away, and off deletes all of them", async () => {
    let day = 0;
    const { memory, file } = fresh(() => day * 86_400_000);
    await memory.keep(request({ isProvable: true }), steps);
    day = 91;
    await memory.keep(request({ goal: "Open the Mail tab", isProvable: true }), steps);
    expect(await memory.recall(request())).toBeUndefined();
    try {
        await setJevSetting("control.memory", "off");
        expect(await memory.recall(request({ goal: "Open the Mail tab" }))).toBeUndefined();
        expect(existsSync(file)).toBe(false);
        await memory.keep(request(), steps);
        expect(existsSync(file)).toBe(false);
    } finally {
        await unsetJevSetting("control.memory");
    }
});

test("a line that holds text of the window keeps its list off the disk", async () => {
    const goal = "Open the Mail tab";
    const { memory, file } = fresh();
    for (const line of [
        'expect "Alice owes 500 CZK"',
        'when "Alice owes 500 CZK" click "Mail"',
        'scroll down until "Alice owes 500 CZK"',
        'window "Re: salary of Alice"',
    ]) {
        await memory.keep(request({ goal, isProvable: true }), [{ line }, { line: 'click "Mail"' }]);
        expect(existsSync(file)).toBe(false);
    }
});

test("a run with a proof in code is kept without the lines that only read at its end", async () => {
    const click = { line: 'click "Mail"' };
    const shown = { line: 'expect "Alice owes 500 CZK"' };
    const proven = request({ goal: "Open the Mail tab", isProvable: true });
    const { memory, file } = fresh();
    await memory.keep({ ...proven, isProvable: false }, [click, shown]);
    await memory.keep(proven, [shown, click]);
    await memory.keep(proven, [shown]);
    expect(existsSync(file)).toBe(false);
    await memory.keep(proven, [click, shown, shown]);
    expect(await memory.recall(proven)).toEqual([click]);
    expect(readFileSync(file, "utf8")).not.toContain("Alice");
});

test("a numbered scroll or drag target is more than the goal names", () => {
    const goal = "Scroll the List and drag Card to Done";
    expect(readKnown(goal, [{ line: 'scroll down in "List"' }])).toEqual({ given: true });
    expect(readKnown(goal, [{ line: 'scroll down in "List" #2' }])).toEqual({ given: false });
    expect(readKnown(goal, [{ line: 'drag "Card" to "Done"' }])).toEqual({ given: true });
    expect(readKnown(goal, [{ line: 'drag "Card" #2 to "Done"' }])).toEqual({ given: false });
    expect(readKnown(goal, [{ line: 'drag "Card" to "Done" #2' }])).toEqual({ given: false });
});

test("a list that nobody used for 90 days is not used and leaves the file, and use keeps one", async () => {
    let day = 0;
    const { memory, file } = fresh(() => day * 86_400_000);
    const used = request({ isProvable: true });
    const unused = request({ goal: "Open the Mail tab", isProvable: true });
    await memory.keep(used, steps);
    await memory.keep(unused, [{ line: 'click "Mail"' }]);
    day = 60;
    expect(await memory.recall(used)).toEqual(steps);
    day = 91;
    expect(await memory.recall(unused)).toBeUndefined();
    expect(readFileSync(file, "utf8")).not.toContain("Mail");
    expect(await memory.recall(used)).toEqual(steps);
});

test("saving off deletes the kept lists at once", async () => {
    const memory = filePlanMemory();
    const file = join(new Storage("control").getCacheDir(), "plans.json");
    await memory.keep(request({ isProvable: true }), steps);
    expect(existsSync(file)).toBe(true);
    try {
        await setJevSetting("control.memory", "off");
        expect(existsSync(file)).toBe(false);
    } finally {
        await unsetJevSetting("control.memory");
    }
});

test("a sign is part of the goal, so two goals with other values are two plans", async () => {
    const { memory } = fresh();
    const minus = request({ goal: "Set the offset to -5", isProvable: true });
    await memory.keep(minus, [{ line: 'click "-5"' }]);
    expect(await memory.recall(request({ goal: "Set the offset to 5", isProvable: true }))).toBeUndefined();
    expect(await memory.recall({ ...minus, goal: "set the  offset to -5." })).toEqual([{ line: 'click "-5"' }]);
});
