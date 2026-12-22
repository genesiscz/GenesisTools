---
status: Accepted
date: 2026-12-22 17:40
---

# A person who played a saved voice sample settles the doubt about it

Two checks keep a saved voice sample out of every comparison: the sample is of a line that its answer did not decide
([0101](0101-meetings-answer-teaches-the-sound-that-was-heard.md)), or it sounds like another person
([0089](0089-meetings-doubtful-and-older-samples.md)). Both are right most of the time, and both have false alarms. In
the owner's library 88 of 189 samples are out. A move to the right person did not help, because a move is no proof of
the sound: most moves in the library only give a person a new name. So nobody could repair a sample. A person could
only delete it.

## Decision

1. **The person's ear is written in the journal of the meeting**, not in the voice library. The `assign` decision gets
   an optional list `samples`: the saved samples of these lines that the person played, each with the named person's
   voice alone. It is the same act as naming the line, so it has the same Undo.
2. **Such a sample supports a guess** (`heard`) when its owner is the person who was named. That holds for a sample of
   another line, a sample with a refused window, a contradicted one, one that sounds like another person, and one whose
   question is open again (ADR 0116, "The past"): it stands on the hearing, not on the old answer. It never supports an
   applied name: a guess stays a guess with a percentage.
3. **Only a person hears.** The decision of an agent, an undone one and one that was copied from another recording
   count for nothing. The latest decision about a sample wins.
4. **A wrong owner is repaired by a move and the ear together.** The move gives the sample to the right person, and the
   ear makes it count there. Several voices in one sample are refused with `several-voices`, as before.
5. **The listing says it** (`heard`), and the two marks of doubt go away.

A worked example with invented people. Alice's answer in November saved three samples, and one of them holds Bob. On a page
of saved samples the owner plays it and says "Bob". The command moves the sample to Bob and names the line, with the
sample in the decision. The next meeting compares its voices with one more sample of Bob and one wrong sample of Alice
less.

## Rejected

- **A mark `heardBy` in the voice library.** An older build refuses a library with a field that it does not know, and the
  app and the command line are not always of the same build. The library also has no actor, so it cannot say who heard.
- **Let every moved sample count.** 0101 measured it: 19 wrong samples and 4 right ones would come back.
- **Save the sample again from the same seconds.** The library knows the sound already and refuses the second copy.

## Consequences

- `scripts/benchmarks/meetings/diar/apply-voices.ts` turns the export of a listening page into these decisions. A person
  has to run it, because the answers count only as a person's.
- A listening page can offer the saved samples themselves, and it shows the name that each one has now.
