/**
 * fable-replace — the vocabulary. Every op shape, edit shape and result shape.
 * Pure types, type imports only, zero behaviour. Read this first to learn what can be
 * declared; read the module that owns each behaviour to learn what it does.
 */

import type { AfterWriteChecks, CheckLevel } from "./checks/run-checks";
import type { CheckNote } from "./checks/types";

/**
 * Literal find/replace. The workhorse — behaves like the Edit tool:
 * with `count: 1` (default) the needle must occur exactly once in the file;
 * `count: n` requires exactly n occurrences (all are replaced);
 * `count: "all"` replaces every occurrence and requires at least one.
 */
export interface LiteralOp {
    kind?: "replace";
    /** Exact text to find — copy it verbatim from the file, indentation included. */
    find: string;
    replace: string;
    /** Occurrence contract. Default 1 = "exactly once". */
    count?: number | "all";
    /**
     * The 1-based line on which the one occurrence to change starts, when the needle occurs more than once: a line of the
     * file as it was before this run, whatever the ops above this one added or removed.
     */
    atLine?: number;
    /** Match only where the needle STARTS a line, what `<<< delete` compiles to: "foo" never matches inside "notfoo". */
    wholeLines?: boolean;
    /** If true, a non-match is reported as SKIP instead of MISS and doesn't fail the run. */
    optional?: boolean;
    /** Free-text tag shown in the report instead of a needle preview. */
    label?: string;
    /** Set by a move or a copy on its paste op (an `at=replace` swap); reported on the op's result. */
    pasted?: PastedBlock;
}

/**
 * Where a move or a copy took the block it pastes, as the op that pastes it reports it: a caller pins the next run with
 * `sha256` (`sha256=` on the marker) instead of parsing it out of the op's description.
 */
export interface PastedBlock {
    /** `cut`: the block left `from`. `copy`: `from` is untouched. */
    mode: "cut" | "copy";
    /** The source file, as the move named it. */
    from: string;
    /** 1-based, inclusive: where the block sat in `from` when the batch was planned. */
    lines: [number, number];
    /** sha256 hex of the block's lines joined by "\n", what a `sha256=` guard compares with. */
    sha256: string;
}

/** Regex find/replace. `find` MUST carry the `g` flag when you expect multiple matches. */
export interface RegexOp {
    kind: "regex";
    find: RegExp;
    /** Replacement string ($1 etc. supported) or replacer function. */
    replace: string | ((substring: string, ...args: unknown[]) => string);
    /** Require exactly this many matches. Omit = require at least one. */
    expect?: number;
    optional?: boolean;
    label?: string;
}

/**
 * Delete everything between two anchors. The engine finds the `occurrence`-th
 * (default first) `from`, then the FIRST `to` after it.
 * `keepFrom`/`keepTo` (default false) keep the anchor text itself.
 */
export interface DeleteBlockOp {
    kind: "deleteBlock";
    from: string;
    to: string;
    keepFrom?: boolean;
    keepTo?: boolean;
    /** 1-based occurrence of `from` to anchor on. Default 1. */
    occurrence?: number;
    optional?: boolean;
    label?: string;
}

/** Like deleteBlock but substitutes `replace` for the removed region. */
export interface ReplaceBlockOp {
    kind: "replaceBlock";
    from: string;
    to: string;
    replace: string;
    keepFrom?: boolean;
    keepTo?: boolean;
    occurrence?: number;
    optional?: boolean;
    label?: string;
}

/**
 * Insert `text` immediately before/after the unique `anchor`, at that CHARACTER
 * position on the same line. Nothing is added around it: a trailing comment needs
 * its own leading space, a new line needs its own "\n". For whole lines under or
 * above the anchor's line use InsertLinesOp instead.
 */
export interface InsertOp {
    kind: "insertBefore" | "insertAfter";
    anchor: string;
    /** Inserted verbatim. */
    text: string;
    /** 1-based occurrence of the anchor. Default 1; anchor must occur at least that many times. */
    occurrence?: number;
    optional?: boolean;
    label?: string;
    /** Set by a move or a copy on its paste op (`at=after|before`); reported on the op's result. */
    pasted?: PastedBlock;
}

/**
 * Insert whole LINES before/after the line that contains the unique `anchor`.
 * The line-oriented cousin of InsertOp: "put this block under that line" without
 * caring where on the line the anchor sits. The anchor line itself stays exactly as
 * it was: never repeat it inside `text`. An anchor that starts with whitespace must
 * match at the start of a line, so a wrong indentation is a MISS, not a match.
 */
export interface InsertLinesOp {
    kind: "insertLinesBefore" | "insertLinesAfter";
    anchor: string;
    /** One or more lines, inserted literally: a trailing "\n" adds a blank line after the block. */
    text: string;
    optional?: boolean;
    label?: string;
}

/** Append lines at the end of the file. Literal like insertLines; the file always ends with one newline. */
export interface AppendOp {
    kind: "append";
    text: string;
    label?: string;
    /** Set by a move or a copy on its paste op (the default, append); reported on the op's result. */
    pasted?: PastedBlock;
}

/**
 * Replace the whole file with `content`, guarded by the hash of what is on disk now. The caller
 * never sends the old text back as a needle; a stale hash is a MISS whose reason names the
 * current hash, so the caller re-reads and retries. A rewrite is the first op of its file.
 */
export interface RewriteOp {
    kind: "rewrite";
    /** The whole new content. */
    content: string;
    /**
     * sha256 hex of the current content (utf8). Another hash is a MISS naming the current one. Required on a real run;
     * a dry run without it previews the rewrite, and its report hands back the file's hash as sha256Before.
     */
    expectSha256?: string;
    label?: string;
}

/** One module, and what the file takes from it. */
export interface ImportRequest {
    /** The module as the import line spells it: "./a", "node:path"; in Swift "Foundation" or "@testable Kit". */
    from: string;
    /** Names to import as values; "a as b" gives an alias. */
    names?: string[];
    /** Names to import as types only. A name that is a value import already stays one. */
    types?: string[];
    /** The local name of the default import. */
    default?: string;
    /** The local name of `import * as`. */
    namespace?: string;
}

/**
 * Makes sure that the file imports what `imports` lists: the names join the import of their module, or a new line goes
 * into the import block. What is there already changes nothing. The caller says where a name comes from; nothing is searched.
 */
export interface ImportsOp {
    kind: "imports";
    imports: ImportRequest[];
    label?: string;
}
export type PlacePart = "whole" | "doc" | "signature" | "params" | "body";

/**
 * An edit of a place that has a name: a declaration (`symbol`) or a Markdown section (`heading`). One of `replace`,
 * `append`, `before` and `after` says what happens there. What each part holds stands at the top of places.ts.
 */
export interface PlaceOp {
    kind: "place";
    /** `parseRow`, or with the names around it: `Model.reset`. */
    symbol?: string;
    /** `## State`, `State`, or a path of headings: `## Build > ### Options`. */
    heading?: string;
    /** The 1-based line of the declaration, when one name is declared more than once. */
    atLine?: number;
    /** What `replace` replaces. A section has `whole` and `body`. */
    part?: PlacePart;
    replace?: string;
    /** Text for the end of a section, below its sub-headings. */
    append?: string;
    /** Text that goes above the place, above its doc comment too. */
    before?: string;
    /** Text that goes below the place. */
    after?: string;
    /**
     * The caller's proof that it knows the text it replaces: the token an answer gave, that text, or the whole file as
     * the caller read it. Without it a replace is refused, because a name matches whatever somebody else wrote there.
     */
    was?: string;
    label?: string;
}
export type Op =
    | LiteralOp
    | RegexOp
    | DeleteBlockOp
    | ReplaceBlockOp
    | InsertOp
    | InsertLinesOp
    | AppendOp
    | DropCommentsOp
    | DeleteLinesOp
    | FuzzyOp
    | RewriteOp
    | ImportsOp
    | PlaceOp;

/**
 * How much of a file's change the report prints. "none": no diff, so the file's header line plus the op and failure lines. "stat": the header
 * with `+N -M`. "full": the diff under the line budgets.
 */
export type DiffLevel = "none" | "stat" | "full";

/**
 * A known-bad probe the verify command must report, proving the check covers the edited folder before
 * its green is trusted.
 */
export interface VerifyControl {
    /** A file name; the runner writes it into the probe folder, refusing an existing file. */
    probeName: string;
    probeContent: string;
    /** The verify must exit non-zero and print it with the probe there, or the control is "missed". */
    expectInOutput: string;
}

export interface FileEdit {
    /** Path to the file (absolute, or relative to `opts.cwd` / process.cwd()). */
    file: string;
    /** Applied in order. Later ops see the output of earlier ones. */
    ops?: Op[];
    /** Delete the file as part of the batch (ops must be absent). */
    delete?: boolean;
    /** Rename/move the file after ops are applied. */
    renameTo?: string;
    /** Allow `renameTo` to replace an existing file. Off by default — it is data loss. */
    overwrite?: boolean;
    /** Edit this file even though it looks generated. Per-file, so one false positive does not disarm the guard for the whole batch. */
    allowGenerated?: boolean;
    /** Create the file with this content if it does not exist (ops then apply on top). */
    createWith?: string;
    /** Substrings that MUST be present after all ops ran. */
    expectAfter?: string[];
    /** Substrings that MUST NOT be present after all ops ran. */
    absentAfter?: string[];
    /** Substrings that MUST NOT be present in a line the ops of this file added or changed; untouched lines may hold them. */
    absentInChange?: string[];
    /** Stage `renameTo` as a git rename (`git mv`) when the old path is tracked and has nothing staged. Real runs only. */
    gitMove?: boolean;
    /** This file's diff level; wins over the run's `diff`. */
    diff?: DiffLevel;
}

export interface RunOptions {
    /** Preview only: print diffs, write nothing. Also enabled by `--dry` on argv. */
    dryRun?: boolean;
    /** Snapshot originals + manifest here before writing; enables `rollback()`. */
    backupDir?: string;
    /** Allow reusing a backupDir that already holds a manifest. Off: reuse loses the first snapshot. */
    backupOverwrite?: boolean;
    /** Resolve relative FileEdit.file paths against this directory. */
    cwd?: string;
    /**
     * Write the files that fully passed even when other files have misses. Default false
     * (transactional). A partial run with misses is still a FAILURE: `run()` throws (or
     * exits 1) AFTER writing, and `report.ok` is false.
     */
    partial?: boolean;
    /** Print per-op OK lines too (MISS/SKIP always print). Default true. */
    verbose?: boolean;
    /** Print the per-file diff on a REAL run too (a dry run prints it unless `diff` says less). Default false. */
    showDiff?: boolean;
    /**
     * How much of each file's change to print. Unset: "full" on a dry run or with `showDiff`, else "none";
     * `verbose` does not change it (the CLI's `--quiet` passes "stat"). A FileEdit's own `diff` wins.
     */
    diff?: DiffLevel;
    /** Max diff lines printed per file in dry runs. Default 200. */
    maxDiffLines?: number;
    /** Total diff lines across the WHOLE dry run before diffs are suppressed. Default 2000. */
    maxTotalDiffLines?: number;
    /** Allow editing paths containing node_modules (off by default on purpose). */
    allowNodeModules?: boolean;
    /** Allow editing files that look machine-generated (off by default on purpose). */
    allowGenerated?: boolean;
    /** Parse every edited script and JSON, YAML or TOML file after the ops and fail the file if the sweep broke it. Default on. */
    syntaxCheck?: boolean;
    /**
     * Default `none`: the ops land as they are and no check runs. `fast`: before the write, add or drop the
     * import lines the change needs and format the files that were clean. `full`: after the write, also the type errors
     * this run added and the tests linked to its files; a defect there ends the run with code 3 and the files stay.
     */
    check?: CheckLevel;
    /**
     * Default true: every failure throws a `FableReplaceError` whose `code` is the exit
     * code (1 misses/verify/partial, 2 pre-flight), so a script can catch it and read
     * the report. `false` calls `process.exit(code)` instead; the CLI does that.
     */
    throwOnFailure?: boolean;
    /**
     * Shell command executed AFTER a successful write (e.g. "tsgo --noEmit" or
     * "bun run test path/to/suite"), captured, with stdin closed. A non-zero exit fails
     * the run with code 3 and the sweep STAYS WRITTEN: rolling back would restore the
     * very needles a re-sent spec matches, and that loop costs a full-context round trip
     * per turn. The undo command is printed instead; `report.verify` carries the verdict.
     * A script that wants atomic behaviour writes `catch { rollback({ backupDir }) }`.
     * Skipped when the run has misses (`partial`), refused together with `dryRun`.
     */
    verifyCommand?: string;
    /** Backstop for a hung check, in milliseconds. Default 15 minutes; there is no CLI flag. */
    verifyTimeoutMs?: number;
    /**
     * Epoch ms by which the run must answer, for a caller that stops waiting (an MCP client's call limit). The checks
     * of `check: "full"` and the verify command end by then as `unknown`, so the caller still learns what was written and how to undo it.
     */
    deadline?: number;
    /** Run this probe through `verifyCommand` first; a probe the command does not report ends the run as "unknown". */
    verifyControl?: VerifyControl;
    /**
     * Called once, right after the files are on disk and before any verify runs. The CLI
     * journals a "written" line here, so a check killed by a timeout still leaves a trace.
     */
    onWritten?: (info: { written: string[]; backupDir?: string }) => void;
    /**
     * After a successful write, scan `dirs` (default: cwd) for `names` and FAIL the run
     * when any survive in prose. The code is left written — a stale doc is a follow-up
     * edit, not a reason to roll back a green sweep.
     */
    leftoversCheck?: { names: string[]; dirs?: string[] };
}

export interface OpResult {
    status: "OK" | "MISS" | "SKIP" | "NOOP";
    /** Human description of the op. */
    desc: string;
    /** Why it missed (only for MISS/SKIP). */
    reason?: string;
    /** How many occurrences were found (literal/regex ops). */
    found?: number;
    /**
     * The count the op DECLARED, on OK and MISS alike: count or expect, "all" for an op that takes every match (a
     * regex, dropComments or deleteLines without expect, a count: "all"), and 1 for an op that acts once (an insert,
     * a block, append, rewrite).
     */
    expected: number | "all";
    /**
     * The 1-based line of each occurrence the op found, on OK and MISS alike: every match of a literal, fuzzy or
     * regex needle and every comment or line dropComments or deleteLines matched; for an anchor op (an insert, a
     * block) the line of the anchor it used, or on a MISS every line the anchor occurs on. Empty when nothing
     * matched, and for append and rewrite, which have no needle.
     */
    lines: number[];
    /** A rewrite MISS: the sha256 of the content on disk, to send back as expectSha256. */
    currentSha256?: string;
    /** The paste op of a move or a copy: where its block came from and what it hashes to. */
    pasted?: PastedBlock;
    /** A choice the op made that the caller did not write, told as a change of the run. */
    note?: string;
    /** Something about this op that a person should look at; it goes into the warnings of the run with a ⚠️. */
    warning?: string;
    /** Where the op stands in a JSON request: "[3].ops[1]". */
    place?: string;
}

/** One cut of an op, in the offsets of the text before it: `removed` characters at `at` became `added` others. */
export interface Splice {
    at: number;
    removed: number;
    added: number;
}

/** What one op's apply function returns: its result before applyOps adds the declared count. */
export interface AppliedOp {
    content: string;
    result: Omit<OpResult, "expected">;
    /** Every cut of the op in ascending order, when it knows them: they tell a later op which text is the file's own. */
    splices?: Splice[];
}

export interface FileResult {
    file: string;
    /** "refused": a pre-flight check refused the file, so the run planned nothing (exit 2); `reason` says why. */
    action: "edited" | "unchanged" | "deleted" | "renamed" | "created" | "failed-read" | "refused";
    /** Why pre-flight refused the file (action "refused" only); several reasons are joined with "; ". */
    reason?: string;
    /** The new path of a renamed file, relative like `file` (its renameTo). */
    renamedTo?: string;
    /** The sha256 of the content the run read from disk (none for a created file). */
    sha256Before?: string;
    ops: OpResult[];
    postConditionFailures: string[];
    /** Content before/after (in memory) — present for edited files. */
    changed: boolean;
    /** Lines added and removed, on every changed file. */
    diffStat?: { added: number; removed: number };
    /** Where the change is in the new content, as "12,40-44"; a pure removal names the line after it. */
    changedLines?: string;
    /** The printed diff, at the "full" level only. */
    diff?: string;
}

export interface RunReport {
    ok: boolean;
    files: FileResult[];
    /** What the run wrote, for a person: "Foo.ts → Bar.ts" after a rename, "a.ts (deleted)" after a delete. */
    written: string[];
    /** The same files as plain paths: the new path after a rename, the path of a deleted file. */
    writtenPaths: string[];
    missCount: number;
    /** The folder holding this run's backup; set only when the run backed a file up. */
    backupDir?: string;
    /** The captured verify verdict, when a verifyCommand ran. */
    verify?: VerifyResult;
    /** Every WARNING the run printed, so a caller that prints nothing (--json) still reads them. */
    warnings?: string[];
    /** What the checks did to the content beyond the ops: an import line added, a file formatted. */
    changes?: CheckNote[];
    /** The verdict of the type check and the linked tests of `check: "full"`. */
    checks?: AfterWriteChecks;
}

/** One file of a recon: how often the pattern occurs there, and whether the file declares it. */
export interface ReconRow {
    file: string;
    count: number;
    declares: boolean;
    /** `12: the text` of each line where a match starts, without its indent. Absent when the report leaves them out. */
    lines?: string[];
}

/** What `recon()` answers, and `--find --json` prints: every file that names the pattern. */
export interface ReconReport {
    v: 1;
    pattern: string;
    roots: string[];
    total: number;
    files: ReconRow[];
    /** How many lines the pattern stands on, when they are too many to show: then no row has `lines`. */
    linesLeftOut?: number;
}

/**
 * The run report as a JSON contract (`--json`, the MCP tool). A separate shape from RunReport, which
 * holds functions and grows freely; this one changes only with its version.
 */
export interface RunReportJson {
    v: 1;
    ok: boolean;
    exitCode: 0 | 1 | 2 | 3;
    dryRun: boolean;
    missCount: number;
    /** Plain paths: the new path after a rename (files[].renamedTo carries the pair), the path of a deleted file. */
    written: string[];
    /** Set only when the run backed a file up; a run that writes nothing has none. */
    backupDir?: string;
    files: Array<{
        file: string;
        renamedTo?: string;
        action: "edited" | "created" | "deleted" | "renamed" | "unchanged" | "failed-read" | "refused";
        /** Why pre-flight refused the file (action "refused" only). */
        reason?: string;
        sha256Before?: string;
        diffStat?: { added: number; removed: number };
        /** Where the change is in the new content, as "12,40-44". Added in place in v1, optional. */
        changedLines?: string;
        diff?: string;
        ops: Array<{
            status: "OK" | "MISS" | "SKIP";
            /** On a MISS whose find and replace are the same text: it was found, it only changes nothing. Added in place in v1, optional. */
            noop?: true;
            desc: string;
            /** Where the op stands in the request, for `fix` ("[3].ops[1]"). Added in place in v1, optional. */
            place?: string;
            /** Added in place in v1, optional. */
            warning?: string;
            found?: number;
            expected: number | "all";
            reason?: string;
            lines: number[];
            currentSha256?: string;
            /** The paste op of a move or a copy: `{ mode, from, lines, sha256 }`. Added in place in v1, optional. */
            pasted?: PastedBlock;
        }>;
        postConditionFailures: string[];
    }>;
    verify?: {
        command: string;
        status: "pass" | "fail" | "unknown";
        exitCode: number | null;
        timedOut: boolean;
        control?: "caught" | "missed";
        shown: string[];
        outputFile?: string;
    };
    /** The WARNING lines of the run (a spec's, a verify command's, a git move that fell back, a check's). */
    warnings?: string[];
    /** What the checks changed beyond the ops. Added in place in v1, optional. */
    changes?: CheckNote[];
    /** The verdict of `check: "full"`. Added in place in v1, optional. */
    checks?: AfterWriteChecks;
    /**
     * Set when a run wrote nothing (a MISS, a refusal, a spec error): the input to fix for the next call. Input from
     * stdin is saved 1:1 in the session scratch folder; input from a file is that file. `next` is the command to run.
     */
    retry?: { file: string; door: "spec" | "edits" | "rename-module" | "resolve"; next: string };
    /**
     * Of a run that answered merge conflicts: the lines of a side that no answer kept, the closing lines written once
     * more between two sides that share them, and the ids still open.
     */
    conflicts?: {
        lost: { id: string; side: "ours" | "theirs"; lines: string[] }[];
        joined: { id: string; lines: string[] }[];
        open: string[];
    };
    /**
     * The thrown message: a refusal before any report exists (code 2), or the reason beside a report
     * run() threw (a stale prose mention after a green sweep, exit 3, has no other trace here).
     */
    error?: string;
}

export interface RunVerifyParams {
    /** The shell command, run through `sh -c` with cwd set. */
    command: string;
    cwd: string;
    /** Where `verify-output.txt` (the whole output) is written; none without a backup dir. */
    backupDir?: string;
    /** Default 15 minutes. */
    timeoutMs?: number;
    /** Run this probe through the command first; "missed" skips the real verify. */
    control?: VerifyControl;
    /** Absolute folder the probe is written into. Default `cwd`. */
    probeDir?: string;
}

export interface VerifyResult {
    command: string;
    /**
     * "pass" = exit 0. "fail" = a real non-zero exit. "unknown" = no exit status at all
     * (a signal, the timeout, output over the capture buffer): the sweep is on disk and
     * the verdict could not be measured, which is never reported as a test failure.
     */
    status: "pass" | "fail" | "unknown";
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    /** The output exceeded the capture buffer (ENOBUFS). */
    buffered: boolean;
    ms: number;
    /** Size of the whole captured output (stdout then stderr). */
    outputChars: number;
    /** The lines a reader is shown: the last 5 on a pass, head and tail on anything else. */
    shown: string[];
    /** The saved whole output, when a backup dir existed. */
    outputFile?: string;
    /** The spawn error message, when there was one. */
    error?: string;
    /** The verdict of the probe, when a control ran. "missed" comes with status "unknown". */
    control?: "caught" | "missed";
}

export interface CommentSpan {
    /** Absolute start offset of the comment (including the // or slash-star). */
    start: number;
    /** Absolute end offset (exclusive). Line comments end BEFORE the newline. */
    end: number;
    /** The raw comment text, delimiters included. */
    text: string;
    type: "line" | "block";
    /** 1-based line the comment starts on. */
    line: number;
}

export interface DropCommentsOptions {
    /** Only drop comments whose text contains this substring. */
    containing?: string;
    /** Only drop comments whose text matches this regex. */
    matching?: RegExp;
    /** Restrict to line or block comments. Default both. */
    scope?: "line" | "block" | "both";
    /** Require exactly this many comments to be dropped. */
    expect?: number;
}

/** Op form of dropComments, usable inside a FileEdit. */
export interface DropCommentsOp extends DropCommentsOptions {
    kind: "dropComments";
    optional?: boolean;
    label?: string;
}

/** Delete every full line containing a substring / matching a regex. */
export interface DeleteLinesOp {
    kind: "deleteLines";
    containing?: string;
    matching?: RegExp;
    /** Require exactly this many lines removed. Omit = at least one. */
    expect?: number;
    optional?: boolean;
    label?: string;
}

/**
 * Fuzzy variant of a literal op (exactly-once contract, whitespace-insensitive on the
 * FIND side only). `replace` is written verbatim, indentation and line endings included.
 */
export interface FuzzyOp {
    kind: "fuzzy";
    find: string;
    replace: string;
    /** Occurrence contract, like LiteralOp. Default 1 = exactly once. */
    count?: number | "all";
    optional?: boolean;
    label?: string;
}

export interface RollbackReport {
    restored: string[];
    /** Paths skipped because they changed after the sweep wrote them. */
    drifted: string[];
    /**
     * Paths the restore itself could not write, with the reason; these still hold the swept content. A recorded git
     * move that `git reset` could not unstage is listed here too, under its source path, and the restore goes on.
     */
    failed: { file: string; error: string }[];
}

// ── parameter objects ────────────────────────────────────────────────────────
// Every exported function with more than two inputs takes ONE object, so a call
// reads as prose and the --api dump shows every field with its doc.

/** `run({ edits, ...options })`: the batch plus every RunOptions field. */
export interface RunParams extends RunOptions {
    edits?: FileEdit[];
    /**
     * Blocks to move or copy between files. Each one is cut from `from` (or, with `mode: "copy"`, read
     * from it and left untouched) and pasted into `to` without the caller ever writing the body, so a
     * move cannot become an accidental rewrite. `sha256` and `expectStart` guard the located block,
     * and `at: { replace }` swaps a target declaration. Moves expand into ordinary edits and run in the
     * same transaction as `edits`, before them.
     */
    moves?: import("./move-blocks").MoveSpec[];
}

export interface PruneParams {
    /** Only dirs older than this are candidates. Default 12 hours. */
    ttlMs?: number;
    /** Cap per run, so a huge backlog is worked off over several runs. Default 50. */
    maxRemovals?: number;
    /** Dirs never touched, whatever their age: the current run's backup dir. */
    keep?: string[];
    /** The clock, for tests. */
    now?: number;
    /**
     * `session` (default): only this session's own scratch folder. `all-sessions`: every session's folder and the
     * legacy layout, for an explicit `--prune --all-sessions`; an ordinary run never sweeps another session's undo
     * trail (2026-10-27: a worker that inherited the lead's TMPDIR pruned 50 directories of other sessions).
     */
    scope?: "session" | "all-sessions";
}

export interface PruneReport {
    scanned: number;
    removed: number;
    /** Sum of the file sizes in the removed dirs. */
    bytes: number;
    /**
     * The folders that were swept. `session`: this session's folder (`sessionScratchRoot`). `all-sessions`: the shared
     * root (`scratchRoot`), plus this session's folder when it lies outside it (a harness session's folder under
     * `/tmp/<agent dir>`).
     */
    roots: string[];
}

export interface RollbackParams {
    backupDir: string;
    /** Restore files that changed after the sweep wrote them too. Default false. */
    force?: boolean;
    /**
     * Restore only these paths (as recorded in the manifest); every other entry is left
     * alone and not reported. The write-failure recovery passes the paths it actually wrote.
     */
    only?: string[];
}

export interface GrepPreviewParams {
    files: string[];
    /** A JS RegExp (lookahead works) or a literal string. */
    pattern: string | RegExp;
    /** Lines of context around each match. Default 2. */
    context?: number;
}

export interface LeftoversParams {
    /** Old names to hunt for. Identifiers are matched on word boundaries, anything else literally. */
    names: string[];
    /** Directories or files to scan. node_modules, build output and backup dirs are skipped. */
    dirs: string[];
    /** Suppress the printed summary. Default false. */
    quiet?: boolean;
}

export interface CountMatchesParams {
    files: string[];
    /** An identifier-looking string is matched on word boundaries; other strings literally; a RegExp as given (g forced). */
    pattern: string | RegExp;
    quiet?: boolean;
}

export interface FindFilesParams {
    roots: string[];
    /** Content filter: literal string or RegExp. REQUIRED — omitting it throws, rather than returning an empty list that reads as "no matches". */
    containing: string | RegExp;
    /** File extensions to keep. Default [".ts", ".tsx"]; [] keeps every file. */
    exts?: string[];
}

export interface SameOpsAcrossParams {
    files: string[];
    ops: Op[];
    /** Extra FileEdit fields (expectAfter, absentAfter, …) applied to every file. */
    extra?: Partial<FileEdit>;
}

export interface RenameSymbolParams {
    oldName: string;
    newName: string;
    /** Pin the match count for this one file. */
    expect?: number;
}

export interface RenameSymbolAcrossParams {
    /** A file list, or the map countMatches() returned (zero-match files are dropped, counts are pinned). */
    files: string[] | Record<string, number>;
    oldName: string;
    newName: string;
    extra?: Partial<FileEdit>;
    /**
     * A file that both IMPORTS and DECLARES `oldName` is a local wrapper; renaming its
     * declaration changes an unrelated helper, so such files are refused (thrown, code 2)
     * unless this is true. Drop them from `files` instead when in doubt.
     */
    includeShadowed?: boolean;
}

export interface ShadowedFilesParams {
    files: string[];
    /** The identifier being renamed. */
    name: string;
}

/** Sugar for a literal op: `all` (every occurrence) and `maybe` (optional). */
export interface LiteralSugarParams {
    find: string;
    replace: string;
    label?: string;
}

export interface DropParams {
    /** Exact chunk to delete; must occur exactly once. */
    find: string;
    label?: string;
}

export interface DropJsdocParams {
    /** The opening lines of the JSDoc block to delete, e.g. "/**\n * Legacy parity". */
    fromPrefix: string;
    label?: string;
}

export interface NearestHintParams {
    content: string;
    needle: string;
    /** When given, a needle whose replacement is already present is reported as "already applied". */
    replacement?: string;
    /**
     * The count the op declared (default 1). "Already applied" is claimed only when the replacement occurs exactly
     * that often; "all" never claims it, because any count fits.
     */
    expected?: number | "all";
    /**
     * The content BEFORE any op of this batch ran (what is on disk). With it, a replacement
     * that is present in `content` but absent here is blamed on an earlier op of the batch,
     * not on a previous run.
     */
    original?: string;
    /** The most recent earlier op of the batch that changed the content, for the blame line. */
    producedBy?: { index: number; desc: string };
}

export interface NthIndexOfParams {
    haystack: string;
    needle: string;
    /** 1-based occurrence. */
    n: number;
}

export interface SimpleDiffParams {
    before: string;
    after: string;
    /** Cap on printed lines. Default 200. */
    maxLines?: number;
}
/** `writeBackup({ dir, files, overwrite })`: snapshot the originals before a sweep writes. */
export interface WriteBackupParams {
    dir: string;
    /** Absolute paths to snapshot; a path that does not exist is recorded as "created by this sweep". */
    files: string[];
    /** Replace a manifest left by an earlier sweep in the same dir. Default false, which is a loud refusal. */
    overwrite?: boolean;
}
