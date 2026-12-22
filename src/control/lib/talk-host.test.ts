import { describe, expect, test } from "bun:test";
import type { LiveSession } from "./computer-use/live";
import type { DriveModel } from "./computer-use/live-contract";
import { type Desktop, LiveTalkHost, type TalkOptions } from "./talk-host";

interface Opened {
    app: unknown;
    window: unknown;
    looks: number;
    goals: unknown[];
    closed: boolean;
}

function setup(options: Partial<TalkOptions> = {}, front: Awaited<ReturnType<Desktop["front"]>> = notes) {
    const opened: Opened[] = [];
    const activated: number[] = [];
    const desk = { front };
    const live = (input: { app?: string; window_id?: number }) => {
        const session: Opened = { app: input.app, window: input.window_id, looks: 0, goals: [], closed: false };
        opened.push(session);
        return {
            get usable() {
                return !session.closed;
            },
            async observe() {
                session.looks++;
            },
            async drive(goal: unknown) {
                session.goals.push(goal);
                return { ok: false, error: "The step waits", needs: "Send" };
            },
            steer() {
                throw new Error("Only a list of steps takes new words");
            },
            close() {
                session.closed = true;
            },
        } as unknown as LiveSession;
    };
    const host = new LiveTalkHost(
        { live },
        {
            model: { kind: "apple" },
            confirm: "refuse",
            timeoutMs: 1000,
            onStatus() {},
            ...options,
        },
        {
            front: async () => desk.front,
            apps: async () => [
                { app: "Notes", pid: 7 },
                { app: "Mail", pid: 9 },
            ],
            async activate(pid) {
                activated.push(pid);
                return { ok: true };
            },
        }
    );
    const say = (goal: string) => host.drive(goal, [], new AbortController().signal, {});
    return { host, opened, activated, desk, say };
}

const notes = { app: "Notes", pid: 7, windowId: 70 };
const mail = { app: "Mail", pid: 9, windowId: 90 };
const planner: DriveModel = { kind: "session", model: "openai-sub/test", share_window: true };

describe("LiveTalkHost", () => {
    test("opens the window in front when the user begins to speak, and keeps it for the next command", async () => {
        const { host, opened, say, desk } = setup();
        host.wake();
        await Bun.sleep(0);
        expect(opened).toEqual([{ app: "7", window: 70, looks: 1, goals: [], closed: false }]);
        await say("tidy this up");
        host.wake();
        await say("and this");
        expect(opened).toHaveLength(1);
        expect(opened[0].goals).toHaveLength(2);
        desk.front = mail;
        host.wake();
        await say("write an answer");
        expect(opened.map(({ app, closed }) => ({ app, closed }))).toEqual([
            { app: "7", closed: true },
            { app: "9", closed: false },
        ]);
        host.close();
        expect(opened[1].closed).toBe(true);
    });

    test("another app that the user goes to during a run does not get the run", async () => {
        const { host, opened, say, desk } = setup();
        host.wake();
        const run = say("tidy this up");
        desk.front = mail;
        host.wake();
        await run;
        expect(opened.map(({ app }) => app)).toEqual(["7"]);
    });

    test("open <app> brings a running app to the front and drives no window", async () => {
        const { host, opened, activated, say } = setup();
        host.wake();
        expect(await say("open Mail")).toEqual({ ok: true, error: undefined });
        expect(activated).toEqual([9]);
        expect(opened.flatMap(({ goals }) => goals)).toEqual([]);
    });

    test("--app keeps every command in that app", async () => {
        const { host, opened, activated, say } = setup({ app: "Calculator" });
        host.wake();
        await say("open Mail");
        expect(activated).toEqual([]);
        expect(opened).toMatchObject([{ app: "Calculator", goals: [{ goal: "open Mail" }] }]);
    });

    test("only a model that writes a list plans ahead and gets the rules for a list", async () => {
        const plain = setup();
        expect(plain.host.plansAhead).toBe(false);
        plain.host.wake();
        await plain.say("tidy");
        expect(plain.opened[0].goals).toEqual([{ goal: "tidy", model: { kind: "apple" } }]);
        const list = setup({ model: planner, apps: ["Mail"] });
        expect(list.host.plansAhead).toBe(true);
        list.host.wake();
        expect(await list.say("tidy")).toEqual({ ok: false, error: "The step waits", needs: "Send" });
        expect(list.opened[0].goals).toEqual([
            { goal: "tidy", model: planner, confirm: "refuse", compose: undefined, apps: ["Mail"], earlier: [] },
        ]);
    });

    test("no window in front and a run that takes no new words are answers, not crashes", async () => {
        const { host, say } = setup({}, null);
        host.wake();
        expect((await say("tidy")).error).toContain("--app");
        expect(host.steer("no, the other one")).toBe(false);
    });
});
