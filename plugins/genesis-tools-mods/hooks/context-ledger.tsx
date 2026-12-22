// What reached the model with no row of its own, and the model's thinking (`mods.view.injected`, `mods.view.thinking`).
// Claude Code stores each reminder, attachment and hook context as a row of the conversation the model reads, and draws
// almost none of them; it draws thinking only in ctrl+o. The engine hands every stored row to `session.append` first, so
// the mod keeps a ledger of the injected rows (the Context sidebar, `/mod-context`, and a band chip) and places a row of
// its own (`$.ui.place`) right after each thinking block of the main loop, drawn by the `Placed` hook. Both live in this
// process only: a reload of the mods starts the ledger empty, and a placed thinking row drawn after a reload is empty.
import { atom, type ElementTable, type EngineInterface, type RenderElement, read, update } from "claude-code";
import { grouped } from "./line-fold";
import { type Feature, type Host, type ModsSettings, settingsOf } from "./shared";
import { dimNote, headerRow, type Kit, listRow, plural, sectionTitle, sidebarFrame, wrapWords } from "./sidebar";

export const CONTEXT_PANE = "mods-context";
/** The prefix of a placed thinking row's id; the rest is the stored row's uuid. */
export const THINK_PREFIX = "think-";
/** How many lines `mods.view.thinking` `head` draws. */
export const THINKING_HEAD_LINES = 6;
const KEPT_ROWS = 400;
const KEPT_CHARS = 4_000;
const KEPT_THOUGHTS = 300;
const SHOWN_ROWS = 40;
const OPEN_LINES = 12;

/**
 * The thinking rows and messages the person opened past their head lines (`more lines`): a placed row's id or a
 * message's key. Session state, so an open row stays open through a redraw and a reload of the mod. The newest 300.
 */
export const openRows = atom({ plugin: "genesis-tools-mods", key: "openRows" } as const, [] as string[]);

export async function isRowOpen($: EngineInterface, id: string): Promise<boolean> {
    return (await read($, openRows)).includes(id);
}

/** Opens a cut row to all its lines, or folds it back to its head. */
export async function setRowOpen($: EngineInterface, id: string, isOpen: boolean): Promise<void> {
    await update($, openRows, (list) => [...list.filter((item) => item !== id), ...(isOpen ? [id] : [])].slice(-300));
}

/** What a cut row needs to draw its `more lines` button: whether it is open, and how to flip it. */
export interface RowFold {
    open: boolean;
    toggle: (open: boolean) => void;
}

/** The `N more lines` / `fewer lines` button under a cut row; the old hint text when no fold is given. */
export function moreLinesButton(
    ui: ElementTable,
    args: { key: string; hidden: number; fold: RowFold | undefined; hint: string }
): RenderElement | null {
    const { Button, Text } = ui;
    const { key, hidden, fold } = args;

    if (fold?.open) {
        return (
            <Button key={`${key}:fewer-lines`} dimColor onPress={() => fold.toggle(false)}>
                fewer lines
            </Button>
        );
    }

    if (hidden <= 0) {
        return null;
    }

    if (!fold) {
        return <Text dimColor>{`… ${hidden} more lines (${args.hint})`}</Text>;
    }

    return (
        <Button key={`${key}:more-lines`} dimColor onPress={() => fold.toggle(true)}>
            {`${hidden} more lines`}
        </Button>
    );
}

/** One row the engine stored for the model with no row on screen. */
export interface InjectedRow {
    uuid: string;
    at: number;
    door: string;
    /** The attachment's type (`todo_reminder`, `nested_memory`), else the door. */
    name: string;
    agentId?: string;
    chars: number;
    /** The row's text, cut at `KEPT_CHARS`. */
    text: string;
}

/** The part of a `session.append` event the ledger reads. */
export interface AppendedRow {
    door: string;
    uuid: string;
    agentId?: string;
    message: {
        type: string;
        name?: string;
        role?: string;
        isMeta?: true;
        content: ReadonlyArray<{ type: string; [field: string]: unknown }>;
    };
}

let rows: InjectedRow[] = [];
const thoughts = new Map<string, string>();
const opened = new Set<string>();

/** Forgets the ledger and the thoughts: a test starts over. */
export function forgetLedger(): void {
    rows = [];
    thoughts.clear();
    opened.clear();
}

export function injectedRows(): readonly InjectedRow[] {
    return rows;
}

/**
 * Whether the engine stored this row for the model without drawing it: an attachment, a hook's context or a meta row
 * that a request carries (`role` set). A row with no role has no bytes on the wire (a snapshot, a notice), so the
 * model never read it.
 */
export function isInjected(e: AppendedRow): boolean {
    const kind =
        e.door === "attachment" || e.door === "hook-context" || (e.message.isMeta === true && e.door !== "response");

    return kind && e.message.role !== undefined;
}

function blockText(block: { type: string; [field: string]: unknown }): string {
    if (block.type === "text" && typeof block.text === "string") {
        return block.text;
    }

    if (block.type === "tool_result" && typeof block.content === "string") {
        return block.content;
    }

    return `[${block.type}]`;
}

/** The thinking text of a main-loop response row, or undefined when it holds none. */
export function thinkingOf(e: AppendedRow): string | undefined {
    if (e.door !== "response" || e.agentId !== undefined) {
        return undefined;
    }

    const text = e.message.content
        .filter((block) => block.type === "thinking" && typeof block.thinking === "string")
        .map((block) => String(block.thinking).trim())
        .filter(Boolean)
        .join("\n\n");

    return text || undefined;
}

/**
 * Notes one stored row: an injected one goes into the ledger (`view.injected`), a main-loop thinking block is kept
 * under the id of the row to place for it (`view.thinking` not `hidden`). Returns that id, or undefined. A reply that
 * comes while `view.thinking` is `hidden` keeps nothing, so a later switch draws the thinking of later replies only.
 */
export function noteAppended(e: AppendedRow, view: ModsSettings["view"], now = Date.now()): string | undefined {
    // A subagent's rows are not noted: the chip and the sidebar show the main loop's, and 400 of a subagent's would
    // push the main loop's out of the ledger.
    const text =
        view.injected && e.agentId === undefined && isInjected(e) ? e.message.content.map(blockText).join("\n") : "";

    if (text.trim()) {
        rows.push({
            uuid: e.uuid,
            at: now,
            door: e.door,
            name: e.message.name ?? e.door,
            chars: text.length,
            text: text.slice(0, KEPT_CHARS),
        });

        if (rows.length > KEPT_ROWS) {
            rows = rows.slice(-KEPT_ROWS);
            const kept = new Set(rows.map((row) => row.uuid));

            // An entry that left the ledger is no longer open.
            for (const uuid of opened) {
                if (!kept.has(uuid)) {
                    opened.delete(uuid);
                }
            }
        }
    }

    if (view.thinking === "hidden") {
        return undefined;
    }

    const thought = thinkingOf(e);

    if (!thought) {
        return undefined;
    }

    const id = `${THINK_PREFIX}${e.uuid}`.slice(0, 64);
    thoughts.set(id, thought);

    if (thoughts.size > KEPT_THOUGHTS) {
        const oldest = thoughts.keys().next().value;

        if (oldest !== undefined) {
            thoughts.delete(oldest);
        }
    }

    return id;
}

/** A placed thinking row: `✻ Thinking`, then its first lines or all of it; null when the text is gone (a reload). */
export function thinkingRow(
    ui: ElementTable,
    id: string,
    mode: ModsSettings["view"]["thinking"],
    fold?: RowFold
): RenderElement | null {
    const text = thoughts.get(id);

    if (!text || mode === "hidden") {
        return null;
    }

    const { Box, Text } = ui;
    const lines = text.split("\n");
    const kept = mode === "head" && !fold?.open ? lines.slice(0, THINKING_HEAD_LINES) : lines;
    const more = lines.length - kept.length;
    const foldable = mode === "head" && lines.length > THINKING_HEAD_LINES ? fold : undefined;

    return (
        <Box key={`${id}:thinking`} flexDirection="column">
            <Text dimColor italic>
                ✻ Thinking
            </Text>
            <Box paddingLeft={2} flexDirection="column">
                <Text dimColor italic wrap="wrap">
                    {kept.join("\n")}
                </Text>
                {moreLinesButton(ui, { key: id, hidden: more, fold: foldable, hint: "mods.view.thinking full" })}
            </Box>
        </Box>
    );
}

/** The main loop's injected rows: what the chip counts. */
function mainRows(): InjectedRow[] {
    return rows.filter((row) => row.agentId === undefined);
}

function tokensText(chars: number): string {
    const tokens = Math.round(chars / 4);

    return tokens >= 1000 ? `~${(tokens / 1000).toFixed(1)}k` : `~${tokens}`;
}

/** The band chip, `+ctx 14`, with its columns; null while `mods.view.injected` is off or nothing was injected. */
export async function contextChip(
    host: Host,
    ui: ElementTable
): Promise<{ element: RenderElement; width: number } | null> {
    const count = mainRows().length;

    if (!(await settingsOf(host)).view.injected || count === 0) {
        return null;
    }

    const label = `+ctx ${count}`;
    const { Button, Text } = ui;

    return {
        element: (
            <Button key="context-chip" plain onPress={() => void host.togglePane(CONTEXT_PANE, "Context")}>
                <Text dimColor>{label}</Text>
            </Button>
        ),
        width: [...label].length,
    };
}

function clock(at: number): string {
    const time = new Date(at);

    return [time.getHours(), time.getMinutes(), time.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** The Context sidebar: the totals by kind, then each injected row, newest first, opening to its text. */
async function contextPane(host: Host, kit: Kit): Promise<RenderElement> {
    const { Box, Text } = kit.ui;
    const settings = (await settingsOf(host)).view;
    const held = mainRows();
    const total = held.reduce((sum, row) => sum + row.chars, 0);
    const byName = new Map<string, { count: number; chars: number }>();

    for (const row of held) {
        const seen = byName.get(row.name) ?? { count: 0, chars: 0 };
        byName.set(row.name, { count: seen.count + 1, chars: seen.chars + row.chars });
    }

    const width = Math.max(10, kit.columns - 4);
    const kinds = [...byName.entries()].sort((a, b) => b[1].chars - a[1].chars);
    const shown = held.slice(-SHOWN_ROWS).reverse();

    const entry = (row: InjectedRow): RenderElement => {
        const isOpen = opened.has(row.uuid);
        const all = isOpen
            ? row.text.split("\n").flatMap((line) => wrapWords(line, width, Number.MAX_SAFE_INTEGER))
            : [];
        const shownLines = isOpen
            ? row.text
                  .split("\n")
                  .flatMap((line) => wrapWords(line, width, 3))
                  .slice(0, OPEN_LINES)
            : [];
        // The open entry shows its first lines; a cut one says so and copies the text the ledger kept.
        // `wrapWords` also cuts a single word wider than the pane, which loses text without losing a line.
        const isWordCut = isOpen && row.text.split(/\s+/).some((word) => [...word].length > width);
        const isCut = all.length > shownLines.length || row.chars > row.text.length || isWordCut;

        return (
            <Box key={`ctx:${row.uuid}`} flexDirection="column">
                {listRow(
                    kit,
                    {
                        key: `ctx:${row.uuid}`,
                        label: `${isOpen ? "▾" : "▸"} ${clock(row.at)} ${row.name}`,
                        hint: `Shows the text the model read (door ${row.door}).`,
                        onPress: () => {
                            if (isOpen) {
                                opened.delete(row.uuid);
                            } else {
                                opened.add(row.uuid);
                            }

                            host.redraw("context");
                        },
                    },
                    <Text dimColor>{tokensText(row.chars)}</Text>
                )}
                {isOpen ? (
                    <Box paddingLeft={2} flexDirection="column">
                        {shownLines.map((line, index) => dimNote(kit, line, `ctx:${row.uuid}:${index}`))}
                        {isCut
                            ? listRow(
                                  kit,
                                  {
                                      key: `ctx:${row.uuid}:copy`,
                                      label: "copy the whole text",
                                      hint: "Copies the text the ledger kept for this row.",
                                      isDim: true,
                                      onPress: () => void host.copy(row.text),
                                  },
                                  <Text dimColor>
                                      {row.chars > row.text.length
                                          ? `cut · the ledger kept ${grouped(KEPT_CHARS)} of ${grouped(row.chars)} characters`
                                          : all.length > shownLines.length
                                            ? `cut · ${shownLines.length} of ${all.length} lines`
                                            : "cut · long words are shortened"}
                                  </Text>
                              )
                            : null}
                    </Box>
                ) : null}
            </Box>
        );
    };

    const body = (
        <Box flexDirection="column">
            {headerRow(
                kit,
                <Text bold>{`Context · ${plural(held.length, "injected row")} · ${tokensText(total)} tokens`}</Text>
            )}
            {dimNote(kit, "⏺ the model read every row here; Claude Code drew none of them.", "ctx-legend")}
            {settings.injected ? null : dimNote(kit, "mods.view.injected is off: nothing new is noted.", "ctx-off")}
            {kinds.length > 0 ? (
                <Box flexDirection="column" marginTop={1}>
                    {sectionTitle(kit, "By kind")}
                    {kinds
                        .slice(0, 8)
                        .map(([name, seen]) =>
                            dimNote(kit, `${name} ×${seen.count} · ${tokensText(seen.chars)}`, `ctx-kind:${name}`)
                        )}
                </Box>
            ) : (
                dimNote(kit, "Nothing injected since the mods loaded.", "ctx-empty")
            )}
            {shown.length > 0 ? (
                <Box flexDirection="column" marginTop={1}>
                    {sectionTitle(kit, "Newest first", held.length > SHOWN_ROWS ? `(last ${SHOWN_ROWS})` : "")}
                    {shown.map(entry)}
                </Box>
            ) : null}
        </Box>
    );

    return sidebarFrame(kit, body);
}

export const contextLedger: Feature = {
    panelOnly: true,
    sidebars: [{ id: CONTEXT_PANE, title: "Context", draw: contextPane }],
    commands: [
        {
            name: "mod-context",
            description:
                "The Context sidebar: the reminders, attachments and hook context the model read with no row on screen",
            async run(host) {
                await host.togglePane(CONTEXT_PANE, "Context", "command");

                return {};
            },
        },
    ],
};
