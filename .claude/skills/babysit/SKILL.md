---
name: babysit
description: Lead many workers over many pull requests. Workers (Claude subagents by default, or Grok through `tools grok` and Codex through `tools codex`) fix the review findings, and this session briefs them, watches them, judges every fix with fable-judge, adds at most one correction commit, pushes, answers the threads and reports with costs. Use it whenever the user asks to babysit workers on PRs, to let agents or "other models" fix PR reviews, to run the worker review loop or its next phase, to compare worker models on review fixes, or says "babysit", even when they only name PR numbers. Not for a single fix you do yourself, and not for a handoff that is not about PR review findings (use handoff-to alone).
---

# babysit: one lead, many workers, many PRs

Do not open babysit notes in Genesis unless the user asks. Put this restriction into worker briefs.

This session is the **lead**. Workers fix, each on its own PR; the lead briefs them, judges each fix as if a stranger
wrote it, corrects what is wrong, pushes and reports. A worker's report is a set of claims: the value of this loop is
the judge. Past runs and their mistakes are in [references/history.md](references/history.md).

## Files to open at their moment

| Moment | Open |
|---|---|
| A worker is Codex or Grok, you watch workers, or the user asks for an independent review | [references/external-workers.md](references/external-workers.md) |
| 🛑 Before ANY merge, rebase, restack or "ready" | [references/landing.md](references/landing.md) |
| The disk alarm fires, or free disk is low | [references/disk.md](references/disk.md) |
| You judge a commit | [references/judging.md](references/judging.md) |
| Unified mode, or a conflict in a pick | [references/integrate.md](references/integrate.md) |

## 0a. Start of every run: the checklist

Do all of these before the first dispatch, in this order:

1. Invoke `genesis-tools:agents-talk` and, for a Codex or Grok worker in Claude Code,
   `genesis-tools:handoff-to` (in T3 Code use `delegate_task` instead, references/external-workers.md). Invoke
   `fable-judge` when you judge (step 6). These skills own their mechanics.
2. 🛑 **Disk alarm:** `bun .claude/skills/babysit/scripts/df-watch.ts --below-gb 5 --for 720` with Bash `run_in_background`. It exits when free space
   drops below 5 GB, and with exit 124 when its 720 minutes end: start it again on exit 124. On low space run
   [references/disk.md](references/disk.md) at once, without asking.
3. The run card (step 1) and the mode (step 2).
4. The plan confirmation for the workers you spawn yourself (step 2).
5. The owner check of every PR (step 3.1).
6. Every ❓ DECISION goes into the decision log under its chat number and into the chat, and gets a `decision` event in
   the run ledger. Record its answer in the same turn (`question_update`), so the widget stops asking.

## 1. The run card: what to configure

Write it to `/tmp/cc/<project>/<session>/babysit/run.json` at the start; the scripts read it.

| Field | Default | Notes |
|---|---|---|
| `prs` | asked | PR numbers. Small PRs first; never a PR another session owns (step 3.1). |
| `worker` per PR | `claude` | A native Agent-tool subagent. 🛑 `codex` or `grok` only when the user names them for this run (references/external-workers.md), never by your own choice, also not for a large PR. One worker per PR. |
| `mode` | from `scripts/mode.ts` | `worktree` or `unified`, step 2. |
| `maxParallel` | 3 | Workers at once. The master is the bottleneck, not the workers. |
| `post` | ask | Post the round summary and replies after the push (step 7), or hold them in the vault. |
| `report` | vault note | Optionally also a bus message: `{ "session": "grok-dev", "to": "grokbot-developer" }`. |
| `stopAfter` | the user's words | A phase or round to stop at. Stop there even if everything is green, except that a valid security finding is fixed before the stop, whatever the round (round policy below). |
| `vault` | `<run>/vault` | The notes folder of this run: reply files, summaries, the rendered ledger. Set it. |
| `judge` | `Claude` | The name the round summary credits as judge ("… from <worker> judged by <judge>"). |
| `worktrees` | `<run>/worktrees` | Parent of the per-PR worker worktrees `bs-<N>`. |

A run card may hold `verify`: the checks of a repository whose checks are not GenesisTools'. A string is a bullet of
the brief; an array (`["bun","test"]`) is a command that the brief names and `land.ts` runs.

Every script below takes `--run <run dir>` (or `BABYSIT_RUN`) and reads this card.

## 2. Mode: a worktree per worker, or the unified branch

`bun .claude/skills/babysit/scripts/mode.ts --workers <n> [--swift <n>]` prints free disk, the estimate and a recommendation. A worktree plus
`bun install --ignore-scripts` costs about 0.2 GB (APFS clones), a Swift test build about 1 GB more.

- **worktree (preferred)**: each worker has its own worktree of its PR branch and commits there.
- **unified**: workers share the main checkout on the unified branch. Use it only when disk is short.

🛑 **Plan confirmation for workers YOU decided to spawn:** show the PRs, the worker per PR, the mode with the free-disk
numbers, `post` and the stop point with AskUserQuestion, and wait. A session the user assigned to you needs none.

## 3. Prepare each PR

1. **Owner.** A PR another live session works on is not yours. Look for a lock on its worktree
   (`git worktree list --porcelain`) and for a live agent on its branch (`tools hub agents`). Ask that session with
   `tools claude message <session> "<question>" --wait --wait-timeout 300` and dispatch only on an explicit "free".
2. **Stacks.** `gh pr view <N> --json baseRefName`: a PR whose base is another open PR's branch is a child. Push the
   parent first. At the start of the child's next round, merge the parent's new head into the child
   (`git merge --no-edit origin/<parent>`, conflicts through `conflicts.ts`), so the merge rides the child's round
   push. Never rebase a stacked branch during the rounds. When a higher PR already holds the fix, port that code into
   the lower one. Never give two workers of one round a file that both PRs change.
3. **Findings.** `tools github review <N> --llm -u`, never filtered by reviewer: a repository has more than one bot
   and people. Read every thread in full (the list can scramble files) and keep its Thread ID. Findings also hide
   outside threads: PR comments, "outside diff range" and other folded sections of review bodies, and whatever
   arrives after a push. `fetch-threads.ts` writes all of them into the worktree. Dedupe by file and line range.
   🛑 The round is those findings and nothing else: none open means no worker. A whole-diff review only when the user
   asks.
4. Read the source at every cited line before you brief: brief a stale or wrong finding as such.
5. **Round policy** (the rule is `scripts/policy.ts`; `fill-brief.ts` derives it from the round, the changed-file
   count and `--dedicated-review`, and briefs and judging use that text). Count the fix rounds of the PR; a
   follow-up PR starts again at round 1.
   - **Critical, Major and High are one level** under three names, here and in what the user says: a rule or a limit
     about one of them is about all three. The scripts read it from `src/utils/review-text/declared-class.ts`.
   - 🛑 **The user's number of rounds is absolute** and beats the numbers below ("1 review round, max one more if
     security, critical or high"). After the last one, brief no worker: list the new findings, leave them open and ask
     before another round.
   - Without a number from the user: one review round per PR, and one more only while a security, Critical, Major
     or High finding is open.
   - Rounds 1 and 2 fix every valid finding. No deferral; a file a valid fix needs is in scope. A rejection needs a
     cited file:line.
   - Round 3 and later fix every valid Critical, High and Major. A Medium or Low is fixed only when it is cheap (about
     20 changed lines) or the same class as an earlier round's fix; every other one is `deferred` with a `reason`,
     gets a reply, and its thread stays OPEN.
   - **A valid security finding is always fixed**, at any severity, in any round; no cap (`stopAfter`, a round limit,
     a budget) applies to it.
   - **A review the user asked for** is fixed in full.
   - **Merge bar:** when the last round's Critical, Major and High findings are fixed and judged, merge without
     waiting for the review of that last fix (green CI, replies posted). No reviewer is named: `scripts/review-state.ts` knows who
     reviews here. When a reviewer refuses (a rate or size limit) or is silent, the scripts print it, nothing waits,
     and your report says it.
6. **Scope:** `git fetch origin <branch>`, then `bun .claude/skills/babysit/scripts/pr-scope.ts <N> --compare HEAD`: the PR's files, the test file of
   each, and whether unified differs. It is the starting context, not a limit.
7. **Worktree:** `bun .claude/skills/babysit/scripts/setup-wt.ts --run <dir> --pr <N>`: detached at the PR head, dependencies and patches installed,
   native files and nested `node_modules` linked.

## 4. Brief and dispatch

🛑 A brief comes from `fill-brief.ts` (or `references/brief-template.md`), never written by hand.

`bun .claude/skills/babysit/scripts/fetch-threads.ts --run <dir> --pr <N> --round <R>` first (threads, review bodies and bot comments into the
worktree). Then:

`bun .claude/skills/babysit/scripts/fill-brief.ts --run <dir> --pr <N> --round <R> --scopes "<a, b>" [--worker claude|codex|grok]
[--model "<label>"] [--part a] [--swift] [--judge <findings.md>] [--dedicated-review]`

The default worker is `claude`: the rules of its kind come from `references/worker-<kind>.md`. `--model` names who the
reply credits and is required for codex and grok. `--part` is for two workers on one PR (use it in `setup-wt` too).

- **Claude:** an Agent-tool subagent in the background with an explicit `model`, its cwd the worktree, and the prompt
  "Read the brief <path> in full with one cat, then do it." Continue the same agent with SendMessage for the next
  round; give a run-specific note (a stack, a file another worker owns) in that prompt.
- **Codex, Grok, T3 Code:** references/external-workers.md.

The worker's reply file and summary go to `.claude/work/babysit/` inside its cwd (ignored by git). Workers spawn no
subagents.

### The run ledger: log every prompt, turn, verdict and push

Every run keeps `<run dir>/ledger.jsonl` ([scripts/ledger.ts](scripts/ledger.ts)), one event per line, so the user can
audit afterwards what each worker was told and what it answered, not only the outcome. Append as you go, never
reconstruct at the end:

- `spawn` and `steer`: the full prompt text (`--file <brief>`), with `--worker`, `--model`, `--pr`, `--round`.
- `turn`: the worker's final message when a turn ends (`lastText` of `tools codex wait --json`, Grok's report).
- `judge`: `--meta '{"verdict":"…","evidence":"…"}'`, plus refusals you overruled and the findings you fed back.
- `correction`, `push` (`range`), `post`, `decision`, `incident`, `note`.

`bun .claude/skills/babysit/scripts/ledger.ts append --run <dir> --kind steer --pr 501 --round 2 --worker bs-gk
--model gpt-6.3-astra --file steer.md`; import `appendEvent` when a script of the run already does the step (the
integrate script logs `push` and `post` itself). The Markdown is built on demand, never kept by hand:
`ledger.ts render --run <dir> --out <vault run folder>/<date>-<topic>-Ledger.md` (an overview table per PR, then each
PR's events in time order, prompts and final messages folded into `<details>`). Render it into the vault with every
report.

A later round goes into the SAME worker: it keeps its context. The next round of a PR gets a delta (what the judge
decided, what to fix); a new PR for an idle worker gets only the new PR's facts plus "same rules as your first brief".

## 5. Wait and watch

While workers run, the lead waits for their notifications. To wait for reviewers use
`bun .claude/skills/babysit/scripts/round-ready.ts --run <dir> <N>…` (`--wait <minutes>` under `run_in_background`; exit 3 on the deadline), or
`bun .claude/skills/babysit/scripts/watch-reviews.ts --run <dir> <N>…` as a Monitor, which prints a PR's line only when it changes. Never write your
own waiter. Keep PRs merged in the last 24 hours on the list. An event with new open threads is work, also on a merged
or approved PR.

🛑 Kill a process only after its working folder is proven to be a worktree of this run (`lsof -a -d cwd -p <pid>`).

## 6. Judge each worker commit (fable-judge, inline)

🛑 Invoke `fable-judge` for every round before the push. Read the worker's summary, its reply file and the full diff
together: `bun .claude/skills/babysit/scripts/judge-pack.ts --wt <worktree> --range origin/<branch>..HEAD --replies <reply json> --report <worker-final file> --out <file>`. The checklist is [references/judging.md](references/judging.md). In short: the diff is the truth;
rerun every claimed check; plant the old code back to prove each new test fails without the fix; check the module's
contracts and callers; check scope, one commit, nothing staged that is not the worker's; check the reply texts against
the final code. Verdict per PR: VERIFIED, VERIFIED WITH CAVEATS or REFUTED, with evidence. Judge against the same derived round policy (`scripts/policy.ts`) that the brief carried.

🛑 **Swift.** CI runs no Swift. A Swift change the worker could not run is not judged until its tests ran through
`swift-slot.ts`; `swift-typecheck.ts` proves only that it compiles.

## 7. Correct, integrate, push

At most **one correction commit** per PR per round, only for a real defect. Then one command (worktree mode):

`bun .claude/skills/babysit/scripts/integrate.ts --run <dir> --pr <N> --round <R> [--part a] [--post]`

It validates the reply file, runs the gates and the tests of the PR's files, pushes the judged SHA, posts the thread
replies and the round summary (only with `post`), and records each step, so a rerun after any failure continues and
repeats nothing. Details, unified mode and conflicts: [references/integrate.md](references/integrate.md).

🛑 **The pick onto unified belongs to the round, not to whoever pushes.** Before a round is reported as done,
`bun .claude/skills/babysit/scripts/unified-behind.ts --branch <unified> origin/<pr-branch>` exits 0 (on exit 1 it lists the files and the
`pick-unified.ts` command). Never push unified except fast-forward, never force it.

**Replies.** Every Critical, Major, High and Security thread gets our reply, from any reviewer; so does every refusal,
every deferral and every thread a person opened. Never resolve a refusal, a deferral or a person's thread, and never
post a second reply to a thread. A fixed lower finding of a bot may be resolved silently: the round summary answers it.
Reply texts are public: plain sentences, no em or en dash, no machine path, no session id, no bot mention.

## 8. Clean up after every round

- Stop Codex workers (`tools codex stop`), leave the bus, stop the Monitors.
- Remove every worker and scratch worktree: `git -C <wt> status --short` empty and its commits on a remote branch.
  `bun plugins/genesis-tools/hooks/worktree-lock.ts release <wt> --session <id>` unlocks your lock and removes it in one
  step; `stale <repo> --clear` first clears locks of dead processes. Never `remove -f -f`. List what stays, with why.
- Scratch stays in `/tmp/cc/<project>/<session>/babysit/` for the report.

## 9. Report

A vault note per run (`<vault>/<project>/<date>-Babysit-<topic>/` in the user's notes vault, the run's reply files next to it) and, when
the run card names a recipient, a bus message to it (register with `tools agents login --agent-name <me> --once
--timeout 1 --session <s>`, then `tools agents message --body-file`). Contents, in this order: PRs and commits per PR
(worker and correction, unified and PR-branch SHAs, pushed ranges), fable-judge verdicts with the evidence, harness
bugs fixed (SHA and where cherry-picked), cost (`tools ai-spend workers --label babysit --by label,backend,name`:
each worker's API-equivalent and billed cost and the Claude estimate; plus the SuperGrok percentage before and
after, and the API credits when you read them), monitoring facts (turns, tool calls, stalls, questions,
approvals), and what to change before the next run. Label the Claude figure an estimate: the same tokens on another
tokenizer, without the cache writes Claude would also bill.

Before every round report and before the final one, run `bun .claude/skills/babysit/scripts/audit-reviews.ts --run <dir> <every open PR and every PR
merged in the last 24 hours>`. It exits 1 while a thread, a PR comment or a finding in a review body needs work. Never
write "every thread answered" or "clean at merge" without a fresh exit 0, or list what is open. Before the word
"ready", run "Before you call a PR ready" in references/landing.md.

## 10. Bugs in the harness: fix them, after the user confirms

A defect in handoff-to, agents-talk, `tools codex`, `tools grok`, `tools claude worker` or `tools agents` that broke a
step, cost real time, or reported something false: describe it in one line with the proposed fix and ask the user
(AskUserQuestion, and post it to the decision log under its chat number, step 0a.6) before you change anything. On yes: fix on unified with a test, then cherry-pick onto the open PR
that owns that code (on 2026-10-14 that was #509 for Codex). Do not nitpick: wording, cosmetics and one-off quirks go
into the report's "what to change" list, not into a fix.
