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

test("a sign is part of the goal, so two goals with other values are two plans", async () => {
    const { memory } = fresh();
    const minus = request({ goal: "Set the offset to -5", isProvable: true });
    await memory.keep(minus, [{ line: 'click "-5"' }]);
    expect(await memory.recall(request({ goal: "Set the offset to 5", isProvable: true }))).toBeUndefined();
    expect(await memory.recall({ ...minus, goal: "set the  offset to -5." })).toEqual([{ line: 'click "-5"' }]);
});
