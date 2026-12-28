# Integrating a round: picks, gates, push, unified

Every push buys a paid review from each bot, so a PR gets one push per round with both commits. The unified branch is
pushed fast-forward only, never forced. Push only after the gates passed in the worktree you push from.

`integrate.ts --run <dir> --pr <N> --round <R> [--part a] [--post]` does the round in this order, and a second run
continues where the first one stopped: check the reply file, test, push the judged commit, post the summary and the
replies, record (`<run>/rounds/<name>.json`). A reply file with a problem stops it before anything leaves the machine
(exit 2); `--no-replies` pushes without posting. Gates on a normal push: the commit subjects and the tests of the PR's
files, because the push hook runs the rest. The push uses HTTPS with the `gh` credential helper, since an SSH
connection dies while a hook runs for minutes. Under `--no-push-hooks` it also runs Biome, lint-rules and the hook's
guards. When HEAD moved after the push, the newer commits belong to the next round.

## Stacked PRs

When one PR of the run is based on another's branch, push the parent first. Merge the parent into the child at the
start of the child's next round, so the child's workers see the parent's fixes; landing.md has the restack of merge
prep. Until then the child's diff shows the parent's new commits: say so in the report.

## Worktree mode (the default when disk allows)

The worker committed on its worktree `W`, detached at the PR head.

```bash
cd <W>
# correction commit here (exact paths), then the gates:
bun install --ignore-scripts && bun scripts/apply-patches.ts   # once per worktree; the typecheck fails without the patches
bun scripts/test.ts <the PR's test paths>
tsc-rs --noEmit -p tsconfig.json
bunx biome check <changed files>
bun scripts/ci/check-tool-commands.ts
bash scripts/ci/placeholder-check.sh
git push origin HEAD:refs/heads/<pr-branch>        # a rejected push: fetch, rebase onto origin/<pr-branch>, re-gate
```

The hooks are the gates (Biome, the typecheck, the subject rules, the personal-data probe): workers commit and the lead pushes
WITH them. The one exception is a stuck syspolicyd (one core at 100%), when the first launch of any new executable
hangs: a hook copy, a worktree's own `biome`, a fresh Swift test bundle. Prove it first with a brand-new two-line
`#!/bin/sh` script that does not return (`newExecutablesStall()` in `versions.ts` does exactly that). Only then: run
Biome from the main checkout's `node_modules/.bin/biome` on the worktree files, authorize the worker's commit with
`git -c hook.pre-commit.enabled=false -c hook.commit-msg.enabled=false commit`, check its subject with
`check-commits.ts`, and push with `integrate.ts … --no-push-hooks`. The scripts honour that flag only while the probe
still stalls, so the switch ends by itself when syspolicyd recovers. Swift tests wait: record them as NOT RUN, but
`bun .claude/skills/babysit/scripts/swift-typecheck.ts --package <dir>` still proves the Swift code compiles (every
target through `swiftc` alone, no binary launched; GenesisKit takes about two minutes). Use it also when another
session holds the one Swift build slot. Its `dump-package` step evaluates each manifest, which on a cache miss runs a new
program: save the dumps while that works and pass `--dump <package dir>=<file>` for the package and each local dependency. Hooks set in config ignore `core.hooksPath`: a by-hand replay (rebase,
cherry-pick, worktree add, which run no gate hook) uses `-c hook.<event>.enabled=false` per event, as `HOOKS_OFF` does.

Then in the main checkout (unified branch):
`bun .claude/skills/babysit/scripts/pick-unified.ts --branch <unified> <worker sha> <correction sha>`. It skips a
commit already there, resolves a version-only conflict in `.claude-plugin/marketplace.json` or
`plugins/genesis-tools/.claude-plugin/plugin.json` to the higher version, and aborts and lists any other conflict.
Give the listed ones to a free worker in a scratch worktree detached at the unified head (resolve keeping both sides,
plain `cherry-pick` each, never `-x`), check its tests and Biome, then fast-forward unified to it if unified has not moved.

This pick is the master's step in every variant, also when a brief lets the worker push its PR branch itself. Check
it with `bun .claude/skills/babysit/scripts/unified-behind.ts --branch <unified> origin/<pr-branch>` (exit 0: a merge of
the branch into unified would change no file; exit 1: it lists the files unified lacks, the commits that touch them and
the pick command; a file both sides changed in one place is printed and does not fail it). `land.ts` runs the same check
and refuses the landing; `--allow-unified-behind` lands anyway and needs its reason in the round summary.

## Unified mode

The worker committed on unified in the main checkout; the correction goes there too. Then:

```bash
git -c core.hooksPath=/dev/null worktree add --detach /tmp/cc/<project>/<session>/worktrees/pr<N> origin/<pr-branch>
cd /tmp/cc/<project>/<session>/worktrees/pr<N>
git -c core.hooksPath=/dev/null cherry-pick <worker sha>       # a conflict: keep the PR branch's lines plus the worker's change
git -c core.hooksPath=/dev/null cherry-pick <correction sha>
# the same gates as above, then the push
```

`git cherry-pick --abort` aborts the whole sequence; `--skip` drops one commit. Record every conflict and how you
resolved it: it goes into the report (#511's import line, 2026-10-14).

## After the push

The worker's scope and reply disposition come from `scripts/policy.ts`, as rendered by `fill-brief.ts`. A later-round
Medium or Low finding that waits carries the verdict `"deferred"` with its `reason`. The posting engine
(`src/github/lib/round`) never resolves the thread of a person, a refusal or a deferral, and never answers a thread
twice. Security findings and dedicated user reviews are always fixed.

- `git log --oneline origin/<pr-branch>..HEAD` is empty, and the push line names the old and new head.
- Read the threads again before you report: the bots answer the push (`round-ready.ts`).
- A commit that was rewritten on the way (a pick onto the PR branch) goes into the reply file with
  `--sha-map <old>=<new>`, and the summary range with `--range <old>..<new>`.
- Remove the worktree (SKILL.md, cleanup).
