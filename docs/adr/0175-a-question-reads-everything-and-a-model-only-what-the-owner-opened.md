---
status: Accepted
date: 2026-12-31 21:50
---

# A question reads everything, and a model only what the owner opened

The owner wants one question over his notes, work items, agent sessions, meetings, mail and Teams. Some of those words are
his, and some were written by other people who did not agree to a model that reads them. An agent that asks is a model too:
what a command prints goes to its provider.

## Decision

1. **Fixed rules find and order the passages.** The words of the question without their endings, more weight for a rare
   word, more for words that stand together. The answer is the passages with their places, so a wrong one is seen at once.
2. **Who reads decides what is read.** The owner gets every source that is on. A model gets a source only when the owner
   said so: an agent that calls the command or the MCP tool, and the model that writes an answer, also when the owner asks for
   it. His notes, the work items and his own prompts are open from the start; meetings, mail and Teams are closed.
3. **A closed source is not searched at all**, and the answer says so. A count would already tell something.
4. **Only the owner opens a source.** An agent passes his words, and they stay beside the setting. An agent may close one.
5. **A written answer names the passage of each fact.** An answer that cites a passage that is not there, or none, is thrown
   away. The model has no tool, and the passages stand in its prompt as data.
6. **A source is one file and one row.** It says what it reads, how far back, and whether a model may read it. One that fails or
   needs more than 20 seconds is named, and the others answer without it.
7. **The notes are markdown in the owner's vault.** Four starters say what belongs where; a note that still holds its first text
   counts as empty, so no agent takes the instructions of a template for his goals.

## Considered and rejected

- An index of all the words: a second copy of mail and chats that must be kept fresh and deleted. A question takes 6 to 9
  seconds without one on this Mac (76 meetings, 11,600 sessions, 3,600 items; 2026-12-31).
- The full transcripts of agent sessions: one search of them took 57 to 68 seconds. `tools hub search` still does it.
- Embeddings: they cost a model run for each new text and cannot say why a passage was found.

## Limits

The rule holds for this door. An agent that runs `tools meetings search` or `tools macos mail search` still reads those
words, as before. The search finds words, not meaning: a question about "price" misses a line that says "40 euro".
