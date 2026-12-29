# fable-replace: guards, rollback, housekeeping

What the engine refuses, how a run is undone, and where its files live.

`<skill>` is the folder that holds SKILL.md. Keep the quotes around paths: an install path can contain spaces.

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
bun "<skill>/scripts/cli.ts" --rollback /var/folders/…/fable-replace-cli-1234-AbCdEf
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
  with the plugin `version` whose code ran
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
