---
status: Accepted
date: 2027-01-02 02:53
---

# A power fact, a condition and a name are each defined once, and a change of an answer is a line

The rules that hold heavy work knew twelve conditions in five places: the schema, the evaluation, the sentence, the words of
the command line and the words of `--assume`. A new condition meant five edits that no type connected. The load of the Mac was
read by several tools, each in a unit of its own. A person saw `daemon.share-md-auto-sync` and could not find out what it is, what it
waits for, or when it last waited.

## Decision

1. **`definePowerDetector` is a fact about the Mac**: the reader, the lines of the status and the words of `--assume`, in one
   file. `definePowerCondition` is a question about one detector, with its limit, its sentences and its word. Each has one
   table, and the types of the config and of the command line follow from the tables.
2. **A detector has one reader for the whole repository.** A tool that has a limit of its own keeps the limit and takes the
   number from that reader. The load joins the facts (`load=<n>` for each core).
3. **`definePowerGate` gives a piece of work its name** and one sentence, in the folder of the tool that owns it.
4. **`tools power` is the door.** `tools macos battery` stays as the older name with the same exit codes.
5. **The log is written at a change**, by what acts on an answer: the daemon at each tick, a job at its start. The last answer
   of each gate is one small file, written only when it changes. A question writes nothing. Somebody at the Mac counts only
   for work whose time has come, or each pause at the keyboard would be a line about jobs of the night.
6. **No saved setting changed, and no answer.** The verdicts of one real config and of 300 made-up rule sets were compared on
   made-up Macs before and after: 526,500 verdicts, no difference.

Main disadvantage: a process that reads the rules loads 28 small files more, 5 to 15 ms of CPU. A git hook pays
that once.

## Considered

- **One class for each condition.** Rejected: a condition has no state, and the compiler checks a table of values for
  missing keys, which it does not do for a folder of classes. A detector is a class, because some share an
  implementation of their lines.
- **A log line for each tick.** Rejected: 1,440 lines a day say what two lines say.
- **The log read from metrics** (`gate.held`). Rejected: a held task is counted again every 15 minutes, and nothing is
  written when it is free again.
- **New names for the ids.** Rejected: the ids are keys in the config of each user and names of daemon tasks.
