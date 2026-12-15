import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { BoundedCommandResult } from "@genesiscz/utils/process/bounded-command";

let next: BoundedCommandResult = { status: 0, signal: null, stdout: "", stderr: "" };

mock.module("@genesiscz/utils/process/bounded-command", () => ({
    boundedCommand: async () => next,
}));

const { sendT3ThreadMessage } = await import("./thread-cli");
const { t3ThreadsOfSessions } = await import("./session-threads");

afterAll(() => {
    mock.restore();
});

describe("t3ThreadsOfSessions: which T3 Code thread runs each session (w_kyrht81c)", () => {
    test("T3 Code's record holds a session, a newer pin with no host takes it out, and a T3 pin holds one the record lacks", () => {
        const held = t3ThreadsOfSessions({
            sessionIds: ["in-t3", "left", "pinned-only", "nowhere"],
            threads: new Map([
                ["in-t3", { threadId: "th-1", parent: null }],
                ["left", { threadId: "th-2", parent: null, lastRunAt: 100 }],
            ]),
            pins: new Map([
                ["left", { at: 200 }],
                ["pinned-only", { host: { kind: "t3", id: "th-3" } }],
            ]),
        });

        expect([...held]).toEqual([
            ["in-t3", "th-1"],
            ["pinned-only", "th-3"],
        ]);
    });

    test("a run T3 Code asked for after the pin wins over a terminal pin", () => {
        const held = t3ThreadsOfSessions({
            sessionIds: ["resumed"],
            threads: new Map([["resumed", { threadId: "th-4", parent: null, lastRunAt: 300 }]]),
            pins: new Map([["resumed", { at: 200 }]]),
        });

        expect(held.get("resumed")).toBe("th-4");
    });
});

describe("sendT3ThreadMessage outcome of a cut-short send", () => {
    beforeEach(() => {
        next = { status: 0, signal: null, stdout: "", stderr: "" };
    });

    test("a plain error exit is a refusal", async () => {
        next = { status: 1, signal: null, stdout: "", stderr: "no such thread" };
        expect((await sendT3ThreadMessage("t1", "hi", "/fake/t3")).kind).toBe("refused");
    });

    test("the watchdog's 124 and a signal exit (128 + N) are unknown, so nothing retries blindly", async () => {
        for (const status of [124, 137, 143]) {
            next = { status, signal: null, stdout: "", stderr: "" };
            expect((await sendT3ThreadMessage("t1", "hi", "/fake/t3")).kind).toBe("unknown");
        }
    });

    test("a spawn error is unknown", async () => {
        next = { status: 1, signal: null, stdout: "", stderr: "", error: new Error("spawn failed") };
        expect((await sendT3ThreadMessage("t1", "hi", "/fake/t3")).kind).toBe("unknown");
    });

    test("a receipt is sent", async () => {
        next = { status: 0, signal: null, stdout: '{"messageId":"m1","runId":null,"delivery":"queued"}', stderr: "" };
        expect(await sendT3ThreadMessage("t1", "hi", "/fake/t3")).toMatchObject({ kind: "sent", messageId: "m1" });
    });
});
