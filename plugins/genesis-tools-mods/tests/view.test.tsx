import type { On } from "claude-code";
import { type Engine, expect, mock, test } from "claude-code/testing";
import { forgetGenesisProbe } from "../hooks/genesis";
import { MODS_DEFAULTS, modsSettings } from "../hooks/settings";
import { forgetSettings } from "../hooks/shared";
import { drawsMessage, isOn, MESSAGE_HEAD_LINES, setArgv, VIEW_PANE, VIEW_SECTIONS, valueAt } from "../hooks/view";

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
    expect(MODS_DEFAULTS.view).toEqual({ enabled: true, groups: "fold", messages: "head" });
    expect(modsSettings(JSON.stringify({ mods: { view: { groups: "unfold", messages: "full" } } })).view).toEqual({
        enabled: true,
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
    expect(await row.find({ text: "… 5 more lines (ctrl+o shows all)" })).toBeDefined();
    expect(await row.find({ text: "engine row reviewer" })).toBeUndefined();
    await row.unmount();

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
