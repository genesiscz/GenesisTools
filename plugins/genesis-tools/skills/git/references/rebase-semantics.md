# Rebase semantics: prove that a move kept the meaning, not only the text

Purpose: after a rebase, a stack move, a fleet move or a sync by merge, find what the move broke
outside the conflicts, and name what settles each finding. Not for: "is this branch merged"
(`merged-and-cleanup.md`), or resolving a conflict for you (it shows the evidence; you resolve).
Read it when a move finished and you must say whether it is safe to push, when a conflict stop
needs both sides' context, or when a stack of layers moves onto one new trunk.

Run `verify` after every move. It costs seconds, and it prints zero findings when the
branch and the base changed nothing in common. The verdict is PASS only once every mandatory gate (the
typecheck always) is recorded green on R's tree; until then it is REVIEW. The script reads git objects only: no subcommand
moves a ref, the index or the working tree, and it never runs a gate.

```bash
S="${CLAUDE_PLUGIN_ROOT}/skills/git/scripts/rebase-semantics.ts"
bun "$S" plan     --base <B> (--branch <ref> [--old <T>] [--fork <O>] | --run <run.json> [--layer <name>]) [--max 25] [--json]
bun "$S" verify   --base <B> (--branch <ref> [--old <T>] [--fork <O>] | --run <run.json> --layer <name>) [--result <ref>|<tree>|index|worktree] [--json]
bun "$S" show     <id> | --file <path> [--lines 80] [--json]
bun "$S" ack      <id> --verdict ok|fixed|intended --why "<sentence>"
bun "$S" ack      gate:<id> --exit <n> --tree <oid> --log <file>
bun "$S" ack      <path> --because <finding id|conflict path> [--why "<sentence>"]
bun "$S" transfer --from <layer> [--from <layer>] --to <layer>
```

## The four trees

| Name | Meaning | One branch | Stack or fleet on one trunk move | Stack, no common trunk snapshot | Sync by merge |
|---|---|---|---|---|---|
| `O` | what the branch was written against | `merge-base(T, B)` | the old trunk, for every layer | the parent's old tip | merge-base of the parents |
| `B` | what it must live on | new base tip | the new trunk, for every layer | the parent's new tip | the incoming tip |
| `T` | the branch before the move | the recorded old tip | the layer's old tip | old tip | the local tip |
| `R` | the result | new tip | the layer's new tip | new tip | the merge commit, the index or the working tree |

`M` is the mechanical merge: `git merge-tree --write-tree -z --merge-base=O B T`, with no checkout.
Before the move, `M` stands in for `R`. Three rules carry the design:

1. **Only the intersection is parsed.** Every lookup starts from a fact of the branch (a path, a
   unit, a name, a module it deleted) and asks the base one point question.
2. **R must equal M outside the conflicts, over the whole tree.** A deviation is old content
   (hard) or a deliberate change with a reason.
3. **The branch's side is read from M (plan) or R (verify), never from T.**

## `plan` and the route

`plan` runs before the move, on M. It prints the route, the conflicts grouped by the base commit
that caused them, the forecast rows (what the base's new code needs from the branch, and the
reverse), the watch list, and the commits already upstream (`git cherry B T`). Pass `--old` when
the branch already moved and its old tip lives only in a backup tag; pass `--fork` when there are
two merge bases.

| Situation | Route |
|---|---|
| No net conflict | `git rebase` as today, then `verify`. If the rebase stops, abort and use M as the target tree. |
| Any net conflict on a branch with 2+ commits, or a `transfer` candidate exists | tree-first: `oracle-merge.md`, with the check inside |

There is no size threshold: a replay of a small branch stops on more files than its net conflicts.

## `show --file` at a stop

At a conflict, run `show --file <path>` before you resolve the file. It prints the units both sides
changed in that file, the base commits behind each, the stored result when an earlier branch
resolved the same input triple, and for a modify/delete the other side's change to the deleted
units with their successors. It works from O, B and T alone. Never take a modify/delete as
"delete" before you read it. `show <id>` does the same for one finding: the unit at O, B, T and R
(only the lines that differ), the base commits, the sites, `movedTo`, and the fix or `ack` line.
On an `ADAPTED` row it prints the M to R diff of the path, the deviation the row is about.

## `verify` and the tiers

`--result` picks R: a ref, a tree OID, `index` (a sync by merge, after the resolution and before
the commit) or `worktree` (a candidate tree, written through a temporary index). The output is one
summary line, at most `--max` rows `<tier> <id> <class> <unit> <site> — <settledBy>`, then the gates
to run. The summary line counts the open rows per tier and the settled ones. Tier 0 always prints
in full. Tier 1 orders gate-blind rows first; `RELIED_ON` and `HOLLOW` count as gate-blind whatever
gate covers the file. `--json` prints one document (schema 1) for `plan` and `verify`.

- **Units:** a unit is matched by key and kind, so `const X` and its `export { X }` entry are two
  units. Each entry of an export list (`export { a, b as c }`, one line or many) is its own name and
  points at the declaration it re-exports.
- **`USES_CHANGED interface`:** an added optional member (a trailing optional parameter, an optional
  property, a destructured prop that is optional in its props type) is a `value` change, tier 2.
- **`LYING_MOCK`:** only when the mocked module lost a name that the mock factory returns or that the
  code under test (the test file and the files it imports, read from M or R) imports, or when that
  code newly imports a name the factory does not return. `show <id>` prints the mocked module's
  export change.
- **`RELIED_ON` module-gone and name, and `LYING_MOCK` of the branch's side** are found on the
  base's lines, and `verify` reads their site from R: R's lines that still name the gone module or
  name (or still mock with a lie) are the sites. With none left, R settled the row: tier 3. A
  `STALE_TEST` row is read the same way when R can read every reason for it (those rows, or the
  base test's import of a module the branch changed); a reason R cannot read keeps it at tier 2.

| Tier | Meaning | Classes | Closes by |
|---|---|---|---|
| 0 hard | R holds old content, lost a change, leaks a layer, has a marker, or cannot load | `REVERT`, `LOST`, `INVENTED`, `MARKER`, `LAYER_LEAK`; `DANGLING` with no covering typecheck | a fix, or `ack --verdict intended --why` |
| 1 read | no gate decides it | `ADAPTED`, `COLLISION`, `ORPHANED`, `BASE_DROPPED`, `BRANCH_DROPPED`, `RELIED_ON` module-gone and name, `HOLLOW`, `USES_CHANGED interface`, `LYING_MOCK`, `RESOLUTION_DIVERGES` | `show <id>`, then a fix or `ack --verdict ok --why "<sentence with path:line>"` |
| 2 gate | a gate that covers the file and sees the kind decides it | `RELIED_ON changed`, `USES_CHANGED gone, value, body`, `STALE_TEST`, `BOTH`, `DEP_DECLARED`; `DANGLING` with a covering typecheck | that gate green on this tree, or one verdict for the group |
| 3 count | deviations with a settled cause, base-side rows R settled, name-only matches | | nothing; printed as numbers |

**Rise rule:** a tier 2 finding in a file no gate covers, or of a kind no covering gate sees, is tier 1.

| Exit | Verdict | When |
|---|---|---|
| 0 | PASS | none of the rows below, and every mandatory gate recorded green on R's tree OID |
| 1 | REVIEW | an open tier 1 row, or a tier 2 group with no green gate on this tree |
| 2 | FAIL | an open tier 0 row, or a gate recorded red on this tree |
| 3 | bad input | unknown ref, no recorded old tip, several merge bases without `--fork` |
| 4 | unparsed | a file in scope did not parse and has no verdict; never PASS |
| 5 | incomplete | a git call timed out (`GT_SEMANTICS_GIT_TIMEOUT_MS`, 300 s by default); the analysis is not a verdict |

A PASS belongs to a tree OID: a later tip with the same tree keeps it.

## Settling

- `ack <id> --verdict ok|fixed|intended --why`: a tier 1 `--why` must name `path:line`. A tier 0
  row refuses `ok`: fix it, or record `intended` with the reason. A tier 0 row refuses `fixed` while
  the newest `verify` still holds it with the same R print: a fix must change R, so run `verify`
  again.
- `ack <path> --because <id|conflict path>` records a cause link for a companion edit that has no
  finding of its own (a deviation that exists only because a conflict was resolved a certain way).
  `transfer` reads these links.
- A finding id is `sha1(class, unit key, print O, print B, print T)`. It stays equal from `plan` to
  `verify` and on every layer that holds the finding. A verdict records the R print it judged and
  dies when that print changes. A later branch inherits it while the R print matches; the output
  says from which branch.

## Gates

The script prints gate commands and records results with `ack gate:<id>`. It never runs one. Order
after every move:

1. Regenerate generated files, lock files first. Never merge them. A generated file in scope adds a
   mandatory `regenerate` gate; on `verify` its rows stay an open tier 2 group until that gate is
   green on R's tree.
2. **G0, mandatory:** every test file the branch added or changed, plus the `STALE_TEST` files, each
   passed to the test gate whose `covers` matches its path.
3. **The typecheck, mandatory, once for each result tree**, whatever the findings say: the type
   errors of a large merge often sit in files the branch does not own.
4. Lint and the other static gates, then scoped project gates.
5. `when: last` gates, once after the last branch of the run.
6. The project's full pre-push block before a push.

A red gate with no matching finding is a break of the move when it is green on T and on B: run
`git bisect` between B and R with the gate in a scratch worktree, then `git range-diff`.

## Stacks, fleets and `transfer`

- **Run file:** `{ "base", "oldBase", "branches": [{ "name", "ref", "parent": "<name>"|null, "oldTip"? }], "order": [names] }`.
  The first `plan --run` records the SHA of every old tip and never overwrites one: after the first
  force-push they exist nowhere else by name. For a move that was already pushed, give each
  branch its `oldTip` (from a backup ref): it wins over the ref and over a tip recorded from it.
  With no `--layer` it prints one row per branch and proposes the order. A fleet is the same file with no parents.
- **Quads:** cumulative when the layers share one trunk move; per-layer (the parent's old and new
  tip) when there is no common trunk snapshot.
- **Order:** layers move bottom first. A finding's owner is the lowest layer that holds it. Fix it
  there, then redo the layers above.
- **Layer invariant:** `git diff-tree -r --name-only <parent R> <R>` must lie inside the paths of
  the layer's own commits or the sites of its findings. Any other path is `LAYER_LEAK`, tier 0.
- **`transfer`** builds a candidate tree: the target's M, with a stored result copied when (a) the
  input triple (blobs at O, B, T) is identical and (b) the target holds the cause: the path is a
  conflict or a finding site in its own plan, a companion (cause link) of a copied conflict, or a
  test file that imports a copied path. Rule (b) matters: identical inputs can have different
  correct results on different layers. It writes objects only, and prints the `git tag` line and
  what it could not match.
- **Replay a layer** with `rebase-with-oracle.ts oracle/<id> <B> --upstream <old parent tip>
  [--empty=keep]`, then `verify --base <B> --run <run.json> --layer <name>`.
- **A sync by merge:** after the resolution and before the commit, `verify --result index`.

## Limits

| Not seen | What fills it |
|---|---|
| A dependency through a third-party runtime | G0; `LOCK_ROOT_DOWN` as a hint |
| Behaviour at depth 2 across files; the closure inside a file | G0 and the project's tests |
| A design decision across many conflict files | conflict rows grouped by base cause; the decision stays yours |
| String-keyed access, reflection; a method on a value of unknown type | tests; the typecheck gate |
| Runtime order, timing, shared state | tests, a manual run |
| Generated files, lock files | regenerate; the generator's own check |
| History shape (a middle commit that does not build) | `range-diff`; the per-commit audit of `rebase-with-oracle.ts` |
| Body changes the branch uses | tier 2 groups on G0 and the gates; a read by the rise rule or for an added early exit |

`blind` in every JSON document counts what was not analysed: unparsed files, refs unresolved on
both trees, name-only matches.

## Config

The key `git.semantics` in the repo's `genesis-tools.config.json` (the file `tools git config`
reads). G0 (each gate with `takesPaths`) and the typecheck (the gate with id `typecheck`, or one that
sees `interface`) are mandatory whatever `mandatory` says. A config without one, or no config, gets a
placeholder for it, and the output names the placeholders.

```json
{ "gates": [{ "id": "typecheck", "cmd": "…", "takesPaths": false, "covers": ["**/*.ts"],
              "sees": ["gone", "interface", "dangling"], "when": "each", "branches": [],
              "serial": "<group>", "mandatory": true }],
  "generated": { "globs": ["<lock file>"], "regenerate": "<command>" },
  "tier1Scopes": ["@scope/*"], "roles": {} }
```

`covers` (globs) and `sees` (kinds of finding) decide which tier 2 findings a gate closes.
`takesPaths` means the printed command gets the file list. `serial` names a group whose gates run
one after another. `branches` limits a gate to those branches. `tier1Scopes` raises `DEP_DECLARED`
to tier 1 for those package scopes. State lives in `<git common dir>/gt-semantics/<B sha>/`, so
every worktree of the clone shares it. Parallel runs on one state folder are safe: each file is
renamed into place, and each read, change and write of `run.json`, `ledger.json` and `store.json`
holds a `<file>.lock`.

## Adding a language

An adapter is one module with this interface, listed in one registry array:
`{ claims(path), units(blobFile), refs(blobText), resolve(spec, fromPath, tree), role(path) }`.

The TypeScript adapter takes units from `tools ts skeleton --include-hash --include-names
--json-compact` (members are units; the print is the skeleton hash), refs from a text scanner
(`import`, `export … from`, `require()`, `import()`, `jest.mock()`, `vi.mock()`), and resolves over
a tree listing with tsconfig `paths` and platform suffixes. A resolve runs on two trees; only a
changed answer is a finding. Without an adapter, a file is judged at file and line grain and by
word match, with lower confidence.
