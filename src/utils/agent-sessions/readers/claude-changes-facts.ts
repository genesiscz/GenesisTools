import { basename, dirname, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { analyzeCommand } from "@genesiscz/utils/session-changes/command";
import { fileToolVia, isShellTool } from "@genesiscz/utils/session-changes/tool-calls";
import type { WindowWriter } from "../types";
import { advanceLines, type LineFold } from "./changes-window-cache";
import { claudeChangeUse, editedText, historyBackups, PARSED_LINE_MARKERS } from "./claude-changes-parse";

const [PROMPT, USE, HISTORY] = PARSED_LINE_MARKERS.map((s) => Buffer.from(s));
const CWD = Buffer.from('"cwd"');
const RESULT = Buffer.from('"tool_use_id"');
const ERROR = Buffer.from('"is_error"');
const UNICODE = Buffer.from("\\u");
const TIMESTAMP = Buffer.from('"timestamp"');

interface LedgerEntry {
    id: string;
    offset: number;
    at: number | null;
}
interface FactCall {
    id: string;
    kind: "file" | "shell";
    offset: number;
    at: number | null;
    dir: string | null;
    /** Paths this call gives a known text: a heredoc, a Write, or a heredoc inside a script it ran. */
    writes: string[];
    /** The scripts it ran whose text this file did not know when it ran. */
    scripts: string[];
    /** Scripts it ran (nested ones too) with a text an earlier call of this file wrote, read as the commands they are. */
    ran: string[];
    /** The earliest time one of those texts was written, so a wildcard writer after it can still change the run. */
    ranSince: number | null;
    /** The calls that wrote those texts: a failed Write makes the run unknown again. */
    sources: string[];
    hasCommand: boolean;
    wildcard: boolean;
    /** How many turns the main file had when the call started: a result after a later prompt landed in a later turn. */
    turn: number;
}
/** An Edit of a script whose result has not come yet: the result's original text and these edits give the new text. */
interface PendingEdit {
    target: string;
    input: Record<string, unknown>;
}
/** A script's text as an earlier call of the same file wrote it, with that call and its time. */
export interface ScriptText {
    text: string;
    source: string;
    at: number | null;
}

/** A text over this is never kept: the facts store holds each kept text, and a script is short. */
const SCRIPT_TEXT_BYTES = 64 * 1024;

function runnableName(path: string): boolean {
    const name = basename(path);
    return /\.(?:sh|zsh|bash)$/.test(name) || !name.includes(".");
}

/** Only what a shell can run as a script is kept: `*.sh`, `*.zsh`, `*.bash`, a file with no extension or a shebang. */
function scriptText(path: string, text: string, source: string, at: number | null): ScriptText | null {
    const runnable = runnableName(path) || text.startsWith("#!");
    return runnable && Buffer.byteLength(text) <= SCRIPT_TEXT_BYTES ? { text, source, at } : null;
}

/**
 * The file map a command is analysed with: its own heredocs first, then the scripts earlier calls of this file wrote.
 * Only its own entries are iterated, so they are the paths this command gives a text.
 */
class ScriptFiles extends Map<string, string> {
    constructor(private readonly known: ReadonlyMap<string, ScriptText | null>) {
        super();
    }

    override get(path: string): string | undefined {
        return super.has(path) ? super.get(path) : (this.known.get(path)?.text ?? undefined);
    }

    override has(path: string): boolean {
        return super.has(path) || Boolean(this.known.get(path));
    }

    own(path: string): boolean {
        return super.has(path);
    }
}

function emptyFacts() {
    return {
        ledger: new Map<string, LedgerEntry>(),
        promptIds: new Set<string>(),
        cwds: new Set<string>(),
        calls: new Map<string, FactCall>(),
        // The last text this file gave each path, kept for scripts only; null when the text is unknown.
        texts: new Map<string, ScriptText | null>(),
        errorIds: new Set<string>(),
        resultIds: new Set<string>(),
        // The last result's timestamp decides whether matchRows can resolve its call by id.
        finishedTurns: new Map<string, string | null>(),
        // The ledger index of the turn a main call's result landed in, kept only when a later prompt came before it.
        landedTurns: new Map<string, number>(),
        // Edits of a script by name, until their result gives the script's new text. Only those results are parsed.
        edits: new Map<string, PendingEdit>(),
        duplicateIds: false,
        newestBackupTime: new Map<string, number>(),
        backupOffsets: new Map<string, number>(),
        cursor: null as string | null,
        unplaced: false,
        // A sub-agent file's newest line time the full parse reads: the window skips a file that ended before its cut.
        lastAt: null as number | null,
    };
}
export type FileFacts = ReturnType<typeof emptyFacts>;
export type FoldedFacts = LineFold<FileFacts>;

/** A later text of a path replaces what a pending Edit of it would give. */
function setText(facts: FileFacts, path: string, text: ScriptText | null): void {
    facts.texts.set(path, text);
    for (const [id, edit] of facts.edits) {
        if (edit.target === path) {
            facts.edits.delete(id);
        }
    }
}

function noteTime(facts: FileFacts, at: string): void {
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) {
        facts.lastAt = Math.max(facts.lastAt ?? ms, ms);
    }
}

/** A main call's result after a later prompt: the window must read to the turn it landed in. */
function land(facts: FileFacts, id: string, main: boolean): void {
    const call = main ? facts.calls.get(id) : undefined;
    if (call && facts.ledger.size > call.turn) {
        facts.landedTurns.set(id, facts.ledger.size - 1);
    }
}

function object(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

/** The common compact string spelling. Ambiguous, escaped or spaced fields take the JSON path. */
function singleString(bytes: Buffer, key: Buffer, pos: number): string | undefined {
    const start = pos + key.length;
    if (bytes[start] !== 58 || bytes[start + 1] !== 34) {
        return undefined;
    }
    const end = bytes.indexOf(34, start + 2);
    if (end === -1 || bytes[end - 1] === 92 || bytes.indexOf(key, end + 1) !== -1) {
        return undefined;
    }
    const value = bytes.toString("utf8", start + 2, end);
    return value.includes("\\") ? undefined : value;
}

export function advanceClaudeFacts(path: string, main: boolean, kept?: FoldedFacts): FoldedFacts {
    return advanceLines({
        path,
        kept,
        initial: emptyFacts,
        line(facts, bytes, offset) {
            const promptPos = bytes.indexOf(PROMPT);
            const hasUse = bytes.includes(USE);
            const history = bytes.includes(HISTORY);
            if (promptPos < 0 && !hasUse && !history) {
                return;
            }

            const cwdPos = bytes.indexOf(CWD);
            const knownCwd = cwdPos < 0 || facts.cwds.has(singleString(bytes, CWD, cwdPos) ?? "");
            const prompt = promptPos < 0 ? undefined : singleString(bytes, PROMPT, promptPos);
            const knownPrompt = promptPos < 0 || (prompt !== undefined && prompt === facts.cursor);
            const resultPos = bytes.indexOf(RESULT);
            const fastId = resultPos < 0 ? undefined : singleString(bytes, RESULT, resultPos);
            const ownCall = fastId ? facts.calls.get(fastId) : undefined;
            const timePos = main ? -1 : bytes.indexOf(TIMESTAMP);
            const lineAt = timePos < 0 ? undefined : singleString(bytes, TIMESTAMP, timePos);
            const errorPos = bytes.indexOf(ERROR);
            const commonSuccess =
                errorPos < 0 ||
                (bytes.subarray(errorPos + ERROR.length, errorPos + ERROR.length + 6).toString() === ":false" &&
                    bytes.indexOf(ERROR, errorPos + ERROR.length) === -1);
            if (
                !hasUse &&
                !history &&
                !(fastId && facts.edits.has(fastId)) &&
                (main || lineAt !== undefined) &&
                knownCwd &&
                knownPrompt &&
                commonSuccess &&
                (resultPos < 0 ||
                    (fastId && (main || ownCall) && ownCall?.kind !== "shell" && !facts.errorIds.has(fastId))) &&
                !bytes.includes(UNICODE)
            ) {
                if (fastId) {
                    facts.resultIds.add(fastId);
                    land(facts, fastId, main);
                }
                if (lineAt !== undefined) {
                    noteTime(facts, lineAt);
                }
                return;
            }

            let entry: Record<string, unknown> | null;
            try {
                entry = object(SafeJSON.parse(bytes.toString(), { strict: true }));
            } catch {
                return;
            }
            if (!entry) {
                return;
            }
            if (entry.type === "file-history-snapshot" || entry.type === "file-history-delta") {
                if (main) {
                    for (const backup of historyBackups(entry)) {
                        if (backup.messageId && !facts.backupOffsets.has(backup.messageId)) {
                            facts.backupOffsets.set(backup.messageId, offset);
                        }
                        if (backup.backup !== null && backup.backupTime !== null) {
                            facts.newestBackupTime.set(
                                backup.backup,
                                Math.max(facts.newestBackupTime.get(backup.backup) ?? 0, backup.backupTime)
                            );
                        }
                    }
                }
                return;
            }
            const cwd = typeof entry.cwd === "string" ? entry.cwd : null;
            if (cwd) {
                facts.cwds.add(cwd);
            }
            const at = typeof entry.timestamp === "string" ? entry.timestamp : null;
            if (!main && at) {
                noteTime(facts, at);
            }
            if (typeof entry.promptId === "string" && entry.promptId) {
                facts.promptIds.add(entry.promptId);
                if (entry.type === "user") {
                    facts.cursor = entry.promptId;
                    if (main && !facts.ledger.has(entry.promptId)) {
                        const ms = at ? Date.parse(at) : NaN;
                        facts.ledger.set(entry.promptId, {
                            id: entry.promptId,
                            offset,
                            at: Number.isFinite(ms) ? ms : null,
                        });
                    }
                }
            }
            const content = object(entry.message)?.content;
            for (const raw of Array.isArray(content) ? content : []) {
                const block = object(raw);
                if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
                    const id = block.tool_use_id;
                    facts.resultIds.add(id);
                    land(facts, id, main);
                    const edit = facts.edits.get(id);
                    if (edit) {
                        facts.edits.delete(id);
                        const after =
                            block.is_error === true ? undefined : editedText(edit.input, object(entry.toolUseResult));
                        const source = facts.calls.get(id);
                        if (after !== undefined && source) {
                            setText(facts, edit.target, scriptText(edit.target, after, id, source.at));
                        }
                    }
                    if (at && Number.isFinite(Date.parse(at)) && typeof entry.promptId === "string") {
                        facts.finishedTurns.set(id, entry.promptId);
                    } else {
                        facts.finishedTurns.set(id, null);
                    }
                    if (block.is_error === true) {
                        facts.errorIds.add(id);
                    } else {
                        facts.errorIds.delete(id);
                    }
                    continue;
                }
                if (block?.type !== "tool_use" || entry.type !== "assistant") {
                    continue;
                }
                const use = claudeChangeUse(block, cwd, at);
                if (!use) {
                    continue;
                }
                const { id, name, filePath, command } = use;
                const via = fileToolVia(name);
                if (!via && !isShellTool(name)) {
                    continue;
                }
                facts.unplaced ||= !facts.cursor;
                // A command without a cwd resolves its paths differently in the full computation, so it reads no
                // earlier script text here: each script it runs stays unknown.
                const writes = new ScriptFiles(cwd ? facts.texts : new Map());
                const scripts: string[] = [];
                const ran = new Map<string, ScriptText>();
                let wildcard = false;
                if (via && filePath) {
                    const target = resolve(filePath);
                    writes.set(target, "");
                    const content = via === "write" && typeof use.input.content === "string" ? use.input.content : null;
                    setText(facts, target, content === null ? null : scriptText(target, content, id, use.startedAt));
                    // A script's Edit: its result carries the text before it, so the run of the script can be read.
                    if (via === "edit" && runnableName(target)) {
                        facts.edits.set(id, { target, input: use.input });
                    }
                }
                if (command) {
                    analyzeCommand({
                        command,
                        cwd: cwd ?? "/",
                        files: writes,
                        onScript: (path) => {
                            const known = writes.own(path) ? undefined : facts.texts.get(path);
                            if (known) {
                                ran.set(path, known);
                            } else if (!writes.own(path)) {
                                scripts.push(path);
                            }
                        },
                    });
                    wildcard = !cwd && writes.size > 0;
                    for (const [path, text] of writes) {
                        setText(facts, path, scriptText(path, text, id, use.startedAt));
                    }
                }
                const since = [...ran.values()].map((text) => text.at ?? 0);
                facts.errorIds.delete(id);
                facts.finishedTurns.delete(id);
                facts.duplicateIds ||= facts.calls.has(id);
                facts.calls.set(id, {
                    id,
                    kind: via ? "file" : "shell",
                    offset,
                    at: use.startedAt,
                    dir: via && filePath ? dirname(filePath) : null,
                    writes: [...writes.keys()],
                    scripts,
                    ran: [...ran.keys()],
                    ranSince: since.length ? Math.min(...since) : null,
                    sources: [...new Set([...ran.values()].map((text) => text.source))],
                    hasCommand: command !== null,
                    wildcard,
                    turn: facts.ledger.size,
                });
            }
        },
    });
}

export function sessionFacts(files: ReadonlyMap<string, FoldedFacts>) {
    const cwds = new Set<string>();
    const errors = new Set<string>();
    const scripts = new Set<string>();
    const shellCalls = new Set<string>();
    let ambiguous = false;
    for (const { state } of files.values()) {
        for (const cwd of state.cwds) {
            cwds.add(cwd);
        }
        for (const call of state.calls.values()) {
            for (const path of call.writes) {
                // Even a script with no heredoc can invoke one that writes files.
                scripts.add(path);
            }
        }
        ambiguous ||= state.duplicateIds;
    }
    const calls = new Map<string, { path: string; offset: number }>();
    const fileDirs = new Map<string, string>();
    const finishedShellTurns = new Map<string, string>();
    const commands = new Set<string>();
    const dirs = new Set<string>();
    const writers = new Map<string, WindowWriter[]>();
    const wildcards: WindowWriter[] = [];
    // Which files give each path a text: a script one file wrote and another ran is read with the other's text.
    const textFiles = new Map<string, Set<string>>();
    const ordered: Array<{ call: FactCall; path: string }> = [];
    for (const [path, { state }] of files) {
        // As in merge(): apply this file's cross-file results before inserting its own calls.
        for (const id of state.resultIds) {
            if (calls.has(id) && !state.calls.has(id)) {
                const turn = state.finishedTurns.get(id);
                if (turn && commands.has(id)) {
                    finishedShellTurns.set(id, turn);
                } else {
                    finishedShellTurns.delete(id);
                }
                if (state.errorIds.has(id)) {
                    errors.add(id);
                } else {
                    errors.delete(id);
                }
            }
        }
        for (const call of state.calls.values()) {
            ambiguous ||= calls.has(call.id);
            calls.set(call.id, { path, offset: call.offset });
            if (call.dir) {
                fileDirs.set(call.id, call.dir);
                if (state.errorIds.has(call.id)) {
                    errors.add(call.id);
                }
            }
            if (call.kind === "shell") {
                shellCalls.add(call.id);
                if (call.hasCommand) {
                    commands.add(call.id);
                }
                const turn = state.finishedTurns.get(call.id);
                if (call.hasCommand && turn) {
                    finishedShellTurns.set(call.id, turn);
                }
            }
            ordered.push({ call, path });
            for (const target of call.writes) {
                const owners = textFiles.get(target) ?? new Set<string>();
                owners.add(path);
                textFiles.set(target, owners);
            }
        }
    }
    const byTime = (a: WindowWriter, b: WindowWriter) => (a.at ?? 0) - (b.at ?? 0);
    // In the order the calls ran, as the full computation reads them: a wildcard writer can change what a later run reads.
    ordered.sort((a, b) => (a.call.at ?? 0) - (b.call.at ?? 0));
    let firstWildcard = Infinity;
    let lastWildcard = -Infinity;
    for (const { call, path } of ordered) {
        const at = call.at ?? 0;
        const wildcard =
            call.wildcard ||
            // A script whose text this file did not know: another file, a failed Write, or an indirect heredoc wrote it.
            call.scripts.some((script) => scripts.has(script)) ||
            (call.scripts.length > 0 && at >= firstWildcard) ||
            (call.ran.length > 0 &&
                (call.ran.some((script) => [...(textFiles.get(script) ?? [])].some((owner) => owner !== path)) ||
                    call.sources.some((id) => errors.has(id)) ||
                    (lastWildcard >= (call.ranSince ?? 0) && lastWildcard <= at)));
        const writer = { callId: call.id, at: call.at, wildcard };
        if (wildcard) {
            wildcards.push(writer);
            firstWildcard = Math.min(firstWildcard, at);
            lastWildcard = Math.max(lastWildcard, at);
            continue;
        }

        for (const target of call.writes) {
            const list = writers.get(target) ?? [];
            list.push(writer);
            writers.set(target, list);
        }
    }
    for (const [id, dir] of fileDirs) {
        if (!errors.has(id)) {
            dirs.add(dir);
        }
    }
    wildcards.sort(byTime);
    for (const list of writers.values()) {
        list.sort(byTime);
    }

    // Merged on each lookup and never cached per path: a copy of every wildcard writer for each queried path would grow with both counts.
    const withWildcards = (direct: readonly WindowWriter[]): WindowWriter[] => {
        const merged: WindowWriter[] = [];
        let d = 0;
        let w = 0;

        while (d < direct.length && w < wildcards.length) {
            merged.push(byTime(wildcards[w], direct[d]) < 0 ? wildcards[w++] : direct[d++]);
        }

        return merged.concat(direct.slice(d), wildcards.slice(w));
    };

    return {
        cwds: [...cwds],
        editedDirs: [...dirs],
        shellCalls,
        finishedShellTurns,
        calls,
        ambiguous,
        writersOf(path: string): readonly WindowWriter[] {
            const direct = writers.get(path);
            if (!direct) {
                return wildcards;
            }
            return withWildcards(direct);
        },
    };
}
