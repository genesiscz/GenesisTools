import { expect, test } from "bun:test";
import { untilAborted } from "@genesiscz/utils/async";
import { meant, reading, Talk, type TalkHost, type TalkResult, type TalkStatus } from "./live-talk";

/** Lets a run that was started get as far as it can. */
const turn = () => Bun.sleep(5);

/** A host whose runs plan at once, and act when they are cleared. */
function host(over: Partial<TalkHost> & { runMs?: number; result?: TalkResult } = {}) {
    const { runMs = 0, result = { ok: true }, ...rest } = over;
    /** What happened in the window, in order. */
    const acted: string[] = [];
    const planned: string[] = [];
    const before: string[][] = [];
    const said: TalkStatus[] = [];
    const talk = new Talk({
        plansAhead: true,
        async drive(goal, earlier, signal, { cleared, onProgress }) {
            planned.push(goal);
            before.push(earlier);
            await untilAborted(Promise.resolve(cleared), signal);
            onProgress?.({ kind: "step", step: goal });
            acted.push(goal);
            await Bun.sleep(runMs);
            signal.throwIfAborted();
            return result;
        },
        steer: () => false,
        onStatus: (status) => said.push(status),
        ...rest,
    });
    return { talk, acted, planned, before, kinds: () => said.map(({ kind }) => kind), said };
}

test("a sentence is planned at the pause and runs only when it is final", async () => {
    const h = host();
    h.talk.partial("open the calendar tab");
    h.talk.pause("open the calendar tab and turn on week numbers");
    await turn();
    expect(h.planned).toEqual(["open the calendar tab and turn on week numbers"]);
    expect(h.acted).toEqual([]);
    h.talk.final("Open the Calendar tab, and turn on week numbers.");
    await h.talk.idle();
    expect(h.acted).toEqual(["open the calendar tab and turn on week numbers"]);
    expect(h.kinds()).toEqual(["draft", "start", "step", "end"]);
});

test("a sentence that goes on after the pause drops its plan, and nothing of it ran", async () => {
    const h = host();
    h.talk.pause("move the big blue box over to the left");
    await turn();
    h.talk.partial("move the big blue box over to the left no to the right");
    h.talk.final("Move the big blue box over to the left, no, to the right.");
    await h.talk.idle();
    expect(h.planned).toHaveLength(2);
    expect(h.acted).toEqual(["Move the big blue box over to the left, no, to the right."]);
});

test("a command that only moves the view starts at the pause, and its final words do not run it again", async () => {
    const h = host();
    h.talk.partial("scroll");
    h.talk.pause("scroll down");
    await turn();
    expect(h.acted).toEqual(["scroll down"]);
    h.talk.final("Scroll down.");
    await h.talk.idle();
    expect(h.acted).toEqual(["scroll down"]);
});

test("a corrected command runs only its last half", async () => {
    const h = host();
    for (const words of ["scroll", "scroll down", "scroll down no", "scroll down no scroll up"]) {
        h.talk.partial(words);
    }
    h.talk.final("Scroll down, no, scroll up.");
    await h.talk.idle();
    h.talk.pause("Click Save");
    h.talk.final("Click Save. No, click Cancel.");
    await h.talk.idle();
    expect(h.acted).toEqual(["scroll up.", "click Cancel."]);
});

test.each([
    ["sjet dolů", "sjeď dolů"],
    ["jediná začátek", "jdi na začátek"],
    ["je konec", "jdi na konec"],
    ["je konec týdne", "je konec týdne"],
    ["vyplní název týmu a klikni na uložit", "vyplň název týmu a klikni na uložit"],
    ["sjet dolů ne vyjet nahoru", "vyjeď nahoru"],
    ["Scroll down. No. Scroll up.", "Scroll up."],
    ["Move the box left, no, to the right.", "Move the box left, no, to the right."],
    ["Click No, then click Yes", "Click No, then click Yes"],
    ["There is no Save button", "There is no Save button"],
])("%p means %p", (heard, words) => {
    expect(meant(heard)).toBe(words);
});

test("a short command that the surest language does not know is taken from the other one", async () => {
    expect(reading("kolik safe", ["Click save."])).toBe("Click save.");
    expect(reading("kolik safe", ["Cl save."])).toBe("click save.");
    expect(reading("Export is PDF.")).toBe("export as PDF.");
    expect(reading("Export is slow today")).toBe("Export is slow today");
    expect(reading("Ne", ["Next tab."])).toBe("Next tab.");
    expect(reading("Ne", ["Next."])).toBe("Ne");
    expect(reading("scroll down", ["Click dolů"])).toBe("scroll down");
    expect(reading("stop", ["Click save."])).toBe("stop");
    expect(reading("napiš Petrovi že přijdu později", ["Click save."])).toBe("napiš Petrovi že přijdu později");
    const h = host();
    h.talk.pause("Ne", ["Next tab."]);
    await turn();
    h.talk.final("Ne", ["Next tab."]);
    await h.talk.idle();
    expect(h.acted).toEqual(["Next tab."]);
});

test("a command that changes something waits for the final words", async () => {
    const h = host();
    h.talk.pause("click Save");
    await turn();
    expect(h.planned).toEqual([]);
    h.talk.final("Click Save.");
    await h.talk.idle();
    expect(h.acted).toEqual(["Click Save."]);
});

test("the on-device model gets no draft, because it picks one action at a time", async () => {
    const h = host({ plansAhead: false });
    h.talk.pause("open the calendar tab and turn on week numbers");
    await turn();
    expect(h.planned).toEqual([]);
});

test("words during a run steer it, or wait for its end when it takes none", async () => {
    const heard: string[] = [];
    const steered = host({ runMs: 40, steer: (words) => heard.push(words) > 0 });
    steered.talk.final("Fill in the whole form for Alice.");
    await Bun.sleep(5);
    steered.talk.partial("no the");
    steered.talk.final("No, the other form.");
    await steered.talk.idle();
    expect(heard).toEqual(["No, the other form."]);
    expect(steered.acted).toHaveLength(1);

    const waiting = host({ runMs: 40 });
    waiting.talk.final("Scroll down.");
    await Bun.sleep(5);
    waiting.talk.final("Click Save.");
    await waiting.talk.idle();
    expect(waiting.acted).toEqual(["Scroll down.", "Click Save."]);
    expect(waiting.before).toEqual([[], ["Scroll down."]]);
});

test("stop works before the sentence is final, and forgets what waits", async () => {
    const h = host({ runMs: 200 });
    h.talk.final("Fill in the whole form for Alice.");
    await Bun.sleep(5);
    h.talk.final("Click Save.");
    h.talk.partial("stop");
    h.talk.final("Stop.");
    await h.talk.close();
    expect(h.acted).toEqual(["Fill in the whole form for Alice."]);
    expect(h.kinds()).toEqual(["start", "step", "next", "stop"]);
});

test("a draft that fails is reported only when its sentence is final, and a dropped one never", async () => {
    const drive = async () => ({ ok: false, error: "No usage left." });
    const dropped = host({ drive });
    dropped.talk.pause("move the big blue box over to the left");
    await turn();
    dropped.talk.stop();
    await dropped.talk.close();
    expect(dropped.kinds()).toEqual(["draft"]);

    const kept = host({ drive });
    kept.talk.pause("move the big blue box over to the left");
    await turn();
    expect(kept.kinds()).toEqual(["draft"]);
    kept.talk.final("Move the big blue box over to the left.");
    await kept.talk.idle();
    expect(kept.said.at(-1)).toMatchObject({ kind: "end", result: { error: "No usage left." } });
});

test("a run learns the last four requests", async () => {
    const h = host();
    for (const goal of ["one thing", "two things", "three things", "four things", "five things", "six things"]) {
        h.talk.final(goal);
        await h.talk.idle();
    }
    expect(h.before.at(-1)).toEqual(["two things", "three things", "four things", "five things"]);
});

test("a stop word of another language stops, also when the surest one hears other words", () => {
    expect(reading("the stuff", ["Stop."])).toBe("Stop.");
});

test("a draft that never got its final words does not keep talk open", async () => {
    const h = host();
    h.talk.pause("move the big blue box over to the left");
    await turn();
    await h.talk.idle();
    expect(h.acted).toEqual([]);
});

test("every sentence that waits runs, in the order it was said", async () => {
    const h = host({ runMs: 20 });
    h.talk.final("Fill in the whole form for Alice.");
    await Bun.sleep(5);
    h.talk.final("Click Save.");
    h.talk.final("Click Close.");
    await h.talk.idle();
    expect(h.acted).toEqual(["Fill in the whole form for Alice.", "Click Save.", "Click Close."]);
});

test("the scene is read when speech starts, and at the final words when nothing came before them", async () => {
    const scenes: unknown[] = [];
    let front = "Notes";
    const h = host({
        wake: () => front,
        async drive(goal, _earlier, _signal, _hooks, scene) {
            scenes.push([goal, scene]);
            return { ok: true };
        },
    });
    h.talk.begin();
    front = "Mail";
    h.talk.partial("click send");
    h.talk.final("Click Send.");
    await h.talk.idle();
    // A noise that gave no words must not keep its scene for the next sentence.
    h.talk.begin();
    front = "Calendar";
    h.talk.begin();
    h.talk.final("Click Today.");
    await h.talk.idle();
    front = "Brave";
    h.talk.final("Click Save.");
    await h.talk.idle();
    expect(scenes).toEqual([
        ["Click Send.", "Notes"],
        ["Click Today.", "Calendar"],
        ["Click Save.", "Brave"],
    ]);
});

test("a run that was replaced while it ended leaves the slot to the new run", async () => {
    // How many microtasks the old run needs to resume is its own business, so each of the first few is tried.
    for (let depth = 0; depth < 8; depth++) {
        let done = false;
        const h = host({
            async drive(goal) {
                if (goal.startsWith("move")) {
                    return { ok: true };
                }
                await Bun.sleep(20);
                done = true;
                return { ok: true };
            },
        });
        h.talk.pause("move the big blue box");
        await turn();
        h.talk.final("move the big blue box");
        for (let step = 0; step < depth; step++) {
            await Promise.resolve();
        }
        h.talk.stop();
        h.talk.final("fill in the whole form");
        // The old run has ended by now and the new one is still under way.
        await turn();
        await h.talk.idle();
        expect([depth, done]).toEqual([depth, true]);
    }
});

test("a sentence that waits keeps the scene in which it was said", async () => {
    const scenes: unknown[] = [];
    let front = "Notes";
    const h = host({
        wake: () => front,
        async drive(goal, _earlier, signal, { cleared }, scene) {
            await untilAborted(Promise.resolve(cleared), signal);
            scenes.push([goal, scene]);
            await Bun.sleep(20);
            return { ok: true };
        },
    });
    h.talk.partial("fill in the form");
    h.talk.final("Fill in the form.");
    await turn();
    front = "Mail";
    h.talk.partial("click send");
    h.talk.final("Click Send.");
    front = "Calendar";
    h.talk.partial("click today");
    h.talk.final("Click Today.");
    await h.talk.idle();
    expect(scenes).toEqual([
        ["Fill in the form.", "Notes"],
        ["Click Send.", "Mail"],
        ["Click Today.", "Calendar"],
    ]);
});

test("a command that ran at the pause is not part of the rest of its sentence", async () => {
    for (const [said, rest] of [
        ["Scroll down and click Send.", "click Send."],
        ["Sjeď dolů a klikni na Odeslat.", "klikni na Odeslat."],
        ["Scroll down and close this tab.", "close this tab."],
        ["Sjeď dolů a zavři tuhle kartu.", "zavři tuhle kartu."],
        ["Scroll down until you see the total.", "Scroll down until you see the total."],
        ["Scroll down a bit.", "Scroll down a bit."],
        ["Scroll down and again.", "Scroll down and again."],
        ["Sjeď dolů, dokud neuvidíš součet.", "Sjeď dolů, dokud neuvidíš součet."],
    ]) {
        const h = host();
        const early = said.startsWith("Sjeď") ? "sjeď dolů" : "scroll down";
        h.talk.pause(early);
        await turn();
        h.talk.final(said);
        await h.talk.idle();
        expect(h.acted).toEqual([early, rest]);
    }
});

test("a tab switch waits for the final words", async () => {
    const h = host();
    h.talk.pause("next tab");
    await turn();
    expect(h.acted).toEqual([]);
    h.talk.final("Next tab and click Send.");
    await h.talk.idle();
    expect(h.acted).toEqual(["Next tab and click Send."]);
});
