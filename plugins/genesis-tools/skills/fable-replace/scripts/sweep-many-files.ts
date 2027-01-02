/**
 * fable-replace — THE RUNNER. Applying a batch of FileEdits across many files,
 * transactionally.
 *
 * Every file is read and every op applied IN MEMORY first. Only if all required ops
 * matched, all post-conditions held and every edited script still parses does
 * anything get written. One required MISS aborts the whole batch.
 *
 * It also refuses, in pre-flight: node_modules paths, machine-generated files, a
 * renameTo onto an existing file, and a reused backupDir.
 *
 * `verifyCommand` runs your project's own check after a successful write. It is optional:
 * the caller decides, and the usual place is the last batch of a change. Every op
 * reporting OK only proves the ops you DECLARED matched; it cannot know about a call
 * site your recon never found. A red check keeps the sweep written and exits 3: rolling
 * back would restore the very needles a re-sent spec matches, and the loop that follows
 * costs a full-context round trip per turn. The files stay; the undo command is printed.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { placeInRequest } from "./amend";
import {
    backupDirInUse,
    markChangedDuringVerify,
    recordCreatedDirs,
    recordGitMove,
    recordPostWriteHashes,
    rollback,
    writeBackup,
} from "./backup-and-rollback";
import { type AfterWriteChecks, afterWriteChecks, prewriteChecks } from "./checks/run-checks";
import type { CheckNote } from "./checks/types";
import { scanComments } from "./comments";
import { applyOps } from "./edit-one-file";
import { COLORS, changedOnDisk, FableReplaceError, LOCKFILES, paint, preview, timeLeft } from "./internal";
import { expandMoves } from "./move-blocks";
import { leftovers } from "./recon";
import type {
    DiffLevel,
    FileEdit,
    FileResult,
    Op,
    RunParams,
    RunReport,
    SimpleDiffParams,
    VerifyResult,
} from "./types";
import { checkVerifyCommand, runVerifyCommand, VERIFY_TIMEOUT_MS, verifyUnknownReason } from "./verify-command";

/**
 * Roll a failed sweep back and return the files the rollback itself could NOT restore.
 * Those still hold the rejected content, so the caller must name them: an exit code
 * alone reads as a routine failure, and the user trusts "or not at all".
 */
const sha256Of = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

const strandedByRollback = ({ backupDir, touched }: { backupDir: string; touched: string[] }): string[] => {
    // Only the paths this sweep wrote. A file the changed-on-disk guard refused holds someone
    // else's write, and a file after the failure was never touched: restoring either from
    // the snapshot would destroy exactly what the guard protected.
    console.error(paint(COLORS.miss, `rolling back the ${touched.length} path(s) this sweep wrote.`));
    const report = rollback({ backupDir, force: true, only: touched });
    return report.failed.map((f) => f.file);
};

const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.ts");

const rollbackCommand = (backupDir: string): string =>
    ["bun", CLI_PATH, "--rollback", backupDir].map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");

/**
 * The failure block a reader must not misread. Its first sentence answers the only
 * question that matters after a red check: the files ARE written. A rollback here would
 * restore the originals, and the model's instinct to re-send the whole spec would then
 * succeed, go red again, and loop. Keeping the files makes a blind re-send MISS instead,
 * which is a hard stop with a hint.
 */
const printVerifyFailure = ({
    verify,
    written,
    backupDir,
}: {
    verify: VerifyResult;
    written: string[];
    backupDir?: string;
}): void => {
    const verdict =
        verify.status === "fail"
            ? `VERIFY FAILED (exit ${String(verify.exitCode)})`
            : `VERIFY UNKNOWN (${verifyUnknownReason(verify)})`;
    console.error(
        paint(
            COLORS.miss,
            `\nSWEEP WRITTEN, ${verdict}. The ${written.length} file(s) above hold the sweep. Do NOT re-send this spec.`
        )
    );
    console.error("Fix forward with a small follow-up spec, or undo everything with:");
    console.error(
        backupDir === undefined
            ? "  (no backup dir: this run used --no-backup, so undo it with git: `git diff`, then `git stash push -- <files>`)"
            : `  ${rollbackCommand(backupDir)}`
    );
    for (const line of verify.shown) {
        console.error(`  ${line}`);
    }
    if (verify.outputFile !== undefined) {
        console.error(paint(COLORS.dim, `full verify output: ${verify.outputFile}`));
    }
};

/** One changed region of a line diff: `removed` left `before` at line `aStart`, `added` entered `after` at `bStart` (0-based). */
interface Hunk {
    aStart: number;
    bStart: number;
    removed: string[];
    added: string[];
}

/**
 * Line diff for dry runs. Patience-style: it trims the common prefix/suffix, then
 * splits the remaining window on lines that occur exactly once on BOTH sides and
 * recurses. That keeps two edits 40 lines apart as two small hunks instead of one
 * 40-line block, which used to overstate the blast radius of a multi-hit sweep.
 */
const diffRegion = (a: string[], b: string[], start: { a: number; b: number }, out: Hunk[], depth = 0): void => {
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
        prefix += 1;
    }
    let suffix = 0;
    while (
        suffix < a.length - prefix &&
        suffix < b.length - prefix &&
        a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
        suffix += 1;
    }
    const aMid = a.slice(prefix, a.length - suffix);
    const bMid = b.slice(prefix, b.length - suffix);
    if (aMid.length === 0 && bMid.length === 0) {
        return;
    }
    const mid = { a: start.a + prefix, b: start.b + prefix };

    // find a unique common anchor line to split on (patience diff)
    if (depth < 40 && aMid.length > 0 && bMid.length > 0) {
        const countIn = (arr: string[]): Map<string, number> => {
            const m = new Map<string, number>();
            for (const l of arr) {
                m.set(l, (m.get(l) ?? 0) + 1);
            }
            return m;
        };
        const ca = countIn(aMid);
        const cb = countIn(bMid);
        let anchorA = -1;
        let anchorB = -1;
        for (let i = 0; i < aMid.length; i += 1) {
            const line = aMid[i];
            if (line.trim() === "" || ca.get(line) !== 1 || cb.get(line) !== 1) {
                continue;
            }
            anchorA = i;
            anchorB = bMid.indexOf(line);
            break;
        }
        if (anchorA !== -1 && anchorB !== -1) {
            diffRegion(aMid.slice(0, anchorA), bMid.slice(0, anchorB), mid, out, depth + 1);
            const after = { a: mid.a + anchorA + 1, b: mid.b + anchorB + 1 };
            diffRegion(aMid.slice(anchorA + 1), bMid.slice(anchorB + 1), after, out, depth + 1);
            return;
        }
    }

    out.push({ aStart: mid.a, bStart: mid.b, removed: aMid, added: bMid });
};

const diffHunks = (before: string, after: string): Hunk[] => {
    const out: Hunk[] = [];
    diffRegion(before === "" ? [] : before.split("\n"), after === "" ? [] : after.split("\n"), { a: 0, b: 0 }, out);
    return out;
};

const CONFLICT_MARKER_RE = /^<{7,}(?: |$)/m;

const noteText = ({ file, line, text }: CheckNote): string => `${file}${line === undefined ? "" : `:${line}`}: ${text}`;

/** The hunks as the printed diff, cut after `maxLines` lines. */
const formatHunks = (hunks: Hunk[], maxLines: number): string => {
    const out: string[] = [];
    let total = 0;
    const add = (line: string) => {
        total += 1;
        if (out.length < maxLines) {
            out.push(line);
        }
    };
    for (const h of hunks) {
        add(`@@ line ${h.aStart + 1} (−${h.removed.length} +${h.added.length}) @@`);
        for (const line of h.removed) {
            if (out.length < maxLines) {
                add(`- ${line}`);
            } else {
                total += 1;
            }
        }
        for (const line of h.added) {
            if (out.length < maxLines) {
                add(`+ ${line}`);
            } else {
                total += 1;
            }
        }
    }
    if (out.length === 0) {
        return "(no line-level change)";
    }
    if (total > maxLines) {
        const hidden = total - maxLines;
        return [...out.slice(0, maxLines), `… (${hidden} more diff lines)`].join("\n");
    }
    return out.join("\n");
};

export const simpleDiff = ({ before, after, maxLines = 200 }: SimpleDiffParams): string =>
    formatHunks(diffHunks(before, after), maxLines);

/** How many ranges `changedLines` names before it only counts the rest. */
const MAX_LINE_RANGES = 6;

/** Where the new content differs, for a caller that checks its edit by reading only those lines. */
const changedLinesOf = (hunks: Hunk[]): string => {
    const ranges = hunks.map((hunk) =>
        hunk.added.length > 1 ? `${hunk.bStart + 1}-${hunk.bStart + hunk.added.length}` : String(hunk.bStart + 1)
    );
    const more = ranges.length - MAX_LINE_RANGES;
    return more > 0 ? `${ranges.slice(0, MAX_LINE_RANGES).join(",")} and ${more} more` : ranges.join(",");
};

/** The `+N -M` of a file: the line counts of its hunks, so the stat and the printed diff agree. */
const diffStatOf = (hunks: Hunk[]): { added: number; removed: number } => ({
    added: hunks.reduce((sum, h) => sum + h.added.length, 0),
    removed: hunks.reduce((sum, h) => sum + h.removed.length, 0),
});

/** Cells of the LCS table a hunk may fill; in a bigger hunk every added line counts as changed, so no moved line is missed. */
const LCS_CELL_LIMIT = 4_000_000;

/**
 * Which added lines of a hunk keep their place. The patience diff leaves lines it found no anchor for on both sides of
 * the hunk, so an added line on a longest common subsequence with the removed lines did not change, while one that only
 * equals some removed line in another order did.
 */
const keptAddedLines = ({ removed, added }: Hunk): boolean[] => {
    if (removed.length * added.length > LCS_CELL_LIMIT) {
        // Equal-line counts cannot see a reorder, so no added line is proved kept here.
        return added.map(() => false);
    }

    const width = added.length + 1;
    const table = new Uint32Array((removed.length + 1) * width);
    for (let i = removed.length - 1; i >= 0; i -= 1) {
        for (let j = added.length - 1; j >= 0; j -= 1) {
            table[i * width + j] =
                removed[i] === added[j]
                    ? table[(i + 1) * width + j + 1] + 1
                    : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
        }
    }

    const kept = added.map(() => false);
    let i = 0;
    let j = 0;
    while (i < removed.length && j < added.length) {
        if (removed[i] === added[j]) {
            kept[j] = true;
            i += 1;
            j += 1;
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
            i += 1;
        } else {
            j += 1;
        }
    }

    return kept;
};

/**
 * The first line of `after` (1-based) that the ops added or changed and that an occurrence of `text` covers, or null.
 * A line the patience diff found no anchor for comes back on both sides of its hunk although it did not change, so an
 * added line equal to a removed line of the same hunk is skipped. The text is searched in the whole of `after`, so a
 * text with a newline that reaches from an unchanged line into a changed one is found too.
 */
const changedLineHolding = (hunks: Hunk[], after: string, text: string): number | null => {
    const changedLines = new Set<number>();
    for (const hunk of hunks) {
        keptAddedLines(hunk).forEach((kept, index) => {
            if (!kept) {
                changedLines.add(hunk.bStart + index + 1);
            }
        });
    }

    if (changedLines.size === 0 || text.length === 0) {
        return null;
    }

    const newlines = text.split("\n").length - 1;
    // A text that ends with a newline covers the lines up to that newline, not the line after it.
    const covered = text.endsWith("\n") ? newlines : newlines + 1;
    let line = 1;
    // The next newline not yet counted. It only moves forward, so a long line is scanned once, not once per match.
    let newline = after.indexOf("\n");
    for (let at = after.indexOf(text); at !== -1; at = after.indexOf(text, at + 1)) {
        while (newline !== -1 && newline < at) {
            line += 1;
            newline = after.indexOf("\n", newline + 1);
        }

        for (let next = line; next < line + covered; next += 1) {
            if (changedLines.has(next)) {
                return next;
            }
        }
    }

    return null;
};

/** Each diff level's width; a merge keeps the wider one. */
const DIFF_RANK: Record<DiffLevel, number> = { none: 0, stat: 1, full: 2 };

const isDiffLevel = (value: unknown): value is DiffLevel =>
    typeof value === "string" && Object.hasOwn(DIFF_RANK, value);

const widerDiff = (a: DiffLevel | undefined, b: DiffLevel | undefined): DiffLevel | undefined => {
    if (a === undefined || b === undefined) {
        return a ?? b;
    }

    return DIFF_RANK[b] > DIFF_RANK[a] ? b : a;
};

/** Deadline of one git call of a gitMove: each is a local index operation, so a hang means a broken repository. */
const GIT_TIMEOUT_MS = 30_000;

/**
 * Stage a renameTo as a git rename (`gitMove`), before its content is written. Only when git tracks the old path and
 * nothing of it is staged: `git mv` moves the index entry by itself, while staging both paths by hand would also stage
 * the user's own edit, and the rollback's `git reset` would drop a staged change of the user. Returns null after the
 * move, else why it did not run; then nothing was changed and the caller renames the file as before.
 */
const gitMoveRefusal = ({
    from,
    to,
    beforeMove,
}: {
    from: string;
    to: string;
    beforeMove?: () => void;
}): string | null => {
    // Paths relative to the source's folder: git resolves an absolute path against its real work tree, and a temp
    // folder reached through a symlink (/var -> /private/var) could read as outside the repository.
    const dir = path.dirname(from);
    const name = path.basename(from);
    const git = (args: string[]): { status: number | null; detail: string } => {
        const result = spawnSync("git", ["--literal-pathspecs", ...args], {
            cwd: dir,
            encoding: "utf8",
            timeout: GIT_TIMEOUT_MS,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const detail = result.stderr?.trim() || String(result.error ?? `git exited ${String(result.status)}`);
        return { status: result.status, detail: detail.split("\n")[0] };
    };
    if (fs.existsSync(to)) {
        return "the target already exists";
    }

    // git mv moves the link itself, and the content write after it would go through the link to wherever it points
    // from the new folder: a file the plan never read and the rollback never saved.
    if (fs.lstatSync(from, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return "it is a symlink";
    }

    const tracked = git(["ls-files", "--error-unmatch", "--", name]);
    if (tracked.status !== 0) {
        return tracked.status === 1 ? "git does not track it" : `git ls-files: ${tracked.detail}`;
    }

    const staged = git(["diff", "--cached", "--quiet", "--", name]);
    if (staged.status !== 0) {
        return staged.status === 1
            ? "it has staged changes, which a rollback's git reset would unstage"
            : `git diff --cached: ${staged.detail}`;
    }

    beforeMove?.();
    const moved = git(["mv", "--", name, path.relative(dir, to)]);
    return moved.status === 0 ? null : `git mv: ${moved.detail}`;
};

// A sweep that edits generated output looks perfect and typechecks, then vanishes on
// the next codegen run. SKILL.md always said "never point ops at generated files";
// this makes the rule mechanical instead of advisory.
const GENERATED_PATH_RE =
    /(^|[/\\])(dist|build|out|coverage)[/\\]|\.(gen|generated)\.[cm]?[jt]sx?$|\.pb\.[cm]?[jt]s$|_pb2?\.[cm]?[jt]s$/;

// "do not edit" counts only as a generated-file header ("DO NOT EDIT.", "do not edit this file", "do not edit
// manually"), never as prose that names what not to edit ("do not edit src/meetings any more" in a notes index).
const GENERATED_HEADER_RE =
    /@generated|code generated by|automatically generated|auto-generated|do not (make any changes|edit|modify)(?=\s*(?:this\b|the file\b|manually\b|by hand\b|directly\b|[.!:;,)\]]|$))/im;

/** A file that is not a script keeps its generated header in its first lines, so prose further down never counts. */
const TEXT_HEADER_LINES = 10;

/** Why `file` looks machine-generated, or null when it does not. */
export const looksGenerated = (file: string): string | null => {
    if (GENERATED_PATH_RE.test(file)) {
        return "path looks generated";
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        return null;
    }
    const isScript = SCRIPT_EXT_RE.test(file);
    const head = fs
        .readFileSync(file, "utf8")
        .split("\n")
        .slice(0, isScript ? 60 : TEXT_HEADER_LINES)
        .join("\n");
    // In source files only a REAL COMMENT counts. A hand-written module whose job is
    // to EMIT "auto-generated, do not edit" into some other file must not be mistaken
    // for generated output — src/zsh/lib/hook-generator.ts is exactly that, and a raw
    // substring sniff flagged it.
    const haystack = isScript
        ? scanComments(head)
              .map((span) => span.text)
              .join("\n")
        : head;
    const hit = haystack.match(GENERATED_HEADER_RE);
    return hit === null ? null : `header comment says "${hit[0]}"`;
};

const SCRIPT_EXT_RE = /\.(m|c)?(ts|js)x?$/;

/**
 * Which Bun loader parses this path.
 *
 * Everything non-JSX used to be checked as TypeScript, so a sweep could insert a
 * type annotation into a `.js` file and pass the syntax check, and a `.ts` renamed
 * to `.js` kept its annotations while the message claimed the destination language
 * had been checked (PR #368 review t6). `.mjs`/`.cjs` are JavaScript, `.mts`/`.cts`
 * are TypeScript, and the trailing `x` is what selects the JSX-capable loader.
 */
const loaderFor = (file: string): "ts" | "tsx" | "js" | "jsx" | null => {
    const match = /\.(?:m|c)?(ts|js)(x?)$/.exec(file);
    if (match === null) {
        return null;
    }
    if (match[1] === "js") {
        return match[2] === "x" ? "jsx" : "js";
    }
    return match[2] === "x" ? "tsx" : "ts";
};

/** The post-conditions of an edit that `after` does not meet; empty when it meets them all. */
const unmetConditions = ({ edit, after, hunks }: { edit: FileEdit; after: string; hunks: Hunk[] }): string[] => {
    const unmet: string[] = [];
    for (const expected of edit.expectAfter ?? []) {
        if (!after.includes(expected)) {
            unmet.push(`expectAfter not satisfied: "${preview(expected)}"`);
        }
    }

    for (const absent of edit.absentAfter ?? []) {
        if (after.includes(absent)) {
            unmet.push(`absentAfter violated, still present: "${preview(absent)}"`);
        }
    }

    for (const text of edit.absentInChange ?? []) {
        const line = changedLineHolding(hunks, after, text);
        if (line !== null) {
            unmet.push(`absentInChange violated at line ${line}, a line the ops added or changed: "${preview(text)}"`);
        }
    }

    return unmet;
};

/**
 * Did the ops turn parseable source into unparseable source? A post-condition is a
 * substring test and cannot see structure, so a dropped brace passes `expectAfter`
 * and still breaks the file. This catches that before anything is written.
 * Returns the parser message, or null when the file is fine (or was already broken,
 * or is not a script, or Bun's transpiler is unavailable).
 */
/** Bun cannot parse PHP or Swift; their own tools can, through stdin, when they are installed. */
const EXTERNAL_PARSERS: Record<string, string[]> = {
    ".php": ["php", "-l"],
    ".swift": ["swiftc", "-parse", "-"],
};

/** One parse error with its place in the text that was parsed, which stands on no disk. */
interface ParseFault {
    message: string;
    /** 1-based. */
    line?: number;
    column?: number;
    /** The source line itself: the caller cannot open a text that was not written. */
    text?: string;
    /** Where a name that is declared twice stands first. */
    firstLine?: number;
}

export interface ExternalParseError {
    message: string;
    /** False when the parser did not finish (a timeout, an output overflow): nothing was checked. */
    ran: boolean;
    faults: ParseFault[];
}

const MAX_FAULTS = 3;

/** The one op of the file whose text holds the broken line, as " (op [2].ops[0])"; empty when none or several do. */
const opOf = (fault: ParseFault, ops: Op[]): string => {
    const line = fault.text?.trim() ?? "";
    if (line === "" || ops.length < 2) {
        return "";
    }

    const holders = ops.flatMap((op, index) => {
        const texts = ["replace", "text", "content"].map((key): unknown => Reflect.get(op, key));
        return texts.some((text) => typeof text === "string" && text.includes(line))
            ? [placeInRequest(op) ?? index + 1]
            : [];
    });
    return holders.length === 1 ? ` (op ${holders[0]})` : "";
};

/** The first errors, each with its line and its source text, and how many more there are. */
const faultText = (faults: ParseFault[], ops: Op[] = []): string => {
    const shown = faults.slice(0, MAX_FAULTS).map((fault) => {
        const column = fault.column === undefined ? "" : `:${fault.column}`;
        const at = fault.line === undefined ? "" : ` at line ${fault.line}${column}`;
        const text = fault.text === undefined ? "" : ` → "${fault.text.trim().slice(0, 100)}"`;
        const first = fault.firstLine === undefined ? "" : `, first declared at line ${fault.firstLine}`;
        return `${fault.message.slice(0, 160)}${at}${text}${first}${opOf(fault, ops)}`;
    });
    const more = faults.length > MAX_FAULTS ? `; and ${faults.length - MAX_FAULTS} more` : "";
    return faults.length > 1 ? `${faults.length} errors: ${shown.join("; ")}${more}` : (shown[0] ?? "does not parse");
};

/** What swiftc ("<stdin>:26:159: error: …") or php ("… on line 3") says, with the source line it means. */
const externalFaults = (output: string, content: string): ParseFault[] => {
    const source = content.split("\n");
    const placed = [...output.matchAll(/^<stdin>:(\d+):(\d+): error: (.+)$/gm)].map(
        ([, line, column, message]): ParseFault => ({
            message: message.trim(),
            line: Number(line),
            column: Number(column),
            text: source[Number(line) - 1],
        })
    );
    if (placed.length > 0) {
        return placed;
    }

    const first = output
        .split("\n")
        .find((candidate) => /error/i.test(candidate))
        ?.trim();
    const line = first?.match(/\bon line (\d+)/)?.[1];
    return [{ message: first ?? "does not parse", ...(line === undefined ? {} : { text: source[Number(line) - 1] }) }];
};

/**
 * The parser's errors, or null when the content parses or the tool is not installed.
 * A parser that starts but does not finish is an error too: a check that never ran is no pass.
 */
export const externalParseError = (
    command: string[],
    content: string,
    timeoutMs = 30_000
): ExternalParseError | null => {
    const tool = path.basename(command[0]);
    const result = spawnSync(command[0], command.slice(1), { input: content, encoding: "utf8", timeout: timeoutMs });
    if (result.error !== undefined) {
        const code = (result.error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
            return null;
        }

        const message = `${tool}: the syntax check did not finish (${code ?? result.error.message})`;
        return { message, ran: false, faults: [{ message }] };
    }

    if (result.status === 0) {
        return null;
    }

    const faults = externalFaults(`${result.stderr ?? ""}\n${result.stdout ?? ""}`, content);
    return { message: `${tool}: ${faultText(faults)}`, ran: true, faults };
};

/** What this module reads of Bun's BuildMessage; both numbers are 1-based. */
interface BuildFault {
    position?: { line?: number; column?: number; lineText?: string } | null;
    notes?: { position?: { line?: number } | null }[];
}

/** Why `after` does not parse although `before` did, or null. `ops` lets the answer name the op that broke it. */
const brokeSyntax = (file: string, before: string, after: string, ops: Op[] = []): string | null => {
    const external = EXTERNAL_PARSERS[path.extname(file)];
    if (external !== undefined) {
        if (before === after) {
            return null;
        }

        // One spawn for a file that parses; the old text is parsed only to excuse a file that
        // was already broken before the sweep, and only a finished parse can excuse it.
        const error = externalParseError(external, after);
        if (error === null) {
            return null;
        }

        if (error.ran && before !== "" && externalParseError(external, before)?.ran === true) {
            return null;
        }

        return error.ran ? `${path.basename(external[0])}: ${faultText(error.faults, ops)}` : error.message;
    }

    const loader = loaderFor(file);
    if (loader === null || before === after) {
        return null;
    }
    const Transpiler = (
        globalThis as { Bun?: { Transpiler?: new (o: { loader: string }) => { scan: (s: string) => unknown } } }
    ).Bun?.Transpiler;
    if (Transpiler === undefined) {
        return null;
    }
    const tp = new Transpiler({ loader });
    try {
        tp.scan(before);
    } catch {
        return null; // already unparseable before the sweep — not our doing
    }
    try {
        tp.scan(after);
        return null;
    } catch (err) {
        // Bun's BuildMessage carries the position, and two or more of them come wrapped in one AggregateError that
        // says only "Parse error"; without the line the reader has to bisect a 700-line file by hand.
        const errors: unknown[] = err instanceof AggregateError && err.errors.length > 0 ? err.errors : [err];
        const faults = errors.map((error): ParseFault => {
            const { position, notes } = error as BuildFault;
            const first = notes?.find((note) => String(note).includes("originally declared"))?.position?.line;
            return {
                message: String(error).split("\n")[0],
                ...(position?.line === undefined ? {} : { line: position.line }),
                ...(position?.column === undefined ? {} : { column: position.column }),
                ...(position?.lineText === undefined ? {} : { text: position.lineText }),
                ...(first === undefined ? {} : { firstLine: first }),
            };
        });
        return faultText(faults, ops);
    }
};

const validateEdit = (edit: FileEdit): string | null => {
    // Presence, not truthiness: createWith "" is a legitimate empty file.
    const creates = edit.createWith !== undefined;
    if (edit.delete && (edit.ops?.length || edit.renameTo || creates)) {
        return "delete:true cannot be combined with ops/renameTo/createWith";
    }
    if (!edit.delete && !edit.ops?.length && !edit.renameTo && !creates) {
        return "edit has no ops, no delete, no renameTo, no createWith — nothing to do";
    }
    // A RegExp `find` on an op without a kind runs as a literal op and used to crash deep in the
    // report code with "s.replace is not a function", naming neither the op nor the fix.
    for (const [index, op] of (edit.ops ?? []).entries()) {
        const find: unknown = "find" in op ? op.find : undefined;
        if (op.kind === undefined && find instanceof RegExp) {
            return `op ${index + 1} has a RegExp \`find\` ${String(find)} but no \`kind: "regex"\` (a literal op takes a string)`;
        }
    }
    const ops = edit.ops ?? [];
    if (ops.some((op, index) => op.kind === "rewrite" && index > 0)) {
        return "a rewrite is the first op of its file, and this edit has an op above one: the rewrite replaces the whole content, so it would discard what that op did. Put the change into the rewrite's content.";
    }
    if (edit.gitMove === true && edit.renameTo === undefined) {
        return "gitMove: true without renameTo: there is no rename to stage";
    }
    if (edit.diff !== undefined && !isDiffLevel(edit.diff)) {
        return `diff "${String(edit.diff)}" is not a level. Known: ${Object.keys(DIFF_RANK).join(", ")}`;
    }
    return null;
};

/**
 * Execute a batch of file edits.
 *
 * Transactional by default: every file is processed IN MEMORY first; if any
 * required op misses or a post-condition fails, NOTHING is written and the
 * process exits non-zero (or throws with `throwOnFailure`). Pass `partial: true`
 * to write the files that fully passed anyway.
 *
 * `--dry` on argv (or `dryRun: true`) prints diffs and writes nothing.
 */
const KNOWN_RUN_KEYS = [
    "dryRun",
    "backupDir",
    "backupOverwrite",
    "cwd",
    "partial",
    "verbose",
    "showDiff",
    "maxDiffLines",
    "maxTotalDiffLines",
    "allowNodeModules",
    "allowGenerated",
    "syntaxCheck",
    "throwOnFailure",
    "verifyCommand",
    "verifyTimeoutMs",
    "deadline",
    "onWritten",
    "leftoversCheck",
    "diff",
    "verifyControl",
    "check",
];
const CHECK_LEVELS = ["none", "fast", "full"];

/** A known key sharing a prefix or a substring with the typo, for the "did you mean" hint. */
const closestRunKey = (typo: string): string | undefined => {
    const lower = typo.toLowerCase();
    return KNOWN_RUN_KEYS.find(
        (k) => k.toLowerCase().startsWith(lower.slice(0, 3)) || lower.includes(k.toLowerCase().slice(0, 4))
    );
};

export const run = async ({ edits, moves, ...opts }: RunParams): Promise<RunReport> => {
    // Every WARNING line also lands in the report: a --json caller prints nothing else and still reads them.
    const warnings: string[] = [];
    const warn = (message: string): void => {
        warnings.push(message);
        console.error(paint(COLORS.skip, `WARNING: ${message}`));
    };
    // A move is two ordinary edits (cut here, paste there) that must land together, so it is
    // expanded up front and then carried by the same transaction as everything else.
    // A move's paste and an ordinary edit on the SAME target is the normal case: move a function
    // in, then export it. The caller cannot merge across the two arrays, so the merge happens
    // here. Order is preserved, so the paste lands before the edits that depend on it.
    // A move that cannot be expanded (missing file, unknown or duplicate symbol) is a pre-flight
    // failure like any other: exit code 2 and the reason, never a bare Error past the report.
    const moveErrors: string[] = [];
    let allEdits: FileEdit[] = edits ?? [];
    if (moves?.length) {
        try {
            allEdits = mergeFileEdits(
                [
                    ...expandMoves(moves, {
                        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
                        onWarning: warn,
                    }),
                    ...allEdits,
                ],
                { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) }
            );
        } catch (err) {
            moveErrors.push(err instanceof Error ? err.message : String(err));
        }
    }

    const dryRun = opts.dryRun || process.argv.includes("--dry");
    const verbose = opts.verbose ?? true;
    const throwOnFailure = opts.throwOnFailure ?? true;
    const bail = (message: string, code: 1 | 2 | 3, report?: RunReport): never => {
        if (throwOnFailure) {
            throw new FableReplaceError(message, code, report);
        }
        process.exit(code);
    };
    const cwd = opts.cwd ?? process.cwd();
    const maxDiffLines = opts.maxDiffLines ?? 200;
    // Per-file caps are not enough on a 50-file sweep: the total output overruns any
    // terminal or log you would `tail`, and a truncated tail reads as a finished report.
    let diffBudget = opts.maxTotalDiffLines ?? 2000;
    let diffsSuppressed = 0;
    // The library default ignores `verbose`: a quiet caller that asks for diffs still gets them (the selftest's
    // diff-budget case), and the CLI maps --quiet to "stat" itself. A FileEdit's own level wins.
    const runDiff: DiffLevel = opts.diff ?? (dryRun || opts.showDiff === true ? "full" : "none");

    // Absolute whatever `cwd` is: a relative --cwd used to persist "sub/file.ts" in the
    // manifest, so the printed undo command restored against the caller's directory.
    const resolve = (p: string): string => path.resolve(cwd, p);

    // ── pre-flight validation ──────────────────────────────────────────────
    const preflightErrors: string[] = [...moveErrors];
    // A refusal that names one file is data too: the report lists that file as "refused" with its reason.
    const refusedFiles = new Map<string, string[]>();
    /** Files outside of the folder the caller works in: often on purpose, sometimes the wrong checkout. */
    const outside: string[] = [];
    const refuseFile = (file: string, reason: string): void => {
        preflightErrors.push(`${file}: ${reason}`);
        refusedFiles.set(file, [...(refusedFiles.get(file) ?? []), reason]);
    };
    // An unknown option is a typo that would otherwise do nothing: `dry: true` instead of
    // `dryRun: true` once nearly turned a preview into a real write.
    for (const key of Object.keys(opts)) {
        if (!KNOWN_RUN_KEYS.includes(key)) {
            const hint = closestRunKey(key);
            preflightErrors.push(
                `unknown option "${key}"${hint ? ` — did you mean "${hint}"?` : ""}. Known: ${KNOWN_RUN_KEYS.join(", ")}`
            );
        }
    }
    const seen = new Set<string>();
    // Two paths of one file (a hard link, a symlink, a case-folded spelling): the second write would find the first
    // one's bytes and refuse as "changed on disk", and a re-run fails the same way.
    const inodes = new Map<string, { abs: string; file: string }>();
    const renameTargets = new Map<string, string>();
    for (const edit of allEdits) {
        const abs = resolve(edit.file);
        if (seen.has(abs)) {
            refuseFile(
                edit.file,
                "listed twice in one batch — merge the ops into one FileEdit, or wrap the batch in mergeFileEdits()"
            );
        }
        seen.add(abs);
        // BigInt: a device or inode number past 2^53 (NTFS, some network file systems) would round into another's.
        const stat = fs.statSync(abs, { throwIfNoEntry: false, bigint: true });
        if (stat !== undefined) {
            const key = `${stat.dev}:${stat.ino}`;
            const other = inodes.get(key);
            if (other !== undefined && other.abs !== abs) {
                refuseFile(
                    edit.file,
                    `is the same file as ${other.file} (a hard link or a symlink); edit it through one path`
                );
            }

            inodes.set(key, { abs, file: edit.file });
        }
        if (!opts.allowNodeModules && abs.includes(`${path.sep}node_modules${path.sep}`)) {
            refuseFile(edit.file, "refusing to edit inside node_modules (set allowNodeModules to override)");
        }
        if (opts.allowGenerated !== true && edit.allowGenerated !== true && !edit.delete) {
            const why = looksGenerated(abs);
            if (why !== null) {
                refuseFile(
                    edit.file,
                    `refusing to edit a GENERATED file (${why}) — the next codegen run discards the change. Fix the generator, or pass allowGenerated: true.`
                );
            }
        }
        if (opts.allowGenerated !== true && edit.allowGenerated !== true && LOCKFILES.has(path.basename(abs))) {
            refuseFile(
                edit.file,
                "refusing to edit a lockfile: change the manifest and run the package manager's install, or pass allowGenerated: true."
            );
        }

        for (const [written, asWritten] of [
            [abs, edit.file],
            ...(edit.renameTo ? [[resolve(edit.renameTo), edit.renameTo]] : []),
        ]) {
            const inside = path.relative(cwd, written);
            if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
                if (!outside.includes(asWritten)) {
                    outside.push(asWritten);
                }
            }
        }

        const structural = validateEdit(edit);
        if (structural) {
            refuseFile(edit.file, structural);
        }

        if (edit.absentInChange?.some((text) => text.length === 0)) {
            // Every change holds the empty text, and a search for it never moves forward.
            refuseFile(edit.file, "absentInChange holds an empty text; name the text that must not appear");
        }

        // The hash guards the write, and a code-mode caller has no hasher: its dry run hands back sha256Before.
        if (!dryRun && edit.ops?.some((op) => op.kind === "rewrite" && op.expectSha256 === undefined)) {
            refuseFile(
                edit.file,
                "a rewrite needs expectSha256 on a real run. Dry-run it first, then send that report's sha256Before for this file as expectSha256."
            );
        }
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
            // Reading it threw a bare EISDIR from deep inside the runner.
            refuseFile(edit.file, "is a directory, not a file");
        }
        if (edit.renameTo) {
            const target = resolve(edit.renameTo);
            const claimedBy = renameTargets.get(target);
            if (claimedBy !== undefined) {
                refuseFile(edit.file, `renames to ${edit.renameTo}, which ${claimedBy} also claims`);
            }
            renameTargets.set(target, edit.file);
            // An existing destination that is another path of a file this batch edits (a hard link) would be written
            // twice. A destination that is the source itself (a case-only rename) is not.
            const targetStat =
                target === abs ? undefined : fs.statSync(target, { throwIfNoEntry: false, bigint: true });
            if (
                targetStat !== undefined &&
                !(stat !== undefined && stat.dev === targetStat.dev && stat.ino === targetStat.ino)
            ) {
                const key = `${targetStat.dev}:${targetStat.ino}`;
                const other = inodes.get(key);
                if (other !== undefined) {
                    refuseFile(
                        edit.file,
                        `renames onto ${edit.renameTo}, which is the same file as ${other.file} (a hard link or a symlink); edit it through one path`
                    );
                }

                inodes.set(key, { abs: target, file: edit.renameTo });
            }
            // The destination is a write to a protected path as much as the source is.
            if (!opts.allowNodeModules && target.includes(`${path.sep}node_modules${path.sep}`)) {
                refuseFile(
                    edit.file,
                    `refusing to rename into node_modules (${edit.renameTo}; set allowNodeModules to override)`
                );
            }
            if (
                opts.allowGenerated !== true &&
                edit.allowGenerated !== true &&
                target !== abs &&
                LOCKFILES.has(path.basename(target))
            ) {
                refuseFile(
                    edit.file,
                    `refusing to rename onto a lockfile ${edit.renameTo}: run the package manager's install, or pass allowGenerated: true.`
                );
            }
            if (opts.allowGenerated !== true && edit.allowGenerated !== true && target !== abs) {
                const why = looksGenerated(target);
                if (why !== null) {
                    refuseFile(
                        edit.file,
                        `refusing to rename onto a GENERATED path ${edit.renameTo} (${why}) — pass allowGenerated: true.`
                    );
                }
            }
            if (target !== abs && fs.existsSync(target) && !edit.overwrite) {
                refuseFile(
                    edit.file,
                    `renameTo target already exists: ${edit.renameTo} — set overwrite: true to replace it`
                );
            }
        }
    }
    for (const [target, claimedBy] of renameTargets) {
        if (seen.has(target)) {
            refuseFile(claimedBy, `renameTo target is also edited in this batch: ${target}`);
        }
    }
    if (opts.backupDir !== undefined && opts.backupOverwrite !== true && !dryRun) {
        const inUse = backupDirInUse(opts.backupDir);
        if (inUse !== null) {
            preflightErrors.push(
                `backupDir ${opts.backupDir} already holds a manifest from ${inUse} — reusing it OVERWRITES that snapshot: the original file content stored there becomes UNRECOVERABLE and a later rollback lands on the intermediate version. If you are RE-RUNNING this sweep, point backupDir at a fresh directory (scratchDir()); a dry run never writes one, so this always means an earlier real run. backupOverwrite: true is a one-way door; pass it only when the old snapshot is worthless.`
            );
        }
    }
    if (outside.length > 0) {
        warn(
            `${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ` and ${outside.length - 5} more` : ""}: outside of cwd (${cwd})`
        );
    }

    if (opts.verifyCommand !== undefined) {
        const { refusal, warning } = checkVerifyCommand(opts.verifyCommand);
        if (refusal !== undefined) {
            preflightErrors.push(refusal);
        } else if (warning !== undefined) {
            warn(warning);
        }
    }

    if (opts.verifyControl !== undefined && opts.verifyCommand === undefined) {
        preflightErrors.push(
            "verifyControl without verifyCommand: the probe runs through the verify command, so alone it proves nothing. Pass both, or drop verifyControl."
        );
    }
    if (opts.diff !== undefined && !isDiffLevel(opts.diff)) {
        preflightErrors.push(`diff "${String(opts.diff)}" is not a level. Known: ${Object.keys(DIFF_RANK).join(", ")}`);
    }

    if (opts.check !== undefined && !CHECK_LEVELS.includes(opts.check)) {
        preflightErrors.push(`check "${String(opts.check)}" is not a level. Known: ${CHECK_LEVELS.join(", ")}`);
    }

    if (dryRun && opts.verifyCommand !== undefined) {
        preflightErrors.push(
            "--dry together with a verify command: a dry run writes nothing, so there is nothing to verify and a green result would be a lie. Drop one of the two."
        );
    }
    if (preflightErrors.length > 0) {
        for (const e of preflightErrors) {
            console.error(paint(COLORS.miss, `PRE-FLIGHT: ${e}`));
        }
        const refused = [...refusedFiles].map(
            ([file, reasons]): FileResult => ({
                file,
                action: "refused",
                reason: reasons.join("; "),
                ops: [],
                postConditionFailures: [],
                changed: false,
            })
        );
        bail(`fable-replace pre-flight failed:\n${preflightErrors.join("\n")}`, 2, {
            ok: false,
            files: refused,
            written: [],
            writtenPaths: [],
            missCount: 0,
            warnings,
        });
    }

    // ── phase 1: apply everything in memory ────────────────────────────────
    interface Planned {
        edit: FileEdit;
        abs: string;
        result: FileResult;
        before: string | null;
        after: string | null;
        /** The bytes read from disk, so the write phase can prove they are still there. */
        diskBefore: string | Buffer | null;
        /** The line diff of `before` and `after`, when both exist. */
        hunks: Hunk[] | null;
    }
    const planned: Planned[] = [];
    const opWarnings: string[] = [];

    for (const edit of allEdits) {
        const abs = resolve(edit.file);
        const fileResult: FileResult = {
            file: edit.file,
            action: "unchanged",
            ops: [],
            postConditionFailures: [],
            changed: false,
        };

        if (edit.delete) {
            // The bytes at plan time, so the write phase can refuse to delete a file someone
            // changed in between: the same guard an ordinary edit gets.
            let bytesAtPlan: Buffer | null = null;
            if (!fs.existsSync(abs)) {
                fileResult.action = "failed-read";
                fileResult.postConditionFailures.push("delete requested but file does not exist");
            } else {
                fileResult.action = "deleted";
                fileResult.changed = true;
                bytesAtPlan = fs.readFileSync(abs);
                fileResult.sha256Before = sha256Of(bytesAtPlan);
                fileResult.diffStat = diffStatOf(diffHunks(bytesAtPlan.toString("utf8"), ""));
            }
            planned.push({
                edit,
                abs,
                result: fileResult,
                before: null,
                after: null,
                diskBefore: bytesAtPlan,
                hunks: null,
            });
            continue;
        }

        let before: string;
        let diskBefore: string | null = null;
        if (fs.existsSync(abs)) {
            if (edit.createWith !== undefined) {
                // Only the CLI used to refuse this, so a library caller got a silent no-op that
                // reported ok. Both doors share the refusal here.
                fileResult.action = "failed-read";
                fileResult.postConditionFailures.push(
                    'createWith ("<<< create") refuses to overwrite an existing file. Use replace ops on it instead.'
                );
                planned.push({
                    edit,
                    abs,
                    result: fileResult,
                    before: null,
                    after: null,
                    diskBefore: null,
                    hunks: null,
                });
                continue;
            }

            // Read the BYTES and prove they survive a UTF-8 round trip. readFileSync(…,"utf8")
            // decodes lossily, so one stray cp1252 byte (0x92 in a legacy doc) came back as
            // U+FFFD and was written into the file, changing bytes nowhere near the edit and
            // still reporting OK. A file we cannot represent exactly is a file we must not
            // rewrite at all.
            const raw = fs.readFileSync(abs);
            fileResult.sha256Before = sha256Of(raw);
            before = raw.toString("utf8");
            if (!Buffer.from(before, "utf8").equals(raw)) {
                fileResult.action = "failed-read";
                fileResult.postConditionFailures.push(
                    "not valid UTF-8 — refusing to rewrite it, because every invalid byte would silently become U+FFFD. Fix the encoding first (iconv), or edit it with a byte-aware tool."
                );
                planned.push({
                    edit,
                    abs,
                    result: fileResult,
                    before: null,
                    after: null,
                    diskBefore: null,
                    hunks: null,
                });
                continue;
            }

            diskBefore = before;
        } else if (edit.createWith !== undefined) {
            before = edit.createWith;
            fileResult.action = "created";
        } else {
            fileResult.action = "failed-read";
            fileResult.postConditionFailures.push("file does not exist (use createWith to create)");
            planned.push({ edit, abs, result: fileResult, before: null, after: null, diskBefore: null, hunks: null });
            continue;
        }

        const { content: after, results } = applyOps(before, edit.ops ?? [], resolve(edit.renameTo ?? edit.file));
        fileResult.ops = results.map((result, index) => {
            const op = edit.ops?.[index];
            const place = op === undefined ? undefined : placeInRequest(op);
            return place === undefined ? result : { ...result, place };
        });
        for (const { warning } of results) {
            if (warning !== undefined) {
                opWarnings.push(`⚠️ ${edit.renameTo ?? edit.file}: ${warning}`);
            }
        }

        fileResult.changed = after !== before || fileResult.action === "created" || Boolean(edit.renameTo);
        if (fileResult.action !== "created") {
            fileResult.action = edit.renameTo ? "renamed" : fileResult.changed ? "edited" : "unchanged";
        }

        if (fileResult.action === "renamed") {
            fileResult.renamedTo = edit.renameTo;
        }

        // A created file's "before" for the diff is the empty file, not its own seed: the
        // dry run must show what lands on disk.
        const diffBefore = fileResult.action === "created" ? "" : before;
        const hunks = diffHunks(diffBefore, after);
        if (fileResult.changed) {
            fileResult.diffStat = diffStatOf(hunks);
            fileResult.changedLines = changedLinesOf(hunks);
        }

        fileResult.postConditionFailures.push(...unmetConditions({ edit, after, hunks }));
        if (opts.syntaxCheck !== false) {
            // A created file has no "before" on disk: its baseline is the empty file, or the
            // check would compare the new content against itself and never run. A rename is
            // checked as its DESTINATION: a .txt renamed to .ts, or a .tsx holding JSX renamed
            // to .ts, must parse under the new loader even when no op touched the bytes.
            const created = fileResult.action === "created";
            const checkPath = edit.renameTo ? resolve(edit.renameTo) : abs;
            const relanguaged = checkPath !== abs && path.extname(checkPath) !== path.extname(abs);
            // A file with conflict markers never parsed, so the one that has lost its last marker is judged alone.
            const resolved = CONFLICT_MARKER_RE.test(before) && !CONFLICT_MARKER_RE.test(after);
            const broke = brokeSyntax(checkPath, created || relanguaged || resolved ? "" : before, after, edit.ops);
            if (broke !== null) {
                fileResult.postConditionFailures.push(
                    created
                        ? `the created content does not parse: ${broke}`
                        : relanguaged
                          ? `does not parse as ${path.extname(checkPath)} at ${edit.renameTo}: ${broke}`
                          : `ops produced unparseable source: ${broke}`
                );
            }
        }

        planned.push({ edit, abs, result: fileResult, before: diffBefore, after, diskBefore, hunks });
    }

    // First in the list: what the tool did against the letter of the request.
    for (const warning of opWarnings) {
        warn(warning);
    }

    // ── phase 1b: the checks that may change the content or refuse it ──────
    const isClean = ({ result }: Planned): boolean =>
        result.ops.every((op) => op.status !== "MISS") && result.postConditionFailures.length === 0;
    const isWritable = (plan: Planned): boolean => plan.result.changed && isClean(plan);
    const changes: CheckNote[] = planned.flatMap(({ edit, result }) =>
        result.ops.flatMap(({ note, status }) =>
            note === undefined || status !== "OK" ? [] : [{ file: edit.renameTo ?? edit.file, text: note }]
        )
    );
    // A transactional batch with a miss writes nothing, so nothing needs a check.
    const rewrite = opts.check !== undefined && opts.check !== "none";
    if ((rewrite || opts.syntaxCheck !== false) && (opts.partial || planned.every(isClean))) {
        const byTarget = new Map<string, Planned>();
        for (const plan of planned) {
            if (isWritable(plan) && plan.after !== null) {
                byTarget.set(plan.edit.renameTo ? resolve(plan.edit.renameTo) : plan.abs, plan);
            }
        }

        const checked = await prewriteChecks({
            rewrite,
            cwd,
            deadline: opts.deadline,
            files: [...byTarget].map(([abs, plan]) => {
                const after = plan.after ?? "";
                const otherFormat = path.extname(abs) !== path.extname(plan.abs);
                const resolved = CONFLICT_MARKER_RE.test(plan.before ?? "") && !CONFLICT_MARKER_RE.test(after);
                return {
                    file: plan.edit.renameTo ?? plan.edit.file,
                    abs,
                    before: plan.diskBefore === null ? null : plan.before,
                    after,
                    ...(otherFormat || resolved ? { judgedAlone: true as const } : {}),
                };
            }),
        });
        for (const refusal of checked.refusals) {
            const plan = [...byTarget.values()].find((p) => (p.edit.renameTo ?? p.edit.file) === refusal.file);
            plan?.result.postConditionFailures.push(refusal.text);
        }

        /** Files whose checked content was dropped, so the notes about it say nothing true. */
        const dropped = new Set<string>();
        for (const [abs, content] of checked.contents) {
            const plan = byTarget.get(abs);
            if (plan === undefined || plan.after === null) {
                continue;
            }

            // The checks work on the caller's text; one that breaks it is dropped, and the caller's text lands.
            const broke = opts.syntaxCheck === false ? null : brokeSyntax(abs, plan.after, content);
            const hunks = diffHunks(plan.before ?? "", content);
            // The conditions of the edit speak about what lands, so a check may not undo one.
            const unmet = broke === null ? unmetConditions({ edit: plan.edit, after: content, hunks }) : [];
            if (broke !== null || unmet.length > 0) {
                const why = broke === null ? unmet[0] : `content that does not parse: ${broke}`;
                dropped.add(plan.edit.renameTo ?? plan.edit.file);
                warn(`${plan.edit.file}: the import or format check was left out, it gave ${why}`);
                continue;
            }

            plan.after = content;
            plan.hunks = hunks;
            plan.result.diffStat = diffStatOf(plan.hunks);
            plan.result.changedLines = changedLinesOf(plan.hunks);
        }

        changes.push(...checked.changes.filter((note) => !dropped.has(note.file)));
        for (const note of checked.warnings) {
            warn(noteText(note));
        }
    }

    // ── phase 2: report ────────────────────────────────────────────────────
    let missCount = 0;
    // A batch whose only outcome is "find equals replace" is a mistake in the request; one such op beside real ones
    // changes nothing and stops nothing, but the caller reads its name.
    const nothingChanges = planned.every((plan) => !plan.result.changed);
    for (const plan of planned) {
        const level = plan.edit.diff ?? runDiff;
        const stat = plan.result.diffStat;
        const statText =
            level === "stat" && stat !== undefined ? ` ${paint(COLORS.dim, `+${stat.added} -${stat.removed}`)}` : "";
        const header = `${paint(COLORS.bold, plan.edit.file)} ${paint(COLORS.dim, `(${plan.result.action})`)}${statText}`;
        console.log(header);
        for (const op of plan.result.ops) {
            if (op.status === "OK") {
                if (verbose) {
                    const declared = op.expected === undefined ? "" : ` of ${String(op.expected)} declared`;
                    const where =
                        op.lines === undefined || op.lines.length === 0
                            ? ""
                            : ` @ ${op.lines.slice(0, 8).join(",")}${op.lines.length > 8 ? ",…" : ""}`;
                    console.log(
                        `  ${paint(COLORS.ok, "OK  ")} ${op.desc}${op.found !== undefined ? paint(COLORS.dim, ` ×${op.found}${declared}${where}`) : ""}`
                    );
                }
            } else if (op.status === "NOOP" && !nothingChanges) {
                op.status = "SKIP";
                warn(`${plan.edit.file}: ${op.desc}: find and replace are the same text, so this op changed nothing`);
            } else if (op.status === "SKIP") {
                console.log(`  ${paint(COLORS.skip, "SKIP")} ${op.desc} ${paint(COLORS.dim, `— ${op.reason ?? ""}`)}`);
            } else {
                missCount += 1;
                console.log(
                    `  ${paint(COLORS.miss, op.status === "NOOP" ? "NOOP" : "MISS")} ${op.desc} ${paint(COLORS.dim, `— ${op.reason ?? ""}`)}`
                );
            }
        }
        for (const failure of plan.result.postConditionFailures) {
            missCount += 1;
            console.log(`  ${paint(COLORS.miss, "POST")} ${failure}`);
        }
        if (
            level === "full" &&
            plan.hunks !== null &&
            plan.before !== null &&
            plan.after !== null &&
            plan.before !== plan.after
        ) {
            // Reports and terminal output share the aggregate diff budget.
            if (diffBudget <= 0) {
                diffsSuppressed += 1;
                continue;
            }
            const text = formatHunks(plan.hunks, Math.min(maxDiffLines, diffBudget));
            plan.result.diff = text;
            diffBudget -= text.split("\n").length;
            console.log(paint(COLORS.dim, text));
        }
    }

    const failed = missCount > 0;

    // ── phase 3: write (or not) ────────────────────────────────────────────
    const written: string[] = [];
    const writtenPaths: string[] = [];
    /** opts.backupDir once a file is backed up into it: a run that backs nothing up reports no backupDir. */
    let backedUpTo: string | undefined;
    const touched: string[] = [];
    // A new file is created exclusively and joins `touched` the moment its descriptor
    // exists: a write that fails after creation (ENOSPC) leaves a partial file the recovery
    // must remove, while an EEXIST never adds the foreign path.
    const writeNew = (file: string, text: string): void => {
        const fd = fs.openSync(file, "wx");
        touched.push(file);
        try {
            const data = Buffer.from(text, "utf8");
            let offset = 0;
            while (offset < data.length) {
                offset += fs.writeSync(fd, data, offset, data.length - offset);
            }
        } finally {
            fs.closeSync(fd);
        }
    };
    let leftoverProse = 0;
    let verify: VerifyResult | undefined;
    let checks: AfterWriteChecks | undefined;
    /** The verify control's probe goes here: the folder of the first file written, so the probe sits beside the edit. */
    let firstWrittenDir: string | undefined;
    // The hashes are metadata about a sweep that IS on disk. A failure here (a verify
    // command that turned a tracked path into a directory, a manifest the disk refuses)
    // used to surface as a generic exit 1 with no undo command, as if nothing was written.
    const told = new Set<string>();
    /**
     * After a command that can write a swept file. No new hashes: the command (a formatter, codegen, a test) or somebody
     * else may have written it, and nothing tells them apart, so the undo must keep such a file unless it is forced.
     */
    const noteChanged = (command: string): void => {
        let changed: string[] = [];
        recordOrBail((dir) => {
            changed = markChangedDuringVerify(dir).filter((file) => !told.has(file));
        });
        if (changed.length === 0) {
            return;
        }

        const names = changed.map((file) => path.relative(cwd, file)).join(", ");
        for (const file of changed) {
            told.add(file);
        }

        warn(
            `${names}: changed while ${command} ran, by it or by somebody else. The undo keeps such a file unless it is forced (--force).`
        );
    };

    const recordOrBail = (record: (dir: string) => void): void => {
        if (opts.backupDir === undefined) {
            return;
        }

        try {
            record(opts.backupDir);
        } catch (err) {
            console.error(
                paint(COLORS.miss, `\nSWEEP WRITTEN, but the backup manifest could not be updated: ${String(err)}`)
            );
            if (verify !== undefined && verify.status !== "pass") {
                printVerifyFailure({ verify, written, backupDir: opts.backupDir });
            } else {
                console.error(`  The ${written.length} file(s) hold the sweep. Undo everything with:`);
                console.error(`  ${rollbackCommand(opts.backupDir)}`);
            }

            bail(
                `fable-replace: sweep WRITTEN, backup manifest not updated (${String(err)}) — ${written.length} file(s) hold the swept content`,
                3,
                {
                    ok: false,
                    files: planned.map((p) => p.result),
                    written,
                    writtenPaths,
                    missCount,
                    backupDir: backedUpTo,
                    verify,
                    warnings,
                }
            );
        }
    };
    if (dryRun) {
        if (diffsSuppressed > 0) {
            console.log(
                paint(
                    COLORS.skip,
                    `\n… diffs for ${diffsSuppressed} more file(s) suppressed after the ${opts.maxTotalDiffLines ?? 2000}-line total budget. Raise maxTotalDiffLines, or narrow the batch.`
                )
            );
        }
        console.log(
            paint(
                COLORS.bold,
                `\nDRY RUN — nothing written. ${failed ? `${missCount} MISS(es) to fix.` : "All ops OK."}`
            )
        );
    } else if (failed && !opts.partial) {
        console.log(
            paint(
                COLORS.miss,
                `\nABORTED — ${missCount} MISS(es); transactional mode wrote NOTHING. Fix the ops and re-run.`
            )
        );
    } else {
        const writable = planned.filter(isWritable);
        if (opts.backupDir && writable.length > 0) {
            const paths = writable.flatMap((p) => {
                const targets = [p.abs];
                if (p.edit.renameTo) {
                    targets.push(resolve(p.edit.renameTo));
                }
                return targets;
            });
            writeBackup({ dir: opts.backupDir, files: paths, overwrite: opts.backupOverwrite === true });
            backedUpTo = opts.backupDir;
            console.log(paint(COLORS.dim, `\nBacked up ${paths.length} path(s) to ${opts.backupDir}`));
        }
        try {
            for (const plan of writable) {
                // Everything was read into memory at plan time. If someone else wrote the
                // file in between, overwriting or deleting it now silently destroys their work
                // and still reports OK, so prove the bytes are the ones the plan saw. The
                // refused path never joins `touched`, so the recovery leaves it alone too.
                if (
                    plan.diskBefore !== null &&
                    (typeof plan.diskBefore === "string"
                        ? changedOnDisk({ abs: plan.abs, expected: plan.diskBefore })
                        : !fs.readFileSync(plan.abs).equals(plan.diskBefore))
                ) {
                    throw new Error(
                        `${plan.edit.file} changed on disk after it was read — refusing to ${plan.edit.delete ? "delete" : "overwrite"} someone else's write. Re-run the sweep.`
                    );
                }

                if (plan.edit.delete) {
                    touched.push(plan.abs);
                    fs.rmSync(plan.abs);
                    written.push(`${plan.edit.file} (deleted)`);
                    writtenPaths.push(plan.edit.file);
                    firstWrittenDir ??= path.dirname(plan.abs);
                    continue;
                }

                const target = plan.edit.renameTo ? resolve(plan.edit.renameTo) : plan.abs;
                // A rename used to write a fresh 644 file, so a 750 script came back
                // world-readable and no longer executable. Carry the source's mode over.
                const sourceMode = fs.existsSync(plan.abs) ? fs.statSync(plan.abs).mode : undefined;
                const madeDir = fs.mkdirSync(path.dirname(target), { recursive: true });
                // A rollback removes a folder this write made, or the failed batch leaves an empty folder behind.
                if (madeDir !== undefined && opts.backupDir !== undefined) {
                    recordCreatedDirs(opts.backupDir, { top: madeDir, leaf: path.dirname(target) });
                }
                // A git move runs before the content write, so git shows the rename and the content change (RM).
                let gitMoved = false;
                if (plan.edit.gitMove === true && target !== plan.abs) {
                    const refusal = gitMoveRefusal({
                        from: plan.abs,
                        to: target,
                        beforeMove: () => {
                            if (opts.backupDir !== undefined) {
                                recordGitMove(opts.backupDir, { from: plan.abs, to: target });
                            }
                        },
                    });
                    gitMoved = refusal === null;
                    if (refusal !== null) {
                        warn(`${plan.edit.file}: renamed without git mv (${refusal}).`);
                    }
                }

                if (gitMoved) {
                    // Both paths join `touched` before anything else can fail: the source is already gone from disk.
                    // The moved file exists now, so its content overwrites it instead of the exclusive create.
                    touched.push(target, plan.abs);
                    fs.writeFileSync(target, plan.after ?? "");
                } else {
                    // The plan proved a created file and a non-overwriting rename target absent.
                    // "wx" proves it again at the write itself: a path that appeared in between,
                    // or a dangling symlink existsSync cannot see, fails with EEXIST instead of
                    // being truncated, and stays out of `touched`, so the recovery never deletes it.
                    const mustBeNew =
                        plan.result.action === "created" || (target !== plan.abs && plan.edit.overwrite !== true);
                    if (mustBeNew) {
                        writeNew(target, plan.after ?? "");
                    } else {
                        touched.push(target);
                        fs.writeFileSync(target, plan.after ?? "");
                    }

                    if (target !== plan.abs) {
                        touched.push(plan.abs);
                    }
                }

                firstWrittenDir ??= path.dirname(target);
                if (plan.edit.renameTo && target !== plan.abs && fs.existsSync(plan.abs)) {
                    if (sourceMode !== undefined) {
                        fs.chmodSync(target, sourceMode & 0o7777);
                    }

                    fs.rmSync(plan.abs);
                }
                written.push(plan.edit.renameTo ? `${plan.edit.file} → ${plan.edit.renameTo}` : plan.edit.file);
                writtenPaths.push(plan.edit.renameTo ?? plan.edit.file);
            }
        } catch (err) {
            // An I/O failure (EACCES, ENOSPC, a read-only file) leaves the batch half
            // applied. Transactional means transactional: undo what already landed.
            const notReached = Math.max(0, writable.length - written.length - 1);
            const later = notReached > 0 ? `; ${notReached} later file(s) were never touched` : "";
            console.error(paint(COLORS.miss, `\nWRITE FAILED after ${written.length} file(s): ${String(err)}${later}`));
            const stranded = opts.backupDir ? strandedByRollback({ backupDir: opts.backupDir, touched }) : written;
            if (!opts.backupDir) {
                console.error(
                    paint(COLORS.miss, "no backupDir — the batch is HALF APPLIED. Fix the cause, then re-run.")
                );
            }

            const tail =
                stranded.length > 0
                    ? ` — ${stranded.length} file(s) still hold the swept content: ${stranded.join(", ")}`
                    : "";
            bail(`fable-replace: write failed after ${written.length} file(s): ${String(err)}${later}${tail}`, 1);
        }
        const suffix = failed
            ? paint(COLORS.skip, ` (partial mode: ${missCount} MISS(es) elsewhere — this run still FAILS, exit 1)`)
            : "";
        console.log(paint(COLORS.bold, `\nWrote ${written.length} file(s).`) + suffix);
        if (written.length > 0) {
            recordOrBail(recordPostWriteHashes);
            opts.onWritten?.({ written, backupDir: opts.backupDir });
        }

        if (opts.verifyCommand !== undefined && written.length > 0) {
            if (failed) {
                // A check against a knowingly half-applied tree only produces noise, and
                // exit 3 must mean everything declared landed.
                console.log(
                    paint(
                        COLORS.skip,
                        `verify skipped: ${missCount} MISS(es) — a check against a partly applied tree proves nothing.`
                    )
                );
            } else {
                console.log(paint(COLORS.dim, `verify: ${opts.verifyCommand}`));
                const probeDir = firstWrittenDir ?? cwd;
                if (opts.verifyControl !== undefined) {
                    console.log(paint(COLORS.dim, `verify control: ${opts.verifyControl.probeName} in ${probeDir}`));
                }

                const result = runVerifyCommand({
                    command: opts.verifyCommand,
                    cwd,
                    backupDir: opts.backupDir,
                    timeoutMs: timeLeft(opts.deadline, opts.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS),
                    control: opts.verifyControl,
                    probeDir,
                });
                verify = result;
                noteChanged("the verify command");

                if (result.status !== "pass") {
                    printVerifyFailure({ verify: result, written, backupDir: opts.backupDir });
                    const verdict =
                        result.status === "fail"
                            ? `verify failed (exit ${String(result.exitCode)})`
                            : `verify could not be measured (${verifyUnknownReason(result)})`;
                    bail(
                        `fable-replace: sweep WRITTEN, ${verdict} — ${written.length} file(s) hold the swept content`,
                        3,
                        {
                            ok: false,
                            files: planned.map((p) => p.result),
                            written,
                            writtenPaths,
                            missCount,
                            backupDir: backedUpTo,
                            verify: result,
                            warnings,
                        }
                    );
                }

                for (const line of result.shown) {
                    console.log(paint(COLORS.dim, `  ${line}`));
                }
            }
        }

        if (opts.check === "full" && written.length > 0 && !failed) {
            // The old path of a rename counts too: a test that still imports it is the one that breaks.
            const renamedFrom = writable.flatMap(({ abs, edit }) =>
                edit.renameTo !== undefined && resolve(edit.renameTo) !== abs ? [abs] : []
            );
            checks = await afterWriteChecks({
                cwd,
                written: [...writtenPaths.map(resolve), ...renamedFrom],
                deadline: opts.deadline,
            });
            noteChanged("the linked tests");
            for (const { file, line, code, text } of checks.typeErrors) {
                console.error(paint(COLORS.miss, `  TYPE ${file}:${line}: ${code} ${text}`));
            }

            for (const { name, detail } of checks.tests.failed) {
                console.error(paint(COLORS.miss, `  TEST ${name}\n${detail}`));
            }

            for (const [what, unknown] of [
                ["types", checks.types.unknown],
                ["linked tests", checks.tests.unknown],
            ]) {
                if (unknown !== undefined) {
                    warn(`${what} not checked: ${unknown}`);
                }
            }

            if (checks.failed) {
                bail(
                    `fable-replace: sweep WRITTEN, ${checks.typeErrors.length} type error(s) added, ${checks.tests.failed.length} linked test(s) failed — ${written.length} file(s) hold the swept content`,
                    3,
                    {
                        ok: false,
                        files: planned.map((p) => p.result),
                        written,
                        writtenPaths,
                        missCount,
                        backupDir: backedUpTo,
                        verify,
                        warnings,
                        changes,
                        checks,
                    }
                );
            }
        }

        // The MISS path is loud; the OK path used to be inferred from the absence of
        // a MISS line. Say plainly that the sweep landed.
        // A rename is not finished when the code is green. Relying on the caller to
        // remember a post-sweep leftover scan failed in a real trial: the agent ran one,
        // scoped it to src/ only, and shipped three docs naming a symbol it had removed.
        if (opts.leftoversCheck !== undefined && written.length > 0) {
            const { names, dirs } = opts.leftoversCheck;
            const found = leftovers({ names, dirs: dirs ?? [cwd] });
            if (found.docs.length > 0) {
                leftoverProse = found.docs.length;
            }
        }

        if (!failed && leftoverProse === 0) {
            const opsOk = planned.reduce((sum, p) => sum + p.result.ops.filter((o) => o.status === "OK").length, 0);
            const control = verify?.control === "caught" ? ", control caught" : "";
            const verified = verify !== undefined ? `, verify passed (exit 0)${control}` : "";
            console.log(
                paint(COLORS.ok, `SWEEP COMPLETE: ${written.length} file(s) written, ${opsOk} op(s) OK${verified}.`)
            );
        } else if (!failed) {
            console.error(
                paint(
                    COLORS.miss,
                    `SWEEP INCOMPLETE: the code landed and verified, but ${leftoverProse} prose mention(s) survive. The docs now name something that does not exist. Fix them — do NOT re-run this sweep.`
                )
            );
        }
    }

    const report: RunReport = {
        ok: !failed && leftoverProse === 0,
        files: planned.map((p) => p.result),
        written,
        writtenPaths,
        missCount,
        backupDir: backedUpTo,
        verify,
        warnings,
        changes,
        checks,
    };

    if (failed || leftoverProse > 0) {
        // A dry run with misses is a failed rehearsal: `--dry && real` must not proceed.
        // A partial run with misses wrote the good files but is still not a success.
        const what = dryRun
            ? `fable-replace: dry run has ${missCount} MISS(es)`
            : missCount > 0
              ? `fable-replace: ${missCount} MISS(es) — ${opts.partial ? `partial mode wrote ${written.length} file(s)` : "nothing written"}`
              : `fable-replace: ${leftoverProse} stale prose mention(s) after a green sweep`;
        // Stale prose after a green sweep leaves the code WRITTEN, so it is a 3, like a
        // red verify; exit 1 means nothing (or not everything) landed.
        bail(what, dryRun || missCount > 0 ? 1 : 3, report);
    }

    return report;
};

/**
 * Merge FileEdits that target the same file into one, so two independent sweeps can
 * be concatenated even when their file lists overlap:
 *
 *   run(mergeFileEdits([
 *     ...renameSymbolAcross(filesA, "oldA", "newA"),
 *     ...renameSymbolAcross(filesB, "oldB", "newB"),
 *   ]))
 *
 * Without this, a file appearing in both lists is two FileEdits and pre-flight
 * refuses the batch. Ops are concatenated in order and post-conditions are unioned
 * (`absentInChange` without repeats); a `gitMove: true` on either side wins, and so does
 * the wider `diff` level.
 * Anything that cannot be merged unambiguously (two different `renameTo`, a delete
 * beside ops) throws rather than guessing. Merging is by the resolved path, so `./a.ts`
 * and `a.ts` are one file; the first spelling is kept.
 */
export const mergeFileEdits = (edits: FileEdit[], options: { cwd?: string } = {}): FileEdit[] => {
    const cwd = options.cwd ?? process.cwd();
    const byFile = new Map<string, FileEdit>();
    for (const edit of edits) {
        const key = path.resolve(cwd, edit.file);
        const existing = byFile.get(key);
        if (existing === undefined) {
            byFile.set(key, { ...edit, ops: [...(edit.ops ?? [])] });
            continue;
        }
        for (const field of ["delete", "renameTo", "createWith"] as const) {
            const a = existing[field];
            const b = edit[field];
            if (a !== undefined && b !== undefined && a !== b) {
                throw new Error(
                    `mergeFileEdits: ${edit.file} has conflicting "${field}" values (${String(a)} vs ${String(b)})`
                );
            }
        }
        if ((existing.delete === true && edit.ops?.length) || (edit.delete === true && existing.ops?.length)) {
            throw new Error(`mergeFileEdits: ${edit.file} is both deleted and edited in the same batch`);
        }
        const merged: FileEdit = {
            ...existing,
            ...Object.fromEntries(Object.entries(edit).filter(([, v]) => v !== undefined)),
            file: existing.file,
            ops: [...(existing.ops ?? []), ...(edit.ops ?? [])],
            expectAfter: [...(existing.expectAfter ?? []), ...(edit.expectAfter ?? [])],
            absentAfter: [...(existing.absentAfter ?? []), ...(edit.absentAfter ?? [])],
        };
        const absentInChange = [...new Set([...(existing.absentInChange ?? []), ...(edit.absentInChange ?? [])])];
        if (absentInChange.length > 0) {
            merged.absentInChange = absentInChange;
        }

        if (existing.gitMove === true || edit.gitMove === true) {
            merged.gitMove = true;
        }

        const diff = widerDiff(existing.diff, edit.diff);
        if (diff !== undefined) {
            merged.diff = diff;
        }

        byFile.set(key, merged);
    }
    return [...byFile.values()];
};
