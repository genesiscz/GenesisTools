# fable-replace: large sweeps and scripts

Recon, the traps of a large sweep, and the TypeScript API.

`<skill>` is the folder that holds SKILL.md. Keep the quotes around paths: an install path can contain spaces.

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

## When you need a script instead

Use the TypeScript API when the CLI cannot express it: recon (find the files first, count the
occurrences), a rename across many files with a pinned count per file, comment sweeps, a
replacer FUNCTION, file delete/rename in the same transaction.

```bash
bun "<skill>/scripts/cli.ts" --api     # every function + params + docs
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
import { countMatches, findFiles, leftovers, renameSymbolAcross, run, scratchDir } from "<skill>/scripts/replace-utils";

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
