# fable-replace from a shell: the FRSPEC text

The heredoc form, for a harness that has only a shell.

`<skill>` is the folder that holds SKILL.md. Keep the quotes around paths: an install path can contain spaces.

## Quick path: the CLI (use this 90% of the time)

```bash
bun "<skill>/scripts/cli.ts" <<'FRSPEC'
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
| `<<< rewrite sha256=<hex>` (content) | replace the whole file when its sha256 (`shasum -a 256 <file>`) still matches; the first op of its file |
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
`--rollback <dir>` line it printed. A file that changed while the verify ran (a formatter in the
verify, or somebody else) is skipped by that line; add `--force` to restore it too.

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
  as often as the op declares (`count`, default 1), so the edit was probably applied before (read the line the hint names). A `count=all`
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
