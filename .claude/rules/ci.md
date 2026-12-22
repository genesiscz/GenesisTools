---
paths:
  - ".github/**"
  - "scripts/ci/**"
  - ".githooks/**"
  - "scripts/git/install-hooks.ts"
---

# CI scripts, guards and git hooks

Loaded by Claude Code when you read, write or edit a file under `.github/`, `scripts/ci/` or `.githooks/`.

- **A guard is worthless until it is proven to catch.** Plant a real violation, watch the guard exit non-zero and name the file, then remove the plant. Every guard here that was not checked this way enforced nothing: `if rg …` read the exit code 127 of a missing ripgrep (the ubuntu runner has none) as "no matches" and printed OK for weeks.
  - Exit code 0 means matched and 1 means no match. Anything else is a broken scan: abort and name the reason.
  - Use `git grep -P` in anything CI runs, never `rg`. Git is always present and searches tracked files only.
- **Lint the diff, not the tree, and not with `biome --changed`.** Under CI's depth-1 checkout it finds zero files, and biome exits 1 on "No files were processed". `scripts/ci/lint-changed.sh` passes `git diff --name-only --diff-filter=ACMR <base> HEAD` to biome with an `[ -f ]` test per path. The base is `github.event.pull_request.base.sha`, which already is the merge base, so no history fetch is needed.
- **`bun run lint:rules` checks the files changed since the merge base with `origin/master`**, edits on disk included
  (`scripts/commands/lint-rules.ts`, which only picks the flags of `scripts/ci/lint-rules.ts`). `--base <ref>` picks
  another base, and `--all` (or `CI` set) is the full audit with the roster rules. Agents ran the full scan about 66
  times a day before a report or a push (72.6 s and 2.79 GB each on 2026-11-18).
- **A test that reads a file as data needs a selector entry in `scripts/ci/test-changed.sh`.** Bun's `--changed`
  follows imports only, so a hook, a workflow or a shell script never reaches the suite that reads or runs it. A
  `scripts/ci/<name>.sh` selects its sibling `<name>.test.ts` by itself; any other reader is listed by hand.
- **Git runs the `.githooks/` scripts as config hooks** (`hook.genesis-tools-<name>`, through `/bin/sh -c`), set by `scripts/git/install-hooks.ts` from package.json `prepare`, never through `core.hooksPath`. Git executes a hook-folder file directly, macOS checks the first execution of every new file in syspolicyd, and a worktree's hooks are new files: on 2026-10-14 a stuck syspolicyd froze every such first execution at `_dyld_start`, and a rebase hung 41 minutes. A config hook runs only while `core.hooksPath` is unset, so `git -c core.hooksPath=/dev/null …` still turns every hook off. A new hook needs a `#!` line (its interpreter becomes the command) and one `bun install`. Check what runs with `git hook list <event>`.
- **The hooks run their stages through `scripts/ci/hook-stage.ts`, and every stage is a power gate.** pre-push:
  `start pre-push` reads the power rules and the power state once and decides every stage (`pre-push.<stage>`, a
  guard is `pre-push.guard.<name>`); a held stage prints why, is recorded in tools metrics (`gate.held`,
  `check.run`) and exits 0, and `start` lists the held stages first, because a held guard says it only in its log.
  pre-commit is one process, `hook-stage.ts sequence pre-commit`, that runs the `HOOK_SEQUENCES` rows in order
  (biome on the staged blobs is `scripts/ci/biome-staged.sh`). The shipped rules hold nothing; `GT_POWER=off` runs
  every stage; placeholder-check and stack-children are never held. A new stage needs a member in the gate catalog
  (`src/utils/power/catalog.ts`): `hook-stage.test.ts` fails on a stage that is neither a member nor ungated.
- **The pre-push hook profiles every stage** (`scripts/ci/hook-stage.ts`): wall time, CPU time with child
  processes, the peak memory of the stage's process tree and its largest process, the load at its start and the wait
  before it. The table prints when the hook ends, pass or fail, with the held stages and why; each push is one line in
  `~/.genesis-tools/logs/pre-push/<day>.jsonl`. Read that history before you guess why a push was slow.
  `GT_PRE_PUSH_PROFILE=0` stops only the sampling and the table. A new stage goes through the hook's
  `stage <name> <command>`.
- **The direct checks are power gates too**: `bun run test` (`run.test.suite`, `run.test.files` with paths),
  `bun run typecheck` (`run.typecheck`, `run.typecheck.all`) and `bun run lint:rules` (`run.lint-rules`,
  `run.lint-rules.all`; the roster part is `run.lint-rules.rosters`). A held check prints why and a FOR AGENTS block
  and exits 75, never 0; a held roster part is partial coverage, not a pass. Under `CI` every gate runs, and under a
  hook stage `GT_POWER_DECIDED` lets the inner check run without asking again.
- **Dashboard validation is opt-in.** Enable `dashboards` in the manual CI workflow to check the five standalone
  UI TypeScript projects and run `scripts/ci/dashboard-smoke.ts`. The smoke starts the Vite dashboards on a runner
  with an empty home, fetches `/` and reports the server log on failure. The separate `tool_command_guard` input
  runs the full command-reference scan. Push and PR workflows use the three core TypeScript projects.
- **`lint-rules.ts` and `placeholder-check.sh` scan tracked files only** (`git ls-files`). Run them after the last commit, or after `git add` of every new file. A run before staging proves nothing about a new file.
- **A retry of a push that passed runs only the stack guard and the personal-data probe** (`scripts/ci/push-receipt.ts`).
  A receipt in `<git common dir>/genesis-push-receipts/` holds for 12 hours, keyed by the pushed commit, the range base,
  `.githooks`, `scripts`, the biome, TypeScript and package files, the lockfile, the needle list's hash and the Bun and
  tsc-rs versions. It is written only when every stage passed, none was held, and no source file of the folder the
  stages read (the checkout, or the clone of the pushed commit) was written during the run. A new input that decides a stage's
  result goes into `DECIDING_PATHS` or `receiptKey`.
- **Heavy checks of one repository share one slot** (`scripts/ci/local-check-slot.ts`): typecheck, the roster
  generator and a full or large lint. A `--no-rosters --changed` lint of at most 300 files runs beside them (about
  0.5 GB); it waited 680 s in the slot on 2026-12-22.
- **The pre-push lint-rules stage lints the pushed commit** (`--tip "$local_sha"`): the range ends at it, a changed file whose disk copy differs from it is read from the commit (a scratch copy with the same relative paths), the harness guard reads it too, and an unpushed edit of a rule file refuses the push. Before 2026-12-09 it read the disk, so a fix left uncommitted let a push that broke two Swift rules pass. Since 2026-12-10 the other file stages read the pushed commit too (next item).
- **The pre-push file stages check the pushed commit when the checkout differs from it** (`scripts/ci/pushed-tip.ts`).
  - The hook first tests the checkout: `git diff --quiet <sha>` and the untracked code files, about 0.1 s. A clean checkout runs every stage in place, as before.
  - Otherwise the probe, biome, the dashboard lint, lint-rules, the typecheck and the CI guards run in a shared clone of the pushed commit at `<git common dir>/genesis-pre-push-tip`. The clone is kept between pushes: one per repository, about the size of a checkout. Deleting it is safe; the next such push makes it again.
  - Its `node_modules` folders hold one link per package into the checkout's; a workspace link points at the clone's own copy, never the checkout's files.
  - One push holds the clone at a time (`genesis-pre-push-tip.owner`, a pidfile of the hook's shell); a claim whose process is gone is taken over.
  - Git sets `GIT_DIR` for its hooks, so the hook unsets the git location variables before it enters the clone. A git call there that kept them would read the checkout.
  - `GT_PRE_PUSH_TIP=disk` runs the stages on the files on disk. `bun scripts/benchmarks/pre-push/pushed-tip.ts --arms setup|typecheck` measures the cost.

## The transcript-seam lints

Moved from `.claude/rules/agent-transcripts.md` (2026-11-11), which names them in one line.

- **Four more lints guard the same seam** (2026-10-25). Their lists in `scripts/ci/` were emptied on 2026-10-30, so
  a new offender fails the lint at once:
  - `no-hand-built-claude-home`, `no-hand-built-codex-grok-home` (`native-home-ratchet.ts`): a path into
    `~/.claude`, `~/.codex`, `~/.grok` or their env overrides goes through `nativeHome(kind)`, `nativeHomePath(kind,
    ...segments)`, `claudeJsonPath()`, `nativeSessionRoots(kind)` or `primaryCodexHome()` in
    `src/utils/providers/session-paths.ts`. `CODEX_HOME` is a comma list; `CLAUDE_CONFIG_DIR` moves `.claude.json` too.
  - `no-harness-name-branch` (`harness-ratchet.ts`): `x.harness === "codex"` or a `case "grok":` in a tool is a
    provider member, or an exhaustive table keyed by the harness type (`satisfies Record<HarnessName, …>`), never a
    comparison at the call site. Hook facts per harness are `HARNESS_HOOK_FACTS` in `src/agents/lib/hooks/payload.ts`;
    worker facts are `WorkerCapabilities` in `src/utils/worker/capabilities.ts`.
  - `no-hook-payload-read`: a hook payload field (`transcript_path`, `tool_input`, …) is read in
    `src/agents/lib/hooks/payload.ts` only; add a typed `HookPayload` field there. Claude's statusline input is a
    different shape with its own owner, `StatuslineInput` in `src/utils/agents/hooks/statusline-input.ts`.
  - `no-agent-name-in-command-match`: finding a running agent by its command line goes through
    `classifyCommand`, `isAgentProcess` or `runsAgent` in `src/utils/process/classify.ts`.

## Rosters: patterns the architecture build removed (`scripts/ci/rosters/`)

A roster keeps one removed pattern from coming back (a bare `fetch` beside `Api.send`, a `launchctl` call outside the
launchd module, a lock deleted by hand). Each is a `<name>.definition.ts` (an ast-grep matcher, an optional finer test,
the owning module as `allowedIn`, the review candidate it guards), listed once in `rosters/index.ts`.
`bun scripts/ci/rosters/generate.ts` scans the tree and writes `rosters.json`: the files that still hold the pattern and
how many times. lint-rules turns every definition into a rule with those counts, so a new file with a match fails at
once, a listed file fails when its count grows, and a count that fell must be lowered (run the generator). The manifest
only shrinks: the generator never writes growth, `--check` exits 1 on it, and lint-rules refuses a `rosters.json` edited
up against the base. A new definition is seeded by the generator with what the tree holds that day. A real exception is
`// lint-rules-ignore: <why>` on the line, never a manifest edit. A new definition also gets a row in `ROSTER_CASES`
(`rosters.test.ts`): a planted violation, a look-alike and its real owner file; the test fails while a definition has
no row, and proves that lint-rules fails a new file with the pattern by name and leaves the owner alone.

**A roster is any lint baseline that keeps one architecture problem from coming back**: a pattern, its owner, and a
generated list of the places that still hold it, which only shrinks. Two kinds:

- A **pattern roster** (a `.definition.ts`) looks at one file. Matcher helpers in `define.ts`: `callTo(names)` (also an aliased import, `const x = api.name` and
  `const { name: x } = api`, each counted at the binding),
  `literal(/^state-file\.jsonl$/)` (a string's text, in quotes or a template), `importFrom(/^axios$/)` (an import,
  an `export … from` and a dynamic `import("axios")`), `declaration(/^name$/)` (a function, class, `const` or method
  of that name; TypeScript grammars only, so its `onlyIn` keeps `.js` out), and the `test` helper `argvFor(node, /cmux/i)` (an argv array passed to a call that names the
  program, or kept first in a variable or an object whose name then reaches such a call, or a runner named only by
  its verb in a file that runs the program, as `const TREE_ARGS = […]` and `run(TREE_ARGS)`; `z.enum(verbs)` or
  `runAx(AX_ARGS)` in that file is no finding).
- A **tree roster** (`rosters/tree.ts`) needs every file at once, so it is not in lint-rules. It runs in
  `bun scripts/ci/rosters/generate.ts --check --tree` on demand. Pushes and CI check changed files with the non-roster
  lint rules. A full manual audit also checks existing files against an edited rule. The tree rosters include:
  - `roster-shared-export-redeclared`: a function named like a two-word export of `src/utils/**`, also with a copy
    affix (`myFoo`, `fooLocal`, `foo2`, `_foo`), declared outside its owner.
  - `roster-function-body-copied`: a function whose body is the body of a `src/utils/**` export, under any name, with
    its parameters named anything (comments and spacing ignored).
  - `roster-tool-dependency-added`: a tool imports a tool it did not import before, or `src/utils` imports a tool.
    The manifest key is `from → to`, not a file.
  `plugins/` is left out: a plugin file cannot import `src/utils`.
- A **Swift roster** (`rosters/swift.ts`, `SWIFT_ROSTERS`) is a regex per line, because ast-grep has no Swift grammar.
  Comments are always hidden; `strings: true` keeps string text (`maskSwiftNonCode(source, { keepStrings: true })`)
  for a pattern that reads a literal (`"GENESIS_TOOLS_HOME"`, `"--review"`). A line counts once, test targets are left
  out, and lint-rules checks them in `checkSwiftSource` with the counts of `rosters.json`. Ten patterns from the
  architecture plan (C04, C25, C46, C52) and the app's owners (socket clients, `GenesisToolsHome`, `PathOpener`,
  `Clipboard`); each proven by a plant on 2026-11-12. A wanted exception is `// lint-rules-ignore: <why>`
  on the line or the line above. Proven by plants on 2026-11-12: one file with all four violations failed the check
  with its file, line and the owner it copies; the same file with the ignore comments passed.

To find new rosters, run `bun scripts/ci/rosters/propose.ts`. It has four sources (`--source diff|pairs|census|shadowed|all`):

- `diff` (needs `--range <base>...<head>`): the call, import, constructor and argv shapes that the range removed from
  several files and added back in one module at most.
- `pairs` (needs `--range`): shape X was replaced by shape Y in N files of the range, so Y's module is the owner of X.
  It cannot see a pattern that is scoped to one folder.
- `census` (no range): shapes that one module of today's tree already holds almost alone (a package import, a state
  file's name, a program's argv). "Fully owned" comes first: a roster with an empty baseline stops the first leak.
- `shadowed`: the exported helpers that tools still redefine privately (`tools ts refactors --include shadowed`).

`--scaffold '<key>' --name <slug> --candidate C<n>` writes a NEW definition with the matcher and the owner as
`allowedIn` (`literal:<name>` gives `literal(/^name$/)`, `import:<pkg>` gives `importFrom` for the package and its
subpaths, `declare:<name>` gives `declaration(/^name$/)`). It refuses an existing file and writes nothing else. A test
(`propose.test.ts`) writes a scaffold of each kind, imports it and runs its matcher on the shape and its look-alikes. The ranking is a heuristic, so read each candidate before you make it a rule.
