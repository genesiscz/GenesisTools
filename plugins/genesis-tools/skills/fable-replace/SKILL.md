---
name: fable-replace
description: >-
  Verified, transactional find/replace for code and docs. Use INSTEAD of sed, perl, python s.replace() or repeated Edit calls whenever a change spans more than one file or more than one spot: a rename across 50 files, a comment sweep, several dependent edits in one file that must all land or none, an insert under a line, a new file. One isolated edit in one file you have just read is the Edit tool's job, not this one's. Every op is checked (a needle must match exactly as declared), the batch is all-or-nothing with a backup, and a MISS tells you which line to re-read. Triggers on "replace", "rename everywhere", "sweep", "batch edit", "mass replace", "insert after", "fable replace", and on any multi-location edit you were about to do with a shell one-liner; the single-edit Edit rule above wins for one spot in one file.
---

# fable-replace — verified editing, from a heredoc or a script

## The one rule

**Never edit text with `sed`, `perl -pi`, `python -c "s.replace(...)"` or a Bash heredoc that
rewrites a whole file.** They do not verify: a needle that does not match is a silent no-op,
a needle that matches twice edits both, and nothing tells you. Use the CLI below. It is one
call, needs no code, and refuses to write anything unless every op matched exactly as declared.

The Edit tool is fine for ONE edit in ONE file you have just read. From two edits up, the CLI
is fewer calls and the only option that verifies.

## Claude Code with the REPL tool, Codex with code mode: use the code-mode doors first

When your harness gives you a script tool (Claude Code's `REPL`, Codex code mode), do every
fable-replace call from a script, in this order, and never write a heredoc spec:

1. `genesis_replace` / `genesis_replace_find` on the genesis-tools MCP server, when
   `searchTools("genesis_replace")` finds them (the server needs capability `replace`).
2. Else the CLI with `--json` and the edits on stdin (`--edits -`).

Both are in "Code mode: JSON in, JSON out" below. The edits stay a variable, the report comes back
as one JSON object, and a MISS is a field you branch on in the same script, not a line you read in
the next turn.

**Keep the batch in a variable, never inline in the call.** Build `edits` (or `spec`) once, dry-run it,
and when an op misses, change only that op in the variable (`edits[1].ops[0].find = …` after reading
the lines its report names) and run the same variable again. The REPL keeps the variable between
calls, so a second call fixes one needle instead of retyping a batch of twenty. Apply revalidates
the same edits against the current files, so another writer's changes can produce a different diff.
A whole-file rewrite uses `expectSha256` to pin the bytes reviewed in the dry run:

```js
const replace = tools["mcp__genesis-tools__genesis_replace"];
async function run(edits, options = {}) {
    try {
        return JSON.parse(await replace({ cwd: repo, edits, ...options }));
    } catch (error) {
        if (!error.detail) {
            throw error;
        }
        return error.detail;
    }
}
const edits = [/* every FileEdit of the change */];
let report = await run(edits, { dryRun: true });
if (!Array.isArray(report.files)) {
    throw new Error(report.error ?? "No file report was returned");
}
for (const op of report.files.flatMap((f) => f.ops.filter((o) => o.status !== "OK" && o.status !== "SKIP").map((o) => ({ file: f.file, ...o })))) {
    log(op.file, op.status, op.reason, op.lines);           // read those lines, then fix the op in `edits`
}
// next call: edits[i].ops[j].find = <the exact current text>; report = await run(edits, { dryRun: true }); then run(edits) for real
```

A NOOP op (find equals replace) is refused the same way: delete it from the variable. The heredoc form further down is for a harness that has only a shell. When a
session lists neither tool although its harness has a script tool, post a `handoff_post`
(project GenesisTools) that names the harness and its MCP capability list.

## Code mode: JSON in, JSON out

In a REPL or a tool call, send the edits as data and read one JSON report. Do not build a
heredoc, and do not parse the printed lines.

1. **The MCP tool, when your session lists it** (`searchTools("genesis_replace")`; the
   genesis-tools server with capability `replace`). In a REPL the call form is
   `await tools["mcp__genesis-tools__genesis_replace"](input)`; the short name `genesis_replace`
   does not resolve. It takes `cwd` (absolute) and exactly one of `edits` (FileEdit objects),
   `spec` (FRSPEC text) or `renameModule` (`{file, symbol, to, roots}`), plus `dryRun`, `diff`,
   `verify` and `verifyControl: "ts"`. A landed run arrives as the report in a JSON string, so
   `JSON.parse` it. A failure (exit 1, 2 or 3, or a refused call) throws, and `e.detail` is the
   report, parsed, with a `summary` sentence that names the rollback command after exit 3. A call
   refused before the run is `{v, ok: false, exitCode: 2, error, summary}`.

   ```js
   const replace = tools["mcp__genesis-tools__genesis_replace"];
   let report;
   try {
       report = JSON.parse(await replace({ cwd: repo, edits, dryRun: true }));
   } catch (e) {
       report = e.detail; // ok false, exitCode, files[].ops[].reason, written, backupDir, summary
   }
   ```

   `genesis_replace_find` (`tools["mcp__genesis-tools__genesis_replace_find"]`) takes `cwd`,
   `pattern`, `regex`, `flags`, `roots` and `exts`, and answers `{total, files: [{file, count,
   declares}]}`. `count` and `total` count occurrences, not lines. It writes nothing.
2. **The CLI with `--json`.** One door per call: `--edits <file|->` (FileEdit[] JSON),
   `--spec <file>`, `--rename-module <file|->` (the same object as `renameModule`) or
   `--find <literal|/regex/flags>` or `--find-json <file|->` (the object `genesis_replace_find`
   takes: `{pattern, regex, flags, roots, exts}`, so roots, extensions and text with slashes stay
   data). The process prints one JSON object on one line and nothing
   else, on stdout or stderr (a crash stack is the only exception), so the REPL's `$`, which
   merges the two streams, parses it with `.json()`:

   ```js
   const cli = "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/cli.ts";
   const edits = [{ file: "src/a.ts", ops: [{ find: "oldName", replace: "newName", count: "all" }] }];
   const report = await $`printf '%s' ${JSON.stringify(edits)} | bun ${cli} --edits - --json --dry --cwd ${repo}`.nothrow().json();
   ```

   A regex field is `{ source, flags }`. An unknown key is refused (exit 2) and named by its
   path. A refusal is a report too: `ok: false`, `exitCode`, `error`.

- **The report** of both doors: `ok`, `exitCode` (0 landed, 1 a MISS (with `--partial`, some files may already be written), 2
  refused, 3 written but the verify failed), `written`, `backupDir`, `verify`, `warnings` (only when a
  run warned), and `files`. `written` holds plain paths: after a rename it names the new path, and the file's
  `renamedTo` carries the pair. `backupDir` is there only when the run backed a file up: a run
  that writes nothing has none and leaves no empty folder behind. After exit 1 with `--partial`, inspect
  `written` and `backupDir` before retrying.
- **Each file** has `file`, `renamedTo` (the new path of a renamed file, relative like `file`),
  `action`, `sha256Before` (the hash of the content the run read), `diffStat`, `diff` and `ops`.
  A file that a pre-flight check refused (exit 2, for example a rewrite without `expectSha256` on
  a real run) is `{ file, action: "refused", reason }` with no ops.
- **Each op** in the v1 JSON report has `status` (OK, MISS or SKIP), `found`, `expected` (the declared count: a
  number, or `"all"`), `lines` (the 1-based line of each occurrence it found), `reason`, and on a
  rewrite MISS `currentSha256`. An internal NOOP (find equals replace) is a wire MISS with reason
  `find === replace (no-op edit)` and contributes to `missCount`. Human output still names it NOOP.
  `expected` and `lines` are there on OK and MISS alike, so a count
  mismatch reads as data: `found: 3, expected: 1, lines: [1, 1, 4]`. An insert or a block reports
  the line of its anchor; append and rewrite have no needle, so their `lines` is empty.
- **Diff levels** (`--diff <level>`, or `diff` on a FileEdit and on the MCP call): in the printed
  output `none` gives each file's header line, `stat` adds `+N -M`, and `full` adds the diff. In
  the report every changed file carries `diffStat`, and `full` adds its `diff` text. Unset on the
  CLI: `full` on a dry run, `none` on a real run; `--quiet` alone gives `stat`, and a bare `--diff`
  gives `full` on a real run. Unset on the MCP tool: `stat`, on a dry run and a real run alike. A
  FileEdit's own `diff` wins, and a module rename asks `full` for each file.
- **Rewrite a whole file** with `{ kind: "rewrite", content, expectSha256 }`, the only op of its
  file. In code mode, dry-run it without `expectSha256` first: that report's `sha256Before` for
  the file is the hash, so send it as `expectSha256` on the real run. A real run without the hash
  is refused (exit 2). In a shell, `shasum -a 256 <file>` gives the same hash. When the file
  changed since, the op is a MISS, and its `currentSha256` is the hash now.
- **`absentInChange: ["oldName("]`** on a FileEdit: the text must not be in a line the ops added
  or changed. Untouched lines may keep it.
- **`--verify-control ts`** beside `--verify "tsc-rs --noEmit -p tsconfig.json"` (on the MCP tool
  `verifyControl: "ts"` beside `verify`) puts a probe with one type error beside the first
  written file. The report's `verify.control` says what happened: `caught` (the verify reported
  the probe, so its pass or fail counts) or `missed` (it did not, so the real verify never ran and
  the run ends `unknown`, exit 3). No `control` key means no control was asked, or the probe run
  could not be measured, and then `verify.status` is `unknown`.
- **Backups** go to the session's scratch folder: `/tmp/cc/<project>/<session>/fable-replace/`
  in a Claude session, `/tmp/codex/…` in Codex. `tools rm` clears it with the session.

## How big one batch is, and what to do after a MISS

- **There is no maximum.** One batch is one logical change: a rename with its call sites, the
  edits of one feature in three files. In the journal (6,301 runs, 2026-11-05 to 2026-12-02) the
  share of runs with a MISS rises with the op count (1.9% at 1 op, 4.6% at 4 to 7, 7.2% at 8 to
  15, 8.5% at 16 to 31), while the cost per op still falls. So a large batch is fine when a MISS
  is cheap to fix.
- **Code mode: keep the batch in a variable.** `const edits = [...]`, dry-run it, change only the
  failed op (`edits[i].ops[j].find = …`), and send the same variable again. A MISS then costs one
  corrected op, so the batch can be as large as the change.
- **A shell without code mode: write the spec to a file first** (the Write tool, or `cat > file`),
  then run `cli.ts --spec <file>`. On a MISS, edit only the failed op in that file and run the
  same command. A heredoc spec over about 15 ops is the one case to split by file group, because
  a MISS there makes you send the whole heredoc again.
- **A failed run keeps its input for you.** When a run that read stdin writes nothing (a MISS, a
  refusal, a spec error), the CLI saves that input 1:1 in the session scratch folder. The JSON
  report names it in `retry` (`file`, `door`, `next`), and text mode prints a `NEXT:` line with the
  command. Change only the failed op in that file and run that command. The MCP tool takes the
  same file as `editsFile` or `specFile`, and its failure summary names that call, so a direct MCP
  call never retypes the batch either. Input that came from a file is not copied: `retry` names
  that file.

## Quick path: the CLI (use this 90% of the time)

```bash
bun "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/cli.ts" <<'FRSPEC'
@@ src/foo/widget.ts
<<<
const gate = getLinkGate(link);
===
const gate = getActionDisabledState(link);
>>>
<<< after
import React from "react";
===
import { thing } from "pkg";
>>>
@@ src/foo/new-file.ts
<<< create
export const fresh = 1;
>>>
FRSPEC
```

The harness substitutes `${CLAUDE_PLUGIN_ROOT}` at load time; if you see the placeholder
unsubstituted, build the path from the "Base directory for this skill" line printed when this
skill loaded. Keep the quotes: an install path can contain spaces.

- `@@ path` starts a file section (relative to cwd, or absolute).
- `<<<` … `===` … `>>>` is one op: the exact current text, then the replacement. Bodies are
  raw lines; there is NO escaping, which is why a quoted heredoc is the right carrier. Only a
  line that is exactly `===` or `>>>` is special inside a block.
- ⚠️ Pick a heredoc delimiter that cannot appear in the bodies (`FRSPEC`, not `EOF`): a body
  line equal to the delimiter ends the heredoc early and zsh rejects the whole command.
  A whole-file `create` body is the usual victim: a file that contains a line `EOF` cuts the
  heredoc there and the parser reports `block never closed with >>>` with the last lines it
  read. For big bodies write the spec with the Write tool and pass `--spec <file>`.
- Bodies are literal, line for line. An empty last line in an `after`/`before`/`append` body
  is a real blank line in the file (the usual "insert this block, then a gap"). A multi-line
  anchor for `after` inserts below the anchor's LAST line; `before` inserts above its FIRST.
- Compose big specs programmatically when the replacement text already exists somewhere:
  `{ echo '@@ f.ts'; echo '<<< after'; echo 'anchor'; echo '==='; git show ref:f.ts | sed -n '10,40p'; echo '>>>'; } | bun cli.ts`
  keeps placement and verification in the tool while the text comes from the source of truth.
- Default contract: the needle occurs **exactly once**. Twice is a MISS (ambiguous), zero is a
  MISS (stale). Modifiers on the `<<<` line change it:

| marker | meaning |
|---|---|
| `<<<` | literal replace, exactly once |
| `<<< count=all` / `count=3` | every occurrence / exactly three |
| `<<< optional` | SKIP instead of MISS when absent; use for re-runnable specs |
| `<<< label=free text` | name shown in the report (rest of the line, so put it LAST; a modifier written after it is a spec error, and `label="…"` keeps a word like `regex` as text) |
| `<<< regex flags=gi count=2` | body 1 is a JS regex source, body 2 may use `$1`; `count` pins the match count |
| `<<< fuzzy` | whitespace-insensitive literal |
| `<<< after` (anchor `===` lines) | insert whole lines after the line holding the unique anchor |
| `<<< before` (anchor `===` lines) | same, before it |
| `<<< append` (lines) | append at end of file |
| `<<< delete` (lines) | remove these lines, newline included |
| `<<< delete symbol=<name>` / `doc=<name>` (empty body) | remove a declaration with its doc comment and attributes, or only the doc comment above it |
| `<<< block` (from `===` to `===` replacement) | replace the region between two anchors; empty replacement deletes it |
| `<<< create` (content) | create a new file; refuses to overwrite an existing one |
| `<<< rewrite sha256=<hex>` (content) | replace the whole file when its sha256 (`shasum -a 256 <file>`) still matches; the only op of its file |
| `<<< move to=<path> symbol=<name>` | cut that declaration (doc comment included) out of this file and paste it into `<path>`; body empty |
| `<<< move to=<path> lines=<first>-<last>` | same, for a block that is not one declaration |
| `<<< move … at=after` / `at=before` (body is the anchor) | place it against an anchor in the target instead of appending |
| `<<< move … imports=fix` | also carry the imports (TS/JS, Swift, PHP): the target gains what the block uses, the source drops what only the block used, every importer of a moved export is re-pointed |
| `<<< move … imports=fix visibility=widen` | also export (TS) or widen access (Swift) of what must cross the cut |
| `<<< copy to=<path> symbol=<name>` / `lines=<first>-<last>` (empty body) | paste that block into `<path>` and leave this file untouched (a seat's scratch file, a spike, another worktree) |
| `<<< copy … sha256=<hex>` | refuse the batch when the located block no longer hashes to this (8 or more hex characters of the block's sha256; a dry run prints it) |
| `<<< copy … at=replace` (body is the target declaration's name) | swap that declaration of the target, doc comment included, for the block |
| `<<< copy … imports=fix` | the target gains the imports the block uses (TS/JS, Swift, PHP); nothing in the source changes |

Per-file post-conditions go between `@@` and the first op: `expect: text` (must be present
afterwards), `absent: text` (must be gone), `absent-in-change: text` (must not be in a line
the ops added or changed). All repeatable. `# comments` and blank lines are
allowed outside blocks.

`block` is the only op with THREE bodies: the from-anchor, the to-anchor, then what replaces
the whole region. Leave the third body empty to delete it.

```
@@ src/foo/widget.ts
<<< block label=drop the legacy branch
// ── Legacy parity ──
===
// ── end legacy ──
===
>>>
```

The region includes both anchors. ⚠️ An EMPTY third body is one empty line, not nothing, so
the five lines above collapse to a single blank line rather than vanishing. That is usually
what you want between two declarations; when it is not, put the following line in the third
body instead, or use `delete`. `block` is no more markdown-aware than `append` is, so read
the `--dry --diff` output before the real run.

Flags: `--dry` (preview diffs, write nothing), `--diff` (show diffs on a real run too;
`--diff none|stat|full` sets the level, see Code mode),
`--verify "bun run test src/x.test.ts"` (runs after writing, captured and trimmed: a pass shows
its last 5 lines, a fail shows the first 40 and last 60 and saves the whole output as
`verify-output.txt` in the backup dir; a red check NEVER rolls the sweep back, see exit 3 below;
a `|`, a `;` chain or a background `&` outside quotes is refused before anything is written;
⚠️ in a scratch tree `bunx tsgo --noEmit` reports `Cannot find module 'bun:test'` on perfectly
correct code, because the copy has no bun-types or tsconfig: scope tsgo to the non-test files,
or verify with a `bun -e 'import("./x.ts")'` smoke import instead),
`--verify-control ts`, `--cwd <dir>`, `--partial`, `--quiet` (no OK lines, and one `+N -M`
line per file instead of its diff unless `--diff` is given), `--spec <file>` (the spec from a
file instead of stdin: use it whenever a heredoc is refused by a sandbox hook or gets long),
`--json`, `--edits`, `--rename-module` and `--find` (Code mode), `--rollback <backupDir>
[--force]` (undo the sweep whose backup dir a run printed), `--api [query]`, `--help`.

Exit 0: everything landed, or the dry run is clean. Exit 1: at least one MISS (**nothing was
written**, also on `--dry`; a `--partial` run with misses is 1 too). Exit 2: malformed spec,
unknown flag, missing file, `--dry` together with `--verify`. **Exit 3: the sweep IS written**,
and something after the write is unhappy: the verify failed (or could not be measured: a
timeout, a signal), or `leftoversCheck` found stale prose. An unknown or misspelled flag is an
error, so `--dyr` can never turn a preview into a real write.

After `SWEEP WRITTEN, VERIFY FAILED`: the files hold the sweep, so do NOT re-send the spec (it
would MISS: the needles are gone). Read the head and tail it printed, send a SMALL follow-up
spec for the fix, and run the check again. To undo everything instead, run the exact
`--rollback <dir>` line it printed.

Rules that the spec format does not say out loud:

- **`before` and `after` keep the anchor line.** Never repeat it inside the body; the report
  flags a body that starts or ends with the anchor line, because it would appear twice.
- **A body line that must be exactly `===` or `>>>` is written `\===` or `\>>>`.** A bare
  `>>>` closes the block early; a bare `===` starts an extra body (the error names its line).
  For content full of such lines, use the JSON form: a top-level array of FileEdit objects.
- **Ops apply in order, each sees the previous op's output.** Converting call sites AND the
  declaration in one spec: put the declaration edit last, or write a regex that cannot match
  the already converted line, or the syntax check will stop you with a parse error.
- **Regex replacements follow JavaScript rules:** `$1` is a group, `$&` the whole match, `$$`
  a literal dollar. A literal `$` in the replacement body must be `$$`.
- **`fuzzy` forgives whitespace on the FIND side only.** The replacement lands exactly as
  typed, indentation and line endings included.
- **Build spec text with `printf '%s\n'`, never `echo`,** when a shell loop writes it: zsh's
  `echo` turns `\b` into a backspace byte, and the parser now refuses control characters
  with that hint instead of reporting "regex matched nothing" 62 times.
- **`append` is not markdown-aware:** it adds no separating blank line. End the previous
  content with a blank line in the body when the file needs one.

### Reading a MISS

Every MISS says why, and where to look. The hints, in order of what the runner tries:

- *the REPLACEMENT is already in the file* — the needle is gone and the replacement occurs exactly
  as often as the op declares (`count`, default 1), so the edit was applied before. A `count=all`
  op never gets this hint. Re-running is not an error in itself; add `optional` if the spec must
  be re-runnable.
- *matches when ALL whitespace is ignored (first at line N)* — indentation, tabs or a line
  break differ. Re-read line N and paste the exact text, or use `fuzzy`.
  ⚠️ A literal needle is a SUBSTRING match, so this fires only when your needle carries MORE
  whitespace than the file. A needle with LESS leading indentation than the file line still
  matches silently, and the file's own indentation survives, because only the matched span is
  replaced. So "it matched" does not prove you copied the line exactly.
- *matches when case AND whitespace are ignored (line N)* — a letter-case typo in the needle.
- *matches after Unicode normalization (line N)* — the file and the needle spell an accented
  word with different code points (NFC vs NFD). Copy the text from the file, or use `fuzzy`.
- *anchor occurs N× but never at the start of a line* — an indented `after`/`before` anchor
  carries its indentation on purpose; copy the leading whitespace exactly.
  An anchor that does NOT start with whitespace is matched anywhere in the line, mid-line
  included; it must still be unique, and the insert lands on its own line above or below.
- *"from" anchor occurs N× (lines …)* — a `block` needs a unique start; add context.
- *first line found at line N, text diverges at line M: file has "…", needle has "…"* — your
  copy of the file is stale from line M on.
- *expected exactly 1 occurrence(s), found 3 at line(s) 12, 40, 77* — add surrounding
  context, or say `count=3` when all three are meant.
- *no line of the file contains the needle's first line* — wrong file, or the text is gone.

A MISS is not a failure of the tool. It is the tool telling you your model of the file is
wrong, before anything was written. Re-read, fix the op, re-run.

A MISS in a big multi-file spec re-sends the whole spec, because nothing was written. When the
files are independent, `--partial` writes the clean files and the follow-up spec carries only
the missed file's ops; the run still exits 1, so the miss is not lost.

## When you need a script instead

Use the TypeScript API when the CLI cannot express it: recon (find the files first, count the
occurrences), a rename across many files with a pinned count per file, comment sweeps, a
replacer FUNCTION, file delete/rename in the same transaction.

```bash
bun "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/cli.ts" --api     # every function + params + docs
```

Every function with more than two inputs takes ONE object, so `--api` shows every field and
its doc next to the signature (`--api rename` narrows it). Contract of the script API:

- **`run()` throws a `FableReplaceError`** (its `code` is the exit code: 1 misses or a
  partial write; 2 pre-flight; 3 written but the verify failed or stale prose survived, with
  the captured verdict in `err.report.verify`) instead of exiting your process. Catch it if
  you want to continue; an uncaught one still ends the script non-zero. `throwOnFailure: false`
  restores the exit behaviour.
- **A red `verifyCommand` keeps the files written**, exactly like the CLI. A script with no
  model in the loop that wants the old atomic behaviour writes it in three lines:
  `catch (err) { rollback({ backupDir }); throw err; }`. `rollback` is exported.
- **Unknown option keys are a pre-flight error** with a "did you mean" hint: `dry: true` is
  not `dryRun: true`, and used to be a silent real write.
- **`partial: true` still fails when anything missed:** the clean files are written, then the
  error is thrown. `report.ok` is false.
- **The thrown error carries the report:** `err.report` is the same `RunReport` a green run
  returns, so a catch reads `err.report.written` / `.missCount` / `.files` instead of parsing
  the message. A pre-flight refusal (code 2) happens before any file is planned, so there
  `err.report` is undefined.
- **`findFiles` needs `containing`:** it is the content filter, not an option. Omitting it
  throws rather than returning `[]`, which used to read as "no file holds the symbol".
- **`renameSymbolAcross` refuses a file that both imports and declares the symbol** (a local
  wrapper) unless `includeShadowed: true`; `countMatches` prints the same split, and
  `shadowedFiles({ files, name })` returns it.
- **`findFiles` roots may be plain files** (`README.md`, `CLAUDE.md`) as well as directories.
- **`insertAfter` is same-line and verbatim** (add your own space or newline);
  `insertLinesAfter` inserts whole lines under the anchor's line.

The shapes you will use most:

```ts
import { countMatches, findFiles, leftovers, renameSymbolAcross, run, scratchDir } from "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/replace-utils";

const files = findFiles({ roots: ["src"], containing: /\boldName\b/ });
const counts = countMatches({ files, pattern: "oldName" }); // per-file numbers, zero-match and shadowing warnings

await run({
  edits: [
    { file: "src/a.ts", ops: [{ find: "old", replace: "new" }], absentAfter: ["old"] },
    ...renameSymbolAcross({ files: counts, oldName: "oldName", newName: "newName" }), // counts pinned per file
  ],
  backupDir: scratchDir("rename-oldName"),
  verifyCommand: "tsc-rs --noEmit -p tsconfig.json", // optional: the last batch of a change
  leftoversCheck: { names: ["oldName"], dirs: ["."] },
});
```

`scripts/example.ts` is a fuller template. `--dry` on argv previews. The modules, if you need
to read one: `types.ts` (every shape), `edit-one-file.ts` (ops), `comments.ts` (comment and
line sweeps), `rename-symbols.ts`, `recon.ts`, `sweep-many-files.ts` (the runner),
`backup-and-rollback.ts`, `spec.ts` (the CLI format). `replace-utils.ts` re-exports all.

## Recon before a sweep

Ops are literal. Copy the text verbatim from the file, indentation included; a MISS means your
mental model of the file is stale, which is the point. Traps that each cost a wasted round:

- **Match the thing, not the statement shape.** Hunting import specifiers with a pattern
  anchored on `import … from` misses multi-line imports, `export … from` barrels, dynamic
  `import("…")` and type-only positions. Match the quoted specifier itself.
- **One grep shape is never the whole picture.** The same module is imported as
  `"@pkg/format"`, `"@pkg/format.ts"` and `"./format"` in one repo.
- 🛑 **Never pipe recon through `head`/`tail` on its way to a file.** `head` exits early,
  SIGPIPE kills `tee` and `rg`, and the file is truncated. A trial captured 109 of 411 matches
  this way. Redirect to the file first, then read it.
- 🛑 **`--type tsx` is not a ripgrep type.** `rg -l foo --type ts --type tsx` matches nothing
  and exits 0. Use `-g '*.ts' -g '*.tsx'`. Treat any surprisingly empty recon as broken
  instrumentation, not an answer.
- 🛑 **Never count with `rg --heading … | wc -l`.** Heading mode adds a filename line and a
  blank per file. Use `countMatches`, or `rg -o … | wc -l`.
- **`countMatches` prints the `expect:` numbers** and warns about zero-match files (a
  guaranteed MISS) and files that DECLARE a symbol of the same name (renaming those changes an
  unrelated helper). Do not transcribe counts by hand.

## 🛑 Every op OK does not mean the sweep is complete

The report only proves the ops you DECLARED matched. It cannot know about a call site your
recon never found. A 50-file rename once reported zero MISS and was still broken. So:

- **`--verify` / `verifyCommand` is optional, and you decide when to use it.** A batch in the
  middle of a change needs no check: the files are not finished, and a typecheck or a test run
  after each batch costs minutes for a red that the next batch fixes. The useful places are the
  last batch of a change, and a sweep whose call sites your recon may have missed (a rename
  across many files). You can also run the check yourself once after the last batch. When you
  pass one, a red check keeps the sweep written, exits 3 and prints the undo command; fix forward
  with a small follow-up spec. Write the BARE command: a `|`, a `;` chain or a background `&` outside quotes
  is refused in pre-flight (exit 2, nothing written), because both `/bin/sh` and `pipefail` lie
  about a pipeline's exit code, and the CLI trims the output itself. `&&`, `||` and redirects
  are fine; `2>/dev/null` only warns. The escape hatch names the risk in the command:
  `--verify "bash -c 'set -o pipefail; bun run test | tail -3'"`. A pipe inside `$( )` is
  refused too: the check is a quote scanner, not a shell parser. The same rule applies to a
  check you run AFTER the CLI: never `cli.ts … ; bun run test | tail -3` in one Bash call,
  because the `;` and the pipe hide the test's exit code from you as well.
- **A green check does not mean the sweep was RIGHT.** A blanket rename across 71 files
  typechecked while renaming three unrelated local helpers that shared the name. Read the diff
  (`--dry` first, `--diff` on the real run).
- **`expectAfter` / `expect:` and `absentAfter` / `absent:` are plain substring checks**, not
  word-boundary matches. They cannot see structure; a dropped brace passes them. That is what
  the built-in syntax check is for: every edited `.ts/.tsx/.js/.jsx` is parsed after the ops,
  and a file that stopped parsing fails the batch with the line number. `.php` goes through
  `php -l` and `.swift` through `swiftc -parse` when those tools are installed.
- **A rename is not finished when the code is green.** Sweep README, CLAUDE.md, docs and plans
  that name the symbol. `leftoversCheck` (script) fails the run when the old name survives in
  prose while leaving the verified code written; `leftovers({ names, dirs })` is the manual form.

## Moving code between files

🛑 **Never retype a block to move it.** Deleting it here and typing it again there costs the body
twice and turns one transcription slip into a rewrite nobody reviewed. Name the block instead; the
text is cut and pasted byte for byte and is never authored again.

From the CLI, a move is one marker:

```
@@ src/jev/commands/listen.ts
<<< move to=src/jev/lib/cli-output.ts symbol=parseEnum
>>>
```

From a script, `moves` names a block by `symbol`, `lines` or `between`. The CLI marker takes only
`symbol=` and `lines=`: a `between` anchor is free text with spaces, so it cannot be a marker
modifier, and `between=` fails as an unknown modifier.
`at=` takes `before` or `after`, and the body is then the anchor (`at=replace` is for a copy or move that swaps a target declaration; the body is its name). There is no `start`, because
the engine has no prepend op.

```ts
await run({
    moves: [
        // A whole declaration, doc comment included, appended to the target.
        { from: "src/jev/commands/listen.ts", to: "src/jev/lib/listen/dispatch.ts", symbol: "actOnSurface" },
        // A target that does not exist yet is created by its first move; createWith gives it a header.
        {
            from: "src/jev/commands/listen.ts",
            to: "src/jev/lib/listen/target.ts",
            symbol: "resolveListenTarget",
            createWith: 'import { frontmostTarget } from "@app/control/lib/decision/frontmost";\n',
        },
        // Not a single declaration: address it by line range or by the lines that bracket it.
        { from: "a.ts", to: "b.ts", lines: [1, 12] },
        { from: "a.ts", to: "b.ts", between: { start: "// MARK: - Trust", end: "// MARK: - Permissions" } },
        // Land it somewhere other than the end.
        { from: "a.ts", to: "b.ts", symbol: "helper", at: { after: "const PORT = 9222;" } },
    ],
});
```

What it does for you:

- `symbol` takes the **whole declaration plus the doc comment and the attributes or decorators
  directly above it** (`#[Attr]`, `@MainActor`, `@Component(...)`, multi-line ones included), and
  nothing after it. Works on TypeScript, Swift and PHP.
- `at=before` lands above the anchor's own doc comment and attributes, never between them and the
  line they document.
- The block is located by a scanner that **skips braces inside strings, template literals, line
  comments and block comments**. A naive depth count reads the `{` in `"a { b"` as an opening
  brace and swallows the rest of the file; that is the failure that makes an automated move
  untrustworthy, and `move-blocks.test.ts` pins it.
- The cut is **by content, not by line number**. If the file moved between locating and applying,
  the op MISSes and the batch fails instead of cutting whatever now sits at those lines.
- One blank line following the block comes with it, so repeated moves do not leave a widening gap.
- Moves run in the **same transaction** as `edits`: one backup, all-or-nothing, the same post-edit
  syntax check, the same report.

### Copying a block

A `copy` is a move without the cut: the block is pasted byte for byte and the source file is never
touched, so it takes a block out of a scratch file, a spike or another worktree's file without
retyping it. It goes through the same locate, paste, backup and syntax check as a move.

```
@@ /tmp/cc/proj/session/seat1/Parser.scratch.ts
<<< copy to=src/parser.ts symbol=parseHeader sha256=3b4db72634fd
>>>
```

- Dry-run first. The report names each copy as `copy <name> (<from>:<first>-<last>, sha256 <12 hex>)`, and
  the paste op's result (and its `--json` / MCP report entry) carries the same pin as a field:
  `pasted: { mode, from, lines: [first, last], sha256 }`, the full hash. A move's paste carries it too, `mode: "cut"`.
  Put that hash into `sha256=` (or `sha256` in a script `moves` entry with `mode: "copy"`): a line range
  that moved since you read the file then refuses the whole batch (exit 2) and names the block's
  first line, instead of pasting the wrong lines. The hash covers the block's lines joined by a newline,
  without a final newline, so `sed -n 'a,bp' | shasum -a 256` gives another value; take it from the dry run. A script may use `expectStart` (the block must start
  with this text) as a cheaper guard. The guards also work on a plain `move`.
- `at=replace` takes the target declaration's name as the body and swaps it, doc comment included. A
  script writes `at: { replace: { symbol } }` or `{ replace: { between: { start, end } } }`. The target
  must exist.
- `imports=fix` on a copy only adds the target's imports (TS/JS, Swift, PHP). It never edits the source or an
  importer, and `visibility=widen` is refused with a copy.
  - A name the block uses that stays in the source must be exported there, or copied along
    (`<<< copy … symbol=<helper> imports=fix`); the refusal prints that marker. In Swift a `private`
    helper is refused the same way, and a name of another or unknown module is a warning with that marker. A
    parameter or local of the same spelling hides a source name only inside its own scope. A function of the
    target answers for a source one only with the same parameter lists. Across modules the
    warning also names the internal declarations of the source module's other files.
  - The target's own import of a copied name from the source is dropped (TS `import { walk } from "./src"`,
    PHP `use App\Values\Money;`); an import of that name from anywhere else is refused.
  - A Swift copy whose name another file of the target's module already declares (the source among them), or a
    PHP copy inside one namespace, declares the same thing twice: a warning. So is a Swift copy by `lines=` of a
    declaration the target file itself holds (by `symbol=` the batch warns about it already).
  - A PHP name the block uses bare, from the source's own namespace, gets a `use` line when its class is found (in
    the source, or by the target's PSR-4 map). Found nowhere, it is a warning: in the target it means another class.
    A function or constant of the source's namespace that the block names bare gets `use function` or `use const`.
    A PHP constant keeps the case of its name: `use const A\mode;` is not the copied `const MODE`.
  - PHP code that means a source declaration or import of a name the target declares itself is refused, with the
    qualified name to write.
  - A relative import of the source (`./types` beside a scratch file) is re-pointed at the source's
    folder. When that path lands outside the project, the run warns: copy that file too, or point the
    import at the project's own module.
- `at=replace` with `imports=fix` also drops the target imports (TS/JS) and `use` entries (PHP) that only the
  old declaration used. Without `imports=fix` they stay, unused. Swift module imports always stay.
- The `genesis_replace` MCP tool takes the same markers through its `spec` door; there is no separate key.
- The copies of one batch are independent: each reads the source as it was before the batch, so their order
  only sets the order of the blocks they append. A helper the refusal proposes can go before or after.
- A copy reads its source as it is before the batch: an edit of the source earlier in the same spec
  does not reach the copy, and a `sha256=` pins the pre-batch text. Copy in one run, edit in the next.
- The hash covers the bytes as they are: a CRLF file hashes with its `\r` kept. The paste takes the
  target's line endings, so a CRLF block lands as LF in an LF file. The import edits of `imports=fix`
  keep a CRLF file CRLF.
- The run warns when the target already declares the copied symbol (add `at=replace`), or when one
  batch pastes the same block twice into one target.
- A copy never crosses git refs: read that ref's file into a scratch folder first.

It refuses rather than guesses: an unknown symbol, a symbol declared more than once in the file, a
line range outside the file, a marker that never appears, or `from` equal to `to` all fail
pre-flight with the reason. A declaration named by symbol that shares its last line with other code
(`export const a = 1; export const b = 2;`) is refused too, for a move, a copy, a replace and
`delete symbol=`: whole-line edits would take that code along. So is a declaration that starts in the
middle of a line (`b` above), two moves that cut the same line, and a batch that names one file by
two paths (a hard link or a symlink). A block ends at its closing `}` or at its first `;` outside
brackets, so a comment after it on the line is fine. Without a `;` (Swift, TypeScript without
semicolons) a declaration ends with its line, unless the line ends in an operator or the next line
starts with one (`.then(…)`, `+ b`, `as const`): a value goes on after its `}` that way too.

### Splitting a file: `imports=fix`

Without it, a move carries text only: the block arrives without what it used to reach for, the
source keeps imports nothing uses, and every importer of a moved export still points at the old
module. With `imports=fix` (script: `imports: "fix"`) one spec does the whole split:

```
@@ src/api/utils.ts
<<< move to=src/api/utils-complex.ts symbol=defineQuery imports=fix
>>>
<<< move to=src/api/utils-complex.ts lines=109-467 imports=fix
>>>
```

- **The target** gains the imports its new code uses. A relative path is recomputed from the
  target's folder; a package or alias path is kept. A declaration that stays behind and is exported
  is imported back from the source.
- **The source** drops each import binding that only the moved code used: a named one, a default or
  namespace binding (`import D, { a }` keeps `{ a }`), and in PHP a `use function` or `use const`. A
  binding that was already unused stays, so the diff holds only what the move caused. A moved export the remaining
  code still uses is imported from the target.
- **Every importer** in the repository (`git ls-files`) follows its moved names. A statement whose
  every name moved keeps its line and changes only the module path. A mixed statement splits, and
  the new line goes into its import group in alphabetical order by module path. `export * from`
  the source gains `export * from` the target.
- Module paths follow each file's own style: relative, a tsconfig `paths` alias, or a `baseUrl`
  path, read from the nearest `tsconfig.json` (its `extends` chain included).
- An import list wraps when it is wider than the formatter's `lineWidth` (biome or prettier JSON
  config). Without an active formatter, a statement keeps its own layout.
- A target that does not exist is created, so `create` (for a header) plus the moves into the same
  file is one spec, however the two paths are spelled.

**Every refusal and every warning carries its fix**: the spec text to paste (a marker with one
more modifier, a second move, or an ordinary op). Paste it and run again; a warning whose op is in
the spec is no longer printed, so a clean run means every case was handled.

- Refused, with the fix: a block that holds an import statement (fix: the `lines=` range without
  them) or an `export default`; a declaration that must cross the cut but is not exported (fix:
  `visibility=widen`, or move it along); `imports=fix` on some moves out of a file but not all.
- An import whose bindings all leave goes, unless its module runs code when it loads (a top-level
  `register();`, `if (…) {…}`, `module.exports = …`, a decorator, `export default make()`, a top-level
  `await`, a variable whose initializer calls something such as `export const installed =
  registry.set("ready", true);`, or reads a property, which can run a getter, a class with a `static` block,
  a `static` field that calls something or a member decorator, or a stylesheet): then it stays as `import "./register";`, so the code
  still runs. A project module it loads in turn counts too (`facade.ts` importing a `setup.ts` that runs
  `register();`). A bare line keeps its attributes (`with { type: "css" }`). A type import, a JSON
  module, a package imported by name and a module of declarations, literals and inline functions only
  are dropped. An importer re-pointed to a module that imports the old one itself gets no bare line: the
  new module loads the old one. A statement left with inline `type` names only gets a bare line beside it,
  because a transpiler drops a type-only import.
- Warned, with the op: a name reached through a namespace import (`U.moved`: a second namespace
  import plus a `regex` op), a string path in a call (`import("…")`, `jest.mock("…")`), two files
  that now import each other (moves into a third file).

`visibility=widen` lets the move change visibility instead of refusing: in TypeScript it adds
`export`; in Swift it drops `private`/`fileprivate` inside a module, and across modules makes the
moved type and its members `public`.

**Swift.** Swift imports modules, not names. Inside one module the target gets the source's
module imports as written (`@testable import App` stays `@testable`) and nothing else changes. An
import under `#if` is not copied: it is a warning whose op copies the whole `#if` block. Across
modules (read from `Package.swift`, custom `path:` included) every user of a moved declaration
gains `import <Module>`, the moved API needs `public`, a struct built from outside gets a proposed
`public init`, and every module that gains the import without depending on the target module is a
warning with the `Package.swift` op. The same warning comes when the target gains a source import of
another module of the package that the target's module does not depend on. Moved code that names a declaration of a module the target
cannot see is a WARNING, not a refusal, with the moves that would fix it: an implicit `self`
member reads the same as a top-level name, so only the compiler can tell. Run the build in
`--verify`. Source imports stay: Swift does not fail on an unused import.

**PHP.** A method moved between classes carries the `use` lines it needs and the source drops the
ones it no longer needs. A class that changes namespace (PSR-4 from `composer.json`) is followed
everywhere: `use` lines re-pointed, group `use A\{B, C}` split, same-namespace users given a `use`
line, `\Old\Ns\Class` in code rewritten, and a class name in a string (a config) warned with its
op. A moved `function` or top-level `const` is followed the same way through `use function` and
`use const`. Classes, functions and constants are separate PHP namespaces: when the source namespace keeps
another kind by the moved name, only `\Old\Ns\Name` in a position of the moved kind is rewritten, and the
other spellings are a warning, as is one inside a string. A new file starts with `<?php`, the source's `declare(strict_types=1)` and its PSR-4
namespace; a class in a file of another name is warned (PSR-4 would not load it).

**How it reads the code.** TypeScript and JavaScript go through the TypeScript compiler's parser
when a GenesisTools checkout is found: exact import spans in any formatting, exact declarations,
and scope-aware use (a parameter or local that shadows an import no longer keeps it). The plugin
copy finds the checkout through `GENESIS_TOOLS_PATH`, then `~/.genesis-tools/install.json` (every
`tools` run keeps it current, `tools update` included), then its own folder, then Claude's
directory marketplace, then `tools` on PATH (`plugins/genesis-tools/lib/locate-genesis-tools.ts`).
Without a checkout it reads with patterns and prints one warning with the install command.
`FABLE_REPLACE_PARSER=text` forces the pattern reader. Swift and PHP are read with patterns.

It is not a type checker: Swift's implicit `self`, for one, stays a compiler question. Every doubt
keeps an import, because a spare import fails a lint and a missing one fails the build. Run the
typechecker or the build in `--verify`.

## Renames: the two forks

- **Renaming a PUBLIC API:** the `export { old }` barrel line is in scope, rename it and its
  consumers, the old name should disappear.
- **Renaming an INTERNAL helper that a barrel still publishes as `old`:** alias on the way in
  (`import { newName as old }`), keep `export { old }` exactly, leave the barrel's consumers
  untouched. A blanket regex rename silently breaks this contract.

The two look identical in a grep and want opposite edits. Grep for `export {` before any
blanket rename, and say in the sweep which fork you chose. If the brief does not say, ask.

Several symbols in overlapping file sets: build one file list per symbol from `countMatches`
(a listed file that lacks the symbol is a MISS), and wrap the batch in `mergeFileEdits` so a
shared file is not "listed twice". `sameOpsAcross` carries ONE op list and therefore ONE
`expect`; the moment per-file counts differ, build the edits from the counts map instead.

## Guards that fire before anything is written

- `node_modules` paths are refused (`allowNodeModules` overrides).
- Generated files are refused: `*.gen.ts`, `dist/`, `build/`, or a header comment saying
  `@generated` / `DO NOT EDIT` (only a real comment counts; a module that EMITS such text is
  not itself generated). Fix the generator. `allowGenerated: true` per file overrides.
- Syntax check on every edited script, with the line that broke.
- `renameTo` refuses an existing target, a target claimed twice, or a target also edited.
- A reused `backupDir` is refused (the CLI always makes a fresh one).
- Two sweeps racing into ONE `backupDir` are refused: the manifest is created exclusively, so
  the loser aborts before writing instead of overwriting the winner's manifest and silently
  losing its own undo.
- A file that is not valid UTF-8 is refused. The whole file is read as text and written back,
  so one stray cp1252 byte would silently become U+FFFD far from your edit.
- A file that changed on disk between the read and the write is refused and the batch rolls
  back: the ops were computed against a snapshot, and writing anyway erases whoever wrote in
  between while still reporting OK.
- A file listed twice in one batch is refused; merge the ops.

## Rollback

`backupDir` (the CLI prints it) holds the originals plus a manifest with a hash of what was
written. Undo from the shell:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/cli.ts" --rollback /var/folders/…/fable-replace-cli-1234-AbCdEf
```

or `rollback({ backupDir })` in a script. Both restore byte-for-byte and SKIP any file that
changed after the sweep wrote it, reporting it as drifted; `--force` / `force: true` restores
those too. A file that is already back at its original content is reported as such, not as
drift. Stacked sweeps unwind newest-first or refuse. `backupOverwrite: true` is a one-way
door: the original content in the old snapshot becomes unrecoverable. 🛑 Never
`git checkout --` as the undo; it destroys uncommitted work.

A restore that the filesystem itself blocks (a file some later command chmod'd read-only, a
full disk) never stops the others: each entry is restored inside its own guard, the survivors
come back, and the blocked ones land in `report.failed` plus the thrown error's message. Those
files still hold the SWEPT content, so fix the cause and re-run the rollback; the backup is
intact.

## Recipe: positional arguments to one object

```
<<< regex count=6 label=call sites first, declaration last
(?<!function )describeMail\(\s*([^,]+?)\s*,\s*([^,]+?)\s*,\s*([^)]+?)\s*\)
===
describeMail({ subject: $1, sender: $2, mailbox: $3 })
>>>
<<<
function describeMail(subject: string, sender: string, mailbox: string): string {
===
function describeMail({ subject, sender, mailbox }: { subject: string; sender: string; mailbox: string }): string {
>>>
```

`\s*,\s*` survives a call that wraps its arguments over several lines; a literal `, ` does
not. `count=6` was measured first (`countMatches`, or a deliberately wrong count whose MISS
reports the real number and the lines).

🛑 **The lookbehind is not optional.** A three-parameter DECLARATION has the same comma and
paren shape as a three-argument CALL, so the call-site regex matches the declaration too and
the count comes out one too high. Reordering the ops does not help: the already-destructured
declaration still matches the same naive pattern. If your count is exactly one above what
`countMatches` reported, this is why. Keep `(?<!function )`, and add the declaration's own
prefix (`(?<!const )`, a method name) when it is not a plain `function`. Never "fix" the
mismatch by raising `count`: that rewrites the declaration with the call-site template and
produces garbage.

## Comment sweeps (script only)

`dropComments` (`containing` or `matching`): the COMMENT goes, code on the same line stays;
string, template and regex aware, and it knows the JSX tag shapes `</Foo>` and `<Foo />`. It
does not model JSX TEXT: a comment-shaped run inside rendered text (`<p>/* note */</p>`, a
URL in a paragraph) counts as a comment, so on .tsx files keep the predicate narrow and read
`--dry --diff`. `deleteLines`: the WHOLE line goes. For
`}, [onConfirm]); // eslint-disable-line` the first keeps the statement, the second deletes it.
Both refuse to run without a predicate.

## Housekeeping

- 🛑 `/tmp` is shared machine-wide. Two agents sweeping in parallel overwrote each other's
  log at `/tmp/sweep-dry.log`. The CLI uses `scratchDir()`; scripts must too. Every scratch
  and backup dir lives in its session's own folder:
  `/tmp/cc/<project>/<session>/fable-replace/` in a Claude session (`/tmp/codex/…` in Codex),
  else `<tmp>/fable-replace/<session>/`; `FABLE_REPLACE_SCRATCH_ROOT` replaces the root. Every
  CLI run prunes only that folder: age-only (older than 12 h), manifest-gated (only a dir this
  tool created and finished, or an empty one), at most 50 per run, never the current run's dir. `<session>` is `FABLE_REPLACE_SESSION`, else the harness session id
  (`CLAUDE_CODE_SESSION_ID`, then `CODEX_THREAD_ID`), else `ppid-<parent pid>`. So a worker
  that inherits its lead's TMPDIR never prunes another session's undo trail; give a worker its
  own `FABLE_REPLACE_SESSION` when it must not share its lead's folder. `--prune` runs the same
  session prune now. `--prune --all-sessions` sweeps every session's folder and the older
  `<tmp>/fable-replace-*` layout under the same gate; nothing runs it for you. A reboot
  empties the temp folder anyway; the prune matters on machines that stay up for weeks.
- One spec or script per logical sweep, so the report maps to one reviewable change.
- Every real CLI run, rollback and prune is journaled to `~/.genesis-tools/fable-replace/journal.jsonl`
  (a `--dry` run writes nothing at all, not even the journal, and never prunes)
  (`GENESIS_TOOLS_HOME` or `FABLE_REPLACE_HOME` move it). The spec text is never stored there,
  only its size and hash; the text goes to `<backupDir>/spec.frspec`. `--history [N]` lists the
  last runs with outcome, tokens and backup dir; `--stats [days]` sums outcomes, tokens written
  and read back, the tokens wasted on failed runs (no dollar figure: multiply by your model's
  output rate), and the top MISS reasons.
- Literal ops match RAW BYTES: a find that spans a string-concatenation boundary in the source
  can never match. Split it per line.
- `bun scripts/selftest.ts` after touching anything under `scripts/`; it must end with
  `ALL SELFTESTS PASSED`. It pins every op kind, the spec parser, the CLI end to end, the
  transaction, every guard and the rollback contract.
