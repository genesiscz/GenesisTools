import type { On, ToolCallInput } from "claude-code";
import { type Engine, expect, mock, test } from "claude-code/testing";
import { PAINT_COLORS, paintLines } from "../hooks/code-paint";
import {
    callLabel,
    errorLine,
    forgetScripts,
    HINT_AFTER,
    hintText,
    keptCode,
    type NoteContext,
    noteScriptCall,
    noteScriptCallEnd,
    noteScriptSent,
    plainText,
    scriptFacts,
    settledScripts,
    shownInput,
    spinnerScriptLabel,
    summaryText,
} from "../hooks/codemode";
import { mergeHunks } from "../hooks/hunks";
import { MODS_DEFAULTS, type ModsSettings, modsSettings } from "../hooks/settings";
import { forgetSettings, type Host } from "../hooks/shared";

// Run with `claude plugin test plugins/genesis-tools-mods`; the repo's bun runner skips this folder.

const HOOKS = "/home/test/.genesis-tools/agents/hooks.json";
const CODE_ON = { codemode: { enabled: true } };

function settingsWith(mods: Record<string, unknown>): ModsSettings {
    return modsSettings(JSON.stringify({ mods }));
}

/** The engine below the plugin: the hooks file and `files`, the session folder, an appended note, and a plain row per call. */
function engine(on: On, mods: Record<string, unknown>, _appended: string[], files: Record<string, string> = {}): void {
    forgetSettings();
    forgetScripts();
    mock.env(on, { HOME: "/home/test" });
    on("fs.read", async (_$, e) => {
        if (e.path === HOOKS) {
            return { value: JSON.stringify({ mods }) };
        }

        const held = files[e.path];

        if (held !== undefined) {
            return { value: held };
        }

        throw new Error(`no file ${e.path}`);
    });
    on("session.cwd", async () => ({ value: "/work/app" }));
    on("ui.render", { component: "ToolUse" }, async ($, e) => {
        const { Text } = $.ui.resolve(e);

        return <Text>{`${e.props.tool}(${JSON.stringify(e.props.input)})`}</Text>;
    });
    on("ui.render", { component: "ToolResult" }, async ($, e) => {
        const { Box, Text } = $.ui.resolve(e);
        const output = e.props.output as { structuredPatch?: unknown[] } | undefined;
        const hunks = Array.isArray(output?.structuredPatch) ? output.structuredPatch.length : 0;

        return (
            <Box>
                <Text>engine result</Text>
                {hunks > 0 ? [<Text key="hunks">{` hunks:${hunks}`}</Text>] : []}
            </Box>
        );
    });
    on("ui.render", { component: "ToolGroup" }, async ($, e) => {
        const { Text } = $.ui.resolve(e);

        return <Text>{e.props.isExpanded ? "unfolded" : "group line"}</Text>;
    });
}

function fakeHost(lines: Record<string, unknown>[]): Host {
    const done = { exitCode: 1, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false };

    return {
        run: async () => done,
        read: async () => {
            throw new Error("no file");
        },
        async write() {},
        async append(_path, text) {
            for (const line of text.split("\n").filter(Boolean)) {
                lines.push(JSON.parse(line));
            }
        },
        list: async () => [],
        exists: async () => false,
        stat: async () => {
            throw new Error("no file");
        },
        env: async (name) => (name === "HOME" ? "/home/test" : undefined),
        cwd: async () => "/work/app",
        sessionId: async () => "sess-1",
        model: async () => "claude-test-model",
        messages: async () => [],
        agents: async () => [],
        every() {},
        storeGet: async () => undefined,
        async storeSet() {},
        status() {},
        fill: async () => ({}),
        submit: async () => ({}),
        openPane: async () => ({}),
        togglePane: async () => ({}),
        closePane: async () => ({}),
        copy: async () => ({ isCopied: true }),
        scroll: async () => ({}),
        openUrl: async () => ({}),
        toast() {},
        redraw() {},
    };
}

function context(host: Host, settings: ModsSettings, appended: string[]): NoteContext {
    return {
        host,
        settings,
        append: async (text) => {
            appended.push(text);

            return undefined;
        },
    };
}

function call(fields: Record<string, unknown>): ToolCallInput {
    return fields as unknown as ToolCallInput;
}

const ROW = { isRunning: false, isErrored: false, isInterrupted: false };

/**
 * One script of seven calls: three one-line probes of missing files, then `date` four times. It folds (5 or more),
 * the fourth `date` is marked ×4, and the third missing probe hands the loop its one note.
 */
async function runScript(lines: Record<string, unknown>[], appended: string[]) {
    const ctx = context(fakeHost(lines), settingsWith(CODE_ON), appended);
    noteScriptSent("main", "toolu_s1", { description: "Read env", code: "await Read(...)" });
    const calls = [
        call({ tool: "Read", tool_use_id: "repl_1", file_path: "/work/app/src/env.tsx", limit: 1 }),
        call({ tool: "Read", tool_use_id: "repl_2", file_path: "/work/app/src/cli.tsx", limit: 1 }),
        call({ tool: "Read", tool_use_id: "repl_3", file_path: "/work/app/src/env.tsx", limit: 1 }),
        ...[4, 5, 6, 7].map((n) => call({ tool: "Bash", tool_use_id: `repl_${n}`, command: "date +%H:%M" })),
    ];

    for (const [index, e] of calls.entries()) {
        const noted = noteScriptCall(ctx, e);
        expect(noted).toBeDefined();

        if (noted) {
            noteScriptCallEnd(ctx, e, noted, index < 3);
        }
    }

    await settledScripts();
}

test("a script's calls join the script the loop sent last, with counts, probes, repeats and one hint", async (_$, on) => {
    const appended: string[] = [];
    const lines: Record<string, unknown>[] = [];
    engine(on, CODE_ON, appended);
    await runScript(lines, appended);

    const facts = scriptFacts("toolu_s1");
    expect(facts).toMatchObject({
        description: "Read env",
        total: 7,
        failed: 3,
        probes: 3,
        missing: 3,
        missingNames: ["/work/app/src/env.tsx", "/work/app/src/cli.tsx"],
        byTool: { Read: 3, Bash: 4 },
        topRepeat: { label: "date +%H:%M", count: 4 },
    });
    expect(facts?.calls.map((item) => item.nth)).toEqual([1, 1, 2, 1, 2, 3, 4]);

    // The note goes to the loop once, after the third missing probe, and says what to do instead.
    expect(appended).toHaveLength(1);
    expect(appended[0]).toBe(hintText(HINT_AFTER, ["env.tsx", "cli.tsx"]));
    expect(appended[0]).toContain("one Glob");

    // Each step is a metrics event: three probes, the fold at 5 calls, the repeat mark at 4, the hint.

    const kinds = lines.flatMap((line) => {
        const dims = line.dims as Record<string, unknown> | undefined;

        return dims && line.metric === "codemode.intervention" ? [`${String(dims.kind)}:${String(dims.detail)}`] : [];
    });
    expect(kinds.filter((kind) => kind.startsWith("probe:"))).toEqual([
        "probe:missing",
        "probe:missing",
        "probe:missing",
    ]);
    expect(kinds).toContain("fold:null");
    expect(kinds).toContain("repeat:date +%H:%M");
    expect(kinds).toContain("hint:probes");
    expect(spinnerScriptLabel("repl_5")).toBe('script "Read env" · 7 calls, 3 failed');

    // A call of another tool or a loop that sent no script joins nothing.
    const ctx = context(fakeHost(lines), settingsWith(CODE_ON), appended);
    expect(noteScriptCall(ctx, call({ tool: "Read", tool_use_id: "toolu_own", file_path: "/x" }))).toBeUndefined();
    expect(
        noteScriptCall(ctx, call({ tool: "Read", tool_use_id: "repl_9", file_path: "/x", agentId: "scout" }))
    ).toBeUndefined();
    // Off, nothing is noted.
    expect(
        noteScriptCall(
            { ...ctx, settings: MODS_DEFAULTS },
            call({ tool: "Read", tool_use_id: "repl_8", file_path: "/x" })
        )
    ).toBeUndefined();
});

/** The model's response beneath the plugin: one REPL call, the script the next inner calls belong to. */
function sendScript(on: On, description: string): void {
    on("turn.step", async function* () {
        yield { kind: "tool", index: 0, id: "toolu_s1", name: "REPL" };
        yield { kind: "input", index: 0, json: JSON.stringify({ description, code: "await Read(...)" }) };
        // A second, short script in the same step: the calls still count under the first one.
        yield { kind: "tool", index: 1, id: "toolu_s2", name: "REPL" };
        yield { kind: "input", index: 1, json: JSON.stringify({ code: "throw new Error('x')" }) };
        yield { kind: "stop", stopReason: "tool_use", usage: null };

        return {
            turnId: "t1",
            index: 0,
            answer: "",
            toolUses: [{ name: "REPL", input: { description, code: "await Read(...)" } }],
            stopReason: "tool_use",
            usage: null,
        };
    });
}

/** Sends the script through the engine, then its calls: three missing one-line probes and `date` four times. */
async function runThroughEngine($: Engine, on: On, missing = new Set(["repl_1", "repl_2", "repl_3"])): Promise<void> {
    on("tool.call", async (_$, e) =>
        missing.has(String(e.tool_use_id))
            ? { isError: true, result: "File does not exist." }
            : { result: { stdout: "12:00", stderr: "", interrupted: false, isImage: false } }
    );

    for await (const _chunk of $.turn.step({ turnId: "t1", index: 0, model: "claude-test-model", messageCount: 1 })) {
        // The stage notes the REPL call as the stream passes.
    }

    const calls = [
        { tool: "Read", tool_use_id: "repl_1", file_path: "/work/app/src/env.tsx", limit: 1 },
        { tool: "Read", tool_use_id: "repl_2", file_path: "/work/app/src/cli.tsx", limit: 1 },
        { tool: "Read", tool_use_id: "repl_3", file_path: "/work/app/src/env.tsx", limit: 1 },
        ...[4, 5, 6, 7].map((n) => ({ tool: "Bash", tool_use_id: `repl_${n}`, command: "date +%H:%M" })),
    ];

    for (const e of calls) {
        await $.tool.call(e as unknown as Parameters<Engine["tool"]["call"]>[0]);
    }
}

function mountRow(
    $: Engine,
    id: string,
    tool: string,
    input: Record<string, unknown>,
    extra: Record<string, unknown> = {}
) {
    return $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "ToolUse",
        props: { tool_use_id: id, tool, input, ...ROW, ...extra },
        requestId: id,
        viewport: { columns: 160, rows: 10 },
    });
}

async function textOf(ui: Pick<Awaited<ReturnType<typeof mountRow>>, "findAll">): Promise<string> {
    return (await ui.findAll({ type: "Text" })).map((text) => text.text ?? "").join("");
}

/** The text of a drawn tree: its string leaves in order, whatever spans the mod coloured them in. */
function leaves(node: unknown): string {
    if (typeof node === "string") {
        return node;
    }

    if (Array.isArray(node)) {
        return node.map(leaves).join("");
    }

    return typeof node === "object" && node !== null && "children" in node ? leaves(node.children) : "";
}

test("a folded script draws one summary row; show lists its calls under the same summary", async ($, on) => {
    engine(on, CODE_ON, []);
    const session = mock.session(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on);

    // The loop gets its one note after the third missing probe.
    const notes = session.appended().map((row) => JSON.stringify(row.message.content));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("one Glob");

    const first = await mountRow(
        $,
        "repl_1",
        "Read",
        { file_path: "/work/app/src/env.tsx", limit: 1 },
        { isErrored: true }
    );
    const summary = await textOf(first);
    expect(summary).toContain("script Read env · 7 calls: Bash 4, Read 3");
    expect(summary).toContain("3 probes (3 missing: src/env.tsx, src/cli.tsx)");
    expect(summary).toContain("⏺ script Read env");
    expect(summary).toContain("date +%H:%M ×4");
    expect(await first.find({ key: "toolu_s1:show" })).toBeDefined();

    // A call that worked draws nothing while folded, nor does a probe that found no file (the summary names it).
    expect(await textOf(await mountRow($, "repl_5", "Bash", { command: "date +%H:%M" }))).toBe("");
    const failed = await mountRow(
        $,
        "repl_2",
        "Read",
        { file_path: "/work/app/src/cli.tsx", limit: 1 },
        { isErrored: true }
    );
    expect(await textOf(failed)).toBe("");

    // Open, the summary keeps its look and lists every call, whole paths, a run of one call as ×n; Claude Code draws
    // most of them in a group line no row hook sees.
    await first.press({ key: "toolu_s1:show" });
    const head = await textOf(first);
    expect(await first.find({ key: "toolu_s1:hide" })).toBeDefined();
    expect(head).toContain("⏺ script Read env · 7 calls");
    expect(head).toContain("⎿ Read(src/env.tsx) exists? ✗");
    expect(head).toContain("⎿ Read(src/cli.tsx) exists? ✗");
    expect(head).toContain("⎿ Bash(date +%H:%M) ×4");
    const sixth = await mountRow($, "repl_6", "Bash", { command: "date +%H:%M" });
    expect(await textOf(sixth)).toBe("");

    // The result of a probe draws nothing (its row says exists?); another call's result is the engine's.
    const mountResult = (id: string, tool: string) =>
        $.ui.mount({
            plugin: "genesis-tools-mods",
            surface: "terminal",
            component: "ToolResult",
            props: { tool_use_id: id, tool, output: "", isErrored: false, isExpanded: false },
            requestId: id,
        });
    expect(await (await mountResult("repl_1", "Read")).find({ text: "engine result" })).toBeUndefined();

    // Hidden again, a call's row and its result draw nothing.
    await first.press({ key: "toolu_s1:hide" });
    expect(await first.find({ key: "toolu_s1:show" })).toBeDefined();
    expect(await textOf(sixth)).toBe("");

    // `code open` (the default) shows the script's code under the summary; its button hides it and shows it again.
    expect(await first.find({ key: "toolu_s1:code:1" })).toBeDefined();
    expect(leaves(await first.drawn())).toContain("await Read(...)");
    await first.press({ key: "toolu_s1:hide-code" });
    expect(JSON.stringify(await first.drawn())).not.toContain("await Read(...)");
    await first.press({ key: "toolu_s1:code" });
    expect(leaves(await first.drawn())).toContain("await Read(...)");
    expect(await (await mountResult("repl_6", "Bash")).find({ text: "engine result" })).toBeUndefined();
});

test("the summary goes on the earliest row Claude Code draws on its own, not on a call inside a group line", async ($, on) => {
    engine(on, CODE_ON, []);
    const clock = mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());

    // Claude Code drew repl_1 to repl_4 in a group line, so repl_5 is the first row: it carries the summary.
    const fifth = await mountRow($, "repl_5", "Bash", { command: "date +%H:%M" });
    expect(await textOf(fifth)).toContain("script Read env · 7 calls");
    const seventh = await mountRow($, "repl_7", "Bash", { command: "date +%H:%M" });
    expect({ seventh: await textOf(seventh) }).toEqual({ seventh: "" });
    expect(await textOf(fifth)).toContain("script Read env · 7 calls");

    // An earlier row drawn later takes the summary over, and the row that had it hides.
    const fourth = await mountRow($, "repl_4", "Bash", { command: "date +%H:%M" });
    expect(await textOf(fourth)).toContain("script Read env · 7 calls");
    await clock.advance(1000);
    expect({ fifthAfter: await textOf(fifth) }).toEqual({ fifthAfter: "" });

    // The ctrl+o transcript draws every row whole and moves nothing.
    const expanded = await mountRow(
        $,
        "repl_1",
        "Read",
        { file_path: "/work/app/src/env.tsx", limit: 1 },
        { isExpanded: true }
    );
    expect(await textOf(expanded)).toContain("Read(src/env.tsx) exists? ✓");
    expect(await textOf(fourth)).toContain("script Read env · 7 calls");
});

test("a Write always draws and splits the fold: the summary above it counts the calls before it", async ($, on) => {
    engine(on, CODE_ON, []);
    mock.clock(on);
    sendScript(on, "Write two files");
    on("tool.call", async () => ({ result: { stdout: "ok", stderr: "", interrupted: false, isImage: false } }));

    for await (const _chunk of $.turn.step({ turnId: "t1", index: 0, model: "claude-test-model", messageCount: 1 })) {
        // The stage notes the REPL call as the stream passes.
    }

    const longPath = "/elsewhere/a/folder/with/a/long/name/that/goes/on/and/on/notes.md";
    const calls = [
        ...[1, 2, 3, 4, 5].map((n) => ({ tool: "Read", tool_use_id: `repl_r${n}`, file_path: longPath })),
        { tool: "Write", tool_use_id: "repl_w1", file_path: "/work/app/out.md", content: "x" },
        ...[1, 2, 3, 4, 5].map((n) => ({ tool: "Bash", tool_use_id: `repl_b${n}`, command: `echo ${n}` })),
        { tool: "Write", tool_use_id: "repl_w2", file_path: "/work/app/out2.md", content: "y" },
    ];

    for (const e of calls) {
        await $.tool.call(e as unknown as Parameters<Engine["tool"]["call"]>[0]);
    }

    // The Reads sit in a group line, so the first Write is the first row of its part: the summary, then the Write.
    const write1 = await mountRow($, "repl_w1", "Write", { file_path: "/work/app/out.md", content: "x" });
    const text1 = await textOf(write1);
    expect(text1).toContain("⏺ script Write two files · 5 calls: Read 5");
    // The repeated Read keeps its whole path.
    expect(text1).toContain(`${longPath} ×5`);
    expect(text1).toContain('Write({"file_path":"out.md","content":"x"})');

    // The second part has its own summary on its first row; the Write after it draws plain.
    const bash = await mountRow($, "repl_b1", "Bash", { command: "echo 1" });
    expect(await textOf(bash)).toContain("5 calls: Bash 5");
    expect(await textOf(await mountRow($, "repl_b2", "Bash", { command: "echo 2" }))).toBe("");
    const write2 = await mountRow($, "repl_w2", "Write", { file_path: "/work/app/out2.md", content: "y" });
    expect(await textOf(write2)).toBe('Write({"file_path":"out2.md","content":"y"})');

    // show lists the Reads under the summary above the first Write, whole paths.
    await write1.press({ key: "toolu_s1:show" });
    const open = await textOf(write1);
    expect(open).toContain(`⎿ Read(${longPath}) ×5`);
    expect(open).toContain('Write({"file_path":"out.md","content":"x"})');
});

test("edits of one file one after another are one row with the whole run's diff", async ($, on) => {
    engine(on, CODE_ON, []);
    mock.clock(on);
    sendScript(on, "Edit a file");
    const hunk = (n: number) => ({
        oldStart: n,
        oldLines: 1,
        newStart: n,
        newLines: 1,
        lines: [`-old ${n}`, `+new ${n}`],
    });
    on("tool.call", async (_$, e) =>
        e.tool === "Edit"
            ? {
                  result: {
                      filePath: "/work/app/a.ts",
                      structuredPatch: [hunk(Number(String(e.tool_use_id).slice(-1)))],
                  },
              }
            : { result: { stdout: "ok", stderr: "", interrupted: false, isImage: false } }
    );

    for await (const _chunk of $.turn.step({ turnId: "t1", index: 0, model: "claude-test-model", messageCount: 1 })) {
        // The stage notes the REPL call as the stream passes.
    }

    const calls = [
        { tool: "Read", tool_use_id: "repl_r1", file_path: "/work/app/a.ts" },
        ...[1, 2, 3].map((n) => ({
            tool: "Edit",
            tool_use_id: `repl_e${n}`,
            file_path: "/work/app/a.ts",
            old_string: "o",
            new_string: "n",
        })),
        { tool: "Edit", tool_use_id: "repl_f1", file_path: "/work/app/b.ts", old_string: "o", new_string: "n" },
    ];

    for (const e of calls) {
        await $.tool.call(e as unknown as Parameters<Engine["tool"]["call"]>[0]);
    }

    const input = { file_path: "/work/app/a.ts", old_string: "o", new_string: "n" };
    expect(await textOf(await mountRow($, "repl_e1", "Edit", input))).toContain("· 3 edits");
    expect(await textOf(await mountRow($, "repl_e2", "Edit", input))).toBe("");
    expect(await textOf(await mountRow($, "repl_f1", "Edit", { ...input, file_path: "/work/app/b.ts" }))).not.toContain(
        "edits"
    );

    const mountResult = (id: string) =>
        $.ui.mount({
            plugin: "genesis-tools-mods",
            surface: "terminal",
            component: "ToolResult",
            props: {
                tool_use_id: id,
                tool: "Edit",
                output: { filePath: "/work/app/a.ts", structuredPatch: [hunk(Number(id.slice(-1)))] },
                isErrored: false,
                isExpanded: false,
            },
            requestId: id,
        });
    // The three edits change lines 1 to 3: one hunk, each line once.
    expect(await textOf(await mountResult("repl_e1"))).toBe("engine result hunks:1");
    expect(await textOf(await mountResult("repl_e3"))).toBe("");
});

test("a group line of a script's calls unfolds into their rows; any other group stays one line", async ($, on) => {
    engine(on, CODE_ON, []);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    const mountGroup = (ids: string[]) =>
        $.ui.mount({
            plugin: "genesis-tools-mods",
            surface: "terminal",
            component: "ToolGroup",
            props: {
                calls: ids.map((id) => ({
                    tool_use_id: id,
                    tool: "Bash",
                    input: { command: "date +%H:%M" },
                    isRunning: false,
                    isErrored: false,
                    isInterrupted: false,
                })),
                isActive: false,
                isExpanded: false,
            },
            requestId: `group-${ids.join("-")}`,
        });

    expect(await textOf(await mountGroup(["repl_4", "repl_5"]))).toContain("unfolded");
    expect(await textOf(await mountGroup(["repl_4", "toolu_model_call"]))).toContain("group line");
});

test("file().text() sends a one-line Read before the Read; the script counts one read", async (_$, on) => {
    engine(on, CODE_ON, []);
    const ctx = context(fakeHost([]), settingsWith(CODE_ON), []);
    noteScriptSent("main", "toolu_s1", { description: "read", code: "await file(p).text()" });
    const probe = call({ tool: "Read", tool_use_id: "repl_p", file_path: "/work/app/a.ts", limit: 1 });
    const noted = noteScriptCall(ctx, probe);

    if (noted) {
        noteScriptCallEnd(ctx, probe, noted, false);
    }

    noteScriptCall(ctx, call({ tool: "Read", tool_use_id: "repl_f", file_path: "/work/app/a.ts" }));
    await settledScripts();

    expect(scriptFacts("toolu_s1")).toMatchObject({ total: 1, probes: 0, byTool: { Read: 1 } });
    expect(scriptFacts("toolu_s1")?.calls.map((item) => item.id)).toEqual(["repl_f"]);
});

test("fold never draws every row; a script that threw is one red line", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never" } }, []);
    sendScript(on, "many");
    await runThroughEngine($, on, new Set());

    // A call of a script draws with the hollow dot: its output stays in the script.
    expect(await textOf(await mountRow($, "repl_5", "Bash", { command: "date +%H:%M" }))).toContain(
        "◦ Bash(date +%H:%M)"
    );

    // The script's first row carries the header and its code button: a script that does not fold has no summary.
    const first = await mountRow($, "repl_1", "Read", { file_path: "/work/app/src/env.tsx", limit: 1 });
    expect(await first.find({ key: "toolu_s1:hide-code" })).toBeDefined();
    expect(await textOf(first)).toContain("⏺ script many");

    const thrown = await mountRow(
        $,
        "repl-error-1",
        "REPL",
        {},
        { isErrored: true, output: "Error: planned failure for a UI test\n    at <anonymous>" }
    );
    expect(await textOf(thrown)).toBe("⏺ script failed: Error: planned failure for a UI test");
});

test("rows engine draws a script's call as Claude Code does", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never", rows: "engine" } }, []);
    sendScript(on, "engine rows");
    await runThroughEngine($, on, new Set());

    expect(await textOf(await mountRow($, "repl_5", "Bash", { command: "date +%H:%M" }))).toContain(
        'Bash({"command":"date +%H:%M"})'
    );
});

test("a script's code shows after the mods reload: its facts keep it, not only the memory", async ($, on) => {
    engine(on, CODE_ON, []);
    // After a reload the mod's memory is empty and only the session state holds the script: one the mod never saw.
    const facts = {
        id: "toolu_old",
        loop: "main",
        at: 0,
        description: "before the reload",
        total: 1,
        failed: 0,
        probes: 0,
        missing: 0,
        missingNames: [],
        byTool: { Bash: 1 },
        calls: [{ id: "repl_old", tool: "Bash", label: "date", segment: 0, done: true, failed: false }],
        segments: [{ total: 1, failed: 0, probes: 0, missing: 0, missingNames: [], byTool: { Bash: 1 } }],
        code: "await $`date`",
    };
    const kept: Record<string, unknown> = { "codeScript:toolu_old": facts, "codeCall:repl_old": "toolu_old#0" };
    on("state.get", { plugin: "genesis-tools-mods" }, async (_$, e, next) => {
        const address = e as { key: string; id?: string };
        const value = kept[`${address.key}:${address.id ?? ""}`];

        return value === undefined ? next(e) : { value: { value, version: 1 } };
    });

    const row = await mountRow($, "repl_old", "Bash", { command: "date" });
    const drawn = leaves(await row.drawn());
    expect(drawn).toContain("await $`date`");
    expect(drawn).not.toContain("the code of this script is not kept");
});

test("a script's header shows its first lines cut at the edge, and more lines shows the rest wrapped", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never", codeColors: "engine" } }, []);
    const code = Array.from({ length: 8 }, (_, n) => `const line${n} = ${"x".repeat(200)};`).join("\n");
    on("turn.step", async function* () {
        yield { kind: "tool", index: 0, id: "toolu_s1", name: "REPL" };
        yield { kind: "input", index: 0, json: JSON.stringify({ description: "long", code }) };
        yield { kind: "stop", stopReason: "tool_use", usage: null };

        return { turnId: "t1", index: 0, answer: "", toolUses: [], stopReason: "tool_use", usage: null };
    });
    await runThroughEngine($, on, new Set());

    const first = await mountRow($, "repl_1", "Read", { file_path: "/work/app/src/env.tsx", limit: 1 });
    const source = async () => (await first.find({ type: "Code" }))?.props as { source: string; wrap?: string };
    expect((await source()).source.split("\n")).toHaveLength(5);
    expect((await source()).wrap).toBe("truncate-end");
    expect(await first.find({ key: "toolu_s1:more-lines" })).toBeDefined();

    await first.press({ key: "toolu_s1:more-lines" });
    expect((await source()).source.split("\n")).toHaveLength(8);
    expect((await source()).wrap).toBe("wrap");
    await first.press({ key: "toolu_s1:fewer-lines" });
    expect((await source()).source.split("\n")).toHaveLength(5);
});

test("the mod colours a script's code itself, and a template literal keeps its colour on each of its lines", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never" } }, []);
    const code = ["const block = `first", "second line", "last`;", "send(block);"].join("\n");
    on("turn.step", async function* () {
        yield { kind: "tool", index: 0, id: "toolu_s1", name: "REPL" };
        yield { kind: "input", index: 0, json: JSON.stringify({ description: "paint", code }) };
        yield { kind: "stop", stopReason: "tool_use", usage: null };

        return { turnId: "t1", index: 0, answer: "", toolUses: [], stopReason: "tool_use", usage: null };
    });
    await runThroughEngine($, on, new Set());

    const first = await mountRow($, "repl_1", "Read", { file_path: "/work/app/src/env.tsx", limit: 1 });
    expect(await first.find({ type: "Code" })).toBeUndefined();
    expect(await first.find({ key: "toolu_s1:code:4" })).toBeDefined();
    // The second line stands inside the template literal: it draws in the string colour, not plain.
    expect(JSON.stringify(await first.find({ key: "toolu_s1:code:2" }))).toContain(PAINT_COLORS.string);
    expect(JSON.stringify(await first.find({ key: "toolu_s1:code:4" }))).toContain(PAINT_COLORS.call);
});

test("a script's colours: a token that spans lines keeps its kind on each line, and a substitution is code again", () => {
    const kinds = (source: string) =>
        paintLines(source).map((line) => line.map((span) => `${span.kind}:${span.text}`).join("|"));
    const open = "$" + "{";

    expect(kinds(`const block = \`one\ntwo ${open}f(1)} three\nfour\`;\nreturn block;`)).toEqual([
        "storage:const|plain: block = |string:`one",
        `string:two |plain:${open}|call:f|plain:(|literal:1|plain:)}|string: three`,
        "string:four`|plain:;",
        "keyword:return|plain: block;",
    ]);
    expect(kinds("/* a\n b */ let x = 1; // end")).toEqual([
        "comment:/* a",
        "comment: b */|plain: |storage:let|plain: x = |literal:1|plain:; |comment:// end",
    ]);
    // A slash after a value divides; after an operator it starts a regex.
    expect(kinds("a / b / c")).toEqual(["plain:a / b / c"]);
    expect(kinds("x = /[/]\\d+/g.test(s)")).toEqual(["plain:x = |string:/[/]\\d+/g|plain:.|call:test|plain:(s)"]);
    // A word after a dot is a member, never a keyword.
    expect(kinds("p.catch(e).default")).toEqual(["plain:p.|call:catch|plain:(e).default"]);
});

test("a run of edits is one diff: a line shows once, and steps that do not fit each other stay apart", () => {
    const box = (n: number, done: boolean) => `- [${done ? "x" : " "}] AC${n}`;
    // Four edits tick lines 4 to 7 one after another; each hunk carries the three lines around its change.
    const fileWith = (ticked: number) =>
        Array.from({ length: 10 }, (_, n) => box(n + 1, n + 1 >= 4 && n + 1 < 4 + ticked));
    const step = (line: number, ticked: number) => {
        const from = line - 3;

        return [
            {
                oldStart: from,
                oldLines: 7,
                newStart: from,
                newLines: 7,
                lines: fileWith(ticked)
                    .slice(from - 1, from + 6)
                    .flatMap((text, at) => (from + at === line ? [`-${text}`, `+${box(line, true)}`] : [` ${text}`])),
            },
        ];
    };

    expect(mergeHunks([step(4, 0), step(5, 1), step(6, 2), step(7, 3)])).toEqual([
        {
            oldStart: 1,
            oldLines: 10,
            newStart: 1,
            newLines: 10,
            lines: [
                ...[1, 2, 3].map((n) => ` ${box(n, false)}`),
                ...[4, 5, 6, 7].map((n) => `-${box(n, false)}`),
                ...[4, 5, 6, 7].map((n) => `+${box(n, true)}`),
                ...[8, 9, 10].map((n) => ` ${box(n, false)}`),
            ],
        },
    ]);

    // A line one step adds and a later step removes is in neither file.
    const add = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" a", "+tmp"] }];
    const drop = [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [" a", "-tmp", "+kept", " b"] }];
    expect(mergeHunks([add, drop])).toEqual([
        { oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [" a", "+kept", " b"] },
    ]);

    // Changes far apart stay two hunks, numbered in the first file and in the last.
    const far = [{ oldStart: 41, oldLines: 1, newStart: 41, newLines: 1, lines: ["-old", "+next"] }];
    expect(mergeHunks([add, far])).toEqual([
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" a", "+tmp"] },
        { oldStart: 40, oldLines: 1, newStart: 41, newLines: 1, lines: ["-old", "+next"] },
    ]);

    // A step that does not fit the step before it (the file changed in between) gives no merged diff.
    const other = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-other", "+x"] }];
    expect(mergeHunks([add, other])).toBeUndefined();
});

test("a script of Agent calls draws no summary above each Agent row", async ($, on) => {
    engine(on, CODE_ON, []);
    sendScript(on, "agents");
    on("tool.call", async () => ({ result: "Backgrounded agent" }));

    for await (const _chunk of $.turn.step({ turnId: "t1", index: 0, model: "claude-test-model", messageCount: 1 })) {
        // The stage notes the REPL call as the stream passes.
    }

    const ids = [1, 2, 3, 4, 5].map((n) => `repl_a${n}`);

    for (const id of ids) {
        const e = { tool: "Agent", tool_use_id: id, description: id, prompt: "x" };
        await $.tool.call(e as unknown as Parameters<Engine["tool"]["call"]>[0]);
    }

    await settledScripts();
    const rows: string[] = [];

    for (const id of ids) {
        rows.push(await textOf(await mountRow($, id, "Agent", { description: id, prompt: "x" })));
    }

    expect(rows[0]).toContain("⏺ script agents");

    for (const text of rows.slice(1)) {
        expect(text).not.toContain("calls:");
        expect(text).not.toContain("⏺ script");
    }
});

test("a script's kept code is its start, with the whole line count when it was cut", () => {
    expect(keptCode("a\nb")).toEqual({ code: "a\nb" });
    const long = Array.from({ length: 600 }, (_, n) => `line ${n}`).join("\n");
    const kept = keptCode(long);
    expect(kept.code.split("\n")).toHaveLength(500);
    expect(kept.codeLineCount).toBe(600);
});

test("a call's own line names who or what it is for: the peer of a SendMessage, the skill of a Skill", () => {
    expect(callLabel("SendMessage", { to: "uds:/tmp/peer.sock", message: "hello" })).toBe("uds:/tmp/peer.sock");
    expect(callLabel("Skill", { skill: "review" })).toBe("review");
    expect(callLabel("TaskStop", { task_id: "b12" })).toBe("b12");
});

test("off, a script's rows draw as the engine does", async ($, on) => {
    engine(on, {}, []);
    sendScript(on, "off");
    await runThroughEngine($, on);

    expect(await textOf(await mountRow($, "repl_5", "Bash", { command: "date +%H:%M" }))).toBe(
        'Bash({"command":"date +%H:%M"})'
    );
});

test("the texts: summary, hint, error line and the shown input", () => {
    const code = settingsWith(CODE_ON).codemode;
    expect(
        shownInput({ file_path: "/work/app/src/a.ts", limit: 1, offset: 0 }, "Read", { cwd: "/work/app", code })
    ).toEqual({
        file_path: "src/a.ts",
    });
    expect(shownInput({ file_path: "/elsewhere/a.ts", limit: 40 }, "Read", { cwd: "/work/app", code })).toEqual({
        file_path: "/elsewhere/a.ts",
        limit: 40,
    });
    expect(
        shownInput({ file_path: "/work/app/a.ts", limit: 1 }, "Read", {
            cwd: "/work/app",
            code: { ...code, paths: "absolute", probes: "full" },
        })
    ).toEqual({ file_path: "/work/app/a.ts", limit: 1 });
    expect(errorLine("<error>Error: boom</error>")).toBe("Error: boom");
    expect(errorLine([{ type: "text", text: "TypeError: x is not a function\nstack" }])).toBe(
        "TypeError: x is not a function"
    );
    expect(hintText(3, [])).toContain("3 one-line Read probes");
    expect(summaryText({ total: 2, failed: 1, probes: 0, missing: 0, missingNames: [], byTool: { Bash: 2 } }, 4)).toBe(
        "2 calls: Bash 2 · 1 failed"
    );
    expect(
        summaryText(
            {
                total: 1,
                failed: 1,
                probes: 1,
                missing: 1,
                missingNames: ["/work/app/a/very/long/path/file.ts"],
                byTool: { Read: 1 },
            },
            4,
            (path) => path.replace("/work/app/", "")
        )
    ).toBe("1 call: Read 1 · 1 probes (1 missing: a/very/long/path/file.ts)");
});

test("rows of a group line the mod unfolded still fold; a row the person opened does not", async ($, on) => {
    engine(on, CODE_ON, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "ToolGroup",
        props: {
            calls: ["repl_5", "repl_6"].map((id) => ({
                tool_use_id: id,
                tool: "Bash",
                input: { command: "date +%H:%M" },
                isRunning: false,
                isErrored: false,
                isInterrupted: false,
            })),
            isActive: false,
            isExpanded: false,
        },
        requestId: "group-unfolded",
    });
    const input = { command: "date +%H:%M" };
    // The first row claims the summary.
    expect(await textOf(await mountRow($, "repl_4", "Bash", input))).toContain("script Read env");

    // Claude Code hands the group's isExpanded to its rows; the mod's own unfold must not open them.
    expect(await textOf(await mountRow($, "repl_6", "Bash", input, { isExpanded: true }))).toBe("");
    // A row whose group the mod did not unfold was opened by the person (ctrl+o) and draws.
    expect(await textOf(await mountRow($, "repl_7", "Bash", input, { isExpanded: true }))).toContain("Bash(");
});

function mountBashResult($: Engine, id: string) {
    return $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "ToolResult",
        props: { tool_use_id: id, tool: "Bash", output: { stdout: "12:00" }, isErrored: false, isExpanded: false },
        requestId: `result-${id}`,
    });
}

test("a shown row of a call that did not fail is one line: its result draws nothing", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never" } }, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    expect(await textOf(await mountBashResult($, "repl_4"))).toBe("");
});

test("results full draws a shown row's result under it", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never", results: "full" } }, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    expect(await textOf(await mountBashResult($, "repl_4"))).toBe("engine result");
});

test("a folded script hides its missed probes too; the summary names their paths", async ($, on) => {
    engine(on, CODE_ON, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on);
    const probe = { file_path: "/work/app/src/env.tsx", limit: 1 };
    const summary = await textOf(await mountRow($, "repl_1", "Read", probe, { isErrored: true }));
    expect(summary).toContain("missing");
    expect(
        await textOf(
            await mountRow($, "repl_2", "Read", { ...probe, file_path: "/work/app/src/cli.tsx" }, { isErrored: true })
        )
    ).toBe("");
});

test("a click on a script call's row opens its first lines; more lines shows the rest; a click closes it", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never", resultLines: 100 } }, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    const lines = ["\u001b[32mline 1\u001b[0m", ...Array.from({ length: 149 }, (_, n) => `line ${n + 2}`)];
    const output = { stdout: `${lines.join("\n")}\n`, stderr: "", interrupted: false };
    const row = await mountRow($, "repl_4", "Bash", { command: "date +%H:%M" }, { output });
    expect(await textOf(row)).toContain("▸ 150 lines");
    expect(await textOf(row)).not.toContain("line 2");

    await row.press({ key: "repl_4:result" });
    const opened = await textOf(row);
    expect(opened).toContain("line 1\nline 2");
    expect(opened).toContain("line 100");
    expect(opened).not.toContain("line 101");
    expect(opened).not.toContain("\u001b");
    expect(await row.find({ key: "repl_4:result:more-lines" })).toBeDefined();

    await row.press({ key: "repl_4:result:more-lines" });
    expect(await textOf(row)).toContain("line 150");
    await row.press({ key: "repl_4:result:fewer-lines" });
    expect(await textOf(row)).not.toContain("line 101");

    await row.press({ key: "repl_4:result" });
    expect(await textOf(row)).not.toContain("line 2");
});

test("an output Claude Code saved to a file opens whole from that file", async ($, on) => {
    const saved = "/home/test/.claude/projects/app/tool-results/out.txt";
    engine(on, { codemode: { enabled: true, fold: "never" } }, [], { [saved]: "head\nmiddle\ntail\n" });
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    const output = {
        stdout: "head",
        stderr: "",
        interrupted: false,
        persistedOutputPath: saved,
        persistedOutputSize: 40_000,
    };
    const row = await mountRow($, "repl_4", "Bash", { command: "date +%H:%M" }, { output });
    expect(await textOf(row)).toContain("▸ 39 KB");

    await row.press({ key: "repl_4:result" });
    expect(await textOf(row)).not.toContain("middle");
    await row.press({ key: "repl_4:result:whole-output" });
    expect(await textOf(row)).toContain("head\nmiddle\ntail");
});

const DONE = { stdout: "12:00", stderr: "", interrupted: false };

test("openResult off draws a script call's row with no button", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never", openResult: "off" } }, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    const row = await mountRow($, "repl_4", "Bash", { command: "date +%H:%M" }, { output: DONE });
    expect(await row.find({ key: "repl_4:result" })).toBeUndefined();
    expect(await textOf(row)).not.toContain("▸");
});

test("results full draws no button: the engine's result is already under the row", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never", results: "full" } }, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    const row = await mountRow($, "repl_4", "Bash", { command: "date +%H:%M" }, { output: DONE });
    expect(await row.find({ key: "repl_4:result" })).toBeUndefined();
});

test("a failed call and a call that printed nothing draw no button", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never" } }, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    const failed = await mountRow(
        $,
        "repl_5",
        "Bash",
        { command: "date +%H:%M" },
        { output: "Exit 1", isErrored: true }
    );
    expect(await failed.find({ key: "repl_5:result" })).toBeUndefined();
    const empty = { stdout: "", stderr: "", interrupted: false };
    const silent = await mountRow($, "repl_6", "Bash", { command: "date +%H:%M" }, { output: empty });
    expect(await silent.find({ key: "repl_6:result" })).toBeUndefined();
    expect(await textOf(silent)).toContain("· no output");
});

test("plainText drops colour and cursor escapes and keeps a line's last form after a carriage return", () => {
    expect(plainText("\u001b[1;31mred\u001b[0m\n50%\r100%\r\n\u001b]8;;https://x\u0007link\u001b]8;;\u0007\n\n")).toBe(
        "red\n100%\nlink"
    );
});

test("an open show list's line opens its call's result; a run of one call opens the last one", async ($, on) => {
    engine(on, CODE_ON, []);
    mock.clock(on);
    sendScript(on, "Read env");
    await runThroughEngine($, on);
    const probe = { file_path: "/work/app/src/env.tsx", limit: 1 };
    const first = await mountRow($, "repl_1", "Read", probe, { isErrored: true });
    await first.press({ key: "toolu_s1:show" });
    expect(await textOf(first)).toContain("×4 ▸ 1 line");
    expect(await first.find({ key: "repl_1:line-result" })).toBeUndefined();

    await first.press({ key: "repl_7:line-result" });
    expect(await textOf(first)).toContain("12:00");
    await first.press({ key: "repl_7:line-result" });
    expect(await textOf(first)).not.toContain("12:00");
});

test("a row of a script the mod holds reads the script's revision from session state, not its facts", async ($, on) => {
    engine(on, { codemode: { enabled: true, fold: "never" } }, []);
    mock.clock(on);
    const keys: string[] = [];
    on("state.get", { plugin: "genesis-tools-mods" }, async (_$, e, next) => {
        keys.push((e as { key: string }).key);

        return next(e);
    });
    sendScript(on, "Read env");
    await runThroughEngine($, on, new Set());
    // The script's first drawn row takes the lead, which reads and writes the leads; a later row reads none of it.
    await mountRow($, "repl_4", "Bash", { command: "date +%H:%M" });
    keys.length = 0;
    const row = await mountRow($, "repl_5", "Bash", { command: "date +%H:%M" });
    expect(await textOf(row)).toContain("Bash(date +%H:%M)");
    expect(keys).toContain("codeRev");
    expect(keys).not.toContain("codeScript");
    expect(keys).not.toContain("codeCall");
    expect(keys).not.toContain("leadRows");
});
