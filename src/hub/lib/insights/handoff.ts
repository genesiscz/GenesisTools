import { isHarnessDeliveryText, isWrapperUserText } from "@genesiscz/utils/agent-sessions/user-text";
import type { TranscriptProvider, TranscriptTool, TranscriptTurn } from "@genesiscz/utils/ai/transcripts";
import {
    isFailedTool,
    keyArgument,
    summarizeTools,
    toolDisplayName,
    toolKind,
} from "@genesiscz/utils/ai/transcripts/tool-kind";
import { promptLabel, sectionsOf } from "@genesiscz/utils/ai/transcripts/turn-cost";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { clipOneLine } from "@genesiscz/utils/string";

// The handoff composer: a markdown brief of a range of prompts, built from the transcript's
// structure alone (no model call), so the same range always gives the same text. The hub's
// composer sheet, `tools hub handoff` and a posted handoff (`--post`) all print this.

export const DEFAULT_HANDOFF_PROMPTS = 5;
/** The "What happened" list keeps the latest this many prompts of a long range. */
const MAX_HAPPENED = 40;
const MAX_FILES = 25;
const MAX_OPEN_ITEMS = 12;

export type HandoffRange = { last: number } | { from: number; to: number };

export interface HandoffMeta {
    sessionId: string;
    provider: TranscriptProvider;
    title?: string | null;
    cwd?: string | null;
    branch?: string | null;
    /** `claude --resume <id>`, when the caller knows how this session resumes. */
    resumeCommand?: string | null;
}

export interface HandoffFile {
    path: string;
    edits: number;
    writes: number;
    reads: number;
}

export interface HandoffCommit {
    sha: string;
    branch: string;
    subject: string;
}

export interface HandoffDraft {
    title: string;
    markdown: string;
    /** "#N" numbers of the first and last prompt in the range; 0 when the range has no prompt. */
    fromNumber: number;
    toNumber: number;
    promptCount: number;
    goal: string;
    openItems: string[];
    changedFiles: HandoffFile[];
    readFiles: string[];
    commits: HandoffCommit[];
}

export class HandoffRangeError extends Error {}

/**
 * Inline code that survives backticks inside the value: the fence is one backtick longer than the longest
 * run in it, and a value that starts or ends with one is padded, as CommonMark requires.
 */
export function code(text: string): string {
    const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
    const fence = "`".repeat(longest + 1);
    const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
    return `${fence}${pad}${text}${pad}${fence}`;
}

/** What the user typed: an Esc marker or a delivered peer message is not one of "the last N prompts". */
function promptIndices(turns: readonly TranscriptTurn[]): number[] {
    return turns.flatMap((turn, index) => (turn.role === "user" && !isHarnessDeliveryText(turn.text) ? [index] : []));
}

/**
 * The turns the range covers: from its first prompt up to the next prompt after its last one. `turns` start at the
 * session's turn `offset` (a window of a large session); the indexes returned are into `turns`.
 */
export function selectRange(
    turns: readonly TranscriptTurn[],
    range: HandoffRange,
    offset = 0
): { start: number; end: number; prompts: number[] } {
    // An invalid range throws from any window, one without a prompt included.
    if ("last" in range && (!Number.isInteger(range.last) || range.last < 1)) {
        throw new HandoffRangeError(`--last takes a positive whole number, got ${range.last}`);
    }

    if (!("last" in range) && range.from > range.to) {
        throw new HandoffRangeError(`--from ${range.from} comes after --to ${range.to}`);
    }

    const prompts = promptIndices(turns);

    if (prompts.length === 0) {
        return { start: 0, end: turns.length, prompts: [] };
    }

    let picked: number[];

    if ("last" in range) {
        picked = prompts.slice(-range.last);
    } else {
        picked = prompts.filter((index) => offset + index + 1 >= range.from && offset + index + 1 <= range.to);

        if (picked.length === 0) {
            throw new HandoffRangeError(
                `no prompt between #${range.from} and #${range.to}; prompts run from #${offset + (prompts[0] ?? 0) + 1} to #${offset + (prompts.at(-1) ?? 0) + 1}`
            );
        }
    }

    const first = picked[0] ?? 0;
    const lastPrompt = picked.at(-1) ?? first;
    const next = prompts.find((index) => index > lastPrompt);
    return { start: first, end: next ?? turns.length, prompts: picked };
}

/**
 * Whether a window of the session's turns, `turns` from its turn `offset` of `total`, composes the same draft of
 * `range` as every turn would: it holds every prompt of the range, the prompt after it (or the session's end), and the
 * range's goal (its first work prompt, else the last one before it). The session's first work prompt, which names a
 * draft without a title, is not checked here.
 */
export function handoffWindowHolds(options: {
    turns: readonly TranscriptTurn[];
    offset: number;
    total: number;
    range: HandoffRange;
}): boolean {
    const { turns, offset, total, range } = options;
    const toEnd = offset + turns.length >= total;

    if (offset === 0 && toEnd) {
        return true;
    }

    const prompts = promptIndices(turns);
    let picked: number[];

    if ("last" in range) {
        // An invalid count throws the same error from any window.
        if (!Number.isInteger(range.last) || range.last < 1) {
            return true;
        }

        picked = prompts.slice(-range.last);

        if (!toEnd || (offset > 0 && picked.length < range.last)) {
            return false;
        }
    } else {
        if (range.from > range.to) {
            return true;
        }

        picked = prompts.filter((index) => offset + index + 1 >= range.from && offset + index + 1 <= range.to);

        // A range that starts before the window or ends after it, or has no prompt (its error names the session's first
        // and last prompt).
        if (offset > range.from - 1 || (!toEnd && offset + turns.length < range.to) || picked.length === 0) {
            return false;
        }
    }

    const start = picked[0] ?? 0;
    const lastPrompt = picked.at(-1) ?? start;
    const next = prompts.find((index) => index > lastPrompt);

    // The range's last turn is the one before the next prompt, or the session's last one.
    if (next === undefined && !toEnd) {
        return false;
    }

    const end = next ?? turns.length;
    return (
        turns.slice(start, end).some(isWorkPrompt) || (offset === 0 ? true : turns.slice(0, start).some(isWorkPrompt))
    );
}

/** The session's first prompt that states work, which names a draft without a title. */
export function firstWorkPrompt(turns: readonly TranscriptTurn[]): TranscriptTurn | undefined {
    return turns.find(isWorkPrompt);
}

function isAbsolutePath(value: string): boolean {
    return (value.startsWith("/") || value.startsWith("~")) && !value.includes("\n");
}

function patchPaths(patch: string): string[] {
    const prefixes = ["*** Update File: ", "*** Add File: ", "*** Delete File: "];
    return patch.split("\n").flatMap((line) => {
        const prefix = prefixes.find((candidate) => line.startsWith(candidate));
        return prefix ? [line.slice(prefix.length).trim()] : [];
    });
}

function filesOf(tools: readonly TranscriptTool[]): Map<string, HandoffFile> {
    const files = new Map<string, HandoffFile>();
    const touch = (path: string, field: "edits" | "writes" | "reads") => {
        const clean = path.trim();

        if (!isAbsolutePath(clean)) {
            return;
        }

        const file = files.get(clean) ?? { path: clean, edits: 0, writes: 0, reads: 0 };
        file[field] += 1;
        files.set(clean, file);
    };

    for (const tool of tools) {
        const kind = toolKind(tool.name);

        if (kind === "edit") {
            if (tool.name === "apply_patch" || tool.inputPreview.includes("*** ")) {
                for (const path of patchPaths(tool.inputPreview)) {
                    touch(path, "edits");
                }
            } else if (tool.name === "Write" || tool.name === "write_file" || tool.name === "create_file") {
                touch(tool.inputPreview, "writes");
            } else {
                touch(tool.inputPreview, "edits");
            }
        } else if (kind === "read") {
            touch(tool.inputPreview, "reads");
        }
    }

    return files;
}

const COMMIT_LINE = /^\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.+)$/gm;

function commitsOf(tools: readonly TranscriptTool[]): HandoffCommit[] {
    const commits: HandoffCommit[] = [];
    const seen = new Set<string>();

    for (const tool of tools) {
        if (toolKind(tool.name) !== "command" || !tool.inputPreview.includes("git") || !tool.result) {
            continue;
        }

        for (const match of tool.result.matchAll(COMMIT_LINE)) {
            const [, branch = "", sha = "", subject = ""] = match;

            if (!seen.has(sha)) {
                seen.add(sha);
                commits.push({ sha, branch, subject: subject.trim() });
            }
        }
    }

    return commits;
}

/**
 * The first one or two sentences of a reply, on one line. The cut is at the second sentence end outside an inline
 * code span; the text before it is kept whole. A reply with fewer than two sentence ends is kept whole, up to `max`,
 * so an unpunctuated last sentence ("Tests still need running") is not lost. Matching sentence-shaped pieces dropped
 * whatever did not match, and a dot inside a code span such as `` `/docs/v1.2` `` started a "sentence" mid-span, so
 * the line opened "`), and …" (hub inventory H9).
 */
export function gist(text: string, max = 280): string {
    const flat = text.replace(/\s+/g, " ").trim();
    const spans: string[] = [];
    // Code spans become one opaque character each, so their dots and question marks end nothing. A span closes only
    // at a backtick run as long as the one that opened it, as in Markdown: ``a ` b`` holds a single backtick.
    const masked = flat.replace(/(?<!`)(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, (span) => {
        spans.push(span);
        return `${spans.length - 1}`;
    });
    let end = -1;
    let ends = 0;

    for (const match of masked.matchAll(/[.!?]+(?=\s|$)/g)) {
        ends++;
        end = match.index + match[0].length;

        if (ends === 2) {
            break;
        }
    }

    const lead = (ends === 2 ? masked.slice(0, end) : masked).replace(
        /(\d+)/g,
        (_, index: string) => spans[Number(index)] ?? ""
    );
    return clipOneLine(lead.trim() || flat, max);
}

/** "2026-10-06 11:47 to 11:49" in local time, the second date only when the day changes. */
function localSpan(from: string, to: string): string {
    const start = formatLocalDateTimeStamp(from, { seconds: false });
    const end = formatLocalDateTimeStamp(to, { seconds: false });
    return start.slice(0, 10) === end.slice(0, 10) ? `${start} to ${end.slice(11)}` : `${start} to ${end}`;
}

const TODO_LINE =
    /^\s*(?:[-*]\s*)?(?:\[ \]|TODO\b|⏳|❓|Next:|Next step|Remaining|Pending|Open:|Still to do|Not done|Blocked)/i;

/** Items a next agent has to pick up, most urgent first. */
function openItemsOf(turns: readonly TranscriptTurn[], isRangeEnd: boolean): string[] {
    const items: string[] = [];
    const last = turns.at(-1);

    // A task result or peer message after the prompt is not its reply.
    const lastOwn = turns.findLast((turn) => !(turn.role === "user" && isHarnessDeliveryText(turn.text)));

    if (lastOwn?.role === "user") {
        items.push(`Answer the last prompt, which has no reply yet: "${clipOneLine(lastOwn.text, 200)}"`);
    }

    const tools = turns.flatMap((turn) => turn.tools);

    if (isRangeEnd && last && last.role !== "user") {
        for (const tool of last.tools.filter((candidate) => candidate.result === null)) {
            items.push(`${toolDisplayName(tool.name)} was still running: ${code(keyArgument(tool))}`);
        }
    }

    // A failure a later call of the same tool and argument fixed is history, not an open item.
    const settled = new Set<string>();

    for (const tool of [...tools].reverse()) {
        const key = `${tool.name}\u0000${keyArgument(tool)}`;

        if (!isFailedTool(tool)) {
            settled.add(key);
            continue;
        }

        if (settled.has(key)) {
            continue;
        }

        settled.add(key);
        const firstLine = tool.result
            ?.split("\n")
            .find((line) => line.trim())
            ?.trim();
        const exit = tool.exitCode !== undefined && tool.exitCode !== 0 ? ` (exit ${tool.exitCode})` : "";
        items.push(
            `${toolDisplayName(tool.name)} failed${exit}: ${code(keyArgument(tool))}${firstLine ? `: ${clipOneLine(firstLine, 160)}` : ""}`
        );
    }

    const reply = turns.findLast((turn) => turn.role !== "user" && turn.text.trim());

    for (const line of reply?.text.split("\n") ?? []) {
        if (TODO_LINE.test(line)) {
            items.push(`From the last reply: ${clipOneLine(line.replace(/^\s*[-*]\s*/, ""), 200)}`);
        }
    }

    return items.slice(0, MAX_OPEN_ITEMS);
}

function fileLine(file: HandoffFile): string {
    const changes = file.edits + file.writes;
    const what = file.writes > 0 && file.edits === 0 ? "written" : `${changes} edit${changes === 1 ? "" : "s"}`;
    return `- ${code(file.path)} (${what})`;
}

const CONTINUATION = "This session is being continued from a previous conversation";

/** A prompt that states work: not a slash command, a compaction's summary, or a harness delivery. */
function isWorkPrompt(turn: TranscriptTurn): boolean {
    const text = turn.text.trim();
    return (
        turn.role === "user" &&
        text.length > 0 &&
        !text.startsWith("/") &&
        !text.startsWith(CONTINUATION) &&
        !isWrapperUserText(text)
    );
}

/**
 * The goal: the range's first prompt that states work, else the last such prompt before the range
 * (a range that opens with `/compact` still carries the task it continues).
 */
function goalPrompt(turns: readonly TranscriptTurn[], start: number, end: number): TranscriptTurn | undefined {
    return (
        turns.slice(start, end).find(isWorkPrompt) ??
        turns.slice(0, start).findLast(isWorkPrompt) ??
        turns.slice(start, end).find((turn) => turn.role === "user")
    );
}

/** The markdown brief of `range`. Throws `HandoffRangeError` for a range with no prompt in it. */
export function composeHandoff(options: {
    turns: readonly TranscriptTurn[];
    /**
     * The session's turn at which `turns` start: a window of the newest turns that `handoffWindowHolds` accepted. Its
     * prompts keep their session-wide #N numbers.
     */
    offset?: number;
    /** The session's first work prompt, for a window of the session that may not hold it; null when it has none. */
    firstWorkPrompt?: TranscriptTurn | null;
    meta: HandoffMeta;
    range: HandoffRange;
}): HandoffDraft {
    const { turns, meta } = options;
    const offset = options.offset ?? 0;
    const { start, end, prompts } = selectRange(turns, options.range, offset);
    const slice = turns.slice(start, end);
    const tools = slice.flatMap((turn) => turn.tools);
    const goalTurn = goalPrompt(turns, start, end);
    const fromNumber = prompts.length > 0 ? offset + (prompts[0] ?? 0) + 1 : 0;
    const toNumber = prompts.length > 0 ? offset + (prompts.at(-1) ?? 0) + 1 : 0;
    // Without a title, the session is named by its first working prompt, not by the range's.
    const first = options.firstWorkPrompt !== undefined ? options.firstWorkPrompt : firstWorkPrompt(turns);
    const namedBy = first ?? goalTurn;
    const name = meta.title?.trim() || (namedBy ? promptLabel(namedBy.text, 80) : meta.sessionId.slice(0, 8));
    const title = clipOneLine(`Continue: ${name}`, 120);
    const goal = goalTurn ? goalTurn.text.trim() : "";
    const files = [...filesOf(tools).values()];
    const changedFiles = files.filter((file) => file.edits + file.writes > 0);
    const readFiles = files.filter((file) => file.edits + file.writes === 0).map((file) => file.path);
    const commits = commitsOf(tools);
    const openItems = openItemsOf(slice, end === turns.length);

    const lines: string[] = [`# ${title}`, ""];
    const place = [
        `Session ${code(meta.sessionId)} (${meta.provider})`,
        meta.cwd ? `folder ${code(meta.cwd)}` : null,
        meta.branch ? `branch ${code(meta.branch)}` : null,
    ].filter((part): part is string => part !== null);
    lines.push(`- ${place.join(" · ")}`);

    if (prompts.length > 0) {
        // Local time: every time shown to the user is (a UTC stamp read as local was two hours off in summer).
        const firstAt = slice.find((turn) => turn.at)?.at;
        const lastAt = slice.findLast((turn) => turn.at)?.at;
        const when = firstAt && lastAt ? `, ${localSpan(firstAt, lastAt)}` : "";
        lines.push(
            `- Range: prompts #${fromNumber} to #${toNumber} (${prompts.length} prompt${prompts.length === 1 ? "" : "s"}${when})`
        );
    }

    if (meta.resumeCommand) {
        lines.push(
            `- Resume: ${code(meta.cwd ? `cd '${meta.cwd.replaceAll("'", "'\\''")}' && ${meta.resumeCommand}` : meta.resumeCommand)}`
        );
    }

    lines.push("", "## Goal", "");
    lines.push(
        goal
            ? goal
                  .split("\n")
                  .map((line) => `> ${line}`)
                  .join("\n")
            : "_The range has no prompt._"
    );

    lines.push("", "## What happened", "");
    const sections = sectionsOf(slice);
    const shown = sections.slice(-MAX_HAPPENED);

    if (sections.length > shown.length) {
        lines.push(`_${sections.length - shown.length} earlier prompts are left out._`, "");
    }

    for (const section of shown) {
        const sectionTools = section.turns.flatMap((turn) => turn.tools);
        const failed = sectionTools.filter(isFailedTool).length;
        const reply = section.turns.findLast((turn) => turn.role !== "user" && turn.text.trim());
        const summary = [summarizeTools(sectionTools), failed > 0 ? `${failed} failed` : ""]
            .filter(Boolean)
            .join(" · ");
        const heading =
            section.number > 0
                ? `**#${offset + start + section.index + 1}** ${section.label}`
                : `**Before the first prompt**`;
        lines.push(`- ${heading}`);

        if (summary) {
            lines.push(`  - ${summary}`);
        }

        if (reply) {
            lines.push(`  - ${gist(reply.text)}`);
        }
    }

    lines.push("", "## Files touched", "");

    if (changedFiles.length === 0 && readFiles.length === 0) {
        lines.push("_No file reads or edits in this range._");
    }

    for (const file of changedFiles.slice(0, MAX_FILES)) {
        lines.push(fileLine(file));
    }

    if (changedFiles.length > MAX_FILES) {
        lines.push(`- …and ${changedFiles.length - MAX_FILES} more changed files`);
    }

    if (readFiles.length > 0) {
        lines.push(`- Read only: ${readFiles.length} file${readFiles.length === 1 ? "" : "s"}`);
    }

    if (commits.length > 0) {
        lines.push("", "## Commits", "");

        for (const commit of commits) {
            lines.push(`- ${code(commit.sha.slice(0, 10))} ${commit.subject} (${commit.branch})`);
        }
    }

    lines.push("", "## Open items", "");

    if (openItems.length === 0) {
        lines.push("_Nothing open that the transcript shows. Check the goal against the last reply._");
    }

    for (const item of openItems) {
        lines.push(`- [ ] ${item}`);
    }

    return {
        title,
        markdown: `${lines.join("\n")}\n`,
        fromNumber,
        toNumber,
        promptCount: prompts.length,
        goal,
        openItems,
        changedFiles,
        readFiles,
        commits,
    };
}
