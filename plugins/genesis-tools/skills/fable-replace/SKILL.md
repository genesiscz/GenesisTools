---
name: fable-replace
description: >-
  Verified, transactional editing for code and docs: one flat edit or a batch over many files, all or nothing, with a backup. Use INSTEAD of sed, perl, python s.replace(), a heredoc that rewrites a file, or repeated Edit calls. Also for a rename across many files, a comment sweep, an insert under a line, moving code between files, resolving merge conflicts block by block, running a command with a temporary change, proving that a test fails without a fix, and undoing a run. Triggers on "replace", "rename everywhere", "sweep", "batch edit", "mass replace", "insert after", "resolve the conflicts", "undo the edit", "fable replace", "genesis_replace", and on any edit you were about to do with a shell one-liner.
---

# fable-replace: verified editing

**Never edit text with `sed`, `perl -pi`, `python -c "s.replace(...)"` or a heredoc that rewrites a file.** They do not
verify: a needle that does not match is a silent no-op, and a needle that matches twice edits both. Here nothing is
written unless every edit matched as declared.

## Which door

1. **A script tool (Claude Code's REPL, Codex code mode) or a direct MCP call:** `genesis_replace` of the genesis-tools
   server. Everything below is about it.
2. **A script tool without that server:** the CLI, `bun "${CLAUDE_PLUGIN_ROOT}/skills/fable-replace/scripts/cli.ts"
   --edits - --json --report short --cwd <dir>` with the same edits as JSON on stdin (`references/report.md`).
3. **Only a shell:** the CLI with a quoted heredoc of FRSPEC text. Read `references/shell.md` first.

When the placeholder above is not substituted, build the path from the "Base directory for this skill" line.

## One edit

```js
const replace = async (input) => {
    try {
        return JSON.parse(await tools["mcp__genesis-tools__genesis_replace"]({ cwd: repo, ...input }));
    } catch (error) {
        if (!error.detail) throw error;
        return error.detail; // a failure throws; detail is the same answer with ok: false
    }
};
await replace({ file: "src/a.ts", find: "limit = 10", replace: "limit = 20" });
// { v: 1, ok: true, wrote: ["src/a.ts:12 +1 -1"], undo: "cli-61234-AbCdEf" }
```

- `find` must occur exactly once. More than one: `count: 3`, `all: true`, or `at: 12` (the one that starts on line 12 of
  the file as it was before the call).
- `find: { source: "foo(\\d+)", flags: "g" }` is a regex; `replace` may use `$1` (`$$` is a literal dollar).
  A regex replaces every match unless it says how many: `count: 1`.
- `{ file, insertAfter: "<text of a line>", text: "whole lines\n" }`, the same with `insertBefore`, and
  `{ file, append: "lines\n" }`. The anchor line stays; never repeat it in `text`.
- **By name:** `{ file, symbol: "parseRow", part: "body", replace, was }` (TS, JS, Swift, PHP) and
  `{ file, heading: "## State", append }` (Markdown). `body` is between the braces; header and comment stay. `was` is the file
  as you read it (your variable), so a change by somebody else is not lost. First read `references/places.md`.

## A batch

`edits` is an array of such edits, or of `{ file, ops: [<edits without file>] }` when one file gets several. The batch is
one transaction. Items of the same file are joined, and each op sees the text the op before it left. A `find` that was
unique in the file still means that place when an op above it writes a copy of the text.

- On the file item: `createWith: "<content>"` (a new file, never over an existing one), `delete: true`, `renameTo`,
  `expectAfter: ["text"]`, `absentAfter: ["text"]`, `absentInChange: ["text"]` (not in a line this run wrote).
- A whole file: `ops: [{ kind: "rewrite", content, expectSha256 }]`. A dry run without the hash answers it in `sha256`.
- **Import lines:** `imports: [{ from: "./a", names: ["b"], types: ["C"] }]` on the file item (Swift: `[{ from: "Kit" }]`). It
  joins the import that is there or adds the line. Never quote an import line to add a name.
- **Move code:** `{ move: { from: "src/a.ts", symbol: "notesDir" }, to: "src/b.ts" }` is an item of `edits`. Imports and
  importers follow (`references/moves.md`). Never cut, paste or retype it yourself.
- Other ops: `{ kind: "replaceBlock", from, to, replace }` and `{ kind: "deleteBlock", from, to }` for a region between two
  texts (both ends go too, unless `keepFrom` or `keepTo` is true), `{ kind: "deleteLines", containing }`, `{ kind: "dropComments", containing }`, and `optional: true` on a literal for
  a batch that can run twice. The CLI prints every shape with its docs: `--api`.
- **Never send a refused batch again.** `{ retry: "<the file it named>", fix: { "[3].ops[1]": { find: "…" } } }` changes only the
  keys you name, by the places in `missed`. Or change the variable that holds the batch.
- `dryRun: true` answers `would` in place of `wrote`. Use it for a rewrite, a regex or a large sweep; a plain edit needs
  none, because a miss writes nothing. `diff: "full"` adds the diff text.

## Checks are optional, and you decide

- **The default writes your bytes and runs no check**, so an edit takes milliseconds. Name the imports with the
  `imports` key. It still refuses an edit that leaves a script, JSON, YAML or TOML file unparseable.
- **A batch in the middle of a change needs no check.** The files are not finished, and a type check or a test run after
  each batch costs minutes for a red that the next batch fixes. Run the project's own checks once, after the last batch.
- `check: "fast"` also adds and drops import lines and formats the files that were clean (Biome). It searches the
  repository. `check: "full"` also names the type errors this run added and runs the linked tests; a failure is exit 3 and
  the files stay.
- `verify: "<command>"` runs one command after the write (`references/report.md`).
- On the MCP tool a check, a verify, a temporary run and a proof end after 90 s as `unknown`.

## Read the answer

- `wrote`: where each file changed (`src/a.ts:12,40-44 +6 -2`). `changes`: what `check: "fast"` did, by line.
- `warnings`: read each ⚠️.
- `types` and `tests`: a string that starts with `unknown:` is no verdict. Run the check yourself then.
- **Failure** (`ok: false`): `exitCode` 1 is `missed`, nothing was written (with `partial`, the files in `wrote`, or
  `written` in a full report, were), and each line names what to re-read; 2 is refused before the run; 3 is written,
  but a check failed. After 3 send a small fix or `undo`. Never send the same edits again.
- `report: "full"` answers every op with its lines and hashes (`references/report.md`).

A miss shows the lines that stand there (`>` differs from yours): fix the op from them. A find that differs in white space
only is taken, with a ⚠️ in `warnings`.

## Around an edit

- **Undo:** `{ undo: "<id>" }` with the `undo` of an answer. A file that changed since is left alone and named. Never use
  `git checkout --` for this: it destroys uncommitted work.
- **Try a change:** `{ edits, temporarily: "bun test a.test.ts" }` applies the edits, runs one command (no pipe, no `&&`) and
  puts every file back.
- **Prove a test:** `{ prove: { test: "<command>", without: ["src/a.ts"] } }` shows that it fails without the change.
- **Merge conflicts:** `{ conflicts: true }` lists the blocks, `{ resolve: { "<id>": "ours" } }` answers them. Read
  `references/around.md` before the first of these three.
- **Recon:** `genesis_replace_find` (`cwd`, `pattern`, `regex`, `flags`, `roots`, `exts`) answers where a text occurs:
  the count and the lines per file (over 60 lines: the counts alone), and the files that declare it. No read is needed.
- **Rename a module:** `{ renameModule: { file, symbol, to, roots } }` renames the symbol, its file and its imports.

## Before a sweep over many files

Read `references/sweeps.md`. The two rules that cost the most when skipped:

- Every op landing does not mean the sweep is complete. A file you did not list is not reported. Search again for the
  old name after the run.
- A renamed name can live on in a barrel (`export { old }`). Decide whether it is public API (rename it and its users)
  or an alias to keep, and say which.

## References

- `references/shell.md`: the FRSPEC heredoc format, its markers and flags, and what each MISS hint means.
- `references/places.md`: edits by symbol and heading, what each part is, `was`, and the repair of a refused batch.
- `references/moves.md`: move or copy a block to another file by symbol or by lines, with its imports; split a file.
- `references/sweeps.md`: recon, sweep traps, the TypeScript API, argument-object rewrites, comment sweeps.
- `references/report.md`: the full JSON report, the CLI's JSON options, the diff levels, `verifyControl`.
- `references/around.md`: a temporary change, the proof of a test, merge conflicts.
- `references/engine.md`: what is refused before a write, rollback, backups, the journal.

After a change under `scripts/`, run `bun scripts/selftest.ts` and the tests beside it.
