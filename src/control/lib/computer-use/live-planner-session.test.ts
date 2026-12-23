import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { CONFIG_VERSION } from "@genesiscz/utils/ai/config/schema";
import * as aiCall from "@genesiscz/utils/ai/core/call";
import { setJevSetting } from "@genesiscz/utils/ai/evaluation/settings";
import type { SpawnAppServerOptions } from "@genesiscz/utils/ai/openai/app-server-client";
import { env } from "@genesiscz/utils/env";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import { checkImageDimensions } from "@genesiscz/utils/image/dimensions";
import { SafeJSON } from "@genesiscz/utils/json";
import * as modelPolicy from "../model-policy";
import { ChatPlanner } from "./live-planner";
import { type PlannerTransport, patchGrid, SessionPlanner } from "./live-planner-session";

type Params = Record<string, unknown>;

let root: string;
let snapshot: ReturnType<typeof env.testing.snapshot>;
const planners: SessionPlanner[] = [];

function jwt(accountId: string) {
    const claims = {
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    };
    return `e30.${Buffer.from(SafeJSON.stringify(claims)).toString("base64url")}.test`;
}

// The first test also loads the account code and the native canvas, which takes seconds on a busy machine.
setDefaultTimeout(20_000);

beforeEach(() => {
    snapshot = env.testing.snapshot();
    root = mkdtempSync(join(tmpdir(), "planner-session-test-"));
    env.testing.set("GENESIS_TOOLS_HOME", root);
    mkdirSync(join(root, ".genesis-tools", "ai"), { recursive: true });
    const authFile = join(root, "auth.json");
    writeFileSync(
        authFile,
        SafeJSON.stringify({
            tokens: { access_token: jwt("workspace-a"), refresh_token: "unused", account_id: "workspace-a" },
        })
    );
    const entry = (id: string, provider: string, mode: string, credentials: Params) => ({
        id,
        name: id,
        provider,
        billing: { mode },
        enabled: true,
        credentials,
        useEnvApiKey: false,
    });
    writeFileSync(
        join(root, ".genesis-tools", "ai", "config.json"),
        SafeJSON.stringify({
            version: CONFIG_VERSION,
            accounts: [
                entry("acc_work", "openai-sub", "subscription", { authFile }),
                entry("acc_personal", "openai", "metered", {}),
            ],
            defaults: {},
        })
    );
    AiConfigStore.invalidate();
});

afterEach(() => {
    for (const planner of planners.splice(0)) {
        planner.close();
    }

    env.testing.restore(snapshot);
    AiConfigStore.invalidate();
    rmSync(root, { recursive: true, force: true });
});

/** A `codex app-server` in this process. `on` replaces the answer to one method. */
function fakeCodex(on: Record<string, (params: Params) => unknown> = {}) {
    const requests: Array<{ method: string; params: Params }> = [];
    const started: SpawnAppServerOptions[] = [];
    let settings = "";
    let output: ReadableStreamDefaultController<Uint8Array>;
    let count = 0;
    const exited = Promise.withResolvers<number>();
    let gone = false;
    const send = (message: object) => output.enqueue(new TextEncoder().encode(`${SafeJSON.stringify(message)}\n`));
    const note = (method: string, params: Params) => send({ method, params });
    const exit = (code: number) => {
        if (!gone) {
            gone = true;
            output.close();
            exited.resolve(code);
        }
    };
    const done = (status: string, error: unknown = null) => {
        const { threadId } = requests.findLast((request) => request.method === "turn/start")?.params ?? {};
        note("turn/completed", { threadId, turn: { id: `turn-${count}`, status, error } });
    };
    const say = (delta: string, turn: Params = {}) => {
        const { threadId } = requests.findLast((request) => request.method === "turn/start")?.params ?? {};
        note("item/agentMessage/delta", { threadId, turnId: `turn-${count}`, itemId: "m", delta, ...turn });
    };
    const answers: Record<string, (params: Params) => unknown> = {
        initialize: () => ({}),
        "account/login/start": () => ({ type: "chatgptAuthTokens" }),
        "thread/start": () => ({ thread: { id: `thread-${++count}` } }),
        "turn/start": () => ({ turn: { id: `turn-${++count}` } }),
        "turn/interrupt": () => {
            queueMicrotask(() => done("interrupted"));
            return {};
        },
        ...on,
    };
    const level = (effort: string) => ({ effort, description: effort });
    const transport: PlannerTransport = {
        models: async () => ({
            models: [
                {
                    slug: "gpt-6-luna",
                    supported_reasoning_levels: [level("low"), level("medium")],
                    service_tiers: [{ id: "priority", name: "Fast" }],
                    tool_mode: "code_mode_only",
                    multi_agent_version: "v2",
                },
            ],
        }),
        start(options) {
            started.push(options);
            settings = readFileSync(join(options.home ?? "", "config.toml"), "utf8");
            return {
                pid: 1,
                stdout: new ReadableStream({
                    start(controller) {
                        output = controller;
                    },
                }),
                stderr: new ReadableStream({ start: (controller) => controller.close() }),
                exited: exited.promise,
                kill: () => exit(0),
                stdin: {
                    write(line) {
                        const { id, method, params } = SafeJSON.parse(String(line), { strict: true });
                        requests.push({ method, params });

                        if (id !== undefined) {
                            try {
                                send({ id, result: answers[method](params) });
                            } catch (error) {
                                send({ id, error: { code: -32600, message: String(error) } });
                            }
                        }

                        return 1;
                    },
                    end: () => 0,
                },
            };
        },
    };
    return {
        answers,
        note,
        transport,
        requests,
        started,
        say,
        done,
        exit,
        settings: () => settings,
        of: (method: string) =>
            requests.filter((request) => request.method === method).map((request) => request.params),
    };
}

async function openPlanner(codex: ReturnType<typeof fakeCodex>, model = "openai-sub/gpt-6-luna") {
    const planner = new SessionPlanner({ model, system: "Write steps.", transport: codex.transport });
    planners.push(planner);
    await planner.prepare({ signal: new AbortController().signal, timeoutMs: 15_000 });
    return planner;
}

function planned(planner: SessionPlanner, extra: Partial<Parameters<SessionPlanner["plan"]>[0]> = {}) {
    const chunks: string[] = [];
    const receipt = planner.plan({
        prompt: "Export the file",
        signal: new AbortController().signal,
        timeoutMs: 15_000,
        onText: (chunk) => chunks.push(chunk),
        ...extra,
    });
    return { chunks, receipt };
}

async function until(check: () => boolean) {
    const deadline = performance.now() + 2000;

    while (!check()) {
        expect(performance.now()).toBeLessThan(deadline);
        await Bun.sleep(1);
    }
}

async function png(width: number, height: number) {
    const { createCanvas } = await loadCanvas();
    const bytes = new Uint8Array(createCanvas(width, height).toBuffer("image/png"));
    return { url: "file:///synthetic.png", pngHash: "synthetic", bytes };
}

function pictures(params: Params) {
    const input = params.input as Array<{ type: string; url?: string }>;
    return input.filter((part) => part.type === "image").map((part) => part.url ?? "");
}

test("one warm thread writes every plan, in order, and sends a picture only with a frame", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    expect(codex.of("thread/start")).toHaveLength(1);
    expect(codex.of("turn/start")).toHaveLength(0);

    const first = planned(planner, { frame: await png(2400, 40) });
    await until(() => codex.of("turn/start").length === 1);
    codex.say('click "Exp');
    codex.say("of another thread", { threadId: "thread-9" });
    codex.say('ort"\n');
    codex.say("done");
    codex.done("completed");
    const receipt = await first.receipt;
    expect(first.chunks).toEqual(['click "Exp', 'ort"\n', "done"]);
    const [picture] = pictures(codex.of("turn/start")[0]);
    expect(picture).toStartWith("data:image/jpeg;base64,");
    const data = Buffer.from(picture.split(",")[1], "base64");
    expect(checkImageDimensions({ data, maxPixels: 10_000_000 })).toEqual({ width: 2048, height: 32 });
    expect(receipt.sentBytes).toBe("Export the file".length + picture.length);
    expect(receipt.firstTextMs).toBeLessThanOrEqual(receipt.totalMs);

    const second = planned(planner);
    await until(() => codex.of("turn/start").length === 2);
    codex.say("done");
    codex.done("completed");
    expect((await second.receipt).sentBytes).toBe("Export the file".length);
    expect(pictures(codex.of("turn/start")[1])).toEqual([]);
    expect(codex.of("turn/start").map((turn) => turn.threadId)).toEqual(["thread-1", "thread-1"]);
});

test("a chat planner gives back the reason of a refused line, and counts the bytes of the prompt", async () => {
    const target = spyOn(modelPolicy, "controlChatTarget").mockResolvedValue({
        checkAccess: async () => {},
    } as unknown as Awaited<ReturnType<typeof modelPolicy.controlChatTarget>>);
    const call = spyOn(aiCall, "coreChat").mockImplementation((async ({ onChunk }: { onChunk(text: string): void }) => {
        // This provider takes the throw of the reader and ends as if all was well.
        try {
            onChunk("done\n");
        } catch {}
    }) as unknown as typeof aiCall.coreChat);
    try {
        const planner = new ChatPlanner("openai-sub/example");
        const signal = new AbortController().signal;
        await planner.prepare({ signal });
        const request = { prompt: "Otevři č", signal, timeoutMs: 5000 };
        expect((await planner.plan({ ...request, onText: () => {} })).sentBytes).toBe(10);
        const refused = planner.plan({
            ...request,
            onText() {
                throw new Error("that line is not a step");
            },
        });
        await expect(refused).rejects.toThrow("that line is not a step");
    } finally {
        call.mockRestore();
        target.mockRestore();
    }
});

test("the planner's Codex has no tools, no settings of the user and no approvals", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    const [options] = codex.started;
    expect(options.home).toStartWith(tmpdir());
    expect(options.envOverrides?.HOME).toBe(options.home);
    expect(options.unsetEnv).toContain("OPENAI_API_KEY");
    expect(codex.of("thread/start")[0]).toMatchObject({
        model: "gpt-6-luna",
        serviceTier: "default",
        ephemeral: true,
        sandbox: "read-only",
        approvalPolicy: "never",
        environments: [],
        dynamicTools: [],
        developerInstructions: expect.stringContaining("Write steps."),
    });
    expect(codex.settings()).toContain('model_reasoning_effort = "low"');
    const catalog = join(options.home ?? "", "..", "models.json");
    expect(SafeJSON.parse(readFileSync(catalog, "utf8"), { strict: true }).models).toMatchObject([
        { slug: "gpt-6-luna", tool_mode: "direct", multi_agent_version: "disabled", shell_type: "disabled" },
    ]);
    planner.close();
    await until(() => !existsSync(options.home ?? ""));
});

test("the fast tier is used only when the account's own Codex settings use it", async () => {
    writeFileSync(join(root, "config.toml"), 'service_tier = "fast"\n');
    const codex = fakeCodex();
    await openPlanner(codex);
    expect(codex.of("thread/start")[0].serviceTier).toBe("priority");
});

test("an abort interrupts the turn, and the next plan uses the same thread", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    const controller = new AbortController();
    const first = planned(planner, { signal: controller.signal });
    await until(() => codex.of("turn/start").length === 1);
    codex.say("wait\n");
    await until(() => first.chunks.length === 1);
    controller.abort(new Error("The goal changed"));
    codex.say("late\n");
    await expect(first.receipt).rejects.toThrow("The goal changed");
    const second = planned(planner);
    await until(() => codex.of("turn/start").length === 2);
    codex.say("done");
    codex.done("completed");
    await second.receipt;
    expect(codex.of("turn/interrupt")).toEqual([{ threadId: "thread-1", turnId: "turn-2" }]);
    expect(first.chunks).toEqual(["wait\n"]);
    expect(second.chunks).toEqual(["done"]);
    expect(codex.of("thread/start")).toHaveLength(1);
});

test("a second message repeats the plan, so its text is dropped and the next plan waits for its end", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    const first = planned(planner);
    await until(() => codex.of("turn/start").length === 1);
    codex.say('click "Export"\n');
    codex.say('click "Export"\n', { itemId: "final" });
    await first.receipt;
    expect(first.chunks).toEqual(['click "Export"\n']);
    const second = planned(planner);
    await Bun.sleep(5);
    expect(codex.of("turn/start")).toHaveLength(1);
    codex.done("completed");
    await until(() => codex.of("turn/start").length === 2);
    codex.say("done", { itemId: "next" });
    codex.done("completed");
    await second.receipt;
    expect(second.chunks).toEqual(["done"]);
    expect(codex.of("turn/interrupt")).toHaveLength(0);
});

test("when the interrupt fails, a new thread takes over with the newest picture", async () => {
    const codex = fakeCodex({
        "turn/interrupt": () => {
            throw new Error("not now");
        },
    });
    const planner = await openPlanner(codex);
    const controller = new AbortController();
    const first = planned(planner, { signal: controller.signal, frame: await png(64, 64) });
    await until(() => codex.of("turn/start").length === 1);
    controller.abort();
    await expect(first.receipt).rejects.toThrow();
    const second = planned(planner);
    await until(() => codex.of("turn/start").length === 2);
    codex.say("done");
    codex.done("completed");
    await second.receipt;
    const turns = codex.of("turn/start");
    expect(turns[1].threadId).not.toBe(turns[0].threadId);
    expect(pictures(turns[1])).toEqual(pictures(turns[0]));
});

test("a late reply for a given-up thread does not count the picture as sent to the new one", async () => {
    const codex = fakeCodex();
    const held: Array<() => void> = [];
    const start = codex.transport.start.bind(codex.transport);
    let turns = 0;
    codex.transport.start = (options) => {
        const server = start(options);
        const write = server.stdin.write.bind(server.stdin);
        // The first turn/start is answered late, after the planner moved to a new thread.
        server.stdin.write = (line) => {
            if (String(line).includes('"turn/start"') && turns++ === 0) {
                held.push(() => write(line));
                codex.note("turn/started", { threadId: "thread-1", turn: { id: "turn-late", status: "inProgress" } });
                return 1;
            }

            return write(line);
        };
        return server;
    };
    codex.answers["turn/interrupt"] = () => {
        throw new Error("not now");
    };
    const planner = await openPlanner(codex);
    const controller = new AbortController();
    const picture = await png(64, 64);
    const first = planned(planner, { signal: controller.signal, frame: picture });
    await until(() => held.length === 1);
    controller.abort();
    await expect(first.receipt).rejects.toThrow();
    await until(() => codex.of("thread/start").length === 2);
    await Bun.sleep(5);
    held[0]();
    await Bun.sleep(5);
    const second = planned(planner);
    await until(() => codex.of("turn/start").length === 2);
    codex.say("done");
    codex.done("completed");
    await second.receipt;
    expect(pictures(codex.of("turn/start")[1])).toHaveLength(1);
});

test("a reader that throws cancels the turn with its own error", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    const { receipt } = planned(planner, {
        onText: () => {
            throw new Error("That line is not a step");
        },
    });
    await until(() => codex.of("turn/start").length === 1);
    codex.say("rm -rf\n");
    codex.say("more\n");
    await expect(receipt).rejects.toThrow("That line is not a step");
    await until(() => codex.of("turn/interrupt").length === 1);
});

test("a plan past its deadline is cancelled", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    await expect(planned(planner, { timeoutMs: 300 }).receipt).rejects.toThrow("timed out");
    await until(() => codex.of("turn/interrupt").length === 1);
});

test("a dead Codex ends the running plan and every later one with a clear error", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    const { receipt } = planned(planner);
    await until(() => codex.of("turn/start").length === 1);
    codex.exit(9);
    await expect(receipt).rejects.toThrow("The planner's Codex stopped (exit code 9). Open a new live session.");
    await expect(planned(planner).receipt).rejects.toThrow("exit code 9");
});

test("a provider error never shows the window's contents", async () => {
    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    const secret = "Payroll of Alice";
    const failures = [
        { message: secret, codexErrorInfo: "usageLimitExceeded", additionalDetails: secret },
        { message: secret, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 500 } } },
    ];
    const messages: string[] = [];

    for (const [index, failure] of failures.entries()) {
        const { receipt } = planned(planner);
        await until(() => codex.of("turn/start").length === index + 1);
        codex.done("failed", failure);
        messages.push(await receipt.then(String, (error: Error) => error.message));
    }

    expect(messages[0]).toContain("no usage left");
    expect(messages[1]).toContain("model request failed");
    expect(messages.join()).not.toContain(secret);
});

test("an API account is refused before Codex starts, and turning models off stops an open session", async () => {
    const refused = fakeCodex();
    const hint = "tools control config set control.models all";
    await expect(openPlanner(refused, "openai/gpt-6-luna")).rejects.toThrow(hint);
    await setJevSetting("control.models", "all");
    await expect(openPlanner(refused, "openai/gpt-6-luna")).rejects.toThrow("needs a ChatGPT subscription account");
    expect(refused.started).toHaveLength(0);

    const codex = fakeCodex();
    const planner = await openPlanner(codex);
    await setJevSetting("control.models", "off");
    await expect(planned(planner).receipt).rejects.toThrow("models are off");
    expect(codex.of("turn/start")).toHaveLength(0);
});

test("a picture fits OpenAI's patch grid without a started patch", () => {
    expect(patchGrid({ width: 1280, height: 800 })).toEqual({ width: 1280, height: 800 });
    expect(patchGrid({ width: 2048, height: 2048 })).toEqual({ width: 1600, height: 1600 });
    expect(patchGrid({ width: 4096, height: 512 })).toEqual({ width: 2048, height: 256 });
    expect(patchGrid({ width: 1300, height: 810 })).toEqual({ width: 1280, height: 800 });
    expect(patchGrid({ width: 10, height: 10 })).toEqual({ width: 32, height: 32 });
});
