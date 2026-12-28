# External workers: Codex, Grok, T3 Code, approvals, watching, independent review

🛑 A fixer and a reviewer are native Claude subagents by default. Codex, Grok and T3 Code workers run only when the user
names them for this run.

Open this file when a worker of the run is not a Claude subagent, when you watch workers, or when the user asks for an
independent review. In Claude Code, load `genesis-tools:handoff-to` (worker choice, readiness gate, spawn flags)
first. In T3 Code, do not use it: start workers with `delegate_task` (table below). Never hand-roll `grok -p` or
`codex exec`.

## Spawn

**Where this session runs decides how it starts a worker** (2026-11-05):

| Host | Start a worker with | Never |
|---|---|---|
| Claude Code (no `mcp__t3-code__*` tools) | handoff-to: `tools codex spawn`, `tools grok spawn` (below) | |
| T3 Code (the `mcp__t3-code__*` tools are present) | `delegate_task` with the Codex provider instance the user names (`orchestrator_capabilities` lists them), `isolation: "worktree"` for a fixer, `"shared"` for a read-only reader; follow the task's `next`, never poll; `t3_thread_send` for the next round | handoff-to, `tools codex spawn` |

- Grok: `tools grok spawn --name bs-<N>-grok --cwd <cwd> -m grok-4.7-build-fast --auth subscription
  --label "babysit pr<N>" --prompt-file <brief>` with Bash `run_in_background` (it blocks for the whole turn).
- Codex: `tools codex spawn --name bs-<N>-codex --model <model> --effort <effort> --write ask --cwd <cwd> --session
  <bus session> --label "babysit pr<N>" --prompt-file <brief>`.
- `--effort`: `low`, `medium`, `high`, `xhigh` or `max`. A fix round: `medium`, `high` for a Critical or a
  cross-file finding. A Terra model runs `xhigh` for every task longer than one small chunk.
- **Codex model:** resolve the highest available version of the family. A large PR is not a hard PR: use the bigger
  model only when the user names it, when a smaller one missed the same finding twice, or for a finding that crosses
  systems (process lifecycle, concurrency, kernel or OS APIs, a stacked chain).
- A Codex worker's sandbox has no network and cannot build Swift. Before every spawn or steer run
  `bun .claude/skills/babysit/scripts/fetch-threads.ts --run <dir> --pr <N> --round <R>`.

The `--label` tags every cost-ledger row of the session. No subagents inside a worker.

How each backend commits (measured 2026-10-14 with probe workers in linked worktrees of this repo):

- Grok's jail stops its file tools outside `--cwd`, but not git's own writes: a Grok worker commits normally in a
  linked worktree. Its report includes both uncommitted changes and `commitsThisTurn`, the number of commits added
  to HEAD during the turn. Independently verify those commits with `git log` when judging the worker.
- Codex's sandbox keeps every `.git` path read-only, even one passed as `--writable-root`, so `git add` and
  `git commit` fail with `index.lock: Operation not permitted` in every mode. Under `--write ask` each one becomes an
  escalation that the approval driver accepts when it matches the brief. The brief therefore tells a Codex
  worker to run `git add -- <paths>` and `git commit` as two separate commands, never chained with `&&`.

## Watch while they work

Three Monitors, all with `timeout_ms: 1800000`, each re-armed as the very next tool call after its expiry notice
(agents-talk):

1. The lead's bus: `tools agents login --agent-main --agent-name lead --format monitor --hide-worker-steps
   --session <s>`. Worker mail, Codex turn and approval events.
2. The workers: `bun .claude/skills/babysit/scripts/watch-workers.ts grok:<name> codex:<name> …`. One line per turn
   start and end, shell command, question and stall (3 minutes silent while running); file reads and greps are only
   counted at the turn end (`--tools all` prints them too).
3. Codex approvals: `bun .claude/skills/babysit/scripts/approve-codex.ts --run <run.json> --name <name>`. Every
   command and file-change request in `--write ask` waits for the lead, including reads and the worker's own bus
   commands. An approval can permit an unsandboxed retry, and the request does not identify that authority reliably.
   The driver never approves automatically; it refuses known rituals (`tools say`) itself. Use explicit lead
   approve/deny controls for all other requests. The driver stops with a warning for full-access or other non-ask
   workers: those modes bypass its approval boundary.
   - The run card's `trust`, `noBuilds`, scope and roots are advisory for the lead. Editing the card or changing these
     switches never enables automatic acceptance; `pending` lists every request as needing a manual decision.
   - 🛑 **Watch the shared feed:** every NEEDS LEAD line goes to `<run dir>/needs-lead.log` with the reason manual
     approval is required. A request still waiting is repeated after 3 minutes and every 10 minutes thereafter.
     After a session restart, `approve-codex.ts pending --run <run.json>` lists waiting requests. The driver stops when
     the session closes or fails, repeated status checks fail, or its finite safety deadline expires. The default deadline is
     12 hours. Use `--timeout-ms <ms>` to set another finite positive deadline. On expiry, the feed asks the lead to
     re-arm the driver if the worker still needs monitoring.

Two-way proof: once per new worker, send a ping on the bus (`--to grok_pr<N>` or `--to codex_<name>`) and see the
reply arrive (Sol answered in 20 s, Grok in 59 s). Do it for every worker you spawn yourself.

Waiting on a Codex turn: `bun .claude/skills/babysit/scripts/wait-turn.ts --run <dir> --worker <name> --thread <id>
--pr <N> --round <R>` with Bash `run_in_background`; the harness wakes the lead when the turn ends, and the worker's
final message lands in the ledger. Never poll. First steer with `scripts/steer.ts` (same flags plus `--file`), which logs
the prompt and the pre-delivery answering-turn fence. A live wait needs that steer record for the worker, PR and
round; an earlier finished turn never answers it, while a new reply that finished before the wait starts still counts.
`bun .claude/skills/babysit/scripts/round-ready.ts --run <dir> <N>…` says what each reviewer did with the current head
(reviewed it, reviews it now, "not reviewed: <why>", "silent since <date>"), what waits for our answer and what blocks a
merge; add `--wait <minutes>` under Bash `run_in_background` to block until every reviewer that is expected answered for
each head (exit 0) or the deadline passes (exit 3). Never write a one-off waiter that greps its output. To be woken on every change instead, run
`bun .claude/skills/babysit/scripts/watch-reviews.ts --run <dir> <N>…` as a Monitor (`timeout_ms: 1800000`, re-arm
on exit 124): it prints a PR's line only when that line changes; an edited comment is no event. Keep the PRs merged in
the last 24 hours on the list: a review can arrive after the merge (2026-10-14: #502, #503 and #505 each got findings
after theirs).
🛑 An event with new open threads is work, also on a merged PR and also when it says APPROVED: read the threads
(`audit-reviews.ts <N> --bodies`) the same turn. On 2026-10-14 an event showed three new threads on merged #502 and
sat unread for 70 minutes.

🛑 Kill a process only after its working folder is proven to be one of the run's own worktrees
(`lsof -a -d cwd -p <pid>`). A name match is not proof: on 2026-10-14 the lead killed another session's pre-commit
hook, believing it was a worker's.

## Cost

Baseline before dispatch: `tools grok usage --json --fresh` (the SuperGrok weekly percentage). Every worker turn is
booked in the cost ledger. The API-credit proof (the xAI console) is needed only for an `--auth api-key` worker or when
the user asks. It lives in the user's browser: ask before you touch it, read an open console tab read-only, and never
reload, navigate or restart the browser.

## An independent review round (only when the user asks for one)

A round counts only when it fixed or answered real findings. The round policy (SKILL.md step 3.5) sets no minimum number of
rounds: after two rounds with no Critical or High, switch to merge prep , and land by the
merge bar. When the user asks for a dedicated review of a PR, before or after its merge, run an independent read-only
review. The reviewer is a native subagent: add `--delegate` (below) and give the brief to the Agent tool with an explicit
`model`. Only when the user names Codex, and for a merged PR when they agree to it, use the review harness: `bun
.claude/skills/babysit/scripts/review-brief.ts --run <dir> --pr <N> --wt <worktree> [--post-merge] [--swift]`. It
prints the brief path and then the spawn line: `tools codex spawn --mode review --base origin/<PR base>` (after a
merge `--base <the PR's base.sha> --paths <the PR's files>`) with the brief as `--prompt-file`, for a worker that did NOT
fix this PR (Sol; Astra only for a risky cross-system PR, by the model rule in step 1). Leave out `--effort`: the
harness picks high or xhigh from the diff size, gives the worker the manifest and the tier's contract, and gates the
depth after the turn (one steer with the unread files, then one rerun a tier higher as `bs-<N>-review-<tier>`, then
`shallow`). Read the result with `tools codex review-depth bs-<N>-review`; a `shallow` verdict is not a finished
review. Every run of the round is one command away: `tools codex reviews --pr <N>` (or `--label babysit`). Judge its
findings like a bot's. Before a merge they become the next fix round (`fill-brief --judge <review
file> --dedicated-review`); after a merge they go to a follow-up PR from master .
Never count a reply-only round, or a label, as a fix round: on 2026-10-14 the report said "#500 merged after 3
rounds" when GitHub showed two round summaries.

**For a native subagent, in T3 Code, and for any worker without the review harness, add `--delegate` to the same command**
(the user, 2026-11-05 and 2026-12-28): `review-brief.ts --run <dir> --pr <N> --wt <worktree> --delegate [--effort high|xhigh]`. The brief then
carries what `--mode review` gives a Codex worker: the diff manifest, one `git diff <merge base>...<head> -- <path>`
per file with its line counts (for a merged PR: `--post-merge --delegate`, and the manifest diffs the PR's files from its
`base.sha` to the worktree's HEAD), and the tier's review contract from `src/utils/worker/contract.ts` (high: every hunk,
its callers and its tests; xhigh: also a probe for each finding), ending in `Files reviewed: <n> of <N>`. The reader
opens each file's diff and only the code around a hunk, never a whole file. The script picks the tier from the diff
size, as `--mode review` does, and prints how to start the reviewer. A report under N gets one
steer that names the unread files from the manifest; a second short report reruns one tier higher in a new task.
Never chunk the diff into many small readers instead: on 2026-11-05, reviewers told to "read the touched files" stopped
after 1 to 12 files of 10 to 47, and the fix is a brief that asks for diffs, not a smaller slice.
