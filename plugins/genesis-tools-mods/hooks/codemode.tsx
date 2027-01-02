// Code-mode (REPL) scripts as the person sees them (`mods.codemode`). Claude Code draws each tool call a script makes
// as a row of its own: in a subagent's view one script with 13 one-line reads drew 26 lines, each row two high under
// `[ask]` and its time, every time the same second (2026-12-07). The main view already folds a turn's calls into one
// group line; a subagent's view and an unfolded group do not.
//
// The engine gives a script's call no link to its script (its id is `repl_<uuid>`). The mod makes one: the model's
// stream names each REPL call as it is sent (`turn.step`, per loop), and a script's calls start after that, so a call
// belongs to the script its loop sent last. Two scripts of one loop that run at the same time (a detached one) are
// not told apart: the later one gets the calls.
//
// What it draws, each a setting (`ModsSettings.codemode`): one line per row (`side`, `paths`, `probes`), a script of
// `foldAt` or more calls folded to one summary row with `show` (`fold`), `×n` on the n-th identical call
// (`repeatAt`, never on an earlier row) and a band chip for it, the script on the spinner line, and a script that
// threw as one red line (`errors`). A Write, an Edit, an Agent or a question always draws as its own row and splits
// the fold in two (`breaks`): the summary above it counts the calls before it, and `show` lists them. It also hands a loop one note when its one-line Read probes keep missing
// (`hint`). Each of these is a `tools metrics` event (`agent-context / codemode.intervention`), written in
// batches off the tool call's path.
import type {
    ElementTable,
    EngineInterface,
    HookStream,
    RenderElement,
    ToolCallInput,
    TurnStepChunk,
    TurnStepResult,
} from "claude-code";
import { atom, read, update } from "claude-code";
import type { OpenScripts, ScriptCall, ScriptFacts, ScriptPart } from "../types";
import { askOnRow } from "./ask-row";
import { PAINT_COLORS, type PaintSpan, paintLines } from "./code-paint";
import { moreLinesButton } from "./context-ledger";
import { type Hunk, hunksOf, mergeHunks } from "./hunks";
import { grouped, shownPath } from "./line-fold";
import { CODEMODE_DEFINITION, METRICS_SPOOL_VERSION, type SpoolEvent, spoolEvents } from "./metrics";
import { noteRedraw } from "./render-profile";
import type { ModsSettings } from "./settings";
import { appendJsonl, type Host, isRecord, logMod } from "./shared";
import { callTimeText, toolTimeClock } from "./tool-time";

type CodeSettings = ModsSettings["codemode"];

/** The id prefix of a script's call (`SCRIPT_CALL_PREFIX` in register.tsx). */
export const SCRIPT_CALL = "repl_";
/** The id prefix of the row a script that threw leaves. */
export const SCRIPT_ERROR = "repl-error-";
/** The tool the model writes a script with. */
const SCRIPT_TOOL = "REPL";
const MAX_CALLS = 400;
const MAX_SCRIPTS = 200;
/** How often a script's state is written before a write that keeps failing is given up. */
const STATE_WRITE_TRIES = 3;
/** A loop gets the hint after this many one-line Read probes on files that do not exist. */
export const HINT_AFTER = 3;

export const openScripts = atom({ plugin: "genesis-tools-mods", key: "openScripts" } as const, [] as OpenScripts);

export const codeOpen = atom({ plugin: "genesis-tools-mods", key: "codeOpen" } as const, [] as OpenScripts);
/** The script ids whose whole code the person opened with `more lines`; the newest 200. */
export const codeMore = atom({ plugin: "genesis-tools-mods", key: "codeMore" } as const, [] as OpenScripts);

/** The script calls whose result the person opened with a click on the row; the newest 200. */
export const resultOpen = atom({ plugin: "genesis-tools-mods", key: "resultOpen" } as const, [] as OpenScripts);

/** The opened results the person asked to see whole (`more lines`, `whole output`); the newest 200. */
export const resultWhole = atom({ plugin: "genesis-tools-mods", key: "resultWhole" } as const, [] as OpenScripts);

/** Each script's code by script id, the newest MAX_SCRIPTS, for the `code` button; empty after a reload. */
const codes = new Map<string, { description: string; code: string }>();
/** The last revision written for a script's facts (`codeRev`); it starts at the load time, so a reload repeats none. */
let revision = Date.now();

/** Each script's lead row (script id to call id), the newest 200. */
export const leadRows = atom({ plugin: "genesis-tools-mods", key: "leadRows" }, {} as Record<string, string>);

/** The script each loop sent last: `main` or a subagent's id. */
const sent = new Map<string, { id: string; description: string; code: string }>();
/** Every script seen this session (the newest MAX_SCRIPTS), the truth the state members mirror. */
const scripts = new Map<string, ScriptFacts>();
/** Per script, the call noted last: past `MAX_CALLS` the last kept row is not the call before this one. */
const lastCalls = new Map<string, ScriptCall>();
/** Per script, how often each tool and input ran. */
const seen = new Map<string, Map<string, { count: number; label: string }>>();
/** Per loop, the failed one-line probes, whether the loop had its hint, and whether one is being handed to it. */
const probes = new Map<string, { missing: number; names: string[]; hinted: boolean; asking: boolean }>();
const writes = new Map<string, { running: Promise<void>; dirty: boolean }>();
/** Hints and metrics lines still being written (tests wait for them). */
const pending = new Set<Promise<void>>();

function track(work: Promise<void>): void {
    pending.add(work);
    void work.finally(() => pending.delete(work));
}
/** The settings of the last call, for the spinner line, which draws without waiting. */
let spinnerOn = false;

export function loopOf(agentId: string | undefined): string {
    return agentId ?? "main";
}

/** The facts of a script by id, as last noted; for the spinner line and tests. */
export function scriptFacts(id: string): ScriptFacts | undefined {
    return scripts.get(id);
}

/**
 * The script a call of a script belongs to, also for a call past the rows a script keeps (`MAX_CALLS`); undefined for
 * any other call or before the mod saw it.
 */
export function scriptOfCall(callId: string): ScriptFacts | undefined {
    const id = callIndex.get(callId);

    return id === undefined ? undefined : scripts.get(id);
}

/** Forgets every script: a test starts clean. */
export function forgetScripts(): void {
    sent.clear();
    scripts.clear();
    seen.clear();
    lastCalls.clear();
    probes.clear();
    writes.clear();
    leads.clear();
    callPart.clear();
    runOutputs.clear();
    headerHolders.clear();
    codes.clear();
    callIndex.clear();
    cwdHeld = undefined;
    callOutputs.clear();
    resultLineCounts.clear();
    wholeResults.clear();
    wholeErrors.clear();
}

/**
 * The output the first edit of a run draws: the run's edits as one diff, from the file before the first edit to the
 * file after the last one (`mergeHunks`), so a line shows once and not once per step. An edit whose result the mod did
 * not keep (a reload) adds nothing.
 */
export function runOutput(callId: string, output: unknown): unknown {
    const id = callIndex.get(callId);
    const facts = id ? scripts.get(id) : undefined;
    const members = facts?.calls.filter((item) => item.runOf === callId) ?? [];

    // The same rule as `runDraws`: once the run head's own result is dropped, every edit of the run draws its own
    // row, so the head must not draw their changes too.
    if (members.length === 0 || !holdsPatch(callId) || !isRecord(output) || !Array.isArray(output.structuredPatch)) {
        return output;
    }

    const joined = members.flatMap((member) => {
        const held = runOutputs.get(member.id);

        return isRecord(held) && Array.isArray(held.structuredPatch) ? [held.structuredPatch] : [];
    });

    if (joined.length === 0) {
        return output;
    }

    // Steps that do not read as hunks, or that do not fit each other (another writer changed the file between two
    // edits), draw one after another.
    const steps = [output.structuredPatch, ...joined].map(hunksOf);
    const merged = steps.every((step): step is Hunk[] => step !== undefined) ? mergeHunks(steps) : undefined;

    return { ...output, structuredPatch: merged ?? [...output.structuredPatch, ...joined.flat()] };
}

/** Whether the mod kept this edit's result and it reads as a patch. */
function holdsPatch(callId: string): boolean {
    const held = runOutputs.get(callId);

    return isRecord(held) && Array.isArray(held.structuredPatch);
}

/** Whether the first edit of a run draws this edit's change: the mod kept both results, and both read as a patch. */
function runDraws(call: ScriptCall): boolean {
    return call.runOf !== undefined && holdsPatch(call.runOf) && holdsPatch(call.id);
}

/** A failure the person has to see: any failed call but a one-line probe that found no file. */
export function showsFailure(call: ScriptCall): boolean {
    return call.failed && !(call.probe && call.missing);
}

/**
 * The calls of a group line the mod unfolded itself (`isScriptGroup`). Claude Code passes the group's `isExpanded` on
 * to each row and result, so without this the rows read the mod's unfold as the person's ctrl+o and stop folding.
 */
const unfoldedByMod = new Set<string>();

/** Notes a group line's calls: unfolded by the mod (`true`) or by Claude Code itself (`false`, ctrl+o). */
export function noteUnfolded(ids: ReadonlyArray<string | undefined>, byMod: boolean): void {
    for (const id of ids) {
        if (!id) {
            continue;
        }

        if (byMod) {
            unfoldedByMod.add(id);
        } else {
            unfoldedByMod.delete(id);
        }
    }

    while (unfoldedByMod.size > MAX_CALLS * 4) {
        const oldest = unfoldedByMod.values().next().value;

        if (oldest === undefined) {
            break;
        }

        unfoldedByMod.delete(oldest);
    }
}

/** True when the person opened the row (ctrl+o, `--verbose`), not when the mod unfolded its group line. */
export function openedByPerson(props: { tool_use_id: string; isExpanded?: boolean }): boolean {
    return props.isExpanded === true && !unfoldedByMod.has(props.tool_use_id);
}

/** Whether every call of a group line is a call of a code-mode script the mod knows: such a group unfolds to rows. */
export function isScriptGroup(calls: ReadonlyArray<{ tool_use_id?: string }>): boolean {
    return calls.length > 0 && calls.every((item) => item.tool_use_id !== undefined && callIndex.has(item.tool_use_id));
}

/** A loop sent a script (`turn.step`); its calls from now on belong to it. */
export function noteScriptSent(loop: string, id: string, input?: { description?: string; code?: string }): void {
    const script = { id, description: input?.description ?? "", code: input?.code ?? "" };
    sent.set(loop, script);
    codes.delete(id);
    codes.set(id, script);

    for (const old of codes.keys()) {
        if (codes.size <= MAX_SCRIPTS) {
            break;
        }

        codes.delete(old);
    }
}

/**
 * Passes a model stream on unchanged and notes the first REPL call it names, with its description and code once the
 * arguments are whole. Only a tool chunk and its input chunks are read; every chunk goes on as it came.
 *
 * A step that sends two scripts (a script, then a short check) runs them one after the other, and the mod cannot
 * hear where the first ends, so the calls of both count under the first: the one with the work and the description.
 * Noting the last one instead put a 16-call script under a one-line `throw` with no description (live test,
 * 2026-12-07).
 */
export async function* scriptStep(
    stream: HookStream<TurnStepChunk, TurnStepResult | undefined>,
    loop: string
): AsyncGenerator<TurnStepChunk, TurnStepResult | undefined> {
    const calls = new Map<number, { id: string; json: string }>();

    for await (const chunk of stream) {
        if (chunk.kind === "tool" && chunk.name === SCRIPT_TOOL) {
            if (calls.size === 0) {
                noteScriptSent(loop, chunk.id);
            }

            calls.set(chunk.index, { id: chunk.id, json: "" });
        } else if (chunk.kind === "input") {
            const held = calls.get(chunk.index);

            if (held) {
                held.json += chunk.json;
            }
        }

        yield chunk;
    }

    const first = [...calls.entries()].sort(([a], [b]) => a - b)[0]?.[1];

    if (first) {
        noteScriptSent(loop, first.id, scriptInput(first.json));
    }

    return stream.result;
}

function scriptInput(json: string): { description?: string; code?: string } {
    try {
        const value: unknown = JSON.parse(json);

        if (!isRecord(value)) {
            return {};
        }

        return {
            description: typeof value.description === "string" ? value.description : undefined,
            code: typeof value.code === "string" ? value.code : undefined,
        };
    } catch {
        // Arguments cut off mid-stream: the script keeps an empty description.
        return {};
    }
}

/** The tool's arguments of a call, without the envelope keys. */
function argsOf(e: ToolCallInput): Record<string, unknown> {
    const {
        tool: _tool,
        tool_use_id: _id,
        agentId: _agent,
        requestMeta: _meta,
        ...rest
    } = e as ToolCallInput & Record<string, unknown>;

    return rest;
}

/** What a call did, in one short line: `date +%H:%M`, `src/a.ts`. */
export function callLabel(tool: string, args: Record<string, unknown>): string {
    const main = [
        args.command,
        args.file_path,
        args.path,
        args.pattern,
        args.url,
        args.query,
        args.skill,
        args.to,
        args.task_id,
        args.description,
    ].find((value): value is string => typeof value === "string" && value.trim() !== "");
    const text = (main ?? JSON.stringify(args)).replace(/\s+/g, " ").trim();
    const isPath = main !== undefined && (main === args.file_path || main === args.path);

    // A path is never cut (Martin, 2026-12-07); a long command is.
    return !isPath && text.length > 160 ? `${text.slice(0, 160)}…` : text || tool;
}

/** The tools that always draw as a row of their own and split a script's fold (`breaks`). */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Edits that join a run: the same file, one after another, draw as one row (Martin, 2026-12-07). */
const RUN_TOOLS = new Set(["Edit", "MultiEdit"]);
/** The result of each edit of a run, by call id, for the run's first row (`runOutput`); the newest 400. */
const runOutputs = new Map<string, unknown>();
const SHOWN_TOOLS = new Set([...WRITE_TOOLS, "Agent", "AskUserQuestion"]);

/** Whether a call of this tool breaks the fold: it draws as its own row, and the calls after it fold apart. */
export function breaksFold(tool: string, breaks: CodeSettings["breaks"]): boolean {
    if (breaks === "none") {
        return false;
    }

    return breaks === "writes" ? WRITE_TOOLS.has(tool) : SHOWN_TOOLS.has(tool);
}

function newPart(): ScriptPart {
    return { total: 0, failed: 0, probes: 0, missing: 0, missingNames: [], byTool: {} };
}

/** The counts of a part of a script; a script noted before parts existed is one part. */
function partOf(facts: ScriptFacts, index: number): ScriptPart {
    facts.segments ??= [];

    while (facts.segments.length <= index) {
        facts.segments.push(newPart());
    }

    return facts.segments[index] as ScriptPart;
}

/** Takes a call back out of its script's counts, its failure and its missing file too when it already ended. */
function unnote(facts: ScriptFacts, call: ScriptCall): void {
    facts.calls = facts.calls.filter((item) => item !== call);
    const failed = call.done && call.failed ? 1 : 0;
    const missing = call.done && call.missing ? 1 : 0;
    const part = call.breaks ? undefined : partOf(facts, call.segment ?? 0);
    callIndex.delete(call.id);
    callPart.delete(call.id);

    for (const held of part ? [facts, part] : [facts]) {
        held.total -= 1;
        held.byTool[call.tool] = Math.max(0, (held.byTool[call.tool] ?? 1) - 1);
        held.probes -= call.probe ? 1 : 0;
        held.failed -= failed;
        held.missing -= missing;

        // Its path stays named only while another kept probe of it, among the calls these counts are of, also found
        // no file.
        const stillMissed = facts.calls.some(
            (item) =>
                item.missing &&
                item.path === call.path &&
                (held === facts || (!item.breaks && (item.segment ?? 0) === (call.segment ?? 0)))
        );

        if (missing && call.path && !stillMissed) {
            held.missingNames = held.missingNames.filter((name) => name !== call.path);
        }
    }
}

/** A Read of 1 or 2 lines: the way a script checks that a file exists. */
export function isProbe(tool: string, args: Record<string, unknown>): boolean {
    return tool === "Read" && typeof args.limit === "number" && args.limit <= 2;
}

function baseName(path: unknown): string {
    return typeof path === "string" ? (path.split(/[\\/]/).pop() ?? path) : "";
}

/** What the notes need from the engine; register.tsx builds it from `$`, a test from fakes. */
export interface NoteContext {
    host: Host;
    settings: ModsSettings;
    /** Mirror a call's script and a script's facts into session state, which redraws its rows; absent in tests. */
    setCall?: (callId: string, scriptId: string) => Promise<unknown>;
    setScript?: (facts: ScriptFacts) => Promise<unknown>;
    /** Hands the loop a note (`$.session.append`); resolves the refusal's text, or undefined once it is queued. */
    append: (text: string, agentId: string | undefined) => Promise<string | undefined>;
}

/** The note context of a hook's `$`. */
export function noteContext($: EngineInterface, host: Host, settings: ModsSettings): NoteContext {
    return {
        host,
        settings,
        setCall: (callId, scriptId) =>
            $.state.set({ plugin: "genesis-tools-mods", key: "codeCall", id: callId }, scriptId),
        setScript: async (facts) => {
            await $.state.set({ plugin: "genesis-tools-mods", key: "codeScript", id: facts.id }, facts);
            revision += 1;

            // What a row of the script reads while the mod holds its facts (`planRow`): a number, not the facts.
            return $.state.set({ plugin: "genesis-tools-mods", key: "codeRev", id: facts.id }, revision);
        },
        append: async (text, agentId) => {
            const result = await $.session.append({
                message: { type: "user", content: [{ type: "text", text }] },
                ...(agentId === undefined ? {} : { agentId }),
            });

            return isRecord(result) && typeof result.deny === "string" ? result.deny : undefined;
        },
    };
}

/**
 * A call of a script starts: it joins the script its loop sent last. The facts change in memory now; the state
 * members that redraw the rows are written behind the call (`persist`), so the call never waits on them.
 * Undefined for a call that is no script's, or while the mod is off.
 */
export function noteScriptCall(ctx: NoteContext, e: ToolCallInput): ScriptCall | undefined {
    const id = e.tool_use_id;
    spinnerOn = ctx.settings.codemode.enabled && ctx.settings.codemode.spinner;

    if (!ctx.settings.codemode.enabled || id === undefined || !id.startsWith(SCRIPT_CALL)) {
        return undefined;
    }

    const loop = loopOf(e.agentId);
    const script = sent.get(loop);

    if (!script) {
        return undefined;
    }

    const args = argsOf(e);
    const facts = scripts.get(script.id) ?? newFacts(script.id, loop, script.description);
    facts.description ||= script.description;

    if (facts.code === undefined && script.code) {
        Object.assign(facts, keptCode(script.code));
    }

    const path = typeof args.file_path === "string" ? args.file_path : undefined;
    const probe = isProbe(e.tool, args);
    const previous = lastCalls.get(script.id) ?? facts.calls.at(-1);
    // `edit(path, [...])` sends one Edit per change: the run of edits of one file is one row, the first one. A first
    // edit that failed has no patch to draw the run with, so the next edit starts no run on it and draws its own row.
    const head =
        RUN_TOOLS.has(e.tool) &&
        path !== undefined &&
        previous &&
        RUN_TOOLS.has(previous.tool) &&
        previous.path === path
            ? previous.runOf === undefined
                ? previous
                : facts.calls.find((item) => item.id === previous.runOf)
            : undefined;
    const runHead = head && !(head.done && head.failed) ? head.id : undefined;
    const segment = runHead ? (previous?.segment ?? 0) : (facts.breaks ?? 0);

    // `file().text()` sends a one-line Read and the Read of the file: the model asked for one read, so it counts once.
    if (
        e.tool === "Read" &&
        previous?.tool === "Read" &&
        previous.path === path &&
        previous.probe !== probe &&
        (previous.segment ?? 0) === segment
    ) {
        if (probe) {
            return undefined;
        }

        unnote(facts, previous);
    }

    const breaks = breaksFold(e.tool, ctx.settings.codemode.breaks);
    const counts = seen.get(script.id) ?? new Map<string, { count: number; label: string }>();
    seen.set(script.id, counts);
    const key = `${e.tool} ${JSON.stringify(args)}`;
    const label = callLabel(e.tool, args);
    const held = counts.get(key) ?? { count: 0, label };
    held.count += 1;
    counts.set(key, held);
    const call: ScriptCall = {
        id,
        tool: e.tool,
        nth: held.count,
        probe,
        failed: false,
        done: false,
        segment,
        label,
        breaks,
        ...(path ? { path } : {}),
        ...(runHead ? { runOf: runHead } : {}),
    };

    facts.total += 1;
    facts.byTool[e.tool] = (facts.byTool[e.tool] ?? 0) + 1;
    lastCalls.set(script.id, call);

    if (facts.calls.length < MAX_CALLS) {
        facts.calls.push(call);
    }

    if (call.probe) {
        facts.probes += 1;
    }

    if (held.count >= 2 && held.count > (facts.topRepeat?.count ?? 0)) {
        facts.topRepeat = { label: held.label, count: held.count };
    }

    const part = breaks ? undefined : partOf(facts, segment);

    if (breaks) {
        // An edit that joins a run ends no new part: the run is one row.
        facts.breaks = runHead ? (facts.breaks ?? 0) : segment + 1;
    } else if (part) {
        part.total += 1;
        part.byTool[e.tool] = (part.byTool[e.tool] ?? 0) + 1;
        part.probes += probe ? 1 : 0;

        if (held.count >= 2 && held.count > (part.topRepeat?.count ?? 0)) {
            part.topRepeat = { label: held.label, count: held.count };
        }
    }

    const code = ctx.settings.codemode;
    const events: SpoolEvent[] = [];

    if (code.repeatAt > 0 && held.count === code.repeatAt) {
        // No label: it holds the command, path or URL of the call, which can carry a credential.
        events.push(eventOf(loop, { kind: "repeat", tool: e.tool, detail: null, value: held.count }));
    }

    if (code.fold === "auto" && part?.total === code.foldAt) {
        events.push(eventOf(loop, { kind: "fold", tool: null, detail: null, value: facts.total }));
    }

    remember(facts);
    callIndex.set(id, script.id);
    callPart.set(id, segment);
    persist(ctx, facts, { call: id, segment });
    track(spool(ctx.host, events));

    return call;
}

/** How a call of a script ended: whether it failed, whether a hook denied it, and its result. */
export interface CallOutcome {
    failed: boolean;
    denied?: boolean;
    output?: unknown;
}

/** Whether a failed Read's result says the file is not there; a denial or another read error says nothing of it. */
function saysMissing(output: unknown): boolean {
    const text = typeof output === "string" ? output : JSON.stringify(output ?? "");

    return /does not exist|no such file|ENOENT/i.test(text);
}

/** A call of a script ended; a one-line probe that found no file counts toward its loop's hint. */
export function noteScriptCallEnd(args: {
    ctx: NoteContext;
    event: ToolCallInput;
    call: ScriptCall;
    outcome: CallOutcome;
}): void {
    const { ctx, event: e, call, outcome } = args;
    const { failed, output } = outcome;
    const facts = scriptOfCall(call.id);
    const missing = call.probe && failed && outcome.denied !== true && saysMissing(output);
    call.done = true;
    call.failed = failed;

    if (missing) {
        call.missing = true;
    }

    if (RUN_TOOLS.has(call.tool) && output !== undefined) {
        runOutputs.set(call.id, output);

        for (const old of runOutputs.keys()) {
            if (runOutputs.size <= MAX_CALLS) {
                break;
            }

            runOutputs.delete(old);
        }
    }

    if (!failed && output !== undefined && (typeof output === "string" || RESULT_TEXT.has(call.tool))) {
        keepNewest(callOutputs, call.id, output, MAX_CALLS);
    }

    if (!facts) {
        return;
    }

    const loop = facts.loop;
    const events: SpoolEvent[] = [];
    const part = call.breaks ? undefined : partOf(facts, call.segment ?? 0);

    if (failed) {
        facts.failed += 1;

        if (part) {
            part.failed += 1;
        }
    }

    if (call.probe) {
        const args = argsOf(e);
        const state = probes.get(loop) ?? { missing: 0, names: [], hinted: false, asking: false };
        probes.set(loop, state);
        events.push(
            eventOf(loop, {
                kind: "probe",
                tool: "Read",
                detail: missing ? "missing" : failed ? "failed" : "found",
                value: 1,
                hinted: state.hinted,
            })
        );

        if (missing) {
            facts.missing += 1;
            const name = baseName(args.file_path);
            const whole = typeof args.file_path === "string" ? args.file_path : "";

            for (const held of part ? [facts, part] : [facts]) {
                held.missing += held === part ? 1 : 0;

                if (held.missingNames.length < 3 && whole && !held.missingNames.includes(whole)) {
                    held.missingNames.push(whole);
                }
            }

            state.missing += 1;

            if (state.names.length < 3 && name && !state.names.includes(name)) {
                state.names.push(name);
            }

            // One note per loop: a note the loop did not get (refused, or the append threw) is tried again by the
            // next probe that finds no file.
            if (
                ctx.settings.codemode.hint === "once" &&
                !state.hinted &&
                !state.asking &&
                state.missing >= HINT_AFTER
            ) {
                state.asking = true;
                track(
                    giveHint({ ctx, loop, missing: state.missing, names: state.names }).then((given) => {
                        state.asking = false;
                        state.hinted = given;
                    })
                );
            }
        }
    }

    persist(ctx, facts, {});
    track(spool(ctx.host, events));
}

/** The note a loop gets once its probes keep missing. */
export function hintText(missing: number, names: readonly string[]): string {
    const example = names.length > 0 ? ` (${names.join(", ")})` : "";

    return [
        "Code-mode note from the genesis-tools-mods plugin: " +
            missing +
            " one-line Read probes in your scripts hit files that do not exist" +
            example +
            ".",
        "To find files, run one Glob (or one `ls` / `rg --files` through the shell) in the script and read only the hits.",
        "Each guessed path costs a tool call and a row on the person's screen. This note comes once.",
    ].join(" ");
}

/** Hands the loop its note; true once the note is queued, false when it was refused or the append threw. */
async function giveHint(args: {
    ctx: NoteContext;
    loop: string;
    missing: number;
    names: readonly string[];
}): Promise<boolean> {
    const { ctx, loop, missing, names } = args;
    const text = hintText(missing, names);

    try {
        const denied = await ctx.append(text, loop === "main" ? undefined : loop);
        await logMod(ctx.host, "codemode", { event: "hint", loop, missing, denied }).catch(() => undefined);

        // Undefined is the only success: a refusal with no words in it is still a refusal.
        if (denied !== undefined) {
            return false;
        }

        await spool(ctx.host, [
            eventOf(loop, {
                kind: "hint",
                tool: null,
                detail: "probes",
                value: text.length,
                context: { text, approxTokens: Math.ceil(text.length / 4) },
            }),
        ]);

        return true;
    } catch (error) {
        await logMod(ctx.host, "codemode", { event: "hint-failed", loop, error: String(error) }).catch(() => undefined);

        return false;
    }
}

let sessionId = "";

function eventOf(
    loop: string,
    part: {
        kind: string;
        tool: string | null;
        detail: string | null;
        value: number;
        hinted?: boolean;
        context?: unknown;
    }
): SpoolEvent {
    return {
        v: METRICS_SPOOL_VERSION,
        project: CODEMODE_DEFINITION.define.project,
        metric: CODEMODE_DEFINITION.define.metric,
        at: Date.now(),
        value: part.value,
        dims: {
            session: sessionId,
            agent: loop,
            kind: part.kind,
            tool: part.tool,
            detail: part.detail,
            hinted: part.hinted ?? null,
        },
        ...(part.context === undefined ? {} : { context: part.context }),
    };
}

/** The events into the metrics spool, queued with the mods' other lines; never awaited by a tool call. */
async function spool(host: Host, events: SpoolEvent[]): Promise<void> {
    if (events.length === 0) {
        return;
    }

    try {
        sessionId ||= await host.sessionId();

        for (const event of events) {
            event.dims.session = sessionId;
        }

        const home = (await host.env("GENESIS_TOOLS_HOME")) ?? (await host.env("HOME"));

        if (!home) {
            return;
        }

        await spoolEvents({
            append: (to, record) => appendJsonl(host, to, record),
            report: ({ error, ...failure }) =>
                logMod(host, "codemode", { event: "metrics-failed", ...failure, error: String(error) }),
            home,
            definition: CODEMODE_DEFINITION,
            events,
            at: Date.now(),
        });
    } catch (error) {
        await logMod(host, "codemode", { event: "metrics-failed", error: String(error) }).catch(() => undefined);
    }
}

function newFacts(id: string, loop: string, description: string): ScriptFacts {
    return {
        id,
        loop,
        at: toolTimeClock.now(),
        description,
        total: 0,
        failed: 0,
        probes: 0,
        missing: 0,
        missingNames: [],
        byTool: {},
        calls: [],
        breaks: 0,
        segments: [],
    };
}

/** Which script each call belongs to, for the rows and the spinner without a scan. */
const callIndex = new Map<string, string>();
/** The part of its script each call belongs to. */
const callPart = new Map<string, number>();

function remember(facts: ScriptFacts): void {
    if (!scripts.has(facts.id)) {
        scripts.set(facts.id, facts);

        while (scripts.size > MAX_SCRIPTS) {
            const oldest = scripts.keys().next().value;

            if (oldest === undefined) {
                break;
            }

            scripts.delete(oldest);
            seen.delete(oldest);
            lastCalls.delete(oldest);

            // Its calls leave the indexes too, which would otherwise grow with every call ever made. A row of such a
            // call finds its script in session state (`planRow`).
            for (const [call, script] of callIndex) {
                if (script === oldest) {
                    callIndex.delete(call);
                    callPart.delete(call);
                }
            }
        }
    }
}

/**
 * Mirrors a script's facts into session state, which redraws its rows and survives a reload of the mod. One write
 * runs at a time per script; changes while it runs are written once after it.
 */
function persist(ctx: NoteContext, facts: ScriptFacts, change: { call?: string; segment?: number }): void {
    const { setCall, setScript } = ctx;

    if (change.call && setCall) {
        // `<script id>#<part>`: a row drawn after a reload of the mod still finds its part.
        void setCall(change.call, `${facts.id}#${change.segment ?? 0}`).catch((error: unknown) =>
            logMod(ctx.host, "codemode", { event: "state-failed", error: String(error) })
        );
    }

    if (!setScript) {
        return;
    }

    const held = writes.get(facts.id);

    if (held) {
        held.dirty = true;
        return;
    }

    const entry = { running: Promise.resolve(), dirty: false };
    writes.set(facts.id, entry);
    entry.running = (async () => {
        let failures = 0;

        try {
            do {
                entry.dirty = false;

                try {
                    await setScript(structuredClone(facts));
                } catch (error) {
                    failures += 1;
                    await logMod(ctx.host, "codemode", {
                        event: "state-failed",
                        attempt: failures,
                        error: String(error),
                    }).catch(() => undefined);
                    // The facts in memory are the newest, a call's end included: write them again, a few times at most.
                    entry.dirty = failures < STATE_WRITE_TRIES;
                }
            } while (entry.dirty);

            if (failures < STATE_WRITE_TRIES && facts.loop === "main" && facts.topRepeat) {
                ctx.host.redraw("codemode");
            }
        } catch (error) {
            await logMod(ctx.host, "codemode", { event: "state-failed", error: String(error) }).catch(() => undefined);
        } finally {
            writes.delete(facts.id);
        }
    })();
}

/** Waits for every state write (tests). */
export async function settledScripts(): Promise<void> {
    while (writes.size > 0 || pending.size > 0) {
        await Promise.all([...[...writes.values()].map((entry) => entry.running), ...pending]);
    }
}

/**
 * The spinner's words for a call of a script: `script "Read env" · 5 calls, 2 failed`; undefined for any other call or
 * while `mods.codemode.spinner` is off.
 */
export function spinnerScriptLabel(callId: string): string | undefined {
    if (!spinnerOn) {
        return undefined;
    }

    const id = callIndex.get(callId);
    const facts = id ? scripts.get(id) : undefined;

    if (!facts) {
        return undefined;
    }

    const name = facts.description ? `"${cut(facts.description, 40)}"` : "";
    const failed = facts.failed > 0 ? `, ${facts.failed} failed` : "";

    return `${(`script ${name}`).trim()} · ${facts.total} ${facts.total === 1 ? "call" : "calls"}${failed}`;
}

function cut(text: string, max: number): string {
    const one = text.replace(/\s+/g, " ").trim();

    return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** `Read 7, Bash 4`: the tools of a script, most used first. */
function toolsText(byTool: Record<string, number>): string {
    return Object.entries(byTool)
        .sort((a, b) => b[1] - a[1])
        .map(([tool, count]) => `${tool} ${count}`)
        .join(", ");
}

/** The summary of a folded part of a script: what it called, what failed, its top repeat. Paths are whole. */
export function summaryText(
    facts: ScriptPart,
    repeatAt: number,
    showPath: (path: string) => string = (path) => path
): string {
    const parts = [`${grouped(facts.total)} ${facts.total === 1 ? "call" : "calls"}: ${toolsText(facts.byTool)}`];

    if (facts.probes > 0) {
        const names = facts.missingNames.length > 0 ? `: ${facts.missingNames.map(showPath).join(", ")}` : "";
        parts.push(`${facts.probes} probes${facts.missing > 0 ? ` (${facts.missing} missing${names})` : ""}`);
    }

    if (facts.failed > facts.missing) {
        parts.push(`${facts.failed - facts.missing} failed`);
    }

    if (repeatAt > 0 && facts.topRepeat && facts.topRepeat.count >= repeatAt) {
        parts.push(`${facts.topRepeat.label} ×${facts.topRepeat.count}`);
    }

    return parts.join(" · ");
}

export interface RowProps {
    tool_use_id: string;
    tool: string;
    input: unknown;
    isRunning: boolean;
    isErrored: boolean;
    isExpanded?: boolean;
    output?: unknown;
}

/** How a row of a script draws: hidden, the summary, or the engine's row (one line) with its marks. */
export type RowPlan =
    | { kind: "hidden" }
    | { kind: "summary"; facts: ScriptFacts; part: ScriptPart; segment: number; call?: ScriptCall; open: boolean }
    | {
          kind: "row";
          facts: ScriptFacts;
          part: ScriptPart;
          segment: number;
          call: ScriptCall | undefined;
          first: boolean;
          open: boolean;
          folded: boolean;
      };

/** The script's lead row by id, the first row a drawn row claimed; for tests and a reload. */
const leads = new Map<string, string>();

/**
 * The row of a script that carries its summary, `hide` and `[ask]`: the earliest call Claude Code drew as a row of
 * its own. Claude Code folds a run of Read, Grep, Glob and Bash calls into one group line that no row hook sees, so a
 * script's first call is often no row at all; the summary there would never show while the script's other rows hide.
 * A row drawn folded (`claim`) takes the lead when it comes before the one that has it; the ctrl+o transcript, which
 * draws every call as a row, takes nothing.
 */
async function leadRow(
    $: EngineInterface,
    args: { facts: ScriptFacts; segment: number; props: RowProps; claim: boolean }
): Promise<string | undefined> {
    const { facts, segment, props, claim } = args;
    // Each part of a script has its own lead: `<script id>#<part>`.
    const key = `${facts.id}#${segment}`;
    // The lead in memory is the newest; the session state's is read once, after a reload of the mod.
    let current = leads.get(key);

    if (current === undefined) {
        current = (await read($, leadRows))[key];

        if (current !== undefined) {
            leads.set(key, current);
        }
    }

    if (!claim || openedByPerson(props)) {
        return current;
    }

    const order = (id: string | undefined) => {
        const at = facts.calls.findIndex((item) => item.id === id);

        return at < 0 ? Number.MAX_SAFE_INTEGER : at;
    };

    if (current !== undefined && order(current) <= order(props.tool_use_id)) {
        return current;
    }

    leads.set(key, props.tool_use_id);
    await update($, leadRows, (all) =>
        Object.fromEntries([...Object.entries(all).filter(([id]) => id !== key), [key, props.tool_use_id]].slice(-200))
    ).catch(() => undefined);

    // A row that held the lead must draw again, hidden. A write from inside a draw does not redraw the rows that
    // read it (seen in the plugin test kit, 2026-12-07), so ask once; a lead moves at most once per row drawn.
    if (current !== undefined) {
        noteRedraw("codemode.leadRow");
        $.ui.invalidate("ui.render");
    }

    return props.tool_use_id;
}

/** Takes a script read from session state into the mod's memory (after a reload), so its rows read the state once. */
function recall(held: ScriptFacts): ScriptFacts {
    // The state's value is not the mod's to change, and a later call of the script changes the facts in memory.
    const facts = scripts.get(held.id) ?? structuredClone(held);
    remember(facts);

    for (const call of facts.calls) {
        callIndex.set(call.id, facts.id);
        callPart.set(call.id, call.segment ?? 0);
    }

    return facts;
}

/** Reads the script of a row from session state; the read makes the row redraw when the script changes. */
export async function planRow(
    $: EngineInterface,
    props: RowProps,
    code: CodeSettings,
    options: { claim?: boolean } = {}
): Promise<RowPlan | undefined> {
    const id = props.tool_use_id;
    let scriptId = callIndex.get(id);
    let linkedPart: string | undefined;

    if (scriptId === undefined) {
        // After a reload of the mod its memory is empty, and the session state still links the call to its script.
        const link = await $.state.get({ plugin: "genesis-tools-mods", key: "codeCall", id }).catch(() => undefined);
        [scriptId, linkedPart] = typeof link?.value === "string" ? link.value.split("#") : [];
    }

    if (!scriptId) {
        return undefined;
    }

    // A read of session state makes the row draw again when its script changes. While the mod holds the script the
    // row reads only its revision, a number: the facts carry up to 64 KB of code, and every row of a script read
    // them on every draw (the plan was 62% of a row's draw time, measured over 3 hours on 2026-12-15). A script the
    // mod no longer holds is read from the state once and kept, so its other rows find it in memory.
    let facts = scripts.get(scriptId);
    // The two answers a row waits for on every draw, asked at once: one after the other they were most of its time.
    const opened = read($, openScripts);
    // A row that returns early leaves this answer behind; one that waits for it below still sees its error.
    opened.catch(() => undefined);

    if (facts) {
        await $.state.get({ plugin: "genesis-tools-mods", key: "codeRev", id: scriptId }).catch(() => undefined);
    } else {
        const held = await $.state
            .get({ plugin: "genesis-tools-mods", key: "codeScript", id: scriptId })
            .catch(() => undefined);
        facts = held?.value && typeof held.value === "object" ? recall(held.value) : undefined;
    }

    if (!facts) {
        return undefined;
    }

    const call = facts.calls.find((item) => item.id === props.tool_use_id);

    // An edit that joined a run draws nothing while the run's first row draws its change. Until both results are kept
    // (the edit still runs), and after a reload of the mod or once its result was dropped, it draws its own row.
    if (call?.runOf && !call.failed && !props.isErrored && !openedByPerson(props) && runDraws(call)) {
        return { kind: "hidden" };
    }

    const segment = call?.segment ?? callPart.get(props.tool_use_id) ?? (linkedPart ? Number(linkedPart) : 0);
    // A call that breaks the fold (an Agent, a Write) counts in no part. Its part is the calls before it, and a part
    // that has none draws no summary: a script of five Agent calls drew "5 calls: Agent 5 · show" above each of them,
    // whose `show` listed nothing (2026-12-09). Only a script noted before parts existed is one part.
    const part: ScriptPart = facts.segments?.[segment] ?? (call?.breaks ? newPart() : facts);
    const lead = await leadRow($, { facts, segment, props, claim: options.claim === true });
    const first = lead === props.tool_use_id;
    const open = (await opened).includes(scriptId);
    const folded =
        !openedByPerson(props) &&
        part.total > 0 &&
        (code.fold === "always" || (code.fold === "auto" && part.total >= code.foldAt));
    const row = { kind: "row", facts, part, segment, call, first, open, folded } as const;

    // A call that breaks the fold (a Write) always draws; as its part's first row it carries the summary above it.
    if (!folded || call?.breaks) {
        return row;
    }

    if (first) {
        return { kind: "summary", facts, part, segment, call, open };
    }

    // A failed call stays visible under the summary; `show` lists the others in the summary. A one-line probe that
    // found no file is no failure: the summary names its path (a poll for a file drew one red row per try, 2026-12-07).
    // A probe a hook denied, or one that failed another way, is a failure like any other (`showsFailure`).
    const failure = call && showsFailure(call);

    return failure || (props.isErrored && !call?.probe) ? row : { kind: "hidden" };
}

/** Opens or folds a script's rows (`show` / `hide`). */
export async function setScriptOpen($: EngineInterface, id: string, isOpen: boolean): Promise<void> {
    await update($, openScripts, (list) =>
        [...list.filter((item) => item !== id), ...(isOpen ? [id] : [])].slice(-200)
    );
}

/** The input a row draws with: a path relative to the session's folder, a probe without its line range. */
export function shownInput(input: unknown, tool: string, options: { cwd?: string; code: CodeSettings }): unknown {
    if (!isRecord(input)) {
        return input;
    }

    const out: Record<string, unknown> = { ...input };

    if (options.code.paths === "relative") {
        for (const key of ["file_path", "path", "notebook_path"]) {
            if (typeof out[key] === "string") {
                out[key] = shownPath(out[key] as string, options.cwd);
            }
        }
    }

    if (options.code.probes === "line" && isProbe(tool, input)) {
        delete out.limit;
        delete out.offset;
    }

    return out;
}

/** The marks after a row: `exists? ✗` on a probe, `×4` on the fourth identical call. */
export function rowMarks(
    ui: ElementTable,
    plan: Extract<RowPlan, { kind: "row" }>,
    props: RowProps,
    code: CodeSettings
): RenderElement[] {
    const { Text } = ui;
    const marks: RenderElement[] = [];
    const call = plan.call;

    if (code.probes === "line" && call?.probe && !props.isRunning) {
        // Only a confirmed miss or a success answers "exists?"; any other failure says it failed.
        const answer = call.missing ? " exists? ✗" : showsFailure(call) || props.isErrored ? " failed" : " exists? ✓";
        marks.push(
            <Text key={`${props.tool_use_id}:probe`} color={answer === " exists? ✓" ? "green" : "red"}>
                {answer}
            </Text>
        );
    }

    const run = call ? plan.facts.calls.filter((item) => item.runOf === call.id).length : 0;

    if (run > 0) {
        marks.push(
            <Text key={`${props.tool_use_id}:run`} dimColor>
                {` · ${run + 1} edits`}
            </Text>
        );
    }

    if (code.repeatAt > 0 && call && call.nth >= code.repeatAt) {
        marks.push(
            <Text key={`${props.tool_use_id}:nth`} color="yellow">
                {` ×${call.nth}`}
            </Text>
        );
    }

    return marks;
}

/** One row of a script drawn by the plan; `engine` draws the engine's row for the input given. */
export async function drawScriptRow(
    $: EngineInterface,
    args: {
        host: Host;
        ui: ElementTable;
        props: RowProps;
        plan: RowPlan;
        settings: ModsSettings;
        engine: (input: unknown) => Promise<RenderElement>;
    }
): Promise<RenderElement> {
    const { host, ui, props, plan, settings } = args;
    const { Box, Button, Text } = ui;
    const code = settings.codemode;

    if (plan.kind === "hidden") {
        return <Box key={`${props.tool_use_id}:hidden`} />;
    }

    const facts = plan.facts;
    const quote = [{ tool: "REPL", input: { description: facts.description, code: scriptCode(facts)?.code ?? "" } }];
    const time = settings.toolTime.enabled
        ? callTimeText(facts.at, { ago: settings.toolTime.ago, now: toolTimeClock.now() })
        : undefined;
    const side = (drawn: RenderElement, first: boolean) =>
        code.side === "none" || (code.side === "first" && !first)
            ? drawn
            : askOnRow(host, ui, drawn, { id: props.tool_use_id, isRunning: props.isRunning, calls: quote, time });

    const cwd = code.paths === "relative" ? await sessionCwd($) : undefined;
    const showPath = (path: string) => (code.paths === "relative" ? shownPath(path, cwd) : path);
    const name = facts.description ? `${cut(facts.description, 80)} · ` : "";
    // One look for the summary, folded or open: only the button changes (Martin, 2026-12-07). The code and its button
    // go on the one element that holds the script's header (`claimHeader`): its earliest drawn row or group line.
    const holds =
        code.code === "summary"
            ? plan.kind === "summary" || (plan.first && plan.folded)
            : claimHeader($, facts, props.tool_use_id, [props.tool_use_id]);
    // A Write splits its script, and the code stands above the first part only. A later part looked like a script whose
    // code is missing (Martin, 2026-12-29), so it says "continued" and opens the same code at its own row.
    const isLaterPart = plan.kind === "summary" && plan.segment > 0 && !holds;
    const codeId = isLaterPart ? `${facts.id}:${plan.segment}` : facts.id;
    const showCode = isLaterPart
        ? (await read($, codeOpen)).includes(codeId)
        : holds && (await codeShown($, facts.id, code));
    const moreOpen = showCode && (await read($, codeMore)).includes(codeId);
    const head = (open: boolean) => (
        <Box key={`${facts.id}:${plan.segment}:head`} flexDirection="row">
            <Text color={plan.part.failed > 0 ? "red" : "green"}>{"⏺ "}</Text>
            <Text bold>{"script"}</Text>
            {isLaterPart ? <Text dimColor>{" continued"}</Text> : null}
            {holds || isLaterPart ? <Box marginLeft={1}>{codeButton($, ui, codeId, showCode)}</Box> : null}
            <Text> </Text>
            <Text>{`${name + summaryText(plan.part, code.repeatAt, showPath)} `}</Text>
            <Button
                key={`${facts.id}:${open ? "hide" : "show"}`}
                dimColor
                onPress={() => void setScriptOpen($, facts.id, !open)}
            >
                {open ? "hide" : "show"}
            </Button>
        </Box>
    );
    // `openResult click`: the lines of an open `show` list open their call's result too.
    const listed = plan.open ? await listedResults($, ui, { facts, segment: plan.segment, code }) : undefined;
    const block = (open: boolean) =>
        open || showCode ? (
            <Box key={`${facts.id}:${plan.segment}:${open ? "open" : "code"}`} flexDirection="column">
                {head(open)}
                {showCode
                    ? codeLines(ui, {
                          id: codeId,
                          script: scriptCode(facts),
                          code,
                          whole: moreOpen,
                          toggle: (isOpen) => void setCodeMore($, codeId, isOpen),
                      })
                    : null}
                {open
                    ? callLines(ui, { facts: plan.facts, segment: plan.segment, part: plan.part, showPath, listed })
                    : null}
            </Box>
        ) : (
            head(false)
        );

    if (plan.kind === "summary") {
        return side(block(plan.open), true);
    }

    // `rows label`: Claude Code draws some calls of a script (SendMessage, Skill, TaskStop) as nothing, which left a
    // lone `[ask]` and a time, so every call but a write draws as the mod's own `Tool(<what>)` line (2026-12-09).
    const engineRow = WRITE_TOOLS.has(props.tool) || code.rows === "engine";
    // `openResult click`: a click on the mod's own row opens the call's result under it, below `[ask]` and the time.
    const result = engineRow ? undefined : await rowResult($, ui, props, code);
    const drawn = engineRow
        ? await args.engine(shownInput(props.input, props.tool, { cwd, code }))
        : ownCallRow(ui, props, { showPath, mark: code.mark, result });
    const withResult = (shown: RenderElement): RenderElement =>
        result?.body ? (
            <Box key={`${props.tool_use_id}:with-result`} flexDirection="column">
                {shown}
                {result.body}
            </Box>
        ) : (
            shown
        );
    const marks = rowMarks(ui, plan, props, code);
    const row =
        marks.length === 0 ? (
            drawn
        ) : (
            <Box key={`${props.tool_use_id}:marked`} flexDirection="row" alignItems="flex-end">
                <Box flexShrink={1}>{drawn}</Box>
                <Box flexShrink={0} flexDirection="row">
                    {marks}
                </Box>
            </Box>
        );

    // A Write that comes first in its part: the summary of the calls before it, then the Write as Claude Code draws it.
    if (plan.first && plan.folded) {
        const sided = withResult(await side(row, true));

        return (
            <Box key={`${facts.id}:${plan.segment}:above`} flexDirection="column">
                {block(plan.open)}
                {sided}
            </Box>
        );
    }

    // A script that does not fold has no summary: the row that holds its header draws the header above itself.
    if (holds && code.code !== "summary") {
        const sided = withResult(await side(row, plan.first));

        return (
            <Box key={`${facts.id}:${plan.segment}:headed`} flexDirection="column">
                {scriptHeader($, ui, { facts, shown: showCode, code, key: props.tool_use_id, moreOpen })}
                {sided}
            </Box>
        );
    }

    return withResult(await side(row, plan.first));
}

/** The session folder as last asked, for 5 seconds: every row of a script asked the engine for it on every draw. */
let cwdHeld: { at: number; value: Promise<string | undefined> } | undefined;

function sessionCwd($: EngineInterface): Promise<string | undefined> {
    const now = Date.now();

    if (!cwdHeld || now - cwdHeld.at > 5_000) {
        const value = $.session.cwd().catch(() => undefined);
        cwdHeld = { at: now, value };
        // A call that failed (the engine aborts the calls of a draw that a newer one replaced) is asked again.
        void value.then((cwd) => {
            if (cwd === undefined && cwdHeld?.value === value) {
                cwdHeld = undefined;
            }
        });
    }

    return cwdHeld.value;
}

/**
 * A script's call as the mod draws it: `⏺ SendMessage(<to>)`, green when done, red when it failed. With a result to
 * open (`rowResult`), the dot, the name and the hint of the result's size are one plain Button: the terminal inverts
 * it under the pointer, and a click opens or closes the result under the row.
 */
function ownCallRow(
    ui: ElementTable,
    props: RowProps,
    options: { showPath: (path: string) => string; mark: CodeSettings["mark"]; result?: RowResult }
): RenderElement {
    const { showPath, mark, result } = options;
    const { Box, Button, Text } = ui;
    const held = isRecord(props.input) ? props.input : {};
    const label = callLabel(props.tool, held);
    const isPath = label === held.file_path || label === held.path;
    const dot = props.isRunning ? undefined : props.isErrored ? "red" : "green";
    const parts = [
        <Text key="dot" color={dot} dimColor={props.isRunning}>
            {mark === "dot" ? "◦ " : "⏺ "}
        </Text>,
        <Text key="tool" bold>
            {props.tool}
        </Text>,
        <Text key="what">{`(${isPath ? showPath(label) : label})`}</Text>,
        ...(result
            ? [
                  <Text key="hint" dimColor>
                      {result.hint}
                  </Text>,
              ]
            : []),
    ];

    return (
        <Box key={`${props.tool_use_id}:own`} flexDirection="row">
            {result?.toggle ? (
                <Button key={`${props.tool_use_id}:result`} plain onPress={result.toggle}>
                    {parts}
                </Button>
            ) : (
                parts
            )}
        </Box>
    );
}

/** What a click on a call's row shows: the hint after its label, the press, and the result under the row while open. */
interface RowResult {
    hint: string;
    /** Absent when there is nothing to open (a command that printed nothing). */
    toggle?: () => void;
    body?: RenderElement;
}

/**
 * The text a click on a script call's row shows, by tool. Any other tool shows its result only when that is a string;
 * a call with no text to show draws no button.
 */
const RESULT_TEXT = new Map<string, (output: Record<string, unknown>) => string | undefined>([
    [
        "Bash",
        (output) =>
            typeof output.stdout === "string"
                ? [output.stdout, output.stderr].filter((part) => typeof part === "string" && part !== "").join("\n")
                : undefined,
    ],
    [
        "Read",
        (output) =>
            isRecord(output.file) && typeof output.file.content === "string" ? output.file.content : undefined,
    ],
]);

/** The text a click shows of a call's result, or undefined when there is none to show. */
function resultText(tool: string, output: unknown): string | undefined {
    if (typeof output === "string") {
        return output;
    }

    const text = RESULT_TEXT.get(tool);

    return text && isRecord(output) ? text(output) : undefined;
}

/** The results of a script's calls by call id, for the `show` list's lines; a row reads its own from the engine. */
const callOutputs = new Map<string, unknown>();

/** The most of a result one row draws, under the engine's 100,000 characters per drawing. */
const RESULT_CHARS = 60_000;
/** The most of a saved output (`persistedOutputPath`) that `whole output` reads. */
const WHOLE_READ_BYTES = 256 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal escape starts with a control character
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters a drawn Text refuses
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** A result's text as the terminal showed it: no colour or cursor escapes, and a line rewritten by `\r` in its last form. */
export function plainText(text: string): string {
    return text
        .replace(ESCAPES, "")
        .split("\n")
        .map((line) => {
            const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
            return bare.slice(bare.lastIndexOf("\r") + 1).replace(CONTROLS, "");
        })
        .join("\n")
        .replace(/\n+$/, "");
}

/** The file Claude Code saved a large output to, when the result holds only its start. */
function savedOutput(output: unknown): { path: string; bytes?: number } | undefined {
    if (!isRecord(output) || typeof output.persistedOutputPath !== "string") {
        return undefined;
    }

    return {
        path: output.persistedOutputPath,
        ...(typeof output.persistedOutputSize === "number" ? { bytes: output.persistedOutputSize } : {}),
    };
}

/** Each result's line count by call id: a closed row shows it on every redraw, and a call's result never changes. */
const resultLineCounts = new Map<string, number>();
/** The saved outputs `whole output` read, and why a read failed, by call id; the newest 20 of each. */
const wholeResults = new Map<string, string>();
const wholeErrors = new Map<string, string>();

function keepNewest<V>(map: Map<string, V>, id: string, value: V, max: number): void {
    map.delete(id);
    map.set(id, value);

    while (map.size > max) {
        map.delete(map.keys().next().value as string);
    }
}

function sizeText(bytes: number | undefined): string {
    if (bytes === undefined) {
        return "saved output";
    }

    if (bytes < 1024 * 1024) {
        return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    }

    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The first lines that fit in `max` characters; a first line longer than that alone is cut (`cut`). */
function linesWithin(lines: readonly string[], max: number): { lines: string[]; cut: boolean } {
    let used = 0;

    for (const [at, line] of lines.entries()) {
        used += line.length + 1;

        if (used > max) {
            return at === 0 ? { lines: [line.slice(0, max)], cut: true } : { lines: lines.slice(0, at), cut: false };
        }
    }

    return { lines: [...lines], cut: false };
}

/** Which results the person opened, and which of those whole; read once per drawing. */
interface ResultState {
    opened: readonly string[];
    whole: readonly string[];
}

async function resultState($: EngineInterface): Promise<ResultState> {
    const [opened, whole] = await Promise.all([read($, resultOpen), read($, resultWhole)]);

    return { opened, whole };
}

/**
 * A script call's result for a click on its row (`openResult click`, Martin, 2026-12-15): its first `resultLines`
 * lines under the row, a `more lines` button for the rest, and for an output Claude Code saved to a file
 * (`persistedOutputPath`) a `whole output` button that reads that file. `results full` draws the engine's result
 * instead, and a failed call's error always draws, so neither gets one; nor does a call that still runs.
 */
async function rowResult(
    $: EngineInterface,
    ui: ElementTable,
    props: RowProps,
    code: CodeSettings
): Promise<RowResult | undefined> {
    if (
        code.openResult !== "click" ||
        code.results === "full" ||
        props.isRunning ||
        props.isErrored ||
        props.output === undefined
    ) {
        return undefined;
    }

    // The second list is read only for a result that is open: one state read for a closed row, not two.
    const opened = await read($, resultOpen);
    const whole = opened.includes(props.tool_use_id) ? await read($, resultWhole) : [];

    return resultFor($, ui, {
        id: props.tool_use_id,
        tool: props.tool,
        output: props.output,
        code,
        state: { opened, whole },
    });
}

/**
 * The results the `show` list of a script opens, by call id: the calls that ended without failing and whose result
 * the mod kept (`callOutputs`). A reload of the mods forgets those, and their lines then draw no button.
 */
async function listedResults(
    $: EngineInterface,
    ui: ElementTable,
    args: { facts: ScriptFacts; segment: number; code: CodeSettings }
): Promise<Map<string, RowResult>> {
    const results = new Map<string, RowResult>();

    if (args.code.openResult !== "click") {
        return results;
    }

    const state = await resultState($);

    for (const call of args.facts.calls) {
        const output = callOutputs.get(call.id);

        if ((call.segment ?? 0) !== args.segment || !call.done || call.failed || output === undefined) {
            continue;
        }

        const result = resultFor($, ui, { id: call.id, tool: call.tool, output, code: args.code, state });

        if (result) {
            results.set(call.id, result);
        }
    }

    return results;
}

/** What a click on one call opens, from its output: the hint, the press, and the result's lines while open. */
function resultFor(
    $: EngineInterface,
    ui: ElementTable,
    args: { id: string; tool: string; output: unknown; code: CodeSettings; state: ResultState }
): RowResult | undefined {
    const { id, output, code, state } = args;
    const raw = resultText(args.tool, output);

    if (raw === undefined) {
        return undefined;
    }

    const saved = savedOutput(output);
    let count = resultLineCounts.get(id);

    if (count === undefined) {
        const text = plainText(raw);
        count = text === "" ? 0 : text.split("\n").length;
        keepNewest(resultLineCounts, id, count, 2000);
    }

    if (count === 0 && !saved) {
        return { hint: " · no output" };
    }

    if (!state.opened.includes(id)) {
        const size = saved ? sizeText(saved.bytes) : `${grouped(count)} ${count === 1 ? "line" : "lines"}`;

        return { hint: ` ▸ ${size}`, toggle: () => void setResultOpen($, id, true) };
    }

    const { Box, Button, Text } = ui;
    const whole = state.whole.includes(id);
    const full = saved ? wholeResults.get(id) : undefined;
    const showAll = whole && (!saved || full !== undefined);
    const all = (full ?? plainText(raw)).split("\n");
    const { lines: shown, cut } = linesWithin(showAll ? all : all.slice(0, code.resultLines), RESULT_CHARS);
    const fold = { open: showAll, toggle: (isOpen: boolean) => void setResultWhole($, id, isOpen) };
    const control =
        saved && !showAll ? (
            <Button key={`${id}:result:whole-output`} dimColor onPress={() => void openWholeResult($, id, saved.path)}>
                {`whole output (${sizeText(saved.bytes)})`}
            </Button>
        ) : (
            moreLinesButton(ui, { key: `${id}:result`, hidden: all.length - shown.length, fold, hint: "" })
        );
    const notes: RenderElement[] = [];
    const undrawn = showAll ? all.length - shown.length : 0;

    if (undrawn > 0 || cut || (showAll && saved?.bytes !== undefined && saved.bytes > WHOLE_READ_BYTES)) {
        notes.push(
            <Text key={`${id}:result:rest`} dimColor>
                {saved
                    ? `… the rest is not drawn: the whole output is in ${saved.path}`
                    : undrawn > 0
                      ? `… ${grouped(undrawn)} more lines are not drawn (a row draws ${grouped(RESULT_CHARS)} characters)`
                      : `… the rest of the line is not drawn (a row draws ${grouped(RESULT_CHARS)} characters)`}
            </Text>
        );
    }

    const failed = wholeErrors.get(id);

    if (saved && failed && !showAll) {
        notes.push(
            <Text key={`${id}:result:failed`} color="red">
                {`could not read ${saved.path}: ${failed}`}
            </Text>
        );
    }

    const body = (
        <Box key={`${id}:result-body`} flexDirection="row">
            <Text dimColor>{"  ⎿  "}</Text>
            <Box key={`${id}:result-text`} flexDirection="column" flexShrink={1}>
                <Text wrap="wrap">{shown.join("\n") || "(no output)"}</Text>
                {control}
                {notes}
            </Box>
        </Box>
    );

    return { hint: " ▾", toggle: () => void setResultOpen($, id, false), body };
}

/** Opens a call's result under its row, or closes it; closing also folds it back to its first lines. */
export async function setResultOpen($: EngineInterface, id: string, isOpen: boolean): Promise<void> {
    await update($, resultOpen, (list) => [...list.filter((item) => item !== id), ...(isOpen ? [id] : [])].slice(-200));

    if (!isOpen) {
        await setResultWhole($, id, false);
    }
}

/** Shows an opened result whole (`more lines`) or only its first `resultLines` lines (`fewer lines`). */
export async function setResultWhole($: EngineInterface, id: string, isOpen: boolean): Promise<void> {
    await update($, resultWhole, (list) =>
        [...list.filter((item) => item !== id), ...(isOpen ? [id] : [])].slice(-200)
    );
}

/** `whole output`: reads the file Claude Code saved the output to, then shows it whole; a failed read says why. */
async function openWholeResult($: EngineInterface, id: string, path: string): Promise<void> {
    if (!wholeResults.has(id)) {
        try {
            keepNewest(wholeResults, id, plainText(await $.fs.read(path, { length: WHOLE_READ_BYTES })), 20);
            wholeErrors.delete(id);
        } catch (error) {
            keepNewest(wholeErrors, id, error instanceof Error ? error.message : String(error), 20);
        }
    }

    await setResultWhole($, id, true);
}

/** Which drawn element carries a script's header, by script id: the row or group line with its earliest call. */
const headerHolders = new Map<string, { holder: string; order: number }>();

/**
 * Whether `holder` (a row's id or a group line's id) carries the script's header: the drawn element that holds the
 * script's earliest call. A later claim by an earlier element moves the header and redraws, as `leadRow` does.
 */
export function claimHeader(
    $: EngineInterface,
    facts: ScriptFacts,
    holder: string,
    callIds: ReadonlyArray<string | undefined>
): boolean {
    const orders = callIds.map((id) => facts.calls.findIndex((item) => item.id === id)).filter((at) => at >= 0);
    const order = orders.length > 0 ? Math.min(...orders) : Number.MAX_SAFE_INTEGER;
    const held = headerHolders.get(facts.id);

    if (held && held.holder !== holder && held.order <= order) {
        return false;
    }

    if (held?.holder !== holder || held.order !== order) {
        headerHolders.delete(facts.id);
        headerHolders.set(facts.id, { holder, order });

        while (headerHolders.size > 400) {
            headerHolders.delete(headerHolders.keys().next().value as string);
        }

        if (held && held.holder !== holder) {
            noteRedraw("codemode.claimHeader");
            $.ui.invalidate("ui.render");
        }
    }

    return true;
}

/** Whether a script's code shows: `code open` shows it until `hide code`, `button` hides it until `code`. */
async function codeShown($: EngineInterface, id: string, code: CodeSettings): Promise<boolean> {
    const toggled = (await read($, codeOpen)).includes(id);

    return code.code === "open" ? !toggled : toggled;
}

/** Flips a script's `code` / `hide code` from what the setting shows. */
async function toggleCode($: EngineInterface, id: string): Promise<void> {
    await update($, codeOpen, (list) =>
        (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]).slice(-200)
    );
}

function codeButton($: EngineInterface, ui: ElementTable, id: string, shown: boolean): RenderElement {
    const { Button } = ui;

    return (
        <Button key={`${id}:${shown ? "hide-code" : "code"}`} dimColor onPress={() => void toggleCode($, id)}>
            {shown ? "hide code" : "code"}
        </Button>
    );
}

/**
 * A script's header above its first drawn row or group line: `⏺ script <description>`, the `code` button, and the
 * code under it (Martin, 2026-12-09: "i want to be able to see the script straight"). With `mark dot` it says what
 * the hollow dot of its calls means: their output stays in the script unless the script returns it.
 */
function scriptHeader(
    $: EngineInterface,
    ui: ElementTable,
    args: { facts: ScriptFacts; shown: boolean; code: CodeSettings; key: string; moreOpen: boolean }
): RenderElement {
    const { Box, Text } = ui;
    const { facts, shown, code, key, moreOpen } = args;

    return (
        <Box key={`${key}:script-head`} flexDirection="column">
            <Box key={`${key}:script-head-row`} flexDirection="row">
                <Text color={facts.calls.some((item) => item.failed) ? "red" : "cyan"}>{"⏺ "}</Text>
                <Text bold>{"script"}</Text>
                <Text>{facts.description ? ` ${cut(facts.description, 100)} ` : " "}</Text>
                {codeButton($, ui, facts.id, shown)}
                {code.mark === "dot" ? <Text dimColor>{"  ◦ ran in the script, not in context"}</Text> : null}
            </Box>
            {shown
                ? codeLines(ui, {
                      id: facts.id,
                      script: scriptCode(facts),
                      code,
                      whole: moreOpen,
                      toggle: (isOpen) => void setCodeMore($, facts.id, isOpen),
                  })
                : null}
        </Box>
    );
}

/** The headers a group line of a script's calls carries: one per script whose earliest drawn call it holds. */
export async function groupHeaders(
    $: EngineInterface,
    ui: ElementTable,
    args: { groupId: string; callIds: ReadonlyArray<string | undefined>; code: CodeSettings }
): Promise<RenderElement | null> {
    const { Box } = ui;
    const { groupId, callIds, code } = args;

    if (code.code === "summary") {
        return null;
    }

    const scripts = [
        ...new Map(
            callIds.flatMap((id) => {
                const facts = id ? scriptOfCall(id) : undefined;

                return facts ? [[facts.id, facts] as const] : [];
            })
        ).values(),
    ].filter((facts) => claimHeader($, facts, groupId, callIds));

    if (scripts.length === 0) {
        return null;
    }

    const heads = await Promise.all(
        scripts.map(async (facts) =>
            scriptHeader($, ui, {
                facts,
                shown: await codeShown($, facts.id, code),
                code,
                key: `${groupId}:${facts.id}`,
                moreOpen: (await read($, codeMore)).includes(facts.id),
            })
        )
    );

    return (
        <Box key={`${groupId}:script-heads`} flexDirection="column">
            {heads}
        </Box>
    );
}

/**
 * The calls of an open part, one line each in start order, with whole paths: Claude Code draws most of them in a
 * group line no row hook sees, so `show` lists them here. A run of the same call that printed the same is one line with `×n`.
 */
function callLines(
    ui: ElementTable,
    args: {
        facts: ScriptFacts;
        segment: number;
        part: ScriptPart;
        showPath: (path: string) => string;
        listed?: ReadonlyMap<string, RowResult>;
    }
): RenderElement[] {
    const { Box, Button, Text } = ui;
    const { facts, segment, part, showPath, listed } = args;
    const calls = facts.calls.filter((item) => (item.segment ?? 0) === segment && !item.breaks);
    const lines: RenderElement[] = [];
    let at = 0;

    while (at < calls.length) {
        const call = calls[at] as ScriptCall;
        let end = at + 1;

        while (
            end < calls.length &&
            sameLine(calls[end] as ScriptCall, call) &&
            sameResult(calls[end] as ScriptCall, call)
        ) {
            end += 1;
        }

        const count = end - at;
        const what = call.path ? showPath(call.path) : (call.label ?? "");
        const tree = (
            <Text key="tree" dimColor>
                {"  ⎿ "}
            </Text>
        );
        const parts: RenderElement[] = [<Text key="call">{`${call.tool}(${what})`}</Text>];

        // A probe answers "exists?"; one a hook denied or that failed another way answers nothing and is a failure.
        if (call.probe && call.done && (call.missing || !call.failed)) {
            parts.push(
                <Text key="probe" color={call.missing ? "red" : "green"}>
                    {call.missing ? " exists? ✗" : " exists? ✓"}
                </Text>
            );
        } else if (call.failed) {
            parts.push(
                <Text key="failed" color="red">
                    {" failed"}
                </Text>
            );
        }

        if (count > 1) {
            parts.push(
                <Text key="count" color="yellow">
                    {` ×${count}`}
                </Text>
            );
        }

        // A run of one call opens the last call's result: the calls printed the same (`sameResult`).
        const last = calls[end - 1] as ScriptCall;
        const result = listed?.get(last.id);

        if (result) {
            parts.push(
                <Text key="hint" dimColor>
                    {result.hint}
                </Text>
            );
        }

        lines.push(
            <Box key={`${call.id}:line`} flexDirection="row">
                {tree}
                {result?.toggle ? (
                    <Button key={`${last.id}:line-result`} plain onPress={result.toggle}>
                        {parts}
                    </Button>
                ) : (
                    parts
                )}
            </Box>
        );

        if (result?.body) {
            lines.push(
                <Box key={`${last.id}:line-body`} paddingLeft={4}>
                    {result.body}
                </Box>
            );
        }

        at = end;
    }

    const more = part.total - calls.length;

    if (more > 0) {
        lines.push(
            <Text key={`${facts.id}:${segment}:more`} dimColor>
                {`  … ${grouped(more)} more ${more === 1 ? "call" : "calls"} (the mod keeps the first ${MAX_CALLS})`}
            </Text>
        );
    }

    return lines;
}

function sameLine(a: ScriptCall, b: ScriptCall): boolean {
    // A line says one outcome for all its calls, so a missing file and a denied read keep a line each.
    return (
        a.tool === b.tool &&
        a.label === b.label &&
        a.done === b.done &&
        a.failed === b.failed &&
        a.missing === b.missing &&
        a.probe === b.probe
    );
}

/**
 * Whether two calls printed the same: calls of one command that printed differently keep a line, and a result, each. A
 * large output shows only its start, so calls saved to different files differ too.
 */
function sameResult(a: ScriptCall, b: ScriptCall): boolean {
    const [first, second] = [callOutputs.get(a.id), callOutputs.get(b.id)];

    return (
        resultText(a.tool, first) === resultText(b.tool, second) &&
        savedOutput(first)?.path === savedOutput(second)?.path
    );
}

/** The most lines and bytes of a script's code that its facts keep (`codeLines` draws at most 500). */
const KEPT_LINES = 500;
const KEPT_BYTES = 64 * 1024;

/** The start of a script's code that its facts keep, with the whole code's line count when it is cut. */
export function keptCode(code: string): { code: string; codeLineCount?: number } {
    const lines = code.split("\n");
    let kept = lines.slice(0, KEPT_LINES).join("\n");

    if (kept.length > KEPT_BYTES) {
        kept = kept.slice(0, KEPT_BYTES);
        kept = kept.slice(0, Math.max(0, kept.lastIndexOf("\n")));
    }

    return kept.length === code.length ? { code } : { code: kept, codeLineCount: lines.length };
}

/** A script's code: from memory while it lasts, else what its facts kept, which survives a reload of the mods. */
function scriptCode(facts: ScriptFacts): { code: string; total: number } | undefined {
    const code = codes.get(facts.id)?.code || facts.code;

    if (!code) {
        return undefined;
    }

    const lines = code.split("\n").length;

    return { code, total: codes.get(facts.id)?.code ? lines : (facts.codeLineCount ?? lines) };
}

/** Shows a script's whole code (`more lines`) or only its first lines (`fewer lines`). */
export async function setCodeMore($: EngineInterface, id: string, isOpen: boolean): Promise<void> {
    await update($, codeMore, (list) => [...list.filter((item) => item !== id), ...(isOpen ? [id] : [])].slice(-200));
}

/** Shows or hides a script's code (`code` / `hide code`). */
export async function setCodeOpen($: EngineInterface, id: string, isOpen: boolean): Promise<void> {
    await update($, codeOpen, (list) => [...list.filter((item) => item !== id), ...(isOpen ? [id] : [])].slice(-200));
}

/** The painted lines of the scripts whose code shows, by script id: a row redraws often, and a scan reads the whole code. */
const painted = new Map<string, { code: string; lines: PaintSpan[][] }>();

function paintedCode(id: string, code: string): PaintSpan[][] {
    const held = painted.get(id);

    if (held?.code === code) {
        return held.lines;
    }

    const lines = paintLines(code);
    keepNewest(painted, id, { code, lines }, 20);

    return lines;
}

/**
 * A script's code as the mod colours it (`codeColors mod`): one row per line with a dim line number, and each token
 * in its colour on every line it spans. The whole code is scanned, so a line knows that it stands inside a template
 * literal that opened above it.
 */
function paintedRows(
    ui: ElementTable,
    args: { id: string; code: string; count: number; wrap: "wrap" | "truncate-end" }
): RenderElement[] {
    const { Box, Text } = ui;
    const lines = paintedCode(args.id, args.code).slice(0, args.count);
    const width = String(lines.length).length;

    return lines.map((spans, index) => {
        const row = `${args.id}:code:${index + 1}`;

        return (
            <Box key={row} flexDirection="row">
                <Box flexShrink={0}>
                    <Text dimColor>{`${String(index + 1).padStart(width)} `}</Text>
                </Box>
                <Text wrap={args.wrap}>
                    {spans.length === 0
                        ? " "
                        : spans.map((span, at) =>
                              span.kind === "plain" ? (
                                  span.text
                              ) : (
                                  <Text key={`${row}:${at}`} color={PAINT_COLORS[span.kind]}>
                                      {span.text}
                                  </Text>
                              )
                          )}
                </Text>
            </Box>
        );
    });
}

/** A script's code as dim lines, cut at `max` lines; a note when the mods reloaded since it was sent. */
/**
 * A script's code: its first `codeLines` lines, each cut at the terminal's edge under `codeWrap cut`, and a
 * `more lines` button that shows the rest, wrapped (Martin, 2026-12-09: a script of 8 long lines took 30 rows, "show
 * the 5 lines as always and the rest extendable").
 */
function codeLines(
    ui: ElementTable,
    args: {
        id: string;
        script: { code: string; total: number } | undefined;
        code: CodeSettings;
        whole: boolean;
        toggle: (open: boolean) => void;
    }
): RenderElement {
    const { Box, Button, Code, Text } = ui;
    const { id, script, code } = args;

    if (!script) {
        return (
            <Text key={`${id}:code:gone`} dimColor>
                {"  the code of this script is not kept: the mods reloaded after it was sent"}
            </Text>
        );
    }

    const lines = script.code.split("\n");
    const whole = lines.length > code.codeLines && args.whole;
    const shown = whole ? lines : lines.slice(0, code.codeLines);
    const hidden = script.total - shown.length;
    const wrap = whole || code.codeWrap === "wrap" ? "wrap" : "truncate-end";
    const more =
        lines.length > code.codeLines ? (
            <Button key={`${id}:${whole ? "fewer" : "more"}-lines`} dimColor onPress={() => args.toggle(!whole)}>
                {whole ? "fewer lines" : `${grouped(lines.length - code.codeLines)} more lines`}
            </Button>
        ) : null;

    return (
        <Box key={`${id}:code`} flexDirection="column" paddingLeft={2}>
            {code.codeColors === "engine" ? (
                <Code
                    key={`${id}:code:source`}
                    source={shown.join("\n")}
                    language="javascript"
                    startLine={1}
                    wrap={wrap}
                />
            ) : (
                paintedRows(ui, { id, code: script.code, count: shown.length, wrap })
            )}
            {more}
            {hidden > 0 && whole ? (
                <Text key={`${id}:code:cut`} dimColor>{`… ${grouped(hidden)} more lines the mod did not keep`}</Text>
            ) : null}
        </Box>
    );
}

/** The first line of a thrown script's error, without the engine's `Error:` prefix doubled. */
export function errorLine(output: unknown): string {
    const text =
        typeof output === "string"
            ? output
            : isRecord(output) && typeof output.error === "string"
              ? output.error
              : Array.isArray(output)
                ? output.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("\n")
                : JSON.stringify(output ?? "");
    const line = text
        .split("\n")
        .map((item) => item.trim())
        .find((item) => item && !/^<\/?(error|tool_use_error)>$/.test(item));

    return cut((line ?? "the script threw").replace(/^<\/?error>|<\/?error>$/g, ""), 160);
}

/** A script that threw, as one red line. */
export function thrownScriptRow(ui: ElementTable, id: string, output: unknown): RenderElement {
    const { Box, Text } = ui;

    return (
        <Box key={`${id}:thrown`} flexDirection="row">
            <Text color="red">{`⏺ script failed: ${errorLine(output)}`}</Text>
        </Box>
    );
}

/** The band chip of the main loop's newest script while one of its calls repeats `repeatAt` times or more. */
export function repeatChip(ui: ElementTable, code: CodeSettings): { element: RenderElement; width: number } | null {
    if (!code.enabled || code.repeatAt === 0) {
        return null;
    }

    const id = sent.get("main")?.id;
    const facts = id ? scripts.get(id) : undefined;
    const top = facts?.topRepeat;

    if (!top || top.count < code.repeatAt) {
        return null;
    }

    const label = `⟳ ${cut(top.label, 30)} ×${top.count}`;
    const { Text } = ui;

    return {
        element: (
            <Text key="codemode-chip" color="yellow">
                {label}
            </Text>
        ),
        width: [...label].length,
    };
}
