# Landing: one PR, a stack, or a train

Open this file before any merge, rebase or restack. Landing is off unless the user approves it in their own words.

## Land a PR in master (only with the user's explicit approval)

Off unless the user approves it in their own words for this run ("drive the PRs into master"), and
only for PRs the run owns: never another session's PR, never the integration branch. Ask once, early, and keep
running review rounds while the question is open: a missing answer never blocks a round, it only means no merge.

A PR lands when all hold: the list in "Before you call a PR ready" below passes; the rounds followed the round policy
(SKILL.md step 3.5), which sets no minimum count; every finding required by the derived policy is fixed and judged (every valid security finding and all
dedicated-review findings included), so no critical, major or high finding is open; every reviewer that is expected reviewed
the PR once (the merge bar, step 3.5); a reply on every thread that needs one (SKILL.md step 7, replies); CI green on the landing tree; its base is master or a parent the run merges first (a PR stacked on another session's branch
waits for that branch). Merge without waiting for the review of the last judged fix. Policy-deferred Medium/Low
threads may remain OPEN. In an unattended land-it job a red CI, an open
Critical, Major or High, a conflict or a failing test is the next task (within the round limit of step 3.5: after the last
round, list the open findings and ask before another round; a valid security finding is still fixed), never a reason to park the PR with a note (the user,
2026-10-05: "you just resolve the issues and iterate until ur able to drive it to master"); keep the guardrails
(`tools github merge` only, no bypassed check, no paid CodeRabbit usage). Then the recipe below, which
`bun .claude/skills/babysit/scripts/land.ts --run <dir> --pr <N> --merge` runs as one command (without `--merge` it
only prepares and prints the squash; every git call is an argument array, because a hand-typed
`--force-with-lease=$B:c1a…` in zsh read `:c` as a modifier and pushed without the lease). `--merge` refuses red or
unknown CI, a request for changes, an open thread that declares critical, high, major or security, and a person who
waits for an answer; `--ci-seen "<what ran>"` is the way out for a head without CI, `--ack <id>` for a review body or a
PR comment you read and settled:

**CI after a rewrite.** Wait for CI only when the code changed. After an operation that keeps the final tree
byte-identical (a squash, a reword, a restack whose tree equals the reviewed one) you may push and merge without the
new run when the previous head was green on every required check and the local checks pass on the new head. Say so in
the report. A recommitted stacked branch also gets a file-set check: `git diff --name-only <base> <head>` before and
after must list the same files.

After every landing, merge master into unified in the checkout that has it (`git merge origin/master`), also after a
squash: unified then holds what landed, and its merge base with master stays fresh. A merge base that is a week old
turns the same merge into hundreds of conflicts.

0. Optional, only when asked for a PR: a commit limit (for example "10 commits max" for a handed-over PR). It is not
   a rule for every PR. Regroup a longer history into thematic commits with exactly the same final tree
   (`git diff <old head> <new head>` prints nothing), reset to the PR's fork point (`git merge-base HEAD origin/master`),
   never to a moved `origin/master`; then `land.ts … --max-commits <n> --head <regrouped sha>` refuses more than
   asked. Contiguous segments regroup without a conflict through `git commit-tree "<segment end>^{tree}" -p <prev>`;
   `--head` refuses a regroup whose tree differs from the PR head's. Add `--squash` when the user asked to squash-merge.
1. Squash the review commits (the `#<N> followup` ones on top of the feature commits) into one
   `fix(<scopes>): #<N> followup - address PR review (<k> commits)` whose body lists each squashed subject; prove the
   tree is identical (`git rev-parse HEAD^{tree}` before and after) and run `bun scripts/git/check-commits.ts
   origin/master..HEAD`.
2. After any restack that resolved a conflict, run `bun .claude/skills/babysit/scripts/restack-verify.ts --branch
   <name>=<oldHead>..<newHead> --old-base <oldBase> --new-base <newBase> --reference <integration-ref>` for every
   restacked branch before any push. Restore every DROPPED, CHANGED or ADDED file (ADDED: only the restacked range
   changes it) from the pre-restack version or the integration branch, then verify again. A verdict that ends in
   "(equals reference)" matches the integration branch and passes. ABSORBED passes too: the old patch applies in
   reverse to the new base, so the base already holds the change; never restore such a file from an older snapshot. On 2026-11-05,
   whole-file conflict resolution lost review fixes in three PRs: a monitor test import, six mobile files, and three
   e2e files. This check compares each PR's own file patches to expose those losses.
   Push with `--force-with-lease=<branch>:<old head>`. An identical tree on a green head needs no new CI run
   ("CI after a rewrite" below); a rebase that resolved a conflict is new code: rerun CI and judge it. Do not wait for the
   review of the last judged fix; the per-thread replies still hold.
3. `git fetch origin <branch>` in the main checkout (`tools github merge` compares against the local remote ref and
   refuses a "moved" branch otherwise), then `tools github merge --rebase <N>`. Stacks merge bottom-up; the tool
   retargets dependents.
   🛑 Never push the head of a PR whose GitHub base is `master` on top of commits master does not hold yet (#717,
   2026-11-05). GitHub stores a PR's base commit at the head push and moves it only when the base branch changes, so
   that PR's merged page keeps every commit under it (#717: 735 files, 3 its own; #705, #719 and #723 the same), and a
   merged page cannot be repaired. Before a batch push of a rebased train, retarget each such PR to the branch it now
   sits on (`gh pr edit <N> --base <parent branch>`), or push it only after master holds everything under it.
   Merging PR by PR with the tool is safe: it restacks the head onto the master that holds the PR below, pushes,
   then fast-forwards. After each merge, check that `gh api repos/<owner>/<repo>/pulls/<N> --jq .changed_files`
   counts only the PR's own files (`gh pr view --json files` stops at 100).
4. Check `gh pr view <N> --json state`: a restacked merge can leave the PR OPEN (#501, 2026-10-15). Log a `note`
   event with the merge SHA, and list every PR that did not land with its reason in the report.

### Stacks: merge the parent in during the rounds, rebase the stack once to land

The user decided this on 2026-11-10. The 2026-11-05 train rebased stacked branches during
the rounds and lost review fixes in #733, #735 and #738; a merge commit replays nothing, so nothing can be dropped.

1. **During the rounds, never rebase a stacked branch.** When a parent's round is pushed, merge the parent's new head
   into each direct child with a merge commit (`git merge --no-edit origin/<parent>` in the child's worktree,
   conflicts through `conflicts.ts`), down the whole stack. Do it at the start of the child's next round, so the merge
   rides the child's one round push. No force push; the threads and SHAs stay, and the child's fixes are written
   against the parent's fixed code.
2. **To land, rebase the whole stack once, bottom-up, onto the current master.** Record every branch's old head first.
   The bottom PR: `restack.ts --wt <wt> --onto origin/master`. Each child: `restack.ts --wt <wt> --onto <its parent's
   new head> --upstream <its parent's old head>` (the last parent head it merged). The rebase drops the merge commits
   and replays only the child's own commits; a conflict a merge commit resolved comes back, so resolve it the same way.
   Then `resolve-same.ts`, and `restack-verify.ts --reference <the child's pre-rebase head>` per branch: the old head
   holds every fix of the child, so every dropped or changed file is a loss to restore before the push. It does NOT
   hold the new base's changes: a resolution that restored the child's old copy of a file master also changed passes
   as "equals reference". For each file in both `git diff <old base>..<new base>` and the child's own diff, compare
   the result with the new base too (`git diff <new base> -- <file>` must show only the child's lines) before the push.
3. **Push bottom-up, one branch at a time**, each with `--force-with-lease=<branch>:<old head>`, and push a child only
   after `gh pr view <parent> --json headRefOid` shows the parent's new head. GitHub records a PR's base commit when
   its head is pushed: a child pushed before its parent's new head exists records the parent's OLD tip, and its page
   then lists every rebased parent commit as its own (the #717 defect, in stack form).
4. **Why the pages stay right.** The bottom PR's base is master and its new head sits directly on master. Every
   child's base is its parent branch, so it records the parent's new head; when the parent merges, `tools github
   merge` retargets the child to master and GitHub records the new base. Never retarget a child to master by hand
   before its parent merged, and never push a master-based PR on top of unmerged commits (the #717 rule above).
5. A restack that resolved a conflict is new code: CI green on every pushed head, and judge the resolutions.
6. **Merge bottom-up with `tools github merge --rebase <N>`.** Each head already sits on its merged parent, so every
   merge is a fast-forward and no SHA changes. The tool refuses a branch that still holds a merge commit of its rounds. The tool refuses a PR whose recorded base would show foreign commits
   (its stale-page check); a babysit run never passes `--allow-stale-page`. After each merge,
   `gh api repos/<owner>/<repo>/pulls/<N> --jq .changed_files` must equal
   `git diff --name-only <the parent's merged head> <N's head> | wc -l`, and the next child must show
   `baseRefName` master. A mismatch stops the train.
7. Before the stack's rebase, tell the owner of any draft or foreign PR stacked on its top: that PR's base branch is
   force-pushed.

A PR that conflicts with master, or whose parent was just squash-merged, is restacked first:
`bun .claude/skills/babysit/scripts/restack.ts --wt <worktree> --onto origin/master [--upstream <fork point>]`. It runs
with hooks and rerere off (a hook froze on a stuck syspolicyd; rerere hid a conflict behind an old resolution).
It leaves conflicts in place. Run `resolve-same.ts --cwd <worktree>` as described in step 7, then send any remaining
conflict to the worker who knows the PR as a merge-prep steer that authorizes the rebase. `--upstream` is the commit
the branch forked from on its parent (a child stacked on a parent that kept growing forked before the parent's later commits;
find it with `git merge-base <child> <old parent head>`). Check with `git range-diff`, run the area tests, give a
child that changes plugin files a version above its new base, then push with `--force-with-lease`. A restack is new
code: rerun CI and judge it before the merge; the thread replies still hold. When the restack carries a fix round too, push it with
`integrate.ts … --restacked-from <old head>`: the lease is that old head, and the gates check only the PR's own commits.
Record each branch's old head and old base before restacking. After a conflict resolution, run `restack-verify.ts`
for every restacked branch against the integration branch as in step 2, and restore dropped or unexplained changed
files before pushing. Use `resolve-same.ts` as the only automatic resolver; never automatically keep an entire side.

### A merge train: many PRs into master in one run

Use it when the user asks to land several PRs at once (2026-12-02: 19 PRs in 100 minutes). Start from the table:

```bash
bun .claude/skills/babysit/scripts/merge-train.ts          # every open PR: base, mergeable, each reviewer, CI, what blocks it
```

- **The gate is facts, not size.** A PR is READY when CI is green on its head, nothing blocks a merge (the list
  `land.ts --merge` refuses on) and no expected reviewer still owes it a first review. Once a finding in a review body
  is fixed and answered, pass `--ack <id>` (the id the table prints). Size only decides the order. A valid Security thread is fixed before the
  merge in any round; a Critical, Major or High gets one more round only while the round limit allows it (SKILL.md step 3.5), else list
  it and ask before another round. Everything else that is open goes into ONE tracking handoff
  (`handoff_post`, one task per PR with its thread count and severities), worked later as a batch.
- **The order.** Ready PRs that merge clean first, smallest first; then the ready ones that conflict; then stacks
  bottom-up. Every merge moves master, so a conflict resolved before master stops moving is resolved twice.
- **Before the first merge**, prove that every review-round fix is on its PR branch and on unified:
  `bun .claude/skills/babysit/scripts/unified-behind.ts --branch <unified> origin/<pr branch>` for each PR.
- **Each merge** is `tools github merge --rebase <pr> --delete-branch`. When it answers "Resolve locally", rebase the
  branch onto `origin/master` in a scratch worktree with `git -c rerere.enabled=false rebase`, push it with
  `--force-with-lease`, and run the merge again.
  - A conflict in only the plugin version files (`.claude-plugin/marketplace.json`, the plugin's `plugin.json`):
    keep the base's lines and bump the version once after the train.
  - 🛑 Never let rerere answer: it replayed an old answer for a test file in the #865 rebase and stopped the rebase with
    nothing left to resolve. Abort and run the rebase again with `rerere.enabled=false`.
  - Two sides that each added a block at one place: keep both, and count the blocks afterwards (`rg -c 'describe\("<name>"'`).
    The merge of master into unified left two test blocks twice, with no conflict marker.
  - A stacked child whose parent just merged is moved with only its own commits:
    `git rebase --onto origin/master <old parent head> <child>`. A plain rebase replays the parent's commits again and
    conflicts on each one.
- **Checks run at checkpoints, not per PR**, when the user says so and CI is green on the heads: after the train, a
  fresh worktree of master, `bun install`, `tsc-rs --noEmit -p tsconfig.json`, `bun scripts/ci/lint-rules.ts`, the
  guards, then `bun run test`. To tell a new failure from an old one, run the failing files again on the master of
  before the train in the same worktree. Fix a new failure with its own commit on master, pushed with the full hook.
- **Then merge master into unified** (a merge commit, never a force-push). A file unified never changed after the PR
  was cut takes master's copy: compare unified's blob with the blob at the PR's head of before its review rounds. For
  the files both sides changed, the real merge base is that old PR head, not git's: a three-way merge from it is clean
  where git's own base shows a conflict in every hunk (#871: 54 hunks). Finish with
  `git diff --shortstat origin/master <unified>`: after a full train it lists only work that is in no PR.
- **A GitHub PR can read "closed" after a rebase merge** although master holds its head (#887). Check with
  `git merge-base --is-ancestor <head> origin/master`, not with the PR state.

## Before you call a PR ready

Run this list for every PR before the word "ready", "prepared for merge" or "clean" goes into a report.

1. The rounds followed the round policy (SKILL.md step 3.5). Every deferred finding has a reply and an OPEN thread.
2. Every required check is green on the FINAL head, or the report names each red or never-run check with its cause.
   A local run does not stand in for a red gate. The CI test step is `continue-on-error`, so a green job can hold
   failed tests: the scripts read its annotations and print `HIDDEN_FAILURE` with the file and the line.
3. Swift: CI runs no Swift. A PR that changes Swift needs the FULL Swift suite of every package it changes at the
   final head SHA (also `src/macos/GenesisTools` when GenesisKit changed). Write the commands, the SHA, the test count
   and the exit code into the PR. A typecheck or a filtered run is not the suite.
4. `bun .claude/skills/babysit/scripts/audit-reviews.ts --run <dir> <N>` exits 0, or the report lists what is still open.
5. Every decision the PR raised is in the decision log under its chat number.
6. The PR description is true at the final head: re-read it after the last fix. Each "Verification" sentence names the
   command, where it ran and the head.
7. Somebody independent read the last commits. When a large change (a migration, an endpoint, a setting, more than
   about 300 lines) came after the newest review, ask the user for an independent review before "ready".
8. A review that was stopped was replaced, or the report names the coverage the stop removed.

A PR that fails an item is not ready: fix it, or name the item and why it is open.
