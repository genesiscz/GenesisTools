---
status: Accepted
date: 2026-12-31 20:37
---

# A routine is a row that a person edits, and its telling is a row before it is sent

The owner wants a short list at fixed moments: what is due in the morning, what is left in the evening, what is open
before a meeting. `tools hub brief` builds one fixed morning page, and each further list would have been code and a daemon
task of its own.

## Decision

1. **A routine is data**: a label, a moment (a time with its days, or minutes before a meeting), the named lists that it
   reads and the targets where it is told. The rows stand under `routines` in `integrations.json`, beside the integrations.
   A row that does not parse is off and says why, and the other rows still work. The five offered routines are rows in the
   code that a row of the file replaces whole, and all of them are off.
2. **The lists are named and read the work store only.** `found:<integration>` narrows what integrations found, so no list
   knows the name of an integration. Nothing calls a model. A new list is one entry in a table, and so is a new target:
   both tables are exhaustive, so a missing entry does not compile.
3. **One daemon task runs them all**, every 5 minutes. The key of a telling (the routine and the day, or the meeting) goes
   into `routine_runs` before anything is sent. After a crash nobody knows whether the message arrived, so the row is shown
   and no code sends it again.
4. **An agent changes a routine only with the owner's words**, except to turn one off, because a phone or a chat carries the
   titles of items off this Mac.
5. **Nothing to tell is not told.** A calendar without its grant is "blocked" with the fix, never "no meeting".

## Considered and rejected

- A `defineRoutine` in code, one folder for each: a person could not change a time or a list without a build.
- More sections in `tools hub brief`: it is one page a day with its own task, and it reads weather, traffic and accounts.
- A second try after a failed send: a message that arrived and did not answer would come twice.
- A model that writes the text: a list of titles needs none, and personal titles would leave the Mac.
