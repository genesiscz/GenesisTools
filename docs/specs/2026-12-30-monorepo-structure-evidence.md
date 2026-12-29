# GenesisTools structure: the evidence

Belongs to [the build spec](2026-12-30-monorepo-structure.md). Facts, experiments and rejected alternatives. Written 2026-12-30
in Claude Code session `7ac855fd-cd5e-4ab9-a601-04ebeae37496` (gt-monorepo).

"At `3e2f8bc6e7`" means measured on 2026-12-30 on that commit of `master`. Everything else has its own date.
The counts of imports come from a text search with `git grep`, not from the TypeScript compiler.

## The truth table

| Claim | State at `3e2f8bc6e7` | How to check |
|---|---|---|
| The boundary check only warns about imports between tools | holds, 1,318 warnings, tests included | `bun scripts/ci/check-package-boundaries.ts` |
| A second check refuses a new pair of tools, and recommends `src/utils` | holds, `roster-tool-dependency-added` | `scripts/ci/rosters/tree.ts` |
| `src/utils/package.json` has 132 `exports` entries, written by hand | holds | `jq '.exports \| length' src/utils/package.json` |
| `src/utils` has 92 npm dependencies | holds | `jq '.dependencies \| length' src/utils/package.json` |
| Only `src/utils` is a workspace package | holds | `jq .workspaces package.json` |
| `install.sh` registers no package name | holds | `rg 'bun link' install.sh` finds nothing |
| `src/tools` is free for the new tree | **changed**: it is the tool `tools` | `ls src/tools` |
| `@genesiscz/tools` is free for `src/tools` | **changed**: the repository root has that name, and a plugin finds the checkout by it | `package.json`, `plugins/genesis-tools/lib/locate-genesis-tools.ts` |
| `tools doctor` can report and repair links | **changed**: it cleans disks, and a diagnostic may not write | `src/doctor/README.md`, `.claude/rules/diagnostics.md` |
| `src/macos` is TypeScript | **changed**: 1,426 Swift files in four packages, and 216 TypeScript files | `git ls-files 'src/macos/*.swift' \| wc -l` |
| The whole repository works as a git dependency | **changed**: Bun stops at `xlsx@file:vendor/xlsx-0.20.3.tgz` | the install test below, 2026-12-29 |
| GenesisTools has a license | **changed**: it has none | `ls LICENSE*` |

## The growth

| Date | Commit | Lines in `src/utils` without tests | Imports from one tool into another, without tests | Pairs of tools |
|---|---|---|---|---|
| 2026-08-31 | `9f9f8fd256` | 96,106 | 221 | 40 |
| 2026-10-30 | `ece2bac113` | 228,770 | 614 | 109 |
| 2026-12-29 | `3e2f8bc6e7` | 457,779 | 957 | 168 |

- Those 957 imports reach 453 modules. 371 of the modules have exactly one other tool as user, 29 have three or more.
- 35 imports in 14 pairs go from a tool into a host (`hub`, `dev-dashboard`, `node-repl`, `genesis-tools-mcp`). 45 go
  between hosts.
- 30 tools form one import cycle. Without the imports of hosts it has 24.
- Inside `src/utils`, 83 top-level folders and files form one import cycle.
- General code is 589 files with 121,024 lines and 33 npm packages. The rest of `src/utils` is AI (159,422 lines),
  products (90,884), clients (51,390) and UI (35,585). The split into groups is the author's.
- 74 imports in 42 files go from general code into the other groups. The list is at the end. Four of them, in
  `src/utils/cli/failures/record.ts` and `src/utils/git/worktrees.ts`, decide the size of a copy: with them `cli` takes
  708 files and `git` 728, without them 97 and 123.
- Import lines by alias: `@app` 10,551, `@ui` 1,127, `@ext` 92, `@ask` 81. The package name `@genesiscz/utils`: 22,797.
- 295 tracked files outside `src/` and `docs/` name a path below `src/utils`, `src/hub`, `src/macos`, `src/meetings` or
  `src/work`.
- 1,584 of the 2,633 commits in 90 days that touched `src/utils` also touched a tool (2026-12-29, on the unified branch).

## The experiments (2026-12-29, Bun 1.4.2)

Each ran in an empty folder. The tests with `bun link` had `BUN_INSTALL` set to a scratch folder.

| Test | Result |
|---|---|
| `bun link` in GenesisTools, then `"link:@genesiscz/utils"` in a consumer | loads in Bun, in the loader of Pi (jiti 2.7.0), in a Vite build and in the Vite dev server |
| The link after `install`, `install --frozen-lockfile`, `add`, `update` | stays, and `bun.lock` holds no path |
| `bun link` in a second checkout | takes over the name without a message; consumers follow at their next `bun install` |
| No registration | `bun install` stops with "failed to resolve"; a `preinstall` hint does not run before that |
| One `exports` line per module | an import past the door fails in Bun and in the type checker; a relative path still gets through |
| `link:` with the `exports` of today | `shell/quote` is not found in Bun, and the loader of Pi fails on `ai/catalog/efforts` |
| `link:` with a complete list | works in Bun, Pi and Vite; plain Node fails on imports without a file extension |
| A tsconfig mapping | works for loose scripts in Bun; not in the loader of Pi, not in the Vite dev server; does not read `exports` |
| The whole repository as a git dependency | fails at `xlsx@file:vendor/xlsx-0.20.3.tgz` |
| A git dependency on a branch that moved | Bun serves the old commit from its cache |
| Copied files with rewritten imports, 8 entries | all 8 load |
| A packed `@genesiscz/utils` with raw TypeScript | works in Bun, Pi and Vite; plain Node refuses TypeScript in `node_modules` |
| A `node_modules` folder above a loose script, also an empty one | turns off Bun's auto-install for that script |

Not tested: GenesisPi and GenesisPlayground themselves, an install through GitHub, a second Mac.

## The alternatives and their scores

Three scores from 1 to 100 for the architecture and the daily life with it: **O1** is the author (Opus 5.6), **O2** a judge on
Opus 5.6, **F** a judge on Fable 5.2. The work to get there does not count, by the owner's rule. 90 means "build exactly this".

### The chosen design

| Part | O1 | O2 | F |
|---|---|---|---|
| The tree | 93 | 93 | 90 |
| The import rules | 94 | 94 | 92 |
| The link by name | 93 | 89 | 89 |
| The copy command | 90 | 91 | 86 |
| Who notices | 88 | 90 | 89 |
| **Overall** | **92** | **92** | **90** |

Both judges accepted it. The risk that O2 named: a tsconfig mapping does not read `exports`, so its lines go stale. The risk
that F named: without marked regions an update could overwrite a local edit. The spec answers both.

### Where the code lives

| Design | Tree | O1 | O2 | F | Why not |
|---|---|---|---|---|---|
| Engines, tools and hosts, UI among the engines | `src/{utils,engines,tools,hosts}` | 91 | 88 | 87 | "Several users makes an engine" splits a product from its core. UI is no engine. |
| A shared folder next to utils | `src/{utils,shared}`, tools flat | 86 | 73 | 78 | "Shared" says who uses the code, not what it is. It has no doors and becomes the next utils. |
| A package for each layer | `packages/{utils,engines,ui,tools}` | 70 | 56 | 72 | More dependency lists to keep true, and nobody installs the layers separately. |
| One utils folder with a list | as today, plus a list of general folders | 74 | 58 | 68 | The most important line is visible only in a list. |
| About 25 domain packages | `packages/*` | 22 | 18 | 20 | Package borders run through the code that changes together most. |

### Repositories that may need a clone

| Way | O1 | O2 | F | Why not |
|---|---|---|---|---|
| `bun link` by name (chosen) | 93 | 88 | 84 | One global name per Mac: the last `bun link` wins. So only the main checkout registers. |
| A relative path | 62 | 64 | 79 | Every stranger must use the same folders. |
| A git submodule | 48 | 42 | 48 | A second clone and a second install in each repository. |
| npm with a release command | 52 | 38 | 58 | A release and a second factor for each change. The owner refused it. |
| Copies in the public repository | 50 | 52 | 55 | Old code in public, updated by hand. |

These are the scores of the round before the last one. The last round scored the link at 93, 89 and 89.

### Repositories that must work without GenesisTools

| Way | O1 | O2 | F | Why not |
|---|---|---|---|---|
| One copy command for all (chosen) | 88 | 85 | 86 | The last round scored it at 90, 91 and 86. |
| A small command, the team repository keeps its own | 78 | 60 | 72 | Two programs merge the same copies and learn the same lessons twice. |
| As today | 45 | 33 | 35 | Hand copies have no base, so nobody can merge them or see their age. |
| Bundled files | 15 | 9 | 15 | Nobody can review or fix a bundle. |

### What changed in the negotiation

- **npm for public repositories:** in at first, with one release command. Out, by the owner.
- **`src/shared` or a list:** all three had counted the move as a cost. Without that cost, own folders win.
- **Names:** one root package (O1), one wildcard (F), four names with a wildcard (O2). Four names with one line per module won,
  because then Bun holds the door.
- **The alias `@app`:** relative inside a module, the package name across modules (O2).
- **Cores of meetings and work:** engines at first, because several tools use them. They go home into their tools (O2, F).
- **Moved files:** a list of moves in GenesisTools (O1) lost to git's rename detection plus one question (O2, F).
- **Worktrees:** no early version saw that a worktree takes over a linked name (O2, F).

## The placement proposal for P4

From folder names, user counts and the placing rule. Nobody read these folders file by file, so P4 reviews the list first.

- **Hosts:** `hub`, `dev-dashboard`, `node-repl`, `genesis-tools-mcp`.
- **Tools:** every other folder of `src/` with an `index.ts` or `index.tsx`, and every single file `src/<tool>.ts`.
- **No index file today, decide one by one:** `voice-memos` (only a README), `log-viewer`, `claude-history-dashboard`.
- **UI, from `src/utils`:** `ui`, `WebView`, `devtools`. Check first whether `DashboardApp` is safe in a browser.
- **Engines, from `src/utils`:**
  - `ai`: `ai`, `ask`
  - `sessions`: `agent-sessions`, `session-changes`
  - `harnesses`: `claude`, `codex`, `grok`, `harness`, `providers`
  - `agents`: `agent`, `agents`
  - `recording`: `recording-editor`, `screen-recorder`
  - `audio`: `audio`, `transcribe`
  - `genesis-tools`: `genesis-tools`, `GenesisTools`, `app-links`
  - under their own name: `agent-harness`, `macos`, `github`, `gitlab`, `chrome-devtools`, `browser-extension`,
    `browser-router`, `cmux`, `t3code`, `telegram-bot`, `notifications`, `obsidian`
- **Home into a tool, from `src/utils`:** `meetings`, `work`, `music`, `clarity`, `jenkins`, `azure-devops`,
  `debugging-master`, `eval-engine` (to `eval`).
- **Decide with the placing question:** `rm` (9 users), `metrics` (3), `daemon` (2), `services` (2), `widget` (4),
  `publish` (2), `audit` (2), `log-session` (5), `review-text` (2), `repo-context` (1), `mobile` (2),
  `device-pairing` (2).
- **General code:** everything else in `src/utils`.

The user counts are tools under `src/` that import the folder, without tests, at `3e2f8bc6e7`.

**The product folders for P1.** A new file in one of these is refused until P4: `work`, `meetings`, `recording-editor`,
`screen-recorder`, `rm`, `music`, `review-text`, `eval-engine`, `repo-context`.

## The 74 imports from general code into the other groups

Paths are relative to `src/utils`. "Type only" disappears at run time, "loaded later" is a dynamic import.

<details>
<summary>The list at `3e2f8bc6e7`</summary>

- `bun/preload-test-sandbox.ts` to `agent/identity/terminals.ts` (value)
- `bun/preload-test-sandbox.ts` to `providers/session-paths.ts` (value)
- `bun/preload-test-sandbox.ts` to `ai/config/AiConfigStore.ts` (loaded later)
- `cli/failures/caller.ts` to `agent/identity/index.ts` (value)
- `cli/failures/caller.ts` to `agent/identity/record-facts.ts` (value)
- `cli/failures/caller.ts` to `agent-sessions/readers/claude-locate.ts` (value)
- `cli/failures/caller.ts` to `agent/context.ts` (type only)
- `cli/failures/record.ts` to `agent/context.ts` (type only)
- `cli/failures/record.ts` to `agent/identity/record-facts.ts` (type only)
- `compress/daily-pass.ts` to `metrics/service-client.ts` (value)
- `compress/daily-pass.ts` to `rm/config.ts` (value)
- `compress/daily-pass.ts` to `rm/disk-reserve.ts` (value)
- `compress/daily-pass.ts` to `rm/keepalive.ts` (value)
- `compress/daily.ts` to `agents/objects/maintain.ts` (value)
- `compress/transparent-config.ts` to `providers/session-paths.ts` (value)
- `config/migrations/2026-04-07-migrateAI.ts` to `ai/config/migrate.ts` (type only)
- `git/base-detect.ts` to `genesis-tools/tools/system.ts` (value)
- `git/worktree-backup.ts` to `genesis-tools/tools/system.ts` (value)
- `git/worktrees.ts` to `agent-sessions/provider.ts` (loaded later)
- `git/worktrees.ts` to `ai/providers/alias-list.ts` (loaded later)
- `macos/apple-calendar.ts` to `genesis-tools/tools/system.ts` (value)
- `macos/full-disk-access.ts` to `genesis-tools/capability/needs.ts` (value)
- `macos/full-disk-access.ts` to `genesis-tools/tools/system.ts` (value)
- `macos/genesis-app.ts` to `genesis-tools/index.ts` (loaded later)
- `macos/notifications-app.ts` to `genesis-tools/capability/needs.ts` (value)
- `macos/notifications-app.ts` to `genesis-tools/tools/system.ts` (value)
- `macos/notifications.ts` to `notifications/ledger.ts` (value)
- `macos/ocr-boxes.ts` to `image/dimensions.ts` (value)
- `macos/testing/app-need.ts` to `genesis-tools/actions/state.ts` (value)
- `macos/testing/app-need.ts` to `genesis-tools/capability/generated/app-surface.ts` (type only)
- `macos/testing/app-need.ts` to `genesis-tools/capability/needs.ts` (type only)
- `macos/tts.ts` to `ai/tasks/facade.ts` (loaded later)
- `macos/voice-capsule-feed.ts` to `ai/stt/index.ts` (value)
- `macos/voice-capsule.ts` to `ai/stt/index.ts` (value)
- `macos/xcode.ts` to `genesis-tools/tools/system.ts` (value)
- `process/classify.ts` to `agent/hosts/copilot.ts` (value)
- `process/classify.ts` to `ai/providers/alias-list.ts` (value)
- `process/classify.ts` to `ai/providers/harness-index.ts` (value)
- `process/classify.ts` to `agent/context.ts` (type only)
- `profile/profile.ts` to `GenesisTools/index.ts` (value)
- `prompts/p/opentui-backend.ts` to `tui/prompt-store.ts` (value)
- `prompts/p/opentui-backend.ts` to `tui/prompt-store.ts` (type only)
- `repl/discovery.ts` to `api-descriptor/index.ts` (value)
- `repl/show.ts` to `image/detect-format.ts` (value)
- `repl/toolset.ts` to `api-descriptor/index.ts` (value)
- `repl/toolset.ts` to `api-descriptor/index.ts` (type only)
- `repl/toolsets/editor.ts` to `api-descriptor/index.ts` (value)
- `repl/toolsets/editor.ts` to `recording-editor/editor.ts` (value)
- `repl/toolsets/editor.ts` to `recording-editor/plan.ts` (value)
- `repl/toolsets/editor.ts` to `recording-editor/source.ts` (value)
- `repl/toolsets/editor.ts` to `screen-recorder/library.ts` (value)
- `repl/toolsets/recorder.ts` to `api-descriptor/index.ts` (value)
- `repl/toolsets/recorder.ts` to `genesis-tools/tools/system.ts` (value)
- `repl/toolsets/recorder.ts` to `screen-recorder/control.ts` (value)
- `repl/toolsets/recorder.ts` to `screen-recorder/frame-output.ts` (value)
- `repl/toolsets/recorder.ts` to `screen-recorder/live.ts` (value)
- `repl/toolsets/recorder.ts` to `screen-recorder/microphone.ts` (value)
- `repl/toolsets/recorder.ts` to `screen-recorder/start.ts` (value)
- `repl/toolsets/recorder.ts` to `screen-recorder/types.ts` (type only)
- `search/drivers/orama/index.ts` to `ai/tasks/Embedder.ts` (type only)
- `search/drivers/sqlite-fts5/index.ts` to `ai/tasks/Embedder.ts` (type only)
- `search/stores/qdrant-vector-store.ts` to `docker/qdrant.ts` (loaded later)
- `search/stores/sqlite-vector-store.ts` to `genesis-tools/tools/system.ts` (value)
- `search/types.ts` to `ai/tasks/Embedder.ts` (type only)
- `security/MasterKey.ts` to `genesis-tools/tools/ai.ts` (value)
- `security/SecretStore.ts` to `genesis-tools/tools/ai.ts` (value)
- `security/vault-admin.ts` to `genesis-tools/tools/ai.ts` (value)
- `terminal.ts` to `agent/identity/terminal.ts` (value)
- `terminal.ts` to `cmux/caller-enricher.ts` (value)
- `terminal/visible-run.ts` to `cmux/lib/place.ts` (loaded later)
- `terminal/visible-run.ts` to `cmux/open-command.ts` (loaded later)
- `transclude/kinds/image.ts` to `image/attachments.ts` (value)
- `ts/sourcemaps/find-commit.ts` to `genesis-tools/tools/system.ts` (value)
- `ts/sourcemaps/sentry-config.ts` to `providers/session-paths.ts` (value)

</details>
