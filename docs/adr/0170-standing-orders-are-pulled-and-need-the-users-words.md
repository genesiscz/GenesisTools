---
status: Accepted
date: 2026-12-31 19:37
---

# A standing order is read by each session, never sent, and an agent needs the user's words to give one

A user tells one session "from now on do X, also the other agents", and the other sessions never hear it. The user then
repeats it in each of them. An agent that passes it on by messages is worse: it reaches sessions the user did not mean, it
wakes idle ones, and a wrong reading of one sentence becomes an order for everybody.

## Decision

1. **Orders stand in one file** (`~/.genesis-tools/agents/orders.json`) with a scope (this session's subagents, one
   repository, every session) and an end date. `tools claude orders` is its only writer.
2. **Delivery is a pull.** A session reads the orders that hold for it at its start, after a compaction and at its next
   prompt, and a subagent when it starts. Nothing is sent to a running agent, so no agent is woken or interrupted.
3. **An agent proves the order with a quote.** The words must stand in a message that the user typed in that session,
   read by the provider's transcript reader. Without them the order is a proposal and reaches nobody. Words prove only
   what came before them: they must be newer than the terms they confirm, renew or revive.
4. **A wider scope needs wider words.** An order for a repository or for every session is a proposal, unless the quoted
   words name other agents. The user confirms it with a yes, which is quoted in the same way.
5. **The user always sees it.** The command prints the line "⚠️ Notifying other agents: …" with who, until when and the
   undo command, and the agent puts it in its reply.

Main disadvantage: a session that works for an hour without a prompt or a compaction does not see a new order until then.
Its new subagents do.

## Considered

- **A message to every running session.** Rejected: it interrupts work, it costs a turn in each session, and a session
  that starts later never gets it.
- **A rule written into the instruction files.** Rejected for an order with an end: nobody takes it out again, and it
  costs its tokens in every session for ever.
- **The hook decides by itself that a sentence is an order.** Rejected: a sentence like "from now on use the shared client"
  is mostly about the work at hand. The hook only points the agent at the sentence.
