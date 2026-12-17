// The 🔧 View control: a chip at the right end of the band's first row (the top right of what the mods draw) and the
// View sidebar it opens (`/mod-view`). Each row switches one thing the mods can show or hide in the transcript and
// writes its `mods.*` key through `tools agents hooks config set … --write`, so it holds in every session. Each row
// also says whether the model read what the row shows (⏺) or only you see it (◦). What Claude Code hides with no way for
// a mod to draw it is listed under the switches.
import type { ElementTable, RenderElement, RenderPropsOf } from "claude-code";
import { moreLinesButton, type RowFold } from "./context-ledger";
import { genesisProbe } from "./genesis";
import { type Feature, forgetSettings, type Host, isRecord, logMod, type ModsSettings, settingsOf } from "./shared";
import { dimNote, headerRow, type Kit, listRow, pressed, sectionTitle, sidebarFrame, wrapWords } from "./sidebar";

export const VIEW_PANE = "mods-view";
/** The chip's text; an emoji takes two columns. */
const CHIP = "🔧";
const CHIP_WIDTH = 2;
/** How many lines `mods.view.messages` `head` draws of a message. */
export const MESSAGE_HEAD_LINES = 20;

/** Who read what a switch shows: the model (it was in the context), or only the person (the mods drew it). */
type Reader = "model" | "you";

/** One switch of the sidebar: a `mods.<feature>.<field>` key and the two values its on and off write. */
export interface ViewSwitch {
    /** The key under `mods.`, as `config set` takes it after `mods.`. */
    key: string;
    label: string;
    /** The status bar's line for the focused switch. */
    detail: string;
    on: string;
    off: string;
    /** Who read what the switch shows, for the ⏺ or ◦ at the row's end. */
    reader: Reader;
    /** A key that must be `true` for this switch to change anything (`codemode.enabled`); the row is dim while it is not. */
    needs?: string;
}

export interface ViewSection {
    title: string;
    switches: readonly ViewSwitch[];
}

/** Every switch, by section. A value other than `off` counts as on, so a third value set with the CLI stays on. */
export const VIEW_SECTIONS: readonly ViewSection[] = [
    {
        title: "Code-mode scripts",
        switches: [
            {
                key: "codemode.enabled",
                label: "Script rows: header, code, folded calls",
                detail: "mods.codemode.enabled: a REPL script's calls tied to it, its header and code, long scripts folded.",
                on: "true",
                off: "false",
                reader: "you",
            },
            {
                key: "codemode.code",
                label: "Script code under its header",
                detail: "mods.codemode.code open, or button (hidden until pressed). The code is the model's own output.",
                on: "open",
                off: "button",
                reader: "model",
                needs: "codemode.enabled",
            },
            {
                key: "codemode.rows",
                label: "Calls Claude Code draws as nothing (SendMessage, Skill, TaskStop)",
                detail: "mods.codemode.rows label draws them as Tool(<what>); engine leaves Claude Code's empty row.",
                on: "label",
                off: "engine",
                reader: "you",
                needs: "codemode.enabled",
            },
            {
                key: "codemode.results",
                label: "Results of a script's calls",
                detail: "mods.codemode.results full. A script's call results stay in the script unless it returns them.",
                on: "full",
                off: "line",
                reader: "you",
                needs: "codemode.enabled",
            },
            {
                key: "codemode.openResult",
                label: "A click on a script's call opens its result",
                detail: "mods.codemode.openResult click: the first resultLines lines under the row, more lines for the rest.",
                on: "click",
                off: "off",
                reader: "you",
                needs: "codemode.enabled",
            },
            {
                key: "codemode.probes",
                label: "File checks as Claude Code draws them",
                detail: "mods.codemode.probes full; line draws a one-line Read as Read(<path>) exists? ✓.",
                on: "full",
                off: "line",
                reader: "you",
                needs: "codemode.enabled",
            },
            {
                key: "codemode.fold",
                label: "Fold a long script into one summary row",
                detail: "mods.codemode.fold auto folds a script of foldAt calls or more; never draws every call.",
                on: "auto",
                off: "never",
                reader: "you",
                needs: "codemode.enabled",
            },
            {
                key: "codemode.mark",
                label: "Context marks: ⏺ the model read it, ◦ stayed in a script",
                detail: "mods.codemode.mark dot draws a script's calls with ◦, because their output never reached the model.",
                on: "dot",
                off: "none",
                reader: "you",
                needs: "codemode.enabled",
            },
        ],
    },
    {
        title: "Tool rows",
        switches: [
            {
                key: "view.groups",
                label: "Unfold grouped calls (Read 3 files) into rows",
                detail: "mods.view.groups unfold: each call of a group line draws as its row with its result, as ctrl+o does.",
                on: "unfold",
                off: "fold",
                reader: "model",
            },
            {
                key: "diff.fullDiff",
                label: "Whole diff of a shell call whose hook message was cut",
                detail: "mods.diff.fullDiff: the model read only the cut hook message; the whole diff is drawn for you.",
                on: "true",
                off: "false",
                reader: "you",
            },
            {
                key: "diff.filesOnly",
                label: "Diff blocks start as file names only",
                detail: "mods.diff.filesOnly: every diff block starts folded to its file names.",
                on: "true",
                off: "false",
                reader: "you",
            },
            {
                key: "diff.collapseGitSync",
                label: "Fold the diff git pull or rebase brought",
                detail: "mods.diff.collapseGitSync: other people's work arriving starts behind one button.",
                on: "true",
                off: "false",
                reader: "you",
            },
            {
                key: "askRow.enabled",
                label: "[ask] beside a finished tool row",
                detail: "mods.askRow.enabled: [ask] quotes the row into the prompt.",
                on: "true",
                off: "false",
                reader: "you",
            },
            {
                key: "toolTime.enabled",
                label: "The time each tool call started",
                detail: "mods.toolTime.enabled: 14:03:27 (5m ago) under [ask], or in its place.",
                on: "true",
                off: "false",
                reader: "you",
            },
            {
                key: "agentModel.enabled",
                label: "A subagent's model on its rows",
                detail: "mods.agentModel.enabled: the model in front of the subagent's description.",
                on: "true",
                off: "false",
                reader: "you",
            },
        ],
    },
    {
        title: "Messages and context",
        switches: [
            {
                key: "view.messages",
                label: "Messages from agents, teammates and sessions",
                detail: `mods.view.messages head draws the first ${MESSAGE_HEAD_LINES} lines (full: all) of a message Claude Code shows as one line.`,
                on: "head",
                off: "line",
                reader: "model",
            },
            {
                key: "view.sendRow",
                label: "A SendMessage the model sends: recipient and first line",
                detail: "mods.view.sendRow label draws SendMessage(<to>) and the message's first line; engine keeps Claude Code's row.",
                on: "label",
                off: "engine",
                reader: "model",
            },
            {
                key: "view.thinking",
                label: "The model's thinking under its reply",
                detail: "mods.view.thinking head draws its first 6 lines as a row of the mod's own (full: all); Claude Code shows it only in ctrl+o. A reply that came while it was hidden keeps no row: a switch shows the thinking of later replies.",
                on: "head",
                off: "hidden",
                reader: "model",
            },
            {
                key: "view.injected",
                label: "Reminders, attachments and hook context: chip and Context sidebar",
                detail: "mods.view.injected: every row the engine stored for the model with no row on screen, in /mod-context.",
                on: "true",
                off: "false",
                reader: "model",
            },
            {
                key: "hooks.tokens",
                label: "What hooks inject: band chip and Hooks sidebar",
                detail: "mods.hooks.tokens: Claude Code draws no row for hook output and reminders the model reads.",
                on: "true",
                off: "false",
                reader: "model",
            },
        ],
    },
];

/** What Claude Code hides that no mod can draw, each with the engine's reason. */
export const HIDDEN_FOR_GOOD: readonly string[] = [
    "The text behind a reply summary: AssistantMessage carries the summary alone.",
    "A subagent's own rows: open it from the tasks list (or /mod-agents).",
    "Deferred tool schemas: tool.describe pins a tool, it draws nothing.",
];

/** The current value of `mods.<key>` as text; empty for a key the settings do not hold. */
export function valueAt(settings: ModsSettings, key: string): string {
    const [feature = "", field = ""] = key.split(".");
    const part: unknown = Reflect.get(settings, feature);

    return isRecord(part) && field in part ? String(part[field]) : "";
}

export function isOn(settings: ModsSettings, entry: ViewSwitch): boolean {
    return valueAt(settings, entry.key) !== entry.off;
}

/** The command that writes one switch, as the person would type it. */
export function setArgv(key: string, value: string): string[] {
    return ["tools", "agents", "hooks", "config", "set", `mods.${key}`, value, "--write"];
}

/** Writes the switch's other value with the CLI, then reads the settings again and redraws every row. */
export async function flipSwitch(host: Host, entry: ViewSwitch): Promise<boolean> {
    const press = `view:${entry.key}`;
    const settings = await settingsOf(host);
    const value = isOn(settings, entry) ? entry.off : entry.on;
    const argv = setArgv(entry.key, value);

    if (!(await genesisProbe(host)).tools) {
        await pressed(host, press, `Needs the tools CLI: ${argv.join(" ")}`, "error");
        return false;
    }

    await pressed(host, press, `Setting mods.${entry.key} ${value}…`, "busy");
    const done = await host.run(argv, { timeoutMs: 20_000 }).catch((error: unknown) => ({
        exitCode: -1,
        stdout: "",
        stderr: String(error),
    }));
    void logMod(host, "view", { event: "set", key: entry.key, value, exitCode: done.exitCode });

    if (done.exitCode !== 0) {
        const why = (done.stderr || done.stdout).trim().split("\n").at(-1) ?? "";
        await pressed(host, press, `Not set: ${why || `exit ${done.exitCode}`}`, "error");
        return false;
    }

    forgetSettings();
    await settingsOf(host);
    await pressed(host, press, `mods.${entry.key} is ${value}.`);
    host.redraw("view");

    return true;
}

export const view: Feature = {
    panelOnly: true,
    sidebars: [{ id: VIEW_PANE, title: "View", draw: viewPane }],
    commands: [
        {
            name: "mod-view",
            description:
                "The View sidebar: switch what the transcript shows (script rows, grouped calls, agent messages, diffs) and see what reached the model",
            async run(host) {
                await host.togglePane(VIEW_PANE, "View", "command");

                return {};
            },
        },
    ],
};

/** The band chip, 🔧, with the columns it takes; null while `mods.view.enabled` is off. */
export async function viewChip(
    host: Host,
    ui: ElementTable
): Promise<{ element: RenderElement; width: number } | null> {
    if (!(await settingsOf(host)).view.enabled) {
        return null;
    }

    const { Button, Text } = ui;

    return {
        element: (
            <Button key="view-chip" plain onPress={() => void host.togglePane(VIEW_PANE, "View")}>
                <Text>{CHIP}</Text>
            </Button>
        ),
        width: CHIP_WIDTH,
    };
}

/** The View sidebar: how many things are shown, the legend, one row per switch, then what no mod can draw. */
async function viewPane(host: Host, kit: Kit): Promise<RenderElement> {
    const { Box, Text } = kit.ui;
    const settings = await settingsOf(host);
    const all = VIEW_SECTIONS.flatMap((section) => section.switches);
    const shown = all.filter((entry) => isOn(settings, entry)).length;
    const width = Math.max(10, kit.columns - 2);

    const row = (entry: ViewSwitch): RenderElement => {
        const on = isOn(settings, entry);
        const idle = entry.needs !== undefined && valueAt(settings, entry.needs) !== "true";
        const value = valueAt(settings, entry.key);

        return listRow(
            kit,
            {
                key: `view:${entry.key}`,
                label: `${on ? "[x]" : "[ ]"} ${entry.label}`,
                isDim: idle,
                hint: idle ? `${entry.detail} Needs mods.${entry.needs} on.` : entry.detail,
                onPress: () => void flipSwitch(host, entry),
            },
            <Text dimColor wrap="truncate-end">
                {`${value} ${entry.reader === "model" ? "⏺" : "◦"}`}
            </Text>
        );
    };

    const body = (
        <Box flexDirection="column">
            {headerRow(kit, <Text bold>{`${CHIP} View · ${shown} of ${all.length} on`}</Text>)}
            {dimNote(kit, "⏺ the model read it · ◦ only you see it (the mods drew it)", "view-legend")}
            {VIEW_SECTIONS.map((section) => (
                <Box key={`view-section:${section.title}`} flexDirection="column" marginTop={1}>
                    {sectionTitle(kit, section.title)}
                    {section.switches.map(row)}
                </Box>
            ))}
            <Box key="view-hidden" flexDirection="column" marginTop={1}>
                {sectionTitle(kit, "Hidden by Claude Code", "no mod can draw it")}
                {HIDDEN_FOR_GOOD.flatMap((text, index) =>
                    wrapWords(`· ${text}`, width, 3).map((part, at) => dimNote(kit, part, `view-hidden-${index}-${at}`))
                )}
            </Box>
        </Box>
    );

    return sidebarFrame(kit, body);
}

/** The origins of a message another party sent, which Claude Code folds to one line naming the sender. */
const SENT_ORIGINS = new Set(["peer", "peer-send-message", "channel", "coordinator", "projects-relay"]);

/** Whether `mods.view.messages` draws this row: a folded message that another agent, teammate or session sent. */
export function drawsMessage(props: RenderPropsOf["UserMessage"], mode: ModsSettings["view"]["messages"]): boolean {
    return mode !== "line" && !props.isExpanded && (props.from !== undefined || SENT_ORIGINS.has(props.origin.kind));
}

/** A sent message as the mod draws it: who sent it (⏺, the model read it all), then its first lines or all of it. */
export function messageRow(
    ui: ElementTable,
    props: RenderPropsOf["UserMessage"],
    options: { mode: ModsSettings["view"]["messages"]; key: string; fold?: RowFold }
): RenderElement {
    const { Box, Text } = ui;
    const lines = props.text.split("\n");
    const kept = options.mode === "head" && !options.fold?.open ? lines.slice(0, MESSAGE_HEAD_LINES) : lines;
    const more = lines.length - kept.length;
    const fold = options.mode === "head" && lines.length > MESSAGE_HEAD_LINES ? options.fold : undefined;
    const sender = props.from?.name ?? props.origin.kind;

    return (
        <Box key={`${options.key}:message`} flexDirection="column">
            <Text dimColor>{`⏺ from ${sender}`}</Text>
            <Box paddingLeft={2} flexDirection="column">
                <Text wrap="wrap">{kept.join("\n")}</Text>
                {moreLinesButton(ui, { key: options.key, hidden: more, fold, hint: "ctrl+o shows all" })}
            </Box>
        </Box>
    );
}

/** A SendMessage's recipient and its message's first line, from the call's input. */
export function sendParts(input: unknown): { to: string; first: string } {
    const held = isRecord(input) ? input : {};
    const to = typeof held.to === "string" ? held.to : "?";
    const message = typeof held.message === "string" ? held.message : JSON.stringify(held.message ?? "");
    const first = message.split("\n").find((line) => line.trim()) ?? "";

    return { to, first: first.trim() };
}

/** A SendMessage the model sent itself, as the mod draws it (`mods.view.sendRow` `label`): `⏺ SendMessage(<to>)` and the first line. */
export function sendRow(
    ui: ElementTable,
    props: { tool_use_id: string; input: unknown; isRunning: boolean; isErrored: boolean }
): RenderElement {
    const { Box, Text } = ui;
    const { to, first } = sendParts(props.input);
    const dot = props.isRunning ? undefined : props.isErrored ? "red" : "green";

    return (
        <Box key={`${props.tool_use_id}:send`} flexDirection="column">
            <Box flexDirection="row">
                <Text color={dot} dimColor={props.isRunning}>
                    ⏺{" "}
                </Text>
                <Text bold>SendMessage</Text>
                <Text>{`(${to})`}</Text>
            </Box>
            {first ? (
                <Text dimColor wrap="truncate-end">
                    {`  ⎿  ${first}`}
                </Text>
            ) : null}
        </Box>
    );
}
