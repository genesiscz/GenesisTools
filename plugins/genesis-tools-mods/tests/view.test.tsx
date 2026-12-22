import type { On } from "claude-code";
import { type Engine, expect, mock, test } from "claude-code/testing";
import {
    CONTEXT_PANE,
    forgetLedger,
    injectedRows,
    isInjected,
    noteAppended,
    THINK_PREFIX,
    THINKING_HEAD_LINES,
} from "../hooks/context-ledger";
import { forgetGenesisProbe } from "../hooks/genesis";
import { MODS_DEFAULTS, modsSettings } from "../hooks/settings";
import { forgetSettings } from "../hooks/shared";
import {
    drawsMessage,
    isOn,
    MESSAGE_HEAD_LINES,
    sendParts,
    setArgv,
    VIEW_PANE,
    VIEW_SECTIONS,
    valueAt,
} from "../hooks/view";

// Run with `claude plugin test plugins/genesis-tools-mods`; the repo's bun runner skips this folder.

const HOOKS = "/home/test/.genesis-tools/agents/hooks.json";

/** The engine below the plugin: a hooks file the `config set` command rewrites, and the commands it ran. */
function engine(on: On, mods: Record<string, unknown>): { runs: string[]; mods: () => Record<string, unknown> } {
    forgetSettings();
    forgetGenesisProbe();
    mock.store(on);
    mock.env(on, { HOME: "/home/test" });
    let held: Record<string, unknown> = structuredClone(mods);
    const runs: string[] = [];
    on("fs.read", async (_$, e) => {
        if (e.path === HOOKS) {
            return { value: JSON.stringify({ mods: held }) };
        }

        throw new Error(`no file ${e.path}`);
    });
    on("fs.list", async () => ({ value: [] }));
    on("fs.exists", async () => ({ value: false }));
    on("session.id", async () => ({ value: "sess-view" }));
    on("session.cwd", async () => ({ value: "/repo" }));
    on("ui.panes", async () => ({ value: [] }));
    on("process.run", async (_$, e) => {
        const argv = e.argv.join(" ");
        runs.push(argv);
        const answer = (stdout: string, exitCode = 0) => ({
            value: { exitCode, stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false },
        });

        if (argv === "tools genesis-tools probe --json") {
            return answer(JSON.stringify({ router: {}, links: {} }));
        }

        const set = argv.match(/^tools agents hooks config set mods\.(\w+)\.(\w+) (\S+) --write$/);

        if (set) {
            const [, feature = "", field = "", value = ""] = set;
            const stored = held[feature];
            const part = typeof stored === "object" && stored !== null ? stored : {};
            const typed = value === "true" ? true : value === "false" ? false : value;
            held = { ...held, [feature]: { ...part, [field]: typed } };

            return answer("");
        }

        return answer("", 1);
    });

    return { runs, mods: () => held };
}

const PANE_PROPS = {
    title: "View",
    isFocused: true,
    bodyColumns: 100,
    placement: "inline" as const,
    scroll: { offset: 0, bodyRows: 80 },
    view: {},
};

test("view settings: the chip ships on, groups folded and the head of a message; a bad value keeps the default", () => {
    expect(MODS_DEFAULTS.view).toEqual({
        enabled: true,
        groups: "fold",
        messages: "head",
        injected: true,
        thinking: "head",
        sendRow: "label",
    });
    expect(modsSettings(JSON.stringify({ mods: { view: { groups: "unfold", messages: "full" } } })).view).toEqual({
        ...MODS_DEFAULTS.view,
        groups: "unfold",
        messages: "full",
    });
    expect(modsSettings(JSON.stringify({ mods: { view: { enabled: 1, groups: "open", messages: 3 } } })).view).toEqual(
        MODS_DEFAULTS.view
    );
});

test("view switches: each key exists in the settings, its on and off differ, and a third value counts as on", () => {
    const settings = modsSettings(JSON.stringify({ mods: { view: { messages: "full" } } }));

    for (const entry of VIEW_SECTIONS.flatMap((section) => section.switches)) {
        expect(valueAt(settings, entry.key)).not.toBe("");
        expect(entry.on).not.toBe(entry.off);
    }

    const messages = VIEW_SECTIONS.flatMap((section) => section.switches).find(
        (entry) => entry.key === "view.messages"
    );
    expect(messages && isOn(settings, messages)).toBe(true);
    expect(setArgv("view.groups", "unfold")).toEqual([
        "tools",
        "agents",
        "hooks",
        "config",
        "set",
        "mods.view.groups",
        "unfold",
        "--write",
    ]);
});

test("the View sidebar: a press writes the switch with the CLI, and the row reads the new value", async ($, on) => {
    const { runs, mods } = engine(on, {});
    const ui = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "Pane",
        requestId: VIEW_PANE,
        props: PANE_PROPS,
    });
    const groups = "view:view.groups";

    expect((await ui.find({ key: groups }))?.text).toContain("[ ] Unfold grouped calls");
    expect(await ui.find({ text: "fold ⏺" })).toBeDefined();
    expect(await ui.find({ text: "⏺ the model read it · ◦ only you see it (the mods drew it)" })).toBeDefined();

    await ui.press({ key: groups });

    expect(runs).toContain("tools agents hooks config set mods.view.groups unfold --write");
    expect(mods().view).toEqual({ groups: "unfold" });
    let text = "";

    for (let tries = 0; tries < 50 && !text.includes("[x]"); tries += 1) {
        text = (await ui.find({ key: groups }))?.text ?? "";
    }

    expect(text).toContain("[x] Unfold grouped calls");

    // A script switch is dim while the code-mode mod is off, and still writes its key.
    await ui.press({ key: "view:codemode.code" });
    expect(runs).toContain("tools agents hooks config set mods.codemode.code button --write");
    await ui.unmount();
});

test("a message another agent sent draws its first lines; ctrl+o and a typed prompt keep the engine's row", async ($, on) => {
    engine(on, {});
    on("ui.render", { component: "UserMessage" }, async ($, e) => {
        const { Text } = $.ui.resolve(e);

        return <Text>{`engine row ${e.props.from?.name ?? e.props.origin.kind}`}</Text>;
    });
    const text = Array.from({ length: MESSAGE_HEAD_LINES + 5 }, (_, n) => `line ${n + 1}`).join("\n");
    const props = {
        text,
        origin: { kind: "peer-send-message" as const },
        isExpanded: false,
        from: { name: "reviewer" },
    };
    const mount = (over: Record<string, unknown>) =>
        $.ui.mount({
            plugin: "genesis-tools-mods",
            surface: "terminal",
            component: "UserMessage",
            requestId: "msg-1",
            props: { ...props, ...over },
        });

    const row = await mount({});
    expect(await row.find({ text: "⏺ from reviewer" })).toBeDefined();
    expect(await row.find({ text: "5 more lines" })).toBeDefined();
    expect(await row.find({ text: `line ${MESSAGE_HEAD_LINES + 1}` })).toBeUndefined();
    expect(await row.find({ text: "engine row reviewer" })).toBeUndefined();
    await row.unmount();

    // A press on `5 more lines` opens the message in place; `fewer lines` folds it back.
    const pressed = await mount({});
    await pressed.press({ key: "msg-1:more-lines" });
    await pressed.unmount();
    const opened = await mount({});
    expect(await opened.find({ text: "fewer lines" })).toBeDefined();
    expect(await opened.find({ text: "5 more lines" })).toBeUndefined();
    expect(await opened.find({ text: `line ${MESSAGE_HEAD_LINES + 5}` })).toBeDefined();
    // Another message with the same text opens apart: the state is the row's, not the text's.
    const twin = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "UserMessage",
        requestId: "msg-2",
        props,
    });
    expect(await twin.find({ text: "5 more lines" })).toBeDefined();
    await twin.unmount();
    await opened.press({ key: "msg-1:fewer-lines" });
    await opened.unmount();
    const folded = await mount({});
    expect(await folded.find({ text: "5 more lines" })).toBeDefined();
    await folded.unmount();

    const expanded = await mount({ isExpanded: true });
    expect(await expanded.find({ text: "engine row reviewer" })).toBeDefined();
    await expanded.unmount();

    expect(drawsMessage({ ...props, from: undefined, origin: { kind: "composer" } }, "head")).toBe(false);
    expect(drawsMessage(props, "line")).toBe(false);
    expect(drawsMessage(props, "full")).toBe(true);
});

/** One group line of one Read, drawn with `mods.view.groups` set to `groups`; the `isExpanded` the engine got. */
async function groupDrawn($: Engine, on: On, groups: string): Promise<boolean | undefined> {
    let seen: boolean | undefined;
    engine(on, { view: { groups } });
    on("ui.render", { component: "ToolGroup" }, async ($, e) => {
        seen = e.props.isExpanded;
        const { Text } = $.ui.resolve(e);

        return <Text>read 1 file</Text>;
    });
    const ui = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "ToolGroup",
        requestId: `group-${groups}`,
        props: {
            calls: [
                {
                    tool_use_id: "toolu_r1",
                    tool: "Read",
                    input: { file_path: "/repo/a.ts" },
                    isRunning: false,
                    isErrored: false,
                    isInterrupted: false,
                },
            ],
            isActive: false,
            isExpanded: false,
        },
    });
    await ui.unmount();

    return seen;
}

test("mods.view.groups unfold hands the engine an unfolded group", async ($, on) => {
    expect(await groupDrawn($, on, "unfold")).toBe(true);
});

test("mods.view.groups fold leaves the engine's group line", async ($, on) => {
    expect(await groupDrawn($, on, "fold")).toBe(false);
});

test("the band's first row ends with the 🔧 chip while mods.view.enabled is on", async ($, on) => {
    engine(on, {});
    on("session.messages", async () => ({ value: [] }));
    on("agent.list", async () => ({ value: [] }));
    on("ui.status", async () => ({ value: undefined }));
    on("ui.render", { component: "AbovePrompt" }, async ($, e) => {
        const { Text } = $.ui.resolve(e);

        return <Text>engine band</Text>;
    });
    const ui = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "AbovePrompt",
        props: {
            hasSurvey: false,
            isCollapsed: false,
            isWorking: false,
            maxRows: 10,
            bodyColumns: 120,
            scroll: { offset: 0, bodyRows: 10 },
            view: {},
        },
        requestId: "band",
    });
    let chip = await ui.find({ key: "view-chip" });

    for (let tries = 0; tries < 50 && !chip; tries += 1) {
        await ui.redraw();
        chip = await ui.find({ key: "view-chip" });
    }

    expect(chip?.text).toBe("🔧");
    await ui.unmount();
});

const REMINDER = {
    door: "attachment" as const,
    uuid: "row-reminder",
    message: {
        type: "attachment" as const,
        name: "todo_reminder",
        role: "user" as const,
        isMeta: true as const,
        content: [{ type: "text", text: "Remember the todo list.\nSecond line." }],
    },
};
const THOUGHT = {
    door: "response" as const,
    uuid: "row-think",
    message: {
        type: "assistant" as const,
        content: [
            {
                type: "thinking",
                thinking: Array.from({ length: THINKING_HEAD_LINES + 2 }, (_, n) => `thought ${n + 1}`).join("\n"),
            },
            { type: "text", text: "the reply" },
        ],
    },
};

test("the context ledger keeps what the engine injected, and a main-loop thinking block gets a row id", () => {
    forgetLedger();
    const view = MODS_DEFAULTS.view;

    expect(isInjected(REMINDER)).toBe(true);
    expect(isInjected({ ...THOUGHT, door: "response" })).toBe(false);
    expect(
        isInjected({
            door: "hook-context",
            uuid: "h",
            message: { type: "user" as const, role: "user" as const, content: [] },
        })
    ).toBe(true);
    // A row no request carries (no role) never reached the model, and an empty one is not listed.
    expect(isInjected({ ...REMINDER, message: { ...REMINDER.message, role: undefined } })).toBe(false);
    noteAppended({ ...REMINDER, uuid: "row-empty", message: { ...REMINDER.message, content: [] } }, view);
    expect(injectedRows()).toHaveLength(0);
    expect(noteAppended(REMINDER, view, 1_000)).toBeUndefined();
    expect(injectedRows()).toEqual([
        {
            uuid: "row-reminder",
            at: 1_000,
            door: "attachment",
            name: "todo_reminder",
            chars: "Remember the todo list.\nSecond line.".length,
            text: "Remember the todo list.\nSecond line.",
        },
    ]);
    expect(noteAppended(THOUGHT, view)).toBe(`${THINK_PREFIX}row-think`);
    // Hidden thinking and a subagent's thinking get no row; injected off notes nothing.
    expect(noteAppended(THOUGHT, { ...view, thinking: "hidden" })).toBeUndefined();
    expect(noteAppended({ ...THOUGHT, agentId: "agent-1" }, view)).toBeUndefined();
    noteAppended({ ...REMINDER, uuid: "row-2" }, { ...view, injected: false });
    // A subagent's rows are not noted: they would push the main loop's out of the ledger, which shows only those.
    noteAppended({ ...REMINDER, uuid: "row-sub", agentId: "agent-1" }, view);
    expect(injectedRows()).toHaveLength(1);
});

/** The engine's bottom for a stored row and a placed row; the ids the plugin placed. */
function storeRows(on: On): string[] {
    const placed: string[] = [];
    on("session.append", ($, e, next) => next(e));
    on("ui.place", async (_$, e) => {
        placed.push(e.id);

        return { value: { isPlaced: true as const, requestId: `placed-${e.id}` } };
    });

    return placed;
}

test("through the engine, an injected row reaches the Context sidebar, which opens it to the text the model read", async ($, on) => {
    engine(on, {});
    storeRows(on);
    await $.session.append({ ...REMINDER, origin: { kind: "model", model: "m" } });
    const ui = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "Pane",
        requestId: CONTEXT_PANE,
        props: { ...PANE_PROPS, title: "Context" },
    });

    expect(await ui.find({ text: "todo_reminder ×1 · ~9" })).toBeDefined();
    expect(await ui.find({ text: "Remember the todo list." })).toBeUndefined();
    await ui.press({ key: "ctx:row-reminder" });
    let opened = await ui.find({ text: "Remember the todo list." });

    for (let tries = 0; tries < 50 && !opened; tries += 1) {
        await ui.redraw();
        opened = await ui.find({ text: "Remember the todo list." });
    }

    expect(opened).toBeDefined();
    await ui.unmount();
});

test("an opened Context entry that is cut says so and copies the text the ledger kept", async ($, on) => {
    engine(on, {});
    storeRows(on);
    const text = Array.from({ length: 20 }, (_, n) => `reminder line ${n + 1}`).join("\n");
    await $.session.append({
        ...REMINDER,
        uuid: "row-long",
        message: { ...REMINDER.message, content: [{ type: "text", text }] },
        origin: { kind: "model", model: "m" },
    });
    const ui = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "Pane",
        requestId: CONTEXT_PANE,
        props: { ...PANE_PROPS, title: "Context" },
    });

    await ui.press({ key: "ctx:row-long" });
    let cut = await ui.find({ text: "cut · 12 of 20 lines" });

    for (let tries = 0; tries < 50 && !cut; tries += 1) {
        await ui.redraw();
        cut = await ui.find({ text: "cut · 12 of 20 lines" });
    }

    expect(cut).toBeDefined();
    expect(await ui.find({ key: "ctx:row-long:copy" })).toBeDefined();
    expect(await ui.find({ text: "reminder line 13" })).toBeUndefined();
    await ui.unmount();
});

test("through the engine, a thinking block is placed after its row and draws its first lines", async ($, on) => {
    engine(on, {});
    const placed = storeRows(on);
    on("ui.render", { component: "Placed" }, async ($, e) => {
        const { Text } = $.ui.resolve(e);

        return <Text>{`engine placed ${e.props.id}`}</Text>;
    });
    await $.session.append({ ...THOUGHT, origin: { kind: "model", model: "m" } });

    for (let tries = 0; tries < 50 && placed.length === 0; tries += 1) {
        await Promise.resolve();
    }

    expect(placed).toEqual([`${THINK_PREFIX}row-think`]);
    const mount = (rowId: string) =>
        $.ui.mount({
            plugin: "genesis-tools-mods",
            surface: "terminal",
            component: "Placed",
            requestId: `placed-${rowId}`,
            props: { id: rowId, plugin: "genesis-tools-mods" },
        });

    const row = await mount(`${THINK_PREFIX}row-think`);
    expect(await row.find({ text: "✻ Thinking" })).toBeDefined();
    expect(await row.find({ text: "2 more lines" })).toBeDefined();
    await row.press({ key: `${THINK_PREFIX}row-think:more-lines` });
    await row.unmount();

    // The press opened it: the next draw shows every line and a `fewer lines` button.
    const open = await mount(`${THINK_PREFIX}row-think`);
    expect(await open.find({ text: "fewer lines" })).toBeDefined();
    expect(await open.find({ text: "2 more lines" })).toBeUndefined();
    await open.unmount();

    // A row whose text this process never kept (placed before a reload) draws the engine's.
    const gone = await mount(`${THINK_PREFIX}after-a-reload`);
    expect(await gone.find({ text: `engine placed ${THINK_PREFIX}after-a-reload` })).toBeDefined();
    await gone.unmount();
});

test("a SendMessage the model sends draws its recipient and first line; engine keeps Claude Code's row", async ($, on) => {
    expect(sendParts({ to: "reviewer", message: "\n  please check a.ts\nmore" })).toEqual({
        to: "reviewer",
        first: "please check a.ts",
    });
    const draw = async (sendRow: string) => {
        engine(on, { view: { sendRow } });
        on("ui.render", { component: "ToolUse" }, async ($, e) => {
            const { Text } = $.ui.resolve(e);

            return <Text>{`engine ${e.props.tool}`}</Text>;
        });
        const ui = await $.ui.mount({
            plugin: "genesis-tools-mods",
            surface: "terminal",
            component: "ToolUse",
            requestId: `toolu_send_${sendRow}`,
            props: {
                tool_use_id: `toolu_send_${sendRow}`,
                tool: "SendMessage",
                input: { to: "reviewer", message: "please check a.ts" },
                isRunning: false,
                isErrored: false,
                isInterrupted: false,
            },
        });
        const found = {
            own: await ui.find({ text: "SendMessage(reviewer)" }),
            first: await ui.find({ text: "  ⎿  please check a.ts" }),
            engine: await ui.find({ text: "engine SendMessage" }),
        };
        await ui.unmount();

        return found;
    };

    const own = await draw("label");
    expect(own.own).toBeDefined();
    expect(own.first).toBeDefined();
    expect(own.engine).toBeUndefined();
});

test("mods.view.sendRow engine keeps Claude Code's SendMessage row", async ($, on) => {
    engine(on, { view: { sendRow: "engine" } });
    on("ui.render", { component: "ToolUse" }, async ($, e) => {
        const { Text } = $.ui.resolve(e);

        return <Text>{`engine ${e.props.tool}`}</Text>;
    });
    const ui = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "ToolUse",
        requestId: "toolu_send_engine",
        props: {
            tool_use_id: "toolu_send_engine",
            tool: "SendMessage",
            input: { to: "reviewer", message: "please check a.ts" },
            isRunning: false,
            isErrored: false,
            isInterrupted: false,
        },
    });
    expect(await ui.find({ text: "engine SendMessage" })).toBeDefined();
    await ui.unmount();
});
test("an opened Context entry with a word wider than the pane says so and offers the copy", async ($, on) => {
    engine(on, {});
    storeRows(on);
    await $.session.append({
        ...REMINDER,
        uuid: "row-word",
        message: { ...REMINDER.message, content: [{ type: "text", text: "x".repeat(400) }] },
        origin: { kind: "model", model: "m" },
    });
    const ui = await $.ui.mount({
        plugin: "genesis-tools-mods",
        surface: "terminal",
        component: "Pane",
        requestId: CONTEXT_PANE,
        props: { ...PANE_PROPS, title: "Context" },
    });

    await ui.press({ key: "ctx:row-word" });
    let cut = await ui.find({ text: "cut · long words are shortened" });

    for (let tries = 0; tries < 50 && !cut; tries += 1) {
        await ui.redraw();
        cut = await ui.find({ text: "cut · long words are shortened" });
    }

    expect(cut).toBeDefined();
    expect(await ui.find({ key: "ctx:row-word:copy" })).toBeDefined();
    await ui.unmount();
});

test("a thinking block stored before any settings read obeys the saved `hidden`", async ($, on) => {
    engine(on, { view: { thinking: "hidden" } });
    const placed = storeRows(on);
    // The first call of the session: the mod holds no settings yet, as right after a reload.
    await $.session.append({ ...THOUGHT, origin: { kind: "model", model: "m" } });

    expect(placed).toEqual([]);
});
