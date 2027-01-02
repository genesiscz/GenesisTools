#!/usr/bin/env bun
/**
 * fable-replace — THE CLI. One call, zero ceremony, verified and transactional:
 *
 *   bun "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/cli.ts" <<'EOF'
 *   @@ src/foo.ts
 *   <<<
 *   const gate = getLinkGate(link);
 *   ===
 *   const gate = getActionDisabledState(link);
 *   >>>
 *   EOF
 *
 * Reads the spec from stdin (or --spec <file>), applies every op in memory, writes
 * only when ALL of them matched, backs up first, prints one OK/MISS line per op and
 * a hint on every MISS. Exit 0 = everything landed. Exit 1 = nothing written.
 * Exit 3 = written, but the verify failed (the sweep stays; the undo command is printed).
 *
 * Flags: --dry (preview, write nothing) · --diff [none|stat|full] (bare: print diffs on a real run too)
 *        --verify "<cmd>" (run after writing, captured and trimmed; red keeps the files) · --verify-control ts
 *        --cwd <dir> · --partial (write the files that fully passed) · --quiet (MISS/SKIP only, a stat line per file)
 *        --no-backup · --spec <file> · --api (print the typed library API) · --help
 *        --check none|fast|full (default none; fast: imports and format before the write; full: types and tests after it)
 * Code mode: --edits <file|-> (FileEdit[] as JSON) · --rename-module <file|-> · --find <pattern> · --json (one JSON
 *        object on stdout, and nothing else on either stream) · --report short
 * Around an edit: --temporarily "<cmd>" · --prove <file|-> · --conflicts · --resolve <file|-> · --undo <id>
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { amend } from "./amend";
import { shortAnswer } from "./answer";
import { printApi } from "./api";
import { pruneScratch, removeEmptyDir, rollback, scratchDir } from "./backup-and-rollback";
import type { CheckLevel } from "./checks/run-checks";
import { type ConflictChoice, listConflicts, resolveConflicts } from "./conflicts";
import { claimControlRun, FableReplaceError } from "./internal";
import { appendJournal, estimateTokens, type JournalEntry, printHistory, printStats, readJournal } from "./journal";
import { editsOfRequest } from "./move-batch";
import { showPlace } from "./places";
import { recon, reconParamsFromJson } from "./recon";
import { renameModuleParamsFromJson, renameModuleSymbol } from "./rename-module";
import { editsFromJson, placesFromJson, reportToJson, requestFromJson } from "./report-json";
import { parseSpec } from "./spec";
import { mergeFileEdits, run } from "./sweep-many-files";
import { prove, restorePending, runTemporarily } from "./temporary";
import type { DiffLevel, FileEdit, ReconReport, RunReport, RunReportJson, VerifyControl, VerifyResult } from "./types";
import { TS_VERIFY_CONTROL } from "./verify-command";

const HELP = `fable-replace CLI — verified, transactional find/replace from a heredoc, a spec file or JSON.

usage: bun cli.ts [--dry] [--diff [none|stat|full]] [--verify "<cmd>"] [--verify-control ts] [--cwd <dir>]
                  [--partial] [--quiet] [--no-backup] [--json] < spec
       bun cli.ts --spec <file> …        # same, spec from a file (use this when a heredoc is refused or long)
       bun cli.ts --edits <file|-> …     # the batch as FileEdit[] JSON instead of a spec (- reads stdin)
       bun cli.ts --rename-module <file|-> …   # {"file","symbol","to","roots"} JSON: the symbol, its file and
                                         # every import of it; a tracked file moves with git mv; full diffs
       bun cli.ts --find <literal|/regex/flags> [--roots a,b] [--ext .ts,.tsx] [--cwd <dir>] [--json]
                                         # the files under roots (default .) that name it, with counts; writes nothing;
                                         # --ext defaults to .ts,.tsx, and --ext '' searches every file
       bun cli.ts --find-json <file|-> [--cwd <dir>] [--json]
                                         # {"pattern","regex","flags","roots","exts"} JSON; literal strings stay literal
                                         # {"file","symbol"|"heading","part"} JSON: the text of that place and its "was"
       bun cli.ts --edits <file> --fix <file|->   # the saved input of a refused run with some parts changed:
                                         # {"[3].ops[1]":{"find":"…"},"[5]":null} JSON, by the places missed names
       bun cli.ts --rollback <backupDir> [--force]   # undo a sweep from the backup dir a run printed
       bun cli.ts --undo <id> [--json]   # the same by the short id of an answer's undo field
       bun cli.ts --edits - --temporarily "<cmd>" [--expect fail]   # apply the edits, run the command, put every
                                         # file back, also after a crash or a kill; exit 0 when it ended as expected
       bun cli.ts --prove <file|->       # {"test","without":["file"],"against":"HEAD"} JSON: the test must fail with
                                         # the old content of those files and pass with the new one
       bun cli.ts --conflicts [--only <id,id>]   # the open merge conflicts under --cwd: an id, both sides, the symbol
                                         # around it; --only gives those blocks uncut
       bun cli.ts --resolve <file|->     # {"<id>":"ours"|"theirs"|"ours-then-theirs"|"theirs-then-ours"|{"text":"…"}}
                                         # writes the answers as one run, names each line that was lost, stages nothing.
                                         # {"resolve":{…},"edits":[…]} also edits lines outside the blocks, after them
       bun cli.ts --api [query]          # every exported function/type with its docs; query narrows
       bun cli.ts --help

code mode (a REPL or a tool call reads the answer as data):
       --json            stdout holds exactly one JSON object, written last: the run report (v 1, ok, exitCode,
                         files with their ops, diffStat and diff, verify, warnings), or the recon report of --find.
                         Nothing else is printed on stdout or stderr (a crash stack is the only exception), so a
                         shell that merges the two parses it whole. A refusal is a run report with ok false and
                         error. A rewrite op without expectSha256 runs only with --dry; each file entry carries
                         sha256Before for the real run. Not with
                         --rollback, --prune, --history, --stats or --api.
       --diff <level>    none: each file's header line; stat: the header with +N -M; full: the diff too. Unset:
                         full on a dry run, none on a real run; --quiet alone: stat; bare --diff: full on a real run.
       --verify-control ts   before --verify, plant a probe with one type error beside the first written file;
                         a verify that ends 0 with it, or does not report it, ends unknown (exit 3).
       --report short    with --json: where each file changed, what was added, warnings and the undo id, not the
                         full report (default full).
       --check <level>   none (default): your bytes, and no check runs. fast: before the write, add and drop
                         import lines the change needs (searches the repository) and format the files that were clean
                         (Biome). full: after the write, also the type errors this run added and the tests linked to its
                         files (exit 3, the files stay). It costs what the project's own checks cost: once, at the end
                         of a change, not after each batch.
       --time-limit-ms <n>   for a caller that stops waiting: counted from the start of the run, the checks of
                         --check fast and full, a verify, a temporary run and a proof end by then, and one that did
                         not finish is unknown. The write and the undo never depend on it.
       One door per call: --edits, --spec (or a spec on stdin), --rename-module, --resolve, --prove, --conflicts or
       --find. An edits item may be flat: {"file","find","replace"}, {"file","insertAfter","text"}, {"file","append"}.
       printf '%s' "$json" | bun cli.ts --edits - --json --dry --cwd <dir>

housekeeping (below the fold on purpose):
       bun cli.ts --history [N]          # the last N journaled runs (default 20): outcome, tokens, verify, backup dir
       bun cli.ts --stats [days]         # counts per outcome, tokens written and read back, tokens wasted on failed runs
       bun cli.ts --prune                # remove this session's backup dirs older than 12 h (every sweep does this too)
       bun cli.ts --prune --all-sessions # the same gate over every session's folder and the old <tmp>/fable-replace-* layout
       Backups go to /tmp/cc/<project>/<session>/fable-replace in a Claude session (/tmp/codex/... in Codex,
       /tmp/grok/... in Grok), else to
       <tmp>/fable-replace/<session>. FABLE_REPLACE_SCRATCH_ROOT replaces the root; FABLE_REPLACE_SESSION and
       FABLE_REPLACE_HARNESS (claude|codex|grok) name the session.
       Every real run (never --dry), rollback and prune is journaled to ~/.genesis-tools/fable-replace/journal.jsonl
       (GENESIS_TOOLS_HOME or FABLE_REPLACE_HOME move it). The input is saved beside the backup, never there.

exit 0  everything landed (or the dry run is clean)     exit 1  a MISS: nothing written (a partial write with misses is 1 too)
exit 2  bad spec, unknown flag, a --verify with | ; or &   exit 3  the sweep IS written, but the verify or a check failed, or stale prose survived
An unknown flag is an ERROR: "--dyr" never becomes a real write. After exit 3, fix forward with a small
follow-up spec, or run the --rollback line the failure printed; never re-send the same spec.

spec (git-marker shaped, no escaping, heredoc-friendly; pick a delimiter that cannot appear in bodies, e.g. FRSPEC):

  @@ path/to/file.ts            start a file section
  expect: text                  optional: must be present after the ops (repeatable)
  absent: text                  optional: must be absent after the ops (repeatable)
  <<<                           literal replace, exactly once (the workhorse)
  old text (verbatim, indentation included)
  ===
  new text
  >>>
  <<< count=all | count=3 | optional | label=free text
  <<< regex flags=gi            find is a JS regex; replace may use $1 ($$ for a literal $, $& is the match); count=N pins matches
  <<< fuzzy                     whitespace-insensitive FIND; the replacement is written verbatim
  <<< after   (anchor === lines)   insert whole lines after the line holding the unique anchor; the anchor line stays, never repeat it
  <<< before  (anchor === lines)   same, above it
  <<< append  (lines)              append at end of file
  <<< delete  (lines)              remove these lines, newline included
  <<< delete symbol=<name> | doc=<name>   (empty body) the declaration with its doc comment and
                                   attributes, or only the doc comment above it
  <<< block   (from === to === replacement)   replace a region; empty replacement deletes it
  <<< create  (whole file content) create a new file; refuses an existing one
  <<< move to=<path> symbol=<name> | lines=<a>-<b>   (empty body) cut the block here, paste it there;
                                   a target that does not exist is created. at=after|before puts it
                                   against the body as anchor; at=replace and sha256= work as for copy
                                   below. imports=fix: the target gains the imports
                                   the block uses, this file drops the ones only the block used, and
                                   every importer of a moved export is re-pointed (TS/JS, Swift, PHP).
                                   visibility=widen also exports or widens what must cross the cut.
                                   Every refusal and warning prints the spec text that fixes it.
  <<< copy to=<path> symbol=<name> | lines=<a>-<b>   (empty body) the same paste, but this file is never
                                   touched. sha256=<hex> (8+ hex characters of the block's sha256, printed
                                   by a dry run) refuses the batch when the lines are not the ones you read.
                                   at=replace (body = the target's declaration name) swaps that declaration
                                   of the target for the block. imports=fix (TS/JS) only adds imports.

Bodies are raw, line for line. Only a line that is exactly === or >>> is special inside a block:
write such a line as \\=== or \\>>>. Ops apply in order, each sees the previous op's output.
Build spec text with printf '%s\\n', never echo (zsh echo turns \\b into a backspace byte).
Nothing is written unless every required op matches. Backups go to a fresh scratch dir (printed).
A MISS names the line to re-read; a spec error names the spec line.
`;

const VALUE_FLAGS = [
    "--verify",
    "--cwd",
    "--spec",
    "--rollback",
    "--edits",
    "--rename-module",
    "--find-json",
    "--roots",
    "--ext",
    "--verify-control",
    "--check",
    "--time-limit-ms",
    "--report",
    "--temporarily",
    "--expect",
    "--prove",
    "--resolve",
    "--only",
    "--undo",
    "--fix",
];
// A --find pattern may start with "--" itself (a search for "--dry" is a fair question), so it takes the next
// argument whatever it holds.
const PATTERN_FLAGS = ["--find"];
const OPTIONAL_VALUE_FLAGS = ["--api", "--history", "--stats", "--diff"];
const BOOL_FLAGS = [
    "--dry",
    "--json",
    "--partial",
    "--quiet",
    "--no-backup",
    "--force",
    "--prune",
    "--all-sessions",
    "--conflicts",
    "--help",
    "-h",
];
// Each door reads the batch its own way; with two, one of them would be dropped without a word.
const DOORS = [
    "--edits",
    "--spec",
    "--rename-module",
    "--find",
    "--find-json",
    "--resolve",
    "--prove",
    "--conflicts",
    "--undo",
];
const NOT_WITH_JSON = ["--rollback", "--prune", "--history", "--stats", "--api"];
const DIFF_LEVELS: readonly DiffLevel[] = ["none", "stat", "full"];
const CHECK_LEVELS: readonly CheckLevel[] = ["none", "fast", "full"];
const VERIFY_CONTROLS = new Map<string, VerifyControl>([["ts", TS_VERIFY_CONTROL]]);

claimControlRun();
const argv = process.argv.slice(2);
// The tool and most programs call it a dry run, so both spellings are one flag. A pattern may be that very text.
for (let index = 0; index < argv.length; index += 1) {
    if (PATTERN_FLAGS.includes(argv[index])) {
        index += 1;
    } else if (argv[index] === "--dry-run") {
        argv[index] = "--dry";
    }
}

/** Stdin can be read once, and the edits door looks into its input before the flags are read. */
let stdinBytes: Buffer | undefined;
const readInput = (source: string | undefined): Buffer => {
    if (source !== undefined && source !== "-") {
        return fs.readFileSync(source);
    }

    stdinBytes ??= fs.readFileSync(0);
    return stdinBytes;
};

const isObject = (one: unknown): one is Record<string, unknown> =>
    typeof one === "object" && one !== null && !Array.isArray(one);

/** The options of a genesis_replace call and the flag each one is here. */
const CALL_FLAGS: Record<string, string> = {
    cwd: "--cwd",
    diff: "--diff",
    check: "--check",
    report: "--report",
    verify: "--verify",
    verifyControl: "--verify-control",
};

/** Why an option of that call cannot be read; refused once the refusal can be said, before anything runs. */
let callProblem: string | undefined;

const callProblemOf = (call: Record<string, unknown>): string | undefined => {
    const { temporarily, dryRun, sessionId } = call;
    // A value of another type is dropped as a flag, so `dryRun: "true"` would write for real.
    const wrong = [...Object.keys(CALL_FLAGS), "sessionId"].find(
        (key) => call[key] !== undefined && call[key] !== null && typeof call[key] !== "string"
    );
    if (wrong !== undefined) {
        return `${wrong} must be a string, not ${JSON.stringify(wrong === "sessionId" ? sessionId : call[wrong])}`;
    }

    if (dryRun !== undefined && dryRun !== null && typeof dryRun !== "boolean") {
        return `dryRun must be true or false, not ${JSON.stringify(dryRun)}`;
    }

    if (temporarily === undefined || temporarily === null || typeof temporarily === "string") {
        return undefined;
    }

    const { command, expect } = isObject(temporarily) ? temporarily : {};
    return typeof command === "string" && (expect === undefined || typeof expect === "string")
        ? undefined
        : `temporarily is a command, or { command, expect }, not ${JSON.stringify(temporarily)}`;
};

/**
 * `--edits` takes the whole input of a genesis_replace call too, so one text works at both doors: its options become
 * flags, and a flag on the command line wins. Input that is no JSON is refused later, by the door.
 */
const flagsOfCall = (): string[] => {
    const at = argv.indexOf("--edits");
    let call: unknown;
    try {
        call =
            at === -1 || argv[at + 1] === undefined ? undefined : JSON.parse(readInput(argv[at + 1]).toString("utf8"));
    } catch {
        // Not readable or no JSON: the door says so with its own words.
        return [];
    }

    if (!isObject(call)) {
        return [];
    }

    callProblem = callProblemOf(call);
    const { temporarily } = call;
    const command = isObject(temporarily) ? temporarily.command : temporarily;
    const given: [string, unknown][] = [
        ...Object.entries(CALL_FLAGS).map(([key, name]): [string, unknown] => [name, call[key]]),
        ["--temporarily", command],
        ["--expect", isObject(temporarily) ? temporarily.expect : undefined],
    ];
    return [
        ...given.flatMap(([name, value]) => (typeof value === "string" && !argv.includes(name) ? [name, value] : [])),
        ...(call.dryRun === true && !argv.includes("--dry") ? ["--dry"] : []),
    ];
};

argv.push(...flagsOfCall());

/** The edits of such a call: what is left without its options. */
const editsOfCall = (value: unknown): unknown => {
    if (!isObject(value)) {
        return value;
    }

    const { temporarily: _, dryRun: __, sessionId: ___, ...rest } = value;
    const own = Object.fromEntries(Object.entries(rest).filter(([key]) => !Object.hasOwn(CALL_FLAGS, key)));
    const names = own.file ?? own.path ?? own.filePath ?? own.file_path;
    return own.edits !== undefined && names === undefined ? own.edits : own;
};
// Inspect option positions before parsing, including malformed calls that still need a JSON refusal.
const outputFlags: string[] = [];
for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    outputFlags.push(arg);
    if (
        PATTERN_FLAGS.includes(arg) ||
        (VALUE_FLAGS.includes(arg) && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--"))
    ) {
        index += 1;
    } else if (
        OPTIONAL_VALUE_FLAGS.includes(arg) &&
        argv[index + 1] !== undefined &&
        !argv[index + 1].startsWith("-")
    ) {
        index += 1;
    }
}
const jsonMode = outputFlags.includes("--json");
const values = new Map<string, string>();
const flags = new Set<string>();
let printedChars = 0;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isRunReport = (answer: object): answer is RunReportJson => "missCount" in answer;

/** The one object --json puts on stdout. Awaited before any exit, so a pipe never gets a cut object. */
const writeJson = async (answer: object): Promise<void> => {
    const short = values.get("--report") === "short" && isRunReport(answer);
    const text = `${JSON.stringify(short ? shortAnswer(answer) : answer)}\n`;
    printedChars += text.length;
    await Bun.write(Bun.stdout, text);
};

/** Ends the process with `code`; in --json mode the report goes to stdout first. */
const finish = async (code: number, report: object): Promise<never> => {
    if (jsonMode) {
        await writeJson(report);
    }

    process.exit(code);
};

/** A refusal before anything ran: exit 2, and in --json mode a run report with ok false that says why. */
const refuse = async (message: string): Promise<never> => {
    // Under --json the message is the report's error, and nothing else is printed.
    if (!jsonMode) {
        console.error(message);
    }

    return finish(2, reportToJson({ error: new FableReplaceError(message, 2), dryRun: argv.includes("--dry") }));
};

if (callProblem !== undefined) {
    await refuse(`--edits: ${callProblem}. Nothing was done.`);
}

for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (VALUE_FLAGS.includes(arg) || PATTERN_FLAGS.includes(arg)) {
        const next = argv[i + 1];
        if (next === undefined || (VALUE_FLAGS.includes(arg) && next.startsWith("--"))) {
            await refuse(`${arg} needs a value. Run with --help.`);
        } else {
            values.set(arg, next);
            i += 1;
        }
    } else if (OPTIONAL_VALUE_FLAGS.includes(arg)) {
        flags.add(arg);
        // A "-h" after an optional-value flag asks for help; it is not the value.
        if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) {
            values.set(arg, argv[i + 1]);
            i += 1;
        }
    } else if (BOOL_FLAGS.includes(arg)) {
        flags.add(arg);
    } else {
        // Silently ignoring "--dyr" once turned a preview into a real write.
        const known = [
            ...BOOL_FLAGS,
            ...VALUE_FLAGS,
            "--find <pattern>",
            "--diff [none|stat|full]",
            "--api [query]",
            "--history [N]",
            "--stats [days]",
        ];
        await refuse(`unknown argument "${arg}". Known flags: ${known.join(" ")}. Nothing was done.`);
    }
}

const flag = (name: string): boolean => flags.has(name);
const value = (name: string): string | undefined => values.get(name);

const diffValue = value("--diff");
const diffLevel = DIFF_LEVELS.find((level) => level === diffValue);
if (diffValue !== undefined && diffLevel === undefined) {
    await refuse(`--diff takes none, stat or full, not "${diffValue}". Nothing was done.`);
}

const controlName = value("--verify-control");
const verifyControl = controlName === undefined ? undefined : VERIFY_CONTROLS.get(controlName);
if (controlName !== undefined && verifyControl === undefined) {
    await refuse(
        `--verify-control takes ${[...VERIFY_CONTROLS.keys()].join(", ")}, not "${controlName}". Nothing was done.`
    );
}

const checkValue = value("--check");
const checkLevel = CHECK_LEVELS.find((level) => level === (checkValue ?? "none"));
if (checkLevel === undefined) {
    await refuse(`--check takes none, fast or full, not "${checkValue}". Nothing was done.`);
}

const timeLimitValue = value("--time-limit-ms");
if (timeLimitValue !== undefined && !/^[1-9]\d*$/.test(timeLimitValue)) {
    await refuse(`--time-limit-ms takes whole milliseconds above 0, not "${timeLimitValue}". Nothing was done.`);
}

// From the start of this process, so the time the steps before the write took counts too.
const deadline = timeLimitValue === undefined ? undefined : performance.timeOrigin + Number(timeLimitValue);

const reportValue = value("--report");
if (reportValue !== undefined && (!jsonMode || (reportValue !== "short" && reportValue !== "full"))) {
    await refuse(
        jsonMode
            ? `--report takes short or full, not "${reportValue}". Nothing was done.`
            : "--report shapes the --json answer, so it needs --json. Nothing was done."
    );
}

const expectValue = value("--expect");
if (expectValue !== undefined && expectValue !== "pass" && expectValue !== "fail") {
    await refuse(`--expect takes pass or fail, not "${expectValue}". Nothing was done.`);
}

if (expectValue !== undefined && value("--temporarily") === undefined) {
    await refuse("--expect says how the --temporarily command must end, so it needs one. Nothing was done.");
}

const besideTemporarily = ["--verify", "--dry", "--partial", "--check"].filter(
    // A temporary run checks nothing, so "--check none" asks for what it does anyway.
    (name) => (flags.has(name) || values.has(name)) && !(name === "--check" && value(name) === "none")
);
if (value("--temporarily") !== undefined && besideTemporarily.length > 0) {
    await refuse(
        `--temporarily puts every file back, so ${besideTemporarily.join(" and ")} cannot stand beside it. Nothing was done.`
    );
}

if (value("--only") !== undefined && !flag("--conflicts")) {
    await refuse("--only names the blocks that --conflicts shows, so it needs it. Nothing was done.");
}

const doors = DOORS.filter((name) => values.has(name) || flags.has(name));
if (value("--temporarily") !== undefined && doors.some((name) => !["--edits", "--spec"].includes(name))) {
    await refuse(`--temporarily runs with --edits or a spec, not with ${doors.join(" and ")}. Nothing was done.`);
}

if (doors.length > 1) {
    await refuse(`one door per call, but ${doors.join(" and ")} were given. Nothing was done.`);
}

// These doors read no run flag, so one would be dropped without a word: "--undo <id> --dry" restored the files.
const otherDoors = doors.filter((name) => ["--undo", "--prove", "--conflicts"].includes(name));
const runOnly = ["--dry", "--verify", "--verify-control", "--partial", "--check"].filter(
    (name) => (flags.has(name) || values.has(name)) && !(name === "--check" && value(name) === "none")
);
if (otherDoors.length > 0 && runOnly.length > 0) {
    await refuse(`${otherDoors.join(" and ")} does not take ${runOnly.join(" or ")}. Nothing was done.`);
}

const notWithJson = NOT_WITH_JSON.filter((name) => flags.has(name) || values.has(name));
if ((jsonMode || values.has("--find") || values.has("--find-json")) && notWithJson.length > 0) {
    await refuse(`--json answers a run or --find, not ${notWithJson.join(" or ")}. Nothing was done.`);
}

// A housekeeping command ends the call by itself: a door or a second command beside it would be dropped without a word.
if (notWithJson.length > 0 && (doors.length > 0 || notWithJson.length > 1)) {
    await refuse(
        `${[...notWithJson, ...doors].join(" and ")} cannot share one call: each of them ends it alone. Nothing was done.`
    );
}

const findOnly = ["--roots", "--ext"].filter((name) => values.has(name));
if (findOnly.length > 0 && !values.has("--find")) {
    // --find-json reads its roots and exts from the JSON; a flag beside it would be ignored without a word.
    const where = values.has("--find-json") ? "; with --find-json put roots and exts in the JSON" : "";
    await refuse(`${findOnly.join(" and ")} narrow --find only${where}. Nothing was done.`);
}

// Before the console wrapper: the help text is the one answer that stays on stdout under --json.
if (flag("--help") || flag("-h")) {
    console.log(HELP);
    process.exit(0);
}

// Everything the CLI prints is what a model reads back, so count it for the journal. Bun's
// console writes natively and never passes through process.stdout.write, so the console
// methods themselves are wrapped; each still calls the original, nothing else changes. Under
// --json they print nothing: a code-mode shell merges stdout and stderr, so one human line breaks
// its parse, and the report already carries the ops, their reasons, the warnings and the verify.
// An uncaught crash still prints its stack, because Bun writes that past these wrappers.
for (const name of ["log", "error", "warn", "info"] as const) {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]): void => {
        if (jsonMode) {
            return;
        }

        printedChars += format(...args).length + 1;
        original(...args);
    };
}

// One journal line per run or rollback, written on exit whatever path got there. The
// exit hook is the single place, so a spec error, a pre-flight refusal and a MISS are
// recorded by the same code as a green sweep. Help, --api, --history and --stats skip it.
const startedAt = Date.now();
const entry: JournalEntry = {
    ts: new Date(startedAt).toISOString(),
    runId: `${startedAt.toString(36)}-${process.pid}`,
    pid: process.pid,
    cwd: process.cwd(),
    // FABLE_REPLACE_SESSION first: the MCP tool names its caller's session there.
    session:
        process.env.FABLE_REPLACE_SESSION ||
        process.env.CLAUDE_CODE_SESSION_ID ||
        process.env.CODEX_THREAD_ID ||
        undefined,
    kind: "run",
    outcome: "error",
};
let journalThisRun = false;
process.on("exit", () => {
    // A dry run is a preview: it writes nothing, not even the journal, and it never prunes.
    if (!journalThisRun || flag("--dry")) {
        return;
    }

    entry.durationMs = Date.now() - startedAt;
    entry.resultChars = printedChars;
    entry.tokensEst = { spec: estimateTokens(entry.spec?.chars ?? 0), result: estimateTokens(printedChars) };
    appendJournal(entry);

    // Housekeeping rides on every run: age-only, manifest-gated, capped, this run's own
    // backup dir excluded. Silent unless it removed something. The --cwd value, not the
    // `cwd` const: this hook also runs for an exit before that const exists.
    const pruned = pruneScratch({
        keep: entry.backupDir === undefined ? [] : [entry.backupDir],
        scratch: { cwd: value("--cwd") },
    });
    if (pruned.removed > 0) {
        // In --json mode the report must stay the last line a caller reads, also where stdout and stderr merge
        // (a code-mode script's shell): the journal keeps the prune, so the line is printed only for a person.
        if (!jsonMode) {
            console.log(
                `pruned ${pruned.removed} stale scratch dir(s) older than 12 h under ${pruned.roots.join(" and ")}`
            );
        }
        appendJournal({
            ...entry,
            kind: "prune",
            outcome: "prune",
            prune: { removed: pruned.removed, bytes: pruned.bytes },
        });
    }
});

const journalVerify = (verify: VerifyResult | undefined): JournalEntry["verify"] =>
    verify === undefined
        ? undefined
        : {
              cmd: verify.command,
              status: verify.status,
              exit: verify.exitCode,
              ms: verify.ms,
              outputChars: verify.outputChars,
              shownLines: verify.shown.length,
              timedOut: verify.timedOut,
              buffered: verify.buffered,
          };

const missReasons = (report: RunReport | undefined): string[] =>
    (report?.files ?? []).flatMap((file) => [
        ...file.ops
            .filter((op) => op.status === "MISS" || op.status === "NOOP")
            .map((op) => `${file.file}: ${op.desc}: ${op.reason ?? ""}`),
        ...file.postConditionFailures.map((failure) => `${file.file}: ${failure}`),
    ]);

if (flag("--api")) {
    printApi({ dir: path.dirname(fileURLToPath(import.meta.url)), query: value("--api") });
    process.exit(0);
}
if (flag("--history")) {
    printHistory(Number(value("--history") ?? 20) || 20);
    process.exit(0);
}
if (flag("--stats")) {
    printStats(Number(value("--stats") ?? 7) || 7);
    process.exit(0);
}
if (flag("--prune")) {
    const report = pruneScratch({ scope: flag("--all-sessions") ? "all-sessions" : "session" });
    console.log(
        `pruned ${report.removed} stale scratch dir(s), ${Math.round(report.bytes / 1024)} KB, older than 12 h, under ${report.roots.join(" and ")} (${report.scanned} scanned)`
    );
    appendJournal({
        ...entry,
        kind: "prune",
        outcome: "prune",
        prune: { removed: report.removed, bytes: report.bytes },
    });
    process.exit(0);
}

const rollbackDir = value("--rollback");
if (rollbackDir !== undefined) {
    entry.kind = "rollback";
    entry.backupDir = rollbackDir;
    entry.flags = [...flags];
    journalThisRun = true;
    try {
        const report = rollback({ backupDir: rollbackDir, force: flag("--force") });
        entry.outcome = "rollback";
        entry.rollback = {
            restored: report.restored.length,
            drifted: report.drifted.length,
            failed: report.failed.length,
        };
        process.exit(report.drifted.length > 0 || report.failed.length > 0 ? 1 : 0);
    } catch (err) {
        entry.message = err instanceof Error ? err.message : String(err);
        console.error(`ROLLBACK ERROR: ${entry.message}`);
        process.exit(2);
    }
}

// The folder every relative path of a run or a search resolves against.
const cwd = value("--cwd") ?? process.cwd();

/** `/source/flags` is a RegExp; anything else is a literal (an identifier-shaped one matches on word bounds). */
const findPattern = (raw: string): string | RegExp => {
    const match = /^\/(.+)\/([dgimsuvy]*)$/s.exec(raw);
    return match === null ? raw : new RegExp(match[1], match[2]);
};

const listValue = (name: string): string[] | undefined =>
    value(name)
        ?.split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

const printRecon = (report: ReconReport): void => {
    console.log(
        `${report.pattern}: ${report.total} match(es) in ${report.files.length} file(s) under ${report.roots.join(", ")}`
    );
    for (const row of report.files) {
        console.log(`  ${row.file}  ${row.count}${row.declares ? "  declares it" : ""}`);
        for (const line of row.lines ?? []) {
            console.log(`    ${line}`);
        }
    }

    if (report.linesLeftOut !== undefined) {
        console.log(`  ${report.linesLeftOut} lines are not shown: narrow --roots to see them`);
    }
};

/** --find: read-only, so it is not journaled and never prunes. */
const findDoor = async (raw: string, jsonInput = false): Promise<never> => {
    let input: ReturnType<typeof reconParamsFromJson>;
    try {
        if (jsonInput) {
            const text = raw === "-" ? await Bun.stdin.text() : fs.readFileSync(path.resolve(cwd, raw), "utf8");
            const query: unknown = JSON.parse(text);
            if (isObject(query) && (query.symbol !== undefined || query.heading !== undefined)) {
                const places = placesFromJson(query).map(({ file, ...place }) => {
                    const abs = path.resolve(cwd, file);
                    return { file, ...showPlace(fs.readFileSync(abs, "utf8"), place, abs) };
                });
                const list = Array.isArray(query.symbol) || Array.isArray(query.heading);
                if (!jsonMode) {
                    for (const place of places) {
                        console.log(`${place.file}:${place.lines}  ${place.name} (${place.part})  was: "${place.was}"`);
                        console.log(place.text);
                    }
                }

                return finish(0, { v: 1, ...(list ? { places } : places[0]) });
            }

            input = reconParamsFromJson(query);
        } else {
            input = { pattern: findPattern(raw), roots: listValue("--roots"), exts: listValue("--ext") };
        }
    } catch (err) {
        return refuse(`--find: ${errorText(err)}. Nothing was done.`);
    }

    let report: ReconReport;
    try {
        report = recon({ ...input, roots: input.roots ?? ["."], cwd });
    } catch (err) {
        console.error(`FIND ERROR: ${errorText(err)}`);
        return finish(err instanceof FableReplaceError ? err.code : 1, reportToJson({ error: err, dryRun: false }));
    }

    if (!jsonMode) {
        printRecon(report);
    }

    return finish(0, report);
};

/** A file argument or stdin ("-") of a JSON door that is no run. */
const readDoorJson = async (source: string): Promise<unknown> =>
    JSON.parse(source === "-" ? await Bun.stdin.text() : fs.readFileSync(path.resolve(cwd, source), "utf8"));

/** Prints the answer of a door that is no run: as JSON, or as the lines a person reads. */
const answerWith = async (code: 0 | 1 | 2 | 3, answer: object): Promise<never> => {
    // exitCode is this process's status in every answer; a command's own status has its own name.
    const full = { ...answer, exitCode: code };
    console.log(JSON.stringify(full, null, 2));
    return finish(code, full);
};

/** What a dead temporary run left changed goes back first, so no door reads or edits content that nobody meant. */
const restoreDeadRuns = (): string[] => {
    const { restored, blocked } = restorePending();
    const warnings = [
        ...(restored.length > 0
            ? [`put back ${restored.length} file(s) that a dead temporary run left changed: ${restored.join(", ")}`]
            : []),
        ...blocked.map(({ file, reason }) => `a dead temporary run left ${file} changed, and it stays so: ${reason}`),
    ];
    for (const warning of warnings) {
        console.error(`WARNING: ${warning}`);
    }

    return warnings;
};

/** The backup folder of an id that an answer gave as `undo`, or null when no journaled run has it. */
const backupOf = (id: string): string | null =>
    readJournal()
        .reverse()
        .find((one) => one.kind === "run" && one.backupDir !== undefined && path.basename(one.backupDir) === id)
        ?.backupDir ?? null;

const undoDoor = async (id: string): Promise<never> => {
    const backupDir = path.isAbsolute(id) ? id : backupOf(id);
    if (backupDir === null) {
        return refuse(`--undo: no run in the journal has the undo id "${id}". Nothing was done.`);
    }

    entry.kind = "rollback";
    entry.backupDir = backupDir;
    entry.flags = [...flags, "--undo"];
    journalThisRun = true;
    const warnings = restoreDeadRuns();
    try {
        const { restored, drifted, failed } = rollback({ backupDir, force: flag("--force") });
        entry.outcome = "rollback";
        entry.rollback = { restored: restored.length, drifted: drifted.length, failed: failed.length };
        const ok = drifted.length === 0 && failed.length === 0;
        return finish(ok ? 0 : 1, {
            v: 1,
            ok,
            exitCode: ok ? 0 : 1,
            restored,
            ...(drifted.length > 0 ? { changedSince: drifted } : {}),
            ...(failed.length > 0 ? { failed } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
        });
    } catch (err) {
        entry.message = errorText(err);
        return refuse(`--undo: ${entry.message}`);
    }
};

const conflictsDoor = async (): Promise<never> => {
    try {
        const only = value("--only")
            ?.split(",")
            .map((id) => id.trim());
        return await answerWith(0, { v: 1, ok: true, ...listConflicts({ cwd, only }) });
    } catch (err) {
        return refuse(`--conflicts: ${errorText(err)}`);
    }
};

const isTexts = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length > 0 && value.every((one) => typeof one === "string" && one !== "");

const proveDoor = async (source: string): Promise<never> => {
    try {
        const input = await readDoorJson(source);
        const { test, without, against, ...unknown } = (input ?? {}) as Record<string, unknown>;
        const extra = Object.keys(unknown);
        if (
            typeof test !== "string" ||
            !isTexts(without) ||
            (against !== undefined && typeof against !== "string") ||
            extra.length > 0
        ) {
            return refuse(
                `--prove takes {"test": "<command>", "without": ["<file>"], "against": "<revision>"}${extra.length > 0 ? `, and does not know ${extra.join(", ")}` : ""}. Nothing was done.`
            );
        }

        const result = await prove({ cwd, test, without, against, deadline });
        return await answerWith(result.proven ? 0 : 1, { v: 1, ok: result.proven, ...result });
    } catch (err) {
        return refuse(`--prove: ${errorText(err)}`);
    }
};

type RunDoor = "spec" | "edits" | "rename-module" | "resolve";

// The input is saved beside the backup under this name, with the originals it edited.
const SAVED_INPUT: Record<RunDoor, string> = {
    spec: "spec.frspec",
    edits: "edits.json",
    "rename-module": "rename-module.json",
    resolve: "resolve.json",
};

const parseJsonInput = (text: string, door: RunDoor): unknown => {
    try {
        return JSON.parse(text);
    } catch (err) {
        throw new FableReplaceError(`--${door}: the input is not JSON (${errorText(err)})`, 2);
    }
};

/**
 * One argv word as a shell reads it back: bare when it is safe, else single-quoted. A leading `=` is quoted too: zsh
 * turns `=cat` into the path of `cat`. The plugin runs without the repo, so this mirrors `shellWord` of
 * src/utils/shell/quote.ts instead of importing it.
 */
const shellWord = (word: string): string =>
    /^(?!=)[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/**
 * A run that wrote nothing hands its input back for the next call: input from stdin is saved 1:1 in the session
 * scratch folder, input from a file is that file. The agent changes only the failed op there and runs `next`, so a
 * MISS never costs the whole batch typed again. Text mode prints the step as a NEXT line.
 */
const withRetry = (
    report: RunReportJson,
    input: { door: RunDoor; bytes: Uint8Array; runCwd: string; inputPath: string | undefined }
): RunReportJson => {
    let file: string;
    if (input.inputPath !== undefined) {
        file = path.resolve(input.inputPath);
    } else {
        try {
            file = path.join(scratchDir("retry", { cwd: input.runCwd }), SAVED_INPUT[input.door]);
            fs.writeFileSync(file, input.bytes);
        } catch (err) {
            const warning = `could not save the input for the next call: ${errorText(err)}`;
            console.error(warning);
            return { ...report, warnings: [...(report.warnings ?? []), warning] };
        }
    }

    const rest: string[] = [];
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === `--${input.door}` || argv[i] === "--fix") {
            i += 1;
            continue;
        }

        rest.push(argv[i]);
    }

    const command = ["bun", fileURLToPath(import.meta.url), `--${input.door}`, file, ...rest].map(shellWord).join(" ");
    const next =
        input.door === "edits"
            ? `Send only the keys that change, as JSON by place ({"[0].ops[1]":{"find":"…"}}), to: ${command} --fix -. Do not send the whole batch again.`
            : `Change only the failed op in ${file}, then run: ${command}. Do not send the whole batch again.`;
    if (!jsonMode) {
        console.error(`NEXT: ${next}`);
    }

    return { ...report, retry: { file, door: input.door, next } };
};

interface Answers {
    resolve: Record<string, ConflictChoice>;
    /** Edits of lines outside the blocks, applied after the answers. */
    edits: FileEdit[];
}

/** `{ "<id>": <choice> }`, or `{ resolve: { … }, edits: [ … ] }` as a tool call writes it. */
const answersFrom = (value: unknown): Answers => {
    const isObject = (one: unknown): one is Record<string, unknown> =>
        typeof one === "object" && one !== null && !Array.isArray(one);
    const wrapped = isObject(value) && "resolve" in value;
    const { resolve, edits, ...rest } = wrapped ? value : { resolve: value };
    if (!isObject(resolve) || Object.keys(resolve).length === 0) {
        throw new FableReplaceError('--resolve takes {"<conflict id>": <choice>}; --conflicts lists the ids', 2);
    }

    if (Object.keys(rest).length > 0) {
        throw new FableReplaceError(
            `--resolve does not know ${Object.keys(rest).join(", ")} beside resolve and edits`,
            2
        );
    }

    // resolveConflicts refuses an unknown id and an unknown choice by name.
    return {
        resolve: resolve as Record<string, ConflictChoice>,
        edits: edits === undefined ? [] : editsFromJson(edits),
    };
};

/** `--edits <the saved input> --fix <file|->`: that input with the named parts changed, as the bytes of a new one. */
const amended = ({ door, savedPath, fix }: { door: RunDoor; savedPath: string | undefined; fix: string }): Buffer => {
    if (door !== "edits" || savedPath === undefined) {
        throw new FableReplaceError("--fix changes a saved input, so it needs --edits <the file that retry names>", 2);
    }

    const [saved, change] = [savedPath, fix].map((source): unknown => {
        try {
            return JSON.parse(readInput(source).toString("utf8"));
        } catch (err) {
            throw new FableReplaceError(`--fix: cannot read ${source}: ${errorText(err)}`, 2);
        }
    });
    return Buffer.from(JSON.stringify(amend(editsOfCall(saved), change), null, 1));
};
/** A spec, FileEdit[] JSON, rename-module JSON or the answers to conflicts, run through run(); in --json mode the report is the answer. */
const runDoor = async (): Promise<void> => {
    const door = (["edits", "rename-module", "resolve"] as const).find((name) => values.has(`--${name}`)) ?? "spec";
    const source = value(`--${door}`);
    // "-" is stdin for the JSON doors; a spec reads stdin when no --spec file is given.
    const fix = value("--fix");
    const savedPath = source === undefined || (door !== "spec" && source === "-") ? undefined : source;
    // An amended input is a new one: a second failure saves it, and the first file stays as it was.
    const inputPath = fix === undefined ? savedPath : undefined;
    const dryRun = flag("--dry");
    // A spec warns while it is parsed, before run(), so the report takes its warnings from here.
    const specWarnings: string[] = dryRun ? [] : restoreDeadRuns();
    const refusal = (message: string): RunReportJson =>
        reportToJson({ error: new FableReplaceError(message, 2), dryRun, warnings: specWarnings });

    // Journal from here on: input that cannot be read, or an empty one, is a failed run too,
    // and used to leave no trace in --history.
    entry.flags = [...flags, ...values.keys()];
    journalThisRun = true;
    // The bytes as read, so a saved retry input is 1:1 even when it is not valid UTF-8.
    let raw: Buffer;
    let text: string;
    try {
        raw = fix === undefined ? readInput(inputPath) : amended({ door, savedPath, fix });
        text = raw.toString("utf8");
    } catch (err) {
        entry.outcome = "spec-error";
        entry.message =
            err instanceof FableReplaceError ? err.message : `cannot read ${inputPath ?? "stdin"}: ${errorText(err)}`;
        console.error(`SPEC ERROR: ${entry.message}`);
        return finish(2, refusal(entry.message));
    }

    if (text.trim().length === 0) {
        entry.outcome = "spec-error";
        if (door === "spec") {
            entry.message = "no spec on stdin and no --spec file";
            console.error(
                "no spec on stdin and no --spec file. Run with --help for the format. If you wrote a heredoc, it did not reach this process: the delimiter line must close it and no body line may equal the delimiter. Or write the spec to a file and pass --spec <file>."
            );
        } else {
            entry.message = `no JSON from --${door} ${inputPath ?? "- (stdin)"}`;
            console.error(
                `${entry.message}. Pipe it in (printf '%s' "$json" | bun cli.ts --${door} -) or pass a file.`
            );
        }

        return finish(2, refusal(entry.message));
    }

    entry.spec = {
        files: 0,
        ops: 0,
        chars: text.length,
        hash: createHash("sha256").update(text).digest("hex").slice(0, 12),
    };

    // A rename-module JSON may name its own cwd, read against --cwd; the run and its backups use it.
    let runCwd = cwd;
    const warnEarly = (message: string): void => {
        specWarnings.push(message);
        console.error(`WARNING: ${message}`);
    };
    let edits: FileEdit[];
    let conflicts: RunReportJson["conflicts"];
    try {
        if (door === "edits") {
            // Two flat items of one file are two steps of one edit. A move reads its files here.
            edits = editsOfRequest(requestFromJson(editsOfCall(parseJsonInput(text, door))), {
                cwd,
                onWarning: warnEarly,
            });
        } else if (door === "resolve") {
            const answers = answersFrom(parseJsonInput(text, door));
            const { edits: resolved, ...rest } = resolveConflicts({ cwd, resolve: answers.resolve });
            edits = mergeFileEdits([...resolved, ...answers.edits], { cwd });
            conflicts = rest;
        } else if (door === "rename-module") {
            const params = renameModuleParamsFromJson(parseJsonInput(text, door));
            runCwd = path.resolve(cwd, params.cwd ?? ".");
            edits = renameModuleSymbol({ ...params, cwd: runCwd });
        } else {
            // A move marker reads its files while the spec is parsed.
            edits = parseSpec({
                text,
                cwd,
                onWarning: warnEarly,
            });
        }
    } catch (err) {
        entry.outcome = "spec-error";
        entry.specError = errorText(err);
        console.error(`SPEC ERROR: ${entry.specError}`);
        return finish(2, withRetry(refusal(entry.specError), { door, bytes: raw, runCwd, inputPath }));
    }

    const opCount = edits.reduce((sum, e) => sum + (e.ops?.length ?? 0), 0);
    entry.spec.files = edits.length;
    entry.spec.ops = opCount;
    const creates = edits.filter((e) => e.createWith !== undefined).length;
    console.log(
        `${door}: ${edits.length} file(s), ${opCount} op(s)${creates > 0 ? `, ${creates} create` : ""}${dryRun ? " — DRY RUN" : ""}`
    );

    // The run backs up into this folder only when it writes; a run that writes nothing leaves it empty, and the
    // folder goes again, so no empty backup reads as one to roll back to.
    let backupDir: string | undefined;
    let report: RunReport;
    const temporarily = value("--temporarily");
    try {
        if (temporarily !== undefined) {
            const result = await runTemporarily({
                cwd: runCwd,
                edits,
                run: temporarily,
                expect: expectValue === "fail" ? "fail" : "pass",
                deadline,
            });
            entry.outcome = "temporary";
            const { restored, blocked, exitCode: commandExit, ...rest } = result;
            return await answerWith(blocked.length > 0 ? 3 : result.ok ? 0 : 1, {
                v: 1,
                ...rest,
                commandExit,
                restored: restored.length,
                ...(blocked.length > 0 ? { blocked } : {}),
                ...(specWarnings.length > 0 ? { warnings: specWarnings } : {}),
            });
        }

        backupDir = flag("--no-backup") || dryRun ? undefined : scratchDir("cli", { cwd: runCwd });
        report = await run({
            edits,
            cwd: runCwd,
            dryRun,
            showDiff: flag("--diff"),
            // --quiet alone keeps a dry run short: a stat line per file instead of every diff.
            diff: diffLevel ?? (flag("--quiet") && !flag("--diff") ? "stat" : undefined),
            verbose: !flag("--quiet"),
            partial: flag("--partial"),
            check: checkLevel,
            deadline,
            backupDir,
            verifyCommand: value("--verify"),
            verifyControl,
            throwOnFailure: true,
            onWritten: ({ written, backupDir }) => {
                if (backupDir !== undefined) {
                    // The ephemeral place for the input: collected with the originals it edited.
                    try {
                        fs.writeFileSync(path.join(backupDir, SAVED_INPUT[door]), text);
                    } catch (err) {
                        // --json prints no console line, so the report has to carry it.
                        const warning = `could not save the input beside the backup: ${String(err)}`;
                        specWarnings.push(warning);
                        console.error(warning);
                    }
                }

                if (value("--verify") !== undefined) {
                    // A check the Bash tool kills mid-run never reaches the exit hook; this line proves
                    // the sweep landed before it started.
                    appendJournal({
                        ...entry,
                        outcome: "written",
                        written: written.length,
                        backupDir,
                        durationMs: Date.now() - startedAt,
                        resultChars: printedChars,
                    });
                }
            },
        });
    } catch (err) {
        removeEmptyDir(backupDir);
        if (err instanceof FableReplaceError) {
            const failed = err.report;
            entry.written = failed?.written.length;
            entry.backupDir = failed?.backupDir;
            entry.missCount = failed?.missCount;
            entry.reasons = missReasons(failed);
            entry.verify = journalVerify(failed?.verify);
            entry.message = err.message;
            if (err.code === 2) {
                entry.outcome = "pre-flight";
            } else if (err.code === 3) {
                const verifyStatus = failed?.verify?.status;
                entry.outcome = failed?.checks?.failed
                    ? "check-failed"
                    : verifyStatus === "unknown"
                      ? "verify-unknown"
                      : verifyStatus === "fail"
                        ? "verify-failed"
                        : err.message.includes("backup manifest not updated")
                          ? "written"
                          : "stale-prose";
            } else if (dryRun) {
                entry.outcome = "dry-miss";
            } else if (err.message.startsWith("fable-replace: write failed")) {
                entry.outcome = "write-failed";
            } else if (flag("--partial") && (failed?.written.length ?? 0) > 0) {
                entry.outcome = "partial";
            } else {
                entry.outcome = "miss";
            }

            const answer = { ...reportToJson({ error: err, dryRun, warnings: specWarnings }), conflicts };
            // Only a report proves what landed: a write failure throws without one, after files may have changed.
            const wroteNothing = failed !== undefined && failed.written.length === 0 && err.code !== 3;
            return finish(err.code, wroteNothing ? withRetry(answer, { door, bytes: raw, runCwd, inputPath }) : answer);
        }

        entry.message = errorText(err);
        console.error(`ERROR: ${entry.message}`);
        return finish(1, reportToJson({ error: err, dryRun, warnings: specWarnings }));
    }

    removeEmptyDir(backupDir);
    entry.outcome = dryRun ? "dry-ok" : "ok";
    entry.written = report.written.length;
    entry.backupDir = report.backupDir;
    entry.verify = journalVerify(report.verify);
    if (jsonMode) {
        await writeJson({ ...reportToJson({ report, dryRun, warnings: specWarnings }), conflicts });
        return;
    }

    for (const { id, side, lines } of conflicts?.lost ?? []) {
        console.log(`LOST ${id} (${side}):\n${lines.join("\n")}`);
    }

    for (const { id, lines } of conflicts?.joined ?? []) {
        console.log(`JOINED ${id}, written once more between the two sides:\n${lines.join("\n")}`);
    }
};

const findJson = value("--find-json");
if (findJson !== undefined) {
    await findDoor(findJson, true);
}

const findValue = value("--find");
if (findValue !== undefined) {
    await findDoor(findValue);
}

const undoId = value("--undo");
if (undoId !== undefined) {
    await undoDoor(undoId);
}

if (flag("--conflicts")) {
    await conflictsDoor();
}

const proveSource = value("--prove");
if (proveSource !== undefined) {
    await proveDoor(proveSource);
}

await runDoor();
