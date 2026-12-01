---
name: gt:arena
description: "Consensus arena: two to five agent seats (different models when possible) design one artifact, first blind, then grounded in the real case, then they read and critique each other in rounds until a ledger of their disagreements is empty; the orchestrator writes a master, every seat signs it off, the master is built and an independent judge checks the build against it. Tracks every spawn, resume and idle gap so the 5-minute prompt cache is not wasted, and reports tokens and cost per seat and phase from the transcripts. Use it for a design, a method, a skill, a reference or an architecture where one attempt would lock in the wrong shape and the user wants several minds to agree, and whenever the user says \"arena\", \"consensus arena\", \"let the agents argue it out\", \"cross-review each other's designs\", \"until they agree\", \"debate this design\", \"three designers\", or asks for a master design that several models confirm. Not for: picking the best of N attempts without debate (a plain arena or race), reviewing finished code (an adversarial review), or a choice one agent can make."
---

# gt:arena: designs that several agents argue into agreement

A blind race picks the best of N drafts and loses what the losers knew. A consensus arena makes
every seat read every other seat, say where it agrees and where it does not with evidence, and
change its own design, round after round. The output is one master design that each seat has
confirmed, with a ledger that shows which question was settled in which round and by whom.

The cost is real: about 4 to 6 turns per seat. Use it when a wrong shape is expensive to undo.

## Files (one folder, one topic)

`bun "${CLAUDE_PLUGIN_ROOT}/skills/arena/scripts/arena.ts" init --dir <folder> --topic <Topic> --seats "opus:xhigh,fable:xhigh,fable:xhigh" --case "<real case name>"`
creates what does not exist yet:

| File | Who writes it | What it holds |
|---|---|---|
| `<Topic>.brief.1.md` | orchestrator | The task and the rubric, with NO project context. The contract. |
| `<Topic>.brief.2.md` | orchestrator | The real case: data, diffs, past failures. Read only after the blind draft. |
| `<Topic>.<n>.arena.md` | seat n | Frontmatter (seat, model, effort, round, status). Sections: 1 Original design (blind, frozen), 2 Design with the case in consideration (frozen), 3 Current design (rewritten each round), 4 Round log (appended). |
| `<Topic>.ledger.md` | orchestrator | One row per question the seats answer differently: each seat's position, status `open`/`settled`/`decided`/`dropped`, the round that settled it. |
| `<Topic>.master.arena.md` | orchestrator | The agreed design, then one `## Sign-off seat <n>` section per seat. |
| `<Topic>.track.jsonl` | `arena.ts track` | Every spawn, resume, fresh start and done, with time, phase and agent id. |
| `<Topic>.usage.md` | `arena.ts usage --write` | Tokens, cost, cache breaks, warm and cold resumes per seat and phase. |

Put the folder where the user keeps design notes (a vault, `docs/`), not in `/tmp`: the files are
the deliverable and the evidence.

## The prompt cache decides the choreography

A resumed agent sends its whole context again. While the cache is warm (5 minutes for Claude
Code subagents) that context costs a tenth of its price; after that, all of it is written again.
Three rules follow, and `arena.ts advise` applies them for you:

1. **Send a seat its next step the moment it finishes, when the step does not need its peers.**
   Phase 2 (grounding) needs only brief 2, so each seat gets it on its own completion. Never wait
   for the slowest seat there.
2. **Before every resume that had to wait, run `arena.ts advise --seat <n>`.** It answers
   `resume` while the seat is warm, and `fresh` when the cache is cold and the seat's context is
   more than 1.5 times what a new seat must read. A fresh seat loses nothing: its whole state is
   in its seat file, the ledger and the peers' files.
3. **Log every move:** `arena.ts track --event spawn|resume|fresh|done --seat <n> --phase <p>
   [--agent <id>]`. `spawn` and `fresh` need the agent id that the spawn returned. Log `done`
   the moment the completion arrives; the idle time that `advise` and `usage` measure starts there.

## Phases

Keep a todo list with one entry per phase. Brief templates for every phase are in
`references/briefs.md`; copy them, do not improvise the contract.

### 0. Frame (orchestrator)

1. Write brief 1: the task as the user meant it, polished, with no project names, plus a rubric of
   3 to 6 gradeable criteria. The seats argue against the rubric, so they see it.
2. Write brief 2: the real case. Give data, not conclusions: the facts, the sizes, the past
   failures, links to the files. Say explicitly that the design must stay general and that the
   case is one example.
3. Pick the seats: two to five, from at least two model families when you can. Same effort for all.
4. Set the stop rules: at most 3 review rounds, and what happens to a row that is still open.
5. Run `init`.

### 1. Blind draft

Spawn every seat in one message, in the background. Each seat reads brief 1 only, writes section 1
of its own file and stops. Log `spawn` per seat.

### 2. Grounding

On each completion: log `done`, then resume that seat at once with the grounding brief. It reads
brief 2 and writes section 2: the design again, with what the case changed and why. It does not
edit section 1. Section 1 against section 2 shows how much the case pulled the design, which is
the check that the design did not overfit.

### 3. Review rounds

When every seat finished phase 2, start round 1 for all of them in one message (`advise` first for
each seat). Each seat reads the peers' sections 1 to 3, appends `### Round R` to its round log
(per peer: agree, disagree with evidence, adopt), and rewrites section 3. It ends the round with
its position on every question where the seats differ.

After the round, the orchestrator updates the ledger: a row is `settled` when every seat holds the
same position, `open` otherwise. The next round briefs name only the open rows. Stop when no row
is open or after round 3. A row still open after the last round: decide it yourself with the
evidence and mark it `decided`, or, when the user must choose, ask them.

Do not take part in the argument while the rounds run. Your job is the ledger, the cache and the
stop rules. When a seat repeats itself without new evidence, say so in its next brief.

### 4. Master and sign-off

Write the master from the seats' current designs and the ledger: the design, then a table that
names for each part which seat it came from, then what was rejected and why. Send the master to
every seat (`advise` first). Each seat appends `## Sign-off seat <n>` with `confirmed` or a list of
mismatches against what the ledger settled. A mismatch is fixed in the master or reopens its row
for one more round. Do not build before every seat confirmed or every mismatch is answered.

### 5. Build

Build what the master says, nothing more. A gap the master did not decide goes back to the master
as a new row, not into the build as your own choice.

### 6. Judge

Give an agent that was not a seat the master, the ledger and the build. It checks that every master
item is built, that the build adds nothing the master did not decide, and that the parts behave as
claimed (it runs the scripts and the tests). Fix what it proves; run it again until it finds nothing
or twice.

### 7. Measure

`arena.ts usage --dir <d> --topic <T> --write --record` writes `<Topic>.usage.md` and appends a
summary to `~/.genesis-tools/arena/runs.jsonl`. Read the cold resumes and the cache breaks: each one
is a choreography fix for the next run. `arena.ts status` shows at any time which sections, rounds
and sign-offs exist.

## Rules that keep the arena honest

- **Blind first.** A seat that sees the case before it has a design adopts the case's shape. Section
  1 is written without brief 2, and it is never edited later.
- **Evidence over votes.** A disagreement names a scenario, a measurement or a file. "I prefer" is
  not a position.
- **One owner per file.** A seat writes only its own file. The orchestrator writes the briefs, the
  ledger and the master. Nobody edits a peer's file.
- **The ledger is the truth.** The master may not contain a decision that is not a settled or decided
  row, and every settled row must be in the master.
- **General, then specific.** The case grounds the design; it does not define it. The master says
  which parts are general and which are the case's configuration.

## Scripts

`arena.ts` subcommands: `init`, `track`, `advise`, `status`, `usage`. Tests: `bun test
"${CLAUDE_PLUGIN_ROOT}/skills/arena/scripts/arena.test.ts"`. `usage` reads Claude Code subagent
transcripts; it prices them through `tools ai sessions report <file> --json` when `tools` is on
PATH and prints `n/a` for cost otherwise. Other harnesses: log the events the same way; the token
columns stay empty until a reader for that harness exists.
