# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

GenesisTools is a TypeScript CLI toolkit that runs on Bun, with no build step. A tool is a folder `src/<tool>/` holding `index.ts` or `index.tsx` (the tool name is the folder name), or a single `src/<tool>.ts` file. The `tools` executable lists them, or runs `tools <tool> [args]` through `bun run` with inherited stdio. Shared code lives in `src/utils/`, which is the `@genesiscz/utils` package.

## Area rules: read them before you work in an area

The detailed rules live in area files. Claude Code loads an area file by itself the first time you read, write or edit a matching file with the Read, Write or Edit tool, or view a single file with `cat`, `head` or `rg <pattern> <file>`. A search alone loads nothing (the Grep tool, `rg` over a folder, `cat` piped into another command), and the genesis-tools plugin's `area-rules` hook does not help there: it adds an area file only when a shell command writes into the area. So after a search, and in a harness without that plugin, check before you change code in an area, or answer a question about it from search results, that its area file is in your context. If it is not, read it yourself.

- Any TypeScript (`**/*.ts`, `**/*.tsx`): `.claude/rules/code.md`. Environment variables, Biome, code style, types, waits and polls. Diagnostics and irreversible operations (`doctor`, `probe`, `status`, `test` commands, `src/utils/ai/`, `src/utils/security/`): `diagnostics.md`.
- TypeScript under `src/` or `scripts/`: `.claude/rules/tools.md`. Tool structure and CLI patterns, the rules of the shared utilities in `src/utils/`, the core logging rules, spawning a tool or calling its library, ports, databases. Logging, console output, CLI tables and the day logs in full (`commands/`, entry points, `src/utils/logger/`, `src/utils/cli/`, `scripts/`): `logging.md`.
- Tests (`*.test.ts`), and before you add a test file: `.claude/rules/tests.md`.
- AI, accounts, secrets, cost, agent history (`src/utils/ai/`, `src/utils/security/`, `src/utils/agent-sessions/`, `src/ai-proxy/`, `src/ask/`, `src/claude/`, `src/codex/`): `.claude/rules/ai.md`.
- Reading a Claude, Codex or Grok transcript (hooks, the decision log, the hub, cmux, `src/claude`, `src/codex`, plugin hooks): `.claude/rules/agent-transcripts.md`. Every transcript fact is a required `NativeSessionReader` member that all three providers implement.
- Models and pricing (the catalog, the proxy ledger, Claude request rules, Codex and Grok model lists, the handoff-to rankings): `.claude/rules/models.md`. Where each model fact lives, and the checklist for a new model.
- Web UI (`*.tsx`, `src/*/ui/`, `src/dashboard/`, `src/dev-dashboard/`): `.claude/rules/web-ui.md`.
- A link to genesis.tools, Genesis Markdown or the hub, and plugin code that runs `tools` (`src/**`, `plugins/**`): `.claude/rules/genesis-links.md`. Such a link opens nothing on a Mac without the app, the router and its route; check with `tools genesis-tools probe` (or `routerLink()` / the mods plugin's `genesis.ts`) and write the fallback.
- Any UI, native or web, the widget schema and notifications: `.claude/rules/opinionated-settings.md`. A behavior a reasonable user could want another way (a sound, a popup, a flash, a placement, a hover tooltip, a timing) ships as a setting with your pick as its default.
- macOS app, notifications, privacy grants (`src/macos/`, `src/utils/macos/`, `src/notify/`): `.claude/rules/macos.md`. Window rules for the Swift app (`src/macos/GenesisTools/`): `.claude/rules/macos-app.md`; its host and optional parts (`Package.swift`, `Sources/GenesisTools/`, `Sources/Host/`, settings plug-ins): `macos-app-parts.md`; verifying it without a screen (`Tests/`): `macos-app-verify.md`.
- The personal-data probe and the git hooks: `.claude/rules/placeholder-check.md`.
- Browser automation (`src/chrome-devtools/`, `src/utils/chrome-devtools/`, which another repo vendors): `.claude/rules/chrome-devtools.md`. The plugin (`plugins/`, `.claude-plugin/`): `plugins.md`. CI, guards and git hooks (`.github/`, `scripts/ci/`, `.githooks/`): `ci.md`. Dependencies (`package.json`, `bun.lock`): `dependencies.md`.
- The GenesisKit markdown viewer and its git components (`GenesisKit/Markdown/`, `GenesisKit/Diff/`, the GenesisTools `--markdown` face): `.claude/rules/markdown-viewer.md` (two hosts and their installs, testing without the user's windows, line numbering, git option order).
- Compression (`src/utils/compress/`, `src/compress/`, `scripts/benchmarks/compress/`): `.claude/rules/compress.md` (Bun 1.3.13 reads only the first zstd frame through `node:zlib`, verify before removing, the 30% read budget, readers that open either form).
- One folder each: `.claude/rules/du.md` (`src/du/`, benchmarks before any change), `say.md` (`src/say/`, per-app profiles), `database.md` (`src/utils/database/`, `src/utils/storage/`, any `*migration*.ts`), `claude-sdk.md` (`src/utils/claude/`, Agent SDK types), `audio.md` (`src/utils/audio/`, `src/transcribe/`), `azure-devops.md` (`src/azure-devops/`, ADO API).
- `tools metrics` (`src/metrics/`, `src/utils/metrics/`, `scripts/benchmarks/metrics/`, the mods plugin's `hooks/metrics.ts`): `.claude/rules/metrics.md` (where the code is, the spool line contract, the dim-name guard, the native-code gate).
- `tools power`, its rules, detectors and the names of background work (`src/power/`, `src/utils/power/`, `src/*/power.ts`): `.claude/rules/power.md` (a fact or a condition is one file and one row, a condition key is on disk, what asks writes nothing, the exit codes of `tools macos battery gate`).
- `tools pool` (`src/pool/`, `src/utils/pool/`): `.claude/rules/pool.md` (a kind is one row, every fault runs the command, the front imports modules only, `bunProgram()` for a saved path).
- Status modes of the Bash diff hooks, watch drivers and the worktree service (`src/agents/lib/hooks/diff/status/`, `src/utils/fs/watch-driver/`, `src/utils/genesis-tools/worktree/`): `.claude/rules/hook-status-modes.md` (a mode or a driver is a file and a table row, the default must not change, unavailable is never empty, the benchmark).

A new rule goes into the area file it belongs to, or into a new `.claude/rules/<topic>.md` with a `paths:` list of globs. Do not add a CLAUDE.md to a subfolder: one rule file can cover several folders, and one folder can have several rule files. Only the sub-apps with a root of their own keep one (`apps/eve/`, `DevDashboard/mobile/`, `src/dashboard/apps/web/.claude/`). Only a rule that every session needs, whatever it touches, goes into this file.

## Shared code: look before you write, move before you copy

A helper that two tools need lives once, in `src/utils/`. The package rules of that folder are in `.claude/rules/tools.md` (Utility Convention). This section is about the decision.

1. **Look before you write.** Before a helper that is not about your tool's own subject (parsing, geometry, text, time, a CLI or OS wrapper), search every tool, not only `src/utils/`:
   - `tools ts skeleton src --exported --top-level | rg -i '<noun or verb>'` lists every exported name of the repo in about 3 seconds. Search by what the code does (`cluster`, `region`, `debounce`), not by the name you would give it.
   - `rg -l '<library, binary or file format>' src -g '*.ts'` names the tools that already use the same library, spawn the same binary or read the same file. Read their `lib/` before you write yours.
   - After you wrote it: `tools ts refactors <your paths> src/utils --include shadowed,duplicates` reports a private copy of something that is already exported.
2. **Found in another tool's folder: move it, never copy it.** Move the pure part to `src/utils/<area>/` with its tests, and leave a re-export in the old module so no caller changes. Then run `bun scripts/ci/check-package-boundaries.ts`. Example (PR #822): `ImageCompare` needed `clusterMask` from `src/control/lib/diff-regions.ts`, so it moved to `src/utils/image/regions.ts` and `diff-regions.ts` re-exports it.
3. **That move is in scope without asking** when all of this holds. Otherwise stop, name what you would move and why, and ask.
   - The code is pure, or it has tests that move with it. It moves as it is: rename only what the move forces, and no behaviour change rides along.
   - Every caller works in the same commit, through the re-export or an updated import.
   - It is one area and under about 300 moved lines. It does not change a public interface, a saved JSON shape or a CLI flag.
   - The moved code obeys the `src/utils/` rules: no `@app/*` import, Windows paths, no tool name in its names.
   - The commit title names the move. It is never the start of a cleanup of the old tool.
4. **New tool code: split it while you write it.** A function belongs in `src/utils/` when you can say what it does without the tool's name, and it takes plain data (strings, paths, buffers, typed arrays) instead of the tool's config or state. Commander wiring, prompts, output text, the tool's own config keys and the order of its steps stay in the tool.
   - When a tool is done, read `tools ts skeleton src/<tool>/lib --exported` and ask of each line: "would another tool call this?" A `lib/` file where most lines pass belongs in `src/utils/`.
   - Two smells: a `lib/` that is larger than the tool's `commands/`, and a test helper that had to import from another tool's `lib/`.
5. **Do not generalise ahead of a caller.** Move what exists and is needed twice, or what is generic by nature (a format parser, a geometry function). Do not add a parameter "for other tools" that no caller passes.

## Design skills: load them before you decide a shape

- `performance` (`.claude/skills/performance/`): "slow", "burns CPU", "the Mac is loaded".
- `ux` (`.claude/skills/ux/`): "the UI looks wrong", "it jumps", "the error is unreadable".
- `architecture` (`.claude/skills/architecture/`): before you add a config key, a field of a saved JSON shape, a CLI flag set, a branch on a provider or harness name, or a second implementation of anything. It names the axis to nest by, the loader migration, and the interface plus exhaustive table that replaces name branches.
- `balanced-coupling` with `review`: a design review of a new or growing area, a decision to split or merge modules, or "why is this change so expensive?".
- `api-and-interface-design`: a new public interface (an `@genesiscz/utils` export, an MCP tool, an HTTP route), a saved JSON shape, a CLI flag set, or a deprecation.
- `balanced-coupling`, `review` and `document` are CC BY-NC-SA 4.0, so they live only in the main checkout's `.claude/skills/` and are not committed. In a worktree, read them in the main checkout (the first path `git worktree list` prints), at `.claude/skills/<name>/SKILL.md`.

## Running tools

```bash
tools                       # interactive tool picker
tools <tool-name> [args]    # run one tool
tools <tool-name> --readme  # print its README
```

- 🛑 `tools` on PATH runs the MAIN checkout. In a worktree, run `./tools <tool-name> [args]` from the worktree root: it runs the worktree's code through the app launcher, so privacy grants and preloads still apply. From code, start a tool with `execTool` / `execToolInteractive` from `@genesiscz/utils/cli`, never with `Bun.spawn(["tools", ...])`.
- End-of-task notification: `tools say "<task> done" --app claude`. Voice and volume come from the saved `claude` profile.

## Tests

- **Use `bun run test` (or `bun scripts/test.ts <paths>`), never bare `bun test`.** In a worktree, bare `bun test` fails across a hundred unrelated files because of a partial `node_modules/`; the wrapper repairs the dependency tree first.
- A run that stops making progress is killed after 15 minutes and prints `[test] suite STALLED` instead of `[test] suite complete`. A killed run is never a finished one.
- Tests never use real account names, emails or orgs. Use invented fixtures (`work`, `personal`, `alice@example.com`).
- Read `.claude/rules/tests.md` before you add a test file: every new file costs CI runner time before it asserts anything.

## Before every `git push`: the personal-data probe

Run `bash scripts/ci/placeholder-check.sh`. The pre-push hook runs it first, and a hit blocks the push. Its needle list is local only (`~/.genesis-tools/placeholder-check/markers.txt`): never copy it into the repo, tests, commit messages or this file. Details: `.claude/rules/placeholder-check.md`.

## 🛑 Hard rules for agents working in an isolated worktree

Every teammate/subagent given its own worktree MUST, before ANY other work:

1. **Verify the base commit.** Isolated worktrees are often cut from `origin/master`, NOT the campaign/feature branch you were briefed on. Run `git log --oneline -1`; if the briefed base commit is not an ancestor, `git fetch origin <branch> && git reset --hard <base-sha>`. Building on the wrong base silently invalidates every anchor in your brief.
2. **Run `bun install` in the worktree.** A worktree without its own `node_modules` resolves imports against the MAIN repo's dependency tree and fabricates failures that look like "the branch broke the world" (verified repeatedly; see also Tests above). Install once, yourself: `./tools` never installs by itself in a linked worktree (`TOOLS_AUTOINSTALL=1` opts in), because every fresh install writes new native binaries that macOS checks at their first start, and with several worktrees that check queued for minutes (2026-10-14).
3. **Never bare `bun test`** — always `bun run test` (the wrapper repairs the dependency tree first).

Skipping any of these has cost real sessions hours; there are no exceptions.

## Data and side effects

- `~/.genesis-tools/claude-history/index.db` holds Claude, Codex and Grok history, plus historical `usage_snapshots` and `spend_snapshots`. Never remove it as a disposable cache, never clear observation tables during a history rebuild, and never run unscoped history SQL across providers.
- A diagnostic (`doctor`, `test`, `probe`, `health`, `check`, `status`, `list`, `show`, `--dry-run`) never mutates durable state and never spends a single-use credential such as an OAuth refresh token. Details: `.claude/rules/code.md`.
- An empty result from a permission-gated tool (Calendar, Reminders, Contacts, Full Disk Access) is never proof of empty data. Run `tools macos permissions` first: it exits 1 while a grant is missing.
- When a tool misbehaves, read `~/.genesis-tools/logs/<today>.log` (day-stamped pino JSON) and `rg` it for the tool name or the error before you form a hypothesis. Only today and yesterday stay plain: the daily pass stores an older `<date>.log`, `<date>-profiling.log` and `<date>-failures.jsonl` as `<name>.zst` (seekable zstd). Read an older day with `tools genesis-tools logs day|failures|profile --since <date>`, `tools compress cat <plain name> | rg <pattern>` (the plain name finds the `.zst`), or `rg -z <pattern> <file>.zst` (needs the `zstd` CLI). Failed runs of every tool (usage errors, thrown actions, crashes, non-zero exits, with the agent, session and model that ran them) are in `<today>-failures.jsonl`: read them with `tools genesis-tools logs failures`, `logs show <id>` and `logs usage`.

## Git branch mechanics

`tools git merged` decides merged-ness (by content: squash, rebase and recompose all fool git's own checks); `tools git rebase-cascade` moves a parent with its children; `tools git base` names the base branch and the rule that chose it; `tools git config` reads the per-repo `genesis-tools.config.json`. The `gt:git` plugin skill is the guided workflow on top. Typed git output for any tool: `createGit()` readers and the `porcelain` bundles in `src/utils/git/porcelain.ts`; never re-parse `status` or `for-each-ref` by hand.

- **Commit messages:** a title line only, no per-file breakdown in the body, focused on the why.
- **Commit scopes follow one vocabulary**: `(GenesisHub, widgets)`, `(GenesisHub, settings)`, `(GenesisKit)`, `(GenesisKit, permissions)`, `(Clicky)`, `(skills, ux)`, `(scripts, native)`, `(ai, history)`, `(dashboards, dev-dashboard)`, `(tools)` for many areas; no PR number in a subject except `fix(<areas>): #485 followup - …`. The rules live in `scripts/git/commit-scopes.ts`; the `commit-msg` hook prints the corrected subject, and `bun scripts/git/check-commits.ts origin/master..HEAD` checks a branch.

## Installation & Setup

```bash
# Initial setup (requires Bun)
bun install && ./install.sh
source ~/.zshrc  # or ~/.bashrc

# The install script adds GenesisTools to PATH by modifying shell config files
```
