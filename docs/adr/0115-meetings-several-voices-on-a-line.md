---
status: Accepted
date: 2026-12-22 18:40
---

# "Several voices" is a decision about one line, and it names nobody

A person hears two people on one transcript line and says so. The voice sample of the line was refused, and the line
kept the name of one of them, as a plain name with no question. On the lines that the owner heard, 23 of 276 were like
that. Two answers existed, and neither fits. `several` answers an open question, and these lines have none. `split` gives
the parts of a line to people, and it needs to know who they are and where the voice changes.

## Decision

1. **The existing `assign` decision gets a second form**: `several: true` in the place of a person. It has an actor, a
   journal entry and an Undo as every assignment has.
2. **It is kept per line** (`speakers.assignments`, one entry for each line, with the line's address). An assignment to
   a person can cover a stretch; a statement about what somebody heard cannot.
3. **It wins over everything that was said before on that line**, also over a person's own answer. The transcript shows
   `several voices` in the form of an unclear line, and no name. The items stay as they are, so the Undo gives the name
   back. The plan says which answer gives way.
4. **A later answer of a person about that one line wins over it.** A decision about many lines does not: it says
   nothing about this line. A split of the line takes it back when the last part has a name.
5. **The line teaches no voice.** No sample is saved from it, and a saved whole-line sample counts for nobody. A sample
   that is a part of the line, or that a person heard as one voice
   ([0113](0113-meetings-a-person-who-heard-the-sample.md)), still counts.

6. **An assignment to a person keeps the line's address too, when the line has a near neighbour** (added 2026-12-22): one
   line of the same label that starts within half a second. Without the address that neighbour took the name as well. A
   time that fits two such lines is refused with both names (`12:34#41`), unless it is the exact start of one of them.
   Every other line is kept without an address, so an older build still reads the record.

A worked example with invented people. Alice confirmed a line as Bob in November. In December she hears Bob and Cyril
on it and says so. The line now shows `several voices`. The next guess run can still find Bob there, and the line does
not change. Later she splits it: the first half is Bob, the second is Cyril, and both names show.

## Rejected

- **Open the question again and answer it with `several`.** The answer rejects the ranges that the question decides. A
  name that comes from the source's own label has no range, so it stays, and the next run may ask or name again.
- **A new kind of item for such a line.** Every reader of names would need a second order of precedence beside the one
  that assignments have.
- **A person with the name "several voices".** Name lists, voice samples and attendance would all count them.

## Consequences

- An older build refuses a record that holds such an assignment, and an older app cannot read the journal entry. The app
  has to be installed before the first statement is made.
- `scripts/benchmarks/meetings/diar/apply-voices.ts` says it for each line that was heard as `several` on a listening
  page, with or without a saved sample.
