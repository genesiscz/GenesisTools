import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplEngine } from "@app/node-repl/lib/engine";
import { CONFIG_VERSION } from "@genesiscz/utils/ai/config/schema";
import { evaluationSchema } from "@genesiscz/utils/ai/evaluation/evaluate";
import type { EvaluationResponse, Evaluator } from "@genesiscz/utils/ai/evaluation/service";
import { loadJevSettings, setJevSetting, unsetJevSetting } from "@genesiscz/utils/ai/evaluation/settings";
import { toMcpTools } from "@genesiscz/utils/api-descriptor";
import { env } from "@genesiscz/utils/env";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import { SafeJSON } from "@genesiscz/utils/json";
import type { JsonLineTransport } from "@genesiscz/utils/process/json-line-process";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createComputerMcpServer, invokeComputerTool, isComputerTool } from "../../mcp/server";
import type { Observation } from "../decision/observation";
import { controlChatAccount, controlChatTarget, createControlEvaluator, requireControlJev } from "../model-policy";
import type { AxResult } from "../runner";
import { computerApi, computerDescriptions } from "./descriptor";
import { LiveBridge } from "./live-bridge";
import { readDrive } from "./live-contract";
import { AppleDecision, LiveDecision, type LiveDecisionAdapter } from "./live-decision";
import { groundWindow } from "./live-grounding";
import type { ChoiceProvider } from "./live-provider";
import { AppleVision, type VisionAdapter } from "./live-vision";
import { NativeMenuSession } from "./menu";
import { computerSchemas } from "./schemas";
import { ComputerUse, type NativeBridge } from "./session";

test("live timings distinguish an AX call or event post from a full action and never reuse it", async () => {
    const gone = Promise.withResolvers<void>();
    const lost = new LiveBridge("Fixture", { request: async () => ({ ok: true }), close() {}, ended: gone.promise });
    expect(lost.open).toBe(true);
    gone.resolve();
    await gone.promise;
    expect(lost.open).toBe(false);

    const bridge = new LiveBridge("Fixture", { request: async () => ({ ok: true, dispatchMs: 0.25 }), close() {} });
    await bridge.run({ args: ["act"] });
    await bridge.run({ args: ["see"] });
    expect(bridge.timings.map((t) => t.dispatchMs)).toEqual([0.25, undefined]);
    bridge.close();
});

test("the live bridge starts its worker on the first request, with that request's cancel signal", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let closes = 0;
    const ready = Promise.withResolvers<JsonLineTransport>();
    const bridge = new LiveBridge("Fixture", undefined, (signal) => {
        signals.push(signal);
        return ready.promise;
    });
    expect(signals).toHaveLength(0);
    const signal = new AbortController().signal;
    const pending = bridge.run({ args: ["see"], signal });
    expect(signals).toEqual([signal]);
    bridge.close();
    ready.resolve({
        request: async () => ({ ok: true }),
        close() {
            closes++;
        },
    });
    await expect(pending).rejects.toThrow("ended");
    expect(closes).toBe(1);
});

test("an unstable read keeps the live session open, so the observation can be read again", async () => {
    let requests = 0;
    const bridge = new LiveBridge("Fixture", {
        async request() {
            requests++;
            return requests === 1 ? { ok: false, error: "UI changed during observation; run see again" } : { ok: true };
        },
        close() {},
    });
    expect((await bridge.run({ args: ["see"] })).ok).toBe(false);
    expect((await bridge.run({ args: ["see"] })).ok).toBe(true);
    bridge.close();
});

test("a window that opens late is waited for, and one that never opens ends with the native reason", async () => {
    for (const opens of [true, false]) {
        const f = fixture();
        f.snapshot.elements[3].AXSubrole = undefined;
        let looks = 0;
        const owner = new ComputerUse({
            liveFactory: () =>
                new LiveBridge("Fixture", {
                    async request({ input }) {
                        const args = z.array(z.string()).parse(input.args);
                        looks++;
                        return opens && looks > 2
                            ? f.native.run({ args })
                            : { ok: false, refusal: "no_window", error: "no AX windows for Fixture" };
                    },
                    close() {},
                }),
        });
        const live = owner.live({ app: "Fixture", timeout_ms: opens ? 5000 : 600 });
        if (opens) {
            expect((await live.observe()).window.id).toBe(10);
            expect(looks).toBe(3);
        } else {
            await expect(live.observe()).rejects.toThrow("no AX windows");
        }
        owner.close_session();
    }
});

test("live bridge reuses its transport and never replays an uncertain action", async () => {
    const commands: unknown[] = [];
    let closes = 0;
    const bridge = new LiveBridge("Fixture", {
        async request({ input }) {
            commands.push(input.args);
            if (commands.length === 2) {
                throw new Error("disconnected");
            }
            return { ok: true };
        },
        close() {
            closes++;
        },
    });
    await bridge.run({ args: ["see", "--app", "Fixture"], timeoutMs: 800 });
    expect(commands[0]).toEqual(["see", "--app", "Fixture", "--budget-ms", "800"]);
    await expect(bridge.run({ args: ["act"] })).rejects.toThrow("disconnected");
    await expect(bridge.run({ args: ["act"] })).rejects.toThrow("ended");
    expect(commands).toHaveLength(2);
    expect(bridge.timings.map((t) => t.command)).toEqual(["see", "act"]);
    expect(closes).toBe(1);
});

function fixture(options: { evaluate?: Evaluator } = {}) {
    const elements: Observation["elements"] = [
        { index: 0, depth: 0, role: "AXWindow", actions: ["AXRaise"], x: -500, y: 100, width: 400, height: 300 },
        {
            index: 1,
            depth: 1,
            role: "AXButton",
            AXTitle: "Save",
            AXIdentifier: "save",
            actions: ["AXPress", "AXShowMenu"],
        },
        {
            index: 2,
            depth: 1,
            role: "AXTextField",
            AXIdentifier: "name",
            AXValue: "old",
            AXFocused: true,
            valueSettable: true,
        },
        {
            index: 3,
            depth: 1,
            role: "AXTextField",
            AXSubrole: "AXSecureTextField",
            AXValue: "SECRET",
            AXSelectedText: "SECRET",
        },
    ];
    const snapshot = {
        ok: true,
        app: "Fixture",
        pid: 7,
        processLaunch: 123,
        scope: "window",
        snapshot: "s0",
        window: { id: 10, title: "Fixture", x: -500, y: 100, width: 400, height: 300 },
        screenshot: { path: "/fixture.png", width: 800, height: 600 },
        elements,
    };
    const calls: string[][] = [];
    const timeouts: Array<number | undefined> = [];
    const native: NativeBridge = {
        run: async ({ args, timeoutMs }) => {
            calls.push(args);
            timeouts.push(timeoutMs);
            const pathIndex = args.indexOf("--path");
            if (pathIndex >= 0) {
                snapshot.screenshot.path = args[pathIndex + 1];
            }
            if (args[0] === "apps") {
                return { ok: true, apps: [{ pid: 7, name: "Fixture", bundleId: "example.fixture", frontmost: true }] };
            }
            if (args[0] === "see") {
                snapshot.scope = args[args.indexOf("--scope") + 1];
                return structuredClone(snapshot);
            }
            const action = args[args.indexOf("--action") + 1];
            if (action === "set") {
                const row = (snapshot.elements as Observation["elements"]).find(
                    (element) => element.index === Number(args[args.indexOf("--element") + 1])
                );
                if (row) {
                    row.AXValue = args[args.indexOf("--value") + 1];
                }
            }
            if (action === "paste" && args.includes("--replace")) {
                const row = (snapshot.elements as Observation["elements"]).find(
                    (element) => element.index === Number(args[args.indexOf("--element") + 1])
                );
                if (row) {
                    row.AXValue = args[args.indexOf("--text") + 1];
                }
            }
            snapshot.snapshot = `s${calls.length}`;
            return {
                ok: true,
                after: structuredClone(snapshot),
                clipboardRestore: action === "paste" ? "restored" : undefined,
            };
        },
    };
    return { calls, timeouts, native, computer: new ComputerUse({ native, evaluate: options.evaluate }), snapshot };
}
function liveFixture(
    onWake?: (snapshot: ReturnType<typeof fixture>["snapshot"]) => void,
    options: { liveProvider?: ChoiceProvider; evaluate?: Evaluator; liveApple?: () => LiveDecisionAdapter } = {}
) {
    const f = fixture();
    const wakes: string[][] = [];
    f.snapshot.elements[3].AXSubrole = undefined;
    const bridge = new LiveBridge("Fixture", {
        async request({ input }) {
            const args = z.array(z.string()).parse(input.args);
            if (args[0] === "wake") {
                wakes.push(args);
                onWake?.(f.snapshot);
                return { ok: true };
            }
            return f.native.run({ args });
        },
        close() {},
    });
    const owner = new ComputerUse({ liveFactory: () => bridge, ...options });
    return { ...f, wakes, owner, live: owner.live({ app: "Fixture", jev: !!options.evaluate }) };
}

const nameField = { identifier: "name" };
const saveButton = { identifier: "save" };

test("live mixed actions verify the refreshed value and wait for an AX change without another click", async () => {
    const f = liveFixture((snapshot) => {
        snapshot.elements[2].AXValue = "done";
    });
    const result = await f.live.run([
        { op: "set", target: nameField, value: "new", expect: { target: nameField, value: "new" } },
        { op: "click", target: saveButton, expect: { target: nameField, value: "done" } },
    ]);
    expect(result).toMatchObject({ ok: true, completed: 2 });
    expect(f.wakes).toEqual([["wake", "750", "2"]]);
    expect(f.live.timings.map((t) => t.command)).toEqual(["see", "act", "act", "wake", "see"]);
    f.owner.close_session();
    await expect(f.live.observe()).rejects.toThrow("closed");
});

test("live runner prevalidates the entire batch and stops at ambiguous or covered controls", async () => {
    const f = liveFixture();
    const click = { op: "click" as const, target: saveButton, expect: { target: nameField } };
    await expect(f.live.run([click, { ...click, target: {} }])).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
    f.snapshot.elements.push({ ...f.snapshot.elements[1], index: 4 });
    expect(await f.live.run([click])).toMatchObject({ ok: false, completed: 0, effect: "none" });
    f.snapshot.elements[4].role = "AXSheet";
    expect(await f.live.run([click])).toMatchObject({ ok: false, error: expect.stringContaining("modal") });
    expect(f.calls.map((args) => args[0])).toEqual(["see", "see"]);
    f.live.close();
});

test("live race refuses competing outcomes and cancellation stops after the dispatched step", async () => {
    const cancel = new AbortController();
    const f = liveFixture(() => cancel.abort());
    await expect(f.live.race([{ target: nameField }, { target: saveButton }])).rejects.toThrow("Multiple");
    const step = { op: "click" as const, target: saveButton, expect: { target: { label: "Results" } } };
    expect(await f.live.run([step, step], cancel.signal)).toMatchObject({
        ok: false,
        completed: 0,
        effect: "dispatched",
    });
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(1);
    f.live.close();
});

test("live value hints never admit a changed window, and missing controls use ordinary waits", async () => {
    const changed = liveFixture((snapshot) => {
        snapshot.window.id = 99;
        snapshot.elements[2].AXValue = "done";
    });
    const result = await changed.live.run([
        { op: "wait", expect: { target: nameField, value: "done" } },
        { op: "click", target: saveButton, expect: { target: nameField } },
    ]);
    expect(result.ok).toBe(false);
    expect(changed.calls.every((args) => args[0] === "see")).toBe(true);
    changed.live.close();
    const missing = liveFixture((snapshot) => {
        snapshot.elements[1].AXTitle = "Arrived";
    });
    await missing.live.race([{ target: { label: "Arrived" } }]);
    expect(missing.wakes).toEqual([["wake", "250"]]);
    missing.live.close();
});

test("live execution halts on a secure field before selecting or dispatching", async () => {
    const f = liveFixture();
    f.snapshot.elements[3].AXSubrole = "AXSecureTextField";
    expect(await f.live.run([{ op: "click", target: saveButton, expect: { target: nameField } }])).toMatchObject({
        ok: false,
        error: expect.stringContaining("Authentication"),
    });
    expect(f.calls.map((args) => args[0])).toEqual(["see"]);
    f.live.close();
});

test("live perception keeps the cache in the worker and captures only for visual evidence", async () => {
    const plain = liveFixture();
    await expect(plain.live.run([{ op: "wait", expect: { ocr: "Ready" } }])).rejects.toThrow("Enable perception");
    expect(plain.calls).toHaveLength(0);
    plain.live.close();
    const f = fixture();
    f.snapshot.elements[3].AXSubrole = undefined;
    const source = { x: 20, y: 20, width: 80, height: 20 };
    const crop = { x: 0, y: 0, width: 800, height: 600 };
    const capture = {
        id: crypto.randomUUID(),
        pid: 7,
        windowID: 10,
        launch: 123,
        created: Date.now() / 1000,
        bounds: f.snapshot.window,
        pixelHash: "a".repeat(64),
        pngHash: "b".repeat(64),
        regions: [{ id: "v0", source }],
        transform: { sourceWidth: 800, sourceHeight: 600, processedWidth: 800, processedHeight: 600, crop },
    };
    const bridge = new LiveBridge("Fixture", {
        async request({ input }) {
            const args = z.array(z.string()).parse(input.args);
            if (args[0] === "frames") {
                expect(args[1]).toBe("5");
                return {
                    ok: true,
                    frames: [{ sequence: 1, captured: 1, width: 400, height: 300, changed: [[0, 0, 400, 300]] }],
                };
            }
            const state = await f.native.run({ args });
            return {
                ...state,
                perception: {
                    capture,
                    method: "vision-ocr",
                    expiresInSeconds: 30,
                    regions: [
                        {
                            id: "v0",
                            text: "Ready",
                            confidence: 0.99,
                            source,
                            screen: { x: -490, y: 110, width: 40, height: 10 },
                        },
                    ],
                },
            };
        },
        close() {},
    });
    const live = new ComputerUse({ liveFactory: () => bridge }).live({
        app: "Fixture",
        perception: "ocr",
        frame_rate: 5,
    });
    expect((await live.race([{ ocr: "Ready" }])).index).toBe(0);
    await live.observe();
    expect(f.calls.every((args) => args.includes("--perception") && !args.includes("--perception-reuse"))).toBe(true);
    const result = await live.run([
        { op: "set", target: nameField, value: "local", expect: { target: nameField, value: "local" } },
    ]);
    expect(result.ok).toBe(true);
    expect(f.calls.slice(2).map((args) => [args[0], args.includes("--no-image")])).toEqual([
        ["see", true],
        ["act", true],
    ]);
    expect((await live.run([{ op: "click_ocr", text: "Ready", expect: { ocr: "Ready" } }])).ok).toBe(true);
    expect(f.calls.slice(-3).map((args) => [args[0], args.includes("--perception")])).toEqual([
        ["see", true],
        ["act", false],
        ["see", true],
    ]);
    expect(live.frames[0].changed).toEqual([[0, 0, 400, 300]]);
    live.close();
});

test("window delivery is a single background event pair with no AX retry on lost delivery", async () => {
    const f = liveFixture();
    Object.assign(f.snapshot.elements[1], { x: 10, y: 15, width: 55, height: 22 });
    const step = {
        op: "click" as const,
        delivery: "window" as const,
        target: saveButton,
        expect: { target: nameField, value: "changed" },
    };
    const run = f.native.run;
    f.native.run = async (call) => {
        const reply = await run(call);
        if (call.args[0] === "act") {
            throw new Error("lost");
        }
        return reply;
    };
    const result = await f.live.run([step, step]);
    expect(result).toMatchObject({
        ok: false,
        completed: 0,
        effect: "unknown",
        deliveries: [{ route: "window", effect: "unknown" }],
    });
    const acts = f.calls.filter((args) => args[0] === "act");
    expect(acts).toHaveLength(1);
    expect(acts[0]).toContain("--background");
    expect(acts[0]).toContain("click");
    f.live.close();
});

test("a window click refuses an already true postcondition or web content before input", async () => {
    const f = liveFixture();
    Object.assign(f.snapshot.elements[1], { x: 10, y: 15, width: 55, height: 22 });
    const step = {
        op: "click" as const,
        delivery: "window" as const,
        target: saveButton,
        expect: { target: nameField, value: "old" },
    };
    expect(await f.live.run([step])).toMatchObject({ ok: false, effect: "none" });
    f.snapshot.elements.push({ index: 4, depth: 1, role: "AXWebArea" });
    expect(await f.live.run([{ ...step, expect: { target: nameField, value: "new" } }])).toMatchObject({
        ok: false,
        effect: "none",
    });
    expect(f.calls.every((args) => args[0] === "see")).toBe(true);
    f.live.close();
});

test("specialized controls verify reported state, avoid toggling twice and refuse unknown roles", async () => {
    const f = liveFixture();
    const rows = f.snapshot.elements;
    rows.push(
        { index: 4, depth: 1, role: "AXTabGroup" },
        { index: 5, depth: 2, role: "AXRadioButton", AXTitle: "Second", AXValue: "0", actions: ["AXPress"] },
        { index: 6, depth: 1, role: "AXSlider", AXIdentifier: "size", AXValue: "1", actions: ["AXIncrement"] },
        { index: 7, depth: 1, role: "AXCheckBox", AXIdentifier: "flag", AXValue: "0", actions: ["AXPress"] }
    );
    const run = f.native.run;
    f.native.run = async (call) => {
        const args = call.args;
        if (args[0] === "act") {
            expect(args).toContain("perform");
            const index = Number(args[args.indexOf("--element") + 1]);
            rows[index].AXValue = index === 6 ? "2" : "1";
        }
        return run(call);
    };
    const toggle = { op: "set_checked" as const, target: { identifier: "flag" }, checked: true };
    const tab = { op: "select_tab" as const, target: { label: "Second" } };
    const slider = {
        op: "adjust" as const,
        target: { identifier: "size" },
        direction: "increment" as const,
        value: "2",
    };
    const result = await f.live.run([toggle, toggle, tab, tab, slider]);
    expect(result).toMatchObject({ ok: true, completed: 5, metrics: { actions: 3, requests: 0 } });
    expect(result.deliveries.map((item) => item.effect)).toEqual([
        "dispatched",
        "already_satisfied",
        "dispatched",
        "already_satisfied",
        "dispatched",
    ]);
    expect(f.calls.at(-1)).toContain("AXIncrement");
    rows[7].AXValue = "2";
    expect((await f.live.run([toggle])).ok).toBe(false);
    rows[4].role = "AXGroup";
    expect((await f.live.run([tab])).ok).toBe(false);
    expect((await f.live.run([{ ...slider, direction: "decrement", value: "1" }])).ok).toBe(false);
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(3);
    f.live.close();
});

test("live routines learn only verified runs and bind input without changing the action", async () => {
    const f = liveFixture();
    const value = "draft";
    const learned = await f.live.learn([{ op: "set", target: nameField, value, expect: { target: nameField, value } }]);
    if (!learned.ok) {
        throw new Error(learned.error);
    }
    expect(learned.parameters).toEqual(["input1"]);
    expect(SafeJSON.stringify(learned.routine)).not.toContain("draft");
    await expect(f.live.replay(learned.routine, {})).rejects.toThrow("Missing routine");
    await expect(f.live.replay({ ...learned.routine, app: "Other" }, { input1: "x" })).rejects.toThrow(
        "another application"
    );
    expect(await f.live.replay(learned.routine, { input1: "new" })).toMatchObject({ ok: true, completed: 1 });
    expect(f.snapshot.elements[2].AXValue).toBe("new");
    const refused = await f.live.learn([
        { op: "click", target: { identifier: "missing" }, expect: { target: saveButton } },
    ]);
    expect(refused).not.toHaveProperty("routine");
    f.live.close();
});

test("live Jev fallback only runs on an exact miss and cannot select beyond allowed references", async () => {
    let requests = 0;
    const f = liveFixture(undefined, {
        evaluate: async () => {
            requests++;
            return evaluation({ target: { type: "choice", choice: "c0", probabilities: { c0: 1, abstain: 0 } } });
        },
    });
    const step = {
        op: "click" as const,
        target: saveButton,
        expect: { target: nameField },
        fallback: { intent: "Save", allowed: [saveButton] },
    };
    expect(await f.live.run([step])).toMatchObject({ ok: true, metrics: { requests: 0 } });
    const missing = { ...step, target: { label: "Store" } };
    const learned = await f.live.learn([missing]);
    if (!learned.ok) {
        throw new Error(learned.error);
    }
    expect(learned.metrics.requests).toBe(1);
    expect(learned.routine.steps[0]).toEqual({ op: "click", target: saveButton, expect: step.expect });
    expect(await f.live.replay(learned.routine)).toMatchObject({ ok: true, metrics: { requests: 0 } });
    expect(await f.live.run([{ ...missing, fallback: { intent: "Save", allowed: [nameField] } }])).toMatchObject({
        ok: false,
        effect: "none",
    });
    // The text field has no AXPress. Refuse before consulting a model.
    expect(requests).toBe(1);
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(3);
    f.live.close();
});

test("live decisions validate Apple output, reuse the isolated worker and never fall through to a cloud adapter", async () => {
    let starts = 0,
        closes = 0;
    const replies = ["c1", "abstain", "invented"];
    const adapter = new LiveDecision(
        { kind: "apple" },
        {
            apple: () =>
                new AppleDecision(async () => {
                    starts++;
                    return {
                        async request({ input }) {
                            expect(Object.keys(input).sort()).toEqual(["descriptions", "goal"]);
                            return { ok: true, choice: replies.shift() };
                        },
                        close() {
                            closes++;
                        },
                    };
                }),
            chat: async () => {
                throw new Error("Unexpected paid request");
            },
            evaluate: async () => {
                throw new Error("Unexpected evaluation");
            },
        }
    );
    const input = {
        signal: new AbortController().signal,
        timeoutMs: 1000,
        goal: "Increase",
        descriptions: ["Decrease", "Increase"],
    };
    expect(await adapter.choose(input)).toBe(1);
    await expect(adapter.choose(input)).rejects.toThrow("abstained");
    await expect(adapter.choose(input)).rejects.toThrow("outside");
    adapter.close();
    expect([starts, closes]).toEqual([1, 1]);
});

test("chat decisions require one complete result, and Jev retains its probability gate", async () => {
    const input = {
        signal: new AbortController().signal,
        timeoutMs: 1000,
        goal: "Save",
        descriptions: ["Save", "Cancel"],
    };
    const deps = {
        chat: async ({ onChunk }: Parameters<ChoiceProvider>[0]) => onChunk("c0\nc1\nEND"),
        evaluate: async () =>
            evaluation({ target: { type: "choice", choice: "c0", probabilities: { c0: 0.6, c1: 0.4, abstain: 0 } } }),
    };
    await expect(new LiveDecision({ kind: "chat", model: "fixture" }, deps).choose(input)).rejects.toThrow(
        "one decision"
    );
    await expect(new LiveDecision({ kind: "jev" }, deps).choose(input)).rejects.toThrow("abstained");
});

const predictedSave = {
    goal: "Save the draft",
    prefix: [
        {
            op: "set" as const,
            target: nameField,
            value: "local-draft",
            expect: { target: nameField, value: "local-draft" },
        },
    ],
    choices: [
        {
            id: "save",
            description: "Save changes",
            when: { target: nameField, value: "local-draft" },
            steps: [{ op: "click" as const, target: saveButton, expect: { target: saveButton } }],
        },
    ],
};

async function withControlConfig(run: () => Promise<void>) {
    const snapshot = env.testing.snapshot();
    const root = mkdtempSync(join(tmpdir(), "computer-accounts-"));
    try {
        env.testing.set("GENESIS_TOOLS_HOME", root);
        const dir = join(root, ".genesis-tools", "ai");
        mkdirSync(dir, { recursive: true });
        const entry = (id: string, provider: string, mode: string) => ({
            id,
            name: id,
            provider,
            billing: { mode },
            enabled: true,
            credentials: {},
            useEnvApiKey: false,
        });
        writeFileSync(
            join(dir, "config.json"),
            SafeJSON.stringify({
                version: CONFIG_VERSION,
                accounts: [
                    entry("acc_work", "openai-sub", "subscription"),
                    entry("acc_personal", "openai", "metered"),
                    entry("acc_proxy", "ai-proxy", "free"),
                    entry("acc_mislabeled", "openai", "subscription"),
                    entry("acc_mismatch", "openai-sub", "metered"),
                ],
                defaults: { account: { chat: "@account/acc_personal" } },
                models: {
                    aliases: { cheap: "@account/acc_personal:gpt-6-luna", work: "@account/acc_work:gpt-6-luna" },
                },
            })
        );
        await run();
    } finally {
        env.testing.restore(snapshot);
        await loadJevSettings();
    }
}

test("computer use checks resolved billing and provider before binding any AI account", async () => {
    await withControlConfig(async () => {
        const signal = new AbortController().signal;
        const hint = "tools control config set control.models all";
        for (const ref of [
            "openai/gpt-6-luna",
            "gpt-6-luna",
            "cheap",
            "@account/acc_personal:gpt-6-luna",
            "@proxy/openai/gpt-6-luna",
            "@account/acc_mislabeled:gpt-6-luna",
            "@account/acc_mismatch:gpt-6-luna",
        ]) {
            await expect(controlChatTarget(ref, signal)).rejects.toThrow(hint);
        }
        for (const ref of ["work", "openai-sub/gpt-6-luna", "@account/acc_work:gpt-6-luna"]) {
            expect((await controlChatAccount(ref)).account.id).toBe("acc_work");
        }
        for (const provider of ["typesafe", "vercel"] as const) {
            const evaluate = await createControlEvaluator({ provider });
            await expect(evaluate({ input: { state: {}, questions: {} } })).rejects.toThrow(hint);
        }
        await expect(controlChatAccount("@account/acc_missing:gpt-6-luna")).rejects.toThrow(hint);
        await setJevSetting("control.models", "all");
        expect((await controlChatAccount("cheap")).account.id).toBe("acc_personal");
        await requireControlJev();
        await setJevSetting("control.models", "off");
        await expect(controlChatAccount("work")).rejects.toThrow(
            "tools control config set control.models subscriptions"
        );
        await unsetJevSetting("control.models");
        await expect(controlChatAccount("cheap")).rejects.toThrow(hint);
    });
});

test("blocked predictors never start the prefix and vision refuses API accounts before capturing a window", async () => {
    await withControlConfig(async () => {
        const f = fixture();
        f.snapshot.elements.pop();
        const owner = new ComputerUse({
            liveFactory: (app) =>
                new LiveBridge(app, {
                    request: async ({ input }) => f.native.run({ args: z.array(z.string()).parse(input.args) }),
                    close() {},
                }),
        });
        try {
            const chat = { kind: "chat" as const, model: "cheap" };
            const hint = "tools control config set control.models all";
            await expect(
                owner.run_live({
                    session: { app: "Fixture" },
                    drive: { goal: "Choose a tab and say what it shows", model: { ...chat, share_window: true } },
                })
            ).rejects.toThrow(hint);
            expect(f.calls).toHaveLength(0);
            for (const planner of [chat, { kind: "jev" as const }]) {
                const result = await owner.run_live({ session: { app: "Fixture", planner }, predict: predictedSave });
                expect(result).toMatchObject({ ok: false, completed: 0, error: expect.stringContaining(hint) });
            }
            const live = owner.live({ app: "Fixture" });
            const result = await live.stream({
                model: "cheap",
                goal: "Save",
                choices: [{ id: "save", description: "Save", step: predictedSave.choices[0].steps[0] }],
            });
            expect(result).toMatchObject({ ok: false, completed: 0, error: expect.stringContaining(hint) });
            expect(f.calls.every((args) => args[0] === "see")).toBe(true);
        } finally {
            owner.close_session();
        }
    });
});

test("models off keeps exact actions available and blocks on-device inference, even in an open session", async () => {
    await withControlConfig(async () => {
        let started = false;
        const f = liveFixture(undefined, {
            liveApple: () => ({
                select: async () => {
                    started = true;
                    return "c0";
                },
            }),
        });
        try {
            await setJevSetting("control.models", "off");
            await expect(f.live.drive({ goal: "What is visible?" })).rejects.toThrow("models are off");
            expect(await f.live.predict(predictedSave)).toMatchObject({
                ok: false,
                completed: 0,
                error: expect.stringContaining("models are off"),
            });
            await expect(
                f.live.stream({
                    model: "work",
                    goal: "Save",
                    choices: [{ id: "save", description: "Save", step: predictedSave.choices[0].steps[0] }],
                })
            ).rejects.toThrow("models are off");
            const apple = new AppleDecision(async () => {
                started = true;
                throw new Error("Unreachable worker");
            });
            await expect(
                apple.select({
                    goal: "Save",
                    descriptions: ["Save"],
                    timeoutMs: 1000,
                    signal: new AbortController().signal,
                })
            ).rejects.toThrow("models are off");
            expect(started).toBe(false);
            expect(f.calls.some((args) => args[0] === "act")).toBe(false);
            expect(await f.live.run(predictedSave.prefix)).toMatchObject({
                ok: true,
                completed: 1,
                metrics: { requests: 0 },
            });
        } finally {
            f.live.close();
        }
    });
});

test("prediction overlaps the independent prefix, checks fresh state and shares one budget", async () => {
    const answer = Promise.withResolvers<string>();
    let started = false;
    const f = liveFixture(undefined, {
        liveApple: () => ({
            select: async (request) => {
                started = true;
                expect(request.descriptions).toEqual(["Save changes"]);
                expect(SafeJSON.stringify(request)).not.toContain("local-draft");
                return answer.promise;
            },
        }),
    });
    const run = f.native.run;
    f.native.run = async (call) => {
        if (call.args.includes("set")) {
            expect(started).toBe(true);
            answer.resolve("c0");
        }
        return run(call);
    };
    const result = await f.live.predict(predictedSave);
    expect(result).toMatchObject({
        ok: true,
        completed: 2,
        metrics: { requests: 1, actions: 2 },
        prediction: { choice: "save", admitted: true, adapter: "apple" },
    });
    expect(f.calls.map((args) => args[0])).toEqual(["see", "act", "see", "act"]);
    f.live.close();
});

test("prediction cannot act on a stale control or spend a second decision after a bad guess", async () => {
    const f = liveFixture(undefined, { liveApple: () => ({ select: async () => "c0" }) });
    const run = f.native.run;
    f.native.run = async (call) => {
        const reply = await run(call);
        if (call.args.includes("set")) {
            f.snapshot.elements[2].AXValue = "changed";
        }
        return reply;
    };
    const result = await f.live.predict(predictedSave);
    expect(result).toMatchObject({
        ok: false,
        completed: 1,
        metrics: { requests: 1, actions: 1 },
        prediction: { choice: "save", admitted: false },
    });
    expect(f.calls.map((args) => args[0])).toEqual(["see", "act", "see"]);
    f.live.close();
});

test("a failed prefix cancels pending inference and does not run the predicted branch", async () => {
    let cancelled = false;
    const f = liveFixture(undefined, {
        liveApple: () => ({
            select: ({ signal }) =>
                new Promise((resolve) => {
                    signal.addEventListener(
                        "abort",
                        () => {
                            cancelled = true;
                            resolve("c0");
                        },
                        { once: true }
                    );
                }),
        }),
    });
    const result = await f.live.predict({
        ...predictedSave,
        prefix: [{ ...predictedSave.prefix[0], target: { label: "gone" } }],
    });
    expect(result).toMatchObject({ ok: false, completed: 0, prediction: { admitted: false } });
    expect(cancelled).toBe(true);
    expect(f.calls.map((args) => args[0])).toEqual(["see"]);
    f.live.close();
});

test("prediction validates every possible path before starting any input or model", async () => {
    const f = liveFixture();
    await expect(
        f.live.predict({ ...predictedSave, choices: [...predictedSave.choices, ...predictedSave.choices] })
    ).rejects.toThrow("unique");
    await expect(
        f.live.predict({
            ...predictedSave,
            prefix: Array(49).fill(predictedSave.prefix[0]),
            choices: [
                {
                    ...predictedSave.choices[0],
                    steps: [...predictedSave.choices[0].steps, ...predictedSave.choices[0].steps],
                },
            ],
        })
    ).rejects.toThrow("50 steps");
    expect(f.calls).toHaveLength(0);
    f.live.close();
});

function visionFixture(
    next: VisionAdapter["next"],
    config: {
        secure?: boolean;
        interrupt?: boolean;
        repainted?: boolean;
        completion?: string;
        stale?: boolean;
        uncertain?: boolean;
    } = {}
) {
    const f = fixture();
    if (!config.secure) {
        f.snapshot.elements.pop();
    }
    Object.assign(f.snapshot.elements[1], { x: -450, y: 150, width: 50, height: 25, AXTitle: "Open" });
    Object.assign(f.snapshot.elements[2], { x: -400, y: 220, width: 100, height: 30 });
    let observation = 0;
    let asked = 0;
    let closes = 0;
    let actions = 0;
    const commands: string[] = [];
    const computer = new ComputerUse({
        liveVision: () => ({
            next: (request) => {
                asked++;
                return next(request);
            },
            close: () => {
                closes++;
            },
        }),
        liveFactory: (app) =>
            new LiveBridge(app, {
                async request({ input }) {
                    const args = z.array(z.string()).parse(input.args);
                    commands.push(args[0]);
                    switch (args[0]) {
                        case "frames":
                            return { ok: true, frames: [] };
                        case "stop-frames":
                            return { ok: true };
                        case "wake":
                            return { ok: true, sequence: 0 };
                        case "watch":
                            return { ok: true, current: !(config.interrupt && observation === 1) };
                        case "current":
                            return { ok: true, current: !(config.stale && observation === 1 && asked > 0) };
                        case "see": {
                            const reply = await f.native.run({ args });
                            const image = `pixels-${++observation}`;
                            await Bun.write(f.snapshot.screenshot.path, image);
                            return {
                                ...reply,
                                perception: {
                                    capture: {
                                        id: "capture",
                                        pngHash: createHash("sha256").update(image).digest("hex"),
                                    },
                                },
                            };
                        }
                        case "act": {
                            actions++;
                            if (config.completion) {
                                f.snapshot.elements.push({
                                    index: 3,
                                    depth: 1,
                                    role: "AXStaticText",
                                    AXValue: config.completion,
                                    AXIdentifier: "status",
                                    x: -420,
                                    y: 120,
                                    width: 80,
                                    height: 25,
                                });
                            }
                            if (config.repainted && actions === 1) {
                                return { ok: false, dispatchState: "not_started", frameInvalidated: true };
                            }
                            if (config.uncertain) {
                                throw new Error("transport lost");
                            }
                            f.snapshot.elements[1].AXTitle = "Next";
                            return f.native.run({ args });
                        }
                        default:
                            throw new Error("Unexpected bridge call");
                    }
                },
                close() {},
            }),
    });
    return { computer, commands, calls: f.calls, counts: () => ({ closes, actions }) };
}

test("the front window is asked for again, not the window that was read before", async () => {
    const f = fixture();
    await f.computer.get_app_state({ app: "Fixture" });
    await f.computer.get_app_state({ app: "Fixture", front_window: true });
    const last = f.calls.findLast((args) => args[0] === "see");
    expect(last).toContain("--front-window");
    expect(last).not.toContain("--window-id");
});

const sessionInput = { app: "Fixture" };
const finished = { target: { identifier: "name" }, value: "project" };
const visualGoal = 'Open the editor and set the name to "project"';

test("run_live drives new window pixels through MCP and verifies exact readback without another model call", async () => {
    const seen: string[] = [];
    const f = visionFixture(async ({ frame, prompt }) => {
        seen.push(new TextDecoder().decode(frame.bytes));
        expect(prompt).not.toContain("SECRET");
        expect(prompt).not.toContain("file:");
        if (seen.length === 1) {
            expect(prompt).toContain("Click Open");
            return { command: "A1", inferenceMs: 12 };
        }
        expect(prompt).toContain("Click Next");
        expect(prompt).toContain("Click Open");
        return { command: "A2", inferenceMs: 10 };
    });
    const result = await invokeComputerTool({
        computer: f.computer,
        name: "run_live",
        input: { session: sessionInput, drive: { goal: visualGoal, until: finished } },
    });
    expect(result).toMatchObject({ ok: true, status: "verified", completed: 2, metrics: { requests: 2, actions: 2 } });
    expect(seen).toEqual(["pixels-1", "pixels-2"]);
    // Reading the words of a picture takes about a second, so a run reads them only when the session asks for them.
    expect(f.calls.some((args) => args.includes("--perception"))).toBe(false);
    expect(f.counts()).toEqual({ closes: 1, actions: 2 });
    expect(f.commands.at(-1)).toBe("stop-frames");
    expect(SafeJSON.stringify(result)).not.toContain("project");
    expect(result).not.toHaveProperty("state");
});

test("vision discards a completed stale prediction and validates the new answer against its own image", async () => {
    const f = visionFixture(
        async ({ frame }) => ({
            command: new TextDecoder().decode(frame.bytes) === "pixels-1" ? "A1" : "ANSWER Green",
        }),
        { stale: true }
    );
    const result = await f.computer.run_live({ session: sessionInput, drive: { goal: "What is shown?" } });
    expect(result).toMatchObject({
        ok: true,
        status: "reported",
        answer: "Green",
        metrics: { requests: 2, actions: 0 },
    });
    expect(f.counts().actions).toBe(0);
});

test("a repaint during generation cancels the obsolete request before planning again", async () => {
    let interrupted = false;
    const f = visionFixture(
        async ({ signal, frame }) => {
            if (new TextDecoder().decode(frame.bytes) === "pixels-1") {
                return new Promise((_, reject) =>
                    signal.addEventListener(
                        "abort",
                        () => {
                            interrupted = true;
                            reject(signal.reason);
                        },
                        { once: true }
                    )
                );
            }
            return { command: "DONE" };
        },
        { interrupt: true }
    );
    const result = await f.computer.run_live({
        session: sessionInput,
        drive: { goal: "Observe the progress until the copy ends" },
    });
    expect(result).toMatchObject({ ok: true, status: "reported", metrics: { requests: 2, actions: 0 } });
    expect(interrupted).toBe(true);
});

test("a repeat goal tracks the original patch only across a unique move in the same context", async () => {
    const f = fixture();
    f.snapshot.elements.splice(1);
    const state = await f.computer.get_app_state({ app: "Fixture", image: true });
    const plan = readDrive({ goal: "Keep clicking the square", until: finished });
    const { createCanvas } = await loadCanvas();
    function draw(squares: number[]) {
        const canvas = createCanvas(240, 180);
        const context = canvas.getContext("2d");
        context.fillStyle = "white";
        context.fillRect(0, 0, 240, 180);
        context.fillStyle = "purple";
        for (let i = 0; i < 3; i++) {
            const cx = 40 + 80 * i;
            if (squares.includes(i)) {
                context.fillRect(cx - 30, 60, 60, 60);
            } else {
                context.beginPath();
                context.arc(cx, 90, 30, 0, Math.PI * 2);
                context.fill();
            }
        }
        return canvas.toBuffer("image/png");
    }
    try {
        const first = await groundWindow(state, draw([2]), plan, []);
        const choice = first.decode("A3");
        if (choice.op !== "point") {
            throw new Error("Missing visual landmark");
        }
        const tracker = first.track(choice);
        expect(tracker).toBeDefined();
        const moved = await groundWindow({ ...state, window: { ...state.window } }, draw([0]), plan, [], { tracker });
        expect(moved.tracked).toMatchObject({ op: "point", x: 1 / 6 });
        for (const layout of [[2], [0, 1], []]) {
            expect((await groundWindow(state, draw(layout), plan, [], { tracker })).tracked).toBeUndefined();
        }
        expect(
            (await groundWindow(state, draw([0]), { ...plan, until: undefined }, [], { tracker })).tracked
        ).toBeUndefined();
        expect(
            (
                await groundWindow({ ...state, window: { ...state.window, title: "Other" } }, draw([0]), plan, [], {
                    tracker,
                })
            ).tracked
        ).toBeUndefined();
    } finally {
        f.computer.close_session();
    }
});

test("a goal can name its final visible text without a scripted condition", async () => {
    for (const completion of ["Ready", "Not Ready"]) {
        const f = visionFixture(
            async ({ prompt }) => ({ command: prompt.includes('"visibleText":["') ? "DONE" : "A1" }),
            { completion }
        );
        const result = await f.computer.run_live({
            session: sessionInput,
            drive: { goal: "Open the editor. Finish when Ready appears." },
        });
        expect(result.ok).toBe(completion === "Ready");
        if (result.ok) {
            expect(result).toMatchObject({
                status: "verified",
                verifiedBy: "goal_text",
                metrics: { requests: 1, actions: 1 },
            });
        }
    }
});

test("a last-moment repaint can only trigger fresh planning before delivery", async () => {
    const f = visionFixture(
        async ({ frame }) => ({ command: new TextDecoder().decode(frame.bytes) === "pixels-1" ? "A1" : "A2" }),
        { repainted: true }
    );
    const result = await f.computer.run_live({ session: sessionInput, drive: { goal: visualGoal, until: finished } });
    expect(result).toMatchObject({
        ok: true,
        status: "verified",
        completed: 1,
        trace: [
            { effect: "not_started", stale: true },
            { op: "set", effect: "dispatched" },
        ],
    });
    expect(f.commands.filter((c) => c === "see")).toHaveLength(2);
});

test("questions cannot turn a model's target selection into an action", async () => {
    const f = visionFixture(async ({ codes }) => {
        expect(codes).toEqual(["ANSWER"]);
        return { command: "POINT 30 40" };
    });
    const result = await f.computer.run_live({ session: sessionInput, drive: { goal: "Which item is blue?" } });
    expect(result.ok).toBe(false);
    expect(f.counts().actions).toBe(0);
});

test("visual clicks use the bound image scale, negative window origin and background delivery", async () => {
    const f = visionFixture(async () => ({ command: "POINT 750 500" }));
    const result = await f.computer.run_live({
        session: sessionInput,
        drive: { goal: "Pick the icon", until: { target: { label: "Next" } } },
    });
    expect(result).toMatchObject({ ok: true, status: "verified" });
    const act = f.calls.find((args) => args[0] === "act");
    expect(act).toContain("-200,250");
    expect(act).toContain("--background");
});

test("visual input is bounded, strict and never repeated after transport loss", async () => {
    for (const command of ["POINT 1000 200", "A9", "A1\nA2", "POINT 500 500", "DONE"]) {
        const f = visionFixture(async () => ({ command }));
        const result = await f.computer.run_live({
            session: sessionInput,
            drive: { goal: visualGoal, allow_points: false, until: finished },
        });
        expect(result.ok).toBe(false);
        expect(f.counts().actions).toBe(0);
    }
    for (const max_actions of [0, 1]) {
        const f = visionFixture(async () => ({ command: "A1" }), { uncertain: true });
        const result = await f.computer.run_live({ session: sessionInput, drive: { goal: visualGoal, max_actions } });
        expect(result.ok).toBe(false);
        expect(f.counts().actions).toBe(max_actions);
        if (max_actions) {
            expect(result).toMatchObject({ trace: [{ effect: "unknown" }] });
        }
    }
});

test("a literal visible first click can skip inference, an authentication barrier never sends pixels", async () => {
    let calls = 0;
    for (const secure of [false, true]) {
        const f = visionFixture(
            async () => {
                calls++;
                return { command: "STOP" };
            },
            { secure }
        );
        const result = await f.computer.run_live({
            session: sessionInput,
            drive: { goal: "Click Open", until: { target: { label: "Next" } } },
        });
        expect(result.ok).toBe(!secure);
        expect(f.counts().actions).toBe(secure ? 0 : 1);
    }
    expect(calls).toBe(0);
});

test("visual models are explicitly selected, and text planning cannot grant access to window pixels", async () => {
    const chat = { kind: "chat", model: "fixture" };
    const drive = { goal: "Identify the chart" };
    expect(
        computerSchemas.run_live.safeParse({ session: sessionInput, drive: { ...drive, model: chat } }).success
    ).toBe(false);
    expect(
        computerSchemas.run_live.safeParse({
            session: sessionInput,
            drive: { ...drive, model: { ...chat, share_window: true } },
        }).success
    ).toBe(true);
    expect(computerSchemas.run_live.safeParse({ session: sessionInput, drive, predict: predictedSave }).success).toBe(
        false
    );
    const f = visionFixture(async () => ({ command: "DONE" }));
    await expect(
        f.computer.run_live({ session: { ...sessionInput, planner: { kind: "jev" } }, drive })
    ).rejects.toThrow("drive.model");
    expect(f.commands).toEqual([]);
});

test("Apple vision transfers a capture identity and a local path without serializing image bytes", async () => {
    const inputs: Record<string, unknown>[] = [];
    const adapter = new AppleVision(async () => ({
        async request({ input }) {
            inputs.push(input);
            return { ok: true, command: "A1", inferenceMs: 12 };
        },
        close() {},
    }));
    const turn = { signal: new AbortController().signal, timeoutMs: 1000 };
    await adapter.prepare(turn);
    const reply = await adapter.next({
        ...turn,
        frame: { bytes: new Uint8Array(100000), url: "file:///tmp/fixture.png", pngHash: "digest" },
        prompt: "choose",
        codes: ["A1", "STOP"],
    });
    expect(reply.command).toBe("A1");
    expect(inputs[1]).toEqual({
        turn: 1,
        path: "/tmp/fixture.png",
        pngHash: "digest",
        prompt: "choose",
        codes: ["A1", "STOP"],
    });
    adapter.close();
});

test("run_live exposes predictive chat and Jev over MCP without leaking step inputs", async () => {
    for (const planner of [{ kind: "chat", model: "fixture" }, { kind: "jev" }]) {
        const f = fixture();
        f.snapshot.elements[3].AXSubrole = undefined;
        const computer = new ComputerUse({
            liveFactory: (app) =>
                new LiveBridge(app, {
                    async request({ input }) {
                        return f.native.run({ args: z.array(z.string()).parse(input.args) });
                    },
                    close() {},
                }),
            liveProvider: async (request) => {
                expect(request.single).toBe(true);
                expect(request.model).toBe("fixture");
                expect(SafeJSON.stringify(request)).not.toContain("local-draft");
                request.onChunk("c0\nEND");
            },
            evaluate: async (request) => {
                expect(SafeJSON.stringify(request.input)).not.toContain("local-draft");
                return evaluation({ target: { type: "choice", choice: "c0", probabilities: { c0: 1, abstain: 0 } } });
            },
        });
        const result = await invokeComputerTool({
            computer,
            name: "run_live",
            input: { session: { app: "Fixture", planner }, predict: predictedSave },
        });
        expect(result).toMatchObject({
            ok: true,
            completed: 2,
            prediction: { adapter: planner.kind, choice: "save", admitted: true },
        });
        expect(result).not.toHaveProperty("state");
        computer.close_session();
    }
});

const streamingFixture = {
    model: "fixture",
    goal: "Update name",
    choices: [
        {
            id: "write",
            description: "Fill name",
            step: {
                op: "set" as const,
                target: nameField,
                value: "local-only",
                expect: { target: nameField, value: "local-only" },
            },
        },
    ],
};

test("live provider dispatch begins on a complete choice while generation continues", async () => {
    const first = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const f = liveFixture(undefined, {
        liveProvider: async ({ onChunk, choices }) => {
            expect(SafeJSON.stringify(choices)).not.toContain("local-only");
            onChunk("wri");
            expect(f.calls.some((args) => args[0] === "act")).toBe(false);
            onChunk("te\n");
            await finish.promise;
            onChunk("END");
        },
    });
    const run = f.native.run;
    f.native.run = async (call) => {
        const reply = await run(call);
        if (call.args[0] === "act") {
            first.resolve();
        }
        return reply;
    };
    const pending = f.live.stream(streamingFixture);
    await first.promise;
    expect(f.snapshot.elements[2].AXValue).toBe("local-only");
    finish.resolve();
    expect(await pending).toMatchObject({ ok: true, completed: 1, metrics: { requests: 1, actions: 1 } });
    f.live.close();
});

test("a streamed step is judged against the state after the model answered, not before it", async () => {
    const box = { index: 4, depth: 1, role: "AXCheckBox", AXIdentifier: "flag", AXValue: "1", actions: ["AXPress"] };
    const f = liveFixture(undefined, {
        liveProvider: async ({ onChunk }) => {
            // Someone unticks the box while the model is still answering.
            box.AXValue = "0";
            onChunk("tick\nEND");
        },
    });
    f.snapshot.elements.push(box);
    const run = f.native.run;
    f.native.run = async (call) => {
        if (call.args.includes("AXPress")) {
            box.AXValue = "1";
        }

        return run(call);
    };
    const result = await f.live.stream({
        model: "fixture",
        goal: "Tick the box",
        choices: [
            {
                id: "tick",
                description: "Tick the box",
                step: { op: "set_checked", target: { identifier: "flag" }, checked: true },
            },
        ],
    });
    expect(result).toMatchObject({ ok: true, completed: 1, metrics: { actions: 1 } });
    expect(box.AXValue).toBe("1");
    f.live.close();
});

test("live streams reject incomplete, duplicate and unauthorized choices without replaying the prefix", async () => {
    for (const text of ["write", "other\nEND", "write\nwrite\nEND", "END", "write\n"]) {
        const f = liveFixture(undefined, { liveProvider: async ({ onChunk }) => onChunk(text) });
        const result = await f.live.stream(streamingFixture);
        expect(result.ok).toBe(false);
        const actions = f.calls.filter((args) => args[0] === "act");
        expect(actions.length).toBeLessThanOrEqual(text.startsWith("write\n") ? 1 : 0);
        expect(result.completed).toBe(actions.length);
        f.live.close();
    }
});

test("run_live through MCP releases its child and exposes no disposable references", async () => {
    const f = fixture();
    f.snapshot.elements[3].AXSubrole = undefined;
    let closed = 0;
    const computer = new ComputerUse({
        liveFactory: (app) =>
            new LiveBridge(app, {
                async request({ input }) {
                    return f.native.run({ args: z.array(z.string()).parse(input.args) });
                },
                close() {
                    closed++;
                },
            }),
    });
    const step = { op: "click", target: saveButton, expect: { target: nameField } };
    const invoke = (steps: unknown[]) =>
        invokeComputerTool({
            computer,
            name: "run_live",
            input: { session: { app: "Fixture", window_index: 0 }, steps },
        });
    await expect(invoke([{ ...step, fallback: { intent: "Save", allowed: [saveButton] } }])).rejects.toThrow(
        "jev:true"
    );
    expect(f.calls).toHaveLength(0);
    const result = await invoke([step]);
    expect(result).toMatchObject({ ok: true, completed: 1 });
    expect(result).not.toHaveProperty("state");
    expect(f.calls[0]).toContain("--window-index");
    expect(closed).toBe(2);
});

test("timed scroll extends the default timeout but preserves an explicit timeout", async () => {
    for (const explicit of [undefined, 4000]) {
        const f = fixture();
        const state = await f.computer.get_app_state({ app: "Fixture", image: false });
        await f.computer.scroll({
            app: "Fixture",
            revision: state.revision,
            element_index: 0,
            direction: "down",
            seconds: 15,
            ...(explicit === undefined ? {} : { timeout_ms: explicit }),
        });
        const index = f.calls.findIndex((args) => args[0] === "act");
        expect(f.timeouts[index]).toBe(explicit ?? 20_000);
        expect(f.calls[index]).toContain("--time");
    }
});
function evaluation(answers: EvaluationResponse["answers"]): EvaluationResponse {
    return {
        model: "fixture",
        answers,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
        rounding: undefined,
        providerMetadata: undefined,
    };
}
test("standalone host replies reread native evidence and consume no additional model request", async () => {
    let requests = 0;
    const f = fixture({
        evaluate: async () => {
            if (++requests > 1) {
                throw new Error("Host reply called Jev again");
            }
            return evaluation({
                target: { type: "choice", choice: "abstain", probabilities: { c0: 0.2, abstain: 0.8 } },
                coverage: { type: "boolean", probability: 0.4 },
                conflict: { type: "boolean", probability: 0 },
            });
        },
    });
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const first = await f.computer.resolve_target({ app: "Fixture", intent: "Save this", chooser: "auto" });
    const packet = first.packet;
    if (!packet) {
        throw new Error("Expected host packet");
    }
    const host_decision = { packet, answer: { packetId: packet.packetId, choice: "c0", evidence: ["e1"] } };
    const accepted = await f.computer.resolve_target({ app: "Fixture", intent: "Save this", host_decision });
    expect(accepted.source).toBe("host");
    expect(accepted.selected?.identifier).toBe("save");
    expect(accepted.metrics.requests).toBe(0);
    expect(f.calls.filter((args) => args[0] === "see")).toHaveLength(2);
    f.snapshot.elements[1].AXTitle = "Delete";
    await expect(f.computer.resolve_target({ app: "Fixture", intent: "Save this", host_decision })).rejects.toThrow(
        "changed"
    );
    expect(requests).toBe(1);
    expect(f.calls.every((args) => args[0] === "see")).toBe(true);
});
test("standalone assist gates Jev before observation and exact assist spends no requests", async () => {
    const f = fixture({
        evaluate: async () => {
            throw new Error("Exact assist must not call Jev");
        },
    });
    await expect(
        invokeComputerTool({
            computer: f.computer,
            name: "assist_task",
            input: {
                app: "Fixture",
                goal: "Save",
                chooser: "jev",
            },
        })
    ).rejects.toThrow("jev:true");
    await expect(f.computer.assist_task({ app: "Fixture", goal: "Save" })).rejects.toThrow("exact completion");
    expect(f.calls).toHaveLength(0);
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const result = await f.computer.assist_task({
        app: "Fixture",
        goal: "Save",
        exact: { identifier: "name", value: "old" },
        max_requests: 0,
    });
    expect(result.status).toBe("verified");
    expect(result.metrics.requests).toBe(0);
    expect(result.metrics.actions).toBe(0);
    expect(() => f.computer.find({ app: "Fixture", query: "Save" })).toThrow("get_app_state");
});
test("standalone assist routes one Jev choice without preparing native AX and verifies exact readback", async () => {
    const evaluations: Parameters<Evaluator>[0][] = [];
    const f = fixture({
        evaluate: async (call) => {
            evaluations.push(call);
            const input = evaluationSchema.parse(call.input);
            const target = input.questions.target;
            if (target.type !== "choice") {
                throw new Error("Expected target choice");
            }
            const choices = Object.keys(target.criteria);
            const choice = choices.find((key) => key !== "abstain")!;
            return evaluation({
                target: {
                    type: "choice",
                    choice,
                    probabilities: Object.fromEntries(choices.map((key) => [key, key === choice ? 1 : 0])),
                },
            });
        },
    });
    const run = f.native.run;
    f.native.run = async (call) => {
        if (call.args[0] === "act") {
            f.snapshot.elements[2].AXValue = "saved";
        }
        return run(call);
    };
    const result = await f.computer.assist_task({
        app: "Fixture",
        goal: "Save changes",
        chooser: "jev",
        jev: true,
        provider: "typesafe",
        exact: { identifier: "name", value: "saved" },
        max_steps: 1,
        max_requests: 1,
    });
    expect(result.status).toBe("verified");
    expect(result.metrics.actions).toBe(1);
    expect(result.metrics.requests).toBe(1);
    expect(evaluations[0].provider).toBe("typesafe");
    expect(f.calls.find((args) => args[0] === "act")).not.toContain("--prepare");
    expect(() => f.computer.find({ app: "Fixture", query: "Save" })).toThrow("get_app_state");
});
test("standalone assist cannot recover uncertain delivery or spend above its request cap", async () => {
    const f = fixture({
        evaluate: async () => {
            throw new Error("No request is permitted");
        },
    });
    const run = f.native.run;
    f.native.run = async (call) => {
        const result = await run(call);
        if (call.args[0] === "act") {
            return { ...result, ok: false, dispatchState: "uncertain", error: "Lost reply" };
        }
        return result;
    };
    const capped = await f.computer.assist_task({
        app: "Fixture",
        goal: "Save changes",
        chooser: "jev",
        jev: true,
        exact: { identifier: "name", value: "saved" },
        max_requests: 0,
    });
    expect(capped.status).toBe("stopped");
    expect(capped.metrics.actions).toBe(0);
    const uncertain = await f.computer.assist_task({
        app: "Fixture",
        goal: "Save",
        chooser: "auto",
        jev: true,
        exact: { identifier: "name", value: "saved" },
        max_requests: 0,
        recovery: { mode: "bounded" },
    });
    // This fixture contains a secure field; recovery must stop before dispatch.
    expect(uncertain.status).toBe("stopped");
    expect(uncertain.reason).toContain("Authentication");
    f.snapshot.elements.splice(3, 1);
    const lost = await f.computer.assist_task({
        app: "Fixture",
        goal: "Save",
        chooser: "auto",
        jev: true,
        exact: { identifier: "name", value: "saved" },
        max_requests: 0,
        recovery: { mode: "bounded" },
    });
    expect(lost.status).toBe("unknown");
    expect(lost.metrics.actions).toBe(1);
    expect(lost.metrics.requests).toBe(0);
    expect(lost.recoveries[0].category).toBe("transport_uncertainty");
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(1);
    const controller = new AbortController();
    controller.abort();
    await expect(
        f.computer.assist_task({
            app: "Fixture",
            goal: "Save",
            signal: controller.signal,
            exact: { identifier: "name", value: "saved" },
        })
    ).rejects.toThrow();
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(1);
});
test("standalone semantic form fill requires Jev, keeps supplied values local and invalidates old refs", async () => {
    const calls: Parameters<Evaluator>[0][] = [];
    const evaluate: Evaluator = async (call) => {
        calls.push(call);
        const input = evaluationSchema.parse(call.input);
        const target = input.questions.target;
        if (target.type !== "choice") {
            throw new Error("Expected a target choice.");
        }
        const choices = Object.keys(target.criteria);
        const choice = choices.find((value) => value !== "abstain") ?? "abstain";
        return evaluation({
            target: {
                type: "choice",
                choice,
                probabilities: Object.fromEntries(choices.map((value) => [value, value === choice ? 1 : 0])),
            },
        });
    };
    const f = fixture({ evaluate });
    await expect(
        invokeComputerTool({
            computer: f.computer,
            name: "fill_form",
            input: { app: "Fixture", data: { name: "Private Person" } },
        })
    ).rejects.toThrow();
    const wrongDocument = await f.computer.fill_form({
        app: "Fixture",
        data: { name: "Private Person" },
        window_id: 10,
        expected_url: "https://example.test/form",
        jev: true,
        provider: "typesafe",
    });
    expect(wrongDocument.status).toBe("stopped");
    expect(wrongDocument.reason).toContain("expected_url");
    expect(calls).toHaveLength(0);
    const result = await f.computer.fill_form({
        app: "Fixture",
        data: { name: "Private Person" },
        window_id: 10,
        jev: true,
        provider: "typesafe",
    });
    expect(result.status).toBe("filled");
    expect(result.reason).toContain("not submitted");
    expect(f.snapshot.elements[2].AXValue).toBe("Private Person");
    expect(calls).toHaveLength(1);
    expect(calls[0].provider).toBe("typesafe");
    expect(SafeJSON.stringify(calls[0].input)).not.toContain("Private Person");
    expect(f.calls.find((args) => args.includes("--action") && args.includes("set"))).not.toContain("--prepare");
    expect(() => f.computer.find({ app: "Fixture", query: "name" })).toThrow("get_app_state");
});
test("a background form fill writes a web field with a plain set, never a prepared paste", async () => {
    const evaluate: Evaluator = async (call) => {
        const target = evaluationSchema.parse(call.input).questions.target;
        if (target.type !== "choice") {
            throw new Error("Expected a target choice.");
        }
        const entries = Object.entries(target.criteria);
        const choice = entries.find(([, value]) => SafeJSON.stringify(value).includes("email"))?.[0] ?? "abstain";
        return evaluation({
            target: {
                type: "choice",
                choice,
                probabilities: Object.fromEntries(entries.map(([key]) => [key, key === choice ? 1 : 0])),
            },
        });
    };
    const webForm = () => {
        const f = fixture({ evaluate });
        f.snapshot.elements.push(
            { index: 4, depth: 1, role: "AXWebArea", AXTitle: "Fixture page", actions: [] },
            { index: 5, depth: 2, role: "AXTextField", AXIdentifier: "email", AXValue: "", valueSettable: true }
        );
        return f;
    };
    const background = webForm();
    const result = await background.computer.fill_form({
        app: "Fixture",
        data: { email: "alice@example.com" },
        jev: true,
        activate: false,
    });
    expect(result.status).toBe("filled");
    const write = background.calls.find((args) => args[0] === "act")!;
    expect(write[write.indexOf("--action") + 1]).toBe("set");
    expect(write).not.toContain("--prepare");
    // The default keeps the prepared paste for a web field, which brings the app to the front.
    const foreground = webForm();
    await foreground.computer.fill_form({ app: "Fixture", data: { email: "alice@example.com" }, jev: true });
    const paste = foreground.calls.find((args) => args[0] === "act")!;
    expect(paste[paste.indexOf("--action") + 1]).toBe("paste");
    expect(paste).toContain("--prepare");
});
function choosing(identifier: string): Evaluator {
    return async (call) => {
        const target = evaluationSchema.parse(call.input).questions.target;
        if (target.type !== "choice") {
            throw new Error("Expected a target choice.");
        }
        const entries = Object.entries(target.criteria);
        const choice =
            entries.find(([, value]) => SafeJSON.stringify(value).toLowerCase().includes(identifier))?.[0] ?? "abstain";
        return evaluation({
            target: {
                type: "choice",
                choice,
                probabilities: Object.fromEntries(entries.map(([key]) => [key, key === choice ? 1 : 0])),
            },
        });
    };
}
test("a background form fill stops at a native dropdown instead of opening its menu", async () => {
    const f = fixture({ evaluate: choosing("priority") });
    f.snapshot.elements.push({
        index: 4,
        depth: 1,
        role: "AXPopUpButton",
        AXIdentifier: "priority",
        AXDescription: "Priority",
        AXValue: "Low",
        valueSettable: false,
        actions: ["AXPress"],
    });
    const result = await f.computer.fill_form({
        app: "Fixture",
        data: { priority: "High" },
        jev: true,
        activate: false,
    });
    expect(result.status).toBe("stopped");
    expect(result.reason).toContain("native dropdown");
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(0);
    expect(f.snapshot.elements[4].AXValue).toBe("Low");
});
test("a background fill that empties a rich-text editor counts its read-back newline as empty", async () => {
    const f = fixture({ evaluate: choosing("message") });
    f.snapshot.elements.push(
        { index: 4, depth: 1, role: "AXWebArea", AXTitle: "Fixture page", actions: [] },
        { index: 5, depth: 2, role: "AXTextArea", AXIdentifier: "message", AXValue: "draft", valueSettable: true }
    );
    const run = f.native.run;
    f.native.run = async (call) => {
        const result = await run(call);
        const { args } = call;
        if (args[0] !== "act" || args[args.indexOf("--value") + 1] !== "") {
            return result;
        }
        // An emptied Lexical editor reads back as one newline.
        const row = f.snapshot.elements.find(
            (element) => element.index === Number(args[args.indexOf("--element") + 1])
        );
        if (row) {
            row.AXValue = "\n";
        }
        return { ...result, after: structuredClone(f.snapshot) };
    };
    const result = await f.computer.fill_form({ app: "Fixture", data: { message: "" }, jev: true, activate: false });
    expect(result.status).toBe("filled");
    expect(f.snapshot.elements[5].AXValue).toBe("\n");
});
test("structured fill admits dropdowns once and never sends selected or supplied values to Jev", async () => {
    const inputs: unknown[] = [];
    const f = fixture({
        evaluate: async (call) => {
            inputs.push(call.input);
            const input = evaluationSchema.parse(call.input);
            const target = input.questions.target;
            if (target.type !== "choice") {
                throw new Error("Expected target choice");
            }
            const entries = Object.entries(target.criteria);
            const dropdown = entries.find(
                ([, value]) =>
                    typeof value === "object" && value !== null && "role" in value && value.role === "AXPopUpButton"
            );
            const choice = dropdown?.[0] ?? entries.find(([key]) => key !== "abstain")?.[0] ?? "abstain";
            return evaluation({
                target: {
                    type: "choice",
                    choice,
                    probabilities: Object.fromEntries(entries.map(([key]) => [key, key === choice ? 1 : 0])),
                },
            });
        },
    });
    f.snapshot.elements.push({
        index: 4,
        depth: 1,
        role: "AXPopUpButton",
        AXIdentifier: "priority",
        AXDescription: "Priority",
        AXValue: "Current private option",
        valueSettable: false,
        actions: ["AXPress"],
    });
    const result = await f.computer.fill_form({
        app: "Fixture",
        data: { priority: "Private selected option", name: "Private name" },
        jev: true,
    });
    expect(result.status).toBe("filled");
    expect(result.filled.map((item) => item.binding)).toEqual(["id:priority", "id:name"]);
    expect(f.snapshot.elements[4].AXValue).toBe("Private selected option");
    expect(inputs).toHaveLength(2);
    for (const value of ["Current private option", "Private selected option", "Private name"]) {
        expect(SafeJSON.stringify(inputs)).not.toContain(value);
    }
});
test("form fill stops on native validation errors even when the supplied value reads back exactly", async () => {
    const f = fixture({
        evaluate: async (call) => {
            const input = evaluationSchema.parse(call.input);
            const target = input.questions.target;
            if (target.type !== "choice") {
                throw new Error("Expected target choice");
            }
            return evaluation({ target: { type: "choice", choice: "c0", probabilities: { c0: 1, abstain: 0 } } });
        },
    });
    const run = f.native.run;
    f.native.run = async (call) => {
        if (call.args[0] === "act") {
            f.snapshot.elements[2].AXInvalid = "1";
        }
        return run(call);
    };
    const result = await f.computer.fill_form({
        app: "Fixture",
        data: { name: "Rejected value", next: "Must not be written" },
        jev: true,
    });
    expect(result.status).toBe("stopped");
    expect(result.reason).toContain("validation error");
    expect(f.snapshot.elements[2].AXValue).toBe("Rejected value");
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(1);
});
test("standalone workflows use native writes without preparation and require Jev before selector repair", async () => {
    let evaluationCalls = 0;
    const evaluate: Evaluator = async () => {
        evaluationCalls++;
        throw new Error("Exact workflow must not call Jev.");
    };
    const f = fixture({ evaluate });
    await expect(
        invokeComputerTool({
            computer: f.computer,
            name: "run_workflow",
            input: {
                plan: {
                    version: 1,
                    app: "Fixture",
                    steps: [
                        {
                            id: "name",
                            action: "set",
                            selector: { identifier: "name" },
                            intent: "Fill the name",
                            valueRef: "name",
                            postcondition: {
                                expect: "Name was filled",
                                exact: { identifier: "name", valueRef: "name" },
                            },
                        },
                    ],
                },
                values: { name: "Local Value" },
                rebind: true,
            },
        })
    ).rejects.toThrow("jev:true");
    f.snapshot.elements.splice(3, 1);
    const result = await f.computer.run_workflow({
        plan: {
            version: 1,
            app: "Fixture",
            steps: [
                {
                    id: "focus-name",
                    action: "focus",
                    selector: { label: "name" },
                    intent: "Focus the name",
                    postcondition: {
                        expect: "Name is focused",
                        exact: { label: "name", role: "AXTextField", attribute: "AXFocused", value: "true" },
                    },
                },
                {
                    id: "name",
                    action: "set",
                    selector: { label: "name" },
                    intent: "Fill the name",
                    valueRef: "name",
                    postcondition: {
                        expect: "Name was filled",
                        exact: { label: "name", role: "AXTextField", valueRef: "name" },
                    },
                },
            ],
        },
        values: { name: "Local Value" },
        max_requests: 0,
    });
    expect(result.status, SafeJSON.stringify(result)).toBe("verified");
    expect(result.metrics.actions).toBe(2);
    expect(f.snapshot.elements[2].AXValue).toBe("Local Value");
    const focus = f.calls.find((args) => args.includes("--action") && args.includes("focus"));
    const set = f.calls.find((args) => args.includes("--action") && args.includes("set"));
    expect(focus).not.toContain("--prepare");
    expect(set).not.toContain("--prepare");
    expect(evaluationCalls).toBe(0);
});
test("workflow document pin applies to action readback, even when the new page satisfies the postcondition", async () => {
    for (const changed of [false, true]) {
        const f = fixture({
            evaluate: async () => {
                throw new Error("Exact workflow must not call Jev");
            },
        });
        f.snapshot.elements.splice(3, 1);
        f.snapshot.elements.push({ index: 4, depth: 1, role: "AXWebArea", AXURL: "https://example.test/form" });
        const computer = new ComputerUse({
            native: {
                run: async (call) => {
                    if (changed && call.args[0] === "act") {
                        f.snapshot.elements[3].AXURL = "https://example.test/other-form";
                    }
                    return f.native.run(call);
                },
            },
        });
        const result = await computer.run_workflow({
            plan: {
                version: 1,
                app: "Fixture",
                steps: [
                    {
                        id: "name",
                        action: "set",
                        selector: { identifier: "name" },
                        intent: "Fill name",
                        valueRef: "name",
                        postcondition: { expect: "Name filled", exact: { identifier: "name", valueRef: "name" } },
                    },
                ],
            },
            values: { name: "Local Value" },
            expected_url: "https://example.test/form",
            max_requests: 0,
        });
        expect(result.status).toBe(changed ? "unknown" : "verified");
        if (changed) {
            expect(SafeJSON.stringify(result)).toContain("expected_url");
        }
        expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(1);
        expect(f.calls.filter((args) => args[0] === "see")).toHaveLength(1);
    }
});
test("automatic preparation keeps native writes unfocused and still prepares browser inputs", async () => {
    for (const mode of ["native", "web"] as const) {
        const f = fixture({
            evaluate: async () => {
                throw new Error("Exact workflow must not call Jev");
            },
        });
        f.snapshot.elements.splice(3, 1);
        const field = f.snapshot.elements[2];
        if (mode === "web") {
            f.snapshot.elements.splice(2, 0, { index: 4, depth: 1, role: "AXWebArea" });
            field.depth = 2;
        }
        const result = await f.computer.run_workflow({
            plan: {
                version: 1,
                app: "Fixture",
                steps: [
                    {
                        id: "fill",
                        action: "set",
                        selector: { identifier: "name" },
                        intent: "Fill name",
                        valueRef: "name",
                        postcondition: { expect: "Name is filled", exact: { identifier: "name", valueRef: "name" } },
                    },
                ],
            },
            values: { name: "Local name" },
            max_requests: 0,
        });
        expect(result.status, SafeJSON.stringify(result)).toBe("verified");
        const action = f.calls.find((args) => args[0] === "act")!;
        expect(action.includes("--prepare")).toBe(mode !== "native");
        expect(action[action.indexOf("--action") + 1]).toBe(mode === "web" ? "paste" : "set");
        expect(action.includes("--replace")).toBe(mode === "web");
    }
});
test("standalone semantic waits require explicit Jev and reject changed scope before any request", async () => {
    const f = fixture();
    await expect(
        invokeComputerTool({
            computer: f.computer,
            name: "await_condition",
            input: { app: "Fixture", condition: "Ready" },
        })
    ).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
    await f.computer.get_app_state({ app: "Fixture", image: false });
    f.snapshot.pid = 8;
    const result = await f.computer.await_condition({ app: "Fixture", condition: "Ready", jev: true, max_requests: 1 });
    expect(result.status).toBe("stopped");
    expect(result.reason).toContain("instance or window changed");
    expect(result.metrics.requests).toBe(0);
    expect(result.refreshRequired).toBe(true);
    expect(() => f.computer.find({ app: "Fixture", query: "Save" })).toThrow("get_app_state");
    f.computer.close_session();
});

test("standalone exact waits use no AI and enforce the expected document", async () => {
    const f = fixture({
        evaluate: async () => {
            throw new Error("Exact wait must not call Jev");
        },
    });
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const ready = await f.computer.await_condition({
        app: "Fixture",
        condition: "Name unchanged",
        exact: { identifier: "name", value: "old" },
        max_requests: 0,
    });
    expect(ready.status).toBe("ready");
    expect(ready.metrics.requests).toBe(0);
    expect(ready.metrics.actions).toBe(0);
    expect(ready.refreshRequired).toBe(true);
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const wrongDocument = await f.computer.await_condition({
        app: "Fixture",
        condition: "Name unchanged",
        exact: { identifier: "name", value: "old" },
        expected_url: "https://example.test/form",
        max_requests: 0,
    });
    expect(wrongDocument.status).toBe("stopped");
    expect(wrongDocument.reason).toContain("expected_url");
    expect(f.calls.every((args) => args[0] === "see")).toBe(true);
});
test("public wait evidence scopes select one subtree and refuse an ambiguous container", async () => {
    const f = fixture({
        evaluate: async () => {
            throw new Error("Exact scoped wait must not call Jev");
        },
    });
    for (const duplicate of [false, true]) {
        if (duplicate) {
            f.snapshot.elements.push({ ...f.snapshot.elements[2], index: 4 });
        }
        await f.computer.get_app_state({ app: "Fixture", image: false });
        const result = await f.computer.await_condition({
            app: "Fixture",
            condition: "Name unchanged",
            exact: { identifier: "name", value: "old" },
            evidence_scope: { identifier: "name", role: "AXTextField" },
            max_requests: 0,
        });
        expect(result.status).toBe(duplicate ? "stopped" : "ready");
        expect(result.metrics.requests).toBe(0);
        if (duplicate) {
            expect(result.reason).toContain("ambiguous");
        }
    }
    expect(f.calls.every((args) => args[0] === "see")).toBe(true);
});
test("prepared clicks use AXPress when exposed and reserve pointer dispatch for explicit physical clicks", async () => {
    const f = fixture();
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    const result = await f.computer.click({ app: "Fixture", element_ref: state.elements[1].ref, prepare: true });
    expect(result.ok).toBe(true);
    const dispatch = f.calls.at(-1)!;
    expect(dispatch).toContain("--prepare");
    expect(dispatch).not.toContain("--background");
    expect(dispatch[dispatch.indexOf("--action") + 1]).toBe("press");
    const physicalState = await f.computer.get_app_state({ app: "Fixture", image: false });
    await f.computer.click({
        app: "Fixture",
        element_ref: physicalState.elements[1].ref,
        prepare: true,
        physical: true,
    });
    const physicalDispatch = f.calls.at(-1)!;
    expect(physicalDispatch).toContain("--prepare");
    expect(physicalDispatch[physicalDispatch.indexOf("--action") + 1]).toBe("click");
    const fresh = await f.computer.get_app_state({ app: "Fixture", image: false });
    await expect(
        f.computer.click({ app: "Fixture", revision: fresh.revision, x: 10, y: 20, prepare: true })
    ).rejects.toThrow("observed element");
    f.computer.close_session();
});

test("explicit paste replacement requires preparation and does not alter default insert semantics", async () => {
    const f = fixture();
    let state = await f.computer.get_app_state({ app: "Fixture", image: false });
    const field = state.elements.find((row) => row.identifier === "name")!;
    await expect(
        f.computer.paste({ app: "Fixture", element_ref: field.ref, text: "replacement", replace: true })
    ).rejects.toThrow("prepare:true");
    expect(f.calls.filter((args) => args[0] === "act")).toHaveLength(0);
    const replaced = await f.computer.paste({
        app: "Fixture",
        element_ref: field.ref,
        text: "replacement",
        replace: true,
        prepare: true,
    });
    expect(replaced.ok).toBe(true);
    expect(f.snapshot.elements[2].AXValue).toBe("replacement");
    expect(f.calls.at(-1)).toContain("--replace");
    expect(replaced.clipboardRestore).toBe("restored");
    state = await f.computer.get_app_state({ app: "Fixture", image: false });
    await f.computer.paste({
        app: "Fixture",
        element_ref: state.elements.find((row) => row.identifier === "name")!.ref,
        text: "insert",
    });
    expect(f.calls.at(-1)).not.toContain("--replace");
});

test("a paste reports the clipboard restore on every path, and an unreported or failed restore is an error", async () => {
    const f = fixture();
    const original = f.native.run;
    const replies: AxResult[] = [
        // Refused before the clipboard was touched: quiet.
        { ok: false, dispatchState: "not_started", refusal: "focus_mismatch", error: "wrong frontmost app/window" },
        // Dispatched, readback differs, clipboard restored: the error is the paste's own.
        {
            ok: false,
            dispatchState: "uncertain",
            refusal: "refused",
            clipboardRestore: "restored",
            error: "paste replacement read-back differs; inspect before retrying",
        },
        // The paste landed but the restore failed: never ok.
        { ok: true, dispatchState: "dispatched", clipboardRestore: "restore-failed" },
        // Killed at the deadline without a report.
        { ok: false, error: "native execution timed out after 10000ms; the action may have partially completed" },
    ];
    f.native.run = async (call) => {
        if (call.args[0] === "act") {
            const reply = replies.shift();
            if (!reply) {
                throw new Error("An extra paste was dispatched");
            }

            return reply;
        }

        return original(call);
    };
    const paste = async () => {
        const state = await f.computer.get_app_state({ app: "Fixture", image: false });
        const field = state.elements.find((row) => row.identifier === "name")!;
        return f.computer.paste({ app: "Fixture", element_ref: field.ref, text: "new", replace: true, prepare: true });
    };
    const refused = await paste();
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe("wrong frontmost app/window");
    const mismatch = await paste();
    expect(mismatch.error).toBe("paste replacement read-back differs; inspect before retrying");
    expect(mismatch.clipboardRestore).toBe("restored");
    const leaked = await paste();
    expect(leaked.ok).toBe(false);
    expect(leaked.error).toStartWith("CLIPBOARD NOT RESTORED");
    const killed = await paste();
    expect(killed.ok).toBe(false);
    expect(killed.error).toStartWith("CLIPBOARD STATE UNKNOWN");
    expect(killed.action.effect).toBe("unknown");
    expect(replies).toHaveLength(0);
});

test("outside drag returns validated final bounds even when refresh fails", async () => {
    for (const bounds of [
        { x: -300, y: 100, width: 800, height: 600 },
        { x: Number.POSITIVE_INFINITY, y: 0, width: 800, height: 600 },
        { x: 0, y: 0, width: -1, height: 600 },
        { x: "invalid", y: 0, width: 800, height: 600 },
    ]) {
        const f = fixture();
        const original = f.native.run;
        f.native.run = async (call) =>
            call.args[0] === "act"
                ? {
                      ok: true,
                      dispatchState: "dispatched",
                      windowBoundsAfter: bounds,
                      after: { ok: false },
                      note: "refresh failed",
                  }
                : original(call);
        const state = await f.computer.get_app_state({ app: "Fixture" });
        const result = await f.computer.drag({
            app: "Fixture",
            revision: state.revision,
            from_x: 100,
            from_y: 100,
            to_x: -100,
            to_y: 100,
            allow_outside: true,
        });
        expect(result.ok).toBe(true);
        expect(result.state).toBeUndefined();
        expect(result.note).toBe("refresh failed");
        expect(result).toMatchObject({
            windowBoundsAfter:
                typeof bounds.x === "number" && Number.isFinite(bounds.x) && bounds.width > 0 ? bounds : undefined,
        });
    }
});

test("a dispatched press whose refresh ran out of budget comes back dispatched with the note, not as a timeout", async () => {
    const f = fixture();
    const original = f.native.run;
    const acts: string[] = [];
    f.native.run = async (call) => {
        if (call.args[0] === "act") {
            acts.push(call.args[call.args.indexOf("--action") + 1]);
            return {
                ok: true,
                dispatchState: "dispatched",
                refreshRequired: true,
                after: { ok: false, error: "observation budget ran out after 2210 elements" },
                note: "the action was dispatched, but the refresh did not produce a new snapshot. Do not repeat the action",
            };
        }

        return original(call);
    };
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    const pressed = await f.computer.click({ app: "Fixture", element_ref: state.elements[1].ref });
    expect(pressed.ok).toBe(true);
    expect(pressed.action.effect).toBe("dispatched");
    expect(pressed.state).toBeUndefined();
    expect(pressed.note).toContain("Do not repeat the action");
    expect(acts).toEqual(["press"]);
});

test("a query observation targets one element on a page too big to snapshot, and says what it did not walk", async () => {
    const f = fixture();
    const original = f.native.run;
    f.native.run = async (call) => {
        if (call.args[0] !== "see" || !call.args.includes("query")) {
            return original(call);
        }

        const reply = await original(call);
        return {
            ...reply,
            elements: [f.snapshot.elements[0], f.snapshot.elements[1]],
            query: { text: "Save", role: "AXButton", walked: 9120, matches: 1, depthLimitedSubtrees: 3, depth: 50 },
        };
    };
    await expect(f.computer.get_app_state({ app: "Fixture", query: "Save", scope: "window" })).rejects.toThrow(
        "Choose scope or query"
    );
    await expect(f.computer.get_app_state({ app: "Fixture", role: "AXButton" })).rejects.toThrow("pass query");
    const state = await f.computer.get_app_state({ app: "Fixture", query: "Save", role: "AXButton", image: false });
    const see = f.calls.at(-1) ?? [];
    expect(see.slice(see.indexOf("--scope"), see.indexOf("--depth"))).toEqual([
        "--scope",
        "query",
        "--query",
        "Save",
        "--query-role",
        "AXButton",
    ]);
    expect(state.scope).toBe("query");
    expect(state.text).toContain('Query "Save" AXButton: 1 matches among 9120 walked elements');
    expect(state.text).toContain("3 subtrees below depth 50 were NOT walked");
    const pressed = await f.computer.click({ app: "Fixture", element_ref: state.elements[1].ref });
    expect(pressed.ok).toBe(true);
    await f.computer.get_app_state({ app: "Fixture", image: false });
    expect(f.calls.at(-1)).toContain("--query");
    await f.computer.get_app_state({ app: "Fixture", scope: "window", image: false });
    expect(f.calls.at(-1)).not.toContain("--query");
});

test("a page element without AXPress is clicked in front after the hit test, never by a background event the page ignores", async () => {
    const f = fixture();
    f.snapshot.elements.splice(
        1,
        3,
        { index: 1, depth: 1, role: "AXWebArea", AXURL: "chrome://extensions/", AXTitle: "Extensions" },
        {
            index: 2,
            depth: 2,
            role: "AXButton",
            AXDescription: "Reload",
            actions: ["AXScrollToVisible", "AXShowMenu"],
            targetKey: "a".repeat(64),
            stableKey: "a".repeat(64),
        },
        { index: 3, depth: 1, role: "AXButton", AXTitle: "Native", actions: ["AXShowMenu"] }
    );
    const clickArgs = async (label: string, extra: { background?: boolean } = {}) => {
        const state = await f.computer.get_app_state({ app: "Fixture", image: false });
        const row = state.elements.find((element) => element.label === label)!;
        await f.computer.click({ app: "Fixture", element_ref: row.ref, ...extra });
        return f.calls.at(-1) ?? [];
    };
    const page = await clickArgs("Reload");
    expect(page[page.indexOf("--action") + 1]).toBe("click");
    expect(page).toContain("--prepare");
    expect(page).not.toContain("--background");
    expect(page[page.indexOf("--target-key") + 1]).toBe("a".repeat(64));
    const chosen = await clickArgs("Reload", { background: true });
    expect(chosen).toContain("--background");
    expect(chosen).not.toContain("--prepare");
    const native = await clickArgs("Native");
    expect(native).toContain("--background");
    expect(native).not.toContain("--prepare");
});

test("typed text counts as verified only when the backend read it back in the field", async () => {
    const f = fixture();
    const original = f.native.run;
    const replies: AxResult[] = [
        { ok: true, dispatchState: "dispatched", typedVerified: true },
        {
            ok: false,
            dispatchState: "dispatched",
            typedVerified: false,
            error: "UNVERIFIED: the typed text could not be read back (the focused AXTextField has no readable value)",
        },
        { ok: false, dispatchState: "dispatched", typedVerified: false, error: "the typed text did not appear" },
    ];
    f.native.run = async (call) => (call.args[0] === "act" ? (replies.shift() ?? { ok: false }) : original(call));
    const type = async () => {
        const state = await f.computer.get_app_state({ app: "Fixture", image: false });
        const field = state.elements.find((row) => row.identifier === "name")!;
        return f.computer.type_text({ app: "Fixture", element_ref: field.ref, text: "abc" });
    };
    expect((await type()).verification.status).toBe("verified");
    const unread = await type();
    expect(unread.ok).toBe(false);
    expect(unread.verification.status).toBe("unverified");
    expect(unread.action.effect).toBe("dispatched");
    expect(unread.error).toStartWith("UNVERIFIED");
    const missing = await type();
    expect(missing.ok).toBe(false);
    expect(missing.verification.status).toBe("unverified");
    expect(missing.action.effect).toBe("dispatched");
});

test("a key to a text field carries the digest of the value the caller observed, never the text or a secret", async () => {
    const f = fixture();
    const keyArgs = async (index: number) => {
        const state = await f.computer.get_app_state({ app: "Fixture", image: false });
        const row = state.elements.find((element) => element.index === index)!;
        await f.computer.press_key({ app: "Fixture", element_ref: row.ref, key: "Return" });
        return f.calls.at(-1) ?? [];
    };
    const field = await keyArgs(2);
    expect(field[field.indexOf("--expect-value-sha256") + 1]).toBe(
        createHash("sha256").update("old", "utf8").digest("hex")
    );
    expect(field).not.toContain("old");
    const secure = await keyArgs(3);
    expect(secure).not.toContain("--expect-value-sha256");
    const button = await keyArgs(1);
    expect(button).not.toContain("--expect-value-sha256");
});

test("Jev target admission excludes controls behind a visible sheet", async () => {
    const f = fixture({
        evaluate: async (call) => {
            const input = evaluationSchema.parse(call.input);
            const question = input.questions.target;
            if (question.type !== "choice") {
                throw new Error("Expected choice");
            }
            const options = SafeJSON.stringify(question.criteria);
            expect(options).not.toContain("Save");
            expect(options).toContain("OK");
            return evaluation({ target: { type: "choice", choice: "c0", probabilities: { c0: 1, abstain: 0 } } });
        },
    });
    f.snapshot.elements.push(
        { index: 4, depth: 1, role: "AXSheet", visible: true },
        { index: 5, depth: 2, role: "AXButton", AXTitle: "OK", actions: ["AXPress"] }
    );
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const result = await f.computer.resolve_target({
        app: "Fixture",
        intent: "Acknowledge the displayed error",
        chooser: "jev",
    });
    expect(result.selected?.label).toBe("OK");
    const blocked = await f.computer.resolve_target({
        app: "Fixture",
        intent: "Save",
        query: "Save",
        chooser: "exact",
        binding: { label: "Save" },
    });
    expect(blocked.selected).toBeNull();
});

test("explicit role and text narrowing keeps large-page target resolution bounded", async () => {
    const f = fixture();
    for (let i = 4; i < 410; i++) {
        f.snapshot.elements.push({ index: i, depth: 1, role: "AXStaticText", AXValue: "Unrelated page content" });
    }
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const result = await f.computer.resolve_target({ app: "Fixture", intent: "Save", query: "Save", role: "AXButton" });
    expect(result.status).toBe("resolved");
    expect(result.selected?.label).toBe("Save");
    expect(result.metrics.requests).toBe(0);
    f.computer.close_session();
});

test("unstable read-only observations settle internally without dispatching actions", async () => {
    const f = fixture();
    let calls = 0;
    const computer = new ComputerUse({
        native: {
            run: async (call) => {
                calls++;
                if (calls === 1) {
                    return { ok: false, error: "UI changed during observation; run see again" };
                }
                return f.native.run(call);
            },
        },
    });
    const state = await computer.get_app_state({ app: "Fixture", image: false });
    expect(state.elements[1].label).toBe("Save");
    expect(calls).toBe(2);
    expect(f.calls.every((args) => args[0] === "see")).toBe(true);
    computer.close_session();
});

describe("independent Computer Use session", () => {
    test("retains state, returns differences and masks secure values", async () => {
        const { computer, snapshot } = fixture();
        snapshot.elements.push({
            index: 4,
            depth: 1,
            role: "AXWebArea",
            AXTitle: "Fixture page",
            AXURL: "https://example.test/form",
        });
        snapshot.elements.push({
            index: 5,
            depth: 3,
            role: "AXWebArea",
            AXTitle: "Extension frame",
            AXURL: "chrome-extension://fixture/popup.html",
        });
        const first = await computer.get_app_state({ app: "Fixture", image: false });
        expect(first.text).not.toContain("SECRET");
        expect(first.elements[3].value).toBe("[secure]");
        expect(first.document).toEqual({
            url: "https://example.test/form",
            title: "Fixture page",
            ref: first.elements[4].ref,
        });
        snapshot.elements[1].AXTitle = "Save changes";
        const next = await computer.get_app_state({ app: "Fixture", image: false });
        expect(next.revision).not.toBe(first.revision);
        expect(next.changes?.added).toHaveLength(1);
        expect(next.text).toContain("Save changes");
        expect(computer.find({ app: "Fixture", query: "save" }).elements[0].ref).toBe(next.elements[1].ref);
    });
    test("dispatches observed AXPress and refuses old refs or implicit reuse", async () => {
        const { computer, calls } = fixture();
        const state = await computer.get_app_state({ app: "Fixture", image: false });
        const click = await computer.click({ app: "Fixture", element_ref: state.elements[1].ref });
        expect(click.ok).toBe(true);
        expect(click.action.native).toBe("press");
        expect(calls[1]).toContain("--no-image");
        await expect(computer.click({ app: "Fixture", element_ref: state.elements[1].ref })).rejects.toThrow(
            "different observation"
        );
        await expect(computer.click({ app: "Fixture", element_index: 1 })).rejects.toThrow("After an action");
        expect(calls).toHaveLength(2);
        expect(click.state).toBeDefined();
        const next = await computer.click({ app: "Fixture", element_ref: click.state!.elements[1].ref });
        expect(next.ok).toBe(true);
    });
    test("converts source pixels to Retina screen coordinates with a negative origin", async () => {
        const { computer, calls } = fixture();
        await computer.get_app_state({ app: "Fixture" });
        await computer.click({ app: "Fixture", x: 200, y: 100 });
        expect(calls[1]).toContain("-400,150");
        expect(calls[1]).toContain("--background");
        const state = await computer.get_app_state({ app: "Fixture" });
        await expect(computer.click({ app: "Fixture", revision: state.revision, x: 801, y: 10 })).rejects.toThrow(
            "outside"
        );
        expect(calls).toHaveLength(3);
    });
    test("allow_outside permits only the drag destination to leave the observed window", async () => {
        const { computer, calls } = fixture();
        const state = await computer.get_app_state({ app: "Fixture" });
        const drag = {
            app: "Fixture",
            revision: state.revision,
            coordinate_space: "screen" as const,
            from_x: -400,
            from_y: 150,
            to_x: 100,
            to_y: 150,
        };
        await expect(computer.drag(drag)).rejects.toThrow("outside the observed window");
        await expect(computer.drag({ ...drag, allow_outside: true, from_x: 100 })).rejects.toThrow(
            "outside the observed window"
        );
        await expect(
            computer.drag({ ...drag, allow_outside: true, coordinate_space: "image", from_x: 801, to_x: 200 })
        ).rejects.toThrow("outside the source screenshot");
        await expect(computer.drag({ ...drag, allow_outside: true, to_x: Number.POSITIVE_INFINITY })).rejects.toThrow();
        expect(calls).toHaveLength(1);
        expect((await computer.drag({ ...drag, allow_outside: true })).ok).toBe(true);
        expect(calls).toHaveLength(2);
        expect(calls[1]).toContain("--allow-outside");
        expect(calls[1].slice(calls[1].indexOf("--coords"), calls[1].indexOf("--coords") + 4)).toEqual([
            "--coords",
            "-400,150",
            "--to",
            "100,150",
        ]);
    });
    test("allow_outside extrapolates image destinations while keeping the image start bounded", async () => {
        for (const [to_x, screen] of [
            [-200, "-600,150"],
            [1000, "0,150"],
        ] as const) {
            const { computer, calls } = fixture();
            const state = await computer.get_app_state({ app: "Fixture" });
            const drag = { app: "Fixture", revision: state.revision, from_x: 200, from_y: 100, to_x, to_y: 100 };
            await expect(computer.drag(drag)).rejects.toThrow("outside the source screenshot");
            await expect(computer.drag({ ...drag, allow_outside: true, from_x: -1 })).rejects.toThrow(
                "outside the source screenshot"
            );
            expect(calls).toHaveLength(1);
            expect((await computer.drag({ ...drag, allow_outside: true })).ok).toBe(true);
            expect(calls).toHaveLength(2);
            expect(calls[1]).toContain("--allow-outside");
            expect(calls[1].slice(calls[1].indexOf("--coords"), calls[1].indexOf("--coords") + 4)).toEqual([
                "--coords",
                "-400,150",
                "--to",
                screen,
            ]);
        }
    });

    test("outside image destinations still need screenshot dimensions and finite converted coordinates", async () => {
        const missing = fixture();
        const run = missing.native.run;
        missing.native.run = async (input) => ({ ...(await run(input)), screenshot: {} });
        const state = await missing.computer.get_app_state({ app: "Fixture" });
        await expect(
            missing.computer.drag({
                app: "Fixture",
                revision: state.revision,
                from_x: 0,
                from_y: 0,
                to_x: -200,
                to_y: 100,
                allow_outside: true,
            })
        ).rejects.toThrow("image-backed state");
        expect(missing.calls).toHaveLength(1);

        const overflow = fixture();
        overflow.snapshot.screenshot.width = 1;
        const observed = await overflow.computer.get_app_state({ app: "Fixture" });
        await expect(
            overflow.computer.drag({
                app: "Fixture",
                revision: observed.revision,
                from_x: 0,
                from_y: 0,
                to_x: Number.MAX_VALUE,
                to_y: 100,
                allow_outside: true,
            })
        ).rejects.toThrow("not a finite coordinate");
        expect(overflow.calls).toHaveLength(1);
    });

    test("literal values, context selection and normalized secondary actions keep native argv separate", async () => {
        const { computer, calls } = fixture();
        let state = await computer.get_app_state({ app: "Fixture", image: false });
        let result = await computer.set_value({
            app: "Fixture",
            element_ref: state.elements[2].ref,
            value: "--background",
        });
        expect(calls[1].slice(calls[1].indexOf("--value"), calls[1].indexOf("--value") + 2)).toEqual([
            "--value",
            "--background",
        ]);
        state = result.state!;
        result = await computer.select_text({
            app: "Fixture",
            element_ref: state.elements[2].ref,
            text: "background",
            prefix: "--",
            selection_type: "cursor_after",
        });
        expect(calls[2]).toContain("cursor_after");
        state = result.state!;
        await computer.perform_secondary_action({
            app: "Fixture",
            element_ref: state.elements[1].ref,
            action: "show_menu",
        });
        expect(calls[3]).toContain("AXShowMenu");
        const fresh = await computer.get_app_state({ app: "Fixture", image: false });
        await expect(
            computer.perform_secondary_action({
                app: "Fixture",
                element_ref: fresh.elements[1].ref,
                action: "launch anything",
            })
        ).rejects.toThrow("exposed");
    });
    test("focused typing and app key aliases use snapshot-scoped input without global fallback", async () => {
        const { computer, calls } = fixture();
        const state = await computer.get_app_state({ app: "Fixture", image: false });
        const typed = await computer.type_text({ app: "Fixture", text: "Příliš 🐈" });
        expect(calls[1]).toContain("Příliš 🐈");
        expect(calls[1]).toContain("2");
        await computer.press_key({ app: "Fixture", revision: typed.state!.revision, key: "super+a" });
        expect(calls[2]).toContain("cmd,a");
        await expect(
            computer.type_text({ app: "Fixture", revision: state.revision, text: "line\nsubmit" })
        ).rejects.toThrow("multiline");
        expect(calls).toHaveLength(3);
    });
    test("retains explicit chrome scope and rejects app replacement", async () => {
        const { computer, snapshot, calls } = fixture();
        await computer.get_app_state({ app: "Fixture", scope: "chrome", image: false });
        await computer.get_app_state({ app: "Fixture", image: false });
        expect(calls[1]).toContain("chrome");
        snapshot.processLaunch = 124;
        await expect(computer.get_app_state({ app: "Fixture", image: false })).rejects.toThrow("process changed");
        await expect(computer.click({ app: "Fixture", element_index: 1 })).rejects.toThrow("get_app_state");
    });
    test("close_session drops references without quitting the actual app", async () => {
        const { computer, calls } = fixture();
        await computer.get_app_state({ app: "Fixture", image: false });
        computer.close_session({ app: "Fixture" });
        await expect(computer.click({ app: "Fixture", element_index: 1 })).rejects.toThrow("get_app_state");
        expect(calls).toHaveLength(1);
        expect(await computer.list_apps()).toEqual([
            { id: "example.fixture", displayName: "Fixture", pid: 7, isRunning: true, frontmost: true, hidden: false },
        ]);
    });
});
test("native MCP advertises and dispatches its own tools; unknown names use protocol errors", async () => {
    const { computer, calls } = fixture();
    const server = createComputerMcpServer({ computer });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "fixture-client", version: "1" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
        const listed = await client.listTools();
        expect(listed.tools.map((tool) => tool.name)).toContain("get_app_state");
        expect(listed.tools.map((tool) => tool.name)).toContain("paste");
        expect(listed.tools.map((tool) => tool.name)).toContain("fill_form");
        expect(listed.tools.map((tool) => tool.name)).toContain("run_workflow");
        expect(listed.tools.map((tool) => tool.name)).toContain("assist_task");
        const state = await client.callTool({ name: "get_app_state", arguments: { app: "Fixture", image: false } });
        expect(state.isError).toBe(false);
        const acted = await client.callTool({ name: "click", arguments: { app: "Fixture", element_index: 1 } });
        expect(acted.isError).toBe(false);
        expect(calls).toHaveLength(2);
        await expect(client.callTool({ name: "unknown", arguments: {} })).rejects.toThrow("Unknown tool");
    } finally {
        await client.close();
        await server.close();
    }
});
test("every computer schema and every advertised tool has an MCP handler", () => {
    const missing = [...Object.keys(computerSchemas), ...toMcpTools(computerApi).map((tool) => tool.name)].filter(
        (name) => !isComputerTool(name)
    );
    expect(missing).toEqual([]);
    expect(isComputerTool("unknown")).toBe(false);
});
test("window inventory preserves native IDs independently of duplicate titles and ordering", async () => {
    const rows = [101, 202].map((window_id) => ({
        window_id,
        title: "Same title",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
    }));
    const computer = new ComputerUse({ native: { run: async () => ({ ok: true, windows: rows }) } });
    const first = await computer.list_windows({ app: "Fixture" });
    rows.reverse();
    const second = await computer.list_windows({ app: "Fixture" });
    expect(first.windows.map((window) => window.window_id)).toEqual([101, 202]);
    expect(second.windows.map((window) => window.window_id)).toEqual([202, 101]);
    expect(second.windows.map((window) => window.window_index)).toEqual([0, 1]);
});
test("a refusal to pick between windows names each candidate by window_id", async () => {
    const computer = new ComputerUse({
        native: {
            run: async () => ({
                ok: false,
                error: "multiple windows; choose one by window ID (the API's window_id, the CLI's --window-id) from these candidates",
                windows: [
                    { index: 0, windowId: 201118, title: "PR 424", subrole: "AXStandardWindow", secondary: false },
                    { index: 1, windowId: 201200, title: "Settings", subrole: "AXStandardWindow", secondary: false },
                ],
            }),
        },
    });
    await expect(computer.get_app_state({ app: "Fixture", image: false })).rejects.toThrow(
        'Pass one: window_id 201118 "PR 424" (AXStandardWindow); window_id 201200 "Settings" (AXStandardWindow).'
    );
});
test("one window without bounds no longer fails the listing, and a locked screen is named", async () => {
    const computer = new ComputerUse({
        native: {
            run: async () => ({
                ok: true,
                screenLocked: true,
                windows: [
                    { window_id: 201118, title: "Brave", unavailable: "the window reported no position or size" },
                    { window_id: 201200, title: "Settings", x: 0, y: 0, width: 800, height: 600 },
                ],
            }),
        },
    });
    const listed = await computer.list_windows({ app: "Fixture" });
    expect(listed.screenLocked).toBe(true);
    expect(listed.windows).toHaveLength(2);
    expect(listed.windows[0].reason).toBe(
        "the window reported no position or size; the screen is locked (CGSSessionScreenIsLocked), and macOS reports no window geometry until it unlocks"
    );
    expect(listed.windows[1]).toMatchObject({ window_id: 201200, width: 800, window_index: 1 });
    expect("reason" in listed.windows[1]).toBe(false);
});
test("window inventory keeps the sheets a window carries, so an open file panel is visible", async () => {
    const computer = new ComputerUse({
        native: {
            run: async () => ({
                ok: true,
                windows: [
                    {
                        window_id: 201118,
                        title: "Extensions",
                        subrole: "AXStandardWindow",
                        x: 0,
                        y: 0,
                        width: 1400,
                        height: 900,
                        sheets: [{ title: "Open", width: 900, height: 600, x: 250, y: 60 }],
                    },
                ],
            }),
        },
    });
    const listed = await computer.list_windows({ app: "Fixture" });
    expect(listed.windows[0].sheets).toEqual([{ title: "Open", width: 900, height: 600 }]);
    expect(listed.windows[0].subrole).toBe("AXStandardWindow");
});
test("unnamed browser status text has an exact readable label without treating editable values as labels", async () => {
    const f = fixture({
        evaluate: async () => {
            throw new Error("Exact text check must not call Jev");
        },
    });
    f.snapshot.elements.push({ index: 4, depth: 1, role: "AXStaticText", AXValue: "0 items left!" });
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    expect(state.elements.find((row) => row.index === 4)?.label).toBe("0 items left!");
    expect(state.elements.find((row) => row.index === 2)?.label).toBe("name");
    const verified = await f.computer.verify_state({
        app: "Fixture",
        expect: "Nothing remains",
        exact: { label: "0 items left!", role: "AXStaticText", value: "0 items left!" },
    });
    expect(verified.status).toBe("verified");
    f.snapshot.elements[4].AXValue = "1 item left!";
    const changed = await f.computer.verify_state({
        app: "Fixture",
        expect: "Nothing remains",
        exact: { label: "0 items left!", role: "AXStaticText", value: "0 items left!" },
    });
    expect(changed.status).not.toBe("verified");
});
test('one descriptor feeds the MCP tool list and the REPL\'s help("computer")', async () => {
    const tools = toMcpTools(computerApi);
    expect(tools).toHaveLength(Object.keys(computerSchemas).length);
    expect(tools.find((tool) => tool.name === "get_app_state")?.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
    });
    expect(tools.find((tool) => tool.name === "verify_state")?.annotations.openWorldHint).toBe(true);
    expect(tools.find((tool) => tool.name === "click")?.annotations.destructiveHint).toBe(true);
    const engine = new ReplEngine({ toolsets: ["computer"] });
    try {
        const help = await engine.run('help("computer")');
        expect(help.ok).toBe(true);
        expect(help.text).toContain("- computer.get_app_state(options: {");
        expect(help.text).toContain("Observe one app/window through native macOS AX plus an optional screenshot.");
        const details = await engine.run('describe("computer.get_app_state")');
        expect(details.ok).toBe(true);
        expect(details.text).toContain(computerDescriptions.get_app_state);
    } finally {
        await engine.shutdown();
    }
});
test("Computer Use REPL bootstraps its own API and retains bindings across cells", async () => {
    const engine = new ReplEngine({ toolsets: ["computer"] });
    try {
        const first = await engine.run("const retained = computer; computer.target");
        expect(first.ok).toBe(true);
        expect(first.text).toBe("mac");
        const next = await engine.run("retained === computer");
        expect(next.ok).toBe(true);
        expect(next.text).toBe("true");
    } finally {
        engine.dispose();
    }
});

test("a thrown native transport invalidates all old refs without repeating the action", async () => {
    const f = fixture();
    const original = f.native.run;
    let attempts = 0;
    f.native.run = async (call) => {
        if (call.args[0] === "act") {
            attempts++;
            throw new Error("Lost delivery");
        }
        return original(call);
    };
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    const result = await f.computer.click({ app: "Fixture", element_ref: state.elements[1].ref });
    expect(result.ok).toBe(false);
    expect(result.action.effect).toBe("unknown");
    await expect(f.computer.click({ app: "Fixture", element_ref: state.elements[1].ref })).rejects.toThrow(
        "get_app_state"
    );
    expect(attempts).toBe(1);
});

test("Computer Use exposes exact choices and readbacks without enabling Jev implicitly", async () => {
    const { computer, calls } = fixture();
    await computer.get_app_state({ app: "Fixture", image: false });
    const choice = await computer.resolve_target({ app: "Fixture", intent: "Save" });
    expect(choice.source).toBe("exact");
    expect(choice.ref).not.toBeNull();
    expect(choice.metrics.requests).toBe(0);
    await expect(computer.verify_state({ app: "Fixture", expect: "Saved" })).rejects.toThrow("explicitly enable Jev");
    expect(calls).toHaveLength(1);
    const readback = await computer.verify_state({
        app: "Fixture",
        expect: "Original value",
        exact: { identifier: "name", value: "old" },
    });
    expect(readback.status).toBe("verified");
    expect(readback.metrics.requests).toBe(0);
    expect(calls).toHaveLength(2);
});

test("native lifecycle uses exact launch targets and observed quit identity without force termination", async () => {
    const f = fixture();
    const run = f.native.run;
    f.native.run = async (call) => {
        if (call.args[0] === "launch-app" || call.args[0] === "quit-app") {
            f.calls.push(call.args);
            return { ok: true, requestAccepted: true, terminated: false };
        }
        return run(call);
    };
    await expect(
        f.computer.launch_app({ bundle_id: "example.fixture", path: "/Applications/Fixture.app" })
    ).rejects.toThrow("Choose");
    expect(f.calls).toHaveLength(0);
    await f.computer.launch_app({ bundle_id: "example.fixture", activate: false });
    expect(f.calls[0]).toEqual(["launch-app", "--bundle-id", "example.fixture", "--background"]);
    await expect(f.computer.quit_app({ app: "Fixture" })).rejects.toThrow("get_app_state");
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    await expect(f.computer.quit_app({ app: "Fixture", revision: "stale" })).rejects.toThrow("replaced");
    const result = await f.computer.quit_app({ app: "Fixture", revision: state.revision });
    expect(result.terminated).toBe(false);
    expect(f.calls.at(-1)).toEqual(["quit-app", "--pid", "7", "--launch", "123"]);
    expect(() => f.computer.find({ app: "Fixture", query: "Save" })).toThrow("get_app_state");
});

test("large states page without extra native calls and find still searches beyond display limits", async () => {
    const f = fixture();
    f.snapshot.elements.push(
        ...Array.from({ length: 250 }, (_, offset) => ({
            index: offset + 4,
            depth: 1,
            role: "AXButton",
            AXTitle: `Item ${offset}`,
            AXIdentifier: `item-${offset}`,
            AXValue: offset === 249 ? `${"x".repeat(900)}rare suffix` : "ready",
            actions: ["AXPress"],
        }))
    );
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    expect(state.elements).toHaveLength(100);
    expect(state.page).toEqual({ offset: 0, limit: 100, total: 254, nextOffset: 100 });
    const page = f.computer.get_elements({
        app: "Fixture",
        revision: state.revision,
        offset: 250,
        limit: 4,
        text_limit: 1000,
    });
    expect(page.elements.at(-1)?.identifier).toBe("item-249");
    expect(page.elements.at(-1)?.value).toContain("rare suffix");
    expect(page.observedAt).toBe(state.observedAt);
    expect(f.calls).toHaveLength(1);
    const found = f.computer.find({ app: "Fixture", query: "rare suffix" });
    expect(found.total).toBe(1);
    expect(found.elements[0].truncated).toContain("value");
    expect(found.elements[0].value).toHaveLength(500);
    expect(f.calls).toHaveLength(1);
    const result = await f.computer.click({ app: "Fixture", element_ref: found.elements[0].ref });
    expect(result.ok).toBe(true);
    expect(result.state?.elements).toHaveLength(100);
    expect(() => f.computer.get_elements({ app: "Fixture", revision: state.revision, offset: 100 })).toThrow(
        "replaced"
    );
});

test("session screenshots are replaced and closed without touching unowned paths", async () => {
    const f = fixture();
    const run = f.native.run;
    const paths: string[] = [];
    f.native.run = async (call) => {
        const result = await run(call);
        const index = call.args.indexOf("--path");
        if (index >= 0) {
            const file = call.args[index + 1];
            paths.push(file);
            await Bun.write(file, "owned image");
        }
        return result;
    };
    const first = await f.computer.get_app_state({ app: "Fixture" });
    expect(await Bun.file(paths[0]).exists()).toBe(true);
    await f.computer.click({ app: "Fixture", element_ref: first.elements[1].ref });
    expect(await Bun.file(paths[0]).exists()).toBe(false);
    expect(await Bun.file(paths[1]).exists()).toBe(true);
    f.computer.close_session();
    expect(await Bun.file(paths[1]).exists()).toBe(false);
    expect(paths[0]).not.toBe(paths[1]);
    await f.computer.get_app_state({ app: "Fixture" });
    f.computer.close_session();
    expect(await Bun.file(paths[2]).exists()).toBe(false);
});

test("menu references are scoped separately, require observed actions and expire after an attempt", async () => {
    const calls: string[][] = [];
    const computer = new ComputerUse({
        native: {
            run: async ({ args }) => {
                calls.push(args);
                if (args[0] === "menu-see") {
                    return {
                        ok: true,
                        app: "Fixture",
                        surface: "menu",
                        pid: 7,
                        processLaunch: 123,
                        snapshot: "menu-token",
                        elements: [
                            { index: 0, depth: 0, role: "AXMenuBar", actions: [] },
                            { index: 1, depth: 1, role: "AXMenuBarItem", AXTitle: "File", actions: ["AXPress"] },
                            { index: 2, depth: 2, role: "AXMenuItem", AXTitle: "Open", actions: ["AXPress"] },
                        ],
                    };
                }
                return { ok: true, dispatchState: "dispatched" };
            },
        },
    });
    const first = await computer.get_menu({ app: "Fixture", query: "Open" });
    expect(first.items[0].path).toEqual(["File", "Open"]);
    await expect(
        computer.perform_menu_action({ app: "Fixture", menu_ref: first.items[0].ref, action: "AXInvented" })
    ).rejects.toThrow("does not expose");
    expect(calls).toHaveLength(1);
    const next = await computer.get_menu({ app: "Fixture", query: "Open" });
    await expect(computer.perform_menu_action({ app: "Fixture", menu_ref: first.items[0].ref })).rejects.toThrow(
        "different observation"
    );
    const result = await computer.perform_menu_action({ app: "Fixture", menu_ref: next.items[0].ref });
    expect(result.ok).toBe(true);
    expect(calls.at(-1)).toContain("menu-act");
    await expect(computer.perform_menu_action({ app: "Fixture", menu_ref: next.items[0].ref })).rejects.toThrow(
        "Inspect the menu"
    );
    expect(calls.filter((args) => args[0] === "menu-act")).toHaveLength(1);
});

test("retained pages preserve projection and masking while reading only returned rows", async () => {
    const f = fixture();
    f.snapshot.elements[1].AXTitle = "Příliš žluťoučký 🐈".repeat(10);
    f.snapshot.elements[1].AXEnabled = false;
    f.snapshot.elements[2].index = 20;
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    const full = f.computer.get_elements({ app: "Fixture", limit: 100 });
    expect(full.elements).toEqual(state.elements);
    expect(full.text).toBe(state.text);
    for (const offset of [0, 1, 3, 4, 9]) {
        const page = f.computer.get_elements({ app: "Fixture", offset, limit: 1 });
        expect(page.elements).toEqual(state.elements.slice(offset, offset + 1));
        expect(page.page.total).toBe(4);
        expect(page.page.nextOffset).toBe(offset + 1 < 4 ? offset + 1 : null);
    }
    expect(f.computer.find({ app: "Fixture", query: "SECRET" }).total).toBe(0);
    expect(f.computer.find({ app: "Fixture", query: "secure" }).elements[0].value).toBe("[secure]");
    const short = f.computer.get_elements({ app: "Fixture", offset: 1, limit: 1, text_limit: 100 });
    expect(short.elements[0].label).toBe(state.elements[1].label.slice(0, 100));
    expect(short.elements[0].truncated).toContain("label");
    const records = Reflect.get(f.computer, "records") as Map<
        string,
        { snapshot: { elements: Observation["elements"] } }
    >;
    const rows = records.get("Fixture")!.snapshot.elements;
    let titleReads = 0;
    let actionReads = 0;
    for (const row of rows) {
        const title = row.AXTitle;
        const actions = row.actions;
        Object.defineProperty(row, "AXTitle", {
            get: () => {
                titleReads++;
                return title;
            },
        });
        Object.defineProperty(row, "actions", {
            get: () => {
                actionReads++;
                return actions;
            },
        });
    }
    f.computer.get_elements({ app: "Fixture", offset: 1, limit: 1 });
    expect(titleReads).toBe(1);
    expect(actionReads).toBe(1);
    actionReads = 0;
    expect(f.computer.find({ app: "Fixture", query: "žluťoučký", limit: 1 }).total).toBe(1);
    expect(actionReads).toBe(1);
    expect(f.calls).toHaveLength(1);
    f.computer.close_session();
});

test("a right-click is never prepared and never in front, even where a left click would be", async () => {
    const f = fixture();
    f.snapshot.elements.push(
        { index: 4, depth: 1, role: "AXWebArea", AXTitle: "Fixture page", actions: [] },
        { index: 5, depth: 2, role: "AXLink", AXTitle: "Docs", actions: [] }
    );
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const link = f.computer.find({ app: "Fixture", query: "Docs", role: "AXLink" }).elements[0];
    // A left pointer click on a page element without AXPress is prepared in front (the page ignores a
    // background click); that same treatment for a right-click activated the browser.
    await f.computer.click({ app: "Fixture", element_ref: link.ref });
    expect(f.calls.at(-1)).toContain("--prepare");
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const again = f.computer.find({ app: "Fixture", query: "Docs", role: "AXLink" }).elements[0];
    await f.computer.click({ app: "Fixture", element_ref: again.ref, mouse_button: "right", prepare: true });
    const right = f.calls.at(-1)!;
    expect(right[right.indexOf("--action") + 1]).toBe("click");
    expect(right[right.indexOf("--button") + 1]).toBe("right");
    expect(right).toContain("--background");
    expect(right).not.toContain("--prepare");
    f.computer.close_session();
});

test("a right-click is one background click shape for page and native rows; native code picks AXShowMenu", async () => {
    const f = fixture();
    f.snapshot.elements.push(
        { index: 4, depth: 1, role: "AXWebArea", AXTitle: "Fixture page", actions: [] },
        { index: 5, depth: 2, role: "AXButton", AXTitle: "Reload", actions: ["AXScrollToVisible", "AXShowMenu"] }
    );
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const reload = f.computer.find({ app: "Fixture", query: "Reload", role: "AXButton" }).elements[0];
    await f.computer.click({ app: "Fixture", element_ref: reload.ref, mouse_button: "r" });
    const dispatch = f.calls.at(-1)!;
    expect(dispatch[dispatch.indexOf("--action") + 1]).toBe("click");
    expect(dispatch[dispatch.indexOf("--button") + 1]).toBe("right");
    expect(dispatch).toContain("--background");
    expect(dispatch).not.toContain("--prepare");
    await f.computer.get_app_state({ app: "Fixture", image: false });
    const save = f.computer.find({ app: "Fixture", query: "Save", role: "AXButton" }).elements[0];
    await f.computer.click({ app: "Fixture", element_ref: save.ref, mouse_button: "right", click_count: 2 });
    const native = f.calls.at(-1)!;
    expect(native[native.indexOf("--action") + 1]).toBe("click");
    expect(native).toContain("--double");
    expect(native).toContain("--background");
    f.computer.close_session();
});

test("a coordinate right-click stays in the background even when the caller asks for the front", async () => {
    const f = fixture();
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    await f.computer.click({
        app: "Fixture",
        revision: state.revision,
        x: 10,
        y: 20,
        mouse_button: "right",
        background: false,
    });
    expect(f.calls.at(-1)).toContain("--background");
    const left = await f.computer.get_app_state({ app: "Fixture", image: false });
    await f.computer.click({ app: "Fixture", revision: left.revision, x: 10, y: 20, background: false });
    expect(f.calls.at(-1)).not.toContain("--background");
    f.computer.close_session();
});

test("an action's note reaches the native call that draws the cursor label", async () => {
    const f = fixture();
    const notes: (string | undefined)[] = [];
    const computer = new ComputerUse({
        native: {
            run: async (call) => {
                if (call.args[0] === "act") {
                    notes.push(call.note);
                }
                return f.native.run(call);
            },
        },
    });
    const state = await computer.get_app_state({ app: "Fixture", image: false });
    await computer.click({ app: "Fixture", element_ref: state.elements[1].ref, note: "  save the draft  " });
    expect(notes).toEqual(["save the draft"]);
    expect(() => computerSchemas.click.parse({ app: "Fixture", note: "x".repeat(201) })).toThrow();
    expect(computerSchemas.perform_menu_action.parse({ app: "Fixture", menu_ref: "r:1", note: "why" }).note).toBe(
        "why"
    );
    computer.close_session();
});

test("menu-bar-only observations explicitly select the native bar surface", async () => {
    const calls: string[][] = [];
    const session = new NativeMenuSession({
        run: async ({ args }) => {
            calls.push(args);
            return {
                ok: true,
                app: "Fixture",
                surface: "menu",
                pid: 7,
                processLaunch: 123,
                snapshot: "menu-token",
                elements: [{ index: 0, depth: 0, role: "AXMenuBar", actions: [] }],
            };
        },
    });
    await session.observe({ app: "Fixture", limit: 40, ...{ menu_bar_only: true } });
    expect(calls[0]).toEqual(["menu-see", "--app", "Fixture", "--menu-bar-only"]);
    await session.observe({ app: "Fixture", limit: 40 });
    expect(calls[1]).toEqual(["menu-see", "--app", "Fixture"]);
    await session.observe({ app: "Fixture", top_menu: "File", limit: 40 });
    expect(calls[2]).toEqual(["menu-see", "--app", "Fixture", "--menu", "File"]);
});

test("a call that names a window acts only on that window's observation, and allow_foreground reaches ax-tool", async () => {
    const f = fixture();
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    const ref = state.elements[1].ref;
    const sent = f.calls.length;
    await expect(f.computer.click({ app: "Fixture", element_ref: ref, window_id: 11 })).rejects.toThrow(
        "get_app_state({app, window_id: 11})"
    );
    expect(() => f.computer.find({ app: "Fixture", query: "Fixture", window_id: 11 })).toThrow("not 11");
    expect(f.calls).toHaveLength(sent);
    const result = await f.computer.click({
        app: "Fixture",
        element_ref: ref,
        window_id: 10,
        prepare: true,
        allow_foreground: true,
    });
    expect(result.ok).toBe(true);
    expect(f.calls.at(-1)).toContain("--allow-foreground");
    const plain = await f.computer.get_app_state({ app: "Fixture", image: false });
    await f.computer.click({ app: "Fixture", element_ref: plain.elements[1].ref, prepare: true });
    expect(f.calls.at(-1)).not.toContain("--allow-foreground");
});

test("launch_app passes allow_foreground to ax-tool only when asked", async () => {
    const f = fixture();
    f.native.run = async (call) => {
        f.calls.push(call.args);
        return { ok: true, requestAccepted: true };
    };
    await f.computer.launch_app({ bundle_id: "example.fixture" });
    await f.computer.launch_app({ bundle_id: "example.fixture", allow_foreground: true });
    expect(f.calls).toEqual([
        ["launch-app", "--bundle-id", "example.fixture"],
        ["launch-app", "--bundle-id", "example.fixture", "--allow-foreground"],
    ]);
});

test("a background click into a window that is not key carries the native effect note to the caller", async () => {
    const f = fixture();
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    const run = f.native.run;
    f.native.run = async (call) => {
        const result = await run(call);
        return call.args[0] === "act" ? { ...result, inactiveWindowClick: true, effectNote: "not key" } : result;
    };
    const result = await f.computer.click({ app: "Fixture", element_ref: state.elements[1].ref });
    expect(result.effectNote).toBe("not key");
});

test("partial observations disclose an unreadable branch and keep readable siblings", async () => {
    const f = fixture();
    const reason = "AX children read failed (-25200); subtree was not observed";
    Object.assign(f.snapshot, { unreadableSubtrees: 1 });
    f.snapshot.elements.push({ index: 4, depth: 1, role: "AXGroup", childrenUnreadable: reason });
    const state = await f.computer.get_app_state({ app: "Fixture", image: false, element_limit: 1 });
    expect(state).toMatchObject({ unreadableSubtrees: 1 });
    expect(state.text).toContain("1 unreadable subtree");
    const page = await f.computer.get_elements({ app: "Fixture", offset: 4, limit: 1 });
    expect(page.elements[0]).toMatchObject({ childrenUnreadable: reason });
    const readable = await f.computer.find({ app: "Fixture", query: "Save" });
    expect(readable.elements[0]).toMatchObject({ label: "Save" });
    expect(readable).not.toHaveProperty("notSearched");
});

test("a list with rows outside the view says so in the state and in a search", async () => {
    const f = fixture();
    const childrenOmitted = "4027 of 4042 rows were not read; scroll the list to bring them into view";
    f.snapshot.elements.push({ index: 4, depth: 1, role: "AXTable", AXDescription: "Messages", childrenOmitted });
    const state = await f.computer.get_app_state({ app: "Fixture", image: false });
    expect(state.elements.at(-1)).toMatchObject({ childrenOmitted });
    expect(state.text).toContain(`Long list, AXTable Messages: ${childrenOmitted}, or search all rows with query.`);
    const found = await f.computer.find({ app: "Fixture", query: "Invoice" });
    expect(found).toMatchObject({ total: 0, notSearched: [`AXTable Messages: ${childrenOmitted}`] });
});
