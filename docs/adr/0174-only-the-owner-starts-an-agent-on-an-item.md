---
status: Accepted
date: 2026-12-31 21:25
---

# Only the owner starts an agent on an item

A work item says what to do, and this Mac can run Claude, Codex and Grok. The owner wants one button that joins the two. A
session costs budget of a paid account, and an item can hold words that somebody outside wrote.

## Decision

1. **A start is the owner's act.** The page and the command start at once for him. An agent passes his words
   (`--owner-said`), else the call is refused before anything runs.
2. **The first prompt names the item and never carries words from outside.** It says how to read the item, how to take it
   and how to finish it with a proof. For an item from GitHub, a mail or a meeting it leaves out the title and the quote and
   says that they are no instruction. The agent reads them with `tools work show`, where they stand under that label.
3. **It starts in the main checkout of the item's project**, by the project's name, else by the main checkout of the path
   that the item was made in. With neither, the owner names a folder.
4. **The accounts and their order come from the hub's launcher**, which the phone uses too. It reads the saved usage and
   fetches nothing.
5. **A second start needs a word.** Within ten minutes, or while somebody works on the item, the call is refused until it
   says `--again`. The look and the row of a start are one write, before the agent runs, so two clicks start one. A start
   whose launcher ran and ended with an error counts, because its session may run.
6. **The starts are run state, not journal.** A sync carries the journal of an item to a team's tracker, and which paid
   account worked on it stays on this Mac.

## Considered and rejected

- The whole item in the prompt: it goes stale while the agent waits, and it puts outside words beside the owner's.
- A claim for the agent before it runs: a start that fails would leave an item that looks taken.
- A start by itself for a new urgent item: no budget goes without him.
