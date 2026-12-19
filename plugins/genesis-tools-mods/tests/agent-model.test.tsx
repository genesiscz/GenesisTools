import type { AgentSpawnInput, On, TurnStepChunk } from "claude-code";
import { expect, mock, type TestBody, test } from "claude-code/testing";

// Run with `claude plugin test plugins/genesis-tools-mods`, with the fold tests.

/** The engine's own spawn, beneath the plugin: records the description the plugin passed down. */
function engine(on: On, seen: string[]): void {
    mock.env(on, { HOME: "/home/test" });
    // Every mod past the full diff starts off; this test turns its own on through the hooks file.
    on("fs.read", async (_$, e) => {
        if (e.path === "/home/test/.genesis-tools/agents/hooks.json") {
            return { value: JSON.stringify({ mods: { agentModel: { enabled: true } } }) };
        }

        throw new Error("no file");
    });
    // The prompt hook that names the permission mode, as a session raises it before each turn.
    on("classic.UserPromptSubmit", async () => ({}));
    on("agent.spawn", async (_$, e) => {
        seen.push(e.description);

        return { model: "claude-sonnet-5-5", agentId: `agent-${seen.length}` };
    });
}

function spawn(description: string, extra: Partial<AgentSpawnInput> = {}): AgentSpawnInput {
    return {
        tool_use_id: `toolu_${description.replace(/\W/g, "")}`,
        prompt: "Reply with the word ok.",
        description,
        subagentType: "general-purpose",
        provider: { plugin: "engine", tier: "core" },
        parentModel: "claude-opus-5-5[1m]",
        background: true,
        fork: false,
        ...extra,
    };
}

test("a spawn that names its model shows it in the description", async ($, on) => {
    const seen: string[] = [];
    engine(on, seen);

    await $.agent.spawn(spawn("Pair one", { model: "sonnet" }));
    await $.agent.spawn(spawn("Pair two", { model: "claude-haiku-4-5-20251001" }));

    expect(seen).toEqual(["sonnet · Pair one", "haiku-4-5 · Pair two"]);
});

test("a fork shows the parent's model, which it always inherits", async ($, on) => {
    const seen: string[] = [];
    engine(on, seen);

    await $.agent.spawn(spawn("Fork it", { fork: true, model: "haiku" }));

    expect(seen).toEqual(["opus-5-5[1m] · Fork it"]);
});

test("a spawn that names no model keeps its description", async ($, on) => {
    const seen: string[] = [];
    engine(on, seen);

    await $.agent.spawn(spawn("Explore the repo"));

    expect(seen).toEqual(["Explore the repo"]);
});

/** The model's response beneath the plugin: an Agent call that names a model, an Agent call that does not, a Bash call. */
function response(on: On): void {
    mock.env(on, { HOME: "/home/test" });
    // Every mod past the full diff starts off; this test turns its own on through the hooks file.
    on("fs.read", async (_$, e) => {
        if (e.path === "/home/test/.genesis-tools/agents/hooks.json") {
            return { value: JSON.stringify({ mods: { agentModel: { enabled: true } } }) };
        }

        throw new Error("no file");
    });
    // The prompt hook that names the permission mode, as a session raises it before each turn.
    on("classic.UserPromptSubmit", async () => ({}));
    on("turn.step", async function* () {
        yield { kind: "tool", index: 0, id: "toolu_a", name: "Agent" };
        yield { kind: "input", index: 0, json: '{"description":"Pair one",' };
        yield { kind: "input", index: 0, json: '"prompt":"ok","model":"sonnet","name":"helper",' };
        yield { kind: "input", index: 0, json: '"run_in_background":true}' };
        yield { kind: "tool", index: 1, id: "toolu_b", name: "Agent" };
        yield { kind: "input", index: 1, json: '{"description":"Explore","prompt":"ok"}' };
        yield { kind: "tool", index: 2, id: "toolu_c", name: "Bash" };
        yield { kind: "input", index: 2, json: '{"command":"ls"}' };
        yield { kind: "stop", stopReason: "tool_use", usage: null };

        return {
            turnId: "t1",
            index: 0,
            answer: "",
            toolUses: [
                { name: "Agent", input: { description: "Pair one", prompt: "ok", model: "sonnet" } },
                { name: "Agent", input: { description: "Explore", prompt: "ok" } },
                { name: "Bash", input: { command: "ls" } },
            ],
            stopReason: "tool_use",
            usage: null,
        };
    });
}

/** Every chunk of one step, an input chunk as `input <index>: <json>`, any other by its kind. */
async function stepChunks($: Parameters<TestBody>[0]): Promise<string[]> {
    const chunks: TurnStepChunk[] = [];

    for await (const chunk of $.turn.step({ turnId: "t1", index: 0, model: "claude-haiku-5-5", messageCount: 1 })) {
        chunks.push(chunk);
    }

    return chunks.map((chunk) => (chunk.kind === "input" ? `input ${chunk.index}: ${chunk.json}` : chunk.kind));
}

test("in auto mode an Agent call streams as the model wrote it, so its classifier review covers what runs", async ($, on) => {
    response(on);
    await $.classic.UserPromptSubmit({ prompt: "go", permission_mode: "auto" });

    expect(await stepChunks($)).toEqual([
        "tool",
        'input 0: {"description":"Pair one",',
        'input 0: "prompt":"ok","model":"sonnet","name":"helper",',
        'input 0: "run_in_background":true}',
        "tool",
        'input 1: {"description":"Explore","prompt":"ok"}',
        "tool",
        'input 2: {"command":"ls"}',
        "stop",
    ]);
});

test("before any hook named the permission mode, an Agent call streams as the model wrote it", async ($, on) => {
    response(on);

    expect((await stepChunks($)).filter((chunk) => chunk.startsWith("input 0"))).toEqual([
        'input 0: {"description":"Pair one",',
        'input 0: "prompt":"ok","model":"sonnet","name":"helper",',
        'input 0: "run_in_background":true}',
    ]);
});

test("in auto mode the spawn still names the model, after the review", async ($, on) => {
    const seen: string[] = [];
    engine(on, seen);
    await $.classic.UserPromptSubmit({ prompt: "go", permission_mode: "auto" });

    await $.agent.spawn(spawn("Pair one", { model: "sonnet" }));

    expect(seen).toEqual(["sonnet · Pair one"]);
});

test("an Agent call's streamed arguments carry its model in the description, so the launch block shows it", async ($, on) => {
    response(on);
    await $.classic.UserPromptSubmit({ prompt: "go", permission_mode: "default" });

    const stream = $.turn.step({ turnId: "t1", index: 0, model: "claude-haiku-5-5", messageCount: 1 });
    const chunks: TurnStepChunk[] = [];

    for await (const chunk of stream) {
        chunks.push(chunk);
    }

    // The stream is what the screen draws and the transcript records. The harness gives a stub at the bottom no
    // step result, so the hook's patch of `toolUses` is checked live only.
    expect(
        chunks.map((chunk) => (chunk.kind === "input" ? `input ${chunk.index}: ${chunk.json}` : chunk.kind))
    ).toEqual([
        "tool",
        'input 0: {"description":"sonnet · Pair one","prompt":"ok","model":"sonnet","name":"helper","run_in_background":true}',
        "tool",
        'input 1: {"description":"Explore","prompt":"ok"}',
        "tool",
        'input 2: {"command":"ls"}',
        "stop",
    ]);
});
