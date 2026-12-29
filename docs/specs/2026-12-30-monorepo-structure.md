# GenesisTools structure: five folders, a link by name, and `tools vendor`

**Status:** 2026-12-30, proposal. Nothing is built. D1 is open and blocks every package.
**Goal:** a reader or an agent sees from the path what a piece of code is and what it may import, and other
repositories use the shared code without a release.
**Non-goals:** no npm publishing, no versions, no release command. No package per domain. No behaviour change rides
along with a move.
**Executor:** one strong agent (Opus-class or Sonnet 5.6) per package. It reads this file and what it links.
**Origin:** Claude Code session `7ac855fd-cd5e-4ab9-a601-04ebeae37496` (gt-monorepo), 2026-12-29 and 2026-12-30.

## Read this first after a compaction

- The owner's words that shaped the design (2026-12-29):
  - "somehow more managable". That is the goal of the whole plan.
  - "if the src/shared/ or whatever was the better design but was thrown out because of the work that would be needed
    now it SHOULD NOT be thrown out cause of this". Never drop a part of the design because the move is large.
  - On npm releases with a second factor: "this would be obnoxious after all ... so maybe requiring to have
    GenesisTools cloned isnt as bad". Do not bring a release step back.
  - Some repositories must work with no GenesisTools on the machine: "that will still be copying the stuff".
- The progress is under "Progress" at the end of this file. Read it before you open any code.
- Easy to get wrong:
  - A diagnostic never writes. `tools link status` and `tools doctor` report, another verb changes.
  - Only the main checkout registers package names. A linked worktree would take them over without a message.
  - `src/tools` is a tool today, and `@genesiscz/tools` is the name of the repository root today. P4 needs both names.

## Sources

- No handoff exists. The GitHub issue that links this file is the tracker. Tick its list when a package is done.
- [The evidence](2026-12-30-monorepo-structure-evidence.md): the truth table (checked at `3e2f8bc6e7`), the growth, the
  experiments with Bun, every rejected alternative with its scores, a placement proposal, and the imports to cut.
- Repository rules that apply: `.claude/rules/tools.md`, `.claude/rules/code.md`, `.claude/rules/tests.md`,
  `.claude/rules/ci.md`, `.claude/rules/diagnostics.md`.
- Older designs that this one replaces: `MONOREPO-SPEC.md`, `MONOREPO-PLAN.md`, `docs/CONSUMING.md`.

## Interface freeze

### The tree (after P4)

```text
src/utils/<x>                                  general code, knows no subject, all of it public
src/ui/<x>                                     the browser kit, all of it public, safe in a browser
src/engines/<x>/{lib,exports}                  a subject without a command, two users or more
src/tools/<x>/{index.ts,commands,lib,exports}  a product with its core inside
src/hosts/<x>/{index.ts,commands,lib}          hub, dev-dashboard, node-repl, genesis-tools-mcp
```

Examples of engines: `ai`, `sessions`, `harnesses/{claude,codex,grok}`, `agent-harness`, `macos`, `recording`,
`audio`, `github`, `hub-client`. Examples of tools with their core inside: `meetings`, `work`, `question`, `music`.

### The names

| Name | Folder | `exports` |
|---|---|---|
| `@genesiscz/utils` | `src/utils` | `"./*": "./*.ts"`, plus one line per folder with an index file |
| `@genesiscz/ui` | `src/ui` | the same, plus one line per `.tsx` file |
| `@genesiscz/engines` | `src/engines` | one line per module: `"./recording/*": "./recording/exports/*.ts"` |
| `@genesiscz/tools` | `src/tools` | one line per module |

- Hosts have no name, so nobody can import one.
- The repository root gets the name `genesis-tools` in P4. It gives `@genesiscz/tools` away.
- These `package.json` files hold the name, `"private": true`, `"type": "module"` and the exports. No version to raise.
- A door is the folder `exports` (new) of a module: one file per subject, named exports, no `export *`.

### The import rules

1. Imports go down only: hosts, tools, engines, ui, utils.
2. Another module is reached only through its door. Bun and the type checker refuse everything else, because the
   `exports` of the package lists only the door.
3. Inside a module: relative imports. Across modules: the package name. The aliases `@app`, `@ask`, `@ui` and `@ext` go away.
4. No cycle between modules.
5. Placing code: does it know a subject? No: utils. Yes: take its main user away in your mind. Does the code still have a
   job? Then it is an engine. If not, it stays in that tool, for any number of users.
6. An engine has two users or more, and a linked repository outside counts as one. With one user left, it goes home.
7. When a tool and an engine have the same subject, only one of them holds logic.

### The check

```text
bun scripts/ci/check-package-boundaries.ts [--base <commit>]
```

```ts
// scripts/ci/package-boundaries/edges.ts (new)
export interface Edge {
    /** The module that imports: the first folder under src/, or utils/<area>. */
    from: string;
    /** The imported module path without an extension, for example hub/server/client. */
    target: string;
    file: string;
    line: number;
}
/** Every import between modules at one commit, or in the working tree when commit is undefined. */
export function edgesAt(commit: string | undefined): Promise<Edge[]>;
/** Edges of head whose pair (from, target) does not exist in base. */
export function newEdges(base: Edge[], head: Edge[]): Edge[];
```

The pair is the key, not the file. A file that moves inside its tool adds no edge.

### The commands of `tools link`

```text
tools link status      reads only: the mapping, where each name points, repositories that link here
tools link install     writes the tsconfig mapping for loose scripts, one line per module
tools link register    (new) runs bun link for each name. Main checkout only, else it says so and changes nothing
tools link scan        (new) finds the repositories that link here and saves what they import
```

```ts
// ~/.genesis-tools/link/repos.json, written by "tools link scan" only
interface LinkedRepos {
    version: 1;
    scannedAt: string;
    repos: { path: string; names: string[]; imports: string[] }[];
}
```

### The command `tools vendor`

```text
tools vendor add <module...> [--to <folder>]   copies a module and everything it imports
tools vendor update [--dry-run] [--moved <old>=<new>]
tools vendor status [--json]                   what is behind, what was changed by hand
tools vendor export <file>                     a local fix in the form GenesisTools would hold
```

```ts
// genesis-tools.vendor.json in the repository that receives the copies
interface VendorRecord {
    version: 1;
    /** "relative" rewrites imports, so the copy needs no setup. "package" keeps the names. */
    imports: "relative" | "package";
    /** A command of the consumer that reads text on stdin before an export. Exit 1 refuses the export. */
    guard?: string[];
    entries: { module: string; target: string }[];
    /** Answers to --moved, old source path to new source path. */
    moved: Record<string, string>;
    /** Key: the path in the consumer. */
    files: Record<string, VendoredFile>;
}
interface VendoredFile {
    source: string;
    commit: string;
    /** Hash of the source file in git: the base of a merge. */
    blob: string;
    /** Hash of the text that was written here. It shows a hand edit without GenesisTools. */
    written: string;
    /** The consumer owns this file: update merges into it and never replaces it. */
    owned?: true;
    substitutions?: { find: string; replace: string }[];
}
```

## Order

P1, P2 and P3 can start together after D1. P7 follows P2. P4 is the large move and waits for all three. P5 and P6
follow P4. P8 waits for D3.

Each package is useful alone. When the work stops after P1 and P2, the growth has stopped and the owner's
repositories have a clean link.

## Packages

### P1: stop the growth

**Owner files:** `scripts/ci/check-package-boundaries.ts`, `scripts/ci/package-boundaries/` (new),
`scripts/ci/rosters/tree.ts`, `scripts/ci/rosters/rosters.json`, `scripts/ci/rosters/rosters.test.ts`,
`.github/workflows/ci.yml`, `.githooks/pre-push`, `CLAUDE.md`, `.claude/rules/tools.md`, `.claude/rules/ci.md`
**Needs:** nothing
**Handoff:** none
**Decisions:**
1. The check compares with the base commit and refuses three things: a new edge from one tool into another, a new edge
   into a host, and a new file in a product folder of `src/utils` (the list is in the evidence). Ruled out: a
   checked-in list of the old edges, because it would have 957 rows that many branches change at once.
2. The base is the one the other checks use: the base commit of the pull request in CI, `range_base` in the pre-push hook.
   When the commit cannot be read, the check fails and says so. It never reports a clean result without a comparison.
3. It replaces `roster-tool-dependency-added`, which counts pairs of tools only and tells people to move code into
   `src/utils`. That folder grew from 96,106 lines to 457,779 between 2026-08-31 and 2026-12-29.
4. The same commit changes the texts: "Shared code: look before you write, move before you copy" in `CLAUDE.md` and
   "Utility Convention" in `.claude/rules/tools.md` get the placing question from the import rules above.
5. A wanted exception is `// lint-rules-ignore: <why>` on the import, as in the other rosters.
**Done when:** `bun run test scripts/ci` passes with four cases: a planted import into another tool fails, a planted
import into `src/hub` fails, a moved file with the same imports passes, an unreadable base commit fails. The guard
"Package boundary guard" is green in CI on a pull request that adds no edge.
**Targets:**
- ideally under 3 seconds; way: read both commits with one `git grep` each; source: tool; if not: write the time into
  Progress and go on.
**Effort:** small. One check, its test and the texts. Stop when the four cases hold.
**Not in this package:** cutting old edges (P5).

### P2: the link by name

**Owner files:** `src/utils/package.json`, `scripts/ci/utils-exports.ts` (new), `src/link/index.ts`,
`src/link/README.md`, `src/utils/package-link.ts`, `install.sh`, `install.test.ts`, `docs/CONSUMING.md`
**Needs:** nothing
**Handoff:** none
**Decisions:**
1. A repository that may need a GenesisTools clone writes `"@genesiscz/utils": "link:@genesiscz/utils"`. Bun finds the
   folder by name. Ruled out: a relative path (every stranger needs the same folders), a git submodule (a second full
   install per repository), npm (the owner refused it), the whole repository as a git dependency (it fails today at
   `xlsx@file:vendor/xlsx-0.20.3.tgz`).
2. A script writes the `exports` of `src/utils/package.json`: the wildcard, one line per folder with an index file, one
   line per `.tsx` file. `--check` fails in CI when the list is old. A wildcard alone cannot serve an index file.
3. `install.sh` calls `tools link register`. In a linked worktree the command changes nothing and prints why.
4. Until P4 it registers `@genesiscz/utils` only, because `@genesiscz/tools` still names the repository root.
5. `docs/CONSUMING.md` describes the link and `tools vendor`. The npm and the git dependency parts go away.
   `MONOREPO-SPEC.md` and `MONOREPO-PLAN.md` are deleted, git keeps them.
**Done when:** with `BUN_INSTALL` set to a scratch folder, a test registers the name, installs a small consumer that
imports `format`, `shell/quote` and a `.tsx` file, and runs it. A second test runs `tools link register` in a linked
worktree and finds the registration unchanged. GenesisPi and GenesisPlayground then use the link, and each of them
starts.
**Effort:** medium. Stop when both tests pass and the two repositories start.
**Not in this package:** loose scripts keep the tsconfig mapping as it is until P4.

### P3: the copy command

**Owner files:** `src/vendor/` (new)
**Needs:** nothing
**Handoff:** none
**Decisions:**
1. A repository that must work without GenesisTools gets files, and one record that says where each came from. Ruled
   out: bundled output, because the people in that repository read, review and fix the code.
2. `update` treats three kinds of files. Unchanged since the copy: replaced. Marked `owned`: a three-way merge from the
   recorded blob. Changed by hand and not marked: it stops and names the file. It never overwrites a hand edit.
3. Local differences have two forms only: an owned file or a fixed text substitution. Ruled out: marked regions inside a
   file, because nobody can check that a region still means the same after an update.
4. Git finds a renamed source file. When it cannot, `update` stops and asks for `--moved old=new`, and the record keeps
   the answer. GenesisTools keeps no list of moves.
5. When the recorded blob is gone (a rewritten branch), `update` stops and says so. It does not guess a base.
6. `add` also writes one small check file without imports. Colleagues and CI use it to see a hand edit, with no
   GenesisTools on the machine.
7. The guard is a command of the consumer. GenesisTools holds no word list of anybody.
**Done when:** `bun run test src/vendor` (new) passes against two scratch repositories: add, an update that replaces, an
update that merges, a stop at a hand edit, a renamed source file, a lost blob, an export that the guard refuses. Then
Kalendora replaces its copies by hand with `tools vendor add`, and its own build passes.
**Effort:** large, the largest new code of the plan. Stop when the seven cases and the one real consumer pass.
**Not in this package:** the switch of the team repository (P6).

### P4: move the tree

**Owner files:** `scripts/codemods/structure/` (new), and every import in `src/`, `scripts/`, `tools`, `plugins/`
**Needs:** P1 (built), P2 (built), P3 (built)
**Handoff:** none
**Decisions:**
1. One codemod moves everything in one pull request, from a placement table that is reviewed first. It can run again on
   a newer commit, so a late branch does not stop it. Ruled out: one area after another, because each step leaves two
   conventions side by side for weeks.
2. The first commit is the placement table alone: every folder of `src/` and every area of `src/utils/` with its new home
   and one reason. The proposal in the evidence is a start from names and user counts, not a verdict.
3. The doors come from the imports that exist: a file that another module imports today gets
   a file in the door of its module.
4. The tool `src/tools` moves to `src/tools/tools` (new) first. The dispatcher `tools`, `src/tools/lib/discovery.ts` and
   `src/utils/cli/tool-names.ts` then look in `src/tools` and `src/hosts`.
5. The root package becomes `genesis-tools`. `plugins/genesis-tools/lib/locate-genesis-tools.ts` finds a checkout by the old
   name, so it accepts both names, and that plugin version ships before the move.
6. The Swift packages in `src/macos` move to `native/`, where `native/ax-tool` already is. The TypeScript of `src/macos`
   becomes the engine and the tool `macos`. The two judges did not see this point.
7. `tools link install` writes one mapping line per module for loose scripts, because a tsconfig mapping does not read
   `exports`. The codemod prints every old path it finds in launchd jobs and in the repositories from `tools link scan`.
8. The path globs in `.claude/rules/`, the scopes in `scripts/git/commit-scopes.ts` and the paths in
   `.github/workflows/ci.yml` move in the same pull request.
**Done when:** `bun scripts/ci/typecheck.ts --all` and `bun run test` pass, `bun run app:test` passes, no import through the alias
`@app` is left, `tools` lists the same names as before the move, and a planted import past a door fails in Bun and in the type
checker. After the merge, `tools vendor update` in Kalendora follows the renames without `--moved`.
**Effort:** large. Ask the owner for a day with few open branches before you start. Stop when the list above holds.
**Not in this package:** better code inside a module, fewer cycles (P5).

### P5: cycles to zero

**Owner files:** `src/engines/` (new), `src/hosts/` (new), `scripts/ci/check-package-boundaries.ts`
**Needs:** P4 (built)
**Handoff:** none
**Decisions:**
1. `ai` stands below `sessions`. Each harness has its own engine folder and implements the interface that `sessions`
   owns, so `sessions` imports no harness by name.
2. What other tools need from the hub becomes the engine `hub-client`. Today 35 imports go from tools into a host.
3. General code never imports a subject. The evidence lists the 74 imports to cut. Start with the four in
   `src/utils/cli/failures/record.ts` and `src/utils/git/worktrees.ts`: with them a copy of `cli` takes 708 files,
   without them 97.
4. At zero, the check needs no base commit any more. It then refuses every wrong direction and every cycle.
**Done when:** `bun scripts/ci/check-package-boundaries.ts` runs without `--base` and reports zero cycles, zero imports of a
host and zero upward imports, and a planted cycle fails.
**Effort:** large, and it splits well: one pull request per cut. Stop at zero.
**Not in this package:** changing what a module does.

### P6: the team repository uses `tools vendor`

**Owner files:** `src/vendor/README.md` (new); the rest is in a private repository that has its own sync script today
**Needs:** P3 (built), P4 (built)
**Handoff:** none
**Decisions:**
1. The private script stays until a dry run of both gives the same files. Then that repository deletes its script.
2. `tools vendor` is written new. No code, name or word list of the private repository comes into GenesisTools.
3. That script knows marked regions today. Each one becomes an owned file or a substitution before the switch.
**Done when:** `tools vendor update --dry-run` in that repository names no difference to the result of its own script, and
its tests pass on a machine without GenesisTools.
**Effort:** medium. Stop at the first equal dry run.
**Not in this package:** new features for that repository.

### P7: who notices

**Owner files:** `src/link/commands/scan.ts` (new), `scripts/ci/linked-imports.ts` (new), `.githooks/pre-commit`
**Needs:** P2 (built)
**Handoff:** none
**Decisions:**
1. A commit that removes or renames something a linked repository imports stops, and names the repository and the file.
   The hook reads the saved list and scans nothing. Ruled out: a check in CI, because CI does not have those repositories.
2. `tools link scan` writes the list. `install.sh` runs it, and `tools link status` says how old it is.
3. A missing list is no error for a stranger. The hook prints one line and goes on.
**Done when:** `bun run test src/link` passes with a scratch consumer: a commit that deletes an imported file is refused,
a commit that deletes an unused file goes through, and a missing list goes through with one line.
**Targets:**
- ideally under 200 ms in the hook; way: read one JSON file and the staged names; source: tool; if not: write the time
  into Progress and go on.
**Effort:** small. Stop when the three cases hold.
**Not in this package:** copies made by `tools vendor`; their `status` answers that.

### P8: the first public repository

**Owner files:** `LICENSE` (new), `README.md`
**Needs:** P2 (built)
**Handoff:** none
**Decisions:**
1. GenesisTools gets its license before a public repository asks people to clone it. Without a license nobody may use it.
2. The README of that repository holds the setup: clone GenesisTools, run `install.sh`, clone the repository, run
   `bun install`. A stranger needs about 300 MB of git history and 1.6 GB of `node_modules`.
3. The CI of a public repository clones the public GenesisTools fresh, so it shows code that is not on `master` yet.
**Done when:** `git clone`, `./install.sh` and `bun install` in that order work on a Mac user account that has never seen
GenesisTools, and `gh run list` shows a green CI run of that repository.
**Effort:** small. Stop after the first repository.
**Not in this package:** a smaller clone for strangers.

## Rules for the executor

- A package is done when its "Done when" holds and the gate passes. Tick it in the GitHub issue with the command, where it
  ran and the commit. Then start the next package.
- The gate of every package: `bun run test <touched folders>`, `bun run lint`, the typecheck, and
  `bun scripts/ci/check-package-boundaries.ts`.
- Work in a linked worktree from `origin/master`. Run `bun install` there once. Never run a bare `bun test`.
- Never run `bun link` or `tools link register` against the real Bun folder in a test. Set `BUN_INSTALL` to a scratch folder.
- A number shows a direction. It is a gate only where the package says so. When a target is out of reach, write the number
  and the reason into Progress and go on. Ask the owner about all limits in one question at the end.
- While you verify, fix a new thing only when it loses data, shows an invented fact or blocks the package. Each other thing
  is one line under "Seen, not fixed".
- The GitHub issue and Progress are the only lists. Make no second checklist.
- Each settled decision gets an ADR in `docs/adr/` in the pull request that builds it.
- Write each deviation from this file under "Deviations" with the reason. Change the interface freeze first, with a date.
- No name of a private repository, a company or a person goes into code, tests, commits or this file.
- After a compaction, read "Read this first after a compaction" before the next tool call.

## Decisions

- **D1 (open, blocks P1, P2, P3, P4, P5, P6, P7, P8):** build all of it in this order (recommended; the disadvantage is
  that P4 touches almost every import, so open branches must land first), or only P1 and P2 for now, or change a part first?
- **D3 (open, blocks P8):** which license does GenesisTools get? MIT is the short choice, and `darwinkit` uses it.
- **D2 (closed without an answer):** it asked whether the sync script of the private repository moves here. It does not,
  `tools vendor` is written new.

Decisions the planner made:

- `tools link` owns the names, the mapping and the list of repositories. The judged design said `tools doctor`, but that tool
  cleans disks and may not write as a diagnostic.
- The record of `tools vendor` also holds the hash of the written text. The check file for colleagues needs it.
- `update` stops at a hand edit, and the mapping has one line per module. Both came after the last scores of the judges.
- The order of P1 to P6 is the order of the judged design. P7 and P8 were text in that design and are packages here.

## Progress

## Seen, not fixed

## Deviations
