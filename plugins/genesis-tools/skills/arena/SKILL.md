---
name: gt:arena
description: "Consensus arena: two to five agent seats (different models when possible) design one artifact, blind first or with the real case in view (the user chooses at the start), then they read and critique each other in rounds until a ledger of their disagreements stops moving; the orchestrator writes a master, every seat signs it off as the design to build, the master is built and an independent judge checks the build against it. Tracks every spawn, resume and idle gap so the 5-minute prompt cache is not wasted, and reports tokens and cache breaks per seat, role and phase, and cost per seat, role and for the orchestrator, from the transcripts. Use it for a design, a method, a skill, a reference or an architecture where one attempt would lock in the wrong shape and the user wants several minds to agree, and whenever the user says \"arena\", \"consensus arena\", \"let the agents argue it out\", \"cross-review each other's designs\", \"until they agree\", \"debate this design\", \"three designers\", or asks for a master design that several models confirm. Not for: picking the best of N attempts without debate (a plain arena or race), reviewing finished code (an adversarial review), or a choice one agent can make."
---

# gt:arena: designs that several agents argue into agreement

A blind race picks the best of N drafts and loses what the losers knew. A consensus arena makes
every seat read every other seat, say where it agrees and where it does not with evidence, and
change its own design, round after round. The output is one master design that each seat has
confirmed as the design to build, with a ledger that shows which question was settled in which
round and by whom.

The cost is real: about 4 to 6 turns per seat. Use it when a wrong shape is expensive to undo.

## Files (one folder, one topic)

`bun "${CLAUDE_PLUGIN_ROOT}/skills/arena/scripts/arena.ts" init --dir <folder> --topic <Topic> --seats "opus:xhigh,fable:xhigh,fable:xhigh" --start <blind|case> --case "<real case name>" --session <your session id>`
creates what does not exist yet. `--session` is the orchestrator's own session id, so `usage` also
counts the orchestrator; for an arena that already runs, add it with `track --event session --note <id>`.

| File | Who writes it | What it holds |
|---|---|---|
| `<Topic>.brief.1.md` | orchestrator | The task and the rubric. The contract. With a blind start it has NO project context. |
| `<Topic>.brief.2.md` | orchestrator | The real case: data, diffs, past failures. With a blind start it is read only after the blind draft. |
| `<Topic>.<n>.arena.md` | seat n | Frontmatter (seat, model, effort, round, status). Sections: 1 Original design (blind, frozen; skipped with `--start case`), 2 Design with the case in consideration (frozen), 3 Current design (rewritten each round), 4 Round log (appended), 5 Sign-off. |
| `rounds/<Topic>.<n>.r<R>.md` | `arena.ts snapshot` | A frozen copy of seat n's file after round R closed. Peers read these, never the live file. |
| `rounds/<Topic>.<n>.r<R>.final.ts` | `arena.ts snapshot` | A frozen copy of seat n's `code/seat-<n>/final.ts`, taken with its file (none while the seat has no `final.ts`). Peers read its blocks with `blocks --round <R>`, never the live file. |
| `<Topic>.ledger.md` | orchestrator | One row per question the seats answer differently: each seat's position, status `open`/`settled`/`decided`/`dropped`, the round that settled it. |
| `<Topic>.master.arena.md` | orchestrator | The agreed design. |
| `<Topic>.track.jsonl` | `arena.ts track` | Every spawn, resume, fresh start and done, with time, phase and agent id. |
| `waits/<Topic>.<n>.json` | `arena.ts wait` | When seat n's current wait began and how it ended, so the 30-minute limit counts every call of it. |
| `<Topic>.usage.md` | `arena.ts usage --write` | Tokens and cache breaks per seat, role and phase; cost and warm, cold and unknown resumes per seat and role; plus the orchestrator. |

Put the folder where the user keeps design notes (a vault, `docs/`), not in `/tmp`: the files are
the deliverable and the evidence.

## Agents in Claude Code

Spawn every seat in the background and WITHOUT `name`. Resume a seat with `SendMessage` to its
agentId. A named agent becomes a teammate, and a message to a busy teammate waits until its turn
ends; an unnamed background agent takes the message between tool calls.

## The prompt cache decides the choreography

A resumed agent sends its whole context again. While the cache is warm (5 minutes for Claude
Code subagents; breaks were seen at 289 s, so the script assumes 240 s) that context costs a tenth
of its price; after that, all of it is written again. Three rules follow, and `arena.ts advise`
applies them for you:

1. **Send a seat its next step the moment it finishes, when the step does not need its peers.**
   Phase 2 (grounding) needs only brief 2, so each seat gets it on its own completion. Never wait
   for the slowest seat there.
2. **Before every resume that had to wait, run `arena.ts advise --seat <n>`.** It measures idle
   time from the seat agent's last API call in its transcript. It answers `resume` while the seat
   is warm, and `fresh` when the cache is cold and the seat's context is more than 1.5 times what
   a new seat must read. A fresh seat keeps the files: its state is in its seat file, the ledger
   and the snapshots.
3. **Log every move:** `arena.ts track --event spawn|resume|fresh|done --seat <n> --phase <p>
   [--agent <id>]`. Log `resume` right before the `SendMessage`, and `spawn` and `fresh` with the
   agent id the spawn returned. `usage` moves each start to the prompt row in the transcript
   nearest in time (up to 120 s either side), so a late log does not shift tokens into the wrong
   phase. A role that is not a seat (the judge) is tracked as `--seat judge --agent <id>`.
4. **A seat that finished its step keeps its own cache warm by polling, until its next step comes.**
   Two gaps would let it go cold after 5 minutes: the wait for the slowest seat (a round needs every
   seat's file before the next snapshot), and the time you need for the snapshot, the ledger and the
   next brief (for the master, 10 minutes or more). Its brief therefore tells it not to end its turn
   but to run `arena.ts wait --seat <n> --until round=<R> --hold` (`status=grounded` after phase 2)
   again and again. Each call returns within 170 s (under the 180 s after which Claude Code moves a
   subagent's foreground command to the background and ends its turn), so the seat makes an API
   call at least every 4 minutes, and each call reads the cache and keeps it alive. The exit codes:
   - **3: run the same command again at once.** The seat waits for a peer, or it holds for you.
   - **0: stop waiting.** With `--hold` this is the release: you logged the seat's next start
     (`track --event resume`, which rule 3 puts right before the `SendMessage` anyway), and the
     call returns about 13 s after that log. The message is then in front of the seat, or the seat
     ends its turn and the message resumes it within seconds; both are warm. Without `--hold`, 0
     means that every peer is there and the seat ends its turn (the older contract: the resume is
     warm only when you are fast).
   - **4: refused.** The seat has not set its own field yet. Waiting then could deadlock two seats
     that each wait for the other, so the script refuses, and the seat finishes its step first.
   - **5: gave up.** The seat ends its turn and names what it waited for.
   - **6: refused, a loop runs it.** The call started within 2 s of the last exit, so a script or a shell
     loop runs the command with no model call in between. Such a loop keeps the process waiting, not the
     cache: only a new model call reads it. The seat runs the command once in each tool call. (Seen
     2026-12-19: a seat in code mode put the wait in `do … while (exit === 3)` inside one script and
     made no model call for 206 s.)

   **No wait can last for ever, and the script counts the time, not the seat.** Three facts hold
   that. A seat waits only after its own field is set (exit 4), so no two seats wait for each other.
   A newer start of the seat in the track ends its wait at once, whatever it waits for, so you can
   always free a seat: when a peer died and you go on without it, log `resume` and send the message.
   And the script keeps the time of the first call in `waits/<Topic>.<n>.json` and answers 5 after
   30 minutes (`--give-up`), also when the seat calls again. Thirty minutes is the break-even: one
   wake costs about a tenth of the seat's context, so 30 minutes of wakes cost about the one cold
   resume they avoid.

   **Your own signal changes with `--hold`.** A holding seat does not end its turn, so no completion
   notice tells you that a round is complete. Right after you send a round's briefs, start
   `arena.ts wait --seat main --until round=<R>` in the background. It blocks up to 45 minutes and
   exits 0 when every seat shows the value; its exit is your signal to snapshot. A completion notice
   from a seat now means that it gave up or stopped: read its report, then resume it (`advise`
   first) or replace it. A notice that arrives right after you released a seat is its report of the
   step before, not of the new one. (Martin, 2026-12-08: "every 4 minutes it should wakeup until the
   second one is rdy"; 2026-12-19: "they stall kinda but can never like deadlock".)

## Code the seats write: one place, marked blocks, lifted without retyping

Martin, 2026-12-08, after seats wrote probe files such as `arena-seat1/peer2p.ts` into ad hoc scratch folders:
"they have pre-defined place where they do these ... they will cp / log it for you so you can easily take the
parts and implement it right away when the arena settles".

- **One folder per seat:** `<dir>/code/seat-<n>/` (`init` creates it with `probes/`). Probes, compile
  checks of a peer's code and throwaway files go into `probes/`, named `<row id>-<what>.ts` (`L3-flat-row.ts`),
  so a round entry cites its evidence by path. Nothing goes to `/tmp` or a folder the seat invents.
- **One compiled design file:** `<dir>/code/seat-<n>/final.ts` holds every code block of section 3, and it
  compiles (`tsc-rs --noEmit` with a `tsconfig.json` in the same folder that points at the real code).
  Each block a builder will need sits between `// @arena-block <name> -> <repo path>` and `// @arena-end`.
- **The seat file cites, it does not copy:** section 3 shows signatures and short excerpts, and names each full
  block as `code/seat-<n>/final.ts#<name>`. This keeps a seat file small (round 1 of the CmsDocumentsTable
  arena had seat files of 150 KB, mostly repeated code), so a fresh seat or a peer reads it cheaply.
- **The log for the orchestrator:** `arena.ts blocks --seat <n> [--json]` lists each marked block with its
  lines, its target path and the sha256 of its text. The master names the winning blocks by
  `seat-<n>/<name>`; the build lifts them with fable-replace, never by retyping:
  - with fable-replace `copy`: `@@ code/seat-<n>/final.ts`, then
    `<<< copy to=<repo path> lines=<a>-<b> sha256=<hex>` and `>>>` (or `symbol=<name>`; `at=replace` with the target
    declaration's name as the body swaps it; `imports=fix` only adds target imports). Dry-run first: the op prints the
    hash to put into `sha256=`. In a script: `moves: [{ mode: "copy", from, to, lines, sha256 }]`;
  - A sha256 that no longer matches means the seat changed the block after the master: read it again.
- **Read by section, never whole:** `rg -n '^## |^### ' <file>` first, then the line range. In a round, a peer's
  `final.ts` is read by block from its frozen copy of the previous round (`arena.ts blocks --seat <k> --round <R-1>
  --json`, then the range of `rounds/<Topic>.<k>.r<R-1>.final.ts`), never from the live file the peer may be rewriting.
- **Compile once, cite the command:** a claim about types names the probe file and the command with its exit
  code; a peer reruns that file instead of writing its own copy.

## Phases

Keep a todo list with one entry per phase. Brief templates for every phase are in
`references/briefs.md`; copy them, do not improvise the contract.

### 0. Frame (orchestrator)

0. **Ask the user which start this arena gets, with the explanation below, before `init`.** Skip the
   question only when the user already chose. Recommend one by what the design is for:
   - **Start with the case** (`--start case`): the seats see the real program, its files and its past
     failures at once. Recommend it when the design lives in ONE program (a feature, an architecture, a
     data model): most of its limits come from there, and a blind draft invents parts that exist already.
     It saves one turn for each seat. Its risk: the seats copy the shape of today.
   - **Blind first** (`--start blind`): the seats design from the bare task, then see the case. Section 1
     against section 2 shows how far the case bent the design. Recommend it when the result must serve
     many projects: a skill, a method, a reference, a public interface.
   - Say the price: in the two arenas with numbers for each phase (RebaseSemantics 2026-12-01,
     TenantModel 2026-12-19) the blind phase took 11 to 16 minutes and 26 % and 27 % of all output
     tokens of the seats.
   - Say what does not change: the seats stay independent, because no seat reads a peer before the first
     snapshot.
   When the user is away, go on with the recommended start and say so. (Martin, 2026-12-28: "the question
   is if it is really that valuable ... maybe it should be optional ... ask the user on the start with
   explanation".)
1. Write brief 1: the task as the user meant it, polished, plus a rubric of 3 to 6 gradeable criteria.
   With a blind start it names no project. The seats argue against the rubric, so they see it.
2. Write brief 2: the real case. Give data, not conclusions: the facts, the sizes, the past
   failures, links to the files. With a blind start, say explicitly that the design must stay general and
   that the case is one example. With the case in view, say that the design may be specific to it.
3. Pick the seats: two to five, from at least two model families when you can. Same effort for all.
4. Set the stop rules (phase 3) and what happens to a row that is still open at the end.
5. Run `init`. `status` reports a brief that still holds only the template as `template only`.

### 1. Blind draft (only with `--start blind`)

Spawn every seat in one message, in the background. Each seat reads brief 1 only, writes section 1
of its own file and stops. Log `spawn` per seat.

### 2. Grounding

With `--start case` this is the first phase: spawn every seat in one message with the brief "Start with
the case", log `spawn` with `--phase ground`, and go on at "When every seat is grounded".

On each completion: log `done`, then resume that seat at once with the grounding brief. It reads
brief 2 and writes section 2: the design again, with what the case changed and why. It does not
edit section 1. Section 1 against section 2 shows how much the case pulled the design, which is
the check that the design did not overfit. When every seat is grounded (your background
`arena.ts wait --seat main --until status=grounded` exits 0; cache rule 4), run `arena.ts snapshot
--round 0`.

### 3. Review rounds

Start round R for all seats in one message (`advise` first for each seat). Each seat reads the
peers' snapshots of the previous round, `rounds/<Topic>.<k>.r<R-1>.md`, and the code frozen with them,
`rounds/<Topic>.<k>.r<R-1>.final.ts`, never their live files: a peer may be rewriting its section 3 or its
`final.ts` at the same moment. It appends `### Round R` to its round
log (per peer: agree, disagree with evidence, adopt), rewrites section 3, and ends with its
position on every question where the seats differ.

When every seat finished round R (your background `arena.ts wait --seat main --until round=R` exits
0), run `arena.ts snapshot --round R`, then update the ledger: a row
is `settled` when every seat holds the same position, `open` otherwise. A row **moved** when a seat
changed its position on it in this round to one it had not held before. The next round briefs name only the open rows.

Stop rules: stop when no row is open. Run at least 3 rounds while rows are open, and keep going
past 3 while rows still move. Stop at the first round after round 3 in which no open row moved:
the seats are repeating themselves. A row still open at the stop: decide it yourself with the
evidence and mark it `decided`, or, when the user must choose, ask them.

Do not take part in the argument while the rounds run. Your job is the ledger, the cache and the
stop rules. When a seat repeats itself without new evidence, say so in its next brief.

### 4. Master and sign-off

Write the master from the seats' current designs and the ledger: the design, then a table that
names for each part which seat it came from, then what was rejected and why. Send the master to
every seat (`advise` first). Each seat writes `## 5. Sign-off` in its OWN seat file: `confirmed`
or `dissent` on the first line, then its answer to two questions. Does it agree with the master as
THE design to build? Does the master hold every settled row as the ledger states it? Give the master a revision number
and have each sign-off name the revision it confirms. A dissent is fixed in the master, which makes a new
revision, or reopens its row for one more round. After any change to the master, send the new revision
to every seat and collect a fresh sign-off on it: an answer to a dissent is not a confirmation. Do not
build before every seat has confirmed the final revision. When the user approves building with a dissent
still open, name that seat and its dissent in the report as a non-consensus outcome.

Sign-off by the same agent or a fresh one is a tradeoff. The seat that argued holds the reasons
behind its positions, so its sign-off is the agreement the user asked for; resuming it cold
re-writes its whole context. A fresh agent on the seat's files costs less, but it confirms what
the files say, not what the seat believed. Prefer the same agent; when you sign with a fresh one,
say which seats signed fresh in the report.

### 5. Build

Build what the master says, nothing more. A gap the master did not decide goes back to the master
as a new row, not into the build as your own choice.

Take code from a seat with `fable-replace`, never by retyping it. A seat's compiled block goes into
the code as a `copy` (the seat's scratch file is never changed): dry-run
`<<< copy to=<target> symbol=<name>`, read the printed `sha256`, then run again with
`sha256=<hex>` so a block that changed since you read it refuses the batch. `at=replace` swaps a
declaration the target already has. See "Copying a block" in the fable-replace skill.

### 6. Judge

Give an agent that was not a seat the master, the ledger and the build, and track it as `--seat
judge`. It checks that every master item is built, that the build adds nothing the master did not
decide, and that the parts behave as claimed (it runs the scripts and the tests). Its verdict is
VERIFIED, VERIFIED WITH CAVEATS or REFUTED. Fix what it proves; run it again until it finds
nothing or twice.

### 7. Measure

After the orchestrator's last build or review action, log the end with
`arena.ts track --dir <d> --topic <T> --event end`: the orchestrator's window closes there (without it, at
the newest track event, which leaves out the work after the judge's verdict).
`arena.ts usage --dir <d> --topic <T> --write --record` writes `<Topic>.usage.md` and appends a
summary (rounds, ledger rows by status, wall time, total tokens and cost) to
`~/.genesis-tools/arena/runs.jsonl`, so runs can be compared. It covers the seats, the roles and
the orchestrator's own calls inside the arena window. Read the cold resumes and the cache breaks:
a `ttl` break is a choreography fix for the next run; an `other` break came sooner (a context edit,
a changed tool list). The model column shows the model each transcript ran on and flags a seat
whose model differs from the one declared at `init`. `arena.ts status` shows at any time which
sections, rounds, snapshots and sign-offs exist.

## Rules that keep the arena honest

- **Independent first.** No seat reads a peer before the first snapshot, whatever the start.
- **A blind start stays blind.** A seat that sees the case before it has a design adopts the case's
  shape. Section 1 is then written without brief 2, and it is never edited later.
- **Evidence over votes.** A disagreement names a scenario, a measurement or a file. "I prefer" is
  not a position.
- **One owner per file.** A seat writes only its own file, its sign-off included. The orchestrator
  writes the briefs, the ledger and the master; the script writes the snapshots. Nobody edits a
  peer's file.
- **Read frozen copies.** In a round, seats read the snapshots of the previous round, so every seat
  argues against the same text and the same code.
- **The ledger is the truth.** The master may not contain a decision that is not a settled or decided
  row, and every settled row must be in the master.
- **General, then specific.** The case grounds the design; it does not define it. The master says
  which parts are general and which are the case's configuration.

## Scripts

`arena.ts` subcommands: `init`, `track`, `advise`, `snapshot`, `status`, `wait`, `blocks`, `usage`. Tests: `bun test
"${CLAUDE_PLUGIN_ROOT}/skills/arena/scripts/arena.test.ts"`. `usage` reads Claude Code transcripts
and prices them through `tools ai sessions report <file> --provider claude --json` when `tools` is
on PATH; it prints `n/a` for cost otherwise, and it flags a report whose output tokens differ from
its own count instead of showing that cost as right. Other harnesses: log the events the same way;
the token columns stay empty until a reader for that harness exists.
