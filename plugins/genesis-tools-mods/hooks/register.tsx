import type {
    ElementTable,
    EngineInterface,
    HookStream,
    Register,
    RenderElement,
    Timer,
    ToolCallInput,
    TurnStepChunk,
    TurnStepResult,
    TurnUsage,
    UiPane,
} from "claude-code";
import { atom, read, update } from "claude-code";
import type { FlippedFiles, FoldAll, ShownCalls } from "../types";
import { agentClock } from "./agent-clock";
import { agentModelStep, noteMode, spawnWithModel, streamTakesModel } from "./agent-model";
import { agentsBand, agentsRow, noteTranscript, recordSpawn } from "./agents-band";
import { askOnRow } from "./ask-row";
import { bandTree } from "./band";
import { cacheBand, cacheRow, markEnded } from "./cache-band";
import {
    drawScriptRow,
    groupHeaders,
    isScriptGroup,
    loopOf,
    noteContext,
    noteScriptCall,
    noteScriptCallEnd,
    noteUnfolded,
    openedByPerson,
    planRow,
    repeatChip,
    runOutput,
    SCRIPT_ERROR,
    scriptStep,
    showsFailure,
    thrownScriptRow,
} from "./codemode";
import {
    contextChip,
    contextLedger,
    isRowOpen,
    noteAppended,
    setRowOpen,
    THINK_PREFIX,
    thinkingRow,
} from "./context-ledger";
import { decisions, decisionsChip } from "./decisions";
import { primeGenesisProbe } from "./genesis";
import { gitBand, gitRows, recordCheckout } from "./git-band";
import { hookLedger, hooksChip, hooksChipWidth, ledgerClassic } from "./hook-ledger";
import {
    compactionEndsIdleWait,
    idleCompactSettings,
    idleCompactSkip,
    idleNotice,
    publishIdleDue,
    setIdleDueAt,
} from "./idle";
import { inbox, inboxChip } from "./inbox";
import {
    editDiffLineCount,
    editDiffOf,
    foldedEdit,
    foldLabel,
    isInScratchpad,
    openEdit,
    openedDiffs,
    scriptWriteLine,
    setWhole,
    showAllLabel,
    shownPath,
    writtenFile,
} from "./line-fold";
import {
    appendLinkedPullRequestNote,
    linksStep,
    PR_REFERENCE_SECTION,
    rememberToolPaths,
    takeLinkedPullRequestNote,
} from "./links";
import { liveDue, setLiveSeconds, startLiveClock } from "./live";
import { noteActive } from "./pace";
import { REDRAWS } from "./redraws";
import { noteRedraw, profiled } from "./render-profile";
import { resumeGuard } from "./resume-guard";
import {
    type CallSection,
    collapseGitSyncEnabled,
    commandOf,
    diffLines,
    diffRowSettings,
    foldedPatch,
    fromTop,
    fullDiffEnabled,
    gitSyncOf,
    type Held,
    heldByKey,
    isDeletion,
    NOTE_LIST_MS,
    noteIndex,
    noteReader,
    type OmittedCall,
    omittedLine,
    openByDefault,
    sectionsOfCalls,
} from "./sections";
import {
    afterTools,
    agentsDir,
    type Feature,
    flushModLogs,
    type Host,
    logMod,
    readHooksFile,
    settingsNow,
    settingsOf,
    stoppable,
    timedPart,
    watchClockLag,
} from "./shared";
import { focusOf, forgetFocus, noteFocus } from "./sidebar";
import { notePoll, progressSuffix, spinner } from "./spinner";
import { clearStall, noteStop, stallCatcher, stallRow } from "./stall";
import { tmpRow, tmpUsage } from "./tmp-usage";
import { callTimeOf, noteCallTime } from "./tool-time";
import { drawsMessage, messageRow, sendRow, view, viewChip } from "./view";

// The full-diff mod. When the diff hook (`tools agents hooks`) cut a Bash call's message, it wrote the
// whole diff to ~/.genesis-tools/agents/hook-diffs/<tool_use_id>.md. This draws those hunks with Claude
// Code's own Code element under the call's row, so the colours, the gutters and the wrapping are the
// engine's and nothing counts against the 10,000-character hook message.
//
// 🛑 Two rows, two hooks. Outside `--verbose` and the ctrl+o transcript the engine draws a group of calls
// as ONE `ToolGroup` line ("ran 3 shell commands") and no `ToolUse` row at all (`ToolGroup.isExpanded`
// in the engine types), so the diffs go under that line. An expanded group draws each call as its own
// `ToolUse` row, and the diff goes under the call. A spike that hooked only `ToolResult`, then only
// `ToolUse`, drew nothing in the normal view (checked on screen 2026-10-15).

// One drawing may hold 100,000 characters in all (CodeProps.source); stay well inside it.
const MAX_CHARS = 60_000;

/** A call the view does not draw whole, with the path of its note. */
interface OmittedNote extends OmittedCall {
    note: string;
}

interface Diffs {
    sections: CallSection[];
    /** The calls that run a git sync (`git pull`, …), each with that command, while `mods.diff.collapseGitSync` is on. */
    syncs: Map<string, string>;
    /** The calls past `MAX_CHARS` or the hook's file cap (`sectionsOfCalls`), named under the diffs with their notes. */
    omitted: OmittedNote[];
    /** `mods.diff.bottomRow`: the second row of buttons under an open diff. */
    bottomRow: boolean;
    /** `mods.diff.filesOnly`: every block starts as its file names, until the session's own answer (`foldAll`). */
    filesOnly: boolean;
    /** `mods.diff.foldAfterLines`: an open file past this many lines draws its first lines and `show all`; 0 never. */
    foldAfterLines: number;
}

/**
 * A call's diff note never changes once the diff hook wrote it, and a tool row draws again on every redraw (the live
 * clock's included), so a note read once is kept, and a missing one waits before it is asked for again (`noteReader`). The hooks file is
 * read at most every 5 seconds.
 */
const readNote = noteReader();
const notesOf = noteIndex();

/**
 * A row's diffs as last read, read again in the background once they are `NOTE_LIST_MS` old (`heldByKey`). A render
 * draws what is held and never waits on the read: each read is engine calls in a row (the agents folder from two
 * variables, the hooks file, the notes listing, the notes), and a busy engine answered them seconds late, every waiting
 * row at the same moment (2026-12-02 18:43Z: eight group renders of 3 to 8 calls ended within 6 ms of each other
 * after 3.2 to 5.7 s, while the engine clock ticked on time). A read that changes what a row draws asks for a redraw.
 */
const heldDiffs = heldByKey<Diffs>({
    freshMs: NOTE_LIST_MS,
    same: sameDiffs,
    blank: (diffs) => diffs.sections.length === 0 && diffs.syncs.size === 0 && diffs.omitted.length === 0,
    changed: (_key, first) => noteRedraw(first ? "diffs.first" : "diffs.changed"),
});
/** Reads whose end already asks for a redraw, so rows that share one read ask once. */
const redrawAfter = new WeakSet<Promise<boolean>>();
/** How long a row with nothing held waits for its first read before it draws without diffs and redraws when they come. */
const FIRST_DRAW_MS = 100;

/** A band chip: its drawing and the columns it takes. */
type BandChip = { element: RenderElement; width: number };
/** Whether two reads of a band part draw the same: a Button's handle is new at every read, so it is left out. */
function sameDrawing(held: unknown, read: unknown): boolean {
    const shape = (value: unknown) =>
        JSON.stringify(value, (key, field: unknown) => (key === "handle" ? undefined : field));

    return shape(held) === shape(read);
}
/**
 * The band's parts above the prompt as last read, read again behind every draw (`heldByKey` with `freshMs` 0): each
 * part reads files, state and processes through engine calls, and a busy engine answered them 4.7 to 9.7 s late, the
 * band waiting for all of them (2026-12-02 18:10Z in mods-log/slow.jsonl). A read that changes a part asks for one
 * redraw; a part's own times still move, one redraw behind.
 */
const heldBandRows = heldByKey<RenderElement | null>({ freshMs: 0, same: sameDrawing });
const heldBandChips = heldByKey<BandChip | null>({ freshMs: 0, same: sameDrawing });
const heldBandGit = heldByKey<RenderElement[]>({ freshMs: 0, same: sameDrawing });
/**
 * The host of `session.start`: the diff reads run through it, since the engine cuts a render's own calls when a newer
 * render replaces that one, which happens every second while a live time shows. Unset (a test that mounts a row with
 * no session start), a row reads through its own render.
 */
let backgroundHost: Host | undefined;

/** Whether a read of a row's diffs draws the same as the held one; a note never changes, so its size stands for it. */
function sameDiffs(held: Diffs, read: Diffs): boolean {
    const shape = (diffs: Diffs) =>
        JSON.stringify([
            diffs.sections.map((section) => [
                section.call,
                section.path,
                section.added,
                section.removed,
                section.patch.length,
            ]),
            [...diffs.syncs],
            diffs.omitted,
            diffs.bottomRow,
            diffs.filesOnly,
            diffs.foldAfterLines,
        ]);

    return shape(held) === shape(read);
}

/**
 * How long changed reads wait to share one redraw. Every redraw draws every row of the transcript again, and rows
 * that came into view while scrolling each ended their first read at its own moment, one redraw each.
 */
const DIFFS_REDRAW_MS = 250;
/** A live redraw due this soon takes the place of a held read's redraw. */
const LIVE_SOON_MS = 1_000;
const redrawDue = { band: false, rows: false };

/** Asks for one redraw when `refresh` changes what is held; reads that end within `DIFFS_REDRAW_MS` share it. */
function redrawOnChange(reader: Host, refresh: Promise<boolean>, of: "band" | "rows"): void {
    if (!redrawAfter.has(refresh)) {
        redrawAfter.add(refresh);
        void refresh.then(async (changed) => {
            if (!changed || redrawDue[of]) {
                return;
            }

            redrawDue[of] = true;

            try {
                await reader.sleep?.(DIFFS_REDRAW_MS);
            } finally {
                redrawDue[of] = false;
                const due = liveDue(of);

                // The live clock redraws within a second anyway: a band part whose time moved draws then.
                if (due === undefined || due - Date.now() > LIVE_SOON_MS) {
                    reader.redraw(of === "rows" ? "held-read" : "held-band");
                }
            }
        });
    }
}

/**
 * Waits up to `FIRST_DRAW_MS` for the reads of values a draw holds none of yet (its first draw), so an engine that
 * answers at once draws them in this pass. Every read still running then asks for a redraw when it changes a value.
 * With no engine clock (a test that mocks none), those first reads are waited for.
 */
async function firstReads(
    host: Host,
    reader: Host,
    reads: readonly Held<unknown>[],
    of: "band" | "rows"
): Promise<void> {
    const ended = new Set<Promise<boolean>>();
    const missing = reads.flatMap((held) => (held.value === undefined && held.refresh ? [held.refresh] : []));

    if (missing.length > 0) {
        for (const refresh of missing) {
            void refresh.then(() => ended.add(refresh));
        }

        const all = Promise.all(missing).then(() => undefined);
        // A host with no clock (a test) waits for the reads; a clock that fails ends the wait, and the redraw below follows.
        const deadline = host.sleep
            ? Promise.resolve()
                  .then(() => host.sleep?.(FIRST_DRAW_MS))
                  .then(
                      () => undefined,
                      () => undefined
                  )
            : all;
        await Promise.race([all, deadline]);
    }

    for (const held of reads) {
        // A first read that ended in the wait is drawn by this pass: no redraw for it.
        if (held.refresh && !(held.value === undefined && ended.has(held.refresh))) {
            redrawOnChange(reader, held.refresh, of);
        }
    }
}

/**
 * The diffs a row draws now: the held ones, or for a row with none held its first read when that ends within
 * `FIRST_DRAW_MS`. A read still running then asks for a redraw when it changes what the row draws.
 */
async function diffsToDraw(host: Host, calls: readonly { id: string; input: unknown }[]): Promise<Diffs | undefined> {
    if (calls.length === 0) {
        return undefined;
    }

    const reader = backgroundHost ?? host;
    const key = calls.map((call) => call.id).join(" ");
    const held = heldDiffs(key, () =>
        timedPart(reader, "diffs.read", fullDiffs(reader, calls), { calls: calls.length })
    );
    await firstReads(host, reader, [held], "rows");

    return held.value ?? heldDiffs.peek(key);
}

/** The call ids that have a note in `notes`; a missing folder has none, and an aborted listing is not an answer. */
async function listNotes(host: Host, notes: string): Promise<string[]> {
    try {
        return (await host.list(notes)).flatMap((entry) =>
            entry.name.endsWith(".md") ? [entry.name.slice(0, -3)] : []
        );
    } catch (error) {
        if (/abort/i.test(String(error))) {
            throw error;
        }

        return [];
    }
}
let hooksFileHeld: { at: number; dir: string; text: string | undefined } | undefined;

async function hooksFileOf(host: Host, dir: string): Promise<string | undefined> {
    const held = hooksFileHeld;

    if (held && held.dir === dir && Date.now() - held.at < 5_000) {
        return held.text;
    }

    const text = await readHooksFile(host, dir);
    hooksFileHeld = { at: Date.now(), dir, text };

    return text;
}

async function fullDiffs(host: Host, calls: readonly { id: string; input: unknown }[]): Promise<Diffs> {
    const none: Diffs = {
        sections: [],
        syncs: new Map(),
        omitted: [],
        bottomRow: false,
        filesOnly: false,
        foldAfterLines: 0,
    };
    const dir = calls.length > 0 ? await agentsDir(host) : undefined;

    if (!dir) {
        return none;
    }

    const hooksFile = await hooksFileOf(host, dir);

    if (!fullDiffEnabled(hooksFile)) {
        return none;
    }

    const ids = calls.map((call) => call.id);
    const note = (id: string) => `${dir}/hook-diffs/${id}.md`;
    const noted = await notesOf(ids, () => listNotes(host, `${dir}/hook-diffs`));
    const { sections, omitted } = await sectionsOfCalls({
        ids: noted ?? ids,
        read: (id) => readNote(note(id), () => host.read(note(id))),
        maxChars: MAX_CHARS,
    });
    const syncs = new Map<string, string>();

    if (collapseGitSyncEnabled(hooksFile)) {
        for (const call of calls) {
            const sync = gitSyncOf(commandOf(call.input));

            if (sync !== undefined) {
                syncs.set(call.id, sync);
            }
        }
    }

    return {
        sections,
        syncs,
        omitted: omitted.map((call) => ({ ...call, note: note(call.call) })),
        ...diffRowSettings(hooksFile),
    };
}

// The idle-compaction mod. Claude Code's own idle compaction fires once, 54 minutes after the last
// request, and gives up at the first gate that refuses (`near_limit` refuses while the account's last reply
// carried a rate-limit warning, even after the window reset). Then the 1-hour cache expires and the next
// prompt pays for the whole context again. This timer compacts at `mods.idleCompact.minutes` (56) after the
// last main-loop turn, unless a compaction already happened. A reload of the mod drops the timer; the next
// turn arms it again.
let idleTimer: Timer | undefined;

function stopIdleTimer(): void {
    idleTimer?.cancel();
    idleTimer = undefined;
    setIdleDueAt(undefined);
}

async function compactIfIdle($: EngineInterface): Promise<void> {
    idleTimer = undefined;
    setIdleDueAt(undefined);

    // Read again at the fire time, so `config set mods.idleCompact.enabled false` stops a timer already armed.
    const host = hostOf($);
    const settings = idleCompactSettings(await readHooksFile(host, await agentsDir(host)));
    const [surfaces, usage] = await Promise.all([$.session.surfaces(), $.session.usage()]);

    if (idleCompactSkip({ settings, surfaces: surfaces.length, tokens: usage.context.tokens }) !== undefined) {
        return;
    }

    try {
        // A full compaction: only the engine's threshold path uses a ready precomputed summary, so this one
        // makes its own summary request (over the still-warm cache) and a ready precompute is dropped.
        const compacted = await $.session.compact({});

        if (compacted.skip !== undefined) {
            return;
        }

        const text = idleNotice({
            minutes: settings.minutes,
            tokensBefore: compacted.tokensBefore,
            tokensAfter: compacted.tokensAfter,
        });

        await $.session.append({ message: { type: "system", content: [{ type: "text", text }] } });
    } catch {
        // `compact` rejects while a turn runs: the person came back, and that turn arms the timer again.
    }
}

/**
 * The files the person folded or opened against their default (`openByDefault`), each as `fileKey`: its row
 * (a ToolGroup's `requestId`, or a call's `tool_use_id` in an expanded group), its call and its path. Session
 * state, so a fold survives a redraw and a reload of the mod. The newest 500 are kept.
 */
const flipped = atom({ plugin: "genesis-tools-mods", key: "flipped" } as const, [] as FlippedFiles);

function fileKey(row: string, section: CallSection): string {
    return `${row}|${section.call}|${section.path}`;
}

/**
 * `files only (everywhere)`: the session's answer for every diff block, the drawn ones and the later ones. While it
 * is true a file starts folded, and `flipped` then holds the files the person opened against that.
 */
const foldAll = atom({ plugin: "genesis-tools-mods", key: "foldAll" } as const, null as FoldAll);

/** The git-sync calls whose hidden diff the person opened, as `<row>|<call>`; the newest 500. */
/** Counts the redraws that leave the transcript's rows alone: the band, the panes and the spinner read it as they draw. */
const bandTick = atom({ plugin: "genesis-tools-mods", key: "bandTick" } as const, 0);
/** Whether the transcript is scrolled back, as the band's last drawing said, and whether its rows wait for a redraw. */
let isScrolledBack = false;
let rowsAreStale = false;

const shownCalls = atom({ plugin: "genesis-tools-mods", key: "shown" } as const, [] as ShownCalls);

/**
 * The full diffs under a row. The diff of a call that runs a git sync (`git pull`, …) starts hidden behind one
 * `show diff from git pull` Button, and a `hide diff from git pull` Button folds it back. Each file has its own `[-]`/`[+]` Button that folds its diff to its name and
 * back; the row's Button folds every file, or opens them all once every file is folded. `files only (everywhere)`
 * does that for every block of the session (`foldAll`). Under an open diff the same buttons stand again beside
 * `↑ top` (`mods.diff.bottomRow`), and they scroll to the block's top before they fold. An open file past
 * `mods.diff.foldAfterLines` draws its first lines and `show all <n> lines`; open whole, `fold to <n> lines` under it
 * scrolls to the block's top and folds it back (`wholeDiffs`). A click elsewhere on the
 * drawing reaches the engine's row, which opens the group's calls (the person's "expansion in expansion").
 *
 * The inner Box's `width="100%"` stretches the diffs to the transcript's width: without it they were as wide as
 * the engine's row line, and the Code element wrapped them there. The width cannot sit on the outer Box: the
 * engine refuses a tree that puts its own row under a Box with a `width` (seen live 2026-10-18).
 */
async function drawDiffs(
    $: EngineInterface,
    ui: ElementTable,
    row: string,
    diffs: Diffs,
    drawn: RenderElement
): Promise<RenderElement> {
    const { Box, Button, Code, Text } = ui;
    // One engine round for the four answers this row reads (each read also subscribes the row to its changes).
    const [shownList, flippedList, foldedAll, opened] = await Promise.all([
        read($, shownCalls),
        read($, flipped),
        read($, foldAll),
        openedDiffs($),
    ]);
    const shown = new Set(shownList);
    const callKey = (call: string) => `${row}|${call}`;
    const isHidden = (call: string) => diffs.syncs.has(call) && !shown.has(callKey(call));
    const sections = diffs.sections.filter((section) => !isHidden(section.call));
    const hidden = [...new Set(diffs.sections.map((section) => section.call))].filter(isHidden);
    const setShown = (call: string, on: boolean) => {
        const key = callKey(call);

        void update($, shownCalls, (list) =>
            [...list.filter((item) => item !== key), ...(on ? [key] : [])].slice(-500)
        );
    };
    const flips = new Set(flippedList);
    const keys = sections.map((section) => fileKey(row, section));
    const everywhere = foldedAll ?? diffs.filesOnly;
    // Folded everywhere: no file starts open, also not the ones `openByDefault` would open.
    const defaults = everywhere ? sections.map(() => false) : openByDefault(sections);
    const isOpen = (index: number) => (defaults[index] ?? true) !== flips.has(keys[index] ?? "");
    const isAllFolded = keys.every((_, index) => !isOpen(index));
    const totals = (of: readonly CallSection[]) => ({
        files: new Set(of.map((section) => section.path)).size,
        added: of.reduce((sum, section) => sum + section.added, 0),
        removed: of.reduce((sum, section) => sum + section.removed, 0),
    });
    const counts = ({ files, added, removed }: ReturnType<typeof totals>) => [
        <Text key="files" dimColor>
            {files} {files === 1 ? "file" : "files"}
        </Text>,
        <Text key="added" color="diffAdded">
            +{added}
        </Text>,
        <Text key="removed" color="diffRemoved">
            -{removed}
        </Text>,
    ];
    /** Opens or folds the files at `indexes`: a file is flipped exactly when that differs from its default. */
    const setOpen = (indexes: readonly number[], open: boolean) => {
        const targets = indexes.map((index) => keys[index] ?? "");
        const flip = indexes.filter((index) => open !== (defaults[index] ?? true)).map((index) => keys[index] ?? "");

        void update($, flipped, (list) => [...list.filter((key) => !targets.includes(key)), ...flip].slice(-500));
    };
    const all = keys.map((_, index) => index);
    const toTop = (target: string) => hostOf($).scroll(target);
    /** Every block of the session, drawn or not yet: the files flipped one by one before are forgotten with it. */
    const setEverywhere = (folded: boolean) =>
        fromTop(toTop, row, async () => {
            await update($, flipped, () => []);
            await update($, foldAll, () => folded);
        });
    const everywhereButton = (key: string) => (
        <Button key={key} dimColor onPress={() => setEverywhere(!everywhere)}>
            {everywhere ? "show diff (everywhere)" : "files only (everywhere)"}
        </Button>
    );
    const hasOpen = keys.some((_, index) => isOpen(index));
    const limit = diffs.foldAfterLines;
    /** An open file's diff: whole at or under the limit, else its first lines and a Button that opens or folds it. */
    const fileDiff = (section: CallSection, key: string) => {
        const lines = diffLines(section.patch);
        const code = (source: string) => <Code source={source} format="diff" path={section.path} />;

        if (limit === 0 || lines <= limit) {
            return code(section.patch);
        }

        const isWhole = opened.has(key);

        return (
            <Box key={`${key}:diff`} flexDirection="column">
                {code(isWhole ? section.patch : foldedPatch(section.patch, limit))}
                <Button
                    key={`${key}:lines`}
                    dimColor
                    onPress={() =>
                        isWhole ? fromTop(toTop, row, () => setWhole($, key, false)) : setWhole($, key, true)
                    }
                >
                    {isWhole ? foldLabel(limit) : showAllLabel(lines)}
                </Button>
            </Box>
        );
    };

    return (
        <Box flexDirection="column">
            {drawn}
            <Box flexDirection="column" width="100%">
                {hidden.map((call) => (
                    <Box key={`${callKey(call)}:sync`} flexDirection="row" gap={1}>
                        <Button key={`${callKey(call)}:show`} dimColor onPress={() => setShown(call, true)}>
                            show diff from {diffs.syncs.get(call)}
                        </Button>
                        {counts(totals(diffs.sections.filter((section) => section.call === call)))}
                    </Box>
                ))}
                {sections.length === 0 ? null : (
                    <Box flexDirection="row" gap={1}>
                        <Button key={`${row}:fold`} dimColor onPress={() => setOpen(all, isAllFolded)}>
                            {isAllFolded ? "show diff" : "files only"}
                        </Button>
                        {everywhereButton(`${row}:everywhere`)}
                        {counts(totals(sections))}
                    </Box>
                )}
                {sections.map((section, index) => {
                    const key = keys[index] ?? fileKey(row, section);
                    const isFolded = !isOpen(index);
                    const sync = diffs.syncs.get(section.call);
                    const isFirstOfCall = sections.findIndex((other) => other.call === section.call) === index;

                    return (
                        <Box key={key} flexDirection="column">
                            {sync !== undefined && isFirstOfCall ? (
                                <Button
                                    key={`${callKey(section.call)}:hide`}
                                    dimColor
                                    onPress={() => setShown(section.call, false)}
                                >
                                    hide diff from {sync}
                                </Button>
                            ) : null}
                            <Box flexDirection="row" gap={1}>
                                <Button key={`${key}:fold`} plain dimColor onPress={() => setOpen([index], isFolded)}>
                                    {isFolded ? "[+]" : "[-]"}
                                </Button>
                                <Text dimColor={!isFolded}>{section.path}</Text>
                                <Text color="diffAdded">+{section.added}</Text>
                                <Text color="diffRemoved">-{section.removed}</Text>
                                {isDeletion(section) ? <Text dimColor>deleted</Text> : null}
                            </Box>
                            {isFolded ? null : fileDiff(section, key)}
                        </Box>
                    );
                })}
                {diffs.bottomRow && hasOpen ? (
                    <Box flexDirection="row" gap={1}>
                        <Button key={`${row}:top`} dimColor onPress={() => fromTop(toTop, row, () => undefined)}>
                            ↑ top
                        </Button>
                        <Button
                            key={`${row}:fold-below`}
                            dimColor
                            onPress={() => fromTop(toTop, row, () => setOpen(all, false))}
                        >
                            files only
                        </Button>
                        {everywhereButton(`${row}:everywhere-below`)}
                    </Box>
                ) : null}
                {diffs.omitted.map((omitted) => (
                    <Text key={`${row}|${omitted.note}:omitted`} dimColor>
                        {omittedLine(omitted, omitted.note)}
                    </Text>
                ))}
            </Box>
        </Box>
    );
}

/**
 * The diff hook leaves a call's diff to this mod only in a session that set `GENESIS_TOOLS_MODS_SESSION` to its own
 * id (`MODS_SESSION_VAR` in src/agents/lib/hooks/diff/run.ts; mods-plugin.test.ts keeps the two equal). The hooks of
 * the session see a mod's `env.set`, so a session that never loaded the mod keeps the hook's own diff message. The
 * engine wants the name as a literal, so it can list the variables a module writes.
 */
let announcedSession: string | undefined;

/**
 * The id prefix of a code-mode script's call (`scriptCalls.prefix` in the Claude hook facts,
 * src/utils/ai/providers/plugins/anthropic-sub/harness-hooks.ts; mods-plugin.test.ts keeps the two equal).
 */
const SCRIPT_CALL_PREFIX = "repl_";
let announcedScriptRows: string | undefined;

/**
 * Marks this session as one where a code-mode script's calls draw as rows of their own (`GENESIS_TOOLS_MODS_SCRIPT_ROWS`,
 * `MODS_SCRIPT_ROWS_VAR` in src/agents/lib/hooks/diff/run.ts). Claude Code adds a script's calls to the transcript as
 * tool calls of their own, so the mod draws a script's shell diff under its row as it does a Bash call's. The session
 * announce (`announceSession`) sets the mark from the session's first hook on, so the hook never prints its own text diff
 * for the first script of a session. This sets it again the first time such a row draws, for a session whose announce
 * could not set it (an `env.set` that failed, or a session id that changed since).
 */
async function announceScriptRows($: EngineInterface, ids: readonly (string | undefined)[]): Promise<void> {
    if (!ids.some((id) => id?.startsWith(SCRIPT_CALL_PREFIX))) {
        return;
    }

    try {
        const id = String(await $.session.id());

        if (id !== announcedScriptRows) {
            await $.env.set("GENESIS_TOOLS_MODS_SCRIPT_ROWS", id);
            announcedScriptRows = id;
        }
    } catch {
        // No mark means the hook draws a script's diff itself, as before; the next such row tries again.
    }
}

/**
 * Marks this session as one the mod draws in, and as one where a code-mode script's calls draw as rows (the mod claims a
 * script's diff from its first script on); again when the id changes (a resumed or forked session).
 */
async function announceSession($: EngineInterface): Promise<void> {
    try {
        const id = String(await $.session.id());

        if (id !== announcedSession) {
            await $.env.set("GENESIS_TOOLS_MODS_SESSION", id);
            announcedSession = id;
        }

        if (id !== announcedScriptRows) {
            await $.env.set("GENESIS_TOOLS_MODS_SCRIPT_ROWS", id);
            announcedScriptRows = id;
        }
    } catch {
        // No mark means the hook draws the diff itself: never worse than before the mark existed.
    }
}

/** A stage's generator as a stream the next stage reads, with the `result` a `next(e)` stream carries. */
function streamOf<C, R>(stage: AsyncGenerator<C, R>): HookStream<C, R> {
    let settle: (value: R) => void = () => undefined;
    let fail: (error: unknown) => void = () => undefined;
    const result = new Promise<R>((resolve, reject) => {
        settle = resolve;
        fail = reject;
    });

    // An unread result must not surface as an unhandled rejection; a stage that reads it still sees the error.
    result.catch(() => undefined);

    async function* run(): AsyncGenerator<C, R> {
        try {
            const value = yield* stage;
            settle(value);

            return value;
        } catch (error) {
            fail(error);
            throw error;
        }
    }

    return Object.assign(run(), { result });
}

/** Passes a model stream on unchanged and hands its stop chunk's usage (what the request cost) to `seen`. */
async function* stepCostStage(
    stream: HookStream<TurnStepChunk, TurnStepResult | undefined>,
    seen: (usage: TurnUsage | null) => void
): AsyncGenerator<TurnStepChunk, TurnStepResult | undefined> {
    for await (const chunk of stream) {
        if (chunk.kind === "stop") {
            seen(chunk.usage);
        }

        yield chunk;
    }

    return stream.result;
}

/**
 * Every process a mod starts, one JSON line each in `<agents>/mods-log/processes-<day>.jsonl`: the command (each
 * argument cut at 120 characters), the folder, the function that asked (from the call stack), the session, the time
 * it took and the exit code. Martin, 2026-10-27: log all of them, to see what the sessions repeat and could share
 * from a cache. Lines are written together after 20 completions or 10 seconds, so the log itself does not double
 * the spawns: an append is a `sh` process too.
 */
const processLog: { lines: string[]; timer?: Timer; pending: Set<Promise<void>> } = {
    lines: [],
    pending: new Set(),
};

/**
 * The function that asked for the process, read from the call stack. The engine loads the hook files as numbered
 * sources (`[source:50]`), so a stack names functions, not files: `runProbe < primeGenesisProbe`.
 */
function callerFeature(): string {
    const names: string[] = [];
    for (const frame of (new Error().stack ?? "").split("\n").slice(1)) {
        const name = /^\s*at (?:async )?([\w$.]+) /.exec(frame)?.[1];
        if (name && !["callerFeature", "run", "Object.run", "Promise.all"].includes(name)) {
            names.push(name);
        }

        if (names.length === 2) {
            break;
        }
    }

    return names.join(" < ") || "unknown";
}

/**
 * The shell every append runs: `$.fs.write` replaces a file and the engine has no append, so it is `cat >>` in `sh`,
 * making the folder first. When `$.fs` gets an append, only the two callers of this change.
 */
function appendArgv(path: string): string[] {
    return ["/bin/sh", "-c", 'mkdir -p "$(dirname "$1")" && cat >> "$1"', "sh", path];
}

async function flushProcessLog($: EngineInterface): Promise<void> {
    processLog.timer?.cancel();
    processLog.timer = undefined;
    // Reserve the batch before any await, so concurrent completions cannot spawn empty writers.
    const lines = processLog.lines.splice(0);
    if (lines.length === 0) {
        return;
    }

    const dir = await agentsDir(hostOf($));
    if (!dir) {
        return;
    }

    const day = new Date().toISOString().slice(0, 10);
    // Not through `Host.append`: that one is logged here itself.
    await $.process.run(appendArgv(`${dir}/mods-log/processes-${day}.jsonl`), {
        stdin: `${lines.join("\n")}\n`,
        timeoutMs: 5_000,
    });
}

function trackProcessLog(promise: Promise<void>): void {
    const pending = promise.catch(() => undefined);
    processLog.pending.add(pending);
    void pending.then(() => processLog.pending.delete(pending));
}

async function finishProcessLog($: EngineInterface): Promise<void> {
    await Promise.all([...processLog.pending]);
    await flushProcessLog($).catch(() => undefined);
}

async function logProcess(
    $: EngineInterface,
    argv: readonly string[],
    started: {
        at: number;
        feature: string;
        session: Promise<string>;
        directory: Promise<{ cwd: string | null; cwdSource: string; requestedCwd?: string }>;
    },
    outcome: { exitCode?: number; error?: string }
): Promise<void> {
    const ms = Date.now() - started.at;
    const [session, directory] = await Promise.all([started.session, started.directory]);
    processLog.lines.push(
        JSON.stringify({
            at: new Date(started.at).toISOString(),
            session,
            feature: started.feature,
            argv: argv.map((arg) => (arg.length > 120 ? `${arg.slice(0, 120)}…` : arg)),
            ...directory,
            ms,
            ...outcome,
        })
    );

    if (processLog.lines.length >= 20) {
        await flushProcessLog($);
    } else if (!processLog.timer) {
        processLog.timer = $.clock.after(10_000, () => {
            trackProcessLog(flushProcessLog($));
        });
    }
}

/**
 * The engine as the feature files reach it. Built here because only this file may hand `$` on (see `shared.ts`);
 * each closure spells the call it makes, so `claude plugin validate` reads every capability the plugin uses.
 */
function hostOf($: EngineInterface): Host {
    const run: Host["run"] = async (argv, init) => {
        // Capture metadata before starting the process, without delaying or changing the process itself.
        const started = {
            at: Date.now(),
            feature: callerFeature(),
            session: $.session.id().catch(() => "unknown"),
            directory: init?.cwd?.startsWith("/")
                ? Promise.resolve({ cwd: init.cwd, cwdSource: "explicit-absolute" })
                : $.session
                      .cwd()
                      .then((cwd) => ({
                          cwd: init?.cwd === undefined ? cwd : `${cwd}/${init.cwd}`,
                          cwdSource: init?.cwd === undefined ? "session" : "explicit-relative",
                          requestedCwd: init?.cwd,
                      }))
                      .catch(() => ({ cwd: null, cwdSource: "unknown", requestedCwd: init?.cwd })),
        };
        const record = (outcome: { exitCode?: number; error?: string }) => {
            trackProcessLog(logProcess($, argv, started, outcome));
        };

        try {
            const done = await $.process.run(argv, init);
            record({ exitCode: done.exitCode });

            return done;
        } catch (error) {
            record({ error: String(error).slice(0, 200) });
            throw error;
        }
    };

    return {
        run,
        read: (path) => $.fs.read(path),
        write: (path, text) => $.fs.write(path, text),
        append: async (path, text) => {
            const done = await run(appendArgv(path), { stdin: text, timeoutMs: 5_000 });

            if (done.exitCode !== 0) {
                throw new Error(`append to ${path} failed (exit ${done.exitCode}): ${done.stderr.trim()}`);
            }
        },
        list: (path) => $.fs.list(path),
        exists: (path) => $.fs.exists(path),
        stat: (path) => $.fs.stat(path),
        env: (name) => (name === "HOME" ? $.env.get("HOME") : $.env.get("GENESIS_TOOLS_HOME")),
        cwd: () => $.session.cwd(),
        sessionId: () => $.session.id(),
        model: () => $.session.model(),
        messages: (range) => (range === undefined ? $.session.messages() : $.session.messages(range)),
        agents: () => $.agent.list(),
        every: (ms, fn) => {
            $.clock.every(ms, fn);
        },
        sleep: (ms) =>
            new Promise<void>((resolve) => {
                $.clock.after(ms, resolve);
            }),
        storeGet: (key) => $.store.get(key),
        storeSet: (key, value) => $.store.set(key, value),
        status: (text) => $.ui.status(text),
        fill: (args) => $.prompt.fill(args),
        submit: (text) => $.prompt.submit({ text }),
        openPane: (id, title, from) => showPane($, { id, title, from, toggle: false }),
        togglePane: (id, title, from) => showPane($, { id, title, from, toggle: true }),
        closePane: (id) => $.ui.close({ id }),
        copy: (text) => $.ui.copy({ text }),
        scroll: (requestId) => $.ui.scroll({ to: { requestId }, block: "start" }),
        openUrl: (url) => run(["open", url], { timeoutMs: 10_000 }),
        toast: (text) => $.ui.toast(text),
        redraw: (why) => {
            noteRedraw(why);

            // An invalidate runs every `ui.render` hook of the plugin again, each transcript row too, and a row that
            // draws again while the person scrolls moves the transcript (anthropics/claude-code#102893). So a change
            // that only the band shows, and any change while the person reads further up, draws the band alone; the
            // rows that waited draw once when the transcript is back at its foot.
            const reach = why === undefined ? "rows-now" : REDRAWS[why];

            if (reach === "band" || (reach === "rows" && isScrolledBack)) {
                rowsAreStale ||= reach === "rows";
                noteRedraw("band-only");
                // A state write is refused while a hook draws: then the old way.
                void update($, bandTick, (count) => count + 1).catch(() => $.ui.invalidate("ui.render"));
                return;
            }

            $.ui.invalidate("ui.render");
        },
    };
}

/** Whether the terminal docks panes (fullscreen), and its height, as the band's last drawing said. */
let docksPanes: boolean | undefined;
let terminalRows = 30;
/**
 * The panes as the engine last listed them, read at every draw of the band and of a sidebar. A press decides from
 * this list, because asking the engine first means an await, and an `$.ui.open` after an await is no longer the
 * person's: the engine then places it only from 144 columns, and on a narrower terminal it waits undrawn.
 */
let knownPanes: readonly UiPane[] = [];

async function notePanes($: EngineInterface): Promise<void> {
    knownPanes = await $.ui.panes().catch(() => knownPanes);
}

/**
 * Shows a sidebar, or with `toggle` closes it when it is the one shown. Above the prompt it takes the keys, and Esc
 * closes it. Docked beside the transcript it takes them only as `mods.sidebar.focus` says (`command`: when a slash
 * command opened it; `always`; `never`), so a click on the band leaves the prompt typing.
 *
 * Every engine call is made before the first await, so it answers the press. A sidebar open as a tab behind another
 * is closed and opened again: an open of an open id only retitles it, and only `focus` raises it.
 */
function showPane(
    $: EngineInterface,
    pane: { id: string; title: string; from?: "command" | "band"; toggle: boolean }
): Promise<unknown> {
    const { id, title, from = "band" } = pane;
    const held = knownPanes.find((known) => known.id === id);
    const action = !held ? "open" : held.isShown && held.isPlaced ? (pane.toggle ? "close" : "keep") : "raise";

    if (action === "close") {
        knownPanes = knownPanes.filter((known) => known.id !== id);
        return $.ui.close({ id }).finally(() => void logShow($, { id, from, action }));
    }

    if (action === "raise") {
        void $.ui.close({ id });
    }

    forgetFocus(id);
    const rows = Math.max(12, Math.floor(terminalRows * 0.6));
    const focus = settingsNow().sidebar.focus;
    const opened =
        docksPanes !== true
            ? $.ui.open({ id, title, focus: true, closeOnEscape: true, rows })
            : $.ui.open(
                  focus === "always" || (focus === "command" && from === "command")
                      ? { id, title, focus: true }
                      : { id, title }
              );

    return opened.then(async (result) => {
        await notePanes($);
        await logShow($, { id, from, action, ...result });

        return result;
    });
}

/** Runs one feature's part of a shared event; a throw is logged to `mods-log/errors.jsonl` and goes no further. */
async function isolated(host: Host, event: string, part: () => void | Promise<void>): Promise<void> {
    try {
        await part();
    } catch (error) {
        await logMod(host, "errors", { event, error: error instanceof Error ? error.message : String(error) });
    }
}

async function logShow($: EngineInterface, record: Record<string, unknown>): Promise<void> {
    await logMod(hostOf($), "sidebar", { event: "show", ...record });
}

// The features that share events. The engine takes one unmatched hook per event from a plugin, so each event
// below has one hook that calls every feature's part in this order.
const FEATURES: Feature[] = [
    agentClock,
    resumeGuard,
    decisions,
    inbox,
    gitBand,
    spinner,
    cacheBand,
    tmpUsage,
    agentsBand,
    hookLedger,
    stallCatcher,
    view,
    contextLedger,
];

/**
 * Whether a person watches this session. A `-p` run or an SDK host draws no band or sidebar, so the features that
 * only draw (`Feature.panelOnly`) start no timer and run no command there: each such worker loaded the mods and ran
 * git status, gh pr view and du for a panel nobody saw.
 */
let isWatched = true;
/** How far a reloaded session spreads its features' first readings. */
const RELOAD_SPREAD_MS = 30_000;

/** The features this session runs: all of them when watched, else only those that act beyond drawing. */
function liveFeatures(): Feature[] {
    return isWatched ? FEATURES : FEATURES.filter((feature) => !feature.panelOnly);
}

/** The first refusal a feature's `guardTool` gives the call; a guard that throws is logged and lets the call go on. */
async function guardOf(host: Host, e: ToolCallInput): Promise<string | undefined> {
    for (const feature of liveFeatures()) {
        if (!feature.guardTool) {
            continue;
        }

        try {
            const refusal = await feature.guardTool(host, e);

            if (refusal !== undefined) {
                return refusal;
            }
        } catch (error) {
            await logMod(host, "errors", {
                event: "guardTool",
                tool: e.tool,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return undefined;
}

export const register: Register = (on) => {
    on("session.start", async ($, e, next) => {
        const host = hostOf($);
        backgroundHost = host;
        isWatched = e.isInteractive;
        // The mark survives a reload in the process environment, so a session that has it is reloading, not starting.
        const isReload =
            (await $.env.get("GENESIS_TOOLS_MODS_SESSION").catch(() => undefined)) ===
            (await $.session.id().catch(() => ""));
        // A reload runs `session.start` again in the middle of a turn: mark the session at once, not at the next turn.
        await announceSession($);
        // Times drawn with `liveAgo` / `liveLeft` redraw when their text changes.
        startLiveClock(host);
        // Which genesis.tools links open here, asked outside any render (a newer render aborts an older one's runs).
        primeGenesisProbe(host);
        // A stalled worker or engine shows as a late clock tick in mods-log/slow.jsonl.
        watchClockLag(host);

        for (const feature of liveFeatures()) {
            for (const command of feature.commands ?? []) {
                await $.command.register({
                    name: command.name,
                    description: command.description,
                    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
                });
            }

            if (!isReload) {
                await feature.start?.(host);
            }
        }

        // Every save of a mod file reloads all sessions at once, and each then took its first readings in the same
        // second (02:21-02:51 on 2026-10-28: 300-480 processes in each reload minute, `tools question inbox` 10-20 at
        // once). A reloaded session starts its features at a random point of the next 30 s instead.
        if (isReload) {
            const startAll = async () => {
                for (const feature of liveFeatures()) {
                    await feature.start?.(host);
                }
            };
            $.clock.after(Math.round(Math.random() * RELOAD_SPREAD_MS), () => {
                void startAll().catch(() => undefined);
            });
        }

        return next(e);
    });

    on("session.end", async ($, e, next) => {
        await markEnded(hostOf($));
        await flushModLogs(hostOf($));
        await finishProcessLog($);

        return next(e);
    });

    on("command.run", async ($, e, next) => {
        const command = FEATURES.flatMap((feature) => feature.commands ?? []).find((held) => held.name === e.command);
        noteActive();

        return command ? command.run(hostOf($), e.args ?? "") : next(e);
    });

    on("tool.call", async ($, e, next) => {
        const host = hostOf($);
        noteActive();
        // Before the call runs, so its PostToolUse hook sees the mark; a no-op once this module set it.
        await announceSession($);
        const refusal = await guardOf(host, e);

        if (refusal !== undefined) {
            return { deny: refusal };
        }

        rememberToolPaths(e);
        const settings = await settingsOf(host);
        // A code-mode script's call joins its script (in memory now; its state is written behind the call).
        const scriptCtx = noteContext($, host, settings);
        const scriptCall = noteScriptCall(scriptCtx, e);

        // The start time the toolTime mod draws on the row: a read and a write of session state, so only while the
        // mod is on (it is off by default) and not on every call.
        if (settings.toolTime.enabled) {
            await noteCallTime($, e.tool_use_id).catch((error: unknown) =>
                logMod(host, "toolTime", { error: String(error) })
            );
        }

        const ends = liveFeatures().flatMap((feature) => feature.beforeTool?.(host, e) ?? []);

        try {
            const result = await next(e);

            if (scriptCall) {
                noteScriptCallEnd({
                    ctx: scriptCtx,
                    event: e,
                    call: scriptCall,
                    outcome: {
                        failed: result.deny !== undefined || result.isError === true,
                        denied: result.deny !== undefined,
                        output: result.result,
                    },
                });
            }

            await recordCheckout(host, e);
            afterTools({ host, event: e, features: liveFeatures() });

            // The PR numbers the links mod linked in the message that asked for this call: the model reads which
            // repository each went to with this result, while the turn still runs, not only after it ends.
            if (e.agentId === undefined && e.tool_use_id !== undefined && result.deny === undefined) {
                const note = takeLinkedPullRequestNote();

                if (note) {
                    return { ...result, context: [...(result.context ?? []), note] };
                }
            }

            return result;
        } finally {
            for (const end of ends) {
                end();
            }
        }
    });

    // Code mode's own Poll reaches only a hook whose matcher spells its name, so the hook above never hears it. The
    // spinner names it, so a wait for script results or agents does not read as a wait on something else.
    on("tool.call", { tool: "Poll" }, async ($, e, next) => {
        const host = hostOf($);
        const end = (await settingsOf(host)).spinner.enabled
            ? notePoll({ id: e.tool_use_id ?? `poll-${Date.now()}`, agentId: e.agentId })
            : undefined;

        if (end) {
            host.redraw("spinner");
        }

        try {
            return await next(e);
        } finally {
            if (end) {
                end();
                host.redraw("spinner");
            }
        }
    });

    // Two stages over the model's stream: the Agent arguments get the model, the main loop's reply text its links.
    on("turn.step", async function* ($, e, next) {
        const host = hostOf($);
        noteActive();

        for (const feature of liveFeatures()) {
            void feature.beforeStep?.(host, e).catch(() => undefined);
        }

        const settings = await settingsOf(host);
        let stream: HookStream<TurnStepChunk, TurnStepResult | undefined> = next(e);

        // A subagent's or teammate's response cost: the resume guard keeps its context size per agent.
        if (e.agentId !== undefined) {
            const loop = { agentId: e.agentId };
            stream = streamOf(
                stepCostStage(stream, (usage) => {
                    for (const feature of liveFeatures()) {
                        try {
                            feature.afterStep?.(host, loop, usage);
                        } catch (error) {
                            void logMod(host, "errors", { event: "afterStep", error: String(error) }).catch(
                                () => undefined
                            );
                        }
                    }
                })
            );
        } else {
            stream = streamOf(
                stepCostStage(stream, (usage) => {
                    for (const feature of liveFeatures()) {
                        try {
                            feature.afterMainStep?.(host, usage);
                        } catch (error) {
                            void logMod(host, "errors", { event: "afterMainStep", error: String(error) }).catch(
                                () => undefined
                            );
                        }
                    }
                })
            );
        }

        if (settings.agentModel.enabled && streamTakesModel()) {
            stream = streamOf(agentModelStep(stream, settings.agentModel.format));
        }

        // Notes each REPL script the loop sends, so the calls that follow are tied to it (`codemode.tsx`).
        if (settings.codemode.enabled) {
            stream = streamOf(scriptStep(stream, loopOf(e.agentId)));
        }

        if (settings.links.enabled && e.agentId === undefined) {
            stream = streamOf(linksStep(host, e, stream));
        }

        return yield* stream;
    });

    // While the links mod is on, the model is told to write a PR with its repository, so the mod need not guess one.
    on("prompt.compose", async ($, e, next) => {
        const result = await next(e);

        if (!(await settingsOf(hostOf($))).links.enabled) {
            return result;
        }

        return { sections: [...result.sections, PR_REFERENCE_SECTION] };
    });

    on("agent.spawn", async ($, e, next) => {
        const host = hostOf($);
        const settings = (await settingsOf(host)).agentModel;
        const result = await next(settings.enabled ? spawnWithModel(e, settings.format) : e);
        recordSpawn(host, e, result);

        return result;
    });

    on("classic.*", async ($, e, next) => {
        noteMode(e);
        noteTranscript(e);
        await noteStop(hostOf($), e);
        const result = await next(e);
        const kept = await ledgerClassic(hostOf($), e, result);

        return kept ? { ...result, additionalContext: kept } : result;
    });

    on("turn.start", async ($, e, next) => {
        stopIdleTimer();
        clearStall(hostOf($), "new turn");
        await announceSession($);

        return next(e);
    });

    on("turn.complete", async ($, e, next) => {
        const done = await next(e);
        const host = hostOf($);

        if (e.agentId === undefined) {
            stopIdleTimer();

            // PR numbers of the turn's last message, which no tool result followed: the model reads them next turn.
            await appendLinkedPullRequestNote((text) =>
                $.session.append({ message: { type: "user", content: [{ type: "text", text }] } })
            ).catch((error) =>
                logMod(host, "links", { event: "attribution-append-failed", error: String(error) }).catch(
                    () => undefined
                )
            );

            const settings = idleCompactSettings(await readHooksFile(host, await agentsDir(host)));

            if (settings.enabled) {
                const ms = settings.minutes * 60_000;
                const armed = $.clock.after(ms, () => {
                    void compactIfIdle($);
                });
                idleTimer = armed;

                // The band shows the countdown only when the timer will compact: a small context is skipped at fire time.
                await publishIdleDue({
                    current: () => idleTimer === armed,
                    tokens: $.session
                        .usage()
                        .then((usage) => usage.context.tokens)
                        .catch(() => undefined),
                    minTokens: settings.minTokens,
                    at: Date.now() + ms,
                });
            }
        }

        for (const feature of liveFeatures()) {
            // One feature that throws must not take the others' turn-end work with it.
            await isolated(host, "afterTurn", () => feature.afterTurn?.(host, e));
        }

        return done;
    });

    on("session.compact", async ($, e, next) => {
        const result = await next(e);
        const host = hostOf($);

        // The person's /compact, the engine's own auto or idle compaction: nothing is left to save.
        if (compactionEndsIdleWait({ agentId: e.agentId, trigger: e.trigger, skipped: result.skip !== undefined })) {
            stopIdleTimer();
        }

        // A precompute only prepares a summary and keeps the context, so the cache and the hook history stay valid.
        if (result.skip === undefined && e.trigger !== "precompute") {
            for (const feature of liveFeatures()) {
                await isolated(host, "compacted", () => feature.compacted?.(host, e.agentId));
            }
        }

        return result;
    });

    on("ui.render", { component: "AbovePrompt" }, ($, e, next) =>
        stoppable(
            next.signal,
            () =>
                profiled(hostOf($), "Band", async () => {
                    if (e.props.hasSurvey) {
                        return next(e);
                    }

                    docksPanes = e.viewport?.isFullscreen ?? docksPanes;
                    terminalRows = e.viewport?.rows ?? terminalRows;
                    // The band draws again as the transcript leaves or reaches its foot (`view.isScrolledBack`): at the
                    // foot, the rows that waited while the person read further up draw once.
                    const scrolledBack = e.props.view?.isScrolledBack === true;

                    if (isScrolledBack && !scrolledBack && rowsAreStale) {
                        rowsAreStale = false;
                        noteRedraw("scroll.foot");
                        $.ui.invalidate("ui.render");
                    }

                    isScrolledBack = scrolledBack;
                    // The read makes this band draw again on a band-only redraw (`Host.redraw`).
                    await read($, bandTick);
                    // The panes a press reads later; this drawing does not wait for them.
                    void notePanes($);
                    const host = hostOf($);
                    const reader = backgroundHost ?? host;
                    // `mods.live.seconds` for the times this band draws; a changed setting counts from the next draw.
                    void settingsOf(reader).then(
                        (settings) => setLiveSeconds(settings.live.seconds),
                        () => undefined
                    );
                    const ui = $.ui.resolve(e);
                    const columns = e.props.bodyColumns;
                    // Each part as last read, read again behind this draw (`heldBand`); the key names the drawing's surface
                    // and the width the part fits.
                    const at = (part: string) => `${e.surface} ${part}`;
                    const row = (part: string, draw: () => Promise<RenderElement | null>) =>
                        heldBandRows(at(part), () => timedPart(reader, `band.${part}`, draw()));
                    const chip = (part: string, draw: () => Promise<BandChip | null>) =>
                        heldBandChips(at(part), () => timedPart(reader, `band.${part}`, draw()));
                    const parts = {
                        hooks: row("hooks", () => hooksChip(reader, ui)),
                        decisions: chip("decisions", () => decisionsChip(reader, ui)),
                        inbox: chip("inbox", () => inboxChip(reader, ui)),
                        codemode: chip("codemode", async () => repeatChip(ui, (await settingsOf(reader)).codemode)),
                        view: chip("view", () => viewChip(reader, ui)),
                        context: chip("context", () => contextChip(reader, ui)),
                        stall: row("stall", () => stallRow(reader, ui)),
                        cache: row("cache", () => cacheRow(reader, ui)),
                        agents: row(`agents ${columns}`, () => agentsRow(reader, ui, columns)),
                        tmp: row("tmp", () => tmpRow(reader, ui)),
                    };
                    await firstReads(host, reader, Object.values(parts), "band");
                    const shownRow = (held: Held<RenderElement | null>, part: string) =>
                        held.value ?? heldBandRows.peek(at(part)) ?? null;
                    const shownChip = (held: Held<BandChip | null>, part: string) =>
                        held.value ?? heldBandChips.peek(at(part)) ?? null;
                    const hooks = shownRow(parts.hooks, "hooks");
                    const rest = [
                        shownRow(parts.stall, "stall"),
                        shownRow(parts.cache, "cache"),
                        shownRow(parts.agents, `agents ${columns}`),
                        shownRow(parts.tmp, "tmp"),
                    ];
                    const chips = [
                        shownChip(parts.decisions, "decisions"),
                        shownChip(parts.inbox, "inbox"),
                        shownChip(parts.codemode, "codemode"),
                        hooks ? { element: hooks, width: hooksChipWidth() } : null,
                        shownChip(parts.context, "context"),
                        // Last, so the 🔧 sits at the band's top right.
                        shownChip(parts.view, "view"),
                    ].filter((held) => held !== null);
                    // The first row gives the chips their text and a column before each. `bodyColumns` already leaves out the
                    // engine's five columns at the right end, which hold its `[-]`.
                    const reserve = chips.reduce((sum, held) => sum + held.width + 1, 0);
                    const gitKey = at(`git ${columns} ${reserve}`);
                    const gitHeld = heldBandGit(gitKey, () =>
                        timedPart(reader, "band.git", gitRows(reader, ui, { columns, firstReserve: reserve }))
                    );
                    await firstReads(host, reader, [gitHeld], "band");
                    const git = gitHeld.value ?? heldBandGit.peek(gitKey) ?? [];

                    // The chips share the first git row; every other checkout's row has the whole width.
                    return bandTree(
                        ui,
                        [
                            topRow(
                                ui,
                                git[0] ?? null,
                                chips.map((chip) => chip.element)
                            ),
                            ...git.slice(1),
                            ...rest,
                        ],
                        await next(e)
                    );
                }),
            () => abandoned($, e)
        )
    );

    // Every feature's sidebar (`Feature.sidebars`), by the pane's id; another plugin's panes pass on.
    on("ui.render", { component: "Pane" }, ($, e, next) =>
        stoppable(
            next.signal,
            async () => {
                const sidebar = FEATURES.flatMap((feature) => feature.sidebars ?? []).find(
                    (held) => held.id === e.requestId
                );

                if (!sidebar) {
                    return next(e);
                }

                const host = hostOf($);
                await notePanes($);
                await read($, bandTick);
                const kit = {
                    ui: $.ui.resolve(e),
                    columns: Math.max(1, e.props.bodyColumns - (e.props.placement === "dock" ? 1 : 0)),
                    rows: e.props.scroll.bodyRows,
                    placement: e.props.placement,
                    isFocused: e.props.isFocused,
                    focused: focusOf(e.requestId).key,
                    isOnEngineStop: focusOf(e.requestId).onEngineStop,
                    hints: (await settingsOf(host)).sidebar.hints,
                    pressables: [],
                };

                return sidebar.draw(host, kit);
            },
            () => abandoned($, e)
        )
    );

    // Where a sidebar's focus ring is, so the line under a row of Buttons says what the focused one does.
    on("ui.focus", { component: "Pane" }, async ($, e, next) => {
        const result = await next(e);

        if (!result.deny && FEATURES.some((feature) => feature.sidebars?.some((held) => held.id === e.requestId))) {
            noteFocus(e.requestId, e.element);
            $.ui.invalidate("ui.render");
        }

        return result;
    });

    on("prompt.autocomplete", async ($, e, next) => {
        const host = hostOf($);
        const mine = (await Promise.all(FEATURES.map((feature) => feature.autocomplete?.(host, e) ?? []))).flat();
        const below = await next(e);

        return mine.length > 0 ? { suggestions: [...mine, ...below.suggestions] } : below;
    });

    on("ui.render", { component: "Spinner" }, ($, e, next) =>
        stoppable(
            next.signal,
            async () => {
                if (!(await settingsOf(hostOf($))).spinner.enabled) {
                    return next(e);
                }

                await read($, bandTick);

                return next({ ...e, props: { ...e.props, suffix: progressSuffix(e.props.suffix, Date.now()) } });
            },
            () => abandoned($, e)
        )
    );

    // `mods.view.injected` and `mods.view.thinking` (`context-ledger.tsx`): every stored row passes here before it is
    // kept. An injected row goes into the Context ledger; a main-loop thinking block gets a placed row right after it.
    on("session.append", async ($, e, next) => {
        // The saved settings, not the defaults: a row can be stored right after a reload, before the first read. A
        // read that fails must not lose the row.
        const { view } = await settingsOf(hostOf($)).catch(() => settingsNow());
        const id = noteAppended(e, view);
        const kept = await next(e);

        if (id) {
            void $.ui
                .place({ id })
                .catch((error: unknown) =>
                    logMod(hostOf($), "view", { event: "place-failed", id, error: String(error) })
                );
        }

        return kept;
    });

    // A placed thinking row of this plugin (`mods.view.thinking`); any other placed row passes on.
    on("ui.render", { component: "Placed" }, async ($, e, next) => {
        if (!e.props.id.startsWith(THINK_PREFIX)) {
            return next(e);
        }

        const id = e.props.id;
        const fold = { open: await isRowOpen($, id), toggle: (open: boolean) => void setRowOpen($, id, open) };
        const drawn = thinkingRow($.ui.resolve(e), id, settingsNow().view.thinking, fold);

        return drawn ?? next(e);
    });

    // `mods.view.messages`: a message another agent, teammate or session sent, which Claude Code folds to one line that
    // names the sender, draws its first lines or all of it. ctrl+o (`isExpanded`) keeps the engine's row.
    on("ui.render", { component: "UserMessage" }, ($, e, next) =>
        stoppable(
            next.signal,
            async () => {
                const mode = (await settingsOf(hostOf($))).view.messages;

                if (!drawsMessage(e.props, mode)) {
                    return next(e);
                }

                // The row's own id (the transcript entry's uuid): two messages that start alike open apart.
                const key = `msg:${e.requestId}`;
                const fold = {
                    open: await isRowOpen($, key),
                    toggle: (open: boolean) => void setRowOpen($, key, open),
                };

                return messageRow($.ui.resolve(e), e.props, { mode, key: e.requestId, fold });
            },
            () => abandoned($, e)
        )
    );

    on("ui.render", { component: "ToolGroup" }, ($, e, next) =>
        stoppable(
            next.signal,
            () =>
                profiled(hostOf($), "ToolGroup", async (phase) => {
                    const ui = $.ui.resolve(e);

                    // `mods.codemode`: a group line of a script's calls ("Read 1 file") unfolds into the calls' rows, so
                    // each draws as `Read(<path>)` or folds under its script's summary (Martin, 2026-12-07).
                    // Claude Code passes `isExpanded` on to the rows, so the rows are told the unfold was the mod's.
                    if (
                        isScriptGroup(e.props.calls) &&
                        (await phase("settings", () => settingsOf(hostOf($)))).codemode.enabled
                    ) {
                        const ids = e.props.calls.map((call) => call.tool_use_id);
                        noteUnfolded(ids, !e.props.isExpanded);

                        if (!e.props.isExpanded) {
                            e = { ...e, props: { ...e.props, isExpanded: true } };
                        }
                    }

                    // `mods.view.groups` `unfold`: every group line draws its calls as rows, as ctrl+o does.
                    if (
                        !e.props.isExpanded &&
                        (await phase("settings", () => settingsOf(hostOf($)))).view.groups === "unfold"
                    ) {
                        e = { ...e, props: { ...e.props, isExpanded: true } };
                    }

                    // The mark is for the diff hook of later calls; this drawing does not wait for it.
                    void announceScriptRows(
                        $,
                        e.props.calls.map((call) => call.tool_use_id)
                    );
                    const engine = await phase("engine", () => next(e));
                    const drawn = await phase("diffs", () =>
                        timedPart(hostOf($), "group.diffs", withGroupDiffs($, e.props, e.requestId, ui, engine), {
                            calls: e.props.calls.length,
                        })
                    );
                    const { Box } = ui;
                    const settings = await settingsOf(hostOf($));
                    // A script's header (its description and code) above the group line that holds its earliest call.
                    const heads =
                        settings.codemode.enabled && isScriptGroup(e.props.calls)
                            ? await phase("headers", () =>
                                  groupHeaders($, ui, {
                                      groupId: e.requestId,
                                      callIds: e.props.calls.map((call) => call.tool_use_id),
                                      code: settings.codemode,
                                  })
                              )
                            : null;
                    const shown = heads ? (
                        <Box key={`${e.requestId}:with-head`} flexDirection="column">
                            {heads}
                            {drawn}
                        </Box>
                    ) : (
                        drawn
                    );
                    const calls = e.props.calls.map((call) => ({ tool: call.tool, input: call.input }));

                    // An unfolded group's rows draw their own times.
                    const time = e.props.isExpanded
                        ? undefined
                        : await phase("time", () =>
                              callTimeOf(
                                  $,
                                  hostOf($),
                                  e.props.calls.map((call) => call.tool_use_id),
                                  { isRunning: e.props.isActive }
                              )
                          );

                    return phase("ask", () =>
                        askOnRow(hostOf($), ui, shown, {
                            id: e.requestId,
                            isRunning: e.props.isActive || e.props.isExpanded,
                            calls,
                            time,
                        })
                    );
                }),
            () => abandoned($, e)
        )
    );

    on("ui.render", { component: "ToolUse" }, ($, e, next) =>
        stoppable(
            next.signal,
            () =>
                profiled(hostOf($), "ToolUse", async (phase) => {
                    const ui = $.ui.resolve(e);
                    const { tool, input, output, tool_use_id, isRunning } = e.props;
                    void announceScriptRows($, [tool_use_id]);
                    const settings = await phase("settings", () => settingsOf(hostOf($)));

                    // `mods.codemode`: a script's rows (one line, folded, marked) and a thrown script as one red line.
                    if (settings.codemode.enabled) {
                        if (
                            tool_use_id.startsWith(SCRIPT_ERROR) &&
                            settings.codemode.errors === "line" &&
                            !openedByPerson(e.props)
                        ) {
                            return thrownScriptRow(ui, tool_use_id, output);
                        }

                        const plan = tool_use_id.startsWith(SCRIPT_CALL_PREFIX)
                            ? await phase("plan", () => planRow($, e.props, settings.codemode, { claim: true }))
                            : undefined;

                        if (plan) {
                            return phase("script", () =>
                                drawScriptRow($, {
                                    host: hostOf($),
                                    ui,
                                    props: e.props,
                                    plan,
                                    settings,
                                    engine: async (shown) =>
                                        timedPart(
                                            hostOf($),
                                            "call.diffs",
                                            withCallDiffs(
                                                $,
                                                e.props,
                                                ui,
                                                await phase("engine", () =>
                                                    next({ ...e, props: { ...e.props, input: shown } })
                                                )
                                            )
                                        ),
                                })
                            );
                        }
                    }

                    // `mods.view.sendRow`: a SendMessage the model sent itself draws its recipient and first line.
                    const isSend =
                        tool === "SendMessage" &&
                        !tool_use_id.startsWith(SCRIPT_CALL_PREFIX) &&
                        settings.view.sendRow === "label";
                    const engine = isSend ? sendRow(ui, e.props) : await phase("engine", () => next(e));
                    const drawn = await phase("diffs", () =>
                        timedPart(hostOf($), "call.diffs", withCallDiffs($, e.props, ui, engine))
                    );

                    const time = await phase("time", () => callTimeOf($, hostOf($), [tool_use_id], { isRunning }));

                    return phase("ask", () =>
                        askOnRow(hostOf($), ui, drawn, {
                            id: tool_use_id,
                            isRunning,
                            calls: [{ tool, input, output }],
                            time,
                        })
                    );
                }),
            () => abandoned($, e)
        )
    );

    // The line fold (`line-fold.tsx`): a Write over an existing file or an Edit whose diff is past
    // `mods.diff.foldAfterLines` draws its first lines and `show all`, also when a REPL script made the call (its
    // calls are rows of their own). With `mods.codemode.writes` `line`, a script's Write is one line instead. The ctrl+o transcript and `--verbose` draw it whole, as the engine does.
    on("ui.render", { component: "ToolResult", surface: "terminal" }, ($, e, next) =>
        stoppable(
            next.signal,
            () =>
                profiled(hostOf($), "ToolResult", async (phase) => {
                    const all = await phase("settings", () => settingsOf(hostOf($)));

                    // `mods.codemode`: the result of a row the script's summary hides, or of a probe whose row says
                    // `exists?`, draws nothing.
                    if (
                        all.codemode.enabled &&
                        !openedByPerson(e.props) &&
                        e.props.tool_use_id.startsWith(SCRIPT_CALL_PREFIX)
                    ) {
                        const plan = await phase("plan", () =>
                            planRow($, { ...e.props, input: undefined, isRunning: false }, all.codemode)
                        );

                        // A failed call's error stays readable, also when its row carries the summary.
                        const failure = plan?.kind !== "hidden" && plan?.call && showsFailure(plan.call);

                        if (
                            plan?.kind === "hidden" ||
                            (plan?.kind === "summary" && !failure) ||
                            (plan?.kind === "row" && plan.call?.probe && !failure && all.codemode.probes === "line") ||
                            (plan?.kind === "row" &&
                                all.codemode.results === "line" &&
                                !plan.call?.breaks &&
                                !plan.call?.failed &&
                                !e.props.isErrored)
                        ) {
                            const { Box } = $.ui.resolve(e);

                            return <Box key={`${e.props.tool_use_id}:result-hidden`} />;
                        }

                        // The first edit of a run of edits of one file draws the hunks of the whole run.
                        const output =
                            plan?.kind === "row" ? runOutput(e.props.tool_use_id, e.props.output) : e.props.output;

                        if (output !== e.props.output) {
                            e = { ...e, props: { ...e.props, output } };
                        }
                    }

                    if (e.props.tool !== "Write" && e.props.tool !== "Edit") {
                        return phase("engine", () => next(e));
                    }

                    // The setting and a count from the stored hunks come first: a redraw with the fold off, or a diff under the
                    // limit, never builds the whole patch only to drop it.
                    if (e.props.isErrored || openedByPerson(e.props)) {
                        return next(e);
                    }

                    const settings = all.diff;

                    // `mods.codemode.writes` `line`: a code-mode script's Write draws as one line, whatever its diff.
                    const written =
                        e.props.tool === "Write" && e.props.tool_use_id.startsWith(SCRIPT_CALL_PREFIX)
                            ? writtenFile(e.props.output)
                            : undefined;

                    if (written && all.codemode.writes === "line") {
                        const cwd = await $.session.cwd().catch(() => undefined);

                        return scriptWriteLine($.ui.resolve(e), {
                            lines: written.lines,
                            path: shownPath(written.path, cwd),
                        });
                    }

                    const limit = settings.foldAfterLines;
                    const count = limit === 0 ? undefined : editDiffLineCount(e.props.tool, e.props.output);

                    if (count === undefined || count <= limit) {
                        return next(e);
                    }

                    const diff = editDiffOf(e.props.tool, e.props.output);

                    if (!diff || diff.lines <= limit || (await isInScratchpad($, diff.path))) {
                        return next(e);
                    }

                    const ui = $.ui.resolve(e);
                    const id = e.props.tool_use_id;

                    if ((await openedDiffs($)).has(id)) {
                        return openEdit(ui, {
                            id,
                            limit,
                            drawn: await next(e),
                            fold: () =>
                                fromTop(
                                    (target) => hostOf($).scroll(target),
                                    id,
                                    () => setWhole($, id, false)
                                ),
                        });
                    }

                    return foldedEdit(ui, { id, diff, limit, open: () => setWhole($, id, true) });
                }),
            () => abandoned($, e)
        )
    );
};
/**
 * What a render answers once the engine abandoned its dispatch (`stoppable`): the engine has gone on without the hook,
 * so nothing draws it, and an empty Box needs no engine call.
 */
function abandoned($: EngineInterface, e: Parameters<EngineInterface["ui"]["resolve"]>[0]): RenderElement {
    const { Box } = $.ui.resolve(e);

    return <Box />;
}

/** The band's first row: the git row at the left, the chips (decisions, inbox, hooks) at the right edge. */
function topRow(ui: ElementTable, git: RenderElement | null, chips: readonly RenderElement[]): RenderElement | null {
    if (chips.length === 0) {
        return git;
    }

    const { Box } = ui;

    return (
        <Box key="band-top" flexDirection="row">
            <Box flexShrink={1} minWidth={0} overflow="hidden">
                {git}
            </Box>
            <Box flexGrow={1} />
            <Box flexShrink={0} flexDirection="row" columnGap={1} marginLeft={1}>
                {chips}
            </Box>
        </Box>
    );
}

/**
 * A call whose diff the hook leaves to this mod: a shell call, or the genesis_replace MCP tool (the fable-replace door
 * a session calls directly or from a code-mode script), never its read-only `genesis_replace_find`.
 */
export function drawsCallDiff(tool: string): boolean {
    return tool === "Bash" || /(?:^|__|\.)genesis_replace$/.test(tool);
}

async function withGroupDiffs(
    $: EngineInterface,
    props: {
        isExpanded: boolean;
        calls: readonly { tool: string; input: unknown; isRunning: boolean; tool_use_id?: string }[];
    },
    row: string,
    ui: ElementTable,
    drawn: RenderElement
): Promise<RenderElement> {
    if (props.isExpanded) {
        return drawn;
    }

    const calls = props.calls.flatMap((call) =>
        drawsCallDiff(call.tool) && !call.isRunning && call.tool_use_id
            ? [{ id: call.tool_use_id, input: call.input }]
            : []
    );
    const diffs = await diffsToDraw(hostOf($), calls);

    if (!diffs || (diffs.sections.length === 0 && diffs.omitted.length === 0)) {
        return drawn;
    }

    return drawDiffs($, ui, row, diffs, drawn);
}

async function withCallDiffs(
    $: EngineInterface,
    props: { tool: string; isRunning: boolean; tool_use_id: string; input: unknown },
    ui: ElementTable,
    drawn: RenderElement
): Promise<RenderElement> {
    if (!drawsCallDiff(props.tool) || props.isRunning) {
        return drawn;
    }

    const diffs = await diffsToDraw(hostOf($), [{ id: props.tool_use_id, input: props.input }]);

    if (!diffs || (diffs.sections.length === 0 && diffs.omitted.length === 0)) {
        return drawn;
    }

    return drawDiffs($, ui, props.tool_use_id, diffs, drawn);
}
