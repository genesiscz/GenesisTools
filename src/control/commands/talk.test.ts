import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { AsyncQueue } from "@genesiscz/utils/agent-harness/async-queue";
import type { LiveTranscriptEvent } from "@genesiscz/utils/ai/stt";
import { out } from "@genesiscz/utils/logger";
import { Command } from "commander";

// Copies, not the namespaces: mock.module patches the live namespace, and bun keeps a module mock for the process.
const real = {
    apple: { ...(await import("@genesiscz/utils/ai/stt/providers/apple")) },
    capsule: { ...(await import("@genesiscz/utils/macos/voice-capsule")) },
    feed: { ...(await import("@genesiscz/utils/macos/voice-capsule-feed")) },
    runner: { ...(await import("../lib/runner")) },
    planners: { ...(await import("../lib/computer-use/live-planner-kept")) },
    talk: { ...(await import("../lib/computer-use/live-talk")) },
    host: { ...(await import("../lib/talk-host")) },
    session: { ...(await import("../lib/computer-use/session")) },
};
const seen = {
    closed: [] as string[],
    microphone: undefined as AbortSignal | undefined,
    build: async () => "/unused/ax-tool",
    events: [] as LiveTranscriptEvent[],
    began: 0,
    driven: [] as unknown[],
};

mock.module("@genesiscz/utils/ai/stt/providers/apple", () => ({
    openAppleStt: () => {
        const queue = new AsyncQueue<LiveTranscriptEvent>();
        for (const event of seen.events) {
            queue.push(event);
        }
        queue.close();
        return {
            ready: Promise.resolve(),
            write() {},
            end() {},
            async *events() {
                for (let event = await queue.take(); event; event = await queue.take()) {
                    yield event;
                }
            },
            close: async () => void seen.closed.push("speech"),
        };
    },
}));
mock.module("@genesiscz/utils/macos/voice-capsule", () => ({
    ...real.capsule,
    openVoiceCapsule: () => ({ send() {}, close: async () => void seen.closed.push("capsule") }),
}));
mock.module("@genesiscz/utils/macos/voice-capsule-feed", () => ({
    showOnCapsule() {},
    // A microphone: it ends only when it is told to.
    pumpAudio: (_speech: unknown, _input: string, signal: AbortSignal) => {
        seen.microphone = signal;
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
}));
mock.module("../lib/runner", () => ({
    ...real.runner,
    ensureBinaryAsync: () => seen.build(),
    axCommandLine: () => ["unused"],
}));
mock.module("../lib/computer-use/live-planner-kept", () => ({
    PlannerKeeper: class {
        lease = async () => {
            throw new Error("no model in this test");
        };
        warm() {}
        close() {
            seen.closed.push("planners");
        }
    },
}));
mock.module("../lib/computer-use/live-talk", () => ({
    Talk: class {
        begin() {
            seen.began++;
        }
        partial() {}
        pause() {}
        final() {}
        async idle() {}
        async close() {}
    },
}));
mock.module("../lib/talk-host", () => ({
    LiveTalkHost: class {
        close() {
            seen.closed.push("host");
        }
    },
}));

// No test of these commands may reach a window of this Mac.
mock.module("../lib/computer-use/session", () => ({
    ...real.session,
    ComputerUse: class {
        live() {
            return {
                async drive(input: unknown) {
                    seen.driven.push(input);
                    return { ok: true, pace: "instant", steps: [], metrics: { actions: 0, requests: 0 } };
                },
            };
        }
        close_session() {}
    },
}));

afterAll(() => {
    mock.module("../lib/computer-use/session", () => real.session);
    mock.module("@genesiscz/utils/ai/stt/providers/apple", () => real.apple);
    mock.module("@genesiscz/utils/macos/voice-capsule", () => real.capsule);
    mock.module("@genesiscz/utils/macos/voice-capsule-feed", () => real.feed);
    mock.module("../lib/runner", () => real.runner);
    mock.module("../lib/computer-use/live-planner-kept", () => real.planners);
    mock.module("../lib/computer-use/live-talk", () => real.talk);
    mock.module("../lib/talk-host", () => real.host);
});

const { registerTalkCommand } = await import("./talk");
const { registerDriveCommand } = await import("./drive");

function talk(...flags: string[]) {
    const program = new Command();
    registerTalkCommand(program);
    return program.parseAsync(["talk", "--input", "-", "--capsule", "on", ...flags], { from: "user" });
}

function drive(...flags: string[]) {
    const program = new Command();
    registerDriveCommand(program);
    return program.parseAsync(["drive", "open Mail", "--app", "Notes", ...flags], { from: "user" });
}

describe("control talk", () => {
    beforeEach(() => {
        seen.closed = [];
        seen.microphone = undefined;
        seen.build = async () => "/unused/ax-tool";
        seen.events = [];
        seen.began = 0;
        seen.driven = [];
        process.exitCode = 0;
    });

    test("the microphone stops when the recognizer ends", async () => {
        await talk();
        expect(seen.microphone?.aborted).toBe(true);
    });

    test("the microphone stops when the recognizer reports an error", async () => {
        seen.events = [{ kind: "error", text: "", isFinal: false, startedAtMs: 0, error: "no model" }];
        await expect(talk()).rejects.toThrow("no model");
        expect(seen.microphone?.aborted).toBe(true);
    });

    test("the start of speech reaches the conversation before any word", async () => {
        seen.events = [{ kind: "speech_start", text: "", isFinal: false, startedAtMs: 0 }];
        await talk();
        expect(seen.began).toBe(1);
    });

    test("an empty value of a flag with fixed values ends the command before anything opens", async () => {
        const errors = spyOn(out, "printlnErr").mockImplementation(() => {});
        try {
            for (const run of [
                () => talk("--confirm", ""),
                () => talk("--capsule", ""),
                () => drive("--confirm", ""),
                () => drive("--picture", ""),
            ]) {
                process.exitCode = 0;
                await run();
                expect(process.exitCode).toBe(1);
            }
            expect(errors.mock.calls.join("\n")).toContain("refuse");
            expect(seen.closed).toEqual([]);
            expect(seen.driven).toEqual([]);
        } finally {
            errors.mockRestore();
            process.exitCode = 0;
        }
    });

    test("--compose is refused for apple, which types only what was said", async () => {
        await expect(talk("--compose")).rejects.toThrow("--compose");
        await expect(drive("--compose")).rejects.toThrow("--compose");
        expect(seen.driven).toEqual([]);
    });

    test("drive hands --apps to apple too, which enters them for a plain command", async () => {
        const printed = spyOn(out, "result").mockImplementation(() => {});
        try {
            await drive("--apps", "Mail", "--json");
            expect(seen.driven).toMatchObject([{ model: { kind: "apple" }, apps: ["Mail"] }]);
        } finally {
            printed.mockRestore();
        }
    });

    test("a start that fails closes what was already open", async () => {
        seen.build = () => Promise.reject(new Error("no compiler"));
        await expect(talk()).rejects.toThrow("no compiler");
        expect(seen.closed).toEqual(["capsule", "host", "planners"]);
    });
});
