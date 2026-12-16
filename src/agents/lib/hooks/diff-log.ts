import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { nativeHomePath } from "@genesiscz/utils/providers/session-paths";
import { stripAnsi } from "@genesiscz/utils/string";
import { readSessionState } from "./diff/mentions";
import { harnessHookFacts } from "./payload";

/**
 * `tools agents hooks diff log`: what the Bash diff hook decided for each call, told against the
 * call itself. The decision log alone holds the decision, the reason and the file list; the Claude
 * transcript adds the command, what the message really showed, whether the call failed or went to
 * the background, and what Claude Code's own Bash diff drew beside it.
 */

export interface ShownBlock {
    verb: string;
    path: string;
    added: number;
    removed: number;
    /** Added and removed rows that made it into the message. */
    changedShown: number;
}

export interface DiffLogEntry {
    at: string;
    session: string;
    toolUseId: string;
    harness: string;
    /** `emitted`, `noted`, `silent`, `skip`; `failed` for a call with a pre record and no post record. */
    decision: string;
    reason: string;
    files: string[];
    others: string[];
    captured?: number;
    named?: number;
    skipped: string[];
    /** From the transcript, with `--extended`. */
    command?: string;
    /** The subagent transcript the call came from, when it was not the main one. */
    agent?: string;
    background?: boolean;
    errored?: string;
    /** Whether the transcript holds the call's result at all; a call still running has none. */
    finished?: boolean;
    blocks?: ShownBlock[];
    notes?: string[];

    /** Files Claude Code's own Bash diff drew for the call. */
    native?: string[];
    /** From the post record (logged since 2026-10-14): message size, lines cut, files past the cap, full diff. */
    chars?: number;
    elided?: number;
    dropped?: number;
    fullDiff?: string;
    /**
     * The rule that made each printed file the call's. Since 2026-11-12 a `Rule` of `diff/attribution.ts` (named,
     * named-folder, scripted, own-file, own-root) or writer; older rows: named, named folder, mentioned, runner. A
     * declined file may carry `contested` (since 2026-12-16).
     */
    attributed?: Record<string, string>;
    /** The rule that kept each file of `others` out (logged since 2026-11-12). */
    declined?: Record<string, string>;
    /** When the pre phase stamped the call, and the git roots it captured: the call's window, for `diff audit`. */
    began?: string;
    roots?: string[];
    /** The folder the call ran in, from the transcript. */
    cwd?: string;
    /** A background task's id, when this row is the diff printed at the end of that task. */
    task?: string;
    /** The call whose post phase printed it: that call's message holds this task's blocks. */
    flushedBy?: string;
}

/** The blocks and notes of one part of a hook message. */
export interface ShownPart {
    blocks: ShownBlock[];
    notes: string[];
}

type LogRecord = Record<string, unknown>;

function text(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function records(path: string): LogRecord[] {
    if (!existsSync(path)) {
        return [];
    }

    const parsed: LogRecord[] = [];

    for (const line of readFileSync(path, "utf8").split("\n")) {
        if (line.length === 0) {
            continue;
        }

        try {
            const record: unknown = SafeJSON.parse(line, { strict: true });

            if (typeof record === "object" && record !== null) {
                parsed.push(record as LogRecord);
            }
        } catch {
            // Concurrent hooks append to this file, so a torn line is a normal state.
        }
    }

    return parsed;
}

/**
 * The diff decisions since `since` (epoch ms), oldest first. The rotated generation (`<log>.1`) is
 * read too when the window reaches past the current file's first record.
 */
export function readDiffLog(options: { logPath: string; since: number; session?: string }): DiffLogEntry[] {
    let all = records(options.logPath);
    const first = Date.parse(text(all[0]?.at));

    if (!Number.isFinite(first) || first > options.since) {
        all = [...records(`${options.logPath}.1`), ...all];
    }

    const inWindow = all.filter(
        (record) =>
            Date.parse(text(record.at)) >= options.since &&
            typeof record.toolUseId === "string" &&
            (!options.session || text(record.session).startsWith(options.session))
    );
    const pre = new Map(
        inWindow.filter((record) => record.phase === "pre").map((record) => [text(record.toolUseId), record])
    );
    const posted = new Set<string>();
    const entries: DiffLogEntry[] = [];

    for (const record of inWindow) {
        if (record.phase !== "post") {
            continue;
        }

        const id = text(record.toolUseId);
        const before = pre.get(id);

        posted.add(id);
        entries.push({
            at: text(record.at),
            session: text(record.session),
            toolUseId: id,
            harness: text(record.harness),
            decision: text(record.decision),
            reason: text(record.reason),
            files: strings(record.files),
            others: strings(record.others),
            captured: typeof before?.captured === "number" ? before.captured : undefined,
            named: typeof before?.named === "number" ? before.named : undefined,
            skipped: strings(before?.skipped),
            chars: typeof record.chars === "number" ? record.chars : undefined,
            elided: typeof record.elided === "number" ? record.elided : undefined,
            dropped: typeof record.dropped === "number" ? record.dropped : undefined,
            fullDiff: typeof record.fullDiff === "string" ? record.fullDiff : undefined,
            attributed: attributedOf(record.attributed),
            declined: attributedOf(record.declined),
            ...(before ? { began: text(before.at), roots: strings(before.roots) } : {}),
            ...(typeof record.background === "string" ? { task: record.background } : {}),
            ...(typeof record.flushedBy === "string" ? { flushedBy: record.flushedBy } : {}),
        });
    }

    // A failed Bash call gets no PostToolUse, so its pre record is all there is. It still says when the call began
    // and in which roots, which the audit needs: another session's failed or running call there makes a root shared.
    for (const [id, record] of pre) {
        if (!posted.has(id)) {
            entries.push({
                began: text(record.at),
                roots: strings(record.roots),
                at: text(record.at),
                session: text(record.session),
                toolUseId: id,
                harness: text(record.harness),
                decision: "failed",
                reason: "no post record: the call failed (a failed call gets no post phase) or is still running",
                files: [],
                others: [],
                captured: typeof record.captured === "number" ? record.captured : undefined,
                named: typeof record.named === "number" ? record.named : undefined,
                skipped: strings(record.skipped),
            });
        }
    }

    return entries.sort((first, second) => first.at.localeCompare(second.at));
}

const HEADER = /^(Updated|Added|Deleted) (.+) \(\+(\d+) -(\d+)\)(?: · \w+)?$/;
const NOTE =
    /^(\d+ file\(s\) changed by others|\d+ file\(s\) changed while the command ran|\d+ dirty file\(s\) changed with no captured|git \w+ moved HEAD)/;
/** The marker column of a body row: six columns of line number, then a space. */
const MARKER = 7;

/** The heading `composePostDiff` puts above an ended background task's diff (`deferredTaskHeading`). */
const TASK_HEADING = /^background task (\S+) ended \(/;

/**
 * What one hook message showed, read back from the text Claude Code recorded. The call's own part
 * comes first; each background task the call printed follows under its heading, in `tasks`.
 */
export function readMessage(message: string): {
    blocks: ShownBlock[];
    notes: string[];
    chars: number;
    tasks: Array<ShownPart & { id: string }>;
} {
    const own: ShownPart = { blocks: [], notes: [] };
    const tasks: Array<ShownPart & { id: string }> = [];
    let part: ShownPart = own;
    let current: ShownBlock | null = null;

    for (const line of stripAnsi(message).split("\n")) {
        const task = TASK_HEADING.exec(line);

        if (task) {
            const next = { id: task[1] ?? "", blocks: [], notes: [] };

            tasks.push(next);
            part = next;
            current = null;
            continue;
        }

        const header = HEADER.exec(line);

        if (header) {
            current = {
                verb: header[1] ?? "",
                path: header[2] ?? "",
                added: Number(header[3]),
                removed: Number(header[4]),
                changedShown: 0,
            };
            part.blocks.push(current);
            continue;
        }

        if (NOTE.test(line)) {
            part.notes.push(line);
            current = null;
            continue;
        }

        if (current && (line[MARKER] === "+" || line[MARKER] === "-")) {
            current.changedShown += 1;
        }
    }

    return { blocks: own.blocks, notes: own.notes, chars: message.length, tasks };
}

/** The main transcript of a Claude session: the hook's own record of it first, then a search. */
function transcriptOf(session: string): string | null {
    const recorded = readSessionState(session).transcript;

    if (recorded && existsSync(recorded)) {
        return recorded;
    }

    const projects = nativeHomePath("claude", "projects");

    try {
        for (const project of readdirSync(projects)) {
            const candidate = join(projects, project, `${session}.jsonl`);

            if (existsSync(candidate)) {
                return candidate;
            }
        }
    } catch {
        // No projects folder: no transcript to read.
    }

    return null;
}

/**
 * One backward read. The next read is the preceding chunk, not a larger copy of the suffix: growing
 * the window fourfold allocated the whole transcript once an older call sat behind it, and a byte
 * cap then left that call's command empty.
 */
const TAIL_CHUNK_BYTES = 64 * 1024;
/**
 * How far before the oldest selected call a command line may still belong to it. The call's own
 * log row is written when the command ends, and a command can run for hours, so a short slack
 * would miss its tool line. Finding the command is the real stop; this is only the backstop.
 */
const TRANSCRIPT_HORIZON_MS = 24 * 60 * 60 * 1000;
const STAMP = /"timestamp"\s*:\s*"([^"]+)"/;

function lineStamp(line: string): number | null {
    const match = STAMP.exec(line);

    if (!match?.[1]) {
        return null;
    }

    const at = Date.parse(match[1]);

    return Number.isFinite(at) ? at : null;
}

function lineNamesCall(line: string, wanted: Set<string>): boolean {
    for (const id of wanted) {
        if (line.includes(id)) {
            return true;
        }
    }

    return false;
}

function oldestAt(calls: Map<string, DiffLogEntry>): number {
    let oldest = Number.POSITIVE_INFINITY;

    for (const entry of calls.values()) {
        const at = Date.parse(entry.at);

        if (Number.isFinite(at) && at < oldest) {
            oldest = at;
        }
    }

    return oldest;
}

/** A copy on a plain `Buffer`. A subarray's buffer type is wider, and the next chunk has to accept it. */
function copyBytes(value: Uint8Array): Buffer {
    const copy = Buffer.allocUnsafe(value.byteLength);

    copy.set(value);

    return copy;
}

/**
 * One fixed-size read ending at `end`, plus the unfinished line the later chunk held back.
 * `held` stays bytes, so a character split by the chunk edge is decoded only once the line is whole.
 */
function readChunk(
    fd: number,
    end: number,
    held: Buffer
): { lines: string[]; nextEnd: number; held: Buffer; read: number; done: boolean } {
    const start = Math.max(0, end - TAIL_CHUNK_BYTES);
    const length = end - start;
    const buffer = Buffer.allocUnsafe(length);
    const read = readSync(fd, buffer, 0, length, start);
    const combined = held.length === 0 ? buffer.subarray(0, read) : Buffer.concat([buffer.subarray(0, read), held]);

    if (start > 0) {
        const newline = combined.indexOf(10);

        if (newline === -1) {
            return { lines: [], nextEnd: start, held: copyBytes(combined), read, done: false };
        }

        return {
            lines: combined
                .subarray(newline + 1)
                .toString("utf8")
                .split("\n"),
            nextEnd: start,
            held: copyBytes(combined.subarray(0, newline)),
            read,
            done: false,
        };
    }

    return { lines: combined.toString("utf8").split("\n"), nextEnd: 0, held: Buffer.alloc(0), read, done: true };
}

/**
 * The calls whose message holds a selected background task's blocks and has not been read yet.
 * Only a task that printed something: its flusher's message is then not empty.
 */
function pendingFlushers(calls: Map<string, DiffLogEntry>): Set<string> {
    return new Set(
        [...calls.values()].flatMap((entry) =>
            entry.flushedBy && entry.task && entry.decision === "emitted" && !entry.blocks ? [entry.flushedBy] : []
        )
    );
}

/**
 * Reads `file` from the end until every selected call has its command and every pending flusher
 * its message, a line is older than `floor`, or the start of the file. Each read is one fixed
 * chunk. Only lines that name a still-wanted call or flusher are parsed. Both sets are shared
 * across the session's files, because a subagent's call can flush a task the main transcript ran.
 */
function hydrateTail({
    file,
    calls,
    agent,
    wanted,
    flushers,
    floor,
}: {
    file: string;
    calls: Map<string, DiffLogEntry>;
    agent: string | undefined;
    wanted: Set<string>;
    flushers: Set<string>;
    floor: number;
}): { parsed: number; linesSeen: number; widestRead: number } {
    let parsed = 0;
    let linesSeen = 0;
    let widestRead = 0;
    let fd: number;
    const searching = () => wanted.size > 0 || flushers.size > 0;

    try {
        fd = openSync(file, "r");
    } catch {
        return { parsed, linesSeen, widestRead };
    }

    try {
        let end = fstatSync(fd).size;
        let held: Buffer = Buffer.alloc(0);

        while (searching() && end > 0) {
            const chunk = readChunk(fd, end, held);
            held = chunk.held;
            widestRead = Math.max(widestRead, chunk.read);
            let aged = false;

            for (let index = chunk.lines.length - 1; index >= 0; index -= 1) {
                const line = chunk.lines[index] ?? "";

                if (line.length === 0) {
                    continue;
                }

                linesSeen += 1;
                const stamp = lineStamp(line);

                if (stamp !== null && stamp < floor) {
                    aged = true;
                    break;
                }

                if (!lineNamesCall(line, wanted) && !lineNamesCall(line, flushers)) {
                    continue;
                }

                parsed += 1;

                try {
                    const printed = readRow({ row: SafeJSON.parse(line, { strict: true }), calls, agent });

                    if (printed) {
                        flushers.delete(printed);
                    }
                } catch {
                    // The line names a selected call and is not one JSON value.
                }

                for (const id of [...wanted].filter((callId) => calls.get(callId)?.command !== undefined)) {
                    wanted.delete(id);
                }

                if (!searching()) {
                    break;
                }
            }

            if (aged || chunk.done || !searching()) {
                break;
            }

            end = chunk.nextEnd;
        }
    } finally {
        closeSync(fd);
    }

    return { parsed, linesSeen, widestRead };
}

/** Subagent transcripts modified within the horizon. An older file cannot hold a selected call. */
function recentSubagents(main: string, floor: number): string[] {
    const found: string[] = [];
    const pending = [main.replace(/\.jsonl$/, "/subagents")];

    while (pending.length > 0) {
        const dir = pending.pop() ?? "";

        try {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const path = join(dir, entry.name);

                if (entry.isDirectory()) {
                    pending.push(path);
                    continue;
                }

                if (!entry.name.endsWith(".jsonl")) {
                    continue;
                }

                let mtimeMs = 0;

                try {
                    mtimeMs = statSync(path).mtimeMs;
                } catch {
                    continue;
                }

                if (mtimeMs >= floor) {
                    found.push(path);
                }
            }
        } catch {
            // No subagents here.
        }
    }

    return found;
}

function field(value: unknown, key: string): unknown {
    return typeof value === "object" && value !== null && key in value
        ? (value as Record<string, unknown>)[key]
        : undefined;
}

/**
 * Fills the transcript fields of Claude entries in place. The main transcript is read from the
 * end, and a subagent file is opened only when a selected call still has no command, or a selected
 * background task's flusher no message, and the file was modified inside the horizon. Returns how
 * much was opened, so a bound can be tested.
 */
export function extendFromTranscripts(entries: DiffLogEntry[]): {
    files: number;
    parsed: number;
    linesSeen: number;
    /** The largest single read. A bound lives on the read, not on how far back the search may go. */
    widestRead: number;
} {
    const bySession = new Map<string, Map<string, DiffLogEntry>>();

    for (const entry of entries) {
        if (!harnessHookFacts(entry.harness)?.diffLogFromTranscript) {
            continue;
        }

        const calls = bySession.get(entry.session) ?? new Map<string, DiffLogEntry>();
        calls.set(entry.toolUseId, entry);
        bySession.set(entry.session, calls);
    }

    let files = 0;
    let parsed = 0;
    let linesSeen = 0;
    let widestRead = 0;

    for (const [session, calls] of bySession) {
        const main = transcriptOf(session);

        if (!main) {
            continue;
        }

        const wanted = new Set(calls.keys());
        const flushers = pendingFlushers(calls);
        const floor = oldestAt(calls) - TRANSCRIPT_HORIZON_MS;
        const mainCounts = hydrateTail({ file: main, calls, agent: undefined, wanted, flushers, floor });
        files += 1;
        parsed += mainCounts.parsed;
        linesSeen += mainCounts.linesSeen;
        widestRead = Math.max(widestRead, mainCounts.widestRead);

        if (wanted.size === 0 && flushers.size === 0) {
            continue;
        }

        for (const file of recentSubagents(main, floor)) {
            const counts = hydrateTail({ file, calls, agent: basename(file, ".jsonl"), wanted, flushers, floor });
            files += 1;
            parsed += counts.parsed;
            linesSeen += counts.linesSeen;
            widestRead = Math.max(widestRead, counts.widestRead);

            if (wanted.size === 0 && flushers.size === 0) {
                break;
            }
        }
    }

    return { files, parsed, linesSeen, widestRead };
}

function readRow({
    row,
    calls,
    agent,
}: {
    row: unknown;
    calls: Map<string, DiffLogEntry>;
    agent: string | undefined;
}): string | undefined {
    const content = field(field(row, "message"), "content");

    for (const item of Array.isArray(content) ? content : []) {
        const type = field(item, "type");

        if (type === "tool_use") {
            const entry = calls.get(text(field(item, "id")));

            if (entry) {
                entry.command = text(field(field(item, "input"), "command"));
                entry.agent = agent;
                entry.cwd = text(field(row, "cwd")) || undefined;
            }
        } else if (type === "tool_result") {
            const entry = calls.get(text(field(item, "tool_use_id")));
            const result = field(row, "toolUseResult");

            if (!entry) {
                continue;
            }

            entry.finished = true;

            if (field(item, "is_error") === true) {
                const body = field(item, "content");
                entry.errored = (typeof body === "string" ? body : "").split("\n")[0]?.slice(0, 80) ?? "failed";
            }

            entry.background = typeof field(result, "backgroundTaskId") === "string";

            const native = field(field(result, "bashEditDiff"), "files");

            if (Array.isArray(native)) {
                entry.native = native.map((file) => text(field(file, "filePath"))).filter((path) => path.length > 0);
            }
        }
    }

    const attachment = field(row, "attachment");

    if (field(attachment, "type") === "hook_success" && field(attachment, "hookEvent") === "PostToolUse") {
        const id = text(field(attachment, "toolUseID"));
        const stdout = text(field(attachment, "stdout"));
        const entry = calls.get(id);
        // Background tasks this call's post phase printed: the blocks under each heading are theirs.
        const flushed = [...calls.values()].filter((item) => item.flushedBy === id && item.task && !item.blocks);

        if (stdout.length === 0 || ((!entry || entry.blocks) && flushed.length === 0)) {
            return undefined;
        }

        try {
            const message = text(field(SafeJSON.parse(stdout, { strict: true }), "systemMessage"));

            if (message.length === 0) {
                return undefined;
            }

            const read = readMessage(message);

            if (entry && !entry.blocks) {
                entry.blocks = read.blocks;
                entry.notes = read.notes;
                entry.chars ??= read.chars;
            }

            for (const item of flushed) {
                const part = read.tasks.find((task) => task.id === item.task);

                if (part) {
                    item.blocks = part.blocks;
                    item.notes = part.notes;
                }
            }

            return id;
        } catch {
            // Another hook's output on the same event.
        }
    }

    return undefined;
}

function localTime(at: string): string {
    // `sv-SE` prints ISO order (`2026-10-14 22:59:30`) in the machine's own time zone.
    return new Date(at).toLocaleString("sv-SE");
}

/** Colour for `diff log`: picocolors on a terminal, these no-ops elsewhere. */
export interface LogColours {
    dim: (text: string) => string;
    bold: (text: string) => string;
    green: (text: string) => string;
    red: (text: string) => string;
    yellow: (text: string) => string;
    cyan: (text: string) => string;
}

const PLAIN: LogColours = {
    dim: (text) => text,
    bold: (text) => text,
    green: (text) => text,
    red: (text) => text,
    yellow: (text) => text,
    cyan: (text) => text,
};

export interface FormatOptions {
    extended: boolean;
    /** The whole command in a fence, rather than its first line and the lines that name a file. */
    fullCommand?: boolean;
    colours?: LogColours;
}

const SLICE = 110;

/** `line` cut to about `SLICE` columns around `needle`, so the part that names the file stays visible. */
function around(line: string, needle: string | undefined): string {
    const flat = line.trim().replace(/\s+/g, " ");

    if (flat.length <= SLICE) {
        return flat;
    }

    const at = needle ? flat.indexOf(needle) : -1;
    const start = at < 0 ? 0 : Math.max(0, Math.min(at - 40, flat.length - SLICE));

    return `${start > 0 ? "…" : ""}${flat.slice(start, start + SLICE)}${start + SLICE < flat.length ? "…" : ""}`;
}

/**
 * What to print of the command: its first line, then every other line that names one of the
 * files (by file name), in command order, with the names highlighted. That is the part that
 * decided whether a file counted as named by the command.
 */
export function commandSlices({
    command,
    files,
    colours = PLAIN,
}: {
    command: string;
    files: string[];
    colours?: LogColours;
}): string[] {
    const lines = command.trim().split("\n");
    const names = [...new Set(files.map((path) => basename(path)).filter((name) => name.length > 0))];
    const mark = (text: string) =>
        names.reduce((marked, name) => marked.split(name).join(colours.bold(colours.yellow(name))), text);
    // The first line from its start, because that says what ran; a name it holds past the cut
    // gets a slice of its own.
    const first = (lines[0] ?? "").trim().replace(/\s+/g, " ");
    const out = [mark(around(first, undefined))];
    const late = names.find((name) => first.indexOf(name) > SLICE - name.length);

    if (late) {
        out.push(mark(around(first, late)));
    }

    let last = 0;

    lines.forEach((line, index) => {
        const name = names.find((candidate) => line.includes(candidate));

        if (index === 0 || !name) {
            return;
        }

        if (index > last + 1) {
            out.push(colours.dim("…"));
        }

        out.push(mark(around(line, name)));
        last = index;
    });

    if (lines.length > last + 1 && lines.length > 1) {
        out.push(colours.dim(`… (${lines.length} lines)`));
    }

    return out;
}

function namedBy(command: string | undefined, path: string): boolean {
    return command?.includes(basename(path)) === true;
}

function attributedOf(value: unknown): Record<string, string> | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }

    return Object.fromEntries(
        Object.entries(value).filter((pair): pair is [string, string] => typeof pair[1] === "string")
    );
}

/** One line per rule of `diff/attribution.ts`, for a printed file and for a declined one. */
export const RULE_MEANING: Record<string, string> = {
    "read-only": "the command cannot write",
    named: "named by the command",
    "other-named": "another call named it while this one ran",
    "other-wrote": "another session wrote it while this command ran",
    "other-call": "another call or file tool of this session named it while this one ran",
    "named-folder": "inside a folder the command names",
    scripted: "a script the command runs names it",
    "foreign-owned": "another session wrote it in the hour before, this session did not after that",
    "own-file": "this session wrote or read this file before",
    "own-root": "changed while it ran, in a root only this session works in, inside a folder it works in or names",
    contested: "changed while it ran, while an agent the hook cannot see worked in the same repository",
    unproven: "changed while it ran, no proof it was this session",
};

/** What the post record says made a printed file the call's, or a guess from the command text for older records. */
function attributionNote(entry: DiffLogEntry, path: string, colours: LogColours): string {
    const label = path.replace(/^…/, "");
    const recorded = Object.entries(entry.attributed ?? {}).find(([file]) => file.endsWith(label))?.[1];
    const meaning: Record<string, string> = {
        named: "named by the command",
        "named folder": "inside a folder the command names",
        mentioned: "mentioned earlier in the session",
        runner: "changed while it ran, no other writer known",
        writer: "reported by a writer's journal",
        ...RULE_MEANING,
    };

    if (recorded) {
        const text = meaning[recorded] ?? recorded;
        return recorded === "named" ? text : colours.yellow(text);
    }

    return namedBy(entry.command, path) ? "named by the command" : colours.yellow("NOT named by the command");
}

function decisionWord(decision: string, colours: LogColours): string {
    if (decision === "emitted") {
        return colours.green(decision);
    }

    if (decision === "failed") {
        return colours.red(decision);
    }

    return decision === "noted" ? colours.yellow(decision) : colours.dim(decision);
}

/** The narrative lines for one entry. `extended` adds the transcript facts. */
export function formatEntry(entry: DiffLogEntry, options: FormatOptions): string[] {
    const colours = options.colours ?? PLAIN;
    const who = `${colours.bold(entry.session.slice(0, 8))}${entry.agent ? colours.dim(`/${entry.agent.slice(0, 14)}`) : ""}`;
    const files = [...entry.files, ...entry.others, ...(entry.blocks ?? []).map((block) => block.path)];
    const lines = [
        `${colours.dim(`[${localTime(entry.at)}]`)} ${who} ran ${entry.command === undefined ? "a Bash call" : ""}`.trimEnd(),
    ];

    if (entry.command !== undefined) {
        if (options.fullCommand) {
            lines.push(
                "    ```sh",
                ...entry.command
                    .trim()
                    .split("\n")
                    .map((line) => `    ${line}`),
                "    ```"
            );
        } else {
            lines.push(
                ...commandSlices({ command: entry.command, files, colours }).map((line) => `    ${colours.cyan(line)}`)
            );
        }
    }

    if (entry.decision === "failed") {
        if (options.extended && entry.finished !== true) {
            lines.push(
                `  -> ${colours.yellow("no post record yet")}: the call is still running, or its session ended first`
            );
        } else if (entry.errored) {
            lines.push(
                `  -> ${colours.red("no diff")}: the call failed (${entry.errored}), and a failed call gets no post phase`
            );
        } else {
            lines.push(`  -> ${colours.red("no diff")}: ${entry.reason}`);
        }

        return lines;
    }

    if (entry.background) {
        lines.push(`  -> ${colours.yellow("background")}: the post phase ran when the call started, not when it ended`);
    }

    if (entry.decision === "emitted") {
        const blocks = entry.blocks ?? [];
        const facts = [
            entry.chars === undefined ? "" : `${entry.chars.toLocaleString("en-US")} chars`,
            entry.elided ? `${entry.elided} lines cut` : "",
            entry.dropped ? `${entry.dropped} files past the cap` : "",
        ].filter((fact) => fact.length > 0);
        lines.push(
            `  -> ${decisionWord("emitted", colours)} a diff block for ${entry.files.length} file(s)${facts.length > 0 ? ` (${facts.join(", ")})` : ""}:`
        );

        if (options.extended && blocks.length > 0) {
            for (const block of blocks) {
                const changed = block.added + block.removed;
                const shown =
                    block.changedShown >= changed
                        ? "every changed line shown"
                        : colours.yellow(`${block.changedShown} of ${changed} changed lines shown`);
                const named = attributionNote(entry, block.path, colours);
                const counts = `${colours.green(`+${block.added}`)} ${colours.red(`-${block.removed}`)}`;
                lines.push(`     -> ${block.verb} ${colours.bold(block.path)} (${counts}): ${shown}, ${named}`);
            }
        } else {
            for (const file of entry.files) {
                lines.push(`     -> ${colours.bold(file)}`);
            }
        }
    } else {
        const what = entry.decision === "noted" ? "one-line notes, no diff block" : "nothing printed";
        lines.push(`  -> ${decisionWord(entry.decision, colours)}: ${what}`);
    }

    lines.push(`  -> ${colours.dim("because:")} ${entry.reason}`);

    for (const note of entry.notes ?? []) {
        lines.push(`  -> ${colours.dim("note:")} ${note}`);
    }

    if (entry.declined && Object.keys(entry.declined).length > 0) {
        // Grouped by rule: a call that changed 400 files another session owns is one line, not 400.
        const byRule = new Map<string, string[]>();

        for (const [path, rule] of Object.entries(entry.declined)) {
            byRule.set(rule, [...(byRule.get(rule) ?? []), basename(path)]);
        }

        for (const [rule, names] of byRule) {
            const more = names.length > 6 ? ` and ${names.length - 6} more` : "";
            lines.push(
                `  -> ${colours.dim("not shown:")} ${names.slice(0, 6).join(", ")}${more} ${colours.yellow(`(${RULE_MEANING[rule] ?? rule})`)}`
            );
        }
    } else if (entry.others.length > 0 && !(entry.notes ?? []).some((note) => note.includes("changed by others"))) {
        lines.push(`  -> ${colours.dim("left to others:")} ${entry.others.map((path) => basename(path)).join(", ")}`);
    }

    if (options.extended && entry.skipped.length > 0) {
        lines.push(`  -> ${colours.dim("capture skipped:")} ${entry.skipped.join("; ")}`);
    }

    if (entry.fullDiff) {
        lines.push(`  -> ${colours.dim("full diff:")} ${entry.fullDiff}`);
    }

    if (entry.native && entry.native.length > 0) {
        lines.push(`  -> ${colours.red("Claude Code's own Bash diff")} showed: ${entry.native.join(", ")}`);
    }

    return lines;
}

/** One count per decision, for the footer. */
export function decisionCounts(entries: DiffLogEntry[]): Map<string, number> {
    const counts = new Map<string, number>();

    for (const entry of entries) {
        counts.set(entry.decision, (counts.get(entry.decision) ?? 0) + 1);
    }

    return counts;
}
