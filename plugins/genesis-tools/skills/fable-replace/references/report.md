# fable-replace: the full report and the options

`<skill>` is the folder that holds SKILL.md. A call answers short by default through the MCP tool. This file is for a
caller that needs every op as data: `report: "full"` on the MCP tool, or `--json` without `--report short` on the CLI.

## The CLI with `--json`

One door per call: `--edits <file|->` (the edits as JSON), `--spec <file>`, `--rename-module <file|->`,
`--conflicts`, `--resolve <file|->`, `--prove <file|->`, `--undo <id>`, `--find <literal|/regex/flags>` or
`--find-json <file|->` (`{pattern, regex, flags, roots, exts}`). The process prints one JSON object on one line and
nothing else, on stdout or stderr (a crash stack is the only exception), so a REPL's `$` parses it with `.json()`:

```js
const cli = "<skill>/scripts/cli.ts";
const edits = [{ file: "src/a.ts", find: "oldName", replace: "newName", all: true }];
const answer = await $`printf '%s' ${JSON.stringify(edits)} | bun ${cli} --edits - --json --report short --cwd ${repo}`.nothrow().json();
```

A regex field is `{ source, flags }`. An unknown key is refused (exit 2) and named by its path. A refusal is a
report too: `ok: false`, `exitCode`, `error`.

## The full report

- **The report** of both doors: `ok`, `exitCode` (0 landed, 1 a MISS (with `--partial`, some files may already be written), 2
  refused, 3 written but the verify failed), `written`, `backupDir`, `verify`, `warnings` (only when a
  run warned), `changes` and `checks` (what `check` did), and `files`. `written` holds plain paths: after a rename it names the new path, and the file's
  `renamedTo` carries the pair. `backupDir` is there only when the run backed a file up: a run
  that writes nothing has none and leaves no empty folder behind. After exit 1 with `--partial`, inspect
  `written` and `backupDir` before retrying.
- **Each file** has `file`, `renamedTo` (the new path of a renamed file, relative like `file`),
  `action`, `sha256Before` (the hash of the content the run read), `diffStat`, `diff` and `ops`.
  A file that a pre-flight check refused (exit 2, for example a rewrite without `expectSha256` on
  a real run) is `{ file, action: "refused", reason }` with no ops.
- **Each op** in the v1 JSON report has `status` (OK, MISS or SKIP), `found`, `expected` (the declared count: a
  number, or `"all"`), `lines` (the 1-based line of each occurrence it found), `reason`, and on a
  rewrite MISS `currentSha256`. An op whose text equals what is there is a SKIP and a warning beside ops that change
  something. A run in which nothing changes counts it as a MISS.
  `expected` and `lines` are there on OK and MISS alike, so a count
  mismatch reads as data: `found: 3, expected: 1, lines: [1, 1, 4]`. An insert or a block reports
  the line of its anchor; append and rewrite have no needle, so their `lines` is empty.
- **Diff levels** (`--diff <level>`, or `diff` on a FileEdit and on the MCP call): in the printed
  output `none` gives each file's header line, `stat` adds `+N -M`, and `full` adds the diff. In
  the report every changed file carries `diffStat`, and `full` adds its `diff` text. Unset on the
  CLI: `full` on a dry run, `none` on a real run; `--quiet` alone gives `stat`, and a bare `--diff`
  gives `full` on a real run. Unset on the MCP tool: `stat`, on a dry run and a real run alike. A
  FileEdit's own `diff` wins, and a module rename asks `full` for each file.
- **Rewrite a whole file** with `{ kind: "rewrite", content, expectSha256 }`, the first op of its
  file. In code mode, dry-run it without `expectSha256` first: that report's `sha256Before` for
  the file is the hash, so send it as `expectSha256` on the real run. A real run without the hash
  is refused (exit 2). In a shell, `shasum -a 256 <file>` gives the same hash. When the file
  changed since, the op is a MISS, and its `currentSha256` is the hash now.
- **`absentInChange: ["oldName("]`** on a FileEdit: the text must not be in a line the ops added
  or changed. Untouched lines may keep it.
- **`--verify-control ts`** beside `--verify "tsc-rs --noEmit -p tsconfig.json"` (on the MCP tool
  `verifyControl: "ts"` beside `verify`) puts a probe with one type error beside the first
  written file. The report's `verify.control` says what happened: `caught` (the verify failed on
  the probe and reported it, so its pass or fail on the real files counts) or `missed` (it ended with
  exit 0, or did not report the probe, so the real verify never ran and the run ends `unknown`, exit 3). No `control` key means no control was asked, and the verify
  result stands. It is also absent when the probe run could not be measured; then `verify.status` is `unknown`.
- **Backups** go to the session's scratch folder: `/tmp/cc/<project>/<session>/fable-replace/`
  in a Claude session, `/tmp/codex/…` in Codex. `tools rm` clears it with the session.
